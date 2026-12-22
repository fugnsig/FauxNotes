import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import {
  PAGE_W, PAGE_H, drawSegment, drawStroke, prepare, segmentCount, distToSegment, strokeHitsCircle,
  roundPoint, learnHand, normalisePressure, widthAt, drawPage, pinchFrame, stepZoom, pageInkBounds, pageSize, touchPolicy, isHovering,
  inkAmount, inkColor, pressureCalibration, changedBounds, drawPageArea, finalSegments, pixelArea, settlePoint,
} from "../../static/js/ink.js";
import { PaperGrain } from "../../static/js/grain.js";
import { NoteModel } from "../../static/js/model.js";

globalThis.document = { createElement: () => createCanvas(1, 1) }; // for the sheet that grain is made on

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
}

function randomStroke(r, n) {
  const pts = [];
  let x = 200 + r() * 800, y = 200 + r() * 1200;
  for (let i = 0; i < n; i++) {
    x += (r() - 0.5) * 40;
    y += (r() - 0.5) * 40;
    pts.push(roundPoint(x, y, r()));
  }
  return { color: "#1d4ed8", size: 1 + r() * 8, points: pts };
}

function pixels(draw, grain = null) {
  const c = createCanvas(PAGE_W / 2, PAGE_H / 2);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
  ctx.inkGrain = grain;
  prepare(ctx);
  draw(ctx);
  return Buffer.from(ctx.getImageData(0, 0, c.width, c.height).data);
}

test("drawing while the pen moves gives the same picture as a full redraw", () => {
  const r = rng(42);
  const grain = new PaperGrain();
  for (let trial = 0; trial < 60; trial++) {
    const paper = trial % 4 > 1 ? grain : null;
    const n = 1 + Math.floor(r() * 40);
    const raw = randomStroke(r, n);
    const settling = trial % 2 === 1;
    const live = { ...raw, points: [] };
    const b = pixels((ctx) => {
      // Replay as the app does: each segment once it can't change any more, then the rest.
      let drawn = 0;
      for (const p of raw.points) {
        live.points.push(p);
        if (settling) settlePoint(live.points, live.points.length - 3, 0.5);
        for (; drawn < finalSegments(live.points.length, settling); drawn++) drawSegment(ctx, live, drawn, false);
      }
      for (; drawn < n; drawn++) drawSegment(ctx, live, drawn, true);
    }, paper);
    const a = pixels((ctx) => drawStroke(ctx, live), paper);
    assert.ok(a.equals(b), `mismatch for a ${n}-point stroke, settling ${settling}`);
  }
});

test("small fast loops keep their size: the line goes through the pen samples", () => {
  const ring = Array.from({ length: 13 }, (_, i) => roundPoint(400 + 40 * Math.cos((i * Math.PI) / 3), 400 + 40 * Math.sin((i * Math.PI) / 3), 0.6));
  const px = pixels((ctx) => drawStroke(ctx, { color: "#000000", size: 4, points: ring }));
  for (let a = 60; a < 420; a += 15) { // at the samples (every 60 degrees) and between them
    const at = (r) => px[(Math.floor((400 + r * Math.sin((a * Math.PI) / 180)) / 2) * (PAGE_W / 2) + Math.floor((400 + r * Math.cos((a * Math.PI) / 180)) / 2)) * 4];
    const darkest = Math.min(at(39), at(40), at(41), at(42));
    assert.ok(darkest < 140, `no ink at ${a} degrees: ${darkest}`);
  }
});

test("settling undoes whole-pixel rounding without moving a sample further than it", () => {
  const limit = 0.5;
  const real = Array.from({ length: 80 }, (_, i) => [200 + 60 * Math.cos(i / 6), 200 + 60 * Math.sin(i / 6)]);
  const rounded = real.map(([x, y]) => [Math.round(x), Math.round(y), 0.5]);
  const pts = [];
  for (const p of rounded) {
    pts.push([...p]);
    settlePoint(pts, pts.length - 3, limit);
  }
  const error = (list) => list.slice(2, -2).reduce((sum, [x, y], i) => sum + Math.hypot(x - real[i + 2][0], y - real[i + 2][1]), 0) / 76;
  assert.ok(error(pts) < 0.8 * error(rounded), `${error(pts)} vs ${error(rounded)}`);
  pts.forEach(([x, y], i) => assert.ok(Math.abs(x - rounded[i][0]) <= limit + 0.051 && Math.abs(y - rounded[i][1]) <= limit + 0.051, `sample ${i}`));
});

