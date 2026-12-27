import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { buildPdf } from "../../static/js/pdf.js";
import { NoteModel, MAX_PAGES, cleanFolderPath, folderView, isUsableStroke, modelFromDraft } from "../../static/js/model.js";
import { MemoryVaultBackend, OfflineVault, detectMobileBrowser, installInstructions, isAndroidDevice, isLocalNoteId, isMobileOrTabletDevice, shouldShowInstallPrompt } from "../../static/js/offline.js";
import { deglitchStrokeStart, detectShape, hexToHsv, hsvToHex, isPalmTouch, normalizeHex, pointInPolygon, shouldRejectTouch, smoothPoint, splitStrokeByCircle, strokeInLasso } from "../../static/js/ink.js";

const S = (x = 10) => ({ color: "#111827", size: 3, points: [[x, x, 0.5], [x + 50, x, 0.5]] });

test("undo and redo", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S());
  m.addStroke(0, S(100));
  assert.equal(m.pages[0].strokes.length, 2);
  m.undo(0);
  assert.equal(m.pages[0].strokes.length, 1);
  m.redo(0);
  assert.equal(m.pages[0].strokes.length, 2);
  m.undo(0);
  m.addStroke(0, S(300));
  assert.ok(!m.canRedo(0), "a new stroke clears redo");
});

test("an erase gesture is one undo step, and a miss adds none", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S(10));
  m.addStroke(0, S(500));
  const before = m.history[0].undo.length;
  m.beginErase(0);
  m.eraseAt(0, 30, 10, 10, { snapshot: false });
  m.eraseAt(0, 520, 500, 10, { snapshot: false });
  m.endErase(0);
  assert.equal(m.pages[0].strokes.length, 0);
  assert.equal(m.history[0].undo.length, before + 1);
  m.undo(0);
  assert.equal(m.pages[0].strokes.length, 2);
  const h = m.history[0].undo.length;
  m.beginErase(0);
  m.eraseAt(0, 1000, 1000, 5, { snapshot: false });
  m.endErase(0);
  assert.equal(m.history[0].undo.length, h);
});

test("pages: add, delete, and dirty tracking", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S());
  m.markSaved([0], m.changeCounter, 1);
  assert.ok(!m.hasUnsaved());
  const p = m.addPage(0);
  assert.equal(p, 1);
  assert.deepEqual([...m.dirtyPages], [1]);
  m.addPage(0); // insert between: pages 1 and 2 shift
  assert.deepEqual([...m.dirtyPages].sort(), [1, 2]);
  m.deletePage(0);
  assert.equal(m.pageCount, 2);
  assert.deepEqual([...m.dirtyPages].sort(), [0, 1]);
  m.deletePage(0);
  m.deletePage(0); // last page is cleared, not removed
  assert.equal(m.pageCount, 1);
});

test("changes during a save stay unsaved", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S());
  const counter = m.changeCounter;
  const dirty = [...m.dirtyPages];
  m.addPage(0);
  m.addStroke(1, S());
  m.markSaved(dirty, counter, 5);
  assert.equal(m.revision, 5);
  assert.ok(m.hasUnsaved());
  assert.ok(m.dirtyPages.has(1));
  assert.ok(!m.dirtyPages.has(0));
});

test("edits on the same page during a save stay dirty", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S(10));
  const counter = m.changeCounter;
  const dirty = [...m.dirtyPages];
  // User keeps writing on page 0 while page 0 is being saved.
  m.addStroke(0, S(200));
  m.markSaved(dirty, counter, 1);
  assert.equal(m.revision, 1);
  assert.ok(m.hasUnsaved());
  assert.ok(m.dirtyPages.has(0));
});

test("deleting the last page marks the note unsaved", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [] }, { strokes: [] }] });
  m.markSaved([0, 1], m.changeCounter, 1);
  assert.ok(!m.hasUnsaved());
  m.deletePage(1);
  assert.equal(m.pageCount, 1);
  assert.ok(m.hasUnsaved());
});

test("undo brings back a deleted page, in place and with its own undo steps", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [S(1)] }, { strokes: [] }, { strokes: [S(3)] }] });
  m.addStroke(1, S(2));
  const kept = m.pages[1];
  m.markSaved([1], m.changeCounter, 1);
  m.deletePage(1);
  m.addStroke(1, S(4)); // drawn on the page now showing, so it is undone first
  assert.equal(m.undo(1), true);
  assert.deepEqual(m.undo(1), { page: 1 });
  assert.equal(m.pages[1], kept);
  assert.equal(m.pageCount, 3);
  assert.deepEqual([...m.dirtyPages].sort(), [1, 2], "the pages that moved are saved again");
  assert.ok(m.undo(1));
  assert.equal(m.pages[1].strokes.length, 0);

  // The last page, then the one before it: each undo shows the page to press Undo on next.
  m.deletePage(2);
  m.deletePage(1);
  assert.deepEqual(m.undo(0), { page: 1 });
  assert.deepEqual(m.undo(1), { page: 2 });
  assert.equal(m.pages[2].strokes[0].points[0][0], 3);

  // A full note keeps the deleted page for later instead of dropping it.
  m.deletePage(2);
  while (m.addPage(m.pageCount - 1) >= 0);
  assert.equal(m.undo(1), false);
  m.deletePage(MAX_PAGES - 1);
  assert.deepEqual(m.undo(1), { page: 2 });
});

test("a save says a page was deleted until a save that includes it succeeds", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [S(1)] }, { strokes: [S(2)] }] });
  assert.equal(m.toPayload().page_deleted, false);
  const before = m.changeCounter;
  m.deletePage(1);
  m.addPage(0); // same page count again, so only this tells the PC
  assert.equal(m.toPayload().page_deleted, true);
  assert.equal(NoteModel.fromBackup(JSON.parse(JSON.stringify(m.toBackup()))).toPayload().page_deleted, true);
  m.markSaved([0], before, 1); // a save that started before the delete
  assert.equal(m.toPayload().page_deleted, true);
  m.markSaved([...m.dirtyPages], m.changeCounter, 2);
  assert.equal(m.toPayload().page_deleted, false);
});

test("page limit", () => {
  const m = new NoteModel({ id: "a" });
  for (let i = 0; i < MAX_PAGES + 5; i++) m.addPage(m.pageCount - 1);
  assert.equal(m.pageCount, MAX_PAGES);
});

