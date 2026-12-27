"""Strict validation of everything the browser sends.

Nothing from the network is trusted: every field is type-checked and
bounded before it reaches the disk.
"""

from __future__ import annotations

import base64
import binascii
import math
import re
import struct
import zlib
from dataclasses import dataclass, field
from typing import Any

from .pdf import PdfError, jpeg_info

PAGE_W = 1240
PAGE_H = 1754

MAX_TITLE_LEN = 200
MAX_FOLDER_LEN = 120
MAX_PAGES = 300
MAX_STROKES_PER_PAGE = 20_000
MAX_POINTS_PER_STROKE = 20_000
MAX_TOTAL_POINTS = 3_000_000
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_IMAGE_SIDE = 6000
COORD_MARGIN = 2000.0
MIN_SIZE, MAX_SIZE = 0.25, 96.0
BACKGROUNDS = ("blank", "lined", "grid", "dotted")
_PAPER_RE = re.compile(r"#[0-9a-fA-F]{6}")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
STROKE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,48}$")
MAX_LIVE_POINTS = 4000
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\u2028\u2029]")

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class ValidationError(ValueError):
    """The request is malformed. The message is safe to show to the user."""


@dataclass(frozen=True)
class Stroke:
    color: str
    size: float
    points: tuple[tuple[float, float, float], ...]
    alpha: float = 1.0
    id: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"color": self.color, "size": self.size, "points": [list(p) for p in self.points]}
        if self.alpha < 1.0:
            out["alpha"] = self.alpha
        if self.id:
            out["id"] = self.id
        return out


@dataclass(frozen=True)
class PageImages:
    png: bytes
    jpg: bytes
    ocr_png: bytes | None = None


@dataclass(frozen=True)
class SavePayload:
    title: str
    background: str
    pages: tuple[tuple[Stroke, ...], ...]
    images: dict[int, PageImages] = field(default_factory=dict)
    revision: int | None = None
    force: bool = False
    folder: str | None = None
    pinned: bool | None = None
    landscape: bool | None = None
    paper: str | None = None
    page_deleted: bool = False


def clean_paper(value: Any) -> str:
    """Paper colour as lowercase ``#rrggbb``."""
    if not isinstance(value, str) or not _PAPER_RE.fullmatch(value):
        raise ValidationError("paper colour must be #rrggbb")
    return value.lower()


