// Paper grain (grain.js): where ink catches, and that it belongs to the page.
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { PaperGrain, coverage } from "../../static/js/grain.js";
import { drawStroke, prepare } from "../../static/js/ink.js";

globalThis.document = { createElement: () => createCanvas(1, 1) };

const SCALE = 1520 / 1240; // one grain cell per pixel
const W = 300;

/** Draw on a white page, or on a part of it that starts at (left, top) pixels. */
function page(grain, draw, left = 0, top = 0) {
  const ctx = createCanvas(W, W).getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, W);
  ctx.setTransform(SCALE, 0, 0, SCALE, -left, -top);
  ctx.inkGrain = grain;
  prepare(ctx, "#ffffff");
  draw(ctx);
  return ctx.getImageData(0, 0, W, W).data;
}
const sheet = (grain, amount, core = false) => page(grain, (ctx) => {
  ctx.fillStyle = grain.style("#000000", amount, core);
  ctx.fillRect(0, 0, W, W);
});
const line = (pressure) => (ctx) => drawStroke(ctx, {
  color: "#000000", size: 4, points: Array.from({ length: 30 }, (_, i) => [20 + i * 7, 60 + Math.sin(i / 4) * 30, pressure]),
}, true);
function paperOf(key) {
  const grain = new PaperGrain();
  grain.turnTo(key);
  return grain;
}

test("firm ink fills in, light ink breaks up, and the edge of a line more than its core", () => {
  assert.equal(coverage(1, true), 1);
  assert.equal(paperOf("a").style("#123456", 1, true), "#123456"); // solid: no grain at all
  let last = [0, 0];
  for (let amount = 0.45; amount <= 1; amount += 0.05) {
    const [edge, core] = [coverage(amount, false), coverage(amount, true)];
    assert.ok(edge >= last[0] && core >= last[1] && edge < core && edge > 0.3 && core <= 1, `${amount}: ${edge} ${core}`);
    last = [edge, core];
  }
});

test("the paper takes the share of ink it should, and more ink never uncovers a spot", () => {
  const grain = paperOf("note/0");
  let before = null;
  for (const amount of [0.5, 0.65, 0.8, 0.9]) {
    const px = sheet(grain, amount);
    let ink = 0;
    for (let i = 0; i < px.length; i += 4) {
      ink += 1 - px[i] / 255;
      if (before) assert.ok(px[i] <= before[i], "a spot lost its ink");
    }
    const share = ink / (W * W);
    assert.ok(Math.abs(share - coverage(amount, false)) < 0.08, `${amount}: ${share}`);
    before = px;
  }
});

test("every page has its own grain, and it lies still", () => {
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const first = page(paperOf("note/0"), line(0.2));
  assert.ok(same(first, page(paperOf("note/0"), line(0.2))));
  assert.ok(!same(first, page(paperOf("note/1"), line(0.2))));
  const grain = paperOf("note/1");
  page(grain, line(0.2)); // patterns made for one page move along to the next
  grain.turnTo("note/0");
  assert.ok(same(first, page(grain, line(0.2))));
  // A part of the page, as on a live tile, shows the same fibres as the whole page.
  const part = page(grain, line(0.2), 37, 21);
  for (let y = 0; y < W - 21; y++) {
    for (let x = 0; x < W - 37; x++) {
      const off = Math.abs(part[(y * W + x) * 4] - first[((y + 21) * W + x + 37) * 4]);
      assert.ok(off < 30, `${x},${y}: ${off}`); // the edge of a shifted line is rounded a little differently
    }
  }
});

test("a page with very many colors falls back to plain ink, and the next page starts afresh", () => {
  const grain = paperOf("note/0");
  const color = (i) => `#0000${(16 + i).toString(16)}`;
  for (let i = 0; i < 32; i++) assert.ok(grain.style(color(i), 0.7, false), `color ${i}`);
  const kept = grain.patterns;
  assert.equal(grain.style(color(32), 0.7, false), null);
  assert.ok(page(grain, (ctx) => drawStroke(ctx, { color: color(32), size: 4, points: [[50, 50, 0.4], [90, 50, 0.4]] }, true)).some((v) => v < 200), "still drawn");
  grain.turnTo("note/1");
  assert.notEqual(grain.patterns, kept);
  assert.ok(grain.style(color(32), 0.7, false));
});

test("a line never has a gap, and without grain it stays smooth", () => {
  const px = page(paperOf("note/0"), line(0.05));
  for (let i = 1; i < 28; i++) {
    const [x, y] = [(20 + i * 7) * SCALE, (60 + Math.sin(i / 4) * 30) * SCALE];
    let ink = 0;
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) ink += 255 - px[(Math.round(y + dy) * W + Math.round(x + dx)) * 4];
    assert.ok(ink > 255 * 9, `hardly any ink at sample ${i}: ${ink / 255}`);
  }
  const plain = page(null, line(0.05));
  const shades = new Set();
  for (let i = 0; i < 28; i++) shades.add(plain[(Math.round((60 + Math.sin(i / 4) * 30) * SCALE) * W + Math.round((20 + i * 7) * SCALE)) * 4]);
  assert.ok(Math.max(...shades) - Math.min(...shades) < 45, [...shades].join());
});