test("backup round trip", () => {
  const m = new NoteModel({ id: "a", title: "T", revision: 3 });
  m.addStroke(0, S());
  const b = JSON.parse(JSON.stringify(m.toBackup()));
  const r = NoteModel.fromBackup(b);
  assert.equal(r.title, "T");
  assert.equal(r.revision, 3);
  assert.equal(r.pages[0].strokes.length, 1);
  assert.ok(r.hasUnsaved());
});

test("damaged strokes from disk are dropped, not fatal", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [S(), null, 5, { color: "red" }, { ...S(), points: [[NaN, 1]] }] }, { strokes: "x" }] });
  assert.equal(m.pages[0].strokes.length, 1);
  assert.equal(m.pages[1].strokes.length, 0);
  assert.ok(!isUsableStroke({ color: "#000000", size: 2, points: [] }));
});

test("fuzz: thousands of random edits keep the model consistent", () => {
  let seed = 7;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let run = 0; run < 40; run++) {
    const m = new NoteModel({ id: "f" });
    let page = 0;
    for (let step = 0; step < 400; step++) {
      const op = Math.floor(r() * 9);
      try {
        if (op === 0) m.addStroke(page, S(r() * 1000));
        else if (op === 1) m.undo(page);
        else if (op === 2) m.redo(page);
        else if (op === 3) { m.beginErase(page); m.eraseAt(page, r() * 1240, r() * 1754, 40, { snapshot: false }); m.endErase(page); }
        else if (op === 4) page = m.addPage(page) < 0 ? page : page + 1;
        else if (op === 5) { m.deletePage(page); page = Math.min(page, m.pageCount - 1); }
        else if (op === 6) page = Math.floor(r() * m.pageCount);
        else if (op === 7) m.markSaved([...m.dirtyPages], m.changeCounter, m.revision + 1);
        else m.setTitle(String(r()));
      } catch (e) {
        assert.fail(`op ${op} threw: ${e}`);
      }
      assert.equal(m.history.length, m.pageCount);
      assert.ok(page >= 0 && page < m.pageCount);
      for (const d of m.dirtyPages) assert.ok(d >= 0 && d < m.pageCount, "dirty page out of range");
      const p = m.toPayload();
      assert.equal(p.pages.length, m.pageCount);
    }
    assert.throws(() => m.addStroke(m.pageCount, S()), RangeError);
    assert.throws(() => m.undo(-1), RangeError);
  }
});

test("lasso operations: move, recolor, duplicate, delete, and undo", () => {
  const m = new NoteModel({ id: "a" });
  m.addStroke(0, S(10));
  m.addStroke(0, S(200));
  assert.ok(m.moveStrokes(0, [0], 50, 40));
  assert.equal(m.pages[0].strokes[0].points[0][0], 60);
  assert.equal(m.pages[0].strokes[0].points[0][1], 50);
  m.undo(0);
  assert.equal(m.pages[0].strokes[0].points[0][0], 10);

  assert.ok(m.recolorStrokes(0, [0, 1], "#dc2626"));
  assert.equal(m.pages[0].strokes[0].color, "#dc2626");
  assert.equal(m.pages[0].strokes[1].color, "#dc2626");

  const dup = m.duplicateStrokes(0, [0], 20, 20);
  assert.deepEqual(dup, [2]);
  assert.equal(m.pages[0].strokes.length, 3);
  assert.equal(m.pages[0].strokes[2].points[0][0], 30);

  assert.ok(m.deleteStrokes(0, [1, 2]));
  assert.equal(m.pages[0].strokes.length, 1);
  m.undo(0);
  assert.equal(m.pages[0].strokes.length, 3);
});

test("page reorder, notebooks, and pinning", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [S(10)] }, { strokes: [S(200)] }, { strokes: [S(400)] }] });
  m.markSaved([0, 1, 2], m.changeCounter, 1);
  assert.ok(m.movePage(0, 2));
  assert.equal(m.pages[2].strokes[0].points[0][0], 10);
  assert.equal(m.pages[0].strokes[0].points[0][0], 200);
  assert.ok(m.hasUnsaved());
  assert.ok(m.dirtyPages.has(0) && m.dirtyPages.has(1) && m.dirtyPages.has(2));

  m.setFolder("  Work\nNotes  ");
  m.setPinned(true);
  const p = m.toPayload();
  assert.equal(p.folder, "Work Notes");
  assert.equal(p.pinned, true);
});

test("shape snapping and lasso geometry + fuzz", () => {
  // Straight line
  const linePts = Array.from({ length: 12 }, (_, i) => [100 + i * 20, 200 + (i % 2) * 2, 0.5]);
  assert.equal(detectShape(linePts)?.kind, "line");

  // Circle
  const circlePts = Array.from({ length: 36 }, (_, i) => {
    const a = (i / 35) * Math.PI * 2;
    return [400 + Math.cos(a) * 80, 400 + Math.sin(a) * 80, 0.5];
  });
  assert.equal(detectShape(circlePts)?.kind, "circle");

  // Rectangle
  const rectPts = [
    ...Array.from({ length: 8 }, (_, i) => [100 + i * 25, 100, 0.5]),
    ...Array.from({ length: 8 }, (_, i) => [300, 100 + i * 20, 0.5]),
    ...Array.from({ length: 8 }, (_, i) => [300 - i * 25, 260, 0.5]),
    ...Array.from({ length: 8 }, (_, i) => [100, 260 - i * 20, 0.5]),
    [100, 100, 0.5],
  ];
  assert.equal(detectShape(rectPts)?.kind, "rectangle");

  // Colouring in: a long back-and-forth fill must stay freehand, not snap to a rectangle.
  const fillPts = [];
  for (let row = 0; row <= 20; row++) {
    for (let i = 0; i <= 10; i++) fillPts.push([row % 2 ? 200 - i * 10 : 100 + i * 10, 100 + row * 5, 0.5]);
  }
  for (let row = 20; row >= 0; row--) fillPts.push([100, 100 + row * 5, 0.5]);
  assert.equal(detectShape(fillPts), null);

  // Lasso containment
  const box = [[0, 0], [100, 0], [100, 100], [0, 100]];
  assert.ok(pointInPolygon(50, 50, box));
  assert.ok(!pointInPolygon(150, 50, box));
  assert.ok(strokeInLasso(S(10), box));
  assert.ok(!strokeInLasso(S(300), box));

  // Fuzz detectShape & strokeInLasso with 2,000 random point arrays
  let seed = 42;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 2000; i++) {
    const len = Math.floor(r() * 40);
    const pts = Array.from({ length: len }, () => [r() * 1240, r() * 1754, r()]);
    const res = detectShape(pts);
    if (res) {
      assert.ok(["line", "circle", "ellipse", "rectangle"].includes(res.kind));
      assert.ok(res.points.length >= 2);
      assert.ok(res.points.every((p) => p.every(Number.isFinite)));
    }
    strokeInLasso({ points: pts }, pts.slice(0, 6));
  }
});

