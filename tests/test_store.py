from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from pennotes import store as store_mod
from pennotes.store import InvalidNoteId, NoteNotFound, NoteStore, RevisionConflict, atomic_write
from pennotes.validation import parse_save_payload
from tests.conftest import payload
from tests.test_pdf import check_pdf_structure

TRAVERSAL_IDS = [
    "..",
    ".",
    "../x",
    "..\\x",
    "a/b",
    "a\\b",
    "/etc",
    "C:\\Windows",
    "C:",
    "con",
    "x" * 81,
    "",
    ".trash",
    "-start",
    "a b",
    "a\x00b",
    "é",
    "%2e%2e",
    "a:b",
    "a\nb",
]


def test_create_save_and_read_back(store: NoteStore) -> None:
    meta = store.create("Shopping")
    assert meta["title"] == "Shopping"
    assert meta["revision"] == 0
    assert meta["page_count"] == 1
    saved = store.save(meta["id"], parse_save_payload(payload(3, revision=0)))
    assert saved["revision"] == 1
    assert saved["page_count"] == 3
    assert saved["has_pdf"]
    folder = store.folder(meta["id"])
    assert sorted(p.name for p in folder.glob("page-*.png")) == ["page-01.png", "page-02.png", "page-03.png"]
    check_pdf_structure((folder / "note.pdf").read_bytes(), 3)
    strokes = store.get_strokes(meta["id"])
    assert len(strokes["pages"]) == 3
    assert len(strokes["pages"][0]["strokes"]) > 10
    assert [n["id"] for n in store.list_notes()] == [meta["id"]]


def test_shrinking_removes_old_pages(store: NoteStore) -> None:
    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(4)))
    store.save(nid, parse_save_payload(payload(2)))
    folder = store.folder(nid)
    assert sorted(p.name for p in folder.glob("page-*.png")) == ["page-01.png", "page-02.png"]
    assert sorted(p.name for p in (folder / "_pdf").glob("*.jpg")) == ["page-01.jpg", "page-02.jpg"]
    check_pdf_structure((folder / "note.pdf").read_bytes(), 2)


def test_revision_conflict_and_force(store: NoteStore) -> None:
    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(revision=0)))
    with pytest.raises(RevisionConflict) as exc:
        store.save(nid, parse_save_payload(payload(revision=0)))
    assert exc.value.current == 1
    assert store.save(nid, parse_save_payload(payload(revision=0, force=True)))["revision"] == 2


@pytest.mark.parametrize("bad", TRAVERSAL_IDS)
def test_bad_ids_are_rejected(store: NoteStore, bad: str) -> None:
    with pytest.raises((InvalidNoteId, NoteNotFound)):
        store.get_meta(bad)
    with pytest.raises((InvalidNoteId, NoteNotFound)):
        store.save(bad, parse_save_payload(payload(images=False)))
    with pytest.raises((InvalidNoteId, NoteNotFound)):
        store.set_transcription(bad, "x")
    with pytest.raises((InvalidNoteId, NoteNotFound)):
        store.delete(bad)


def test_missing_note(store: NoteStore) -> None:
    with pytest.raises(NoteNotFound):
        store.get_meta("2020-01-01-000000-abcd")


def test_delete_moves_to_trash(store: NoteStore) -> None:
    nid = store.create("Bin me")["id"]
    store.delete(nid)
    assert store.list_notes() == []
    trashed = list((store.root / ".trash").iterdir())
    assert len(trashed) == 1
    assert trashed[0].name.startswith(nid)
    assert (trashed[0] / "note.json").exists()


def _page(*ids: str) -> dict[str, Any]:
    return {"strokes": [{"color": "#111827", "size": 3, "points": [[1, 2, 0.5], [9, 9, 0.5]], "id": i} for i in ids]}


def _save(store: NoteStore, nid: str, pages: list[dict[str, Any]], **extra: Any) -> None:
    body = payload(len(pages), **extra)
    body["pages"] = pages
    store.save(nid, parse_save_payload(body))


def _kept_pages(store: NoteStore) -> list[Path]:
    return list((store.root / ".trash").iterdir())


