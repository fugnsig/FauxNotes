from __future__ import annotations

import functools
import http.client
import json
import threading
from pathlib import Path

import pytest

from pennotes import web
from pennotes.settings import save_settings
from pennotes.store import NoteStore


def call(port: int, method: str, path: str, body: object | None = None) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(
        method, path, body=None if body is None else json.dumps(body), headers={"Content-Type": "application/json"}
    )
    res = conn.getresponse()
    return res.status, json.loads(res.read() or b"{}")


def test_dev_mode_logs_requests_and_client_reports(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    log_file = tmp_path / "logs" / "fauxnotes.log"
    monkeypatch.setattr(web, "LOG_FILE", log_file)
    monkeypatch.setattr(web, "save_settings", functools.partial(save_settings, path=tmp_path / "settings.json"))
    srv = web.PenNotesServer(("127.0.0.1", 0), NoteStore(tmp_path / "notes"), pin_hash="")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        port = srv.server_port
        assert call(port, "POST", "/api/debug/log", {"entries": ["x"]})[0] == 404  # off by default

        status, body = call(port, "PUT", "/api/settings", {"dev_mode": True})
        assert status == 200
        assert body["dev_mode"] is True
        assert json.loads((tmp_path / "settings.json").read_text())["dev_mode"] is True
        assert call(port, "GET", "/api/settings")[1]["dev_mode"] is True

        assert call(port, "POST", "/api/debug/log", {"entries": ["share failed\nFAKE LINE"]})[0] == 200
        assert call(port, "PUT", "/api/settings", {"dev_mode": "yes"})[0] == 422

        text = log_file.read_text(encoding="utf-8")
        assert "share failed\\nFAKE LINE" in text  # newline escaped: no forged log lines
        assert '"GET /api/settings HTTP/1.1" 200' in text

        call(port, "PUT", "/api/settings", {"dev_mode": False})
        assert call(port, "POST", "/api/debug/log", {"entries": ["x"]})[0] == 404
    finally:
        srv.shutdown()
        srv.server_close()
        web.set_dev_mode(False)