test("live sync: applyRemoteStroke and stroke-level mergeRemote preserve undo & avoid conflicts", () => {
  const m = new NoteModel({
    id: "live-1",
    revision: 1,
    pages: [{ strokes: [{ id: "s_shared", color: "#111827", size: 3, points: [[10, 10, 0.5], [20, 20, 0.5]] }] }],
  });

  // Local device draws a stroke (gets auto-ID and undo history)
  m.addStroke(0, S(50));
  const localId = m.pages[0].strokes[1].id;
  assert.ok(typeof localId === "string" && localId.length > 0);
  assert.ok(m.canUndo(0));

  // Remote device streams a live stroke -> applied without wiping undo or marking extra dirty
  assert.ok(m.applyRemoteStroke(0, { id: "s_remote_1", color: "#dc2626", size: 4, points: [[300, 300, 0.5]] }));
  assert.equal(m.pages[0].strokes.length, 3);
  assert.ok(m.canUndo(0));

  // Remote device updates the same stroke ID (e.g. shape snap) -> replaces in place
  assert.ok(m.applyRemoteStroke(0, { id: "s_remote_1", color: "#dc2626", size: 4, points: [[300, 300, 0.5], [400, 300, 0.5]] }));
  assert.equal(m.pages[0].strokes.length, 3);
  assert.equal(m.pages[0].strokes[2].points.length, 2);

  // Local device erases s_shared -> tombstone recorded in deletedIds
  assert.equal(m.eraseAt(0, 15, 15, 16), 1);
  assert.ok(m.deletedIds.has("s_shared"));

  // Remote save arrives containing s_shared + a brand new stroke s_remote_2
  const res = m.mergeRemote({
    title: "Updated",
    background: "grid",
    folder: "Work",
    pinned: true,
    revision: 2,
    pages: [{
      strokes: [
        { id: "s_shared", color: "#111827", size: 3, points: [[10, 10, 0.5], [20, 20, 0.5]] },
        { id: "s_remote_2", color: "#15803d", size: 3, points: [[600, 600, 0.5]] },
      ],
    }],
  });
  assert.ok(res.merged && res.hadLocal);
  assert.equal(m.revision, 2);
  const ids = m.pages[0].strokes.map((s) => s.id);
  // s_shared stays deleted (tombstone), BOTH localId and s_remote_2 survive!
  assert.ok(!ids.includes("s_shared"));
  assert.ok(ids.includes(localId));
  assert.ok(ids.includes("s_remote_2"));
  assert.ok(m.canUndo(0));
});

test("fuzz: 2,000 concurrent two-device live sync and merge operations stay consistent", () => {
  let seed = 987654321;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const ri = (n) => Math.floor(r() * n);

  const devA = new NoteModel({ id: "fuzz-sync", revision: 1 });
  const devB = new NoteModel({ id: "fuzz-sync", revision: 1 });

  for (let step = 0; step < 2000; step++) {
    const actor = r() < 0.5 ? devA : devB;
    const peer = actor === devA ? devB : devA;
    const p = ri(actor.pageCount);
    const op = ri(8);

    if (op < 3) {
      const st = { color: "#111827", size: 3, points: [[ri(1000), ri(1500), 0.5], [ri(1000), ri(1500), 0.5]] };
      if (actor.addStroke(p, st)) {
        const added = actor.pages[p].strokes[actor.pages[p].strokes.length - 1];
        if (r() < 0.6) peer.applyRemoteStroke(p, added);
      }
    } else if (op === 3) {
      actor.eraseAt(p, ri(1000), ri(1500), 40);
    } else if (op === 4) {
      actor.undo(p);
    } else if (op === 5) {
      actor.redo(p);
    } else if (op === 6 && actor.pageCount < 6) {
      actor.addPage(p);
    } else {
      // Simulate peer receiving actor's saved payload and merging in-place
      const payload = actor.toPayload();
      const nextRev = Math.max(actor.revision, peer.revision) + 1;
      peer.mergeRemote({ ...payload, revision: nextRev });
      actor.markSaved([...actor.dirtyPages], actor.changeCounter, nextRev);
    }

    // Invariants on both devices
    for (const d of [devA, devB]) {
      assert.ok(d.pageCount >= 1 && d.pageCount <= MAX_PAGES);
      for (const page of d.pages) {
        const seen = new Set();
        for (const s of page.strokes) {
          assert.ok(Array.isArray(s.points) && s.points.length >= 1);
          if (s.id) {
            assert.ok(!seen.has(s.id), `duplicate stroke id ${s.id}`);
            seen.add(s.id);
          }
        }
      }
    }
  }
});

test("palm rejection and stroke stabilization: active pens, passive styluses, and fingers", () => {
  // Active pens & mice are NEVER rejected by palm filters
  assert.equal(isPalmTouch({ pointerType: "pen", width: 80, height: 80, pressure: 1 }), false);
  assert.equal(isPalmTouch({ pointerType: "mouse", width: 80, height: 80, pressure: 1 }), false);
  assert.equal(shouldRejectTouch({ pointerType: "pen", width: 1, height: 1 }, { activePointerType: "pen", lastPenAt: 1000, now: 1010 }), false);

  // Palm-sized touch contacts are rejected even with NO active pen (passive stylus mode)
  assert.equal(isPalmTouch({ pointerType: "touch", width: 42, height: 48, pressure: 0.5 }), true);
  assert.equal(isPalmTouch({ pointerType: "touch", width: 28, height: 28, pressure: 0.5 }), true); // 784 > 750
  assert.equal(isPalmTouch({ pointerType: "touch", width: 25, height: 20, pressure: 0.96 }), true);

  // Normal fingertip / passive capacitive stylus / zero-size touch are allowed when no pen is active
  assert.equal(isPalmTouch({ pointerType: "touch", width: 16, height: 16, pressure: 0.5 }), false);
  assert.equal(isPalmTouch({ pointerType: "touch", width: 8, height: 8, pressure: 0.5 }), false);
  assert.equal(isPalmTouch({ pointerType: "touch", width: 1, height: 1, pressure: 0.5 }), false);
  assert.equal(shouldRejectTouch({ pointerType: "touch", width: 16, height: 16 }, { activePointerType: null, lastPenAt: 0, now: 5000 }), false);

  // Pen active or within cooldown window rejects ALL touch contacts (even small knuckle touches)
  assert.equal(shouldRejectTouch({ pointerType: "touch", width: 12, height: 12 }, { activePointerType: "pen", lastPenAt: 0, now: 5000 }), true);
  assert.equal(shouldRejectTouch({ pointerType: "touch", width: 12, height: 12 }, { activePointerType: null, lastPenAt: 4600, now: 5000, cooldownMs: 700 }), true);
  assert.equal(shouldRejectTouch({ pointerType: "touch", width: 12, height: 12 }, { activePointerType: null, lastPenAt: 4000, now: 5000, cooldownMs: 700 }), false);

  // Velocity-adaptive smoothing damps small jitter more than large deliberate moves
  const small = smoothPoint([100, 100, 0.5], [101, 100, 0.6]);
  assert.ok(small[0] > 100 && small[0] < 100.5, "micro-jitter is damped");
  assert.equal(small[2], 0.6);

  const fast = smoothPoint([100, 100, 0.5], [140, 100, 0.7]);
  assert.ok(fast[0] > 130 && fast[0] <= 140, "fast stroke tracks closely");
});