test("redrawing only what changed gives the picture of a full redraw", () => {
  const r = rng(77);
  const scale = 0.5;
  const [w, h] = [PAGE_W * scale, PAGE_H * scale];
  const canvas = () => createCanvas(w, h).getContext("2d");
  const bytes = (ctx) => Buffer.from(ctx.getImageData(0, 0, w, h).data);
  const everything = { x: 0, y: 0, w, h };
  const m = new NoteModel({ id: "2026-12-22-000000-0000", background: "lined" });
  for (let i = 0; i < 25; i++) m.addStroke(0, { ...randomStroke(r, 1 + Math.floor(r() * 60)), ...(i % 6 === 5 ? { alpha: 0.5, size: 24 } : {}) });
  const kept = canvas();
  const redraw = (ctx, area) => drawPageArea(ctx, m.pages[0], "lined", PAGE_W, PAGE_H, "#ffffff", scale, area);
  redraw(kept, everything);
  let small = 0;
  for (let step = 0; step < 90; step++) {
    const before = m.pages[0].strokes.slice();
    const pick = Math.floor(r() * before.length);
    const op = step % 9;
    const from = before[pick]?.points[0] ?? [300, 300];
    const path = Array.from({ length: 6 }, (_, i) => [from[0] + i * 9, from[1] + i * 7]);
    if (op < 4) m.eraseAlongPath(0, path, 12, { snapshot: true, mode: op % 2 ? "stroke" : "precision" });
    else if (op === 4) m.undo(0);
    else if (op === 5) m.addStroke(0, randomStroke(r, 30));
    else if (op === 6) m.recolorStrokes(0, [pick], "#15803d");
    else if (op === 7) m.moveStrokes(0, [pick], 40, -25);
    else m.deleteStrokes(0, [pick]);
    const box = changedBounds(before, m.pages[0].strokes);
    const area = box && pixelArea(box, scale, w, h);
    if (area) redraw(kept, area);
    if (area && area.w * area.h < (w * h) / 20) small++;
    const full = canvas();
    redraw(full, everything);
    const want = bytes(full);
    // Skia rounds a few edge pixels differently next to a clip; missing or leftover ink would be far off.
    const off = bytes(kept).reduce((most, v, i) => Math.max(most, Math.abs(v - want[i])), 0);
    assert.ok(off <= 40, `step ${step}, op ${op}: off by ${off}`);
  }
  assert.ok(small > 30, `only ${small} of 90 edits redrew a small area`);
  assert.equal(changedBounds(m.pages[0].strokes, m.pages[0].strokes.slice()), null);
  const [a, b] = m.pages[0].strokes;
  assert.equal(changedBounds([a, b], [b, a]).minX, -Infinity, "a new stacking order redraws everything");
});

test("a single tap draws a dot", () => {
  const blank = pixels(() => {});
  const dot = pixels((ctx) => drawStroke(ctx, { color: "#000000", size: 6, points: [[300, 300, 0.5]] }));
  assert.ok(!blank.equals(dot));
});

test("segmentCount", () => {
  assert.equal(segmentCount(0), 1);
  assert.equal(segmentCount(1), 1);
  assert.equal(segmentCount(2), 2);
  assert.equal(segmentCount(10), 10);
});

test("geometry helpers", () => {
  assert.equal(distToSegment(0, 5, -10, 0, 10, 0), 5);
  assert.equal(distToSegment(20, 0, -10, 0, 10, 0), 10);
  assert.equal(distToSegment(3, 4, 0, 0, 0, 0), 5);
  const s = { color: "#000000", size: 2, points: [[0, 0, 0.5], [100, 0, 0.5]] };
  assert.ok(strokeHitsCircle(s, 50, 5, 5));
  assert.ok(!strokeHitsCircle(s, 50, 30, 5));
  assert.ok(!strokeHitsCircle({ ...s, points: [] }, 0, 0, 10));
});

test("roundPoint clamps and rounds, never NaN", () => {
  for (const v of [NaN, Infinity, -Infinity, 1e12, -1e12, 0.123456]) {
    const [x, y, p] = roundPoint(v, v, v);
    assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(p));
    assert.ok(p >= 0 && p <= 1);
  }
});

