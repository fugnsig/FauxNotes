"""Locked notes: the PC refuses their content until the device enters the note PIN."""

from __future__ import annotations

from typing import Any

import pytest

from pennotes import web
from pennotes.store import NoteStore
from pennotes.validation import parse_save_payload
from pennotes.web import PenNotesServer
from tests.conftest import Client, payload


@pytest.fixture
def saved(monkeypatch: pytest.MonkeyPatch, server: PenNotesServer) -> dict[str, Any]:
    server.note_pin_hash = ""
    out: dict[str, Any] = {}
    monkeypatch.setattr(web, "load_settings", dict)
    monkeypatch.setattr(web, "save_settings", lambda *a, **kw: out.update(kw))
    return out


def _cookie(headers: dict[str, str]) -> str:
    return headers["set-cookie"].split(";", 1)[0]


def test_locked_note_needs_the_pin(client: Client, store: NoteStore, saved: dict[str, Any]) -> None:
    nid = client.json("POST", "/api/notes", {"title": "Diary"})[1]["id"]
    store.save(nid, parse_save_payload(payload()))
    url = f"/api/notes/{nid}"

    # Locking needs a PIN to exist first.
    assert client.json("PATCH", url, {"locked": True})[0] == 409
    assert client.json("POST", "/api/locked/pin", {"pin": "12"})[0] == 422
    status, hdrs, _ = client.request("POST", "/api/locked/pin", {"pin": "1234"})
    assert status == 200
    assert saved["note_pin_hash"].startswith("pbkdf2:")
    assert client.json("POST", "/api/locked/pin", {"pin": "9999"})[0] == 409

    assert client.json("PATCH", url, {"locked": True})[1]["locked"] is True
    listed = client.json("GET", "/api/notes")[1]["notes"][0]
    assert listed["locked"] is True
    assert listed["title"] == "Test note"  # titles stay visible

    # Without the unlock cookie: no strokes, pictures, PDF, edits, deletes, live strokes or unlocking.
    for method, path in (("GET", url), ("GET", f"{url}/pages/1.png"), ("GET", f"{url}/note.pdf"), ("DELETE", url)):
        assert client.request(method, path)[0] == 423, path
    assert client.json("PUT", url, payload())[0] == 423
    assert client.json("POST", f"{url}/live", {"kind": "page", "page": 0})[0] == 423
    assert client.json("PATCH", url, {"locked": False})[0] == 423
    assert client.json("PATCH", url, {"pinned": True})[0] == 200  # filing and pinning still work

    assert client.json("POST", "/api/locked/unlock", {"pin": "0000"})[0] == 401
    status, hdrs, _ = client.request("POST", "/api/locked/unlock", {"pin": "1234"})
    assert status == 200
    auth = {"Cookie": _cookie(hdrs)}
    assert client.json("GET", "/api/locked", headers=auth)[1] == {"pin_set": True, "unlocked": True}
    assert client.request("GET", url, headers=auth)[0] == 200
    assert client.request("GET", f"{url}/pages/1.png", headers=auth)[0] == 200

    # Locking the device again closes it.
    client.request("POST", "/api/locked/lock", headers=auth)
    assert client.request("GET", url, headers=auth)[0] == 423
    assert client.json("GET", "/api/locked", headers=auth)[1]["unlocked"] is False


def test_lock_survives_saves(store: NoteStore) -> None:
    nid = store.create("x")["id"]
    store.update_meta(nid, locked=True)
    store.save(nid, parse_save_payload(payload()))
    assert store.get_meta(nid)["locked"] is True
    assert store.update_meta(nid, pinned=True)["locked"] is True
    assert store.update_meta(nid, locked=False)["locked"] is False


def test_pin_reset_only_from_this_pc(
    client: Client, server: PenNotesServer, saved: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    client.request("POST", "/api/locked/pin", {"pin": "1234"})
    assert server.note_pin_hash
    monkeypatch.setattr(web.Handler, "_from_this_pc", lambda self: False)
    assert client.request("DELETE", "/api/locked/pin")[0] == 403
    monkeypatch.undo()
    monkeypatch.setattr(web, "save_settings", lambda *a, **kw: saved.update(kw))
    monkeypatch.setattr(web, "load_settings", dict)
    assert client.request("DELETE", "/api/locked/pin")[0] == 200  # the test client connects from 127.0.0.1
    assert server.note_pin_hash == ""
    assert saved["note_pin_hash"] == ""


def test_wrong_pins_lock_out_guessing(client: Client, server: PenNotesServer, saved: dict[str, Any]) -> None:
    client.request("POST", "/api/locked/pin", {"pin": "1234"})
    for _ in range(4):
        assert client.request("POST", "/api/locked/unlock", {"pin": "0000"})[0] == 401
    # Resetting the Wi-Fi passcode counter must not help: the note PIN keeps its own.
    client.request("POST", "/api/auth/unlock", {"pin": ""})
    assert client.request("POST", "/api/locked/unlock", {"pin": "0000"})[0] == 401
    # Fifth wrong guess: even the right PIN is refused for a while.
    assert client.request("POST", "/api/locked/unlock", {"pin": "1234"})[0] == 429
    server._note_pin_blocked_until = 0.0
    assert client.request("POST", "/api/locked/unlock", {"pin": "1234"})[0] == 200


def test_pages_show_this_version(client: Client) -> None:
    from pennotes import __version__

    _, _, body = client.request("GET", "/")
    assert f"v{__version__}".encode() in body
    assert b"__FAUXNOTES_VERSION__" not in body
