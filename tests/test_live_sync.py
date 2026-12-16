"""Unit and fuzz tests for real-time SSE live sync, Last-Event-ID replay, presence, and live stroke streaming."""

from __future__ import annotations

import http.client
import json
import math
import random
import threading
import time
from pathlib import Path

import pytest

from pennotes.store import NoteStore
from pennotes.validation import (
    ValidationError,
    clean_client_id,
    parse_live_event,
    parse_stroke,
)
from pennotes.web import EventHub, PenNotesServer


def _sample_stroke(stroke_id: str | None = "s_abc123") -> dict[str, object]:
    out: dict[str, object] = {
        "color": "#1d4ed8",
        "size": 3.6,
        "points": [[100.0, 200.0, 0.5], [140.5, 220.0, 0.7]],
    }
    if stroke_id is not None:
        out["id"] = stroke_id
    return out


def _read_sse_events(resp: http.client.HTTPResponse, count: int, timeout: float = 4.0) -> list[tuple[int | None, dict]]:
    """Read `count` SSE `data:` events from an open streaming HTTPResponse."""
    events: list[tuple[int | None, dict]] = []
    deadline = time.monotonic() + timeout
    cur_id: int | None = None
    while len(events) < count and time.monotonic() < deadline:
        line = resp.readline()
        if not line:
            break
        text = line.decode("utf-8", errors="replace").strip()
        if text.startswith("id:"):
            raw = text[3:].strip()
            cur_id = int(raw) if raw.isdigit() else None
        elif text.startswith("data:"):
            events.append((cur_id, json.loads(text[5:].strip())))
            cur_id = None
    return events


def test_parse_stroke_id_and_live_event() -> None:
    s = parse_stroke(_sample_stroke("s_test_01"))
    assert s.id == "s_test_01"
    assert s.to_json()["id"] == "s_test_01"

    s_no_id = parse_stroke(_sample_stroke(None))
    assert s_no_id.id is None
    assert "id" not in s_no_id.to_json()

    with pytest.raises(ValidationError):
        parse_stroke(_sample_stroke("bad id with spaces!"))

    ev_live = parse_live_event({"kind": "stroke-live", "page": 2, "stroke": _sample_stroke("s_1")})
    assert ev_live["kind"] == "stroke-live"
    assert ev_live["page"] == 2
    assert ev_live["stroke"]["id"] == "s_1"

    ev_page = parse_live_event({"kind": "page", "page": 0})
    assert ev_page == {"kind": "page", "page": 0}

    with pytest.raises(ValidationError):
        parse_live_event({"kind": "unknown", "page": 0})
    with pytest.raises(ValidationError):
        parse_live_event({"kind": "page", "page": -1})
    with pytest.raises(ValidationError):
        parse_live_event({"kind": "stroke-end", "page": 0, "stroke": {"points": []}})


def test_event_hub_presence_replay_and_gap() -> None:
    hub = EventHub()
    seq1, c1 = hub.connect()
    assert c1 == 1
    assert hub.subscribers == 1

    ev2 = hub.publish("stroke-live", "note-1", client_id="c_tab", extra={"page": 0})
    ev3 = hub.publish("stroke-end", "note-1", client_id="c_tab", extra={"page": 0})

    # Replay from seq1 should return ev2 and ev3 with no gap.
    new_seq, events, closed, gap = hub.wait_since(seq1, timeout=0.0)
    assert not closed
    assert not gap
    assert new_seq == ev3["seq"]
    assert [e["seq"] for e in events] == [ev2["seq"], ev3["seq"]]

    # Overflow buffer beyond MAX_RECENT -> gap should be reported.
    for i in range(hub.MAX_RECENT + 20):
        hub.publish("page", "note-1", extra={"page": i % 5})
    _, _, _, gap2 = hub.wait_since(seq1, timeout=0.0)
    assert gap2 is True

    assert hub.disconnect() == 0
    assert hub.subscribers == 0


