from __future__ import annotations

import base64
from pathlib import Path

from pennotes.mcp import McpServer
from pennotes.store import NoteStore
from pennotes.tray import make_tray_png
from pennotes.validation import parse_save_payload

FIXTURES = Path(__file__).resolve().parent / "fixtures"
FULL_PNG = (FIXTURES / "page.png").read_bytes()
FULL_JPG = (FIXTURES / "page.jpg").read_bytes()
OCR_PNG = make_tray_png(32)  # distinct valid PNG to verify OCR image selection


def _data_url(mime: str, data: bytes) -> str:
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def test_ocr_image_preference_and_fallback(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    mcp = McpServer(store)
    nid = store.create("OCR test")["id"]

    # Save with both full PNG and cropped OCR PNG
    store.save(
        nid,
        parse_save_payload(
            {
                "pages": [{"strokes": []}],
                "images": {
                    "0": {
                        "png": _data_url("image/png", FULL_PNG),
                        "jpg": _data_url("image/jpeg", FULL_JPG),
                        "ocr_png": _data_url("image/png", OCR_PNG),
                    }
                },
            }
        ),
    )

    # Default read_note (ocr_optimized=True) returns the cropped OCR PNG
    res_ocr = mcp.tool_read_note({"note_id": nid})
    imgs_ocr = [c for c in res_ocr if c["type"] == "image"]
    assert len(imgs_ocr) == 1
    assert base64.b64decode(imgs_ocr[0]["data"]) == OCR_PNG

    # ocr_optimized=False returns the full page PNG with background
    res_full = mcp.tool_read_note({"note_id": nid, "ocr_optimized": False})
    imgs_full = [c for c in res_full if c["type"] == "image"]
    assert base64.b64decode(imgs_full[0]["data"]) == FULL_PNG


def test_stale_transcription_detection(tmp_path: Path) -> None:
    store = NoteStore(tmp_path)
    mcp = McpServer(store)
    nid = store.create("Notes")["id"]
    store.save(nid, parse_save_payload({"pages": [{"strokes": []}]}))

    # Save transcription at revision 1 -> fresh
    mcp.tool_save_transcription({"note_id": nid, "text": "Line 1"})
    meta = store.get_meta(nid)
    assert meta["has_transcription"] is True
    assert meta["transcription_stale"] is False
    assert "needs update" not in mcp.tool_list_notes({})[0]["text"]

    # Edit note -> revision 2 -> transcription is now stale
    store.save(nid, parse_save_payload({"pages": [{"strokes": []}]}))
    meta = store.get_meta(nid)
    assert meta["transcription_stale"] is True
    assert "needs update" in mcp.tool_list_notes({})[0]["text"]
    read_text = mcp.tool_read_note({"note_id": nid, "include_images": False})[0]["text"]
    assert "edited after the transcription was saved" in read_text
    assert "revision 1" in read_text
    assert "revision 2" in read_text

    # Re-save transcription at revision 2 -> fresh again
    mcp.tool_save_transcription({"note_id": nid, "text": "Line 1\nLine 2"})
    assert store.get_meta(nid)["transcription_stale"] is False
