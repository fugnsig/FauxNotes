"""Native Windows system tray icon (standard library only, via ctypes).

Provides a Faux-branded tray icon with a right-click menu (Open in Browser,
Show Window, Open Notes Folder, Quit) and left-click restore. On non-Windows
platforms or headless environments where the shell is unavailable, ``start()``
returns ``False`` cleanly without raising.
"""

from __future__ import annotations

import contextlib
import ctypes
import logging
import os
import struct
import threading
import zlib
from collections.abc import Callable
from pathlib import Path
from typing import Any

log = logging.getLogger("pennotes.tray")
_STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
_TRAY_ICON_ICO = _STATIC_DIR / "favicon.ico"
_TRAY_ICON_PNG = _STATIC_DIR / "icon-32.png"

# Win32 constants
_WM_DESTROY = 0x0002
_WM_COMMAND = 0x0111
_WM_USER = 0x0400
_WM_TRAY = _WM_USER + 20
_WM_LBUTTONUP = 0x0202
_WM_LBUTTONDBLCLK = 0x0203
_WM_RBUTTONUP = 0x0205

_NIM_ADD = 0x00000000
_NIM_MODIFY = 0x00000001
_NIM_DELETE = 0x00000002

_NIF_MESSAGE = 0x00000001
_NIF_ICON = 0x00000002
_NIF_TIP = 0x00000004

_MF_STRING = 0x00000000
_MF_SEPARATOR = 0x00000800
_TPM_LEFTALIGN = 0x0000
_TPM_BOTTOMALIGN = 0x0020
_TPM_RIGHTBUTTON = 0x0002

_ID_OPEN = 1001
_ID_SHOW = 1002
_ID_FOLDER = 1003
_ID_SETTINGS = 1004
_ID_QUIT = 1005


def make_tray_png(size: int = 32) -> bytes:
    """Render a crisp Faux-branded RGBA PNG icon (dark tile + green pen/page)."""
    bg = (11, 18, 24, 255)  # #0B1218
    border = (43, 56, 66, 255)  # #2B3842
    accent = (88, 247, 119, 255)  # #58F777
    clear = (0, 0, 0, 0)

    # Rounded square mask (radius ~6 on 32x32)
    r = max(4, size // 5)
    pixels: list[list[tuple[int, int, int, int]]] = [[clear] * size for _ in range(size)]
    for y in range(size):
        for x in range(size):
            dx = max(r - x, 0, x - (size - 1 - r))
            dy = max(r - y, 0, y - (size - 1 - r))
            dist2 = dx * dx + dy * dy
            if dist2 <= r * r:
                on_edge = x <= 1 or y <= 1 or x >= size - 2 or y >= size - 2 or dist2 > (r - 1.5) * (r - 1.5)
                pixels[y][x] = border if on_edge else bg

    def plot(px: int, py: int, col: tuple[int, int, int, int]) -> None:
        if 0 <= px < size and 0 <= py < size:
            pixels[py][px] = col

    def draw_line(x0: float, y0: float, x1: float, y1: float, thickness: float = 1.6) -> None:
        steps = max(int(max(abs(x1 - x0), abs(y1 - y0)) * 3), 1)
        rad = int(thickness)
        for s in range(steps + 1):
            t = s / steps
            cx = x0 + (x1 - x0) * t
            cy = y0 + (y1 - y0) * t
            for oy in range(-rad, rad + 1):
                for ox in range(-rad, rad + 1):
                    if ox * ox + oy * oy <= thickness * thickness:
                        plot(round(cx + ox), round(cy + oy), accent)

    # Notebook page outline (left/bottom/top-left) + diagonal pen nib in #58F777
    sc = size / 32.0
    draw_line(8 * sc, 7 * sc, 18 * sc, 7 * sc, 1.3 * sc)
    draw_line(8 * sc, 7 * sc, 8 * sc, 25 * sc, 1.3 * sc)
    draw_line(8 * sc, 25 * sc, 22 * sc, 25 * sc, 1.3 * sc)
    draw_line(22 * sc, 25 * sc, 22 * sc, 16 * sc, 1.3 * sc)
    # Pen diagonal stroke
    draw_line(14 * sc, 19 * sc, 25 * sc, 8 * sc, 1.6 * sc)
    # Pen tip dot
    draw_line(12.5 * sc, 20.5 * sc, 13.5 * sc, 19.5 * sc, 1.1 * sc)

    # Encode as RGBA PNG (color type 6, 8-bit)
    raw = bytearray()
    for row in pixels:
        raw.append(0)  # filter type 0
        for r_c, g_c, b_c, a_c in row:
            raw.extend((r_c, g_c, b_c, a_c))

    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    )


