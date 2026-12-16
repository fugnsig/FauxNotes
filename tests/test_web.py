from __future__ import annotations

import json
import socket
import threading

import pytest

from pennotes.web import host_allowed
from tests.conftest import PNG, Client, payload
from tests.test_pdf import check_pdf_structure


def raw_request(port: int, data: bytes, read_timeout: float = 5) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=read_timeout) as s:
        s.sendall(data)
        s.shutdown(socket.SHUT_WR)
        out = b""
        try:
            while chunk := s.recv(65536):
                out += chunk
        except (TimeoutError, ConnectionResetError):
            pass
        return out


def assert_healthy(client: Client) -> None:
    status, body = client.json("GET", "/api/health")
    assert status == 200
    assert body["ok"] is True


def test_full_flow(client: Client) -> None:
    status, meta = client.json("POST", "/api/notes", {"title": "Hello"})
    assert status == 201
    nid = meta["id"]
    status, saved = client.json("PUT", f"/api/notes/{nid}", payload(2, revision=0))
    assert status == 200
    assert saved["revision"] == 1
    status, data = client.json("GET", f"/api/notes/{nid}")
    assert data["note"]["page_count"] == 2
    assert len(data["strokes"]["pages"]) == 2
    status, hdrs, body = client.request("GET", f"/api/notes/{nid}/pages/2.png")
    assert status == 200
    assert hdrs["content-type"] == "image/png"
    assert body == PNG
    status, hdrs, body = client.request("GET", f"/api/notes/{nid}/note.pdf")
    assert status == 200
    assert hdrs["content-type"] == "application/pdf"
    check_pdf_structure(body, 2)
    status, listing = client.json("GET", "/api/notes")
    assert [n["id"] for n in listing["notes"]] == [nid]
    status, _ = client.json("PUT", f"/api/notes/{nid}", payload(1, revision=0))
    assert status == 409
    status, _ = client.json("DELETE", f"/api/notes/{nid}")
    assert status == 200
    assert client.json("GET", f"/api/notes/{nid}")[0] == 404


@pytest.mark.parametrize(
    ("path", "ctype"),
    [
        ("/", "text/html"),
        ("/index.html", "text/html"),
        ("/static/js/app.js", "text/javascript"),
        ("/static/js/ink.js", "text/javascript"),
        ("/static/css/app.css", "text/css"),
        ("/static/manifest.webmanifest", "application/manifest+json"),
        ("/static/icon.svg", "image/svg+xml"),
    ],
)
def test_static_files(client: Client, path: str, ctype: str) -> None:
    status, hdrs, body = client.request("GET", path)
    assert status == 200
    assert hdrs["content-type"].startswith(ctype)
    assert body
    assert hdrs["x-content-type-options"] == "nosniff"
    assert "default-src 'self'" in hdrs["content-security-policy"]


TRAVERSAL = [
    "/static/../server.py",
    "/static/..%2fserver.py",
    "/static/%2e%2e/%2e%2e/etc/passwd",
    "/static/..\\..\\server.py",
    "/static/js/../../pennotes/store.py",
    "/../../etc/passwd",
    "//etc/passwd",
    "/static/js/app.js%00.png",
    "/api/notes/..%2f..%2fetc",
    "/api/notes/%2e%2e",
    "/api/notes/..",
    "/api/notes/....//....//etc/pages/1.png",
    "/api/notes/..%5c..%5cWindows/note.pdf",
    "/api/notes/%00/pages/1.png",
    "/api/notes/C:%5cWindows/pages/1.png",
    "/api/notes/a/pages/../../../../server.py",
    "/api/notes/.trash/pages/1.png",
]


@pytest.mark.parametrize("path", TRAVERSAL)
def test_path_traversal_is_refused(client: Client, path: str) -> None:
    status, _, body = client.request("GET", path)
    assert status in (400, 404)
    assert b"import" not in body
    assert b"root:" not in body


def test_bad_host_header_is_refused(client: Client) -> None:
    status, _, _ = client.request("GET", "/api/notes", headers={"Host": "evil.example.com"})
    assert status == 421


def test_cross_site_post_is_refused(client: Client) -> None:
    status, _, _ = client.request("POST", "/api/notes", {"title": "x"}, headers={"Origin": "http://evil.example.com"})
    assert status == 403


def test_form_post_is_refused(client: Client) -> None:
    status, _, _ = client.request(
        "POST", "/api/notes", raw=b"title=x", headers={"Content-Type": "application/x-www-form-urlencoded"}
    )
    assert status == 415