test("fuzz: 3,000 random palm-rejection and stroke-smoothing cases maintain invariants", () => {
  let seed = 135792468;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const types = ["pen", "touch", "mouse", "", null, undefined];
  const weirdNums = [0, -1, 1, 12, 24, 31, 60, 120, NaN, Infinity, -Infinity, undefined];

  for (let i = 0; i < 3000; i++) {
    const pt = types[Math.floor(r() * types.length)];
    const ev = {
      pointerType: pt,
      width: weirdNums[Math.floor(r() * weirdNums.length)],
      height: weirdNums[Math.floor(r() * weirdNums.length)],
      pressure: weirdNums[Math.floor(r() * weirdNums.length)],
    };
    const palm = isPalmTouch(ev);
    assert.equal(typeof palm, "boolean");
    if (pt !== "touch") assert.equal(palm, false);
    if (pt === "touch" && Number.isFinite(ev.width) && ev.width > 30) assert.equal(palm, true);

    const active = types[Math.floor(r() * 3)];
    const now = 10000 + Math.floor(r() * 2000);
    const lastPenAt = r() < 0.5 ? now - Math.floor(r() * 1200) : 0;
    const rejected = shouldRejectTouch(ev, { activePointerType: active, lastPenAt, now, cooldownMs: 700 });
    assert.equal(typeof rejected, "boolean");
    if (pt !== "touch") assert.equal(rejected, false);
    if (pt === "touch" && active === "pen") assert.equal(rejected, true);

    const px = r() * 1240;
    const py = r() * 1754;
    const rx = r() * 1240;
    const ry = r() * 1754;
    const sm = smoothPoint([px, py, 0.5], [rx, ry, r()]);
    assert.equal(sm.length, 3);
    assert.ok(sm.every(Number.isFinite));
    assert.ok(sm[0] >= Math.min(px, rx) - 1e-9 && sm[0] <= Math.max(px, rx) + 1e-9);
    assert.ok(sm[1] >= Math.min(py, ry) - 1e-9 && sm[1] <= Math.max(py, ry) + 1e-9);
  }
});

test("deglitchStrokeStart removes Android/Lenovo pen start-of-stroke V-kinks without harming real strokes", () => {
  // Real Lenovo pen traces that exhibited the P1 ghost spike
  const realTraces = [
    [[1024.6, 235.0, 0.197], [1037.5, 263.0, 0.197], [1019.7, 247.7, 0.305], [1017.9, 255.8, 0.371]],
    [[162.3, 353.2, 0.181], [178.8, 372.6, 0.181], [165.0, 347.7, 0.222], [164.2, 340.3, 0.26]],
    [[299.4, 357.3, 0.38], [299.4, 381.0, 0.38], [299.4, 350.1, 0.471], [299.0, 346.6, 0.539]],
    [[270.0, 400.6, 0.38], [272.4, 412.0, 0.38], [256.7, 399.8, 0.473], [252.6, 400.2, 0.541]],
  ];
  for (const pts of realTraces) {
    const beforeLen = pts.length;
    const p0 = pts[0];
    const p2 = pts[2];
    assert.equal(deglitchStrokeStart(pts), true);
    assert.equal(pts.length, beforeLen - 1);
    assert.deepEqual(pts[0], p0);
    assert.deepEqual(pts[1], p2);
  }

  // Smooth curve / straight line must NOT be touched
  const smooth = [[100, 100, 0.5], [108, 106, 0.5], [116, 113, 0.5], [124, 120, 0.5]];
  assert.equal(deglitchStrokeStart(smooth), false);
  assert.equal(smooth.length, 4);

  // Fuzz 2,000 random point arrays
  let seed = 24681357;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 2000; i++) {
    const n = Math.floor(r() * 10);
    const pts = Array.from({ length: n }, () => [r() * 1240, r() * 1754, r()]);
    const first = pts[0];
    const last = pts[pts.length - 1];
    deglitchStrokeStart(pts);
    if (n > 0) {
      assert.ok(pts.length >= 1 && pts.length <= n);
      assert.deepEqual(pts[0], first);
      if (n >= 3) assert.deepEqual(pts[pts.length - 1], last);
    }
  }
});

test("precision eraser splits strokes cleanly, tombstones original ID, and undoes in one step", () => {
  const m = new NoteModel({ id: "prec-1" });
  // Horizontal line from x=100 to x=300 at y=200
  m.addStroke(0, { id: "s_line", color: "#111827", size: 4, points: [[100, 200, 0.5], [200, 200, 0.5], [300, 200, 0.5]] });

  // Erase a 20px circle right in the middle (x=200, y=200)
  m.beginErase(0);
  const changed = m.eraseAt(0, 200, 200, 20, { snapshot: false, mode: "precision" });
  m.endErase(0);
  assert.equal(changed, 1);
  assert.equal(m.pages[0].strokes.length, 2, "stroke split into left and right pieces");
  assert.ok(m.deletedIds.has("s_line"), "original stroke ID tombstoned for live sync");

  const [left, right] = m.pages[0].strokes;
  assert.notEqual(left.id, "s_line");
  assert.notEqual(right.id, "s_line");
  assert.notEqual(left.id, right.id);
  // Left piece ends around x=178.6, right piece starts around x=221.4
  assert.equal(left.points[0][0], 100);
  assert.ok(left.points[left.points.length - 1][0] < 185);
  assert.ok(right.points[0][0] > 215);
  assert.equal(right.points[right.points.length - 1][0], 300);

  // One undo restores the original intact stroke
  assert.ok(m.undo(0));
  assert.equal(m.pages[0].strokes.length, 1);
  assert.equal(m.pages[0].strokes[0].id, "s_line");

  // Complete erasure removes the stroke entirely
  const allGone = splitStrokeByCircle({ color: "#111827", size: 4, points: [[100, 100, 0.5], [110, 100, 0.5]] }, 105, 100, 30);
  assert.deepEqual(allGone, []);

  // Miss returns null (zero allocation)
  const miss = splitStrokeByCircle({ color: "#111827", size: 4, points: [[100, 100, 0.5], [150, 100, 0.5]] }, 500, 500, 20);
  assert.equal(miss, null);
});

