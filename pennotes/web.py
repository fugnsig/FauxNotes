"""The local web server the tablet opens in its browser.

Standard library only. It serves the app's static files and a small JSON
API over the notes folder. It is designed to keep running whatever a
client sends: every request is size-limited, validated, and any error is
answered with a JSON message instead of crashing the server.
"""

from __future__ import annotations

import contextlib
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import socketserver
import ssl
import sys
import threading
import time
from collections.abc import Callable, Iterable
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__
from .mdns import normalize_mdns_name, pick_address
from .qr import qr_svg
from .settings import (
    default_mdns_name,
    format_url,
    hash_pin,
    load_settings,
    save_settings,
    saved_note_pin_hash,
    saved_pin_hash,
    verify_pin,
)
from .store import APP_DIR, InvalidNoteId, NoteNotFound, NoteStore, RevisionConflict, StoreError
from .tls import ca_der, ensure_certificates
from .validation import (
    ValidationError,
    clean_client_id,
    clean_folder,
    clean_title,
    parse_live_event,
    parse_save_payload,
)

log = logging.getLogger("pennotes.web")

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
MAX_BODY_BYTES = 48 * 1024 * 1024
MAX_SMALL_BODY = 64 * 1024
MAX_LIVE_BODY = 256 * 1024
REQUEST_TIMEOUT_S = 60
SESSION_COOKIE = "pennotes_session"
NOTES_COOKIE = "fauxnotes_notes"
NOTE_UNLOCK_S = 10 * 60  # locked notes stay open on a device this long after their last use
NOTE_PIN_RE = re.compile(r"^[0-9]{4,12}$")
LIVE_CONTENT_KINDS = ("stroke-live", "stroke-end")

# Fixed types: on Windows, Python's guess for .js can come from the registry
# and be text/plain, which stops browsers running the app.
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
}

CSP = (
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; "
    "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; "
    "frame-ancestors 'none'; form-action 'self'"
)

NOTE_RE = re.compile(r"^/api/notes/([^/]+)$")
LIVE_RE = re.compile(r"^/api/notes/([^/]+)/live$")
PAGE_RE = re.compile(r"^/api/notes/([^/]+)/pages/([0-9]{1,5})\.png$")
PDF_RE = re.compile(r"^/api/notes/([^/]+)/note\.pdf$")
TRASH_ITEM_RE = re.compile(r"^/api/trash/([^/]+)/(page\.png|restore)$")


