import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import {
  PAGE_W, PAGE_H, drawSegment, drawStroke, prepare, segmentCount, distToSegment, strokeHitsCircle,
  roundPoint, normalisePressure, widthAt, drawPage,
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