def test_event_hub_deduplicates_multiple_tabs_per_device() -> None:
    hub = EventHub()
    # Two tabs / reloads from the same device count as 1 connected device.
    _, c1 = hub.connect("d_tablet_1")
    assert c1 == 1
    _, c2 = hub.connect("d_tablet_1")
    assert c2 == 1
    assert hub.subscribers == 1

    # A second distinct device increments to 2.
    _, c3 = hub.connect("d_pc_1")
    assert c3 == 2
    assert hub.subscribers == 2

    # Closing one tab on the tablet keeps it at 2; closing the second drops to 1.
    assert hub.disconnect("d_tablet_1") == 2
    assert hub.disconnect("d_tablet_1") == 1
    assert hub.disconnect("d_pc_1") == 0
    assert hub.subscribers == 0


def test_http_live_streaming_presence_and_last_event_id(tmp_path: Path) -> None:
    store = NoteStore(tmp_path / "notes")
    created = store.create("Live Test")
    note_id = created["id"]

    server = PenNotesServer(("127.0.0.1", 0), store, pin_hash="")
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    c1 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c_resume = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        # 1. Open SSE client 1 -> initial presence event (clients: 1)
        c1.request("GET", "/api/events")
        r1 = c1.getresponse()
        assert r1.status == 200
        ev1 = _read_sse_events(r1, 1)
        assert len(ev1) == 1
        first_id, first_data = ev1[0]
        assert first_id is not None
        assert first_id >= 1
        assert first_data["kind"] == "presence"
        assert first_data["clients"] == 1

        # 2. Open SSE client 2 -> client 1 sees presence clients: 2
        c2.request("GET", "/api/events")
        r2 = c2.getresponse()
        assert r2.status == 200
        ev2_init = _read_sse_events(r2, 1)
        assert ev2_init[0][1]["clients"] == 2
        ev1_pres = _read_sse_events(r1, 1)
        assert ev1_pres[0][1]["kind"] == "presence"
        assert ev1_pres[0][1]["clients"] == 2

        # 3. Post live stroke-live, stroke-end, and page events
        api = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        for payload in (
            {"kind": "stroke-live", "page": 0, "stroke": _sample_stroke("s_live_1")},
            {"kind": "stroke-end", "page": 0, "stroke": _sample_stroke("s_live_1")},
            {"kind": "page", "page": 1},
        ):
            api.request(
                "POST",
                f"/api/notes/{note_id}/live",
                body=json.dumps(payload),
                headers={"Content-Type": "application/json", "X-Client-Id": "c_tablet_1"},
            )
            resp = api.getresponse()
            resp.read()
            assert resp.status == 204

        # Invalid live payload is rejected cleanly
        api.request(
            "POST",
            f"/api/notes/{note_id}/live",
            body=json.dumps({"kind": "bogus", "page": 0}),
            headers={"Content-Type": "application/json"},
        )
        bad = api.getresponse()
        bad.read()
        assert bad.status == 422
        api.close()

        # Client 1 receives all 3 live events with monotonic IDs and clientId
        streamed = _read_sse_events(r1, 3)
        assert [d["kind"] for _, d in streamed] == ["stroke-live", "stroke-end", "page"]
        assert all(d["clientId"] == "c_tablet_1" for _, d in streamed)
        assert streamed[0][1]["stroke"]["id"] == "s_live_1"
        last_seen_id = streamed[0][0]
        assert last_seen_id is not None

        # 4. Reconnect with Last-Event-ID -> immediately replays missed stroke-end + page events
        c_resume.request("GET", "/api/events", headers={"Last-Event-ID": str(last_seen_id)})
        r_res = c_resume.getresponse()
        assert r_res.status == 200
        replayed = _read_sse_events(r_res, 2)
        assert [d["kind"] for _, d in replayed] == ["stroke-end", "page"]
    finally:
        c1.close()
        c2.close()
        c_resume.close()
        server.events.close()
        server.shutdown()
        server.server_close()