test("fuzz: 2,500 random precision erase cuts keep valid geometry and finite coordinates", () => {
  let seed = 11223344;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  for (let i = 0; i < 2500; i++) {
    const n = 1 + Math.floor(r() * 18);
    const pts = Array.from({ length: n }, () => [r() * 1240, r() * 1754, 0.1 + r() * 0.9]);
    const stroke = { id: `s_${i}`, color: "#1d4ed8", size: 2 + r() * 8, points: pts };
    const cx = r() * 1240;
    const cy = r() * 1754;
    const rad = 4 + r() * 40;
    const res = splitStrokeByCircle(stroke, cx, cy, rad);
    if (res === null) continue;
    assert.ok(Array.isArray(res));
    for (const piece of res) {
      assert.ok(isUsableStroke(piece));
      assert.ok(typeof piece.id === "string" && piece.id !== stroke.id);
      for (const pt of piece.points) {
        assert.ok(pt.every(Number.isFinite));
      }
    }
  }
});

test("OfflineVault: offline create, edit, pin, delete, server cache merge, and sync promotion", async () => {
  const v = new OfflineVault(new MemoryVaultBackend());

  // 1. Cache initial library from PC
  await v.cacheLibraryList([
    { id: "n1", title: "Home Note", updated: "2026-12-16T08:00:00Z", pinned: false, folder: "Work", revision: 1, page_count: 1 },
    { id: "n2", title: "Old Note", updated: "2026-12-15T08:00:00Z", pinned: false, folder: "", revision: 1, page_count: 1 },
  ]);
  await v.cacheNote("n1", { id: "n1", title: "Home Note", updated: "2026-12-16T08:00:00Z", pinned: false, folder: "Work", revision: 1, page_count: 1 }, {
    format: 1,
    pages: [{ strokes: [{ id: "s1", color: "#111827", size: 3, points: [[10, 10, 0.5]] }] }],
  });
  assert.equal(await v.getPendingCount(), 0);

  // 2. Go offline: create a new note, edit n1, pin n1, delete n2
  const created = await v.createOfflineNote({ title: "Cafe Ideas", folder: "Ideas" });
  const localId = created.note.id;
  assert.ok(isLocalNoteId(localId));

  const m = new NoteModel({ id: "n1", title: "Home Note", revision: 1, pages: [{ strokes: [] }] });
  m.addStroke(0, S(50));
  await v.saveLocalDraft(m, { dirty: true });
  await v.updateLocalMeta("n1", { pinned: true });
  await v.markDeleted("n2");

  // Pending count should be 3 (localId create, n1 edit, n2 delete)
  assert.equal(await v.getPendingCount(), 3);
  const visible = await v.listNotes();
  assert.equal(visible.length, 2, "deleted n2 is hidden offline");
  assert.equal(visible[0].id, "n1", "pinned note sorts first");
  assert.equal(visible[0].offline_pending, true);
  assert.equal(visible[1].id, localId);

  // 3. Reconnecting and caching server list must NOT overwrite dirty/offline/deleted records
  await v.cacheLibraryList([
    { id: "n1", title: "Server Stale", updated: "2026-12-16T08:00:00Z", pinned: false, folder: "Work", revision: 1, page_count: 1 },
    { id: "n2", title: "Old Note", updated: "2026-12-15T08:00:00Z", pinned: false, folder: "", revision: 1, page_count: 1 },
  ]);
  assert.equal(await v.getPendingCount(), 3);
  assert.equal((await v.getNote("n1")).meta.pinned, true);

  // 4. Promote offline note to real PC ID and mark synced
  await v.markSynced(localId, {
    newId: "2026-12-16-090000-abcd",
    meta: { id: "2026-12-16-090000-abcd", title: "Cafe Ideas", updated: "2026-12-16T09:00:00Z", pinned: false, folder: "Ideas", revision: 1, page_count: 1 },
    strokes: created.strokes,
  });
  await v.markSynced("n1", {
    meta: { id: "n1", title: "Home Note", updated: "2026-12-16T09:00:01Z", pinned: true, folder: "Work", revision: 2, page_count: 1 },
    strokes: { format: 1, pages: m.toPayload().pages },
  });
  await v.markSynced("n2", { deleted: true });

  assert.equal(await v.getPendingCount(), 0);
  assert.equal(await v.getNote(localId), null);
  assert.ok(await v.getNote("2026-12-16-090000-abcd"));
});

test("fuzz: 1,000 random OfflineVault offline/sync operations stay consistent", async () => {
  let seed = 77889911;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const v = new OfflineVault(new MemoryVaultBackend());
  const knownIds = [];

  for (let step = 0; step < 1000; step++) {
    const op = Math.floor(r() * 6);
    if (op === 0 || knownIds.length === 0) {
      const c = await v.createOfflineNote({ title: `Note ${step}`, folder: r() < 0.5 ? "Work" : "" });
      knownIds.push(c.note.id);
    } else if (op === 1) {
      const id = knownIds[Math.floor(r() * knownIds.length)];
      const m = new NoteModel({ id, title: `Edited ${step}`, revision: 1 });
      m.addStroke(0, S(step % 800));
      await v.saveLocalDraft(m, { dirty: true });
    } else if (op === 2) {
      const id = knownIds[Math.floor(r() * knownIds.length)];
      await v.updateLocalMeta(id, { pinned: r() < 0.5, folder: r() < 0.3 ? "Trip" : "" });
    } else if (op === 3) {
      const id = knownIds[Math.floor(r() * knownIds.length)];
      await v.markDeleted(id);
    } else if (op === 4) {
      const pending = await v.getPendingNotes();
      if (pending.length) {
        const rec = pending[0];
        if (rec.deleted) {
          await v.markSynced(rec.id, { deleted: true });
        } else {
          const newId = isLocalNoteId(rec.id) ? `srv-${step}` : rec.id;
          await v.markSynced(rec.id, { newId, meta: { ...rec.meta, id: newId, revision: (rec.meta.revision || 0) + 1 }, strokes: rec.strokes });
          if (newId !== rec.id) knownIds.push(newId);
        }
      }
    } else {
      await v.cacheLibraryList([
        { id: `srv-${step}`, title: `Server ${step}`, updated: new Date().toISOString(), pinned: false, folder: "", revision: 1, page_count: 1 },
      ]);
    }
  }

  const list = await v.listNotes();
  const pending = await v.getPendingNotes();
  assert.ok(Array.isArray(list));
  assert.ok(Array.isArray(pending));
  // Every visible note has a unique ID and pinned notes always precede unpinned notes
  const seen = new Set();
  let seenUnpinned = false;
  for (const n of list) {
    assert.ok(!seen.has(n.id));
    seen.add(n.id);
    if (!n.pinned) seenUnpinned = true;
    else assert.ok(!seenUnpinned, "pinned notes must sort before unpinned");
  }
});