test("pressure handling", () => {
  assert.equal(normalisePressure("mouse", 0, null), 0.5);
  assert.equal(normalisePressure("pen", 0, null), 0.5); // pens that report 0 on contact
  assert.ok(normalisePressure("pen", 1, null) === 1);
  const smoothed = normalisePressure("pen", 1, 0.2);
  assert.ok(smoothed > 0.2 && smoothed < 1);
  assert.ok(widthAt(4, NaN) > 0);
});

test("every background renders", () => {
  for (const bg of ["blank", "lined", "grid", "dotted", "nonsense"]) {
    const c = createCanvas(PAGE_W, PAGE_H);
    drawPage(c.getContext("2d"), { strokes: [] }, bg);
  }
});

test("paper colour fills the page; unknown colours fall back to white", () => {
  const pixel = (paper) => {
    const c = createCanvas(40, 40);
    drawPage(c.getContext("2d"), { strokes: [] }, "blank", 40, 40, paper);
    return [...c.getContext("2d").getImageData(5, 5, 1, 1).data.slice(0, 3)];
  };
  assert.deepEqual(pixel("#fbf5e6"), [0xfb, 0xf5, 0xe6]);
  assert.deepEqual(pixel("nonsense"), [255, 255, 255]);
  assert.deepEqual(pixel(undefined), [255, 255, 255]);
});

test("pinchFrame keeps the pinched spot under the fingers and clamps zoom", () => {
  const r = rng(7);
  for (let i = 0; i < 2000; i++) {
    const start = { zoom: 1 + r() * 1.5, dist0: 20 + r() * 400, mid0: [r() * 1000, r() * 1000], origin: [r() * 300 - 150, r() * 300 - 150] };
    const dist = r() * 900;
    const mid = [r() * 1000, r() * 1000];
    const f = pinchFrame(start, dist, mid, 1, 2.5);
    assert.ok(f.zoom >= 1 && f.zoom <= 2.5 && Number.isFinite(f.tx) && Number.isFinite(f.ty));
    assert.ok(Math.abs(f.scale * start.zoom - f.zoom) < 1e-9);
    // The content point that was under mid0 is now drawn under mid.
    const p = [start.mid0[0] - start.origin[0], start.mid0[1] - start.origin[1]];
    assert.ok(Math.abs(start.origin[0] + f.tx + f.scale * p[0] - mid[0]) < 1e-6);
    assert.ok(Math.abs(start.origin[1] + f.ty + f.scale * p[1] - mid[1]) < 1e-6);
  }
  // Degenerate distances leave the zoom alone.
  assert.equal(pinchFrame({ zoom: 1.5, dist0: 0, mid0: [0, 0], origin: [0, 0] }, 100, [0, 0], 1, 2.5).zoom, 1.5);
});

test("stepZoom walks presets from any fluid zoom", () => {
  const Z = [1, 1.25, 1.5, 2, 2.5];
  assert.equal(stepZoom(1, 1, Z), 1.25);
  assert.equal(stepZoom(1.37, 1, Z), 1.5);
  assert.equal(stepZoom(1.37, -1, Z), 1.25);
  assert.equal(stepZoom(2.5, 1, Z), 2.5);
  assert.equal(stepZoom(1, -1, Z), 1);
});

test("landscape page size and ink bounds", () => {
  assert.deepEqual(pageSize(true), [PAGE_H, PAGE_W]);
  const wide = { strokes: [{ color: "#000000", size: 3, points: [[1600, 100, 0.5], [1700, 150, 0.5]] }] };
  assert.equal(pageInkBounds(wide), null, "ink past a portrait page's edge is off the page");
  const b = pageInkBounds(wide, 48, ...pageSize(true));
  assert.ok(b && b.x + b.w <= PAGE_H && b.x < 1600);
  const c = createCanvas(PAGE_H / 4, PAGE_W / 4);
  drawPage(c.getContext("2d"), wide, "lined", PAGE_H, PAGE_W);
});

test("touchPolicy: pen nearby allows pinch gestures only; palm and pen contact reject", () => {
  const finger = { pointerType: "touch", width: 10, height: 10, pressure: 0.5 };
  const palm = { pointerType: "touch", width: 60, height: 60, pressure: 0.5 };
  const opts = (o) => ({ activePointerType: null, lastPenAt: 0, now: 10_000, cooldownMs: 700, ...o });
  assert.equal(touchPolicy(finger, opts()), "ok");
  assert.equal(touchPolicy(finger, opts({ lastPenAt: 9_800 })), "gesture");
  assert.equal(touchPolicy(finger, opts({ activePointerType: "pen" })), "reject");
  assert.equal(touchPolicy(palm, opts()), "reject");
  assert.equal(touchPolicy(palm, opts({ lastPenAt: 9_800 })), "reject");
  assert.equal(touchPolicy({ pointerType: "pen" }, opts({ activePointerType: "pen" })), "ok");
});

