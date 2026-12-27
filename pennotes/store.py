"""The notes folder: the single source of truth shared by the web app and
the MCP server.

Layout::

    notes/
      2026-12-15-164233-ab12/     one folder per note (the folder name is the id)
        note.json                 title, dates, revision, page list
        strokes.json              the pen strokes, so the note stays editable
        page-01.png               a picture of each page (what AI reads)
        note.pdf                  every page in one PDF
        transcription.md          optional typed text, saved by Claude
        _pdf/page-01.jpg          JPEG copies used to build the PDF
      .trash/                     deleted notes, and deleted pages as one-page notes

Every write goes to a temporary file that is flushed to disk and then
renamed over the old file, so a crash or power cut leaves either the old
version or the new one, never a half-written file.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import shutil
import threading
import time
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any

from .pdf import build_pdf
from .validation import PAGE_H, PAGE_W, SavePayload, ValidationError, clean_folder, clean_paper, clean_title

FORMAT_VERSION = 1
# Note ids are always the form this app creates, e.g. 2026-12-15-164233-ab12.
# Being this strict rules out path tricks and Windows device names (CON, NUL...).
ID_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{4}$")
# In the trash: the note's id, then when it was deleted (and "-1" and so on if that name was taken).
TRASH_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{4})__\d{8}-\d{6}(?:-\d+)*$", re.ASCII)
TMP_MARK = ".tmp-"
STALE_TMP_SECONDS = 600
TRASH_RETENTION_DAYS = 30
TRASH_CHECK_S = 24 * 3600  # while running, look for expired trash once a day
TRASH_CLOCK_FILE = ".trash-clock.json"  # when the trash was last checked, by the PC clock
MAX_TRANSCRIPTION_CHARS = 1_000_000

# Where settings, certificates, logs and the default notes folder live. Tests point
# FAUXNOTES_HOME at a temporary folder so they never touch the real ones.
APP_DIR = Path(os.environ.get("FAUXNOTES_HOME") or Path(__file__).resolve().parent.parent)


class StoreError(Exception):
    """Base class for storage errors."""


class NoteNotFound(StoreError):
    pass


class InvalidNoteId(StoreError):
    pass


class RevisionConflict(StoreError):
    def __init__(self, current: int) -> None:
        super().__init__(f"note changed elsewhere (now at revision {current})")
        self.current = current


FOLDERS_FILE = ".folders.json"
MAX_EMPTY_FOLDERS = 200


def default_notes_dir() -> Path:
    env = os.environ.get("PEN_NOTES_DIR", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    return APP_DIR / "notes"


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def png_name(index: int) -> str:
    return f"page-{index + 1:02d}.png"


def _stored_paper(value: Any) -> str:
    try:
        return clean_paper(value)
    except ValidationError:
        return "#ffffff"


def page_size(landscape: bool) -> dict[str, int]:
    return {"width": PAGE_H, "height": PAGE_W} if landscape else {"width": PAGE_W, "height": PAGE_H}


def jpg_name(index: int) -> str:
    return f"page-{index + 1:02d}.jpg"


def new_note_id() -> str:
    return datetime.now().strftime("%Y-%m-%d-%H%M%S-") + secrets.token_hex(2)


def _stroke_key(stroke: Any) -> str:
    return str((isinstance(stroke, dict) and stroke.get("id")) or json.dumps(stroke, sort_keys=True))


def is_valid_id(note_id: object) -> bool:
    return isinstance(note_id, str) and bool(ID_RE.match(note_id))


def _fsync_dir(path: Path) -> None:
    # Directory fsync makes the rename durable on POSIX; Windows has no equivalent.
    if os.name == "nt":
        return
    with contextlib.suppress(OSError):
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _move_folder(folder: Path, target: Path) -> None:
    delay = 0.02
    for attempt in range(8):
        try:
            os.rename(folder, target)
            return
        except PermissionError:
            # Windows: a reader (or antivirus) may hold a file inside open briefly.
            if attempt == 7:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.25)


def atomic_write(path: Path, data: bytes) -> None:
    """Write bytes so that readers only ever see the old or the new file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}{TMP_MARK}{secrets.token_hex(4)}")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        delay = 0.05
        for attempt in range(8):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                # Windows: a reader (or antivirus) may hold the target open briefly.
                if attempt == 7:
                    raise
                time.sleep(delay)
                delay = min(delay * 2, 0.5)
        _fsync_dir(path.parent)
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink()