test("Browser-agnostic mobile Home screen prompt detection and tailored guides", () => {
  const uaChrome = "Mozilla/5.0 (Linux; Android 14; TB350FU) AppleWebKit/537.36 Chrome/126.0";
  const uaSamsung = "Mozilla/5.0 (Linux; Android 14; SM-X710) SamsungBrowser/25.0 Chrome/121.0";
  const uaFirefox = "Mozilla/5.0 (Android 14; Tablet; rv:128.0) Gecko/128.0 Firefox/128.0";
  const uaEdge = "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 EdgA/126.0";
  const uaOpera = "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 OPR/82.0";
  const uaIos = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1";
  const uaWin = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0";

  assert.equal(isAndroidDevice(uaChrome), true);
  assert.equal(isMobileOrTabletDevice(uaIos), true);
  assert.equal(isMobileOrTabletDevice(uaWin), false);

  assert.equal(detectMobileBrowser(uaSamsung).browser, "samsung");
  assert.equal(detectMobileBrowser(uaFirefox).browser, "firefox");
  assert.equal(detectMobileBrowser(uaEdge).browser, "edge");
  assert.equal(detectMobileBrowser(uaOpera).browser, "opera");
  assert.equal(detectMobileBrowser(uaChrome).browser, "chrome");
  assert.equal(detectMobileBrowser(uaIos).os, "ios");

  assert.equal(installInstructions(uaChrome).showChromiumFlag, true);
  assert.equal(installInstructions(uaSamsung).showChromiumFlag, false);
  assert.ok(installInstructions(uaSamsung).steps[0].includes("Samsung Internet"));
  assert.equal(installInstructions(uaFirefox).showChromiumFlag, false);
  assert.ok(installInstructions(uaFirefox).steps[0].includes("Firefox"));
  assert.equal(installInstructions(uaEdge).showChromiumFlag, true);
  assert.ok(installInstructions(uaEdge).steps[1].includes("Add to phone"));
  assert.equal(installInstructions(uaIos).showChromiumFlag, false);
  assert.ok(installInstructions(uaIos).steps[0].includes("Share"));

  // Shows ONLY on mobile/tablet, when not already standalone, setting enabled, and not dismissed
  assert.equal(shouldShowInstallPrompt({ isMobile: true, isStandalone: false, promptEnabled: true, dismissed: false }), true);
  assert.equal(shouldShowInstallPrompt({ isMobile: false, isStandalone: false, promptEnabled: true, dismissed: false }), false);
  assert.equal(shouldShowInstallPrompt({ isMobile: true, isStandalone: true, promptEnabled: true, dismissed: false }), false);
  assert.equal(shouldShowInstallPrompt({ isMobile: true, isStandalone: false, promptEnabled: false, dismissed: false }), false);
  assert.equal(shouldShowInstallPrompt({ isMobile: true, isStandalone: false, promptEnabled: true, dismissed: true }), false);
});

test("OfflineVault keeps every unlocked note and lists the ones still to download", async () => {
  const v = new OfflineVault(new MemoryVaultBackend());
  const strokes = { format: 1, pages: [{ strokes: [S(1)] }] };
  const meta = (i, extra = {}) => ({ id: `n${i}`, title: `Note ${i}`, updated: "2026-12-16T00:00:00Z", revision: 1, ...extra });
  const list = Array.from({ length: 120 }, (_, i) => meta(i));
  await v.cacheLibraryList([...list, meta("locked", { locked: true })]);
  assert.equal((await v.notesToDownload()).length, 120, "locked notes are never downloaded");
  for (const m of list) await v.cacheNote(m.id, m, strokes);
  assert.deepEqual(await v.notesToDownload(), []);
  assert.deepEqual((await v.getNote("n0")).strokes, strokes, "old notes are not dropped");

  // The PC has a newer n0: keep the old strokes until the new ones arrive.
  await v.cacheLibraryList([meta(0, { revision: 2 }), ...list.slice(1)]);
  assert.deepEqual(await v.notesToDownload(), ["n0"]);
  assert.deepEqual((await v.getNote("n0")).strokes, strokes);
});

test("offline shell lists every script, so none is missing without the PC", () => {
  const sw = readFileSync(new URL("../../static/sw.js", import.meta.url), "utf8");
  for (const f of readdirSync(new URL("../../static/js/", import.meta.url))) assert.ok(sw.includes(`"/static/js/${f}"`), f);
});

