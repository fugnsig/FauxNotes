"""Restoring deleted notes and pages from the app."""

from __future__ import annotations

import os
from typing import Any

import pytest

from pennotes.store import NoteNotFound, NoteStore
from pennotes.validation import parse_save_payload
from pennotes.web import PenNotesServer
from tests.conftest import PNG, Client, payload


def _deleted_note(store: NoteStore, title: str = "Shopping", *, locked: bool = False) -> str:
    """Delete a two-page note; returns its id."""
    nid = str(store.create()["id"])
    store.save(nid, parse_save_payload(payload(2, title=title)))
    if locked:
        store.update_meta(nid, locked=True)
    store.delete(nid)
    return nid


def test_list_picture_and_restore(client: Client, store: NoteStore, server: PenNotesServer) -> None:
    nid = _deleted_note(store)
    body = client.json("GET", "/api/trash")[1]
    assert body["count"] == 1
    (item,) = body["items"]
    assert item["name"].startswith(nid)
    assert (item["title"], item["page_count"], item["locked"]) == ("Shopping", 2, False)
    assert item["deleted"][:2] == "20"

    status, headers, picture = client.request("GET", f"/api/trash/{item['name']}/page.png")
    assert (status, headers["content-type"], picture) == (200, "image/png", PNG)

    seq = server.events.seq
    status, meta = client.json("POST", f"/api/trash/{item['name']}/restore")
    assert (status, meta["id"], meta["title"], meta["page_count"]) == (200, nid, "Shopping", 2)
    assert [n["id"] for n in client.json("GET", "/api/notes")[1]["notes"]] == [nid]
    assert client.json("GET", "/api/trash")[1] == {"count": 0, "bytes": 0, "retention_days": 30, "items": []}
    events = server.events.wait_since(seq, timeout=0)[1]
    assert [(e["kind"], e["id"]) for e in events] == [("created", nid)]  # other devices reload their library

    # A second tap, or another device, finds nothing left to restore.
    assert client.json("POST", f"/api/trash/{item['name']}/restore")[0] == 404


def test_newest_first_and_junk_is_skipped(store: NoteStore) -> None:
    first, second = _deleted_note(store, "First"), _deleted_note(store, "Second")
    trash = store.root / ".trash"
    (trash / "stray.txt").write_text("x")
    (trash / "someone's folder").mkdir()
    for entry in trash.iterdir():
        if entry.name.startswith(first):
            (entry / "note.json").write_bytes(b"{broken")
            earlier = entry.stat().st_mtime - 60
            os.utime(entry, (earlier, earlier))
    items = store.list_trash()
    assert [i["title"] for i in items] == ["Second", "Recovered note"]
    assert items[0]["name"].startswith(second)


def test_same_note_deleted_twice_and_an_id_in_use(store: NoteStore) -> None:
    nid = _deleted_note(store)
    entry = store.list_trash()[0]["name"]
    (store.root / ".trash" / entry).rename(store.root / ".trash" / f"{entry}-1-2")  # as delete() names a clash
    store.folder(nid).mkdir()  # someone copied it back by hand
    meta = store.restore(f"{entry}-1-2")
    assert meta["id"] != nid
    assert meta["title"] == "Shopping"
    assert store.folder(nid).is_dir()


@pytest.mark.parametrize(
    "name",
    ["..", ".", "", "..%2f..", "2026-12-27-154500-ab12", "../2026-12-27-154500-ab12__20261227-154500", "a\\b", "x"],
)
def test_bad_names_reach_nothing(client: Client, store: NoteStore, name: str) -> None:
    nid = store.create("Safe")["id"]
    with pytest.raises(NoteNotFound):
        store.restore(name)
    if "/" not in name and "\\" not in name:
        assert client.request("POST", f"/api/trash/{name}/restore")[0] in (400, 404)
        assert client.request("GET", f"/api/trash/{name}/page.png")[0] in (400, 404)
    assert [n["id"] for n in store.list_notes()] == [nid]


def test_locked_note_needs_its_pin_and_stays_locked(
    client: Client, store: NoteStore, server: PenNotesServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server, "note_session_ok", lambda cookie: cookie == "pin-entered")
    assert server.locked_ids() == set()  # filled before the note comes back
    nid = _deleted_note(store, "Diary", locked=True)
    (item,) = client.json("GET", "/api/trash")[1]["items"]
    assert (item["title"], item["locked"]) == ("Diary", True)  # titles stay visible, as in the library
    url = f"/api/trash/{item['name']}"
    assert client.request("GET", f"{url}/page.png")[0] == 423
    assert client.request("POST", f"{url}/restore")[0] == 423
    assert store.list_notes() == []

    auth: dict[str, Any] = {"Cookie": "fauxnotes_notes=pin-entered"}
    assert client.request("GET", f"{url}/page.png", headers=auth)[0] == 200
    assert client.request("POST", f"{url}/restore", headers=auth)[0] == 200
    assert client.request("GET", f"/api/notes/{nid}")[0] == 423
    assert client.json("POST", f"/api/notes/{nid}/live", {"kind": "page", "page": 0})[0] == 423
