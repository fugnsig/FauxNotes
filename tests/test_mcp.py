from __future__ import annotations

import base64
import io
import json
import subprocess
import sys
from typing import Any

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from pennotes.mcp import MAX_IMAGES_PER_CALL, TOOLS, McpServer, parse_page_spec, run_stdio
from pennotes.store import NoteStore
from pennotes.validation import parse_save_payload
from tests.conftest import FUZZ, PNG, ROOT, payload
from tests.test_validation import json_values


@pytest.fixture
def mcp(store: NoteStore) -> McpServer:
    return McpServer(store)


def call(mcp: McpServer, name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
    res = mcp.handle(
        {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args or {}}}
    )
    assert isinstance(res, dict), res
    assert "result" in res, res
    return res["result"]  # type: ignore[no-any-return]


def text_of(result: dict[str, Any]) -> str:
    return "\n".join(c["text"] for c in result["content"] if c["type"] == "text")


def test_initialize_and_list(mcp: McpServer) -> None:
    res = mcp.handle(
        {
            "jsonrpc": "2.0",
            "id": 0,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "t", "version": "1"},
            },
        }
    )
    assert isinstance(res, dict)
    assert res["result"]["protocolVersion"] == "2025-06-18"
    assert res["result"]["serverInfo"]["name"] == "fauxnotes"
    res = mcp.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}})
    assert isinstance(res, dict)
    assert res["result"]["protocolVersion"] == "2025-11-25"
    assert mcp.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    res = mcp.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert isinstance(res, dict)
    assert {t["name"] for t in res["result"]["tools"]} == {
        "list_notes",
        "read_note",
        "search_notes",
        "save_transcription",
    }
    assert mcp.handle({"jsonrpc": "2.0", "id": 3, "method": "ping"}) == {"jsonrpc": "2.0", "id": 3, "result": {}}


def test_tools_end_to_end(mcp: McpServer, store: NoteStore) -> None:
    assert "No notes yet" in text_of(call(mcp, "list_notes"))
    nid = store.create("Project ideas")["id"]
    store.save(nid, parse_save_payload(payload(3, title="Project ideas")))
    listing = text_of(call(mcp, "list_notes"))
    assert "Project ideas" in listing
    assert nid in listing
    assert "3 pages" in listing

    res = call(mcp, "read_note", {"note_id": nid})
    images = [c for c in res["content"] if c["type"] == "image"]
    assert len(images) == 3
    assert all(c["mimeType"] == "image/png" for c in images)
    assert base64.b64decode(images[0]["data"]) == PNG
    assert "note.pdf" in text_of(res)

    res = call(mcp, "read_note", {"note_id": nid, "pages": "3, 1-1"})
    assert len([c for c in res["content"] if c["type"] == "image"]) == 2
    res = call(mcp, "read_note", {"note_id": nid, "include_images": False})
    assert not [c for c in res["content"] if c["type"] == "image"]

    assert "No notes matched" in text_of(call(mcp, "search_notes", {"query": "tomatoes"}))
    res = call(mcp, "save_transcription", {"note_id": nid, "text": "# Ideas\nGrow tomatoes"})
    assert not res["isError"]
    assert "tomatoes" in text_of(call(mcp, "search_notes", {"query": "TOMATOES"}))
    assert "Grow tomatoes" in text_of(call(mcp, "read_note", {"note_id": nid, "include_images": False}))
    assert "transcribed" in text_of(call(mcp, "list_notes"))


def test_image_limit(mcp: McpServer, store: NoteStore) -> None:
    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(MAX_IMAGES_PER_CALL + 3)))
    res = call(mcp, "read_note", {"note_id": nid})
    assert len([c for c in res["content"] if c["type"] == "image"]) == MAX_IMAGES_PER_CALL
    assert "Not shown" in text_of(res)


def test_list_notes_offset_past_end_and_unicode_page_spec(mcp: McpServer, store: NoteStore) -> None:
    nid = store.create("One")["id"]
    out = text_of(call(mcp, "list_notes", {"offset": 10}))
    assert "No notes at offset 10" in out
    res = call(mcp, "read_note", {"note_id": nid, "pages": "²"})
    assert res["isError"] is True
    assert "bad page number" in text_of(res)


