// The grain of the paper. A ballpoint inks the tips of the paper's fibres first and fills the valleys only when
// pressed, so a light line breaks up a little and a firm one is solid. The grain belongs to the page: it lies
// still under the ink, and every page has its own.

import { rgbOf } from "./ink.js";

const SIZE = 128; // cells before the grain repeats
const CELL = 1240 / 1520; // page units per cell: one screen pixel on an 11-inch tablet
const LEVELS = 16; // steps of ink, too small to see
const SOFT = 0.3; // how gradually a valley fills
const MAX_COLORS = 32; // up to 0.7 MB each; further colors on the same page get no grain

let heights = null;

/** How high each cell lies among all cells, from 0 (deepest valley) to 1 (highest tip). The edges join up. */
function paperHeights() {
  let seed = 1; // the same paper on every device
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const at = (x, y) => (y & (SIZE - 1)) * SIZE + (x & (SIZE - 1));
  const rough = new Float32Array(SIZE * SIZE).map(() => random() * 2.4);
  for (let n = 0; n < 950; n++) { // fibres: thin bent threads, lying in every direction
    let x = random() * SIZE;
    let y = random() * SIZE;
    let turn = random() * Math.PI * 2;
    const bend = (random() - 0.5) * 0.09;
    const thick = 0.5 + random();
    for (let left = 9 + random() * 26; left > 0; left--) {
      x += Math.cos(turn);
      y += Math.sin(turn);
      turn += bend;
      rough[at(Math.round(x), Math.round(y))] += thick;
    }
  }
  const smooth = rough.map((v, i) => {
    const x = i % SIZE;
    const y = (i - x) / SIZE;
    const beside = rough[at(x - 1, y)] + rough[at(x + 1, y)] + rough[at(x, y - 1)] + rough[at(x, y + 1)];
    return v + 0.35 * beside;
  });
  const order = smooth.slice().sort();
  const lowest = order[0];
  const step = (order[order.length - 1] - lowest) / 4095;
  const below = new Float32Array(4096);
  for (const v of order) below[Math.floor((v - lowest) / step)]++;
  for (let i = 1; i < below.length; i++) below[i] += below[i - 1];
  return smooth.map((v) => below[Math.floor((v - lowest) / step)] / order.length);
}

/** Share of the paper that takes ink (0..1) at the edge of a line, or in its `core`, which presses hardest. */
export function coverage(amount, core) {
  const share = 1 - 0.5 * Math.min(Math.max((1 - amount) / 0.45, 0), 1) ** 1.4;
  return core ? share + (1 - share) * 0.35 : share - 0.22 * (1.15 - share);
}

export class PaperGrain {
  patterns = new Map(); // color -> a pattern per level
  #sheet = null;
  #place = { a: CELL, b: 0, c: 0, d: CELL, e: 0, f: 0 };

  /** Lay out the paper of the page called `key`. */
  turnTo(key) {
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    this.#place.e = (hash & 255) * CELL;
    this.#place.f = ((hash >>> 8) & 255) * CELL;
    if (this.patterns.size >= MAX_COLORS) this.patterns = new Map();
    for (const row of this.patterns.values()) row.forEach((pattern) => pattern.setTransform(this.#place));
    heights ??= paperHeights(); // now, not in the middle of the first stroke
  }

  /** Fill or line style for this much ink (0..1) on the paper; null if this page has too many colors already. */
  style(color, amount, core) {
    const level = Math.round(coverage(amount, core) * LEVELS);
    if (level >= LEVELS) return color;
    let row = this.patterns.get(color);
    if (!row) {
      if (this.patterns.size >= MAX_COLORS) return null;
      this.patterns.set(color, (row = []));
    }
    return (row[level] ??= this.#pattern(color, level / LEVELS));
  }

  #pattern(color, share) {
    if (!this.#sheet) {
      const c = document.createElement("canvas");
      c.width = c.height = SIZE;
      this.#sheet = c.getContext("2d", { willReadFrequently: true });
    }
    const image = this.#sheet.createImageData(SIZE, SIZE);
    const px = new Uint32Array(image.data.buffer); // a whole cell at a time: alpha, blue, green, red
    const [r, g, b] = rgbOf(color);
    const ink = (b << 16) | (g << 8) | r;
    heights ??= paperHeights();
    for (let i = 0; i < heights.length; i++) {
      const cover = Math.min(Math.max((heights[i] - 1 + share) / SOFT + 0.5, 0), 1);
      px[i] = (Math.round(cover * 255) << 24) | ink;
    }
    this.#sheet.putImageData(image, 0, 0);
    const pattern = this.#sheet.createPattern(this.#sheet.canvas, "repeat");
    pattern.setTransform(this.#place);
    return pattern;
  }
}
