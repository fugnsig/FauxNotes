"""MCP server (stdio) that lets Claude list, read and search your notes.

Standard library only. It speaks JSON-RPC 2.0, one message per line, on
stdin and stdout, as the Model Context Protocol's stdio transport defines.
Anything that is not a valid message gets a JSON-RPC error back; nothing
a client sends can stop the server.
"""

from __future__ import annotations

import base64
import json
import logging
import sys
import traceback
from collections.abc import Callable
from datetime import datetime
from typing import IO, Any

from . import __version__
from .store import InvalidNoteId, NoteNotFound, NoteStore, StoreError

log = logging.getLogger("pennotes.mcp")

SUPPORTED_PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_IMAGES_PER_CALL = 12
MAX_PAGE_SPEC_LEN = 200

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603

INSTRUCTIONS = (
    "FauxNotes holds the user's handwritten notes from their tablet. Each note "
    "has one picture per page. Use list_notes or search_notes to find a note, "
    "then read_note to see its pages and read the handwriting. After you "
    "transcribe a note, offer to save the text with save_transcription so it "
    "becomes searchable."
)

TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_notes",
        "title": "List notes",
        "description": "List handwritten notes, newest first, with title, dates, page count and whether a typed transcription exists.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 25},
                "offset": {"type": "integer", "minimum": 0, "default": 0},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "read_note",
        "title": "Read a note",
        "description": (
            "Read one note: its details, any saved transcription, the file paths on disk, "
            f"and a picture of each page so the handwriting can be read. At most {MAX_IMAGES_PER_CALL} "
            "page pictures are returned per call; use 'pages' (for example '1-3,5') for long notes."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "note_id": {"type": "string", "description": "The note id from list_notes or search_notes."},
                "pages": {
                    "type": "string",
                    "description": "Pages to include, e.g. '2' or '1-3,6'. Default: all (up to the limit).",
                },
                "include_images": {"type": "boolean", "default": True},
                "ocr_optimized": {
                    "type": "boolean",
                    "default": True,
                    "description": "Use clean, whitespace-cropped, background-free page images for easier handwriting OCR (falls back to full page if unavailable).",
                },
            },
            "required": ["note_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "search_notes",
        "title": "Search notes",
        "description": (
            "Find notes by words in the title or saved transcription, and/or by date. "
            "Dates are YYYY-MM-DD and match the day a note was created or last changed."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "default": ""},
                "date_from": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"},
                "date_to": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 25},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "save_transcription",
        "title": "Save a transcription",
        "description": (
            "Save typed text for a note as transcription.md in its folder, replacing any earlier "
            "transcription. Makes the note searchable by its content. Does not change the handwriting."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "note_id": {"type": "string"},
                "text": {"type": "string", "description": "Markdown text of the note."},
            },
            "required": ["note_id", "text"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True, "openWorldHint": False},
    },
]


class ToolInputError(ValueError):
    """Bad tool arguments; reported to the model as a tool error."""


class RpcError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def parse_page_spec(spec: str, page_count: int) -> list[int]:
    """Turn '1-3,5' into [1, 2, 3, 5], keeping only pages that exist."""
    if len(spec) > MAX_PAGE_SPEC_LEN:
        raise ToolInputError("pages is too long")
    pages: list[int] = []
    for part in spec.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a, _, b = part.partition("-")
            if not (a.isascii() and a.isdigit() and b.isascii() and b.isdigit()) or len(a) > 6 or len(b) > 6:
                raise ToolInputError(f"bad page range: {part!r}")
            lo, hi = int(a), int(b)
            if lo > hi:
                lo, hi = hi, lo
            lo, hi = max(lo, 1), min(hi, page_count)
            pages.extend(range(lo, hi + 1))
        else:
            if not (part.isascii() and part.isdigit()) or len(part) > 6:
                raise ToolInputError(f"bad page number: {part!r}")
            pages.append(int(part))
    unique: list[int] = []
    for p in pages:
        if 1 <= p <= page_count and p not in unique:
            unique.append(p)
    return unique