@pytest.mark.parametrize(
    ("name", "args", "needle"),
    [
        ("read_note", {}, "note_id is required"),
        ("read_note", {"note_id": 5}, "must be text"),
        ("read_note", {"note_id": "../../etc"}, "not a valid note id"),
        ("read_note", {"note_id": "2020-01-01-000000-aaaa"}, "no note with that id"),
        ("read_note", {"note_id": "x", "bogus": 1}, "unknown argument"),
        ("list_notes", {"limit": 0}, "between"),
        ("list_notes", {"limit": True}, "whole number"),
        ("list_notes", {"limit": "5"}, "whole number"),
        ("search_notes", {"date_from": "yesterday"}, "2026-01-31"),
        ("search_notes", {"date_from": "2026-02-30"}, "valid calendar date"),
        ("search_notes", {"date_from": "2026-1-123"}, "valid calendar date"),
        ("search_notes", {"query": "x" * 2000}, "too long"),
        ("save_transcription", {"note_id": "nope-nope"}, "text is required"),
        ("save_transcription", {"note_id": "../x", "text": "hi"}, "not a valid note id"),
    ],
)
def test_tool_errors(mcp: McpServer, name: str, args: dict[str, Any], needle: str) -> None:
    res = call(mcp, name, args)
    assert res["isError"] is True
    assert needle in text_of(res)


def test_read_note_bad_pages(mcp: McpServer, store: NoteStore) -> None:
    nid = store.create()["id"]
    assert "no such pages" in text_of(call(mcp, "read_note", {"note_id": nid, "pages": "9"}))
    assert "bad page" in text_of(call(mcp, "read_note", {"note_id": nid, "pages": "1-x"}))
    # A blank page that was never drawn has no picture yet: said plainly.
    assert "No picture saved yet" in text_of(call(mcp, "read_note", {"note_id": nid}))


@pytest.mark.parametrize(
    ("msg", "code"),
    [
        ({"id": 1, "method": "ping"}, -32600),
        ({"jsonrpc": "1.0", "id": 1, "method": "ping"}, -32600),
        ({"jsonrpc": "2.0", "id": 1, "method": "nope"}, -32601),
        ({"jsonrpc": "2.0", "id": 1, "method": 7}, -32600),
        ({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": []}, -32602),
        ({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "rm_rf"}}, -32602),
        (
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "list_notes", "arguments": [1]}},
            -32602,
        ),
        ({"jsonrpc": "2.0", "id": {"a": 1}, "method": "ping"}, -32600),
        ({"jsonrpc": "2.0", "id": True, "method": "ping"}, -32600),
        ([], -32600),
        ("hello", -32600),
        (42, -32600),
    ],
)
def test_protocol_errors(mcp: McpServer, msg: Any, code: int) -> None:
    res = mcp.handle(msg)
    assert isinstance(res, dict)
    assert res["error"]["code"] == code


def test_batch_and_responses(mcp: McpServer) -> None:
    res = mcp.handle(
        [
            {"jsonrpc": "2.0", "id": 1, "method": "ping"},
            {"jsonrpc": "2.0", "method": "notifications/x"},
            {"jsonrpc": "2.0", "id": 9, "result": {}},
        ]
    )
    assert res == [{"jsonrpc": "2.0", "id": 1, "result": {}}]


def test_parse_page_spec() -> None:
    assert parse_page_spec("1-3,5", 10) == [1, 2, 3, 5]
    assert parse_page_spec("5-3", 10) == [3, 4, 5]
    assert parse_page_spec("2,2,2", 3) == [2]
    assert parse_page_spec("0-999999", 3) == [1, 2, 3]
    assert parse_page_spec(",,", 3) == []


def test_run_stdio_survives_garbage(store: NoteStore) -> None:
    lines = [
        b"not json\n",
        b"\xff\xfe\n",
        b"\n",
        b"   \n",
        b"[" * 50000 + b"\n",
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode() + b"\n",
        b'{"jsonrpc":"2.0","id":2,"method":"tools/list"}',  # no trailing newline at EOF
    ]
    out = io.BytesIO()
    run_stdio(McpServer(store), io.BytesIO(b"".join(lines)), out)
    responses = [json.loads(line) for line in out.getvalue().splitlines()]
    assert [r.get("error", {}).get("code") for r in responses[:3]] == [-32700, -32700, -32700]
    assert responses[3] == {"jsonrpc": "2.0", "id": 1, "result": {}}
    assert len(responses[4]["result"]["tools"]) == len(TOOLS)


