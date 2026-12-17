"""Fuzz the note lock: no request without the PIN may get a locked note's content out."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from typing import Any

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from pennotes import web
from pennotes.settings import hash_pin
from pennotes.store import NoteStore
from pennotes.validation import parse_save_payload
from pennotes.web import PenNotesServer
from tests.conftest import FUZZ, Client, payload
from tests.test_validation import json_values

PIN = "481516"
SETTINGS = settings(
    max_examples=600 * FUZZ,
    deadline=None,
    suppress_health_check=[HealthCheck.function_scoped_fixture, HealthCheck.too_slow],
)
SECRETS = (b"%PDF", b"\x89PNG", b'"strokes"', b"stroke-live", b"stroke-end")


@pytest.fixture
def locked(monkeypatch: pytest.MonkeyPatch, store: NoteStore) -> Iterator[tuple[Client, PenNotesServer, str]]:
    monkeypatch.setattr(web, "load_settings", dict)
    monkeypatch.setattr(web, "save_settings", lambda *a, **kw: None)
    nid = store.create("Diary")["id"]
    store.save(nid, parse_save_payload(payload()))
    store.update_meta(nid, locked=True)
    httpd = PenNotesServer(("127.0.0.1", 0), store, pin_hash="", note_pin_hash=hash_pin(PIN))
    t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    yield Client(httpd.server_address[1]), httpd, nid
    httpd.shutdown()
    httpd.server_close()


def no_secrets(path: str, status: int, body: bytes) -> None:
    for s in SECRETS:
        assert s not in body, (path, status, body[:200])


methods = st.sampled_from(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
suffixes = st.sampled_from(
    [
        "",
        "/",
        "//",
        "/pages/1.png",
        "/pages/01.png",
        "/pages/00001.png",
        "/pages/2.png",
        "/note.pdf",
        "/live",
        "/note.PDF",
        "/pages/1.png/",
        "%2Fpages%2F1.png",
        "/../",
        "/.",
        "?unlock=1",
        "#x",
        ";x",
        "%00",
    ]
)
id_forms = st.sampled_from(["{id}", "{ID}", "./{id}", "{id}%20", "%20{id}", "{enc}", "..%2F{id}", "{id}/..%2F{id}"])
cookies = st.sampled_from(
    [
        None,
        "fauxnotes_notes=",
        "fauxnotes_notes=x",
        "fauxnotes_notes=" + "A" * 43,
        "fauxnotes_notes=a; fauxnotes_notes=b",
        'fauxnotes_notes="',
        "pennotes_session=x",
        "fauxnotes_notes=\x00",
    ]
) | st.text(alphabet=st.characters(min_codepoint=32, max_codepoint=126), max_size=60)


@SETTINGS
@given(methods, st.tuples(id_forms, suffixes), cookies, json_values | st.just(None))
def test_fuzz_locked_note_routes(
    locked: tuple[Client, PenNotesServer, str], method: str, where: tuple[str, str], cookie: str | None, body: Any
) -> None:
    form, suffix = where
    client, _, nid = locked
    enc = "".join(f"%{b:02X}" for b in nid.encode())
    path = "/api/notes/" + form.format(id=nid, ID=nid.upper(), enc=enc) + suffix
    headers = {"Cookie": cookie} if cookie else {}
    status, _, out = client.request(method, path, body, headers=headers)
    assert status != 200 or method in ("PATCH", "OPTIONS"), (method, path, status)
    no_secrets(path, status, out)
    # The note is still there and still locked.
    assert client.json("GET", "/api/notes")[1]["notes"][0]["locked"] is True


@SETTINGS
@given(st.sampled_from(["/api/locked/unlock", "/api/locked/pin", "/api/locked/lock", "/api/locked"]), json_values)
def test_fuzz_unlock_bodies(locked: tuple[Client, PenNotesServer, str], path: str, body: Any) -> None:
    client, server, nid = locked
    server._note_pin_blocked_until = 0.0  # keep guessing possible so every branch is reached
    server._note_pin_fails = 0
    status, hdrs, out = client.request("POST", path, body)
    assert status < 500, (path, body, status, out)
    granted = status == 200 and "set-cookie" in hdrs and "Max-Age=0" not in hdrs["set-cookie"]
    assert not granted or (isinstance(body, dict) and body.get("pin") == PIN), (path, body)
    assert client.request("GET", f"/api/notes/{nid}")[0] == 423


def test_stale_and_forged_tokens(locked: tuple[Client, PenNotesServer, str]) -> None:
    client, server, nid = locked
    status, hdrs, _ = client.request("POST", "/api/locked/unlock", {"pin": PIN})
    assert status == 200
    good = {"Cookie": hdrs["set-cookie"].split(";", 1)[0]}
    assert client.request("GET", f"/api/notes/{nid}", headers=good)[0] == 200
    client.request("POST", "/api/locked/lock", headers=good)
    assert client.request("GET", f"/api/notes/{nid}", headers=good)[0] == 423  # locked again: old token dead
    # Expired unlocks stop working.
    status, hdrs, _ = client.request("POST", "/api/locked/unlock", {"pin": PIN})
    tok = hdrs["set-cookie"].split(";", 1)[0]
    server._note_sessions[tok.split("=", 1)[1]] = 0.0
    assert client.request("GET", f"/api/notes/{nid}/pages/1.png", headers={"Cookie": tok})[0] == 423
    # The Wi-Fi passcode session is not a note unlock.
    assert client.request("GET", f"/api/notes/{nid}", headers={"Cookie": "pennotes_session=" + tok})[0] == 423


def test_parallel_guessing_is_capped(locked: tuple[Client, PenNotesServer, str]) -> None:
    client, _, _ = locked
    results: list[int] = []

    def guess(i: int) -> None:
        results.append(client.request("POST", "/api/locked/unlock", {"pin": f"{i:06d}"})[0])

    threads = [threading.Thread(target=guess, args=(i,)) for i in range(40)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert 200 not in results
    assert results.count(401) == 5  # only five real guesses; the rest were refused unchecked
    assert client.request("POST", "/api/locked/unlock", {"pin": PIN})[0] == 429


def test_live_strokes_of_a_locked_note_stay_private(locked: tuple[Client, PenNotesServer, str]) -> None:
    import http.client

    client, server, nid = locked
    conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=10)
    conn.request("GET", "/api/events", headers={"Host": f"127.0.0.1:{client.port}"})
    res = conn.getresponse()
    _, hdrs, _ = client.request("POST", "/api/locked/unlock", {"pin": PIN})
    auth = {"Cookie": hdrs["set-cookie"].split(";", 1)[0]}
    live = {
        "kind": "stroke-end",
        "page": 0,
        "stroke": {"id": "s1", "color": "#111827", "size": 3, "points": [[1, 1, 0.5]]},
    }
    assert client.request("POST", f"/api/notes/{nid}/live", live, headers=auth)[0] == 204
    client.request("PATCH", f"/api/notes/{nid}", {"pinned": True})  # an ordinary event after it
    seen = b""
    while b'"meta"' not in seen:
        line = res.fp.readline()
        assert line, "stream ended"
        seen += line
    conn.close()
    assert b"stroke-end" not in seen
    assert server.locked_ids() == {nid}
