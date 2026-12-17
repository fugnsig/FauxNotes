from __future__ import annotations

import http.client
import json
import threading
from pathlib import Path

import pytest

from pennotes.settings import hash_pin, verify_pin
from pennotes.store import NoteStore
from pennotes.validation import ValidationError, parse_save_payload
from pennotes.web import PenNotesServer


def test_pin_hash_and_verify() -> None:
    h = hash_pin("4242")
    assert h.startswith("pbkdf2:")
    assert verify_pin("4242", h) is True
    assert verify_pin("0000", h) is False
    assert verify_pin("4242", "not-a-hash") is False


def test_highlighter_alpha_validation() -> None:
    p = parse_save_payload(
        {"pages": [{"strokes": [{"color": "#eab308", "size": 18, "alpha": 0.32, "points": [[10, 10, 0.5]]}]}]}
    )
    assert p.pages[0][0].alpha == 0.32
    assert p.pages[0][0].to_json()["alpha"] == 0.32

    normal = parse_save_payload({"pages": [{"strokes": [{"color": "#111827", "size": 3, "points": [[10, 10]]}]}]})
    assert normal.pages[0][0].alpha == 1.0
    assert "alpha" not in normal.pages[0][0].to_json()

    with pytest.raises(ValidationError, match="opacity"):
        parse_save_payload(
            {"pages": [{"strokes": [{"color": "#111827", "size": 3, "alpha": 2.0, "points": [[1, 1]]}]}]}
        )


def test_passcode_protects_api_and_unlocks_with_cookie(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    srv = PenNotesServer(("127.0.0.1", 0), store, pin_hash=hash_pin("1234"))
    port = srv.server_port
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/notes")
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 401

        conn.request(
            "POST", "/api/auth/unlock", body=json.dumps({"pin": "wrong"}), headers={"Content-Type": "application/json"}
        )
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 401

        conn.request(
            "POST", "/api/auth/unlock", body=json.dumps({"pin": "1234"}), headers={"Content-Type": "application/json"}
        )
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 200
        cookie = resp.getheader("Set-Cookie") or ""
        assert "pennotes_session=" in cookie
        token_pair = cookie.split(";", 1)[0]

        conn.request("GET", "/api/notes", headers={"Cookie": token_pair})
        resp = conn.getresponse()
        body = json.loads(resp.read())
        assert resp.status == 200
        assert body == {"notes": [], "folders": []}
        conn.close()
    finally:
        srv.shutdown()
        srv.server_close()


def test_rejected_settings_do_not_change_passcode(tmp_path: Path) -> None:
    srv = PenNotesServer(("127.0.0.1", 0), NoteStore(tmp_path), pin_hash="")
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5)
        conn.request(
            "PUT",
            "/api/settings",
            body=json.dumps({"pin": "5678", "port": 0}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 422
        assert srv.pin_hash == ""
        conn.request("GET", "/api/notes")
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 200
        conn.close()
    finally:
        srv.shutdown()
        srv.server_close()


def test_parallel_wrong_passcodes_are_serialised(tmp_path: Path) -> None:
    import time

    srv = PenNotesServer(("127.0.0.1", 0), NoteStore(tmp_path), pin_hash=hash_pin("1234"))
    try:
        start = time.monotonic()
        threads = [threading.Thread(target=srv.check_unlock, args=("0000",)) for _ in range(3)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
        # 0.35 + 0.70 + 1.05 s if one at a time; ~0.35 s if they ran in parallel.
        assert time.monotonic() - start >= 2.0
        assert srv.check_unlock("1234") is True
        assert srv._failed_unlocks == 0
    finally:
        srv.server_close()


def test_session_cap_drops_only_oldest(tmp_path: Path) -> None:
    srv = PenNotesServer(("127.0.0.1", 0), NoteStore(tmp_path), pin_hash="")
    try:
        tokens = [srv.create_session() for _ in range(65)]
        assert not srv.has_session(tokens[0])
        assert all(srv.has_session(tok) for tok in tokens[1:])
    finally:
        srv.server_close()