def test_run_stdio_oversized_line(store: NoteStore, monkeypatch: pytest.MonkeyPatch) -> None:
    import pennotes.mcp as m

    monkeypatch.setattr(m, "MAX_LINE_BYTES", 1000)
    data = b'{"x":"' + b"a" * 5000 + b'"}\n' + b'{"jsonrpc":"2.0","id":7,"method":"ping"}\n'
    out = io.BytesIO()
    run_stdio(McpServer(store), io.BytesIO(data), out)
    responses = [json.loads(line) for line in out.getvalue().splitlines()]
    assert responses[0]["error"]["message"] == "message too large"
    assert responses[1]["id"] == 7


def test_real_subprocess(tmp_path: Any, store: NoteStore) -> None:
    """Run mcp_server.py exactly as Claude Code would, over pipes."""
    nid = store.create("From subprocess")["id"]
    store.save(nid, parse_save_payload(payload(1)))
    msgs = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "pytest", "version": "0"},
            },
        },
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "read_note", "arguments": {"note_id": nid}},
        },
    ]
    stdin = "".join(json.dumps(m) + "\n" for m in msgs).encode() + b"garbage\n"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "mcp_server.py"), "--notes-dir", str(store.root)],
        input=stdin,
        capture_output=True,
        timeout=30,
        check=True,
    )
    responses = [json.loads(line) for line in proc.stdout.splitlines()]
    assert [r.get("id") for r in responses] == [1, 2, 3, None]
    images = [c for c in responses[2]["result"]["content"] if c["type"] == "image"]
    assert base64.b64decode(images[0]["data"]) == PNG
    assert proc.stderr == b""


# ---------------------------------------------------------------- fuzzing
@settings(max_examples=3000 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(json_values)
def test_fuzz_any_message(mcp: McpServer, msg: Any) -> None:
    res = mcp.handle(msg)
    json.dumps(res)  # always serialisable
    for r in res if isinstance(res, list) else [res] if res else []:
        assert r["jsonrpc"] == "2.0"
        assert ("result" in r) != ("error" in r)


tool_names = st.sampled_from([t["name"] for t in TOOLS] + ["", "nope"]) | json_values
arg_values = json_values | st.sampled_from(
    ["..", "../../etc/passwd", "C:\\Windows", "\x00", "1-3", "9999999-1", "-", "1--2", "2026-13-45"]
)


@settings(max_examples=3000 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(
    tool_names,
    st.dictionaries(
        st.sampled_from(
            ["note_id", "pages", "include_images", "limit", "offset", "query", "date_from", "date_to", "text", "x"]
        ),
        arg_values,
        max_size=5,
    ),
)
def test_fuzz_tool_calls(mcp: McpServer, store: NoteStore, name: Any, args: dict[str, Any]) -> None:
    if not store.list_notes():
        nid = store.create("fuzz")["id"]
        store.save(nid, parse_save_payload(payload(2)))
    res = mcp.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
    assert isinstance(res, dict)
    json.dumps(res)
    if "result" in res:
        assert isinstance(res["result"]["content"], list)
        assert res["result"]["isError"] in (True, False)
    else:
        assert res["error"]["code"] == -32602


@settings(max_examples=2000 * FUZZ, deadline=None)
@given(st.text(max_size=60), st.integers(0, 50))
def test_fuzz_page_spec(spec: str, count: int) -> None:
    try:
        pages = parse_page_spec(spec, count)
    except ValueError:
        return
    assert all(1 <= p <= count for p in pages)
    assert len(pages) == len(set(pages))


@settings(max_examples=300 * FUZZ, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(st.binary(max_size=2000))
def test_fuzz_stdio_bytes(store: NoteStore, blob: bytes) -> None:
    out = io.BytesIO()
    run_stdio(McpServer(store), io.BytesIO(blob + b'\n{"jsonrpc":"2.0","id":"end","method":"ping"}\n'), out)
    lines = out.getvalue().splitlines()
    assert json.loads(lines[-1]) == {"jsonrpc": "2.0", "id": "end", "result": {}}
    for line in lines:
        json.loads(line)
