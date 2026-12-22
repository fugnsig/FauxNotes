// Live ink tiles (wet.js): what is on screen while writing, and what the page keeps afterwards.
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { drawPageArea, drawStroke, prepare, roundPoint, settlePoint } from "../../static/js/ink.js";
import { PaperGrain } from "../../static/js/grain.js";
import { WetInk } from "../../static/js/wet.js";

/* global document */

const W = 420;
const H = 560;
const SCALE = 0.7;
const VIEW = { scale: SCALE, css: 0.5, width: W, height: H, paper: "#ffffff" };

const frames = [];
globalThis.requestAnimationFrame = (fn) => frames.push(fn);
globalThis.innerWidth = globalThis.innerHeight = 600;
globalThis.document = {
  createElement: (tag) => (tag === "canvas" ? createCanvas(1, 1) : { style: {}, kids: [], append(c) { this.kids.push(c); }, getBoundingClientRect: () => ({ left: 0, top: 0 }) }),
};
const nextFrame = () => frames.splice(0).forEach((fn) => fn());
const settleFrames = () => { while (frames.length) nextFrame(); };

function blank() {
  const c = createCanvas(W, H);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, H);
  return ctx;
}
const pixels = (ctx) => ctx.getImageData(0, 0, W, H).data;
/** This canvas library draws late; a browser copies one canvas to another at once. Reading a pixel makes it catch up. */
const finish = (host, ...pages) => {
  const tiles = host.kids.flatMap((box) => box.kids.map((c) => c.getContext("2d")));
  for (const c of [...tiles, ...pages]) c.getImageData(0, 0, 1, 1);
};

/** The page with the tiles on top, as the browser shows it. Blended here: drawing a canvas can use an old copy of it. */
function screen(page, host) {
  const out = pixels(page);
  for (const box of host.kids) {
    const left = Math.round(parseFloat(box.style.left) / VIEW.css);
    if (left < 0) continue; // put away
    const top = Math.round(parseFloat(box.style.top) / VIEW.css);
    for (const c of box.kids) {
      const tile = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      for (let y = 0; y < Math.min(c.height, H - top); y++) {
        for (let x = 0; x < Math.min(c.width, W - left); x++) {
          const from = (y * c.width + x) * 4;
          const to = ((y + top) * W + x + left) * 4;
          const alpha = tile[from + 3] / 255;
          for (let k = 0; k < 3; k++) out[to + k] = tile[from + k] * alpha + out[to + k] * (1 - alpha);
        }
      }
    }
  }
  return out;
}
function whole(stroke, grain) {
  const ctx = blank();
  ctx.inkGrain = grain;
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  prepare(ctx, "#ffffff");
  drawStroke(ctx, stroke, true);
  return pixels(ctx);
}
/** Largest amount by which `got` is lighter and darker than `want` anywhere. */
function difference(got, want) {
  let lighter = 0;
  let darker = 0;
  for (let i = 0; i < want.length; i += 4) {
    lighter = Math.max(lighter, got[i] - want[i]);
    darker = Math.max(darker, want[i] - got[i]);
  }
  return { lighter, darker };
}

function rng(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
}

/** Loops drifting across the page like cursive, with the odd long jump from missed frames. */
function cursive(r, n) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = i * (0.5 + r() * 0.4);
    pts.push(roundPoint(40 + i * 5 + Math.cos(t) * 24 + (r() < 0.05 ? 60 : 0), 300 + Math.sin(t) * 30 + Math.sin(i / 9) * 200, 0.2 + r() * 0.7));
  }
  return pts;
}

test("wet ink: the whole stroke shows at every moment, and the page ends up like a full redraw", () => {
  const paper = new PaperGrain();
  for (const [seed, size, settling, grain] of [[1, 128, false], [2, 200, true], [3, 60, true], [4, 512, true], [5, 200, true, paper], [6, 80, false, paper]]) {
    const r = rng(seed);
    const page = blank();
    const copy = blank();
    page.inkGrain = copy.inkGrain = grain;
    const host = document.createElement("div");
    const wet = new WetInk(host, copy, ({ x, y, w, h }) => page.putImageData(copy.getImageData(x, y, w, h), x, y), size);
    const pts = cursive(r, 90);
    const stroke = { color: "#111827", size: 4, points: [pts[0]] };
    const view = { ...VIEW, settling };
    wet.draw(stroke, view);
    for (let i = 1; i < pts.length; i++) {
      stroke.points.push(pts[i]);
      if (settling) settlePoint(stroke.points, stroke.points.length - 3, 0.6);
      wet.draw(stroke, view);
      nextFrame();
      finish(host, page, copy);
      if (i % 5 === 1 && size >= 128) {
        const { lighter, darker } = difference(screen(page, host), whole(stroke, grain));
        assert.ok(lighter <= 12, `ink missing after ${i + 1} samples, tile ${size}: ${lighter}`);
        assert.ok(darker <= 90, `stray ink after ${i + 1} samples, tile ${size}: ${darker}`); // two layers darken an edge a little
      }
    }
    wet.lift(stroke, view);
    finish(host, page, copy);
    assert.ok(difference(screen(page, host), whole(stroke, grain)).lighter <= 12, "no blink when the pen lifts");
    settleFrames();
    for (const [name, got] of [["screen", screen(page, host)], ["page", pixels(page)], ["copy", pixels(copy)]]) {
      const { lighter, darker } = difference(got, whole(stroke, grain));
      assert.ok(lighter <= 12 && darker <= 12, `${name}, tile ${size}: ${lighter}/${darker}`);
    }
  }
});

