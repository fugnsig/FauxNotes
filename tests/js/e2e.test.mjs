// End to end: build notes exactly as the tablet does, save them to the real
// Python server, then read them back through the real MCP server.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NoteModel } from "../../static/js/model.js";
import { renderImages, scribble } from "./render.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// On Windows "python3" is usually the Microsoft Store stub, so use the py launcher.
const PY = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");

// A throwaway home, so the server never reads or writes the real settings, certificates or logs.
const HOME = mkdtempSync(join(tmpdir(), "fauxnotes-e2e-home-"));
const ENV = { ...process.env, FAUXNOTES_HOME: HOME };

async function startServer(notesDir, port) {
  const proc = spawn(PY, [join(ROOT, "server.py"), "--port", String(port), "--notes-dir", notesDir, "--local-only", "--no-tray"], { stdio: "ignore", env: ENV });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return proc;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  proc.kill();
  throw new Error("server did not start");
}

async function save(base, model) {
  const payload = model.toPayload();
  payload.images = {};
  const dirty = [...model.dirtyPages];
  for (const i of dirty) payload.images[String(i)] = renderImages(payload.pages[i], payload.background);
  const counter = model.changeCounter;
  const res = await fetch(`${base}/api/notes/${model.id}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (res.ok) model.markSaved(dirty, counter, body.revision);
  return { status: res.status, body };
}

function mcp(notesDir, messages) {
  const input = messages.map((m) => JSON.stringify(m)).join("\n") + "\n";
  const out = spawnSync(PY, [join(ROOT, "mcp_server.py"), "--notes-dir", notesDir], { input, encoding: "utf8", env: ENV });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim().split("\n").map((l) => JSON.parse(l));
}

test("tablet save -> PC folder -> MCP read", async () => {
  const notesDir = mkdtempSync(join(tmpdir(), "pennotes-e2e-"));
  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const proc = await startServer(notesDir, port);
  try {
    const created = await (await fetch(`${base}/api/notes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    const m = new NoteModel({ id: created.id, revision: created.revision, background: created.background });
    m.setTitle("Weekly plan");
    for (const s of scribble(3, 4)) m.addStroke(0, s);
    m.addPage(0);
    for (const s of scribble(9, 2)) m.addStroke(1, s);
    let r = await save(base, m);
    assert.equal(r.status, 200);
    assert.equal(r.body.page_count, 2);
    assert.ok(!m.hasUnsaved());

    // Erase and undo on page 1, then save just that page.
    m.beginErase(0);
    m.eraseAt(0, 300, 186, 60, { snapshot: false });
    m.endErase(0);
    r = await save(base, m);
    assert.equal(r.status, 200);
    assert.equal(r.body.revision, 2);

    // A stale tablet (old revision) is told about the conflict.
    const stale = new NoteModel({ id: m.id, revision: 1, pages: m.pages });
    stale.addStroke(0, scribble(1, 1)[0]);
    r = await save(base, stale);
    assert.equal(r.status, 409);

    // Reload exactly as the app does.
    const loaded = await (await fetch(`${base}/api/notes/${m.id}`)).json();
    const again = new NoteModel({ id: m.id, title: loaded.note.title, revision: loaded.note.revision, pages: loaded.strokes.pages });
    assert.equal(again.pageCount, 2);
    assert.deepEqual(again.toPayload().pages, m.toPayload().pages);

    const out = mcp(notesDir, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_notes", arguments: { query: "weekly" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_note", arguments: { note_id: m.id } } },
    ]);
    assert.match(out[1].result.content[0].text, /Weekly plan/);
    const images = out[2].result.content.filter((c) => c.type === "image");
    assert.equal(images.length, 2);
    const expected = renderImages(m.toPayload().pages[0], m.background).png.split(",")[1];
    assert.equal(images[0].data, expected, "Claude sees exactly the page the tablet drew");
  } finally {
    proc.kill();
  }
});
