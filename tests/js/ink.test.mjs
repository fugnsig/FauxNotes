import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import {
  PAGE_W, PAGE_H, drawSegment, drawStroke, prepare, segmentCount, distToSegment, strokeHitsCircle,
  roundPoint, normalisePressure, widthAt, drawPage, pinchFrame, stepZoom, pageInkBounds, pageSize, touchPolicy,
} from "../../static/js/ink.js";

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

function pixels(draw) {
  const c = createCanvas(PAGE_W / 2, PAGE_H / 2);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
  prepare(ctx);
  draw(ctx);
  return Buffer.from(ctx.getImageData(0, 0, c.width, c.height).data);
}

test("drawing while the pen moves gives the same picture as a full redraw", () => {
  const r = rng(42);
  for (let trial = 0; trial < 60; trial++) {
    const n = 1 + Math.floor(r() * 40);
    const full = randomStroke(r, n);
    const a = pixels((ctx) => drawStroke(ctx, full));
    const b = pixels((ctx) => {
      // Replay as the app does: a segment per new point, then the tail.
      const live = { ...full, points: [full.points[0]] };
      for (let k = 1; k < n; k++) {
        live.points.push(full.points[k]);
        drawSegment(ctx, live, live.points.length - 2, false);
      }
      drawSegment(ctx, live, n === 1 ? 0 : n - 1, true);
    });
    assert.ok(a.equals(b), `mismatch for a ${n}-point stroke`);
  }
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