def test_deleted_page_is_kept_and_restores_like_a_deleted_note(store: NoteStore) -> None:
    nid = store.create()["id"]
    pages = [_page("a"), _page("b1", "b2"), _page("c")]
    _save(store, nid, pages, folder="Work", landscape=True)
    folder = store.folder(nid)
    for sub in ("", "_ocr"):
        (folder / sub).mkdir(exist_ok=True)
        (folder / sub / "page-02.png").write_bytes(b"picture of page 2")
    # Page 3 moves up, so this save also writes over page 2's picture.
    _save(store, nid, [pages[0], pages[2]], page_deleted=True)
    assert store.get_meta(nid)["page_count"] == 2

    (kept,) = _kept_pages(store)
    restored = kept.rename(store.root / kept.name.split("__")[0])
    meta = store.get_meta(restored.name)
    assert (meta["title"], meta["folder"], meta["landscape"]) == ("Test note (page 2)", "Work", True)
    assert meta["page_count"] == 1
    assert [s["id"] for s in store.get_strokes(restored.name)["pages"][0]["strokes"]] == ["b1", "b2"]
    assert (restored / "page-01.png").read_bytes() == b"picture of page 2"
    assert (restored / "_ocr" / "page-01.png").read_bytes() == b"picture of page 2"
    check_pdf_structure((restored / "note.pdf").read_bytes(), 1)
    assert len(store.list_notes()) == 2


def test_only_deleted_pages_with_ink_are_kept(store: NoteStore) -> None:
    nid = store.create()["id"]
    a, b, blank = _page("a"), _page("b"), _page()

    def save(pages: list[dict[str, Any]], **extra: Any) -> int:
        _save(store, nid, pages, **extra)
        return len(_kept_pages(store))

    save([a, b])
    assert save([b, a]) == 0  # moved
    assert save([blank, a]) == 0  # cleared
    assert save([a], page_deleted=True) == 0  # a blank page deleted
    save([a, b])
    assert save([a, b], page_deleted=True) == 0  # deleted, then brought back with Undo
    assert save([a, blank], page_deleted=True) == 1  # deleted and a new page added in one save
    save([a, b])
    assert save([a]) == 2  # a device still running the older app doesn't send page_deleted


def test_a_page_that_cannot_be_kept_is_not_deleted(store: NoteStore, monkeypatch: pytest.MonkeyPatch) -> None:
    nid = store.create()["id"]
    _save(store, nid, [_page("a"), _page("b")])

    def full(*_a: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(store_mod.shutil, "copyfile", full)
    with pytest.raises(OSError, match="disk full"):
        _save(store, nid, [_page("a")], page_deleted=True)
    assert store.get_meta(nid)["page_count"] == 2
    assert len(store.get_strokes(nid)["pages"]) == 2
    assert _kept_pages(store) == []  # no half-made copy


@pytest.mark.parametrize("junk", [b"", b"{", b"\xff\xfe\x00", b"[]", b'{"page_count": "x"}', b"null", b"[" * 100000])
def test_corrupt_meta_is_recovered(store: NoteStore, junk: bytes) -> None:
    nid = store.create("Original")["id"]
    store.save(nid, parse_save_payload(payload(2)))
    (store.folder(nid) / "note.json").write_bytes(junk)
    meta = store.get_meta(nid)
    assert meta["page_count"] in (1, 2)
    assert [n["id"] for n in store.list_notes()] == [nid]
    # It can be saved again, which writes a fresh note.json.
    store.save(nid, parse_save_payload(payload(1, force=True)))
    assert json.loads((store.folder(nid) / "note.json").read_text())["page_count"] == 1


def test_corrupt_strokes_are_backed_up_not_lost(store: NoteStore) -> None:
    nid = store.create()["id"]
    (store.folder(nid) / "strokes.json").write_bytes(b"{garbage")
    strokes = store.get_strokes(nid)
    assert strokes["pages"] == [{"strokes": []}]
    assert strokes["recovered"]
    store.save(nid, parse_save_payload(payload(1)))
    assert list(store.folder(nid).glob("strokes.corrupt-*.json"))


def test_strokes_with_wrong_shapes(store: NoteStore) -> None:
    nid = store.create()["id"]
    (store.folder(nid) / "strokes.json").write_text(json.dumps({"pages": [5, {"strokes": "x"}, {"strokes": []}]}))
    assert store.get_strokes(nid)["pages"] == [{"strokes": []}] * 3


def test_list_skips_junk_entries(store: NoteStore) -> None:
    store.create("Real")
    (store.root / "random.txt").write_text("hi")
    (store.root / "..weird").mkdir()
    (store.root / "empty-folder").mkdir()
    ids = [n["title"] for n in store.list_notes()]
    assert "Real" in ids


def test_transcription_and_search(store: NoteStore) -> None:
    a = store.create("Meeting with Sam")["id"]
    b = store.create("Groceries")["id"]
    store.set_transcription(b, "Milk, eggs\r\nand BREAD for Sunday")
    assert store.get_transcription(b) == "Milk, eggs\nand BREAD for Sunday"
    assert [n["id"] for n in store.search("bread")] == [b]
    assert [n["id"] for n in store.search("sam meeting")] == [a]
    assert store.search("bread")[0]["snippet"].lower().count("bread") == 1
    assert store.search("", date_from="2999-01-01") == []
    assert len(store.search("", date_to="2999-01-01")) == 2
    with pytest.raises(ValueError, match="too long"):
        store.set_transcription(a, "x" * 1_000_001)


def test_stale_temp_files_are_cleaned(tmp_path: Path) -> None:
    root = tmp_path / "notes"
    (root / "n1").mkdir(parents=True)
    old = root / "n1" / "note.json.tmp-dead"
    new = root / "n1" / "note.json.tmp-live"
    old.write_text("x")
    new.write_text("x")
    past = time.time() - 3600
    os.utime(old, (past, past))
    NoteStore(root)
    assert not old.exists()
    assert new.exists()


def test_atomic_write_keeps_old_file_when_rename_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "f.json"
    target.write_text("old")

    def boom(*_a: object) -> None:
        raise OSError("disk unplugged")

    monkeypatch.setattr(store_mod.os, "replace", boom)
    with pytest.raises(OSError, match="unplugged"):
        atomic_write(target, b"new")
    assert target.read_text() == "old"
    assert [p.name for p in tmp_path.iterdir()] == ["f.json"]  # no temp file left behind


def test_atomic_write_retries_windows_sharing_violation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "f.json"
    real = os.replace
    calls = {"n": 0}

    def flaky(src: str, dst: str) -> None:
        calls["n"] += 1
        if calls["n"] < 3:
            raise PermissionError("in use")
        real(src, dst)

    monkeypatch.setattr(store_mod.os, "replace", flaky)
    atomic_write(target, b"new")
    assert target.read_bytes() == b"new"
    assert calls["n"] == 3


def test_save_failure_midway_leaves_previous_revision_readable(
    store: NoteStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(2)))
    real = store_mod.atomic_write_json

    def fail_on_strokes(path: Path, obj: object) -> None:
        if path.name == "strokes.json":
            raise OSError("power cut")
        real(path, obj)

    monkeypatch.setattr(store_mod, "atomic_write_json", fail_on_strokes)
    with pytest.raises(OSError, match="power cut"):
        store.save(nid, parse_save_payload(payload(3)))
    meta = store.get_meta(nid)
    assert meta["revision"] == 1
    assert meta["page_count"] == 2
    assert len(store.get_strokes(nid)["pages"]) == 2


