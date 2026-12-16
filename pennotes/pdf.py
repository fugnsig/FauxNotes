"""Minimal PDF writer (standard library only).

Each page of the PDF is one JPEG image drawn to fill an A4 page.
JPEG data can be embedded in a PDF as-is (DCTDecode), so no image
library is needed.
"""

from __future__ import annotations

import re
from collections.abc import Sequence

A4_W_PT = 595.28
A4_H_PT = 841.89

# Baseline, extended sequential, and progressive DCT (what PDF /DCTDecode supports).
_SOF_MARKERS = frozenset({0xC0, 0xC1, 0xC2})


class PdfError(ValueError):
    """Raised when a page image cannot be used in a PDF."""


def jpeg_info(data: bytes) -> tuple[int, int, int]:
    """Return (width, height, components) read from a JPEG's frame header.

    Raises PdfError if the data is not a well-formed JPEG header.
    """
    if len(data) < 4 or data[0:2] != b"\xff\xd8":
        raise PdfError("not a JPEG (missing start-of-image marker)")
    i = 2
    n = len(data)
    while i + 4 <= n:
        if data[i] != 0xFF:
            raise PdfError("corrupt JPEG marker stream")
        marker = data[i + 1]
        if marker == 0xFF:  # fill byte
            i += 1
            continue
        if marker in (0x01, 0xD8) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        if marker == 0xD9:
            break
        seg_len = int.from_bytes(data[i + 2 : i + 4], "big")
        if seg_len < 2 or i + 2 + seg_len > n:
            raise PdfError("truncated JPEG segment")
        if marker in _SOF_MARKERS:
            if seg_len < 8:
                raise PdfError("truncated JPEG frame header")
            height = int.from_bytes(data[i + 5 : i + 7], "big")
            width = int.from_bytes(data[i + 7 : i + 9], "big")
            comps = data[i + 9]
            if width <= 0 or height <= 0:
                raise PdfError("JPEG has zero size")
            if comps not in (1, 3):
                raise PdfError("unsupported JPEG colour layout")
            return width, height, comps
        if marker == 0xDA:  # start of scan before a frame header
            break
        i += 2 + seg_len
    raise PdfError("JPEG frame header not found")


def _pdf_text(value: str) -> bytes:
    """Encode a string as a safe PDF literal string body (ASCII only)."""
    ascii_only = value.encode("ascii", "replace").decode("ascii")
    cleaned = re.sub(r"[\x00-\x1f\x7f()\\]", " ", ascii_only)
    return cleaned[:200].encode("ascii")


def build_pdf(jpeg_pages: Sequence[bytes], title: str = "Note") -> bytes:
    """Build a PDF with one A4 page per JPEG image."""
    if not jpeg_pages:
        raise PdfError("a PDF needs at least one page")

    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog = add(b"")
    pages = add(b"")
    kids: list[int] = []
    for jpg in jpeg_pages:
        w, h, comps = jpeg_info(jpg)
        space = b"/DeviceRGB" if comps == 3 else b"/DeviceGray"
        img = add(
            b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace %s "
            b"/BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n"
            % (w, h, space, len(jpg))
            + jpg
            + b"\nendstream"
        )
        # Landscape pictures get a landscape A4 page.
        pw, ph = (A4_H_PT, A4_W_PT) if w > h else (A4_W_PT, A4_H_PT)
        scale = min(pw / w, ph / h)
        dw, dh = w * scale, h * scale
        dx, dy = (pw - dw) / 2, (ph - dh) / 2
        content = b"q %.3f 0 0 %.3f %.3f %.3f cm /Im0 Do Q" % (dw, dh, dx, dy)
        stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
        kids.append(
            add(
                b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.2f %.2f] "
                b"/Resources << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>"
                % (pages, pw, ph, img, stream)
            )
        )
    objects[pages - 1] = b"<< /Type /Pages /Kids [%s] /Count %d >>" % (
        b" ".join(b"%d 0 R" % k for k in kids),
        len(kids),
    )
    objects[catalog - 1] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages
    info = add(b"<< /Title (%s) /Producer (FauxNotes) >>" % _pdf_text(title))

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = []
    for num, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % num + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        catalog,
        info,
        xref,
    )
    return bytes(out)