test("buildPdf: every xref offset points at its object", async () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const blob = buildPdf([{ jpg, w: 1240, h: 1754 }, { jpg, w: 1754, h: 1240 }], "Caf\u00e9 (1)");
  const pdf = Buffer.from(await blob.arrayBuffer()).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4\n") && pdf.endsWith("%%EOF\n"));
  const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.ok(pdf.startsWith("xref\n0 10\n", xref));
  const offsets = [...pdf.slice(xref).matchAll(/(\d{10}) 00000 n/g)].map((x) => Number(x[1]));
  assert.equal(offsets.length, 9);
  offsets.forEach((off, i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj\n`, off)));
  assert.ok(pdf.includes("/Title (Caf?  1 )"));
  assert.ok(pdf.includes("[0 0 841.89 595.28]"), "landscape page");
});

test("eraseAlongPath batches multi-step precision and whole-stroke erasing cleanly", () => {
  const m = new NoteModel({ id: "batch-erase" });
  for (let k = 0; k < 200; k++) {
    m.addStroke(0, { color: "#111827", size: 3, points: [[50, 50 + k * 8, 0.5], [400, 50 + k * 8, 0.5]] });
  }
  const path = Array.from({ length: 30 }, (_, i) => [200, 50 + i * 20]);
  m.beginErase(0);
  const changed = m.eraseAlongPath(0, path, 16, { snapshot: false, mode: "precision" });
  m.endErase(0);
  assert.ok(changed > 20);
  // Every cut horizontal line was split into left & right pieces cleanly
  assert.ok(m.pages[0].strokes.length > 200);
  // Single undo restores all 200 intact strokes
  assert.ok(m.undo(0));
  assert.equal(m.pages[0].strokes.length, 200);

  // Whole-stroke batch mode removes every touched stroke in one pass
  m.beginErase(0);
  const removed = m.eraseAlongPath(0, path, 16, { snapshot: false, mode: "stroke" });
  m.endErase(0);
  assert.ok(removed > 20);
  assert.equal(m.pages[0].strokes.length, 200 - removed);
});

test("colour wheel math: normalizeHex, hsvToHex, and hexToHsv round-trip + fuzz", () => {
  assert.equal(normalizeHex("#FFF"), "#ffffff");
  assert.equal(normalizeHex("0f8"), "#00ff88");
  assert.equal(normalizeHex(" #58F777 "), "#58f777");
  assert.equal(normalizeHex("not-a-color"), null);
  assert.equal(normalizeHex("#12345"), null);

  assert.equal(hsvToHex(0, 1, 1), "#ff0000");
  assert.equal(hsvToHex(120, 1, 1), "#00ff00");
  assert.equal(hsvToHex(240, 1, 1), "#0000ff");
  assert.equal(hsvToHex(0, 0, 0), "#000000");
  assert.equal(hsvToHex(0, 0, 1), "#ffffff");

  // Round-trip fuzz across 1,000 random hex colours
  let seed = 31415926;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 1000; i++) {
    const hex = `#${Math.floor(r() * 0x1000000).toString(16).padStart(6, "0")}`;
    const { h, s, v } = hexToHsv(hex);
    assert.ok(Number.isFinite(h) && h >= 0 && h <= 360);
    assert.ok(Number.isFinite(s) && s >= 0 && s <= 1);
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
    const back = hsvToHex(h, s, v);
    assert.match(back, /^#[0-9a-f]{6}$/);
    // Each RGB channel must match within +/-1 rounding step
    for (const off of [1, 3, 5]) {
      const a = parseInt(hex.slice(off, off + 2), 16);
      const b = parseInt(back.slice(off, off + 2), 16);
      assert.ok(Math.abs(a - b) <= 1, `${hex} -> ${back}`);
    }
  }
});

test("offline draft: erased strokes stay erased and PC strokes survive the merge", async () => {
  const pcA = { ...S(10), id: "s-a" };
  const pcB = { ...S(200), id: "s-b" };
  const m = new NoteModel({ id: "2026-01-01-000000-abcd", revision: 3, pages: [{ strokes: [pcA] }] });
  m.addStroke(0, { ...S(400), id: "s-local" });
  m.deleteStrokes(0, [0]); // erase pcA offline

  // Both ways a draft survives a reload: the localStorage backup and the IndexedDB vault.
  const fromBackup = NoteModel.fromBackup(JSON.parse(JSON.stringify(m.toBackup())));
  const v = new OfflineVault(new MemoryVaultBackend());
  await v.saveLocalDraft(m, { dirty: true });
  const fromVault = modelFromDraft(await v.getNote(m.id));

  for (const draft of [fromBackup, fromVault]) {
    // The PC still has pcA and gained pcB meanwhile.
    draft.mergeRemote({ revision: 4, pages: [{ strokes: [pcA, pcB] }] });
    const ids = draft.pages[0].strokes.map((s) => s.id).sort();
    assert.deepEqual(ids, ["s-b", "s-local"]);
    assert.ok(draft.hasUnsaved());
    assert.equal(draft.revision, 4);
  }
});

test("OfflineVault.promoteLocal re-keys an offline note and keeps it queued", async () => {
  const v = new OfflineVault(new MemoryVaultBackend());
  const { note } = await v.createOfflineNote({ title: "Train notes" });
  await v.promoteLocal(note.id, "2026-01-01-000000-abcd", 0);
  assert.equal(await v.getNote(note.id), null);
  const rec = await v.getNote("2026-01-01-000000-abcd");
  assert.equal(rec.isLocalOnly, false);
  assert.equal(rec.dirty, true);
  assert.equal(rec.meta.id, "2026-01-01-000000-abcd");
  assert.equal(await v.getPendingCount(), 1);
});

test("landscape toggle marks every page for re-render and round-trips", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [] }, { strokes: [] }] });
  assert.equal(m.landscape, false);
  m.setLandscape(true);
  assert.deepEqual([...m.dirtyPages].sort(), [0, 1]);
  assert.equal(m.toPayload().landscape, true);
  assert.equal(NoteModel.fromBackup(m.toBackup()).landscape, true);
  const other = new NoteModel({ id: "a" });
  other.mergeRemote({ landscape: true, pages: [{ strokes: [] }] });
  assert.equal(other.landscape, true);
});

test("paper colour marks every page for re-render, round-trips and ignores invalid colours", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [] }, { strokes: [] }] });
  assert.equal(m.paper, "#ffffff");
  m.setPaper("black");
  assert.equal(m.paper, "#ffffff");
  assert.equal(m.dirtyPages.size, 0);
  m.setPaper("#FBF5E6");
  assert.deepEqual([...m.dirtyPages].sort(), [0, 1]);
  assert.equal(m.toPayload().paper, "#fbf5e6");
  assert.equal(NoteModel.fromBackup(m.toBackup()).paper, "#fbf5e6");
  assert.equal(new NoteModel({ id: "b", paper: "nonsense" }).paper, "#ffffff");
  const other = new NoteModel({ id: "a" });
  other.mergeRemote({ paper: "#e6f0fb", pages: [{ strokes: [] }] });
  assert.equal(other.paper, "#e6f0fb");
  other.mergeRemote({ paper: "nonsense", pages: [{ strokes: [] }] });
  assert.equal(other.paper, "#e6f0fb");
});