def _metric_for_dpi(user32: Any, hwnd: Any, sm_index: int) -> int:
    """Return a Win32 system metric scaled to the monitor's exact DPI."""
    dpi = 0
    try:
        if hwnd and hasattr(user32, "GetDpiForWindow"):
            dpi = int(user32.GetDpiForWindow(hwnd))
        if not dpi and hasattr(user32, "GetDpiForSystem"):
            dpi = int(user32.GetDpiForSystem())
    except OSError:
        dpi = 0
    if dpi and hasattr(user32, "GetSystemMetricsForDpi"):
        try:
            val = int(user32.GetSystemMetricsForDpi(sm_index, dpi))
            if val > 0:
                return val
        except OSError:
            pass
    return int(user32.GetSystemMetrics(sm_index))


def load_crisp_hicon(ico_path: Path, width: int, height: int) -> int:
    """Load an HICON at exact pixel dimensions using LoadIconWithScaleDown, falling back to LoadImageW."""
    if os.name != "nt" or not ico_path.is_file():
        return 0
    from ctypes import wintypes  # noqa: PLC0415

    # Prefer comctl32.LoadIconWithScaleDown (high-quality downscaling + exact HiDPI frame selection).
    try:
        comctl32 = ctypes.windll.comctl32
        comctl32.LoadIconWithScaleDown.argtypes = [
            wintypes.HINSTANCE,
            wintypes.LPCWSTR,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.POINTER(wintypes.HICON),
        ]
        comctl32.LoadIconWithScaleDown.restype = ctypes.c_long
        hicon = wintypes.HICON()
        if comctl32.LoadIconWithScaleDown(None, str(ico_path), width, height, ctypes.byref(hicon)) == 0 and hicon.value:
            return int(hicon.value)
    except (AttributeError, OSError):
        pass

    try:
        user32 = ctypes.windll.user32
        user32.LoadImageW.argtypes = [
            wintypes.HINSTANCE,
            wintypes.LPCWSTR,
            wintypes.UINT,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.LoadImageW.restype = wintypes.HANDLE
        return int(user32.LoadImageW(None, str(ico_path), 1, width, height, 0x0010) or 0)
    except (AttributeError, OSError):
        return 0


class TrayIcon:
    """Windows notification-area icon running on a background daemon thread."""

    def __init__(
        self,
        *,
        tooltip: str = "FauxNotes",
        on_open: Callable[[], object],
        on_quit: Callable[[], None],
        on_show: Callable[[], None] | None = None,
        on_folder: Callable[[], None] | None = None,
        on_settings: Callable[[], object] | None = None,
    ) -> None:
        self._tooltip = tooltip[:127]
        self._on_open = on_open
        self._on_quit = on_quit
        self._on_show = on_show
        self._on_folder = on_folder
        self._on_settings = on_settings
        self._thread: threading.Thread | None = None
        self._hwnd: int = 0
        self._hicon: int = 0
        self._ready = threading.Event()
        self._started = False
        self._wndproc_ref: Any = None  # prevent GC of ctypes callback

    def start(self) -> bool:
        """Start the tray icon thread. Returns True if the icon is active."""
        if os.name != "nt":
            return False
        if self._thread is not None:
            return self._started
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="pennotes-tray", daemon=True)
        self._thread.start()
        self._ready.wait(timeout=3.0)
        return self._started

    def update_tooltip(self, tooltip: str) -> None:
        self._tooltip = tooltip[:127]
        if os.name != "nt" or not self._hwnd or not self._started:
            return
        with contextlib.suppress(OSError):
            shell32 = ctypes.windll.shell32
            nid = self._make_nid(_NIF_TIP)
            shell32.Shell_NotifyIconW(_NIM_MODIFY, ctypes.byref(nid))

    def stop(self) -> None:
        if os.name != "nt":
            return
        hwnd = self._hwnd
        if hwnd:
            with contextlib.suppress(OSError):
                user32 = ctypes.windll.user32
                user32.PostMessageW.argtypes = [
                    ctypes.wintypes.HWND,
                    ctypes.wintypes.UINT,
                    ctypes.wintypes.WPARAM,
                    ctypes.wintypes.LPARAM,
                ]
                user32.PostMessageW(hwnd, _WM_DESTROY, 0, 0)
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(timeout=2.0)
        self._thread = None
        self._started = False

    def _make_nid(self, flags: int) -> Any:
        from ctypes import wintypes  # noqa: PLC0415

        class _NOTIFYICONDATAW(ctypes.Structure):
            _fields_ = (
                ("cbSize", wintypes.DWORD),
                ("hWnd", wintypes.HWND),
                ("uID", wintypes.UINT),
                ("uFlags", wintypes.UINT),
                ("uCallbackMessage", wintypes.UINT),
                ("hIcon", wintypes.HICON),
                ("szTip", wintypes.WCHAR * 128),
                ("dwState", wintypes.DWORD),
                ("dwStateMask", wintypes.DWORD),
                ("szInfo", wintypes.WCHAR * 256),
                ("uVersion", wintypes.UINT),
                ("szInfoTitle", wintypes.WCHAR * 64),
                ("dwInfoFlags", wintypes.DWORD),
            )

        nid = _NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(_NOTIFYICONDATAW)
        nid.hWnd = self._hwnd
        nid.uID = 1
        nid.uFlags = flags
        nid.uCallbackMessage = _WM_TRAY
        nid.hIcon = self._hicon
        nid.szTip = self._tooltip
        return nid

    def _run(self) -> None:
        from ctypes import wintypes  # noqa: PLC0415

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        shell32 = ctypes.windll.shell32

        lresult_t = ctypes.c_ssize_t
        wndproc_t = ctypes.WINFUNCTYPE(lresult_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

        user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.DefWindowProcW.restype = lresult_t
        user32.CreateIconFromResourceEx.argtypes = [
            ctypes.c_char_p,
            wintypes.DWORD,
            wintypes.BOOL,
            wintypes.DWORD,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.CreateIconFromResourceEx.restype = wintypes.HICON
        user32.DestroyIcon.argtypes = [wintypes.HICON]
        user32.DestroyIcon.restype = wintypes.BOOL
        kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetModuleHandleW.restype = wintypes.HMODULE
        user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
        user32.RegisterWindowMessageW.restype = wintypes.UINT
        user32.CreateWindowExW.argtypes = [
            wintypes.DWORD,
            wintypes.LPCWSTR,
            wintypes.LPCWSTR,
            wintypes.DWORD,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.HWND,
            wintypes.HMENU,
            wintypes.HINSTANCE,
            wintypes.LPVOID,
        ]
        user32.CreateWindowExW.restype = wintypes.HWND
        user32.SetMenuDefaultItem.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.UINT]
        user32.SetMenuDefaultItem.restype = wintypes.BOOL
        user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, wintypes.HINSTANCE]
        user32.UnregisterClassW.restype = wintypes.BOOL
        user32.DestroyWindow.argtypes = [wintypes.HWND]
        user32.DestroyWindow.restype = wintypes.BOOL
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostMessageW.restype = wintypes.BOOL
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.restype = wintypes.BOOL
        user32.CreatePopupMenu.argtypes = []
        user32.CreatePopupMenu.restype = wintypes.HMENU
        user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR]
        user32.AppendMenuW.restype = wintypes.BOOL
        user32.TrackPopupMenu.argtypes = [
            wintypes.HMENU,
            wintypes.UINT,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.HWND,
            wintypes.LPVOID,
        ]
        user32.TrackPopupMenu.restype = wintypes.BOOL
        user32.DestroyMenu.argtypes = [wintypes.HMENU]
        user32.DestroyMenu.restype = wintypes.BOOL
        user32.LoadIconW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR]
        user32.LoadIconW.restype = wintypes.HICON
        user32.LoadImageW.argtypes = [
            wintypes.HINSTANCE,
            wintypes.LPCWSTR,
            wintypes.UINT,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.LoadImageW.restype = wintypes.HANDLE

        class _WNDCLASSEXW(ctypes.Structure):
            _fields_ = (
                ("cbSize", wintypes.UINT),
                ("style", wintypes.UINT),
                ("lpfnWndProc", wndproc_t),
                ("cbClsExtra", ctypes.c_int),
                ("cbWndExtra", ctypes.c_int),
                ("hInstance", wintypes.HINSTANCE),
                ("hIcon", wintypes.HICON),
                ("hCursor", wintypes.HANDLE),
                ("hbrBackground", wintypes.HBRUSH),
                ("lpszMenuName", wintypes.LPCWSTR),
                ("lpszClassName", wintypes.LPCWSTR),
                ("hIconSm", wintypes.HICON),
            )

        taskbar_created = user32.RegisterWindowMessageW("TaskbarCreated")

        def show_menu(hwnd: int) -> None:
            menu = user32.CreatePopupMenu()
            if not menu:
                return
            try:
                user32.AppendMenuW(menu, _MF_STRING, _ID_OPEN, "Open FauxNotes in Browser")
                user32.SetMenuDefaultItem(menu, _ID_OPEN, 0)
                if self._on_show is not None:
                    user32.AppendMenuW(menu, _MF_STRING, _ID_SHOW, "Show Control Window")
                if self._on_folder is not None:
                    user32.AppendMenuW(menu, _MF_STRING, _ID_FOLDER, "Open Notes Folder")
                if self._on_settings is not None:
                    user32.AppendMenuW(menu, _MF_STRING, _ID_SETTINGS, "Settings (Port & Address)…")
                user32.AppendMenuW(menu, _MF_SEPARATOR, 0, None)
                user32.AppendMenuW(menu, _MF_STRING, _ID_QUIT, "Quit FauxNotes")
                pt = wintypes.POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                user32.SetForegroundWindow(hwnd)
                user32.TrackPopupMenu(
                    menu, _TPM_LEFTALIGN | _TPM_BOTTOMALIGN | _TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, None
                )
                user32.PostMessageW(hwnd, 0, 0, 0)
            finally:
                user32.DestroyMenu(menu)

        def invoke(fn: Callable[[], object] | None) -> None:
            if fn is not None:
                threading.Thread(target=fn, daemon=True).start()

        def wndproc(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
            if msg == _WM_TRAY:
                ev = lparam & 0xFFFF
                if ev in (_WM_LBUTTONUP, _WM_LBUTTONDBLCLK):
                    invoke(self._on_show or self._on_open)
                    return 0
                if ev == _WM_RBUTTONUP:
                    show_menu(hwnd)
                    return 0
            elif msg == _WM_COMMAND:
                cmd = wparam & 0xFFFF
                if cmd == _ID_OPEN:
                    invoke(self._on_open)
                elif cmd == _ID_SHOW:
                    invoke(self._on_show)
                elif cmd == _ID_FOLDER:
                    invoke(self._on_folder)
                elif cmd == _ID_SETTINGS:
                    invoke(self._on_settings)
                elif cmd == _ID_QUIT:
                    invoke(self._on_quit)
                return 0
            elif msg == taskbar_created and taskbar_created != 0:
                nid = self._make_nid(_NIF_MESSAGE | _NIF_ICON | _NIF_TIP)
                shell32.Shell_NotifyIconW(_NIM_ADD, ctypes.byref(nid))
                return 0
            elif msg == _WM_DESTROY:
                nid = self._make_nid(0)
                shell32.Shell_NotifyIconW(_NIM_DELETE, ctypes.byref(nid))
                user32.PostQuitMessage(0)
                return 0
            return int(user32.DefWindowProcW(hwnd, msg, wparam, lparam))

        self._wndproc_ref = wndproc_t(wndproc)
        hinst = kernel32.GetModuleHandleW(None)
        class_name = f"PenNotesTray_{os.getpid()}_{id(self)}"

        wc = _WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(_WNDCLASSEXW)
        wc.lpfnWndProc = self._wndproc_ref
        wc.hInstance = hinst
        wc.lpszClassName = class_name

        if not user32.RegisterClassExW(ctypes.byref(wc)):
            self._ready.set()
            return

        hwnd = user32.CreateWindowExW(0, class_name, "FauxNotes Tray", 0, 0, 0, 0, 0, None, None, hinst, None)
        if not hwnd:
            self._ready.set()
            return
        self._hwnd = hwnd

        hicon = 0
        if _TRAY_ICON_ICO.is_file():
            sm_w = max(_metric_for_dpi(user32, hwnd, 49), 16)
            sm_h = max(_metric_for_dpi(user32, hwnd, 50), 16)
            hicon = load_crisp_hicon(_TRAY_ICON_ICO, sm_w, sm_h)
        if not hicon:
            try:
                png = _TRAY_ICON_PNG.read_bytes() if _TRAY_ICON_PNG.is_file() else make_tray_png(32)
            except OSError:
                png = make_tray_png(32)
            hicon = user32.CreateIconFromResourceEx(png, len(png), True, 0x00030000, 32, 32, 0)
        if not hicon:
            # Fallback to default application icon if icon load fails.
            hicon = user32.LoadIconW(None, ctypes.c_void_p(32512))
        self._hicon = hicon

        nid = self._make_nid(_NIF_MESSAGE | _NIF_ICON | _NIF_TIP)
        ok = bool(shell32.Shell_NotifyIconW(_NIM_ADD, ctypes.byref(nid)))
        self._started = ok
        self._ready.set()
        if not ok:
            user32.DestroyWindow(hwnd)
            return

        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

        if self._hicon:
            with contextlib.suppress(OSError):
                user32.DestroyIcon(self._hicon)
            self._hicon = 0
        self._hwnd = 0
        with contextlib.suppress(OSError):
            user32.UnregisterClassW(class_name, hinst)