def atomic_write_json(path: Path, obj: Any) -> None:
    atomic_write(path, json.dumps(obj, indent=1, ensure_ascii=False).encode("utf-8"))


def read_json(path: Path) -> Any:
    """Read JSON; return None if the file is missing, unreadable or corrupt."""
    try:
        with open(path, "rb") as f:
            return json.loads(f.read().decode("utf-8"))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError):
        return None


class NoteStore:
    """All access to the notes folder goes through this class."""

    def __init__(self, root: Path | str | None = None) -> None:
        self.root = Path(root).expanduser().resolve() if root else default_notes_dir()
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / ".trash").mkdir(exist_ok=True)
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()
        self._folders_lock = threading.Lock()
        self._purge_lock = threading.Lock()
        self._next_purge = 0.0
        self.cleanup_stale_temp_files()
        self.purge_if_due()

    # ----------------------------------------------------------------- paths
    def folder(self, note_id: str) -> Path:
        if not is_valid_id(note_id):
            raise InvalidNoteId(f"invalid note id: {note_id!r}")
        path = self.root / note_id
        # Belt and braces: the regex already forbids separators and dots.
        if path.parent != self.root:
            raise InvalidNoteId(f"invalid note id: {note_id!r}")
        return path

    def _existing_folder(self, note_id: str) -> Path:
        path = self.folder(note_id)
        if not path.is_dir():
            raise NoteNotFound(note_id)
        return path

    @contextlib.contextmanager
    def _lock(self, note_id: str) -> Iterator[None]:
        with self._locks_guard:
            lock = self._locks.setdefault(note_id, threading.Lock())
        with lock:
            yield

    def cleanup_stale_temp_files(self) -> int:
        """Remove temporary files left behind by a crash (only old ones, so a
        write in progress in another process is never disturbed)."""
        removed = 0
        cutoff = time.time() - STALE_TMP_SECONDS
        for dirpath, _dirs, files in os.walk(self.root):
            for name in files:
                if TMP_MARK not in name:
                    continue
                p = Path(dirpath) / name
                with contextlib.suppress(OSError):
                    if p.stat().st_mtime < cutoff:
                        p.unlink()
                        removed += 1
        return removed

    # -------------------------------------------------------------- metadata
    def _recover_meta(self, note_id: str, folder: Path) -> dict[str, Any]:
        """Rebuild metadata for a note whose note.json is missing or corrupt."""
        strokes = read_json(folder / "strokes.json")
        pages = strokes.get("pages") if isinstance(strokes, dict) else None
        count = len(pages) if isinstance(pages, list) and pages else 0
        if not count:
            count = len(list(folder.glob("page-*.png"))) or 1
        try:
            stamp = datetime.fromtimestamp(folder.stat().st_mtime).astimezone()
            when = stamp.isoformat(timespec="seconds")
        except OSError:
            when = now_iso()
        return self._meta_dict(
            note_id,
            title="Recovered note",
            created=when,
            updated=when,
            revision=0,
            page_count=count,
            background="blank",
            recovered=True,
        )

    def _meta_dict(
        self,
        note_id: str,
        *,
        title: str,
        created: str,
        updated: str,
        revision: int,
        page_count: int,
        background: str,
        folder: str = "",
        pinned: bool = False,
        landscape: bool = False,
        paper: str = "#ffffff",
        locked: bool = False,
        recovered: bool = False,
    ) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "format": FORMAT_VERSION,
            "id": note_id,
            "title": title,
            "created": created,
            "updated": updated,
            "revision": revision,
            "page_count": page_count,
            "background": background,
            "folder": folder,
            "pinned": pinned,
            "landscape": landscape,
            "paper": paper,
            "locked": locked,
            "page_size": page_size(landscape),
            "pages": [{"number": i + 1, "image": png_name(i)} for i in range(page_count)],
        }
        if recovered:
            meta["recovered"] = True
        return meta

    def _read_meta(self, note_id: str, folder: Path) -> dict[str, Any]:
        raw = read_json(folder / "note.json")
        if not isinstance(raw, dict):
            return self._recover_meta(note_id, folder)
        try:
            count = int(raw.get("page_count", 1))
            revision = int(raw.get("revision", 0))
        except (TypeError, ValueError):
            return self._recover_meta(note_id, folder)
        title = raw.get("title")
        background = raw.get("background")
        nb = raw.get("folder")
        pinned = raw.get("pinned")
        return self._meta_dict(
            note_id,
            title=clean_title(title) if isinstance(title, str) else "Untitled note",
            created=str(raw.get("created") or now_iso()),
            updated=str(raw.get("updated") or raw.get("created") or now_iso()),
            revision=max(revision, 0),
            page_count=max(min(count, 10_000), 1),
            background=background if isinstance(background, str) else "blank",
            folder=clean_folder(nb) if isinstance(nb, str) else "",
            pinned=bool(pinned) if isinstance(pinned, bool) else False,
            landscape=raw.get("landscape") is True,
            paper=_stored_paper(raw.get("paper")),
            locked=raw.get("locked") is True,
        )

    def get_meta(self, note_id: str) -> dict[str, Any]:
        folder = self._existing_folder(note_id)
        meta = self._read_meta(note_id, folder)
        tr_path = folder / "transcription.md"
        has_tr = tr_path.is_file()
        meta["has_transcription"] = has_tr
        meta["has_pdf"] = (folder / "note.pdf").is_file()
        stale = False
        tr_rev: int | None = None
        if has_tr:
            tr_meta = read_json(folder / "transcription.meta.json")
            if isinstance(tr_meta, dict) and isinstance(tr_meta.get("revision"), int):
                tr_rev = tr_meta["revision"]
                stale = tr_rev < int(meta["revision"])
            else:
                with contextlib.suppress(OSError):
                    note_json = folder / "note.json"
                    if note_json.is_file() and note_json.stat().st_mtime - tr_path.stat().st_mtime > 1.0:
                        stale = True
        meta["transcription_stale"] = stale
        if tr_rev is not None:
            meta["transcription_revision"] = tr_rev
        return meta

    def list_notes(self) -> list[dict[str, Any]]:
        self.purge_if_due()
        notes = []
        try:
            entries = list(os.scandir(self.root))
        except OSError:
            return []
        for entry in entries:
            if not is_valid_id(entry.name):
                continue
            with contextlib.suppress(OSError, StoreError):
                if entry.is_dir():
                    notes.append(self.get_meta(entry.name))
        notes.sort(key=lambda m: (bool(m.get("pinned", False)), str(m.get("updated", "")), m["id"]), reverse=True)
        return notes

    # ------------------------------------------------------- empty folders
    def empty_folders(self, notes: list[dict[str, Any]] | None = None) -> list[str]:
        """Folders made with "New folder" that hold no notes yet, kept in .folders.json.

        A folder leaves this list once a note is filed in it or below it: from then on
        the notes themselves keep it.
        """
        raw = read_json(self.root / FOLDERS_FILE)
        saved = raw.get("folders") if isinstance(raw, dict) else None
        if not isinstance(saved, list):
            return []
        used = {str(n.get("folder") or "") for n in (self.list_notes() if notes is None else notes)}
        out: list[str] = []
        for value in saved:
            with contextlib.suppress(ValidationError):
                path = clean_folder(value)
                if path and path not in out and not any(u == path or u.startswith(path + "/") for u in used):
                    out.append(path)
        return out[-MAX_EMPTY_FOLDERS:]

    def add_folder(self, path: str) -> list[str]:
        with self._folders_lock:
            folders = self.empty_folders()
            if path and path not in folders:
                folders.append(path)
            atomic_write_json(self.root / FOLDERS_FILE, {"folders": folders[-MAX_EMPTY_FOLDERS:]})
        return self.empty_folders()

    def remove_folder(self, path: str) -> list[str]:
        """Forget an empty folder and any empty folders inside it."""
        with self._folders_lock:
            folders = [f for f in self.empty_folders() if f != path and not f.startswith(path + "/")]
            atomic_write_json(self.root / FOLDERS_FILE, {"folders": folders})
        return folders

    def get_strokes(self, note_id: str) -> dict[str, Any]:
        folder = self._existing_folder(note_id)
        meta = self._read_meta(note_id, folder)
        raw = read_json(folder / "strokes.json")
        pages = raw.get("pages") if isinstance(raw, dict) else None
        if not isinstance(pages, list) or not pages:
            pages = [{"strokes": []} for _ in range(meta["page_count"])]
            damaged = (folder / "strokes.json").exists()
            return {"page_size": meta["page_size"], "pages": pages, "recovered": damaged}
        clean_pages = []
        for page in pages:
            strokes = page.get("strokes") if isinstance(page, dict) else None
            clean_pages.append({"strokes": strokes if isinstance(strokes, list) else []})
        return {"page_size": meta["page_size"], "pages": clean_pages}

    # ---------------------------------------------------------------- writes
    def create(self, title: str = "", *, folder: str = "", pinned: bool = False) -> dict[str, Any]:
        for _ in range(20):
            note_id = new_note_id()
            note_dir = self.root / note_id
            try:
                note_dir.mkdir()
            except FileExistsError:
                continue
            stamp = now_iso()
            meta = self._meta_dict(
                note_id,
                title=clean_title(title) or "Untitled note",
                created=stamp,
                updated=stamp,
                revision=0,
                page_count=1,
                background="lined",
                folder=clean_folder(folder),
                pinned=bool(pinned),
            )
            atomic_write_json(note_dir / "strokes.json", {"format": FORMAT_VERSION, "pages": [{"strokes": []}]})
            atomic_write_json(note_dir / "note.json", meta)
            return self.get_meta(note_id)
        raise StoreError("could not create a unique note id")

    def update_meta(
        self,
        note_id: str,
        *,
        folder: str | None = None,
        pinned: bool | None = None,
        title: str | None = None,
        locked: bool | None = None,
    ) -> dict[str, Any]:
        """Update lightweight note metadata (notebook folder, pin, title, lock) without touching strokes."""
        note_dir = self.folder(note_id)
        with self._lock(note_id):
            if not note_dir.is_dir():
                raise NoteNotFound(note_id)
            meta = self._read_meta(note_id, note_dir)
            new_meta = self._meta_dict(
                note_id,
                title=(clean_title(title) or "Untitled note") if title is not None else meta["title"],
                created=meta["created"],
                updated=meta["updated"],
                revision=meta["revision"],
                page_count=meta["page_count"],
                background=meta["background"],
                folder=clean_folder(folder) if folder is not None else str(meta.get("folder", "")),
                pinned=bool(pinned) if pinned is not None else bool(meta.get("pinned", False)),
                landscape=meta["landscape"],
                paper=meta["paper"],
                locked=locked if locked is not None else meta["locked"],
            )
            atomic_write_json(note_dir / "note.json", new_meta)
        return self.get_meta(note_id)

    def save(self, note_id: str, payload: SavePayload) -> dict[str, Any]:
        """Save a note. Order matters: page pictures, strokes, PDF, then the
        metadata, so the revision only moves once everything is on disk."""
        folder = self.folder(note_id)
        with self._lock(note_id):
            if not folder.is_dir():
                raise NoteNotFound(note_id)
            meta = self._read_meta(note_id, folder)
            if not payload.force and payload.revision is not None and payload.revision != meta["revision"]:
                raise RevisionConflict(meta["revision"])
            page_count = len(payload.pages)
            landscape = payload.landscape if payload.landscape is not None else meta["landscape"]
            self._keep_deleted_pages(folder, meta, payload)

            for index, images in sorted(payload.images.items()):
                atomic_write(folder / "_pdf" / jpg_name(index), images.jpg)
                atomic_write(folder / png_name(index), images.png)
                ocr_path = folder / "_ocr" / png_name(index)
                if images.ocr_png is not None:
                    atomic_write(ocr_path, images.ocr_png)
                else:
                    with contextlib.suppress(OSError):
                        ocr_path.unlink()

            strokes_path = folder / "strokes.json"
            if strokes_path.exists() and read_json(strokes_path) is None:
                # Keep a copy of a corrupt file instead of silently overwriting it.
                with contextlib.suppress(OSError):
                    shutil.copy2(strokes_path, folder / f"strokes.corrupt-{int(time.time())}.json")
            atomic_write_json(
                strokes_path,
                {
                    "format": FORMAT_VERSION,
                    "page_size": page_size(landscape),
                    "pages": [{"strokes": [s.to_json() for s in page]} for page in payload.pages],
                },
            )

            title = payload.title or meta["title"] or "Untitled note"
            pdf_needs_update = (
                bool(payload.images)
                or page_count != meta["page_count"]
                or title != meta["title"]
                or not (folder / "note.pdf").is_file()
            )
            if pdf_needs_update:
                self._write_pdf(folder, page_count, title)
            new_meta = self._meta_dict(
                note_id,
                title=title,
                created=meta["created"],
                updated=now_iso(),
                revision=meta["revision"] + 1,
                page_count=page_count,
                background=payload.background,
                folder=payload.folder if payload.folder is not None else str(meta.get("folder", "")),
                pinned=payload.pinned if payload.pinned is not None else bool(meta.get("pinned", False)),
                landscape=landscape,
                paper=payload.paper if payload.paper is not None else meta["paper"],
                locked=meta["locked"],
            )
            atomic_write_json(folder / "note.json", new_meta)
            # Removed pages go last, so a crash never leaves note.json
            # pointing at a page picture that has already been deleted.
            self._remove_pages_from(folder, page_count)
        return self.get_meta(note_id)

    def _keep_deleted_pages(self, folder: Path, meta: dict[str, Any], payload: SavePayload) -> None:
        """Copy each page this save deletes to the trash, as a one-page note that is
        restored like a deleted note. Runs before the save writes over any page picture;
        if the copy fails, so does the save, and the page stays."""
        # Older versions of the app don't send page_deleted, but fewer pages means the same.
        if not payload.page_deleted and len(payload.pages) >= meta["page_count"]:
            return
        left = {_stroke_key(s.to_json()) for page in payload.pages for s in page}
        for index, page in enumerate(self.get_strokes(meta["id"])["pages"]):
            if not page["strokes"] or any(_stroke_key(s) in left for s in page["strokes"]):
                continue
            page_id = new_note_id()
            target = self.root / ".trash" / f"{page_id}__{datetime.now():%Y%m%d-%H%M%S}"
            target.mkdir(parents=True)
            try:
                for sub, name in (("", png_name), ("_pdf", jpg_name), ("_ocr", png_name)):
                    picture = folder / sub / name(index)
                    if picture.is_file():
                        (target / sub).mkdir(exist_ok=True)
                        shutil.copyfile(picture, target / sub / name(0))
                atomic_write_json(
                    target / "strokes.json",
                    {"format": FORMAT_VERSION, "page_size": meta["page_size"], "pages": [page]},
                )
                title = f"{meta['title'][:180]} (page {index + 1})"
                self._write_pdf(target, 1, title)
                page_meta = self._meta_dict(
                    page_id,
                    title=title,
                    created=meta["created"],
                    updated=now_iso(),
                    revision=meta["revision"],
                    page_count=1,
                    background=meta["background"],
                    folder=meta["folder"],
                    landscape=meta["landscape"],
                    paper=meta["paper"],
                    locked=meta["locked"],
                )
                atomic_write_json(target / "note.json", page_meta)
            except OSError:
                shutil.rmtree(target, ignore_errors=True)  # the half-made copy; saves are retried
                raise

    def _remove_pages_from(self, folder: Path, page_count: int) -> None:
        for pattern, sub in (("page-*.png", folder), ("page-*.jpg", folder / "_pdf"), ("page-*.png", folder / "_ocr")):
            for p in sub.glob(pattern):
                m = re.fullmatch(r"page-(\d+)\.(png|jpg)", p.name)
                if m and int(m.group(1)) > page_count:
                    with contextlib.suppress(OSError):
                        p.unlink()

    def _write_pdf(self, folder: Path, page_count: int, title: str) -> None:
        jpgs = []
        for i in range(page_count):
            with contextlib.suppress(OSError):
                jpgs.append((folder / "_pdf" / jpg_name(i)).read_bytes())
        pdf_path = folder / "note.pdf"
        if jpgs:
            # A bad cached JPEG must never block saving the strokes.
            with contextlib.suppress(ValueError):
                atomic_write(pdf_path, build_pdf(jpgs, title))
        else:
            with contextlib.suppress(OSError):
                pdf_path.unlink()

    def delete(self, note_id: str) -> None:
        """Move a note to the trash folder; restore() brings it back."""
        folder = self.folder(note_id)
        with self._lock(note_id):
            if not folder.is_dir():
                raise NoteNotFound(note_id)
            target = self.root / ".trash" / f"{note_id}__{datetime.now():%Y%m%d-%H%M%S}"
            n = 1
            while target.exists():
                target = target.with_name(f"{target.name}-{n}")
                n += 1
            _move_folder(folder, target)
            # A move keeps the folder's old mtime; stamp it so the 30-day trash clock starts now.
            with contextlib.suppress(OSError):
                os.utime(target)
            with self._locks_guard:
                self._locks.pop(note_id, None)

    def _trashed(self, name: str) -> tuple[Path, str]:
        """A deleted note's folder in the trash, and its note id."""
        m = TRASH_RE.fullmatch(name)
        folder = self.root / ".trash" / name
        if not m or not folder.is_dir():
            raise NoteNotFound(name)
        return folder, m.group(1)

    def trashed_meta(self, name: str) -> dict[str, Any]:
        folder, note_id = self._trashed(name)
        return self._read_meta(note_id, folder)

    def trashed_png(self, name: str) -> Path | None:
        """The first page's picture of a deleted note."""
        p = self._trashed(name)[0] / png_name(0)
        return p if p.is_file() else None

    def list_trash(self) -> list[dict[str, Any]]:
        """Deleted notes and pages, newest first."""
        found = []
        for entry in self._trash_entries():
            with contextlib.suppress(OSError, StoreError):
                meta = self.trashed_meta(entry.name)
                found.append((entry.stat().st_mtime, entry.name, meta))
        found.sort(key=lambda f: f[:2], reverse=True)
        return [
            {
                "name": name,
                "title": meta["title"],
                "deleted": datetime.fromtimestamp(when).astimezone().isoformat(timespec="seconds"),
                "page_count": meta["page_count"],
                "locked": meta["locked"],
            }
            for when, name, meta in found
        ]

    def restore(self, name: str) -> dict[str, Any]:
        """Move a deleted note or page out of the trash, back into the library."""
        note_id = self._trashed(name)[1]
        with self._lock(note_id):
            folder = self._trashed(name)[0]  # another device may have restored it meanwhile
            while (self.root / note_id).exists():
                note_id = new_note_id()
            _move_folder(folder, self.root / note_id)
        return self.get_meta(note_id)

    def _trash_entries(self) -> list[Path]:
        trash_dir = self.root / ".trash"
        if not trash_dir.is_dir():
            return []
        return [p for p in trash_dir.iterdir() if p.is_dir() or p.is_file()]

    @staticmethod
    def _entry_bytes(path: Path) -> int:
        if path.is_file():
            with contextlib.suppress(OSError):
                return path.stat().st_size
            return 0
        total = 0
        for f in path.rglob("*"):
            if f.is_file():
                with contextlib.suppress(OSError):
                    total += f.stat().st_size
        return total

    def trash_info(self) -> dict[str, int]:
        """Return count and total bytes currently stored in notes/.trash."""
        entries = self._trash_entries()
        total = sum(self._entry_bytes(p) for p in entries)
        return {"count": len(entries), "bytes": total, "retention_days": TRASH_RETENTION_DAYS}

    def purge_if_due(self) -> int:
        """Purge expired trash at startup and then once a day.

        Only notes that had already expired at the previous check go, so a PC clock
        pushed forward can't empty the trash in one go, and a clock set back purges
        nothing until it has been checked again.
        """
        with self._purge_lock:
            if time.monotonic() < self._next_purge:
                return 0
            self._next_purge = time.monotonic() + TRASH_CHECK_S
            now = time.time()
            raw = read_json(self.root / TRASH_CLOCK_FILE)
            last = raw.get("checked") if isinstance(raw, dict) else None
            with contextlib.suppress(OSError):
                atomic_write_json(self.root / TRASH_CLOCK_FILE, {"checked": now})
            if isinstance(last, bool) or not isinstance(last, (int, float)) or last > now:
                return 0
            return self.purge_expired_trash(now=float(last))

    def purge_expired_trash(self, max_age_days: int = TRASH_RETENTION_DAYS, *, now: float | None = None) -> int:
        """Permanently delete trashed notes older than max_age_days (as of `now`)."""
        cutoff = (time.time() if now is None else now) - max(1, max_age_days) * 86400
        removed = 0
        for entry in self._trash_entries():
            try:
                if entry.stat().st_mtime < cutoff:
                    if entry.is_dir():
                        shutil.rmtree(entry, ignore_errors=True)
                    else:
                        entry.unlink(missing_ok=True)
                    removed += 1
            except OSError:
                continue
        return removed

    def empty_trash(self) -> dict[str, int]:
        """Permanently delete everything in notes/.trash."""
        entries = self._trash_entries()
        freed = 0
        removed = 0
        for entry in entries:
            freed += self._entry_bytes(entry)
            try:
                if entry.is_dir():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    entry.unlink(missing_ok=True)
                removed += 1
            except OSError:
                continue
        return {"removed": removed, "freed_bytes": freed}

    # ------------------------------------------------------------ page files
    def page_png(self, note_id: str, number: int) -> Path | None:
        folder = self._existing_folder(note_id)
        if not isinstance(number, int) or number < 1 or number > 10_000:
            return None
        p = folder / png_name(number - 1)
        return p if p.is_file() else None

    def page_ocr_png(self, note_id: str, number: int) -> Path | None:
        """Return the clean, ink-cropped OCR PNG if available, else the full page PNG."""
        folder = self._existing_folder(note_id)
        if not isinstance(number, int) or number < 1 or number > 10_000:
            return None
        ocr = folder / "_ocr" / png_name(number - 1)
        if ocr.is_file():
            return ocr
        p = folder / png_name(number - 1)
        return p if p.is_file() else None

    def pdf_path(self, note_id: str) -> Path | None:
        p = self._existing_folder(note_id) / "note.pdf"
        return p if p.is_file() else None

    # --------------------------------------------------------- transcription
    def get_transcription(self, note_id: str) -> str | None:
        p = self._existing_folder(note_id) / "transcription.md"
        try:
            return p.read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            return None

    def set_transcription(self, note_id: str, text: str) -> Path:
        if not isinstance(text, str):
            raise ValueError("transcription must be text")
        if len(text) > MAX_TRANSCRIPTION_CHARS:
            raise ValueError("transcription is too long")
        folder = self.folder(note_id)
        with self._lock(note_id):
            if not folder.is_dir():
                raise NoteNotFound(note_id)
            meta = self._read_meta(note_id, folder)
            p = folder / "transcription.md"
            atomic_write(p, text.replace("\r\n", "\n").encode("utf-8"))
            atomic_write_json(
                folder / "transcription.meta.json",
                {"revision": int(meta["revision"]), "saved": now_iso()},
            )
        return p

    # ---------------------------------------------------------------- search
    def search(
        self,
        query: str = "",
        date_from: str | None = None,
        date_to: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        terms = [t for t in query.lower().split() if t]
        results = []
        for meta in self.list_notes():
            day = str(meta.get("updated", ""))[:10]
            created_day = str(meta.get("created", ""))[:10]
            if date_from and max(day, created_day) < date_from:
                continue
            if date_to and min(day, created_day) > date_to:
                continue
            text = ""
            if meta.get("has_transcription"):
                text = self.get_transcription(meta["id"]) or ""
            haystack = f"{meta.get('title', '')}\n{meta.get('folder', '')}\n{text}".lower()
            if terms and not all(t in haystack for t in terms):
                continue
            hit = dict(meta)
            if terms and text:
                idx = text.lower().find(terms[0])
                if idx >= 0:
                    start = max(idx - 60, 0)
                    hit["snippet"] = " ".join(text[start : idx + 120].split())
            results.append(hit)
            if len(results) >= limit:
                break
        return results