test("paper colour changes undo and redo in order with strokes", () => {
  const m = new NoteModel({ id: "a", pages: [{ strokes: [] }] });
  m.addStroke(0, S());
  m.setPaper("#fbf5e6", 0);
  m.addStroke(0, S(100));
  assert.ok(m.undo(0));
  assert.equal(m.pages[0].strokes.length, 1);
  assert.equal(m.paper, "#fbf5e6");
  assert.ok(m.undo(0));
  assert.equal(m.paper, "#ffffff");
  assert.equal(m.pages[0].strokes.length, 1);
  assert.ok(m.redo(0));
  assert.equal(m.paper, "#fbf5e6");
  assert.ok(m.redo(0));
  assert.equal(m.pages[0].strokes.length, 2);
  // Without a page index (remote merge, restore) there is no undo step.
  m.setPaper("#e6f0fb");
  assert.ok(m.undo(0));
  assert.equal(m.pages[0].strokes.length, 1);
  assert.equal(m.paper, "#e6f0fb");
});

test("folder paths nest with / and match the PC's cleaning", () => {
  assert.equal(cleanFolderPath(" Work / Projects/ "), "Work/Projects");
  assert.equal(cleanFolderPath("//a\\b//"), "a/b");
  assert.equal(cleanFolderPath("x".repeat(119) + "/y"), "x".repeat(119));
  assert.equal(cleanFolderPath(null), "");
});

test("folderView lists subfolders with nested counts and only the notes filed here", () => {
  const notes = [
    { id: "1", folder: "" }, { id: "2", folder: "Work" }, { id: "3", folder: "Work/Projects" },
    { id: "4", folder: "Work/Projects/Alpha" }, { id: "5", folder: "Home" }, { id: "6", folder: "Workshop" },
  ];
  const top = folderView(notes, "");
  assert.deepEqual(top.folders.map((f) => [f.path, f.count]), [["Home", 1], ["Work", 3], ["Workshop", 1]]);
  assert.deepEqual(top.notes.map((n) => n.id), ["1"]);
  const work = folderView(notes, "Work");
  assert.deepEqual(work.folders.map((f) => [f.path, f.count]), [["Work/Projects", 2]]);
  assert.deepEqual(work.notes.map((n) => n.id), ["2"]);
  assert.deepEqual(folderView(notes, "Work/Projects/Alpha"), { folders: [], notes: [notes[3]] });
  // Empty folders from "New folder" show with a count of 0; ones with notes keep their count.
  const withEmpty = folderView(notes, "Work", ["Work/Ideas", "Work/Projects", "Home/Garden", "Work"]);
  assert.deepEqual(withEmpty.folders.map((f) => [f.path, f.count]), [["Work/Ideas", 0], ["Work/Projects", 2]]);
});

test("OfflineVault: a locked note's strokes are never kept on the device", async () => {
  const v = new OfflineVault(new MemoryVaultBackend());
  const meta = { id: "n1", title: "Diary", revision: 1, page_count: 1 };
  const strokes = { format: 1, pages: [{ strokes: [{ id: "s1", points: [[1, 1, 0.5]] }] }] };
  await v.cacheNote("n1", meta, strokes);
  assert.ok((await v.getNote("n1")).strokes);
  await v.cacheLibraryList([{ ...meta, locked: true }]);
  assert.equal((await v.getNote("n1")).strokes, null);
  await v.cacheNote("n1", { ...meta, locked: true }, strokes);
  assert.equal((await v.getNote("n1")).strokes, null);
});

test("a wobbly circle never snaps to a rectangle; a shaky rectangle still does", () => {
  let seed = 7;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let trial = 0; trial < 200; trial++) {
    // Uneven radius, lopsided, a little over- or under-closed: how a quick hand circle looks.
    const cx = 300, cy = 300, rx = 60 + r() * 80, ry = rx * (0.8 + r() * 0.4);
    const k = 2 + Math.floor(r() * 3), amp = 0.06 + r() * 0.12, ph = r() * 6;
    const turn = Math.PI * 2 * (0.93 + r() * 0.12);
    const pts = Array.from({ length: 60 }, (_, i) => {
      const a = ph + (i / 59) * turn;
      const wob = 1 + amp * Math.sin(k * a + ph) + (r() - 0.5) * 0.06;
      return [cx + Math.cos(a) * rx * wob, cy + Math.sin(a) * ry * wob, 0.5];
    });
    assert.notEqual(detectShape(pts)?.kind, "rectangle", `trial ${trial}`);
  }
  for (let trial = 0; trial < 100; trial++) {
    const w = 80 + r() * 200, h = 80 + r() * 200, j = () => (r() - 0.5) * 8;
    const c = [[100, 100], [100 + w, 100], [100 + w, 100 + h], [100, 100 + h], [100, 100]];
    const pts = [];
    for (let e = 0; e < 4; e++) for (let i = 0; i < 12; i++) {
      const t = i / 12;
      pts.push([c[e][0] + (c[e + 1][0] - c[e][0]) * t + j(), c[e][1] + (c[e + 1][1] - c[e][1]) * t + j(), 0.5]);
    }
    pts.push([100 + j(), 100 + j(), 0.5]);
    assert.equal(detectShape(pts)?.kind, "rectangle", `trial ${trial}`);
  }
});

test("two syncs started together upload a note written offline only once", async () => {
  const src = readFileSync(new URL("../../static/js/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const vault = new OfflineVault(new MemoryVaultBackend());
  await vault.createOfflineNote({ title: "Train" });
  const sent = [];
  const noop = () => {};
  const env = {
    state: { syncingOffline: false, model: null }, vault, modelFromDraft, isLocalNoteId,
    api: async (method, url, body) => {
      sent.push(`${method} ${url}`);
      return { id: "pc-1", title: body?.title, revision: sent.length };
    },
    addPageImages: async () => {}, refreshPendingCount: async () => {}, loadLibrary: async () => {},
    updateLiveUi: noop, clearBackup: noop, toast: noop, $: () => ({ hidden: true }),
  };
  const code = src.match(/^async function syncOfflineQueue\([\s\S]*?^}\n/m)[0];
  const sync = new Function(...Object.keys(env), `${code}\nreturn syncOfflineQueue;`)(...Object.values(env));
  const synced = await Promise.all([sync(), sync()]); // the library and the live connection both start one
  assert.deepEqual(sent, ["GET /api/health", "POST /api/notes", "PUT /api/notes/pc-1"]);
  assert.deepEqual(synced, [1, 0]);
  assert.equal(await vault.getPendingCount(), 0);
  assert.equal(await sync(), 0, "nothing left to do");
  assert.equal(sent.length, 3);
});