def test_fuzz_parse_live_event_and_client_id() -> None:
    rng = random.Random(20261216)
    weird_values: list[object] = [
        None,
        True,
        False,
        0,
        -1,
        999999,
        math.nan,
        math.inf,
        -math.inf,
        "",
        "x" * 100,
        "../etc/passwd",
        "c_valid_123",
        "#112233",
        "#zzzzzz",
        [],
        {},
        [[1, 2], [3, 4, 0.5]],
        [[1e9, -1e9, 2.0]],
    ]
    for _ in range(1500):
        cid = rng.choice(weird_values)
        cleaned = clean_client_id(cid)
        assert cleaned is None or (isinstance(cleaned, str) and 1 <= len(cleaned) <= 48)

        kind = rng.choice(["stroke-live", "stroke-end", "page", "bogus", None, 42])
        page = rng.choice([-5, 0, 1, 299, 300, True, "0", None])
        stroke = rng.choice(
            [
                _sample_stroke(rng.choice(["s_ok", "bad id!", None, 123, "a" * 40])),
                {
                    "color": rng.choice(weird_values),
                    "size": rng.choice(weird_values),
                    "points": rng.choice(weird_values),
                },
                rng.choice(weird_values),
            ]
        )
        candidate = {"kind": kind, "page": page, "stroke": stroke}
        try:
            parsed = parse_live_event(candidate)
        except ValidationError:
            continue
        assert parsed["kind"] in ("stroke-live", "stroke-end", "page")
        assert 0 <= parsed["page"] < 300
        if parsed["kind"] != "page":
            assert isinstance(parsed["stroke"]["points"], list)
            assert len(parsed["stroke"]["points"]) >= 1


def test_fuzz_event_hub_concurrency() -> None:
    hub = EventHub()
    errors: list[Exception] = []

    def worker(idx: int) -> None:
        rng = random.Random(1000 + idx)
        try:
            hub.connect()
            last = hub.seq
            for step in range(120):
                action = rng.randrange(4)
                if action == 0:
                    hub.publish("stroke-live", f"n{idx}", client_id=f"c_{idx}", extra={"page": step % 3})
                elif action == 1:
                    hub.publish("page", f"n{idx}", client_id=f"c_{idx}", extra={"page": step % 3})
                else:
                    new_seq, events, closed, _ = hub.wait_since(last, timeout=0.002)
                    assert not closed
                    assert new_seq >= last
                    for ev in events:
                        assert ev["seq"] > last
                    last = new_seq
        except Exception as exc:
            errors.append(exc)
        finally:
            hub.disconnect()

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
        assert not t.is_alive()

    assert not errors
    assert hub.subscribers == 0
    assert hub.seq > 0


def test_service_worker_served_at_root(tmp_path: Path) -> None:
    store = NoteStore(tmp_path / "notes")
    server = PenNotesServer(("127.0.0.1", 0), store, pin_hash="")
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", "/sw.js")
        resp = conn.getresponse()
        body = resp.read().decode("utf-8")
        assert resp.status == 200
        assert "fauxnotes-shell-" in body
        assert resp.getheader("Service-Worker-Allowed") == "/"
    finally:
        conn.close()
        server.events.close()
        server.shutdown()
        server.server_close()


def test_trash_retention_auto_purge_and_empty_api(tmp_path: Path) -> None:
    import os

    store = NoteStore(tmp_path / "notes")
    n_old = store.create("Old Note")
    n_new = store.create("Recent Note")
    store.delete(n_old["id"])
    store.delete(n_new["id"])

    info = store.trash_info()
    assert info["count"] == 2
    assert info["bytes"] > 0
    assert info["retention_days"] == 30

    # Age one trashed folder to 45 days old -> purge_expired_trash removes ONLY the old one
    trash_entries = sorted((tmp_path / "notes" / ".trash").iterdir())
    old_mtime = time.time() - 45 * 86400
    os.utime(trash_entries[0], (old_mtime, old_mtime))

    purged = store.purge_expired_trash(max_age_days=30)
    assert purged == 1
    assert store.trash_info()["count"] == 1

    # DELETE /api/trash empties remaining trash cleanly
    server = PenNotesServer(("127.0.0.1", 0), store, pin_hash="")
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("DELETE", "/api/trash")
        resp = conn.getresponse()
        body = json.loads(resp.read().decode("utf-8"))
        assert resp.status == 200
        assert body["removed"] == 1
        assert body["freed_bytes"] > 0
        assert store.trash_info()["count"] == 0
    finally:
        conn.close()
        server.events.close()
        server.shutdown()
        server.server_close()


def test_deleting_long_unedited_note_starts_fresh_trash_clock(tmp_path: Path) -> None:
    import os

    store = NoteStore(tmp_path / "notes")
    note = store.create("Old note")
    old = time.time() - 45 * 86400
    os.utime(store.folder(note["id"]), (old, old))
    store.delete(note["id"])
    assert store.purge_expired_trash(max_age_days=30) == 0
    assert store.trash_info()["count"] == 1
