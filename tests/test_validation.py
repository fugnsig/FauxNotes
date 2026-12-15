from __future__ import annotations

import base64
import contextlib
import json
import math
from typing import Any

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from pennotes.validation import (
    MAX_PAGES,
    MAX_POINTS_PER_STROKE,
    SavePayload,
    ValidationError,
    clean_title,
    parse_save_payload,
)
from tests.conftest import FUZZ, IMAGES, JPG, PNG, data_url, payload


def test_valid_payload() -> None:
    p = parse_save_payload(payload(2))
    assert isinstance(p, SavePayload)
    assert len(p.pages) == 2
    assert set(p.images) == {0, 1}
    assert p.images[0].png == PNG
    assert p.images[0].jpg == JPG


def test_title_is_cleaned() -> None:
    assert clean_title("  a\nb\x00c\u2028d  ") == "a b c d"
    assert len(clean_title("x" * 5000)) == 200


BAD: list[tuple[str, Any]] = [
    ("not an object", [1, 2]),
    ("title not text", {**payload(images=False), "title": 5}),
    ("unknown background", {**payload(images=False), "background": "plaid"}),
    ("no pages", {**payload(images=False), "pages": []}),
    ("pages not list", {**payload(images=False), "pages": {"0": {}}}),
    ("too many pages", {**payload(images=False), "pages": [{"strokes": []}] * (MAX_PAGES + 1)}),
    ("stroke not object", {"pages": [{"strokes": [5]}]}),
    ("bad colour", {"pages": [{"strokes": [{"color": "red", "size": 2, "points": [[1, 1]]}]}]}),
    ("css injection colour", {"pages": [{"strokes": [{"color": "#000;x", "size": 2, "points": [[1, 1]]}]}]}),
    ("size bool", {"pages": [{"strokes": [{"color": "#000000", "size": True, "points": [[1, 1]]}]}]}),
    ("size huge", {"pages": [{"strokes": [{"color": "#000000", "size": 1e9, "points": [[1, 1]]}]}]}),
    ("empty points", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": []}]}]}),
    ("point wrong length", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[1]]}]}]}),
    ("point nan", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[math.nan, 1]]}]}]}),
    ("point inf", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[1, math.inf]]}]}]}),
    ("point string", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [["1", 1]]}]}]}),
    ("point far away", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[1e7, 1]]}]}]}),
    ("pressure > 1", {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[1, 1, 2]]}]}]}),
    (
        "too many points",
        {"pages": [{"strokes": [{"color": "#000000", "size": 2, "points": [[1, 1]] * (MAX_POINTS_PER_STROKE + 1)}]}]},
    ),
    ("image for missing page", {**payload(1), "images": {"3": IMAGES}}),
    ("image key not index", {**payload(1), "images": {"-1": IMAGES}}),
    ("image key path", {**payload(1), "images": {"../0": IMAGES}}),
    ("png wrong mime", {**payload(1), "images": {"0": {"png": data_url("image/gif", PNG), "jpg": IMAGES["jpg"]}}}),
    ("png not base64", {**payload(1), "images": {"0": {"png": "data:image/png;base64,@@@", "jpg": IMAGES["jpg"]}}}),
    ("png is jpeg", {**payload(1), "images": {"0": {"png": data_url("image/png", JPG), "jpg": IMAGES["jpg"]}}}),
    ("png truncated", {**payload(1), "images": {"0": {"png": data_url("image/png", PNG[:-20]), "jpg": IMAGES["jpg"]}}}),
    (
        "jpg truncated",
        {**payload(1), "images": {"0": {"png": IMAGES["png"], "jpg": data_url("image/jpeg", JPG[:5000])}}},
    ),
    ("jpg is png", {**payload(1), "images": {"0": {"png": IMAGES["png"], "jpg": data_url("image/jpeg", PNG)}}}),
    ("unicode digit image key", {**payload(1), "images": {"²": IMAGES}}),
    ("revision negative", {**payload(images=False), "revision": -1}),
    ("revision string", {**payload(images=False), "revision": "3"}),
    ("force string", {**payload(images=False), "force": "yes"}),
]


@pytest.mark.parametrize(("why", "body"), BAD, ids=[b[0] for b in BAD])
def test_rejects_bad_input(why: str, body: Any) -> None:
    with pytest.raises(ValidationError):
        parse_save_payload(body)


# ---------------------------------------------------------------- fuzzing
json_scalars = st.none() | st.booleans() | st.integers() | st.floats(allow_nan=True) | st.text(max_size=20)
json_values = st.recursive(
    json_scalars,
    lambda children: st.lists(children, max_size=5) | st.dictionaries(st.text(max_size=10), children, max_size=5),
    max_leaves=40,
)


@settings(max_examples=4000 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(json_values)
def test_fuzz_arbitrary_json_never_crashes(value: Any) -> None:
    with contextlib.suppress(ValidationError):
        parse_save_payload(value)


point = st.lists(
    st.floats(allow_nan=True, allow_infinity=True) | st.integers() | st.text(max_size=3), min_size=0, max_size=4
)
stroke = st.fixed_dictionaries(
    {},
    optional={
        "color": st.sampled_from(["#000000", "#ABCDEF", "red", "", "#12345", "#1234567"]) | st.text(max_size=8),
        "size": st.floats(allow_nan=True) | st.integers() | st.booleans(),
        "points": st.lists(point, max_size=6) | json_values,
    },
)
structured = st.fixed_dictionaries(
    {
        "pages": st.lists(
            st.fixed_dictionaries({}, optional={"strokes": st.lists(stroke, max_size=4) | json_values}), max_size=4
        )
    },
    optional={
        "title": json_values,
        "background": st.sampled_from(["blank", "lined", "grid", "dotted", "x"]) | json_values,
        "revision": json_values,
        "force": json_values,
        "images": st.dictionaries(st.text(max_size=4), json_values, max_size=3) | json_values,
    },
)


@settings(max_examples=4000 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(structured)
def test_fuzz_structured_payloads(value: dict[str, Any]) -> None:
    try:
        p = parse_save_payload(value)
    except ValidationError:
        return
    # Anything accepted must be clean and re-serialisable.
    for page in p.pages:
        for s in page:
            json.dumps(s.to_json(), allow_nan=False)
            assert all(math.isfinite(v) for pt in s.points for v in pt)


@settings(max_examples=1500 * FUZZ, deadline=None)
@given(st.binary(max_size=200), st.sampled_from(["image/png", "image/jpeg"]))
def test_fuzz_image_bytes(blob: bytes, mime: str) -> None:
    images = {"png": IMAGES["png"], "jpg": IMAGES["jpg"]}
    images["png" if mime == "image/png" else "jpg"] = f"data:{mime};base64," + base64.b64encode(blob).decode()
    with pytest.raises(ValidationError):
        parse_save_payload({**payload(1), "images": {"0": images}})