def test_concurrent_saves_are_serialised(store: NoteStore) -> None:
    nid = store.create()["id"]
    errors: list[BaseException] = []
    ok = {"n": 0}
    lock = threading.Lock()

    def worker(pages: int) -> None:
        for _ in range(5):
            try:
                store.save(nid, parse_save_payload(payload(pages, force=True)))
                with lock:
                    ok["n"] += 1
            except BaseException as exc:
                errors.append(exc)

    threads = [threading.Thread(target=worker, args=(1 + i % 3,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    meta = store.get_meta(nid)
    assert meta["revision"] == ok["n"] == 40
    strokes = store.get_strokes(nid)
    assert len(strokes["pages"]) == meta["page_count"]
    assert len(list(store.folder(nid).glob("page-*.png"))) == meta["page_count"]
    check_pdf_structure((store.folder(nid) / "note.pdf").read_bytes(), meta["page_count"])


def test_concurrent_conflicting_saves_only_one_wins(store: NoteStore) -> None:
    nid = store.create()["id"]
    results: list[str] = []
    barrier = threading.Barrier(10)

    def worker() -> None:
        barrier.wait()
        try:
            store.save(nid, parse_save_payload(payload(1, images=False, revision=0)))
            results.append("ok")
        except RevisionConflict:
            results.append("conflict")

    threads = [threading.Thread(target=worker) for _ in range(10)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert results.count("ok") == 1
    assert results.count("conflict") == 9


def test_bad_cached_jpeg_does_not_block_save(store: NoteStore) -> None:
    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(1)))
    (store.folder(nid) / "_pdf" / "page-01.jpg").write_bytes(b"junk")
    meta = store.save(nid, parse_save_payload(payload(1, images=False)))
    assert meta["revision"] == 2


def test_delete_cleans_lock_and_prevents_resurrection(store: NoteStore) -> None:
    nid = store.create("Temp")["id"]
    store.save(nid, parse_save_payload(payload(1, images=False)))
    assert nid in store._locks
    store.delete(nid)
    assert nid not in store._locks
    with pytest.raises(NoteNotFound):
        store.save(nid, parse_save_payload(payload(1, images=False, force=True)))
    assert not store.folder(nid).exists()
