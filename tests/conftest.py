from __future__ import annotations

import base64
import http.client
import json
import os
import sys
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# Keep tests (and the servers they start) away from the real settings, certificates and logs.
import tempfile  # noqa: E402

os.environ["FAUXNOTES_HOME"] = tempfile.mkdtemp(prefix="fauxnotes-test-")

from pennotes.store import NoteStore  # noqa: E402
from pennotes.web import PenNotesServer  # noqa: E402

# Multiply fuzz example counts, e.g. PENNOTES_FUZZ_SCALE=20 for a deep run.
FUZZ = max(1, int(os.environ.get("PENNOTES_FUZZ_SCALE", "1")))

FIXTURES = ROOT / "tests" / "fixtures"
PNG = (FIXTURES / "page.png").read_bytes()
JPG = (FIXTURES / "page.jpg").read_bytes()
STROKES = json.loads((FIXTURES / "strokes.json").read_text())


def data_url(mime: str, data: bytes) -> str:
    return f"data:{mime};base64," + base64.b64encode(data).decode()


IMAGES = {"png": data_url("image/png", PNG), "jpg": data_url("image/jpeg", JPG)}


def payload(pages: int = 1, *, images: bool = True, revision: int | None = None, **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "title": "Test note",
        "background": "lined",
        "pages": [{"strokes": STROKES} for _ in range(pages)],
    }
    if images:
        body["images"] = {str(i): IMAGES for i in range(pages)}
    if revision is not None:
        body["revision"] = revision
    body.update(extra)
    return body


@pytest.fixture
def store(tmp_path: Path) -> NoteStore:
    return NoteStore(tmp_path / "notes")


class Client:
    def __init__(self, port: int) -> None:
        self.port = port

    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        headers: dict[str, str] | None = None,
        raw: bytes | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        h = {"Host": f"127.0.0.1:{self.port}"}
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        h.update(headers or {})
        conn.request(method, path, body=data, headers=h)
        res = conn.getresponse()
        out = res.read()
        hdrs = {k.lower(): v for k, v in res.getheaders()}
        conn.close()
        return res.status, hdrs, out

    def json(self, method: str, path: str, body: Any = None, **kw: Any) -> tuple[int, Any]:
        status, _, out = self.request(method, path, body, **kw)
        return status, json.loads(out) if out else None


@pytest.fixture
def server(store: NoteStore) -> Iterator[PenNotesServer]:
    httpd = PenNotesServer(("127.0.0.1", 0), store)
    t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    yield httpd
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture
def client(server: PenNotesServer) -> Client:
    return Client(server.server_address[1])
