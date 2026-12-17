"""Friendly desktop launcher for FauxNotes (standard library only).

Starts the web server + mDNS responder in the background, opens the browser
automatically, and shows a calm, easy-to-read control window so anyone can
open their notes, connect a tablet, change the port, or stop the app without
ever touching a command prompt.
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import os
import subprocess
import sys
import threading
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any

APP_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))

from pennotes import __version__  # noqa: E402
from pennotes.mdns import MdnsResponder, normalize_mdns_name, pick_address  # noqa: E402
from pennotes.settings import (  # noqa: E402
    default_mdns_name,
    default_port,
    default_start_minimised,
    format_url,
    load_settings,
    save_settings,
    saved_dev_mode,
)
from pennotes.store import NoteStore  # noqa: E402
from pennotes.tls import TLS_DIR  # noqa: E402
from pennotes.tray import TrayIcon  # noqa: E402
from pennotes.web import PenNotesServer, lan_addresses  # noqa: E402

# Faux suite palette
BG = "#0B1218"
SURFACE = "#101A22"
SURFACE_HOVER = "#17242B"
BORDER = "#2B3842"
TEXT = "#F2F4F5"
TEXT_2 = "#AEB7BD"
TEXT_3 = "#8D99A3"
ACCENT = "#58F777"
ACCENT_HOVER = "#72F88A"
ACCENT_INK = "#08110B"
DANGER = "#F06A6A"


def is_already_running(port: int) -> bool:
    url = f"http://127.0.0.1:{port}/api/health"
    try:
        with urllib.request.urlopen(url, timeout=1.0) as resp:
            return bool(resp.status == 200)
    except OSError:
        return False


def _acquire_instance_mutex(name: str = "Local\\FauxNotes_Launcher") -> int | None:
    """Acquire a Windows named mutex to prevent rapid double-click launch races.

    Returns the mutex handle on Windows if this is the sole instance, `0` on
    non-Windows platforms, or `None` if another FauxNotes launcher already holds it.
    """
    if os.name != "nt":
        return 0
    try:
        from ctypes import wintypes  # noqa: PLC0415

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.CreateMutexW(None, False, name)
        if not handle:
            return 0
        error_already_exists = 183
        if ctypes.get_last_error() == error_already_exists:
            kernel32.CloseHandle(handle)
            return None
        return int(handle)
    except (AttributeError, OSError):
        return 0


def _release_instance_mutex(handle: int | None) -> None:
    if os.name != "nt" or not handle:
        return
    with contextlib.suppress(AttributeError, OSError):
        ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(handle))


def _shortcut_path(folder: str) -> Path:
    if folder == "desktop":
        return Path.home() / "Desktop" / "FauxNotes.lnk"
    appdata = os.environ.get("APPDATA", "")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "FauxNotes.lnk"


def create_windows_shortcut(folder: str) -> bool:
    if os.name != "nt":
        return False
    target = APP_DIR / "start.bat"
    lnk = _shortcut_path(folder)
    lnk.parent.mkdir(parents=True, exist_ok=True)
    ico = APP_DIR / "static" / "favicon.ico"
    ps = (
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:PN_LNK); "
        "$s.TargetPath = $env:PN_TGT; "
        "$s.WorkingDirectory = $env:PN_DIR; "
        "$s.Description = 'FauxNotes - Handwritten notes on your tablet'; "
        "if (Test-Path $env:PN_ICO) { $s.IconLocation = $env:PN_ICO }; "
        "$s.WindowStyle = 7; "
        "$s.Save()"
    )
    env = {**os.environ, "PN_LNK": str(lnk), "PN_TGT": str(target), "PN_DIR": str(APP_DIR), "PN_ICO": str(ico)}
    try:
        res = subprocess.run(  # noqa: S603
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],  # noqa: S607
            env=env,
            check=False,
            capture_output=True,
            timeout=15,
        )
        return res.returncode == 0
    except OSError:
        return False


def remove_startup_shortcut() -> None:
    with contextlib.suppress(OSError):
        _shortcut_path("startup").unlink()


def allow_firewall_port(port: int) -> bool:
    if os.name != "nt":
        return False
    cmd = (
        f"Remove-NetFirewallRule -DisplayName 'FauxNotes' -ErrorAction SilentlyContinue; "
        f"New-NetFirewallRule -DisplayName 'FauxNotes' -Direction Inbound -Protocol TCP "
        f"-LocalPort {int(port)} -Action Allow -Profile Private"
    )
    # -PassThru + exit code: a cancelled UAC prompt or a failed rule must report False.
    ps = (
        "try { $p = Start-Process powershell -Verb RunAs -Wait -PassThru -ErrorAction Stop "
        f"-ArgumentList '-NoProfile','-Command',\"{cmd}\"; exit $p.ExitCode }} catch {{ exit 1 }}"
    )
    try:
        res = subprocess.run(  # noqa: S603
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],  # noqa: S607
            check=False,
            timeout=60,
        )
        return res.returncode == 0
    except OSError:
        return False


class _ServerController:
    def __init__(self, notes_dir: str | None) -> None:
        self.store = NoteStore(notes_dir)
        self.httpd: PenNotesServer | None = None
        self.mdns: MdnsResponder | None = None
        self.thread: threading.Thread | None = None
        self.on_reconfigure: Any = None

    def start(self, port: int, mdns_name: str) -> tuple[int, str | None, str]:
        self.stop()
        clean_mdns = normalize_mdns_name(mdns_name) if mdns_name.strip() else None
        httpd = PenNotesServer(
            ("0.0.0.0", port),
            self.store,
            mdns_name=clean_mdns,
            tls_dir=TLS_DIR,
            dev_mode=saved_dev_mode(),
            on_reconfigure=self.on_reconfigure,
        )
        mdns: MdnsResponder | None = None
        if clean_mdns:
            mdns = MdnsResponder(clean_mdns, lan_addresses)
            if not mdns.start():
                httpd.mdns_name = None
                mdns = None
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.4}, daemon=True)
        thread.start()
        self.httpd = httpd
        self.mdns = mdns
        self.thread = thread
        best_ip = pick_address(lan_addresses()) or "127.0.0.1"
        return httpd.server_port, httpd.mdns_name, best_ip

    def stop(self) -> None:
        if self.mdns is not None:
            self.mdns.stop()
            self.mdns = None
        if self.httpd is not None:
            self.httpd.shutdown()
            self.httpd.server_close()
            self.httpd = None
        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None


def _apply_windows_icon(root: Any, ico_path: Path) -> None:
    """Set crisp native Win32 small (title bar) and big (taskbar/Alt+Tab) icons."""
    if os.name != "nt" or not ico_path.is_file():
        return
    from ctypes import wintypes  # noqa: PLC0415

    from pennotes.tray import _metric_for_dpi, load_crisp_hicon  # noqa: PLC0415

    user32 = ctypes.windll.user32
    user32.GetParent.argtypes = [wintypes.HWND]
    user32.GetParent.restype = wintypes.HWND
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SendMessageW.restype = ctypes.c_ssize_t

    root.update_idletasks()
    hwnd = user32.GetParent(root.winfo_id()) or root.winfo_id()
    if not hwnd:
        return
    sm_cxicon, sm_cyicon = 11, 12
    sm_cxsmicon, sm_cysmicon = 49, 50
    wm_seticon, icon_small, icon_big = 0x0080, 0, 1

    big_w = max(_metric_for_dpi(user32, hwnd, sm_cxicon), 32)
    big_h = max(_metric_for_dpi(user32, hwnd, sm_cyicon), 32)
    sm_w = max(_metric_for_dpi(user32, hwnd, sm_cxsmicon), 16)
    sm_h = max(_metric_for_dpi(user32, hwnd, sm_cysmicon), 16)

    h_big = load_crisp_hicon(ico_path, big_w, big_h)
    h_small = load_crisp_hicon(ico_path, sm_w, sm_h)
    if h_big:
        user32.SendMessageW(hwnd, wm_seticon, icon_big, h_big)
    if h_small:
        user32.SendMessageW(hwnd, wm_seticon, icon_small, h_small)


def run_gui(port: int, mdns_name: str, notes_dir: str | None, auto_open: bool, start_minimised: bool = False) -> int:
    if os.name == "nt":
        # Opt into Per-Monitor DPI Awareness v2 so Windows never bitmap-blurs the window or tray icon.
        dpi_ok = False
        with contextlib.suppress(AttributeError, OSError):
            ctypes.windll.user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            ctypes.windll.user32.SetProcessDpiAwarenessContext.restype = ctypes.c_bool
            dpi_ok = bool(ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)))
        if not dpi_ok:
            with contextlib.suppress(AttributeError, OSError):
                ctypes.windll.shcore.SetProcessDpiAwareness(2)
        # Give FauxNotes its own Windows taskbar identity so Windows shows our
        # app icon instead of grouping under Python's default icon.
        with contextlib.suppress(AttributeError, OSError):
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("FauxSuite.FauxNotes")

    import tkinter as tk  # noqa: PLC0415
    from tkinter import messagebox  # noqa: PLC0415

    ctrl = _ServerController(notes_dir)
    try:
        actual_port, active_mdns, best_ip = ctrl.start(port, mdns_name)
    except OSError as exc:
        root = tk.Tk()
        root.withdraw()
        messagebox.showerror(
            "FauxNotes",
            f"Could not start on port {port}.\n\nAnother program may be using port {port}.\nDetails: {exc}",
        )
        root.destroy()
        return 1

    local_url = format_url("localhost", actual_port)
    if auto_open:
        webbrowser.open(local_url)

    root = tk.Tk()
    root.title(f"FauxNotes {__version__}")
    root.configure(bg=BG)
    root.resizable(False, False)
    ico_path = APP_DIR / "static" / "favicon.ico"
    if ico_path.is_file():
        with contextlib.suppress(tk.TclError):
            root.iconbitmap(str(ico_path))
    _apply_windows_icon(root, ico_path)

    state: dict[str, Any] = {
        "port": actual_port,
        "mdns": active_mdns or mdns_name,
        "active_mdns": active_mdns,
        "ip": best_ip,
    }

    outer = tk.Frame(root, bg=BG, padx=24, pady=20)
    outer.pack(fill="both", expand=True)

    # Status header
    head = tk.Frame(outer, bg=BG)
    head.pack(fill="x", pady=(0, 14))
    tk.Label(head, text="●", bg=BG, fg=ACCENT, font=("Segoe UI", 14)).pack(side="left", padx=(0, 8))
    tk.Label(head, text="FauxNotes is running", bg=BG, fg=TEXT, font=("Segoe UI Semibold", 15)).pack(side="left")

    # Address card
    card = tk.Frame(outer, bg=SURFACE, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=14)
    card.pack(fill="x", pady=(0, 16))

    tk.Label(
        card, text="Open on your tablet or phone (same Wi-Fi):", bg=SURFACE, fg=TEXT_2, font=("Segoe UI", 10)
    ).pack(anchor="w")
    primary_var = tk.StringVar()
    backup_var = tk.StringVar()
    tk.Label(card, textvariable=primary_var, bg=SURFACE, fg=ACCENT, font=("Consolas", 15, "bold")).pack(
        anchor="w", pady=(4, 2)
    )
    tk.Label(card, textvariable=backup_var, bg=SURFACE, fg=TEXT_3, font=("Segoe UI", 10)).pack(anchor="w")

    def refresh_labels() -> None:
        p = int(state["port"])
        easy = format_url(state["active_mdns"], p) if state["active_mdns"] else None
        ip_u = format_url(state["ip"], p)
        primary_var.set(easy or ip_u)
        backup_var.set(f"Backup address: {ip_u}" if easy else f"On this PC: {format_url('localhost', p)}")
        if state.get("tray") is not None:
            state["tray"].update_tooltip(f"FauxNotes - {easy or ip_u}")

    refresh_labels()

    def make_btn(parent: tk.Widget, text: str, cmd: Any, primary: bool = False, danger: bool = False) -> tk.Button:
        bg = ACCENT if primary else SURFACE
        fg = ACCENT_INK if primary else (DANGER if danger else TEXT)
        abg = ACCENT_HOVER if primary else SURFACE_HOVER
        return tk.Button(
            parent,
            text=text,
            command=cmd,
            bg=bg,
            fg=fg,
            activebackground=abg,
            activeforeground=fg,
            relief="flat",
            bd=0,
            highlightthickness=1,
            highlightbackground=ACCENT if primary else BORDER,
            font=("Segoe UI Semibold", 11),
            cursor="hand2",
            pady=10,
        )

    # Primary action
    make_btn(
        outer,
        "Open FauxNotes in Browser",
        lambda: webbrowser.open(format_url("localhost", int(state["port"]))),
        primary=True,
    ).pack(fill="x", pady=(0, 8))

    # Secondary actions row
    row = tk.Frame(outer, bg=BG)
    row.pack(fill="x", pady=(0, 8))
    row.columnconfigure(0, weight=1)
    row.columnconfigure(1, weight=1)

    def open_folder() -> None:
        if os.name == "nt":
            os.startfile(str(ctrl.store.root))  # noqa: S606
        else:
            webbrowser.open(ctrl.store.root.as_uri())

    def update_firewall(p: int, parent: Any) -> None:
        if allow_firewall_port(p):
            messagebox.showinfo("FauxNotes", f"Windows Firewall updated for port {p} on Private Wi-Fi.", parent=parent)
        else:
            messagebox.showwarning(
                "FauxNotes",
                f"Windows Firewall was not changed, so your tablet may not reach port {p}.",
                parent=parent,
            )

    def offer_firewall(p: int) -> None:
        """The firewall rule allows one port, so a port change must move it too."""
        if os.name != "nt":
            return
        show_window()
        if messagebox.askyesno(
            "FauxNotes",
            f"FauxNotes now uses port {p}.\n\nAllow port {p} through Windows Firewall so your tablet can still connect?",
            parent=root,
        ):
            update_firewall(p, root)

    def open_settings() -> None:
        dlg = tk.Toplevel(root)
        dlg.title("FauxNotes Settings")
        dlg.configure(bg=BG)
        dlg.resizable(False, False)
        dlg.transient(root)
        dlg.grab_set()

        box = tk.Frame(dlg, bg=BG, padx=22, pady=18)
        box.pack(fill="both", expand=True)

        tk.Label(box, text="Port number", bg=BG, fg=TEXT, font=("Segoe UI Semibold", 11)).pack(anchor="w")
        tk.Label(
            box,
            text="Default is 8008. Use 80 if you want http://notes.local with no number.",
            bg=BG,
            fg=TEXT_3,
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(2, 6))
        port_var = tk.StringVar(value=str(state["port"]))
        entry = tk.Entry(
            box,
            textvariable=port_var,
            bg=SURFACE,
            fg=TEXT,
            insertbackground=TEXT,
            relief="flat",
            highlightthickness=1,
            highlightbackground=BORDER,
            font=("Consolas", 12),
            width=12,
        )
        entry.pack(anchor="w", pady=(0, 12))

        startup_var = tk.BooleanVar(value=_shortcut_path("startup").exists())
        minimised_var = tk.BooleanVar(value=default_start_minimised())
        if os.name == "nt":
            tk.Checkbutton(
                box,
                text="Start FauxNotes automatically when Windows starts",
                variable=startup_var,
                bg=BG,
                fg=TEXT,
                selectcolor=SURFACE,
                activebackground=BG,
                activeforeground=TEXT,
                font=("Segoe UI", 10),
            ).pack(anchor="w", pady=(0, 4))
            tk.Checkbutton(
                box,
                text="Always start minimised to the system tray",
                variable=minimised_var,
                bg=BG,
                fg=TEXT,
                selectcolor=SURFACE,
                activebackground=BG,
                activeforeground=TEXT,
                font=("Segoe UI", 10),
            ).pack(anchor="w", pady=(0, 10))

            extra_row = tk.Frame(box, bg=BG)
            extra_row.pack(fill="x", pady=(0, 14))

            def do_desktop() -> None:
                ok = create_windows_shortcut("desktop")
                if ok:
                    messagebox.showinfo("FauxNotes", "Shortcut added to your Desktop.", parent=dlg)
                else:
                    messagebox.showwarning("FauxNotes", "Could not create the Desktop shortcut.", parent=dlg)

            def do_firewall() -> None:
                p_try = port_var.get().strip()
                p_num = int(p_try) if p_try.isdigit() and 1 <= int(p_try) <= 65535 else int(state["port"])
                update_firewall(p_num, dlg)

            make_btn(extra_row, "Add Desktop Shortcut", do_desktop).pack(
                side="left", fill="x", expand=True, padx=(0, 6)
            )
            make_btn(extra_row, "Allow in Firewall", do_firewall).pack(side="left", fill="x", expand=True, padx=(6, 0))

        def apply_settings() -> None:
            raw_p = port_var.get().strip()
            if not raw_p.isdigit() or not (1 <= int(raw_p) <= 65535):
                messagebox.showerror("FauxNotes", "Please enter a port number between 1 and 65535.", parent=dlg)
                return
            new_port = int(raw_p)
            if os.name == "nt":
                if startup_var.get():
                    create_windows_shortcut("startup")
                else:
                    remove_startup_shortcut()
            if new_port != int(state["port"]):
                try:
                    ap, am, ip = ctrl.start(new_port, str(state["mdns"]))
                except OSError as exc:
                    messagebox.showerror(
                        "FauxNotes",
                        f"Could not switch to port {new_port}: {exc}\nKeeping port {state['port']}.",
                        parent=dlg,
                    )
                    ctrl.start(int(state["port"]), str(state["mdns"]))
                    return
                state["port"] = ap
                state["active_mdns"] = am
                state["ip"] = ip
                save_settings(ap, str(state["mdns"]), start_minimised=minimised_var.get())
                refresh_labels()
                dlg.destroy()
                offer_firewall(ap)
                return
            save_settings(int(state["port"]), str(state["mdns"]), start_minimised=minimised_var.get())
            dlg.destroy()

        btn_row = tk.Frame(box, bg=BG)
        btn_row.pack(fill="x")
        make_btn(btn_row, "Save", apply_settings, primary=True).pack(side="right", padx=(8, 0))
        make_btn(btn_row, "Cancel", dlg.destroy).pack(side="right")

    make_btn(row, "Open Notes Folder", open_folder).grid(row=0, column=0, sticky="ew", padx=(0, 4))
    make_btn(row, "Settings…", open_settings).grid(row=0, column=1, sticky="ew", padx=(4, 0))

    def show_window() -> None:
        root.deiconify()
        root.lift()
        root.focus_force()

    def shutdown_and_exit() -> None:
        tray_obj = state.get("tray")
        if tray_obj is not None:
            tray_obj.stop()
        ctrl.stop()
        with contextlib.suppress(tk.TclError):
            root.destroy()

    def handle_web_reconfigure(new_port: int, new_mdns: str) -> None:
        def _apply() -> None:
            try:
                ap, am, ip = ctrl.start(new_port, new_mdns)
            except OSError:
                ctrl.start(int(state["port"]), str(state["mdns"]))
                # The browser already saved the new port; put back the one we really run on.
                save_settings(int(state["port"]), str(state["mdns"]))
                return
            port_changed = ap != int(state["port"])
            state["port"] = ap
            state["mdns"] = new_mdns
            state["active_mdns"] = am
            state["ip"] = ip
            refresh_labels()
            if port_changed:
                offer_firewall(ap)

        root.after(0, _apply)

    ctrl.on_reconfigure = handle_web_reconfigure
    if ctrl.httpd is not None:
        ctrl.httpd.on_reconfigure = handle_web_reconfigure

    tray = TrayIcon(
        tooltip=f"FauxNotes - {primary_var.get()}",
        on_open=lambda: webbrowser.open(format_url("localhost", int(state["port"]))),
        on_show=lambda: root.after(0, show_window),
        on_folder=open_folder,
        on_settings=lambda: root.after(0, open_settings),
        on_quit=lambda: root.after(0, shutdown_and_exit),
    )
    tray_active = tray.start()
    if tray_active:
        state["tray"] = tray

    tip_text = (
        "Minimising or closing this window keeps FauxNotes running in your system tray."
        if tray_active
        else "Tip: Click 'Connect tablet' in the browser for a QR code you can scan."
    )
    tk.Label(outer, text=tip_text, bg=BG, fg=TEXT_3, font=("Segoe UI", 9)).pack(anchor="w", pady=(6, 12))

    make_btn(outer, "Stop FauxNotes & Close", shutdown_and_exit, danger=True).pack(fill="x")

    if tray_active:

        def on_minimize(event: Any) -> None:
            if event.widget is root and root.state() == "iconic":
                root.after(0, root.withdraw)

        root.bind("<Unmap>", on_minimize)

    if start_minimised:
        if tray_active:
            root.withdraw()
        else:
            root.iconify()

    root.protocol("WM_DELETE_WINDOW", root.withdraw if tray_active else shutdown_and_exit)
    root.mainloop()
    if tray_active:
        tray.stop()
    ctrl.stop()
    return 0


def main(argv: list[str] | None = None) -> int:
    _ = load_settings  # re-exported for Setup.bat
    parser = argparse.ArgumentParser(description="FauxNotes desktop launcher")
    parser.add_argument("--port", type=int, default=default_port())
    parser.add_argument("--mdns-name", default=default_mdns_name())
    parser.add_argument("--notes-dir", default=None)
    parser.add_argument("--no-open", action="store_true", help="do not open the browser automatically")
    parser.add_argument(
        "--minimised",
        "--minimized",
        dest="minimised",
        action="store_true",
        help="start minimised to the Windows system tray",
    )
    args = parser.parse_args(argv)
    start_minimised = bool(args.minimised or default_start_minimised())

    if not (1 <= args.port <= 65535):
        args.port = 8008

    # Atomic single-instance lock: prevents rapid double-clicks on start.bat from racing.
    mutex = _acquire_instance_mutex()
    if mutex is None:
        if not args.no_open:
            webbrowser.open(format_url("localhost", args.port))
        return 0

    try:
        # If FauxNotes is already running on this port (e.g. via server.py), just open it!
        if is_already_running(args.port):
            if not args.no_open:
                webbrowser.open(format_url("localhost", args.port))
            return 0

        try:
            import tkinter  # noqa: F401, PLC0415
        except ImportError:
            # No tkinter (some Python installs): fall back to the console server.
            # Only this case: other errors must surface, not become a "port in use" retry.
            import server as cli_server  # noqa: PLC0415

            cli_args = ["--port", str(args.port), "--mdns-name", args.mdns_name]
            if args.notes_dir:
                cli_args += ["--notes-dir", args.notes_dir]
            if not args.no_open:
                cli_args.append("--open")
            return cli_server.main(cli_args)
        return run_gui(
            args.port,
            args.mdns_name,
            args.notes_dir,
            auto_open=not args.no_open and not start_minimised,
            start_minimised=start_minimised,
        )
    finally:
        _release_instance_mutex(mutex)


if __name__ == "__main__":
    raise SystemExit(main())
