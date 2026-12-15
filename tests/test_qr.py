from __future__ import annotations

import pytest

from pennotes.qr import qr_matrix, qr_svg


def test_qr_matrix_dimensions_and_finders() -> None:
    mat = qr_matrix("http://192.168.1.103:8765")
    n = len(mat)
    assert n in (21, 25, 29, 33, 37, 41)
    assert all(len(row) == n for row in mat)
    # Top-left finder outer border is dark, inner 3x3 is dark.
    assert all(mat[0][c] for c in range(7))
    assert all(mat[6][c] for c in range(7))
    assert all(mat[r][c] for r in range(2, 5) for c in range(2, 5))


def test_qr_svg_output_and_length_limit() -> None:
    svg = qr_svg("http://notes.local:8765")
    assert svg.startswith("<svg ")
    assert 'fill="#ffffff"' in svg
    assert 'fill="#0b1218"' in svg
    assert svg.endswith("</svg>")
    with pytest.raises(ValueError, match="too long"):
        qr_matrix("x" * 200)
