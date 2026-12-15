from __future__ import annotations

import os

from pennotes.tray import TrayIcon, make_tray_png
from pennotes.validation import check_png


def test_make_tray_png_is_valid() -> None:
    png = make_tray_png(32)
    assert check_png(png) == (32, 32)


def test_tray_icon_lifecycle() -> None:
    tray = TrayIcon(tooltip="FauxNotes Test", on_open=lambda: None, on_quit=lambda: None)
    started = tray.start()
    if os.name == "nt":
        assert started is True
        tray.update_tooltip("FauxNotes - http://notes.local:8765")
    else:
        assert started is False
    tray.stop()
