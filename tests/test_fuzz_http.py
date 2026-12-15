"""Throw random requests at a live server; it must answer sensibly and stay up."""

from __future__ import annotations

import json
import random
import socket
from typing import Any

from hypothesis import HealthCheck, example, given, settings
from hypothesis import strategies as st

from tests.conftest import FUZZ, IMAGES, Client, payload
from tests.test_validation import json_values, structured

SETTINGS = settings(
    max_examples=800 * FUZZ,
    deadline=None,
    suppress_health_check=[HealthCheck.function_scoped_fixture, HealthCheck.too_slow],
)

methods = st.sampled_from(
    ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "TRACE", "CONNECT", "FOO", "get", ""]
)
path_parts = st.sampled_from(
    [
        "api",
        "notes",
        "pages",
        "1.png",
        "note.pdf",
        "static",
        "js",
        "app.js",
        "..",
        ".",
        "%2e%2e",
        "%00",
        "%ff",
        "\\",
        "~",
        "",
        "a" * 90,
        "?x=1",
        "#f",
        "%",
    ]
)
paths = st.lists(path_parts, max_size=6).map(lambda xs: "/" + "/".join(xs)) | st.text(max_size=40).map(
    lambda t: "/" + t
)
header_names = st.sampled_from(
    ["Host", "Content-Type", "Content-Length", "Origin", "Transfer-Encoding", "Connection", "Expect", "X-Junk"]
)
header_values = st.sampled_from(
    [
        "127.0.0.1",
        "application/json",
        "0",
        "5",
        "-1",
        "99999999999",
        "chunked",
        "close",
        "100-continue",
        "http://evil",
        "",
    ]
) | st.text(alphabet=st.characters(min_codepoint=32, max_codepoint=126), max_size=30)
bodies = st.binary(max_size=300) | json_values.map(lambda v: json.dumps(v).encode())


def send_raw(port: int, data: bytes) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
        try:
            s.sendall(data)
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        out = b""
        try:
            while chunk := s.recv(65536):
                out += chunk
        except OSError:
            pass
        return out


@SETTINGS
@example(method="GET", path="/\n", headers=[], body=b"")
@given(methods, paths, st.lists(st.tuples(header_names, header_values), max_size=6), bodies)
def test_fuzz_raw_requests(client: Client, method: str, path: str, headers: list[tuple[str, str]], body: bytes) -> None:
    try:
        line = f"{method} {path} HTTP/1.1\r\n".encode("utf-8", "surrogateescape")
    except UnicodeEncodeError:
        line = b"GET / HTTP/1.1\r\n"
    hdr = b"".join(f"{k}: {v}\r\n".encode() for k, v in headers)
    resp = send_raw(client.port, line + hdr + b"\r\n" + body)
    if resp:
        assert resp.startswith(b"HTTP/1.")
        status = int(resp.split(b" ", 2)[1])
        assert status != 500, resp[:300]
    assert client.json("GET", "/api/health")[0] == 200


@SETTINGS
@given(json_values | structured)
def test_fuzz_save_bodies(client: Client, body: Any) -> None:
    _, meta = client.json("POST", "/api/notes", {})
    status, _, out = client.request(
        "PUT", f"/api/notes/{meta['id']}", raw=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
    )
    assert status in (200, 400, 409, 422), out[:300]
    # Whatever happened, the note must still load cleanly.
    status, data = client.json("GET", f"/api/notes/{meta['id']}")
    assert status == 200
    assert len(data["strokes"]["pages"]) == data["note"]["page_count"]


@settings(max_examples=150 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(st.integers(0, 2**32 - 1))
def test_fuzz_corrupted_image_payloads(client: Client, seed: int) -> None:
    rnd = random.Random(seed)
    _, meta = client.json("POST", "/api/notes", {})
    body = payload(1)
    which = rnd.choice(["png", "jpg"])
    b64 = bytearray(IMAGES[which].encode())
    for _ in range(rnd.randint(1, 20)):
        b64[rnd.randrange(30, len(b64))] = rnd.randrange(32, 127)
    if rnd.random() < 0.5:
        b64 = b64[: rnd.randrange(30, len(b64))]
    body["images"]["0"] = {**IMAGES, which: b64.decode()}
    status, _ = client.json("PUT", f"/api/notes/{meta['id']}", body)
    assert status in (200, 422)
    if status == 200 and which == "png":
        # Only possible if the change hit base64 padding-equivalent bits; the
        # stored picture must still be byte-for-byte valid.
        from pennotes.validation import check_png

        _, _, png = client.request("GET", f"/api/notes/{meta['id']}/pages/1.png")
        check_png(png)
