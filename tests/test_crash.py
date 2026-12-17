"""Kill the process at random moments while it is saving, many times over.

After every kill, every file in the note must still be complete and valid:
a crash or power cut may lose the save in progress, never an earlier one.
"""

from __future__ import annotations

import json
import random
import re
import subprocess
import sys
import textwrap
import time
from pathlib import Path

from pennotes.store import NoteStore
from pennotes.validation import check_jpeg, check_png
from tests.conftest import ROOT, Client, payload
from tests.test_pdf import check_pdf_structure

SAVER = textwrap.dedent(
    """
    import sys, itertools
    sys.path.insert(0, {root!r})
    from pennotes.store import NoteStore
    from pennotes.validation import parse_save_payload
    from tests.conftest import payload
    store = NoteStore({notes!r})
    nid = {nid!r}
    print("ready", flush=True)
    for i in itertools.count():
        store.save(nid, parse_save_payload(payload(1 + i % 4, force=True)))
    """
)


def assert_note_intact(store: NoteStore, nid: str) -> None:
    folder = store.folder(nid)
    meta = json.loads((folder / "note.json").read_text())  # must parse: never half-written
    strokes = json.loads((folder / "strokes.json").read_text())
    assert meta["page_count"] >= 1
    # Strokes are written before note.json, so they are equal or one save ahead.
    assert len(strokes["pages"]) >= 1
    for png in folder.glob("page-*.png"):
        check_png(png.read_bytes())
    for jpg in (folder / "_pdf").glob("page-*.jpg"):
        check_jpeg(jpg.read_bytes())
    pdf = folder / "note.pdf"
    if pdf.exists():
        data = pdf.read_bytes()
        count = int(re.search(rb"/Count (\d+)", data).group(1))  # type: ignore[union-attr]
        check_pdf_structure(data, count)
    got = store.get_meta(nid)
    assert not got.get("recovered")
    assert store.get_strokes(nid).get("recovered") is None


def test_kill_during_saves(tmp_path: Path) -> None:
    notes = tmp_path / "notes"
    store = NoteStore(notes)
    nid = store.create("Crash test")["id"]
    script = tmp_path / "saver.py"
    script.write_text(SAVER.format(root=str(ROOT), notes=str(notes), nid=nid))
    rnd = random.Random(1234)
    for _ in range(40):
        proc = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.PIPE, cwd=ROOT)
        assert proc.stdout is not None
        assert proc.stdout.readline().strip() == b"ready"
        time.sleep(rnd.uniform(0, 0.25))
        proc.kill()
        proc.wait()
        assert_note_intact(NoteStore(notes), nid)
    # Leftover temp files are only ever the ones a kill interrupted.
    leftovers = [p for p in notes.rglob("*") if ".tmp-" in p.name]
    for p in leftovers:
        assert re.search(r"\.tmp-[0-9a-f]{8}$", p.name)


def test_kill_web_server_mid_request(tmp_path: Path) -> None:
    notes = tmp_path / "notes"
    store = NoteStore(notes)
    nid = store.create("Server crash")["id"]
    body = json.dumps(payload(8, force=True)).encode()
    rnd = random.Random(99)
    for round_ in range(12):
        port = 18765 + round_
        proc = subprocess.Popen(
            [
                sys.executable,
                str(ROOT / "server.py"),
                "--port",
                str(port),
                "--notes-dir",
                str(notes),
                "--local-only",
                "--no-tray",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        client = Client(port)
        for _ in range(100):
            try:
                if client.json("GET", "/api/health")[0] == 200:
                    break
            except OSError:
                time.sleep(0.05)
        import threading

        def hammer(c: Client = client) -> None:
            for _ in range(20):
                try:
                    c.request("PUT", f"/api/notes/{nid}", raw=body, headers={"Content-Type": "application/json"})
                except OSError:
                    return

        threads = [threading.Thread(target=hammer) for _ in range(3)]
        for t in threads:
            t.start()
        time.sleep(rnd.uniform(0.05, 0.6))
        proc.kill()
        proc.wait()
        for t in threads:
            t.join()
        assert_note_intact(NoteStore(notes), nid)
