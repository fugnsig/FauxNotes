"""Trash purge: daily, and safe against a PC clock that jumps."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from pennotes import store as store_mod
from pennotes import web
from pennotes.store import TRASH_CLOCK_FILE, NoteStore
from tests.conftest import Client

DAY = 86400


def _trash_one(store: NoteStore, age_days: float, now: float) -> Path:
    nid = store.create("x")["id"]
    store.delete(nid)
    entry = next(p for p in (store.root / ".trash").iterdir() if p.name.startswith(nid))
    os.utime(entry, (now - age_days * DAY, now - age_days * DAY))
    return entry


def _check(store: NoteStore, monkeypatch: pytest.MonkeyPatch, now: float) -> int:
    monkeypatch.setattr(store_mod.time, "time", lambda: now)
    store._next_purge = 0.0  # pretend a day of running time has passed
    return store.purge_if_due()


def _forget_checks(root: Path) -> None:
    (root / TRASH_CLOCK_FILE).write_text("{}")


def test_first_check_only_records_the_clock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    now = time.time()
    store = NoteStore(tmp_path)
    _forget_checks(tmp_path)
    old = _trash_one(store, 45, now)
    assert _check(store, monkeypatch, now) == 0  # no earlier check to agree with
    assert old.exists()
    assert _check(store, monkeypatch, now + DAY) == 1
    assert not old.exists()


def test_clock_pushed_forward_cannot_empty_the_trash(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    now = time.time()
    store = NoteStore(tmp_path)
    recent = _trash_one(store, 20, now)
    (tmp_path / TRASH_CLOCK_FILE).write_text(json.dumps({"checked": now - DAY}))
    assert _check(store, monkeypatch, now + 15 * DAY) == 0  # looks 35 days old, but wasn't at the last check
    assert recent.exists()


def test_clock_set_back_purges_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    now = time.time()
    store = NoteStore(tmp_path)
    old = _trash_one(store, 45, now)
    (tmp_path / TRASH_CLOCK_FILE).write_text(json.dumps({"checked": now + 5 * DAY}))
    assert _check(store, monkeypatch, now) == 0
    assert old.exists()
    assert json.loads((tmp_path / TRASH_CLOCK_FILE).read_text())["checked"] == now


def test_damaged_clock_file_purges_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    now = time.time()
    store = NoteStore(tmp_path)
    old = _trash_one(store, 45, now)
    for bad in ("nope", '{"checked": true}', '{"checked": "1"}', "[]"):
        (tmp_path / TRASH_CLOCK_FILE).write_text(bad)
        assert _check(store, monkeypatch, now) == 0
    assert old.exists()


def test_check_runs_once_a_day(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    _forget_checks(tmp_path)
    assert store.purge_if_due() == 0
    assert (tmp_path / TRASH_CLOCK_FILE).read_text() == "{}"  # not due again yet, so not checked


def test_empty_trash_only_from_this_pc(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(web.Handler, "_from_this_pc", lambda self: False)
    assert client.request("DELETE", "/api/trash")[0] == 403
    monkeypatch.undo()
    assert client.request("DELETE", "/api/trash")[0] == 200