test("wet ink: a stroke taken back leaves nothing behind", () => {
  const page = blank();
  const host = document.createElement("div");
  const wet = new WetInk(host, page, undefined, 100);
  const stroke = { color: "#111827", size: 4, points: [] };
  for (const p of cursive(rng(7), 60)) {
    stroke.points.push(p);
    wet.draw(stroke, VIEW);
  }
  assert.ok(wet.onPage, "a long stroke reached the page");
  drawPageArea(page, { strokes: [] }, "blank", W / SCALE, H / SCALE, "#ffffff", SCALE, wet.onPage);
  wet.reset();
  settleFrames();
  assert.deepEqual(difference(screen(page, host), pixels(blank())), { lighter: 0, darker: 0 });
});

test("wet ink: before the pen comes, every tile changes on screen for some frames, empty, then only once a second", async () => {
  const host = document.createElement("div");
  const wet = new WetInk(host, blank());
  const inSight = () => host.kids.filter((box) => box.style.left !== "-9999px");
  let touched = [];
  for (const t of wet.spare) t.shown.clearRect = () => touched.push(t);
  let now = 5000;
  const clock = performance.now;
  performance.now = () => now;
  try {
    const wake = async () => {
      const seen = new Set();
      touched = [];
      wet.wake();
      for (let i = 0; i < 60; i++) {
        for (const box of inSight()) seen.add(box);
        nextFrame();
        await null;
      }
      assert.equal(inSight().length, 0, "put away again");
      return [seen.size, ...wet.spare.map((t) => touched.filter((x) => x === t).length)];
    };
    assert.deepEqual(await wake(), [3, 8, 8, 8], "a note opened");
    now += 1000;
    assert.deepEqual(await wake(), [0, 1, 1, 1], "a second later");
    now += 60000;
    assert.deepEqual(await wake(), [3, 8, 8, 8], "back after a minute in another app");
  } finally {
    performance.now = clock;
  }
});

test("wet ink: a tile the pen takes while it is being prepared stays where the pen is", async () => {
  const host = document.createElement("div");
  const wet = new WetInk(host, blank());
  wet.wake();
  nextFrame();
  await null;
  const stroke = { color: "#111827", size: 4, points: [roundPoint(300, 300, 0.5)] };
  wet.draw(stroke, VIEW);
  const { box } = wet.tile;
  const place = { ...box.style };
  for (let i = 0; i < 60; i++) {
    nextFrame();
    await null;
  }
  assert.deepEqual({ ...box.style }, place);
  assert.equal(host.kids.filter((b) => b.style.left !== "-9999px").length, 1, "the others are put away");
});

test("wet ink: the next stroke gets the tile that was put away first, as a tile just cleared may still show its old ink", () => {
  const host = document.createElement("div");
  const wet = new WetInk(host, blank());
  const used = [1, 2, 3].map((n) => {
    const stroke = { color: "#111827", size: 4, points: [roundPoint(60 * n, 300, 0.5)] };
    wet.draw(stroke, VIEW);
    const tile = host.kids.findIndex((box) => box.style.left !== "-9999px");
    wet.lift(stroke, VIEW);
    settleFrames();
    return tile;
  });
  assert.equal(new Set(used).size, 3, String(used));
});

test("wet ink: writing off the edge of the page is harmless", () => {
  const page = blank();
  const host = document.createElement("div");
  const wet = new WetInk(host, page, undefined, 128);
  const stroke = { color: "#111827", size: 4, points: [] };
  for (let i = 0; i < 40; i++) {
    stroke.points.push(roundPoint(560 + i * 8, 700 + i * 8, 0.5));
    wet.draw(stroke, VIEW);
    finish(host, page);
  }
  wet.lift(stroke, VIEW);
  finish(host, page);
  settleFrames();
  assert.ok(difference(pixels(page), whole(stroke)).lighter <= 6);
});
