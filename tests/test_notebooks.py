from __future__ import annotations

import http.client
import json
import threading
from pathlib import Path

import pytest

from pennotes.mcp import McpServer
from pennotes.store import NoteStore
from pennotes.validation import ValidationError, clean_folder, parse_save_payload
from pennotes.web import PenNotesServer
from tests.conftest import Client


def test_notebooks_and_pinning_store_and_mcp(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    mcp = McpServer(store)

    n1 = store.create("First", folder="Work")
    n2 = store.create("Second", folder="Study", pinned=True)
    assert n1["folder"] == "Work"
    assert n1["pinned"] is False
    assert n2["pinned"] is True

    # Pinned note sorts first even if older
    store.save(n1["id"], parse_save_payload({"pages": [{"strokes": []}], "title": "First"}))
    listed = store.list_notes()
    assert [n["id"] for n in listed] == [n2["id"], n1["id"]]

    # Search matches notebook folder name
    hits = store.search("study")
    assert [h["id"] for h in hits] == [n2["id"]]

    # MCP summary includes pinned and notebook labels
    summary = mcp.tool_list_notes({})[0]["text"]
    assert "pinned" in summary
    assert "notebook: Study" in summary
    assert "notebook: Work" in summary

    # Clean folder validation
    assert clean_folder("  My\nNotebook\x00  ") == "My Notebook"
    with pytest.raises(ValidationError, match="folder"):
        clean_folder(123)
    # Folders inside folders: "/" nests, blank parts and stray spaces go.
    assert clean_folder(" Work / Projects/ ") == "Work/Projects"
    assert clean_folder("//a\\b//") == "a/b"
    assert clean_folder("x" * 119 + "/y") == "x" * 119


def test_patch_note_metadata_http(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    srv = PenNotesServer(("127.0.0.1", 0), store, pin_hash="")
    port = srv.server_port
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(
            "POST",
            "/api/notes",
            body=json.dumps({"title": "Plan", "folder": "Projects"}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        created = json.loads(resp.read())
        assert resp.status == 201
        assert created["folder"] == "Projects"

        nid = created["id"]
        conn.request(
            "PATCH",
            f"/api/notes/{nid}",
            body=json.dumps({"pinned": True, "folder": "Urgent"}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        updated = json.loads(resp.read())
        assert resp.status == 200
        assert updated["pinned"] is True
        assert updated["folder"] == "Urgent"

        # Invalid pinned type is rejected with 422
        conn.request(
            "PATCH",
            f"/api/notes/{nid}",
            body=json.dumps({"pinned": "yes"}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        resp.read()
        assert resp.status == 422
        conn.close()
    finally:
        srv.shutdown()
        srv.server_close()


def test_landscape_persists_and_old_clients_keep_it(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    nid = store.create("Wide")["id"]
    assert store.get_meta(nid)["landscape"] is False
    meta = store.save(nid, parse_save_payload({"pages": [{"strokes": []}], "landscape": True}))
    assert meta["landscape"] is True
    assert meta["page_size"] == {"width": 1754, "height": 1240}
    # A save without the field (older client) keeps the orientation.
    assert store.save(nid, parse_save_payload({"pages": [{"strokes": []}]}))["landscape"] is True
    with pytest.raises(ValidationError):
        parse_save_payload({"pages": [{"strokes": []}], "landscape": "yes"})


def test_paper_colour_persists_and_old_clients_keep_it(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    nid = store.create("Tinted")["id"]
    assert store.get_meta(nid)["paper"] == "#ffffff"
    assert store.save(nid, parse_save_payload({"pages": [{"strokes": []}], "paper": "#FBF5E6"}))["paper"] == "#fbf5e6"
    # A save without the field (older client) keeps the colour.
    assert store.save(nid, parse_save_payload({"pages": [{"strokes": []}]}))["paper"] == "#fbf5e6"
    assert store.get_meta(nid)["paper"] == "#fbf5e6"
    for bad in ("black", 3, "", "#fff", "#gggggg", "#ffffff;"):
        with pytest.raises(ValidationError):
            parse_save_payload({"pages": [{"strokes": []}], "paper": bad})


def test_empty_folders_live_on_the_pc_until_a_note_moves_in(client: Client) -> None:
    assert client.json("GET", "/api/notes")[1]["folders"] == []
    status, body = client.json("POST", "/api/folders", {"path": " Work / Ideas "})
    assert status == 200
    assert body["folders"] == ["Work/Ideas"]
    client.json("POST", "/api/folders", {"path": "Work/Ideas/Big"})
    client.json("POST", "/api/folders", {"path": "Home"})
    assert client.json("GET", "/api/notes")[1]["folders"] == ["Work/Ideas", "Work/Ideas/Big", "Home"]
    assert client.json("POST", "/api/folders", {"path": " / "})[0] == 422

    # A note filed below a folder makes it a normal folder, so it leaves the empty list.
    client.json("POST", "/api/notes", {"title": "Plan", "folder": "Work/Ideas/Big"})
    assert client.json("GET", "/api/notes")[1]["folders"] == ["Home"]

    status, body = client.json("DELETE", "/api/folders?path=Home")
    assert status == 200
    assert body["folders"] == []


def test_removing_a_folder_removes_empty_folders_inside_it(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    store.add_folder("A")
    store.add_folder("A/B")
    store.add_folder("AB")
    assert store.remove_folder("A") == ["AB"]
    (tmp_path / ".folders.json").write_text("not json")
    assert store.empty_folders() == []  # a damaged file never breaks the library
