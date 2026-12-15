"""FauxNotes MCP server (stdio). Claude Code or Claude Desktop starts this.

claude mcp add --scope user fauxnotes -- python C:\\path\\to\\pen-notes\\mcp_server.py
"""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from pennotes.mcp import McpServer, run_stdio
from pennotes.store import NoteStore


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FauxNotes MCP server (stdio)")
    parser.add_argument(
        "--notes-dir", default=None, help="notes folder (default: the app's notes folder or PEN_NOTES_DIR)"
    )
    args = parser.parse_args(argv)
    # stdout carries the protocol, so all logging goes to stderr.
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr, format="fauxnotes: %(message)s")
    run_stdio(McpServer(NoteStore(args.notes_dir)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