def test_body_limits(client: Client, server: object) -> None:
    port = client.port
    huge = (
        b"PUT /api/notes/2020-01-01-000000-aaaa HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        b"Content-Type: application/json\r\nContent-Length: 999999999999\r\n\r\n{"
    )
    # Note does not exist -> 404 before the body is even read.
    assert b" 404 " in raw_request(port, huge).split(b"\r\n")[0] + b" "
    _status, meta = client.json("POST", "/api/notes", {})
    huge_existing = huge.replace(b"2020-01-01-000000-aaaa", meta["id"].encode())
    first_line = raw_request(port, huge_existing).split(b"\r\n")[0]
    assert b"413" in first_line
    assert_healthy(client)


@pytest.mark.parametrize(
    "headers",
    [
        b"Content-Length: -5\r\n",
        b"Content-Length: abc\r\n",
        b"Content-Length: 1e9\r\n",
        b"",
        b"Transfer-Encoding: chunked\r\n",
        b"Content-Length: 100\r\n",  # but body is short
    ],
)
def test_bad_lengths(client: Client, headers: bytes) -> None:
    req = b"POST /api/notes HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" + headers + b"\r\n{}"
    first = raw_request(client.port, req).split(b"\r\n")[0]
    assert first.startswith(b"HTTP/1.")
    assert any(c in first for c in (b"400", b"411"))
    assert_healthy(client)


@pytest.mark.parametrize("body", [b"", b"{", b"\xff\xfe", b"[" * 100000, b'{"title": "' + b"x" * 10 + b'"', b"null"])
def test_bad_json_bodies(client: Client, body: bytes) -> None:
    status, meta = client.json("POST", "/api/notes", {})
    status, _, _ = client.request(
        "PUT", f"/api/notes/{meta['id']}", raw=body, headers={"Content-Type": "application/json"}
    )
    assert status in (400, 422)
    assert_healthy(client)


def test_unknown_methods_and_paths(client: Client) -> None:
    assert client.request("PATCH", "/api/notes")[0] == 405
    assert client.request("DELETE", "/")[0] == 404
    assert client.request("GET", "/nope")[0] == 404
    assert client.request("OPTIONS", "/api/notes")[0] == 405
    raw = raw_request(client.port, b"BREW /coffee HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
    assert raw.startswith(b"HTTP/1.1 501")
    assert_healthy(client)


@pytest.mark.parametrize(
    "garbage",
    [
        b"",
        b"\r\n\r\n",
        b"GET\r\n\r\n",
        b"GET / HTTP/9.9\r\n\r\n",
        b"\x00\x01\x02\x03" * 100,
        b"GET /" + b"a" * 70000 + b" HTTP/1.1\r\n\r\n",
        b"GET / HTTP/1.1\r\n" + b"X: y\r\n" * 200 + b"\r\n",
        b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX: " + b"z" * 70000 + b"\r\n\r\n",
        b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03",  # a TLS hello
    ],
)
def test_garbage_on_the_socket(client: Client, garbage: bytes) -> None:
    raw_request(client.port, garbage)
    assert_healthy(client)


@pytest.mark.parametrize(
    "request_line",
    [
        b"GET /\r\n\r\n",
        b"GET /\n HTTP/1.1\r\n\r\n",
        b"GET /api/health\r\nHost: 127.0.0.1\r\n\r\n",
        b" / HTTP/1.1\r\n\r\n",
    ],
)
def test_http09_requests_get_a_real_status_line(client: Client, request_line: bytes) -> None:
    # Found by fuzzing: a request with no HTTP version used to get a bare body back.
    raw = raw_request(client.port, request_line)
    assert raw.startswith(b"HTTP/1.1 400")
    assert b"HTTP/0.9" in raw
    assert_healthy(client)


def test_slow_client_does_not_block_others(client: Client) -> None:
    s = socket.create_connection(("127.0.0.1", client.port))
    s.sendall(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n")  # never finishes
    try:
        assert_healthy(client)
    finally:
        s.close()


def test_parallel_saves_over_http(client: Client) -> None:
    _status, meta = client.json("POST", "/api/notes", {})
    nid = meta["id"]
    statuses: list[int] = []
    lock = threading.Lock()

    def worker(i: int) -> None:
        st, _ = client.json("PUT", f"/api/notes/{nid}", payload(1 + i % 3, force=True))
        with lock:
            statuses.append(st)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(24)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert statuses == [200] * 24
    _, data = client.json("GET", f"/api/notes/{nid}")
    assert data["note"]["revision"] == 24
    assert len(data["strokes"]["pages"]) == data["note"]["page_count"]


def test_many_notes_listing(client: Client) -> None:
    for i in range(60):
        client.json("POST", "/api/notes", {"title": f"n{i}"})
    status, data = client.json("GET", "/api/notes")
    assert status == 200
    assert len(data["notes"]) == 60


def test_title_with_unicode_and_controls(client: Client) -> None:
    status, meta = client.json("POST", "/api/notes", {"title": "Café ☕\u0000\n<script>alert(1)</script>"})
    assert status == 201
    assert "\x00" not in meta["title"]
    assert "\n" not in meta["title"]
    _, hdrs, _ = client.request("GET", f"/api/notes/{meta['id']}")
    assert hdrs["content-type"].startswith("application/json")


@pytest.mark.parametrize(
    ("host", "ok"),
    [
        ("127.0.0.1:8765", True),
        ("192.168.1.20:8765", True),
        ("[::1]:8765", True),
        ("localhost:8765", True),
        ("LOCALHOST", True),
        ("evil.com", False),
        ("192.168.1.20.evil.com", False),
        ("", False),
        (None, False),
        ("[::1", False),
        (":8765", False),
    ],
)
def test_host_allowed(host: str | None, ok: bool) -> None:
    assert host_allowed(host, {"localhost"}) is ok


def test_json_error_shape(client: Client) -> None:
    status, _, body = client.request("GET", "/api/notes/2020-01-01-000000-dead")
    assert status == 404
    assert json.loads(body) == {"error": "note not found"}
    status, _, body = client.request("GET", "/api/notes/CON")
    assert status == 400
    assert json.loads(body) == {"error": "invalid note id"}


def test_early_error_with_unread_body_closes_connection(client: Client) -> None:
    status, hdrs, _ = client.request("PUT", "/api/notes/2020-01-01-000000-dead", payload(1, images=False))
    assert status == 404
    assert hdrs.get("connection", "").lower() == "close"
    status, hdrs, _ = client.request(
        "POST", "/api/notes", {"title": "x"}, headers={"Origin": "http://evil.example.com"}
    )
    assert status == 403
    assert hdrs.get("connection", "").lower() == "close"
