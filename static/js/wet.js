// Live ink on small see-through canvases ("tiles") over the page. Changing the big page canvas for every
// pen sample costs a tablet too much, so while the pen is down only a tile changes; its ink moves to the page
// when the pen lifts or leaves the tile.

import { drawSegment, finalSegments, joinAreas, pixelArea, prepare, strokeBounds } from "./ink.js";

const KEEP_FRAMES = 3; // a tile stays up this long after its ink moved, so the ink never blinks
const AWAY = "-9999px";
const WARM_FRAMES = 8; // enough for a browser to make every screen buffer a tile needs

function clear(c) {
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, c.canvas.width, c.canvas.height);
}

export class WetInk {
  /**
   * `host`: element the tiles lie in. `page`: context that finished ink goes to, after which `moved` is told
   * the area it went to. `size`: canvas pixels.
   */
  constructor(host, page, moved = () => {}, size = 512) {
    this.host = host;
    this.page = page;
    this.moved = moved;
    this.size = size;
    this.drawn = 0; // segments of this stroke that are on the tile or the page for good
    this.onPage = null; // canvas area where the page already shows part of this stroke
    this.tile = null;
    this.spare = [0, 1, 2].map(() => this.#make());
  }

  /**
   * Keep the tiles ready: call this every second while there is a page to write on. Firefox makes a canvas's screen
   * buffers one by one, as it changes from frame to frame in sight, and lets go of them when it goes unused for two
   * seconds. Each can take a tablet 30 ms, so they are made before the pen needs them.
   */
  wake() {
    const cold = !(performance.now() - this.woken < 2000);
    this.woken = performance.now();
    if (cold) this.#warmUp();
    else for (const t of this.spare) t.shown.clearRect(0, 0, 1, 1);
  }

  /** Show each spare tile for some frames, empty and one pixel small, in the middle of the screen. */
  async #warmUp() {
    const { left, top } = this.host.getBoundingClientRect();
    for (const t of [...this.spare]) {
      const free = () => this.spare.includes(t); // else the pen has taken it
      if (free()) Object.assign(t.box.style, { left: `${innerWidth / 2 - left}px`, top: `${innerHeight / 2 - top}px`, width: "1px", height: "1px" });
      for (let i = 0; i < WARM_FRAMES && free(); i++) {
        t.shown.clearRect(0, 0, 1, 1);
        await new Promise((next) => requestAnimationFrame(next));
      }
      if (free()) t.box.style.left = AWAY;
    }
  }

  /** Show the stroke so far. `view`: { scale, css (CSS pixels per canvas pixel), width, height, paper, settling }. */
  draw(stroke, view) {
    const end = finalSegments(stroke.points.length, view.settling);
    let area = this.#area(stroke, view);
    const t = this.tile;
    const { size } = this;
    if (!t || (area && (area.x < t.x || area.y < t.y || area.x + area.w > t.x + size || area.y + area.h > t.y + size))) {
      const fits = !area || (area.w <= size - 4 && area.h <= size - 4);
      if (t) requestAnimationFrame(() => this.#wipe(t, t.tip)); // by then the next tile shows the tip
      if (t || !fits) this.#toPage(stroke, fits ? this.drawn : end, view);
      if (!fits) area = this.#area(stroke, view);
      this.#open(area, view);
    }
    this.tile.inked = joinAreas(this.tile.inked, area);
    for (; this.drawn < end; this.drawn++) drawSegment(this.tile.ink, stroke, this.drawn, false);
    this.#show(stroke, area, view);
  }

  /** The pen lifted: put the finished stroke on the page. */
  lift(stroke, view) {
    if (this.tile) this.#show(stroke, this.#area(stroke, view), view); // the real end, until the page shows it
    this.#toPage(stroke, stroke.points.length, view);
    this.drawn = 0;
    this.onPage = null;
  }

  /** Take the live ink away: the stroke was dropped, or its earlier samples changed. */
  reset() {
    if (this.tile) this.#leave(this.tile);
    this.tile = null;
    this.drawn = 0;
    this.onPage = null;
  }

  #make() {
    const [ink, shown] = [0, 1].map(() => {
      const c = document.createElement("canvas");
      c.width = c.height = this.size;
      return c;
    });
    const box = document.createElement("div");
    box.className = "wet-ink";
    box.style.left = AWAY;
    box.append(shown);
    this.host.append(box);
    // Firefox skips a frame, and the pen sample in it, while two changed canvases are still on their way
    // to the screen. An offscreen canvas doesn't wait in that queue.
    const surface = shown.transferControlToOffscreen?.() ?? shown;
    // Plain memory (willReadFrequently) is quickest for a few tiny shapes.
    const [inkCtx, shownCtx] = [ink, surface].map((c) => c.getContext("2d", { willReadFrequently: true }));
    return { box, ink: inkCtx, shown: shownCtx, x: 0, y: 0, tip: null, inked: null };
  }