test("isHovering: only a pressed pen or mouse, or a finger, can draw", () => {
  const pen = (buttons, pressure) => isHovering({ pointerType: "pen", buttons, pressure });
  assert.equal(pen(0, 0), true);
  assert.equal(pen(0, 0.3), false); // Firefox on Android: touching, but no buttons reported
  assert.equal(pen(1, 0), true); // reported down, but nothing pressed
  assert.equal(pen(2, 0), true); // side button held in the air
  assert.equal(pen(1, NaN), true);
  assert.equal(pen(1, 0.01), false);
  assert.equal(pen(32, 0.2), false); // eraser end
  assert.equal(isHovering({ pointerType: "pen", buttons: 1, pressure: 0.004 }, 0.05), true); // grazing the glass
  assert.equal(isHovering({ pointerType: "pen", buttons: 1, pressure: 0, getCoalescedEvents: () => [{ pressure: 0.3 }] }), false);
  assert.equal(isHovering({ pointerType: "mouse", buttons: 0, pressure: 0 }), true);
  assert.equal(isHovering({ pointerType: "mouse", buttons: 1, pressure: 0.5 }), false);
  assert.equal(isHovering({ pointerType: "touch", buttons: 1, pressure: 0 }), false);
});

test("ballpoint: firmer is darker, faster is lighter, width barely changes", () => {
  assert.ok(inkAmount(1, 0) > inkAmount(0.5, 0));
  assert.ok(inkAmount(0.5, 0) > inkAmount(0.05, 0));
  assert.ok(inkAmount(0.5, 20) < inkAmount(0.5, 2));
  for (const p of [0, 0.3, 1, NaN]) for (const v of [0, 5, 100, NaN]) {
    const a = inkAmount(p, v);
    assert.ok(a >= 0.45 && a <= 1, `${p} ${v} ${a}`);
  }
  assert.ok(widthAt(10, 1) / widthAt(10, 0) < 1.5); // a ballpoint doesn't flare like a brush
  assert.equal(inkColor("#123456", "#ffffff", 1), "#123456");
  assert.equal(inkColor("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(inkColor("#000000", "#fbf5e6", 0), "#fbf5e6"); // thin ink shows the paper, not white
});

test("ballpoint line is continuous while pressure changes", () => {
  const c = createCanvas(700, 120);
  const ctx = c.getContext("2d");
  drawPage(ctx, { strokes: [] }, "blank", 700, 120, "#ffffff");
  const points = [];
  for (let x = 50; x <= 650; x += 6) points.push([x, 60 + Math.sin(x / 40) * 4, (x - 50) / 600]);
  drawStroke(ctx, { color: "#000000", size: 8, points });
  const px = ctx.getImageData(0, 0, 700, 120).data;
  const dark = (x, y) => px[(y * 700 + x) * 4] < 160;
  const thickness = (x) => {
    let t = 0;
    for (let y = 0; y < 120; y++) if (dark(x, y)) t++;
    return t;
  };
  for (let x = 55; x <= 645; x++) assert.ok(thickness(x) > 0, `gap at x=${x}`);
  assert.ok(thickness(600) >= thickness(100)); // firmer end is at least as wide
  // and darker
  const darkest = (x) => Math.min(...Array.from({ length: 120 }, (_, y) => px[(y * 700 + x) * 4]));
  assert.ok(darkest(620) < darkest(70));
});

test("the same hand writes the same line whatever scale its pen reports pressure on", () => {
  const learn = (strokes) => strokes.reduce(learnHand, null);
  const word = Array.from({ length: 40 }, (_, i) => 0.45 + 0.1 * Math.sin(i / 3));
  const strong = learn(Array(30).fill(word));
  const weak = learn(Array(30).fill(word.map((p) => p * 0.3)));
  for (const p of [0.2, 0.35, 0.45]) {
    const [a, b] = [normalisePressure("pen", p, null, null, strong), normalisePressure("pen", p * 0.3, null, null, weak)];
    assert.ok(Math.abs(a - b) < 0.02, `${p}: ${a} and ${b}`);
  }
  assert.equal(normalisePressure("pen", 1, null, null, weak), 1);
  assert.equal(normalisePressure("pen", 1, null, null, { usual: 1, strokes: 5 }), normalisePressure("pen", 0.5, null, null, { usual: 0.5, strokes: 5 }), "a pen without real pressure");
  assert.equal(normalisePressure("pen", 0.3, null, { lo: 0.1, hi: 0.5 }, strong), normalisePressure("pen", 0.3, null, { lo: 0.1, hi: 0.5 }), "a calibration wins");
  assert.equal(normalisePressure("mouse", 0.9, null, null, strong), 0.5);
  assert.equal(learnHand(null, [0.4, 0.4]), null, "a dot teaches nothing");
  const once = learnHand(strong, Array(40).fill(0.95));
  assert.ok(once.usual - strong.usual < 0.05, "one heavy stroke changes little");
});

test("pressure calibration stretches a stylus's own range", () => {
  const light = Array.from({ length: 60 }, (_, i) => 0.2 + (i % 10) * 0.01);
  const firm = Array.from({ length: 60 }, (_, i) => 0.5 + (i % 10) * 0.02);
  const cal = pressureCalibration(light, firm);
  assert.ok(cal && cal.lo >= 0.2 && cal.lo <= 0.22 && cal.hi >= 0.66 && cal.hi <= 0.68, JSON.stringify(cal));
  assert.equal(normalisePressure("pen", cal.hi, null, cal), 1);
  assert.equal(normalisePressure("pen", cal.lo, null, cal), 0.05);
  assert.equal(normalisePressure("mouse", 0.9, null, cal), 0.5);
  assert.equal(pressureCalibration(light, light), null); // firm wasn't firmer
  assert.equal(pressureCalibration([], firm), null);
});

/** The same ink to the eye: edges may be a touch cleaner where pieces of line are joined. */
function assertAlike(got, want, what) {
  let [ink, more, far] = [0, 0, 0];
  for (let i = 0; i < want.length; i += 4) {
    ink += 255 - want[i + 1];
    more += want[i + 1] - got[i + 1];
    if (Math.abs(want[i + 1] - got[i + 1]) > 90) far++;
  }
  assert.ok(Math.abs(more) < ink * 0.08 && far * 255 < ink * 0.01, `${what}: ${((100 * more) / ink).toFixed(1)}% more ink, ${far} pixels far off`);
}

test("kept stroke outlines look like live ink, join like pieces, and never go stale", async () => {
  const { Path2D } = await import("@napi-rs/canvas");
  let shapes = 0;
  globalThis.Path2D = class extends Path2D { constructor() { super(); shapes++; } };
  try {
    const r = rng(9);
    const grain = new PaperGrain();
    for (let trial = 0; trial < 20; trial++) {
      const s = randomStroke(r, 2 + Math.floor(r() * 30));
      const grained = pixels((ctx) => drawStroke(ctx, s, true), grain);
      const live = pixels((ctx) => { for (let i = 0; i < segmentCount(s.points.length); i++) drawSegment(ctx, s, i, true); });
      assertAlike(pixels((ctx) => drawStroke(ctx, s)), live, `first draw, trial ${trial}`);
      assertAlike(pixels((ctx) => drawStroke(ctx, s)), live, `from the kept outline, trial ${trial}`);
      for (const kept of [false, true]) assertAlike(pixels((ctx) => drawStroke(ctx, s), grain), grained, `on grain, kept ${kept}, trial ${trial}`);
      assertAlike(pixels((ctx) => drawStroke(ctx, s)), live, `without grain again, trial ${trial}`);
      // Edited in place: must redraw from the new points, not the kept outline.
      for (const pt of s.points) pt[0] += 40;
      s.color = "#dc2626";
      const moved = pixels((ctx) => { for (let i = 0; i < segmentCount(s.points.length); i++) drawSegment(ctx, s, i, true); });
      assertAlike(pixels((ctx) => drawStroke(ctx, s)), moved, `after an edit, trial ${trial}`);
    }
    const steady = { color: "#111827", size: 3, points: Array.from({ length: 200 }, (_, i) => roundPoint(100 + i * 4, 300 + Math.sin(i / 9) * 60, 0.4)) };
    shapes = 0;
    pixels((ctx) => { drawStroke(ctx, steady); drawStroke(ctx, steady); }, grain);
    assert.ok(shapes < 40, `an even line of 200 samples took ${shapes} shapes`);
  } finally {
    delete globalThis.Path2D;
  }
});