def _int_arg(args: dict[str, Any], name: str, default: int, lo: int, hi: int) -> int:
    value = args.get(name, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ToolInputError(f"{name} must be a whole number")
    if not lo <= value <= hi:
        raise ToolInputError(f"{name} must be between {lo} and {hi}")
    return value


def _str_arg(args: dict[str, Any], name: str, required: bool = False, default: str = "") -> str:
    if name not in args or args[name] is None:
        if required:
            raise ToolInputError(f"{name} is required")
        return default
    value = args[name]
    if not isinstance(value, str):
        raise ToolInputError(f"{name} must be text")
    return value


def _date_arg(args: dict[str, Any], name: str) -> str | None:
    value = _str_arg(args, name) or None
    if value is None:
        return None
    parts = value.split("-")
    if len(value) != 10 or len(parts) != 3 or not value.isascii() or not all(p.isdigit() for p in parts):
        raise ToolInputError(f"{name} must look like 2026-01-31")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        raise ToolInputError(f"{name} is not a valid calendar date") from None
    return value


def _summary_line(meta: dict[str, Any]) -> str:
    extras = []
    if meta.get("pinned"):
        extras.append("pinned")
    if meta.get("folder"):
        extras.append(f"notebook: {meta['folder']}")
    if meta.get("has_transcription"):
        extras.append("transcribed, needs update" if meta.get("transcription_stale") else "transcribed")
    if meta.get("recovered"):
        extras.append("recovered")
    suffix = f" [{', '.join(extras)}]" if extras else ""
    pages = meta.get("page_count", 0)
    return (
        f"- {meta.get('title', 'Untitled note')} (id: {meta['id']}) - {pages} page"
        f"{'s' if pages != 1 else ''}, created {meta.get('created', '?')}, "
        f"updated {meta.get('updated', '?')}{suffix}"
    )


def _text(text: str) -> dict[str, Any]:
    return {"type": "text", "text": text}


class McpServer:
    def __init__(self, store: NoteStore) -> None:
        self.store = store
        self.initialized = False
        self._tools: dict[str, Callable[[dict[str, Any]], list[dict[str, Any]]]] = {
            "list_notes": self.tool_list_notes,
            "read_note": self.tool_read_note,
            "search_notes": self.tool_search_notes,
            "save_transcription": self.tool_save_transcription,
        }

    # ---------------------------------------------------------------- tools
    def tool_list_notes(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        limit = _int_arg(args, "limit", 25, 1, 500)
        offset = _int_arg(args, "offset", 0, 0, 1_000_000)
        notes = self.store.list_notes()
        page = notes[offset : offset + limit]
        if not notes:
            return [_text(f"No notes yet. Notes folder: {self.store.root}")]
        if not page:
            return [_text(f"{len(notes)} note(s) in {self.store.root}. No notes at offset {offset}.")]
        lines = [f"{len(notes)} note(s) in {self.store.root}. Showing {offset + 1}-{offset + len(page)}:"]
        lines += [_summary_line(m) for m in page]
        if offset + limit < len(notes):
            lines.append(f"(more: call again with offset {offset + limit})")
        return [_text("\n".join(lines))]

    def tool_read_note(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        note_id = _str_arg(args, "note_id", required=True).strip()
        include_images = args.get("include_images", True)
        if not isinstance(include_images, bool):
            raise ToolInputError("include_images must be true or false")
        ocr_optimized = args.get("ocr_optimized", True)
        if not isinstance(ocr_optimized, bool):
            raise ToolInputError("ocr_optimized must be true or false")
        meta = self.store.get_meta(note_id)
        count = int(meta["page_count"])
        spec = _str_arg(args, "pages")
        wanted = parse_page_spec(spec, count) if spec.strip() else list(range(1, count + 1))
        if spec.strip() and not wanted:
            raise ToolInputError(f"no such pages; this note has {count} page(s)")
        shown = wanted[:MAX_IMAGES_PER_CALL]

        folder = self.store.folder(note_id)
        info = [
            f"Title: {meta['title']}",
            f"Id: {note_id}",
            f"Created: {meta['created']}",
            f"Updated: {meta['updated']}",
            f"Pages: {count}",
            f"Folder: {folder}",
        ]
        if meta.get("has_pdf"):
            info.append(f"PDF: {folder / 'note.pdf'}")
        if meta.get("recovered"):
            info.append("Note: this note's details file was damaged and has been rebuilt; the title may be missing.")
        content: list[dict[str, Any]] = []
        transcription = self.store.get_transcription(note_id)
        if transcription is not None:
            if meta.get("transcription_stale"):
                tr_rev = meta.get("transcription_revision")
                rev_note = (
                    f" (saved at revision {tr_rev}, note is now at revision {meta['revision']})"
                    if tr_rev is not None
                    else ""
                )
                info.append(
                    f"\nNote: this note was edited after the transcription was saved{rev_note}. "
                    "Re-read the page images to see the latest handwriting."
                )
            info.append("\nSaved transcription:\n" + transcription)
        else:
            info.append("\nNo transcription saved yet.")
        content.append(_text("\n".join(info)))

        if include_images:
            missing = []
            for number in shown:
                png = (
                    self.store.page_ocr_png(note_id, number) if ocr_optimized else self.store.page_png(note_id, number)
                )
                if png is None:
                    missing.append(number)
                    continue
                try:
                    data = png.read_bytes()
                except OSError:
                    missing.append(number)
                    continue
                content.append(_text(f"Page {number} of {count}:"))
                content.append(
                    {"type": "image", "data": base64.b64encode(data).decode("ascii"), "mimeType": "image/png"}
                )
            if missing:
                content.append(_text(f"No picture saved yet for page(s): {', '.join(map(str, missing))}."))
            if len(wanted) > len(shown):
                rest = wanted[len(shown) :]
                content.append(
                    _text(
                        f"Not shown (limit {MAX_IMAGES_PER_CALL} per call): pages {rest[0]}-{rest[-1]}. Ask for them with 'pages'."
                    )
                )
        return content

    def tool_search_notes(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        query = _str_arg(args, "query")
        if len(query) > 1000:
            raise ToolInputError("query is too long")
        date_from = _date_arg(args, "date_from")
        date_to = _date_arg(args, "date_to")
        limit = _int_arg(args, "limit", 25, 1, 500)
        hits = self.store.search(query, date_from, date_to, limit)
        if not hits:
            return [
                _text(
                    "No notes matched. Titles and saved transcriptions are searched; handwriting that has not been transcribed is not."
                )
            ]
        lines = [f"{len(hits)} match(es):"]
        for m in hits:
            lines.append(_summary_line(m))
            if m.get("snippet"):
                lines.append(f"    ...{m['snippet']}...")
        return [_text("\n".join(lines))]

    def tool_save_transcription(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        note_id = _str_arg(args, "note_id", required=True).strip()
        text = _str_arg(args, "text", required=True)
        try:
            path = self.store.set_transcription(note_id, text)
        except ValueError as exc:
            raise ToolInputError(str(exc)) from exc
        return [_text(f"Saved transcription ({len(text)} characters) to {path}")]

    # ------------------------------------------------------------- protocol
    def handle(self, message: Any) -> dict[str, Any] | list[dict[str, Any]] | None:
        """Handle one decoded JSON-RPC message (or batch). Never raises."""
        if isinstance(message, list):
            if not message:
                return _error(None, INVALID_REQUEST, "empty batch")
            out = [r for r in (self._handle_one(m) for m in message) if r is not None]
            return out or None
        return self._handle_one(message)

    def _handle_one(self, msg: Any) -> dict[str, Any] | None:
        try:
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                return _error(_safe_id(msg), INVALID_REQUEST, "not a JSON-RPC 2.0 message")
            method = msg.get("method")
            has_id = "id" in msg
            msg_id = msg.get("id")
            if has_id and not (msg_id is None or (isinstance(msg_id, (str, int)) and not isinstance(msg_id, bool))):
                return _error(None, INVALID_REQUEST, "id must be a string or number")
            if method is None:
                return None  # a response from the client; we never send requests
            if not isinstance(method, str):
                return _error(msg_id if has_id else None, INVALID_REQUEST, "method must be a string")
            params = msg.get("params", {})
            if params is None:
                params = {}
            if not isinstance(params, dict):
                if not has_id:
                    return None
                return _error(msg_id, INVALID_PARAMS, "params must be an object")
            if not has_id:
                self._notification(method, params)
                return None
            try:
                result = self._request(method, params)
            except RpcError as exc:
                return _error(msg_id, exc.code, exc.message)
            return {"jsonrpc": "2.0", "id": msg_id, "result": result}
        except Exception:  # noqa: BLE001  # pragma: no cover - last resort: never crash
            log.error("Internal error: %s", traceback.format_exc())
            return _error(_safe_id(msg), INTERNAL_ERROR, "internal error")

    def _notification(self, method: str, params: dict[str, Any]) -> None:
        if method == "notifications/initialized":
            self.initialized = True

    def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "initialize":
            requested = params.get("protocolVersion")
            version = requested if requested in SUPPORTED_PROTOCOLS else SUPPORTED_PROTOCOLS[0]
            return {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "fauxnotes", "title": "FauxNotes", "version": __version__},
                "instructions": INSTRUCTIONS,
            }
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": TOOLS}
        if method == "tools/call":
            return self._call_tool(params)
        if method in ("resources/list", "resources/templates/list"):
            return {"resources": []} if method == "resources/list" else {"resourceTemplates": []}
        if method == "prompts/list":
            return {"prompts": []}
        raise RpcError(METHOD_NOT_FOUND, f"method not found: {method}")

    def _call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        args = params.get("arguments", {})
        if args is None:
            args = {}
        if not isinstance(name, str) or name not in self._tools:
            raise RpcError(INVALID_PARAMS, f"unknown tool: {name!r}")
        if not isinstance(args, dict):
            raise RpcError(INVALID_PARAMS, "arguments must be an object")
        allowed = set(next(t for t in TOOLS if t["name"] == name)["inputSchema"]["properties"])
        unknown = sorted(str(k) for k in args if k not in allowed)
        try:
            if unknown:
                raise ToolInputError(f"unknown argument(s): {', '.join(unknown)}")
            content = self._tools[name](args)
            return {"content": content, "isError": False}
        except ToolInputError as exc:
            return {"content": [_text(f"Error: {exc}")], "isError": True}
        except InvalidNoteId:
            return {
                "content": [_text("Error: that is not a valid note id. Use list_notes to see ids.")],
                "isError": True,
            }
        except NoteNotFound:
            return {"content": [_text("Error: no note with that id. Use list_notes to see ids.")], "isError": True}
        except (StoreError, OSError) as exc:
            log.error("Storage error in %s: %s", name, exc)
            return {
                "content": [_text(f"Error: could not read the notes folder ({type(exc).__name__}).")],
                "isError": True,
            }


def _safe_id(msg: Any) -> str | int | None:
    if isinstance(msg, dict):
        i = msg.get("id")
        if isinstance(i, (str, int)) and not isinstance(i, bool):
            return i
    return None


def _error(msg_id: str | int | None, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}}


def _encode(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n"


def run_stdio(server: McpServer, stdin: IO[bytes] | None = None, stdout: IO[bytes] | None = None) -> None:
    """Serve MCP over stdio until stdin closes."""
    inp = stdin or sys.stdin.buffer
    out = stdout or sys.stdout.buffer
    while True:
        line = inp.readline(MAX_LINE_BYTES + 1)
        if not line:
            return
        if len(line) > MAX_LINE_BYTES and not line.endswith(b"\n"):
            # Oversized message: skip the rest of the line, then report it.
            while True:
                more = inp.readline(MAX_LINE_BYTES)
                if not more or more.endswith(b"\n"):
                    break
            out.write(_encode(_error(None, PARSE_ERROR, "message too large")))
            out.flush()
            continue
        stripped = line.strip()
        if not stripped:
            continue
        try:
            message = json.loads(stripped.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            out.write(_encode(_error(None, PARSE_ERROR, "invalid JSON")))
            out.flush()
            continue
        response = server.handle(message)
        if response is not None:
            out.write(_encode(response))
            out.flush()
