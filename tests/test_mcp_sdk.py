"""Interoperability: talk to mcp_server.py with the official MCP Python SDK.

Skipped unless the SDK is installed (python -m pip install mcp).
"""

from __future__ import annotations

import asyncio
import sys

import pytest

from pennotes.store import NoteStore
from pennotes.validation import parse_save_payload
from tests.conftest import ROOT, payload

mcp = pytest.importorskip("mcp")


def test_official_sdk_client(store: NoteStore) -> None:
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    nid = store.create()["id"]
    store.save(nid, parse_save_payload(payload(2, title="SDK check")))

    async def run() -> None:
        params = StdioServerParameters(
            command=sys.executable, args=[str(ROOT / "mcp_server.py"), "--notes-dir", str(store.root)]
        )
        async with stdio_client(params) as (r, w), ClientSession(r, w) as s:
            await s.initialize()
            names = {t.name for t in (await s.list_tools()).tools}
            assert names == {"list_notes", "read_note", "search_notes", "save_transcription"}
            res = await s.call_tool("read_note", {"note_id": nid})
            assert [c.type for c in res.content].count("image") == 2
            bad = await s.call_tool("read_note", {"note_id": "../../etc"})
            assert bad.is_error

    asyncio.run(asyncio.wait_for(run(), 60))