class HttpError(Exception):
    def __init__(self, status: HTTPStatus, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def build_static_index(static_dir: Path) -> dict[str, Path]:
    """Map URL paths to files, built once. Requests can only ever reach a file
    in this map, so path tricks like /static/../x have nothing to find."""
    index: dict[str, Path] = {}
    if not static_dir.is_dir():
        return index
    for p in static_dir.rglob("*"):
        if p.is_file() and p.suffix in CONTENT_TYPES:
            rel = p.relative_to(static_dir).as_posix()
            index["/static/" + rel] = p
    if (static_dir / "index.html").is_file():
        index["/"] = static_dir / "index.html"
        index["/index.html"] = static_dir / "index.html"
    if (static_dir / "favicon.ico").is_file():
        index["/favicon.ico"] = static_dir / "favicon.ico"
    if (static_dir / "sw.js").is_file():
        index["/sw.js"] = static_dir / "sw.js"
    return index


def host_allowed(host_header: str | None, extra_names: set[str]) -> bool:
    """Accept IP addresses, localhost and this computer's own names.

    Rejecting other names blocks DNS-rebinding attacks, where a web page on
    the internet points its own domain at this PC to read the notes.
    """
    if not host_header:
        return False
    host = host_header.strip().lower()
    if host.startswith("["):
        end = host.find("]")
        if end == -1:
            return False
        name = host[1:end]
    else:
        name = host.rsplit(":", 1)[0] if host.count(":") == 1 else host
    if not name:
        return False
    try:
        ipaddress.ip_address(name)
        return True
    except ValueError:
        pass
    name = name.rstrip(".")
    return name in extra_names or name == "localhost" or name.endswith(".localhost")


def local_names() -> set[str]:
    names = {"localhost"}
    try:
        h = socket.gethostname().lower()
        names.update({h, h + ".local", h + ".lan", h + ".home"})
    except OSError:
        pass
    return names


LOG_FILE = APP_DIR / "logs" / "fauxnotes.log"
_dev_handlers: list[logging.Handler] = []  # holds the log file handler while developer mode is on


def set_dev_mode(on: bool) -> None:
    """Developer mode: log every request, TLS handshake and client-reported error to a file."""
    pkg = logging.getLogger("pennotes")
    if on and not _dev_handlers:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(LOG_FILE, maxBytes=2_000_000, backupCount=2, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
        _dev_handlers.append(handler)
        pkg.addHandler(handler)
        pkg.setLevel(logging.DEBUG)
        log.info(
            "Developer mode on: FauxNotes %s, Python %s, %s", __version__, sys.version.split()[0], ssl.OPENSSL_VERSION
        )
    elif not on and _dev_handlers:
        log.info("Developer mode off")
        old = _dev_handlers.pop()
        pkg.removeHandler(old)
        old.close()
        pkg.setLevel(logging.NOTSET)


class EventHub:
    """In-memory pub/sub for live Server-Sent Events across connected devices."""

    MAX_RECENT = 256

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._seq = 0
        self._recent: list[tuple[int, dict[str, Any]]] = []
        self._anon_subscribers = 0
        self._device_counts: dict[str, int] = {}
        self._closed = False

    def _count_locked(self) -> int:
        return len(self._device_counts) + self._anon_subscribers

    @property
    def seq(self) -> int:
        with self._cond:
            return self._seq

    @property
    def subscribers(self) -> int:
        with self._cond:
            return self._count_locked()

    def _publish_locked(
        self,
        kind: str,
        note_id: str = "",
        revision: int = 0,
        *,
        client_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._seq += 1
        ev: dict[str, Any] = {"seq": self._seq, "kind": kind}
        if note_id:
            ev["id"] = note_id
        if revision:
            ev["revision"] = revision
        if client_id:
            ev["clientId"] = client_id
        if extra:
            ev.update(extra)
        self._recent.append((self._seq, ev))
        if len(self._recent) > self.MAX_RECENT:
            self._recent = self._recent[-self.MAX_RECENT :]
        self._cond.notify_all()
        return ev

    def publish(
        self,
        kind: str,
        note_id: str = "",
        revision: int = 0,
        *,
        client_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._cond:
            return self._publish_locked(kind, note_id, revision, client_id=client_id, extra=extra)

    def connect(self, device_id: str | None = None) -> tuple[int, int]:
        """Register an SSE subscriber and broadcast updated unique-device count. Returns (seq, count)."""
        with self._cond:
            prev = self._count_locked()
            if device_id:
                self._device_counts[device_id] = self._device_counts.get(device_id, 0) + 1
            else:
                self._anon_subscribers += 1
            count = self._count_locked()
            if count != prev or self._seq == 0:
                ev = self._publish_locked("presence", extra={"clients": count})
                return int(ev["seq"]), count
            return self._seq, count

    def disconnect(self, device_id: str | None = None) -> int:
        """Unregister an SSE subscriber and broadcast updated unique-device count."""
        with self._cond:
            prev = self._count_locked()
            if device_id:
                remaining = self._device_counts.get(device_id, 0) - 1
                if remaining > 0:
                    self._device_counts[device_id] = remaining
                else:
                    self._device_counts.pop(device_id, None)
            else:
                self._anon_subscribers = max(0, self._anon_subscribers - 1)
            count = self._count_locked()
            if not self._closed and count != prev:
                self._publish_locked("presence", extra={"clients": count})
            return count

    def wait_since(self, last_seq: int, timeout: float = 20.0) -> tuple[int, list[dict[str, Any]], bool, bool]:
        with self._cond:
            if not self._closed and self._seq <= last_seq and timeout > 0:
                self._cond.wait(timeout=timeout)
            if self._closed:
                return self._seq, [], True, False
            if self._seq <= last_seq:
                return last_seq, [], False, False
            oldest = self._recent[0][0] if self._recent else self._seq
            missed_gap = last_seq > 0 and oldest > last_seq + 1
            events = [ev for s, ev in self._recent if s > last_seq]
            return self._seq, events, False, missed_gap

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()


class PenNotesServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows, SO_REUSEADDR would let a second copy silently share the port,
    # so there we ask for exclusive use instead.
    allow_reuse_address = os.name != "nt"
    request_queue_size = 64

    def __init__(
        self,
        address: tuple[str, int],
        store: NoteStore,
        *,
        static_dir: Path = STATIC_DIR,
        extra_names: Iterable[str] | None = None,
        mdns_name: str | None = None,
        on_reconfigure: Callable[[int, str], None] | None = None,
        pin_hash: str | None = None,
        tls_dir: Path | None = None,
        dev_mode: bool = False,
        note_pin_hash: str | None = None,
    ) -> None:
        self.store = store
        self.static_index = build_static_index(static_dir)
        self.allowed_names = local_names()
        self.mdns_name: str | None = None
        self.on_reconfigure = on_reconfigure
        self.pin_hash = saved_pin_hash() if pin_hash is None else pin_hash
        self._sessions: dict[str, None] = {}  # dict keeps login order, so the oldest is dropped first
        self._sessions_lock = threading.Lock()
        # Guesses are checked one at a time and each failure waits longer, so
        # parallel requests cannot brute-force a short passcode.
        self._unlock_lock = threading.Lock()
        self._failed_unlocks = 0
        # Locked notes: one PIN for all of them, and per-device unlocks that expire.
        self.note_pin_hash = saved_note_pin_hash() if note_pin_hash is None else note_pin_hash
        self._note_sessions: dict[str, float] = {}
        # Wrong note PINs have their own count, so nothing else can reset it between guesses.
        self._note_pin_lock = threading.Lock()
        self._note_pin_fails = 0
        self._note_pin_blocked_until = 0.0
        self._locked_ids: set[str] | None = None  # filled on first use; keeps live sync from reading disk
        self.events = EventHub()
        if mdns_name:
            cleaned_mdns = mdns_name.strip().lower().rstrip(".")
            if cleaned_mdns:
                self.mdns_name = cleaned_mdns
                self.allowed_names.add(cleaned_mdns)
        for name in extra_names or ():
            cleaned = name.strip().lower().rstrip(".")
            if cleaned:
                self.allowed_names.add(cleaned)
        super().__init__(address, Handler)
        self.dev_mode = dev_mode
        set_dev_mode(dev_mode)
        # HTTPS shares the port with HTTP: plain HTTP stays available to set up a tablet.
        self.tls_dir = tls_dir
        self.ssl_context: ssl.SSLContext | None = None
        if tls_dir is not None:
            names = self.allowed_names | set(lan_addresses()) | {"127.0.0.1"}
            try:
                self.ssl_context = ensure_certificates(tls_dir, names)
                log.info("HTTPS on port %s for %s", self.server_port, ", ".join(sorted(names)))
            except (OSError, ValueError, ssl.SSLError):
                log.exception("Could not set up HTTPS; serving HTTP only")

    def finish_request(self, request: Any, client_address: Any) -> None:
        if self.ssl_context is None:
            super().finish_request(request, client_address)
            return
        request.settimeout(REQUEST_TIMEOUT_S)
        try:
            is_tls = request.recv(1, socket.MSG_PEEK) == b"\x16"  # TLS handshake record
        except OSError:
            return  # connection opened and dropped without a request: normal for browsers
        if is_tls:
            try:
                request = self.ssl_context.wrap_socket(request, server_side=True)
            except (OSError, ssl.SSLError) as exc:
                log.info("TLS handshake from %s failed: %s", client_address[0], exc)
                return
            log.debug("TLS %s from %s", request.version(), client_address[0])
        try:
            super().finish_request(request, client_address)
        finally:
            if is_tls:
                with contextlib.suppress(OSError):
                    request.close()

    def create_session(self) -> str:
        token = secrets.token_urlsafe(32)
        with self._sessions_lock:
            if len(self._sessions) >= 64:
                self._sessions.pop(next(iter(self._sessions)))
            self._sessions[token] = None
        return token

    def has_session(self, token: str | None) -> bool:
        if not token:
            return False
        with self._sessions_lock:
            return token in self._sessions

    def drop_session(self, token: str | None) -> None:
        if not token:
            return
        with self._sessions_lock:
            self._sessions.pop(token, None)

    def clear_sessions(self) -> None:
        with self._sessions_lock:
            self._sessions.clear()

    def check_unlock(self, pin: str) -> bool:
        with self._unlock_lock:
            if not self.pin_hash or verify_pin(pin, self.pin_hash):
                self._failed_unlocks = 0
                return True
            self._failed_unlocks += 1
            time.sleep(min(0.35 * self._failed_unlocks, 5.0))
            return False

    def check_note_pin(self, pin: str) -> bool:
        """Check one guess at a time; from the 5th wrong guess in a row, refuse all guesses
        for 1 minute, then 2, 4… up to an hour, so a 4-digit PIN takes months to guess."""
        with self._note_pin_lock:
            wait = self._note_pin_blocked_until - time.monotonic()
            if wait > 0:
                raise HttpError(
                    HTTPStatus.TOO_MANY_REQUESTS,
                    f"too many wrong PINs: try again in {max(1, round(wait / 60))} min",
                )
            if self.note_pin_hash and verify_pin(pin, self.note_pin_hash):
                self._note_pin_fails = 0
                return True
            self._note_pin_fails += 1
            if self._note_pin_fails >= 5:
                self._note_pin_blocked_until = time.monotonic() + min(60 * 2 ** (self._note_pin_fails - 5), 3600)
            else:
                time.sleep(0.5)
            return False

    def create_note_session(self) -> str:
        token = secrets.token_urlsafe(32)
        with self._sessions_lock:
            now = time.monotonic()
            self._note_sessions = {t: exp for t, exp in self._note_sessions.items() if exp > now}
            self._note_sessions[token] = now + NOTE_UNLOCK_S
        return token

    def note_session_ok(self, token: str | None) -> bool:
        """True while the device's unlock is fresh; each use extends it."""
        if not token:
            return False
        with self._sessions_lock:
            now = time.monotonic()
            if self._note_sessions.get(token, 0.0) <= now:
                self._note_sessions.pop(token, None)
                return False
            self._note_sessions[token] = now + NOTE_UNLOCK_S
            return True

    def drop_note_session(self, token: str | None) -> None:
        with self._sessions_lock:
            self._note_sessions.pop(token or "", None)

    def locked_ids(self) -> set[str]:
        if self._locked_ids is None:
            self._locked_ids = {n["id"] for n in self.store.list_notes() if n.get("locked")}
        return self._locked_ids

    def server_close(self) -> None:
        self.events.close()
        super().server_close()

    def connect_info(self) -> dict[str, Any]:
        """Addresses for opening this server on a tablet or phone."""
        port = self.server_port
        addrs = lan_addresses()
        best_ip = pick_address(addrs) or (addrs[0] if addrs else "127.0.0.1")
        ip_url = format_url(best_ip, port)
        easy_url = format_url(self.mdns_name, port) if self.mdns_name else None
        return {
            "port": port,
            "local_url": format_url("localhost", port),
            "easy_url": easy_url,
            "ip_url": ip_url,
            "primary_url": easy_url or ip_url,
            "secure": self.ssl_context is not None,
            "mdns_name": self.mdns_name,
            "notes_dir": str(self.store.root),
        }

    def can_bind_port(self, port: int) -> bool:
        """Check whether ``port`` is free to bind on this server's interface."""
        if port == self.server_port:
            return True
        host = str(self.server_address[0])
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((host, port))
                return True
            except OSError:
                return False

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        # Skip HTTPServer.server_bind: its reverse DNS lookup can stall startup on Windows.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = int(port)

    def handle_error(self, request: Any, client_address: Any) -> None:
        # Never print tracebacks for dropped connections; log anything else.
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionError, TimeoutError, OSError)):
            return
        log.error("Unhandled error serving %s", client_address, exc_info=exc)


class Handler(BaseHTTPRequestHandler):
    server: PenNotesServer
    protocol_version = "HTTP/1.1"
    server_version = f"FauxNotes/{__version__}"
    sys_version = ""
    timeout = REQUEST_TIMEOUT_S
    error_content_type = "application/json"
    error_message_format = '{"error": "%(message)s"}'

    # ------------------------------------------------------------ plumbing
    def parse_request(self) -> bool:
        if not super().parse_request():
            return False
        if self.request_version == "HTTP/0.9":
            # The standard library still accepts "GET /path" with no version and
            # then answers with a bare body and no status line. No browser sends
            # that, so refuse it with a normal error response instead.
            self.close_connection = True
            self.send_error(HTTPStatus.BAD_REQUEST, "HTTP/0.9 requests are not supported")
            return False
        return True

    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        # The standard library sends errors for malformed request lines (e.g. an
        # empty method) as bare HTTP/0.9 bodies; always include a status line.
        if self.request_version == "HTTP/0.9":
            self.request_version = "HTTP/1.0"
        super().send_error(code, message, explain)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        log.debug("%s %s", self.address_string(), format % args)

    def _send(
        self,
        status: HTTPStatus,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: HTTPStatus, obj: Any, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", extra_headers=extra_headers)

    def _session_token(self) -> str | None:
        return self._cookie(SESSION_COOKIE)

    def _cookie(self, name: str) -> str | None:
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        jar: SimpleCookie = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:  # noqa: BLE001
            return None
        morsel = jar.get(name)
        return morsel.value if morsel is not None else None

    def _from_this_pc(self) -> bool:
        try:
            ip = ipaddress.ip_address(self.client_address[0])
        except ValueError:
            return False
        return ip.is_loopback or str(ip) in lan_addresses()

    def _notes_unlocked(self) -> bool:
        return self.server.note_session_ok(self._cookie(NOTES_COOKIE))

    def _guard_locked(self, note_id: str) -> None:
        """Refuse a locked note's content until this device has entered the note PIN."""
        self._guard_meta(self.server.store.get_meta(note_id))

    def _guard_meta(self, meta: dict[str, Any]) -> None:
        if meta.get("locked") and not self._notes_unlocked():
            raise HttpError(HTTPStatus.LOCKED, "this note is locked", locked=True)

    def _notes_cookie(self, token: str) -> dict[str, str]:
        age = f"; Max-Age={NOTE_UNLOCK_S}" if token else "; Max-Age=0"
        return {"Set-Cookie": f"{NOTES_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/{age}"}

    def _is_unlocked(self) -> bool:
        if not self.server.pin_hash:
            return True
        return self.server.has_session(self._session_token())

    def _error(self, err: HttpError) -> None:
        if not getattr(self, "_body_consumed", False) and (
            self.headers.get("Content-Length") is not None or self.headers.get("Transfer-Encoding") is not None
        ):
            self.close_connection = True
            # Closing with unread data makes Windows reset the connection, and the client can lose
            # this reply. Read a small body first; a large one isn't worth reading.
            try:
                length = int(self.headers.get("Content-Length") or "x")
            except ValueError:
                length = -1
            if 0 <= length <= 1_000_000:
                with contextlib.suppress(OSError):
                    self.rfile.read(length)
        self._json(err.status, {"error": err.message, **err.extra})

    def _read_body(self, limit: int) -> bytes:
        if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
            raise HttpError(HTTPStatus.LENGTH_REQUIRED, "chunked uploads are not supported")
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            raise HttpError(HTTPStatus.LENGTH_REQUIRED, "Content-Length is required")
        try:
            length = int(raw_len.strip())
        except ValueError:
            raise HttpError(HTTPStatus.BAD_REQUEST, "bad Content-Length") from None
        if length < 0:
            raise HttpError(HTTPStatus.BAD_REQUEST, "bad Content-Length")
        if length > limit:
            self.close_connection = True
            raise HttpError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "request is too large")
        chunks = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 1 << 20))
            if not chunk:
                self.close_connection = True
                raise HttpError(HTTPStatus.BAD_REQUEST, "request body ended early")
            chunks.append(chunk)
            remaining -= len(chunk)
        self._body_consumed = True
        return b"".join(chunks)

    def _read_json(self, limit: int) -> Any:
        ctype = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            # Requiring JSON means other web sites cannot post here without a
            # CORS preflight, which this server never approves.
            self.close_connection = True
            raise HttpError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "send JSON")
        body = self._read_body(limit)
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise HttpError(HTTPStatus.BAD_REQUEST, "body is not valid JSON") from None

    def _check_request(self) -> str:
        if not host_allowed(self.headers.get("Host"), self.server.allowed_names):
            raise HttpError(HTTPStatus.MISDIRECTED_REQUEST, "unrecognised host name")
        origin = self.headers.get("Origin")
        if origin and self.command not in ("GET", "HEAD"):
            o = urlsplit(origin)
            if o.netloc.lower() != (self.headers.get("Host") or "").lower():
                raise HttpError(HTTPStatus.FORBIDDEN, "cross-site request refused")
        try:
            path = unquote(urlsplit(self.path).path, errors="strict")
        except (UnicodeDecodeError, ValueError):
            raise HttpError(HTTPStatus.BAD_REQUEST, "bad path") from None
        if "\x00" in path or len(path) > 2048:
            raise HttpError(HTTPStatus.BAD_REQUEST, "bad path")
        return path

    def _dispatch(self, method: str) -> None:
        self._body_consumed = False
        try:
            path = self._check_request()
            self._route(method, path)
        except HttpError as err:
            self._error(err)
        except InvalidNoteId:
            self._error(HttpError(HTTPStatus.BAD_REQUEST, "invalid note id"))
        except NoteNotFound:
            self._error(HttpError(HTTPStatus.NOT_FOUND, "note not found"))
        except RevisionConflict as exc:
            self._error(
                HttpError(
                    HTTPStatus.CONFLICT,
                    "this note was changed on another device",
                    current_revision=exc.current,
                )
            )
        except ValidationError as exc:
            self._error(HttpError(HTTPStatus.UNPROCESSABLE_ENTITY, str(exc)))
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except (StoreError, OSError):
            log.exception("Storage error on %s %s", method, self.path)
            self._error(HttpError(HTTPStatus.INTERNAL_SERVER_ERROR, "could not read or write the notes folder"))
        except Exception:  # one bad request must never stop the server
            log.exception("Unexpected error on %s %s", method, self.path)
            self._error(HttpError(HTTPStatus.INTERNAL_SERVER_ERROR, "unexpected server error"))

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self._dispatch("OPTIONS")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    # --------------------------------------------------------------- routes
    def _route(self, method: str, path: str) -> None:
        store = self.server.store
        if method in ("GET", "HEAD") and path in self.server.static_index:
            file = self.server.static_index[path]
            extra = {"Service-Worker-Allowed": "/"} if path == "/sw.js" else None
            body = file.read_bytes()
            if file.suffix == ".html":
                # Stamped when served, so a device shows the version of the page it actually has.
                body = body.replace(b"__FAUXNOTES_VERSION__", __version__.encode())
            self._send(HTTPStatus.OK, body, CONTENT_TYPES[file.suffix], extra)
            return

        if path == "/api/health" and method in ("GET", "HEAD"):
            self._json(HTTPStatus.OK, {"ok": True, "version": __version__})
            return

        if path == "/api/auth/status" and method in ("GET", "HEAD"):
            self._json(
                HTTPStatus.OK,
                {"pin_enabled": bool(self.server.pin_hash), "locked": not self._is_unlocked()},
            )
            return

        if path == "/api/auth/unlock" and method == "POST":
            data = self._read_json(MAX_SMALL_BODY)
            pin = data.get("pin", "") if isinstance(data, dict) else ""
            if not isinstance(pin, str):
                raise ValidationError("passcode must be text")
            if not self.server.check_unlock(pin):
                raise HttpError(HTTPStatus.UNAUTHORIZED, "incorrect passcode")
            token = self.server.create_session()
            cookie = f"{SESSION_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/"
            self._json(HTTPStatus.OK, {"unlocked": True}, extra_headers={"Set-Cookie": cookie})
            return

        if path == "/api/auth/lock" and method == "POST":
            self.server.drop_session(self._session_token())
            cookie = f"{SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
            self._json(HTTPStatus.OK, {"locked": bool(self.server.pin_hash)}, extra_headers={"Set-Cookie": cookie})
            return

        if not self._is_unlocked():
            raise HttpError(HTTPStatus.UNAUTHORIZED, "passcode required")

        if path == "/api/connect" and method in ("GET", "HEAD"):
            self._json(HTTPStatus.OK, self.server.connect_info())
            return

        if path == "/api/connect/ca.crt" and method in ("GET", "HEAD") and self.server.tls_dir is not None:
            self._send(
                HTTPStatus.OK,
                ca_der(self.server.tls_dir),
                "application/x-x509-ca-cert",
                {"Content-Disposition": 'attachment; filename="FauxNotes-CA.crt"'},
            )
            return

        if path == "/api/debug/log" and method == "POST":
            if not self.server.dev_mode:
                raise HttpError(HTTPStatus.NOT_FOUND, "developer mode is off")
            data = self._read_json(MAX_SMALL_BODY)
            entries = data.get("entries") if isinstance(data, dict) else None
            if not isinstance(entries, list):
                raise ValidationError("entries must be a list")
            for entry in entries[:100]:
                if isinstance(entry, str):
                    # Escaped so a client cannot forge extra log lines.
                    log.info("client %s: %s", self.client_address[0], entry[:4000].encode("unicode_escape").decode())
            self._json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/events" and method == "GET":
            self._serve_events()
            return

        if path == "/api/connect/qr.svg" and method in ("GET", "HEAD"):
            info = self.server.connect_info()
            # Use the IP URL for the QR code so it works on every Android version
            # (even older phones or routers that don't forward mDNS).
            svg = qr_svg(info["ip_url"]).encode("utf-8")
            self._send(HTTPStatus.OK, svg, "image/svg+xml; charset=utf-8")
            return

        if path == "/api/trash":
            if method in ("GET", "HEAD"):
                self._json(HTTPStatus.OK, {**store.trash_info(), "items": store.list_trash()})
                return
            if method == "DELETE":
                # Erasing for good is for the PC itself, not any device on the Wi-Fi.
                if not self._from_this_pc():
                    raise HttpError(HTTPStatus.FORBIDDEN, "empty the trash on the PC itself")
                self._json(HTTPStatus.OK, store.empty_trash())
                return
            raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")

        m = TRASH_ITEM_RE.match(path)
        if m:
            name, wanted = m.groups()
            self._guard_meta(store.trashed_meta(name))
            if wanted == "page.png" and method in ("GET", "HEAD"):
                png = store.trashed_png(name)
                if png is None:
                    raise HttpError(HTTPStatus.NOT_FOUND, "page picture not found")
                self._send(HTTPStatus.OK, png.read_bytes(), "image/png")
                return
            if wanted == "restore" and method == "POST":
                back = store.restore(name)
                if back["locked"]:
                    self.server.locked_ids().add(back["id"])
                self.server.events.publish("created", back["id"], back["revision"], client_id=self._client_id())
                self._json(HTTPStatus.OK, back)
                return
            raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")

        if path == "/api/settings":
            if method in ("GET", "HEAD"):
                self._json(
                    HTTPStatus.OK,
                    {
                        "port": self.server.server_port,
                        "mdns_name": self.server.mdns_name or "notes.local",
                        "can_change": self.server.on_reconfigure is not None,
                        "pin_enabled": bool(self.server.pin_hash),
                        "trash": store.trash_info(),
                        "dev_mode": self.server.dev_mode,
                    },
                )
                return
            if method == "PUT":
                data = self._read_json(MAX_SMALL_BODY)
                if not isinstance(data, dict):
                    raise ValidationError("settings must be an object")
                raw_port = data.get("port", self.server.server_port)
                if isinstance(raw_port, bool) or not isinstance(raw_port, int) or not (1 <= raw_port <= 65535):
                    raise ValidationError("port must be a whole number between 1 and 65535")
                raw_name = data.get("mdns_name", self.server.mdns_name or "notes.local")
                if not isinstance(raw_name, str):
                    raise ValidationError("easy name must be text")
                try:
                    clean_mdns = normalize_mdns_name(raw_name)
                except ValueError as exc:
                    raise ValidationError(str(exc)) from exc
                # A request that leaves the name out (e.g. a developer-mode toggle) is not a name change.
                net_changed = raw_port != self.server.server_port or (
                    "mdns_name" in data and clean_mdns != self.server.mdns_name
                )
                if net_changed:
                    if self.server.on_reconfigure is None:
                        raise HttpError(HTTPStatus.BAD_REQUEST, "port cannot be changed in this mode")
                    if not self.server.can_bind_port(raw_port):
                        raise HttpError(
                            HTTPStatus.CONFLICT,
                            f"Another program on your computer is already using port {raw_port}. "
                            "Try a different number, such as 8008 or 8080.",
                        )
                new_pin_hash: str | None = None
                if "pin" in data:
                    raw_pin = data["pin"]
                    if not isinstance(raw_pin, str):
                        raise ValidationError("passcode must be text")
                    trimmed = raw_pin.strip()
                    if trimmed and (len(trimmed) < 4 or len(trimmed) > 64):
                        raise ValidationError("passcode must be between 4 and 64 characters")
                    new_pin_hash = hash_pin(trimmed) if trimmed else ""
                dev_mode = data.get("dev_mode")
                if dev_mode is not None and not isinstance(dev_mode, bool):
                    raise ValidationError("dev_mode must be true or false")
                save_settings(raw_port, clean_mdns, pin_hash=new_pin_hash, dev_mode=dev_mode)
                if dev_mode is not None:
                    self.server.dev_mode = dev_mode
                    set_dev_mode(dev_mode)
                # Only touch the live passcode once everything is checked and saved.
                pin_changed = new_pin_hash is not None
                extra_headers: dict[str, str] | None = None
                if new_pin_hash is not None:
                    self.server.pin_hash = new_pin_hash
                    self.server.clear_sessions()
                    if new_pin_hash:
                        token = self.server.create_session()
                        extra_headers = {"Set-Cookie": f"{SESSION_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/"}
                self._json(
                    HTTPStatus.OK,
                    {
                        "port": raw_port,
                        "mdns_name": clean_mdns,
                        "pin_enabled": bool(self.server.pin_hash),
                        "pin_changed": pin_changed,
                        "dev_mode": self.server.dev_mode,
                        "changed": net_changed,
                        "local_url": format_url("localhost", raw_port),
                        "easy_url": format_url(clean_mdns, raw_port),
                    },
                    extra_headers=extra_headers,
                )
                if net_changed and self.server.on_reconfigure is not None:
                    reconfig = self.server.on_reconfigure
                    threading.Timer(0.15, reconfig, args=(raw_port, clean_mdns)).start()
                return
            raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")

        if path == "/api/locked" and method in ("GET", "HEAD"):
            self._json(HTTPStatus.OK, {"pin_set": bool(self.server.note_pin_hash), "unlocked": self._notes_unlocked()})
            return

        if path in ("/api/locked/pin", "/api/locked/unlock") and method == "POST":
            data = self._read_json(MAX_SMALL_BODY)
            pin = data.get("pin", "") if isinstance(data, dict) else ""
            if not isinstance(pin, str):
                raise ValidationError("PIN must be text")
            if path == "/api/locked/pin":
                # Setting the first PIN only: changing it needs the old one, via unlock and settings.json.
                if self.server.note_pin_hash:
                    raise HttpError(HTTPStatus.CONFLICT, "a PIN is already set")
                if not NOTE_PIN_RE.match(pin):
                    raise ValidationError("PIN must be 4 to 12 digits")
                new_hash = hash_pin(pin)
                cur = load_settings()
                save_settings(
                    int(cur.get("port") or self.server.server_port),
                    str(cur.get("mdns_name") or self.server.mdns_name or default_mdns_name()),
                    note_pin_hash=new_hash,
                )
                self.server.note_pin_hash = new_hash
            elif not self.server.note_pin_hash:
                raise HttpError(HTTPStatus.CONFLICT, "no PIN is set yet")
            elif not self.server.check_note_pin(pin):
                raise HttpError(HTTPStatus.UNAUTHORIZED, "incorrect PIN", note_pin=True)
            token = self.server.create_note_session()
            self._json(HTTPStatus.OK, {"unlocked": True}, extra_headers=self._notes_cookie(token))
            return

        if path == "/api/locked/pin" and method == "DELETE":
            # A forgotten PIN can be reset only at the PC, which can open the notes folder anyway.
            if not self._from_this_pc():
                raise HttpError(HTTPStatus.FORBIDDEN, "reset the PIN on the PC itself")
            cur = load_settings()
            save_settings(
                int(cur.get("port") or self.server.server_port),
                str(cur.get("mdns_name") or self.server.mdns_name or default_mdns_name()),
                note_pin_hash="",
            )
            self.server.note_pin_hash = ""
            self.server._note_pin_fails = 0
            self.server._note_pin_blocked_until = 0.0
            with self.server._sessions_lock:
                self.server._note_sessions.clear()
            self._json(HTTPStatus.OK, {"pin_set": False})
            return

        if path == "/api/locked/lock" and method == "POST":
            self.server.drop_note_session(self._cookie(NOTES_COOKIE))
            self._json(HTTPStatus.OK, {"unlocked": False}, extra_headers=self._notes_cookie(""))
            return

        if path == "/api/folders":
            if method == "POST":
                data = self._read_json(MAX_SMALL_BODY)
                folder = clean_folder(data.get("path") if isinstance(data, dict) else None)
                if not folder:
                    raise ValidationError("folder name is required")
                folders = store.add_folder(folder)
            elif method == "DELETE":
                folder = clean_folder(parse_qs(urlsplit(self.path).query).get("path", [""])[0])
                if not folder:
                    raise ValidationError("folder name is required")
                folders = store.remove_folder(folder)
            else:
                raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")
            self.server.events.publish("meta", client_id=self._client_id())  # other devices reload the library
            self._json(HTTPStatus.OK, {"folders": folders})
            return

        if path == "/api/notes":
            if method in ("GET", "HEAD"):
                notes = store.list_notes()
                self._json(HTTPStatus.OK, {"notes": notes, "folders": store.empty_folders(notes)})
                return
            if method == "POST":
                data = self._read_json(MAX_SMALL_BODY)
                title = data.get("title", "") if isinstance(data, dict) else ""
                folder = data.get("folder", "") if isinstance(data, dict) else ""
                pinned = data.get("pinned", False) if isinstance(data, dict) else False
                if not isinstance(pinned, bool):
                    raise ValidationError("pinned must be true or false")
                created = store.create(clean_title(title), folder=clean_folder(folder), pinned=pinned)
                self.server.events.publish(
                    "created", created["id"], int(created.get("revision", 0)), client_id=self._client_id()
                )
                self._json(HTTPStatus.CREATED, created)
                return
            raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")

        m = LIVE_RE.match(path)
        if m:
            if method != "POST":
                raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")
            note_id = m.group(1)
            store.folder(note_id)  # validate note id format without disk I/O
            if note_id in self.server.locked_ids() and not self._notes_unlocked():
                raise HttpError(HTTPStatus.LOCKED, "this note is locked", locked=True)
            ev = parse_live_event(self._read_json(MAX_LIVE_BODY))
            extra = {k: v for k, v in ev.items() if k != "kind"}
            self.server.events.publish(ev["kind"], note_id, 0, client_id=self._client_id(), extra=extra)
            self._send(HTTPStatus.NO_CONTENT, b"", "text/plain; charset=utf-8")
            return

        m = NOTE_RE.match(path)
        if m:
            note_id = m.group(1)
            if method in ("GET", "HEAD", "PUT", "DELETE"):
                self._guard_locked(note_id)
            if method in ("GET", "HEAD"):
                meta = store.get_meta(note_id)
                self._json(HTTPStatus.OK, {"note": meta, "strokes": store.get_strokes(note_id)})
                return
            if method == "PUT":
                store.folder(note_id)  # reject a bad id before reading a large body
                store.get_meta(note_id)
                payload = parse_save_payload(self._read_json(MAX_BODY_BYTES))
                saved = store.save(note_id, payload)
                self.server.events.publish(
                    "updated", note_id, int(saved.get("revision", 0)), client_id=self._client_id()
                )
                self._json(HTTPStatus.OK, saved)
                return
            if method == "PATCH":
                data = self._read_json(MAX_SMALL_BODY)
                if not isinstance(data, dict):
                    raise ValidationError("request body must be a JSON object")
                folder_arg = clean_folder(data["folder"]) if "folder" in data else None
                title_arg = clean_title(data["title"]) if "title" in data else None
                pinned_arg: bool | None = None
                if "pinned" in data:
                    if not isinstance(data["pinned"], bool):
                        raise ValidationError("pinned must be true or false")
                    pinned_arg = data["pinned"]
                locked_arg: bool | None = None
                if "locked" in data:
                    if not isinstance(data["locked"], bool):
                        raise ValidationError("locked must be true or false")
                    locked_arg = data["locked"]
                    if locked_arg and not self.server.note_pin_hash:
                        raise HttpError(HTTPStatus.CONFLICT, "set a PIN first")
                    if not locked_arg:
                        self._guard_locked(note_id)
                updated = store.update_meta(
                    note_id, folder=folder_arg, pinned=pinned_arg, title=title_arg, locked=locked_arg
                )
                if locked_arg is not None:
                    (self.server.locked_ids().add if locked_arg else self.server.locked_ids().discard)(note_id)
                self.server.events.publish(
                    "meta", note_id, int(updated.get("revision", 0)), client_id=self._client_id()
                )
                self._json(HTTPStatus.OK, updated)
                return
            if method == "DELETE":
                store.delete(note_id)
                self.server.events.publish("deleted", note_id, 0, client_id=self._client_id())
                self._json(HTTPStatus.OK, {"deleted": note_id})
                return
            raise HttpError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")

        m = PAGE_RE.match(path)
        if m and method in ("GET", "HEAD"):
            self._guard_locked(m.group(1))
            png = store.page_png(m.group(1), int(m.group(2)))
            if png is None:
                raise HttpError(HTTPStatus.NOT_FOUND, "page picture not found")
            self._send(HTTPStatus.OK, png.read_bytes(), "image/png")
            return

        m = PDF_RE.match(path)
        if m and method in ("GET", "HEAD"):
            self._guard_locked(m.group(1))
            pdf = store.pdf_path(m.group(1))
            if pdf is None:
                raise HttpError(HTTPStatus.NOT_FOUND, "PDF not found")
            title = re.sub(r"[^A-Za-z0-9 _-]", "", store.get_meta(m.group(1))["title"])[:80] or "note"
            self._send(
                HTTPStatus.OK,
                pdf.read_bytes(),
                "application/pdf",
                {"Content-Disposition": f'inline; filename="{title}.pdf"'},
            )
            return

        raise HttpError(HTTPStatus.NOT_FOUND, "not found")

    def _client_id(self) -> str | None:
        return clean_client_id(self.headers.get("X-Client-Id"))

    def _write_sse_event(self, ev: dict[str, Any]) -> None:
        seq = ev.get("seq")
        payload = json.dumps(ev, separators=(",", ":"))
        frame = f"id: {seq}\ndata: {payload}\n\n" if seq else f"data: {payload}\n\n"
        self.wfile.write(frame.encode("utf-8"))

    def _serve_events(self) -> None:
        self.close_connection = True
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        raw_last = (self.headers.get("Last-Event-ID") or "").strip()
        resume_seq = 0
        if raw_last.isdigit():
            resume_seq = int(raw_last)

        qs = parse_qs(urlsplit(self.path).query)
        raw_device = (qs.get("device") or [""])[0]
        device_id = clean_client_id(raw_device)

        with contextlib.suppress(OSError):
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)

        notes_token = self._cookie(NOTES_COOKIE)

        def visible(ev: dict[str, Any]) -> bool:
            # Strokes of a locked note go only to devices that unlocked it before connecting.
            if ev.get("kind") not in LIVE_CONTENT_KINDS or ev.get("id") not in self.server.locked_ids():
                return True
            return self.server.note_session_ok(notes_token)

        hub = self.server.events
        connect_seq, client_count = hub.connect(device_id)
        try:
            self.wfile.write(b": connected\n\n")
            if resume_seq > 0 and resume_seq < connect_seq:
                last_seq, replay, closed, missed_gap = hub.wait_since(resume_seq, timeout=0.0)
                if closed:
                    return
                if missed_gap:
                    self._write_sse_event({"seq": last_seq, "kind": "resync", "clients": client_count})
                else:
                    for ev in replay:
                        if visible(ev):
                            self._write_sse_event(ev)
                self.wfile.flush()
            else:
                last_seq = connect_seq
                self._write_sse_event({"seq": connect_seq, "kind": "presence", "clients": client_count})
                self.wfile.flush()

            while True:
                last_seq, events, closed, missed_gap = hub.wait_since(last_seq, timeout=10.0)
                if closed:
                    return
                if missed_gap:
                    self._write_sse_event({"seq": last_seq, "kind": "resync", "clients": hub.subscribers})
                elif events:
                    for ev in events:
                        if visible(ev):
                            self._write_sse_event(ev)
                else:
                    self.wfile.write(b": ping\n\n")
                self.wfile.flush()
        except OSError:
            return
        finally:
            hub.disconnect(device_id)


def lan_addresses() -> list[str]:
    """Best guess at this computer's addresses on the home network."""
    found: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # no packet is sent for UDP connect
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addr = str(info[4][0])
            if addr not in found:
                found.append(addr)
    except OSError:
        pass
    return [a for a in found if not a.startswith("127.")] or ["127.0.0.1"]
