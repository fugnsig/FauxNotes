"""Start the FauxNotes web app.

python server.py                 # serve on port 8008 as http://notes.local:8008
python server.py --port 80       # serve on port 80 as http://notes.local
python server.py --port 9000
python server.py --notes-dir D:\\Notes
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import threading
import webbrowser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from pennotes import __version__
from pennotes.mdns import MdnsResponder, normalize_mdns_name, pick_address
from pennotes.settings import default_mdns_name, default_port, format_url, saved_dev_mode
from pennotes.store import NoteStore, default_notes_dir
from pennotes.tls import TLS_DIR
from pennotes.tray import TrayIcon
from pennotes.web import PenNotesServer, lan_addresses


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FauxNotes web app")
    parser.add_argument(
        "--host", default="0.0.0.0", help="address to listen on (default: all, so the tablet can connect)"
    )
    parser.add_argument(
        "--port",
        type=int,
        default=default_port(),
        help="port (default 8008, or PEN_NOTES_PORT; use 80 for no port in the URL)",
    )
    parser.add_argument("--notes-dir", default=None, help=f"notes folder (default {default_notes_dir()})")
    parser.add_argument(
        "--mdns-name",
        default=default_mdns_name(),
        help="friendly .local name on your Wi-Fi (default notes.local, or PEN_NOTES_MDNS_NAME)",
    )
    parser.add_argument("--no-mdns", action="store_true", help="do not advertise a .local name")
    parser.add_argument("--no-tray", action="store_true", help="do not show a system tray icon on Windows")
    parser.add_argument("--open", action="store_true", help="open FauxNotes in your browser automatically")
    parser.add_argument("--local-only", action="store_true", help="only allow this PC, not the tablet")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args(argv)

    if not (0 <= args.port <= 65535):
        print(f"Invalid port {args.port}: choose a number between 1 and 65535.", file=sys.stderr)
        return 1

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )

    cur_mdns: str | None = None
    if not args.local_only and not args.no_mdns and args.mdns_name.strip():
        try:
            cur_mdns = normalize_mdns_name(args.mdns_name)
        except ValueError as exc:
            print(f"Invalid --mdns-name: {exc}", file=sys.stderr)
            return 1

    host = "127.0.0.1" if args.local_only else args.host
    store = NoteStore(args.notes_dir)
    cur_port = args.port
    active_httpd: list[PenNotesServer | None] = [None]
    active_port: list[int] = [cur_port]
    pending_reconfig: list[tuple[int, str] | None] = [None]
    stop_requested = threading.Event()

    def request_quit() -> None:
        stop_requested.set()
        srv = active_httpd[0]
        if srv is not None:
            threading.Thread(target=srv.shutdown, daemon=True).start()

    def request_reconfig(new_port: int, new_mdns: str) -> None:
        pending_reconfig[0] = (new_port, new_mdns)
        srv = active_httpd[0]
        if srv is not None:
            threading.Thread(target=srv.shutdown, daemon=True).start()

    tray: TrayIcon | None = None
    if os.name == "nt" and not args.no_tray:
        tray = TrayIcon(
            tooltip="FauxNotes",
            on_open=lambda: webbrowser.open(format_url("localhost", active_port[0])),
            on_folder=lambda: os.startfile(str(store.root)),  # noqa: S606
            on_settings=lambda: webbrowser.open(f"{format_url('localhost', active_port[0])}/#/settings"),
            on_quit=request_quit,
        )
        if not tray.start():
            tray = None

    first_start = True
    try:
        while not stop_requested.is_set():
            pending_reconfig[0] = None
            try:
                httpd = PenNotesServer(
                    (host, cur_port),
                    store,
                    mdns_name=cur_mdns,
                    tls_dir=TLS_DIR,
                    dev_mode=saved_dev_mode(),
                    on_reconfigure=request_reconfig,
                )
            except OSError as exc:
                print(f"Could not start on port {cur_port}: {exc}", file=sys.stderr)
                print(
                    "Is FauxNotes already running? Or try another port: python server.py --port 8009", file=sys.stderr
                )
                return 1

            active_httpd[0] = httpd
            actual_port = httpd.server_port
            active_port[0] = actual_port

            mdns: MdnsResponder | None = None
            mdns_active = False
            if cur_mdns and not args.local_only and not args.no_mdns:
                mdns = MdnsResponder(cur_mdns, lan_addresses)
                mdns_active = mdns.start()
                if not mdns_active:
                    httpd.mdns_name = None

            local_url = format_url("localhost", actual_port)
            best_ip = pick_address(lan_addresses())
            easy_url = format_url(cur_mdns, actual_port) if (mdns_active and cur_mdns) else None
            if tray is not None:
                tip_url = easy_url or (format_url(best_ip, actual_port) if best_ip else local_url)
                tray.update_tooltip(f"FauxNotes - {tip_url}")

            print(f"\n  FauxNotes {__version__} is running.\n")
            print(f"  Notes folder: {store.root}\n")
            print(f"  On this PC:   {local_url}")
            if not args.local_only:
                if easy_url:
                    print(f"  Easy name:    {easy_url}")
                if best_ip:
                    print(f"  On a tablet:  {format_url(best_ip, actual_port)}")
                print("\n  The tablet must be on the same Wi-Fi as this PC.")
            print("  Press Ctrl+C to stop.\n")

            if first_start and args.open:
                webbrowser.open(local_url)
            first_start = False

            try:
                httpd.serve_forever(poll_interval=0.5)
            except KeyboardInterrupt:
                print("\nStopped.")
                stop_requested.set()
            finally:
                active_httpd[0] = None
                if mdns is not None:
                    mdns.stop()
                httpd.server_close()

            nxt = pending_reconfig[0]
            if nxt is not None and not stop_requested.is_set():
                cur_port, cur_mdns = nxt
                continue
            break
    finally:
        if tray is not None:
            tray.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