def clean_title(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValidationError("title must be text")
    cleaned = _CONTROL_RE.sub(" ", value).strip()
    return cleaned[:MAX_TITLE_LEN]


def clean_folder(value: Any) -> str:
    """Folder path such as ``Work/Projects``: ``/`` nests folders; blank parts are dropped."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValidationError("folder name must be text")
    parts = (p.strip() for p in _CONTROL_RE.sub(" ", value).replace("\\", "/").split("/"))
    return "/".join(p for p in parts if p)[:MAX_FOLDER_LEN].rstrip("/ ")


def _number(value: Any, what: str) -> float:
    # bool is a subclass of int; reject it explicitly.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(f"{what} must be a number")
    f = float(value)
    if not math.isfinite(f):
        raise ValidationError(f"{what} must be finite")
    return f


def _parse_point(raw: Any) -> tuple[float, float, float]:
    if not isinstance(raw, list) or len(raw) not in (2, 3):
        raise ValidationError("each point must be [x, y] or [x, y, pressure]")
    x = _number(raw[0], "x")
    y = _number(raw[1], "y")
    p = _number(raw[2], "pressure") if len(raw) == 3 else 0.5
    if not (-COORD_MARGIN <= x <= PAGE_W + COORD_MARGIN):
        raise ValidationError("x is outside the page")
    if not (-COORD_MARGIN <= y <= PAGE_H + COORD_MARGIN):
        raise ValidationError("y is outside the page")
    if not (0.0 <= p <= 1.0):
        raise ValidationError("pressure must be between 0 and 1")
    return (round(x, 2), round(y, 2), round(p, 3))


def clean_client_id(value: Any) -> str | None:
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        return None
    s = value.strip()
    return s if CLIENT_ID_RE.match(s) else None


def parse_stroke(raw: Any, *, max_points: int = MAX_POINTS_PER_STROKE) -> Stroke:
    if not isinstance(raw, dict):
        raise ValidationError("each stroke must be an object")
    color = raw.get("color", "#111827")
    if not isinstance(color, str) or not COLOR_RE.match(color):
        raise ValidationError("stroke colour must look like #1a2b3c")
    size = _number(raw.get("size", 3), "stroke size")
    if not (MIN_SIZE <= size <= MAX_SIZE):
        raise ValidationError("stroke size is out of range")
    alpha = _number(raw.get("alpha", 1.0), "stroke opacity")
    if not (0.05 <= alpha <= 1.0):
        raise ValidationError("stroke opacity must be between 0.05 and 1")
    stroke_id: str | None = None
    raw_id = raw.get("id")
    if raw_id is not None:
        if not isinstance(raw_id, str) or not STROKE_ID_RE.match(raw_id):
            raise ValidationError("stroke id is invalid")
        stroke_id = raw_id
    points_raw = raw.get("points")
    if not isinstance(points_raw, list) or not points_raw:
        raise ValidationError("a stroke needs at least one point")
    if len(points_raw) > max_points:
        raise ValidationError("a stroke has too many points")
    points = tuple(_parse_point(p) for p in points_raw)
    return Stroke(color=color.lower(), size=round(size, 3), points=points, alpha=round(alpha, 3), id=stroke_id)


def parse_live_event(raw: Any) -> dict[str, Any]:
    """Validate an ephemeral live-sync event (in-progress stroke, stroke-end, or page change)."""
    if not isinstance(raw, dict):
        raise ValidationError("live event must be an object")
    kind = raw.get("kind")
    if kind not in ("stroke-live", "stroke-end", "page"):
        raise ValidationError("unsupported live event kind")
    page = raw.get("page", 0)
    if isinstance(page, bool) or not isinstance(page, int) or not (0 <= page < MAX_PAGES):
        raise ValidationError("page index is out of range")
    out: dict[str, Any] = {"kind": kind, "page": page}
    if kind in ("stroke-live", "stroke-end"):
        stroke = parse_stroke(raw.get("stroke"), max_points=MAX_LIVE_POINTS)
        out["stroke"] = stroke.to_json()
    return out


def parse_pages(raw: Any) -> tuple[tuple[Stroke, ...], ...]:
    if not isinstance(raw, list):
        raise ValidationError("pages must be a list")
    if not 1 <= len(raw) <= MAX_PAGES:
        raise ValidationError(f"a note must have between 1 and {MAX_PAGES} pages")
    total = 0
    pages: list[tuple[Stroke, ...]] = []
    for page in raw:
        if not isinstance(page, dict):
            raise ValidationError("each page must be an object")
        strokes_raw = page.get("strokes", [])
        if not isinstance(strokes_raw, list):
            raise ValidationError("page strokes must be a list")
        if len(strokes_raw) > MAX_STROKES_PER_PAGE:
            raise ValidationError("a page has too many strokes")
        strokes = []
        for s in strokes_raw:
            stroke = parse_stroke(s)
            total += len(stroke.points)
            if total > MAX_TOTAL_POINTS:
                raise ValidationError("the note is too large")
            strokes.append(stroke)
        pages.append(tuple(strokes))
    return tuple(pages)


def decode_data_url(value: Any, mime: str) -> bytes:
    if not isinstance(value, str):
        raise ValidationError(f"{mime} image must be a data URL")
    prefix = f"data:{mime};base64,"
    if not value.startswith(prefix):
        raise ValidationError(f"expected a {mime} data URL")
    b64 = value[len(prefix) :]
    if len(b64) > (MAX_IMAGE_BYTES * 4) // 3 + 8:
        raise ValidationError("image is too large")
    try:
        data = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValidationError("image data is not valid base64") from exc
    if not data:
        raise ValidationError("image is empty")
    return data


def check_png(data: bytes) -> tuple[int, int]:
    if len(data) < 33 or not data.startswith(PNG_SIGNATURE) or data[12:16] != b"IHDR":
        raise ValidationError("page picture is not a PNG")
    width, height = struct.unpack(">II", data[16:24])
    if not (0 < width <= MAX_IMAGE_SIDE and 0 < height <= MAX_IMAGE_SIDE):
        raise ValidationError("page picture has an unsupported size")
    # Walk every chunk and check its CRC, so a damaged picture is never stored.
    pos = 8
    seen_idat = False
    while True:
        if pos + 12 > len(data):
            raise ValidationError("page picture is truncated")
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        ctype = data[pos + 4 : pos + 8]
        end = pos + 12 + length
        if length > len(data) or end > len(data):
            raise ValidationError("page picture is truncated")
        (crc,) = struct.unpack(">I", data[end - 4 : end])
        if zlib.crc32(data[pos + 4 : end - 4]) & 0xFFFFFFFF != crc:
            raise ValidationError("page picture is damaged")
        seen_idat = seen_idat or ctype == b"IDAT"
        pos = end
        if ctype == b"IEND":
            break
    if not seen_idat or pos != len(data):
        raise ValidationError("page picture is damaged")
    return width, height


def check_jpeg(data: bytes) -> tuple[int, int]:
    try:
        width, height, _ = jpeg_info(data)
    except PdfError as exc:
        raise ValidationError(f"PDF page image is invalid: {exc}") from exc
    if not (width <= MAX_IMAGE_SIDE and height <= MAX_IMAGE_SIDE):
        raise ValidationError("PDF page image has an unsupported size")
    if not data.rstrip(b"\x00").endswith(b"\xff\xd9"):
        raise ValidationError("PDF page image is truncated")
    return width, height


def parse_images(raw: Any, page_count: int) -> dict[int, PageImages]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValidationError("images must be an object keyed by page number")
    images: dict[int, PageImages] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not (key.isascii() and key.isdigit()) or len(key) > 4:
            raise ValidationError("image keys must be page indexes")
        index = int(key)
        if index >= page_count:
            raise ValidationError("image given for a page that does not exist")
        if not isinstance(value, dict):
            raise ValidationError("each page image entry must be an object")
        png = decode_data_url(value.get("png"), "image/png")
        jpg = decode_data_url(value.get("jpg"), "image/jpeg")
        check_png(png)
        check_jpeg(jpg)
        ocr_png: bytes | None = None
        if value.get("ocr_png") is not None:
            ocr_png = decode_data_url(value.get("ocr_png"), "image/png")
            check_png(ocr_png)
        images[index] = PageImages(png=png, jpg=jpg, ocr_png=ocr_png)
    return images


def parse_save_payload(raw: Any) -> SavePayload:
    if not isinstance(raw, dict):
        raise ValidationError("request body must be a JSON object")
    title = clean_title(raw.get("title"))
    background = raw.get("background", "blank")
    if background not in BACKGROUNDS:
        raise ValidationError("unknown page background")
    pages = parse_pages(raw.get("pages"))
    images = parse_images(raw.get("images"), len(pages))
    revision_raw = raw.get("revision")
    revision: int | None
    if revision_raw is None:
        revision = None
    elif isinstance(revision_raw, bool) or not isinstance(revision_raw, int) or revision_raw < 0:
        raise ValidationError("revision must be a whole number")
    else:
        revision = revision_raw
    force = raw.get("force", False)
    if not isinstance(force, bool):
        raise ValidationError("force must be true or false")
    page_deleted = raw.get("page_deleted", False)
    if not isinstance(page_deleted, bool):
        raise ValidationError("page_deleted must be true or false")
    folder_val: str | None = clean_folder(raw["folder"]) if "folder" in raw else None
    pinned_val: bool | None = None
    if "pinned" in raw:
        if not isinstance(raw["pinned"], bool):
            raise ValidationError("pinned must be true or false")
        pinned_val = raw["pinned"]
    landscape_val: bool | None = None
    if "landscape" in raw:
        if not isinstance(raw["landscape"], bool):
            raise ValidationError("landscape must be true or false")
        landscape_val = raw["landscape"]
    paper_val = clean_paper(raw["paper"]) if raw.get("paper") is not None else None
    return SavePayload(
        title=title,
        background=str(background),
        pages=pages,
        images=images,
        revision=revision,
        force=force,
        folder=folder_val,
        pinned=pinned_val,
        landscape=landscape_val,
        paper=paper_val,
        page_deleted=page_deleted,
    )
