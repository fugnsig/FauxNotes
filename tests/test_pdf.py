from __future__ import annotations

import contextlib
import re

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from pennotes.pdf import PdfError, build_pdf, jpeg_info
from tests.conftest import FUZZ, JPG


def check_pdf_structure(pdf: bytes, pages: int) -> None:
    assert pdf.startswith(b"%PDF-1.4")
    assert pdf.rstrip().endswith(b"%%EOF")
    startxref = int(re.search(rb"startxref\n(\d+)", pdf).group(1))  # type: ignore[union-attr]
    assert pdf[startxref:].startswith(b"xref")
    count = int(re.search(rb"xref\n0 (\d+)", pdf).group(1))  # type: ignore[union-attr]
    entries = re.findall(rb"(\d{10}) 00000 n ", pdf[startxref:])
    assert len(entries) == count - 1
    for num, off in enumerate(entries, start=1):
        assert pdf[int(off) :].startswith(b"%d 0 obj" % num)
    assert pdf.count(b"/Type /Page ") == pages
    assert b"/Count %d" % pages in pdf


def test_jpeg_info_reads_fixture() -> None:
    assert jpeg_info(JPG) == (1240, 1754, 3)


@pytest.mark.parametrize("pages", [1, 2, 7])
def test_build_pdf_is_well_formed(pages: int) -> None:
    check_pdf_structure(build_pdf([JPG] * pages, "My (weird) \\ title \x00 é"), pages)


def test_build_pdf_rejects_empty_and_bad() -> None:
    with pytest.raises(PdfError):
        build_pdf([])
    with pytest.raises(PdfError):
        build_pdf([b"not a jpeg"])


@settings(max_examples=3000 * FUZZ, deadline=None)
@given(st.binary(max_size=400))
def test_fuzz_jpeg_info_random_bytes(data: bytes) -> None:
    try:
        w, h, c = jpeg_info(data)
    except PdfError:
        return
    assert w > 0
    assert h > 0
    assert c in (1, 3)


@settings(max_examples=3000 * FUZZ, deadline=None)
@given(st.data())
def test_fuzz_jpeg_info_mutated_header(data: st.DataObject) -> None:
    head = bytearray(JPG[:700])
    for _ in range(data.draw(st.integers(1, 8))):
        i = data.draw(st.integers(0, len(head) - 1))
        head[i] = data.draw(st.integers(0, 255))
    cut = data.draw(st.integers(0, len(head)))
    with contextlib.suppress(PdfError):
        jpeg_info(bytes(head[:cut]))


@settings(max_examples=200 * FUZZ, deadline=None)
@given(st.text(max_size=300))
def test_fuzz_pdf_title(title: str) -> None:
    check_pdf_structure(build_pdf([JPG], title), 1)