  /** Canvas area of everything not drawn for good yet; null if it is off the page. */
  #area(stroke, view) {
    const points = stroke.points.slice(Math.max(0, this.drawn - 2));
    return pixelArea(strokeBounds({ points }), view.scale, view.width, view.height, stroke.size * 0.6 + 2);
  }

  /** Bring the tile up to date in `area`, and where its tip was: finished ink, then the tip as it is now. */
  #show(stroke, area, view) {
    const t = this.tile;
    this.#wipe(t, joinAreas(t.tip, area));
    t.tip = area;
    t.shown.setTransform(view.scale, 0, 0, view.scale, -t.x, -t.y);
    for (let i = this.drawn; i < stroke.points.length; i++) drawSegment(t.shown, stroke, i, true);
  }

  /** Show only finished ink in `area`. */
  #wipe(t, area) {
    if (!area) return;
    const box = [area.x - t.x, area.y - t.y, area.w, area.h];
    t.shown.setTransform(1, 0, 0, 1, 0, 0);
    t.shown.clearRect(...box);
    t.shown.drawImage(t.ink.canvas, ...box, ...box);
  }

  /** Move the tile's ink to the page, and draw segments up to `end` there. */
  #toPage(stroke, end, view) {
    const { page, tile: t } = this;
    let area = end > this.drawn ? this.#area(stroke, view) : null;
    if (t) {
      page.setTransform(1, 0, 0, 1, 0, 0);
      page.drawImage(t.ink.canvas, t.x, t.y);
      area = joinAreas(area, t.inked);
      this.tile = null;
      this.#leave(t);
    }
    page.setTransform(view.scale, 0, 0, view.scale, 0, 0);
    prepare(page, view.paper);
    for (let i = this.drawn; i < end; i++) drawSegment(page, stroke, i, true);
    this.drawn = end;
    if (!area) return;
    this.onPage = joinAreas(this.onPage, area);
    this.moved(area);
  }

  /** Clear a tile and put it away, once the page has had time to show what was on it. */
  #leave(t) {
    let frames = KEEP_FRAMES;
    const wait = () => {
      if (--frames > 0) {
        requestAnimationFrame(wait);
        return;
      }
      t.box.style.left = AWAY;
      clear(t.ink);
      clear(t.shown);
      this.spare.push(t);
    };
    requestAnimationFrame(wait);
  }

  /**
   * Put a clean tile around `area`. Its ink can reach the screen a frame before its new place does, which
   * is why tiles wait out of sight: there, nobody sees it in the wrong spot.
   */
  #open(area, view) {
    const t = this.spare.shift() ?? this.#make(); // the one cleared longest ago: the screen may still show the others' old ink
    this.tile = t;
    t.tip = t.inked = null;
    // On whole CSS pixels, so no browser rounds the tile to somewhere else than its ink will land.
    const step = Math.max(1, Math.round(1 / view.css));
    const start = (from, length, most) => {
      const centred = Math.min(Math.max(from + (length - this.size) / 2, 0), Math.max(0, most - this.size));
      return Math.floor(centred / step) * step;
    };
    t.x = area ? start(area.x, area.w, view.width) : 0;
    t.y = area ? start(area.y, area.h, view.height) : 0;
    t.box.style.left = `${t.x * view.css}px`;
    t.box.style.top = `${t.y * view.css}px`;
    t.box.style.width = t.box.style.height = `${this.size * view.css}px`;
    t.ink.setTransform(view.scale, 0, 0, view.scale, -t.x, -t.y);
    for (const c of [t.ink, t.shown]) {
      c.inkGrain = this.page.inkGrain;
      prepare(c, view.paper);
    }
  }
}
