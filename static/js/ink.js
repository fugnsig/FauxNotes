// Drawing and geometry for pen strokes. Pure functions, no DOM access, so
// they run the same in the browser and in Node tests.

export const PAGE_W = 1240;
export const PAGE_H = 1754;

export const BACKGROUNDS = Object.freeze(["blank", "lined", "grid", "dotted"]);
const RULE_COLOR = "#d5dde8";
const MARGIN_COLOR = "#f1c6c6";
const LINE_GAP = 62;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/** Width of a ballpoint line at a given pressure (0..1): a ballpoint barely widens when pressed. */
export function widthAt(size, pressure) {
  const p = Number.isFinite(pressure) ? clamp(pressure, 0, 1) : 0.5;
  return size * (0.78 + 0.34 * p);
}

/**
 * How much ink a ballpoint lays down (0..1). Pressing harder makes the line darker
 * rather than much wider, and a fast stroke leaves less ink, so it comes out lighter.
 * `speed` is the distance in page units between neighbouring pen samples.
 */
export function inkAmount(pressure, speed = 0) {
  const p = Number.isFinite(pressure) ? clamp(pressure, 0, 1) : 0.5;
  const fade = 0.14 * clamp(((Number.isFinite(speed) ? speed : 0) - 3) / 12, 0, 1);
  return clamp(0.66 + 0.38 * Math.sqrt(p) - fade, 0.45, 1);
}

const rgbCache = new Map();
export function rgbOf(hex) {
  let v = rgbCache.get(hex);
  if (!v) {
    const h = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#000000";
    v = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    if (rgbCache.size > 256) rgbCache.clear();
    rgbCache.set(hex, v);
  }
  return v;
}

/** Ink colour thinned towards the paper: less ink lets more paper show through. */
export function inkColor(color, paper, amount) {
  const q = Math.round(clamp(amount, 0, 1) * 64) / 64; // steps under 2%: too small to see
  if (q >= 1) return color;
  const key = `${color}${paper}${q}`;
  let out = rgbCache.get(key);
  if (!out) {
    const c = rgbOf(color);
    const b = rgbOf(paper);
    const mix = (i) => Math.round(c[i] * q + b[i] * (1 - q)).toString(16).padStart(2, "0");
    out = `#${mix(0)}${mix(1)}${mix(2)}`;
    if (rgbCache.size > 256) rgbCache.clear();
    rgbCache.set(key, out);
  }
  return out;
}

const CORE = 0.68; // width of a line's core, which presses hardest on the paper

/** Fill or line style for `amount` of ink: broken up by the paper's grain if the context has one, else paler. */
function inkStyle(ctx, color, amount, core = false) {
  return ctx.inkGrain?.style(color, amount, core) ?? inkColor(color, ctx.inkPaper || "#ffffff", amount);
}

const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/**
 * Control point that takes the curve through pen sample `i` instead of only towards it, which would
 * shrink small, fast loops such as a cursive "e". Repeated points mark a deliberate sharp corner.
 */
function through(pts, i) {
  const p = pts[i];
  const a = pts[i - 1];
  const b = pts[i + 1];
  if (!a || !b) return p;
  const ax = a[0] - p[0];
  const ay = a[1] - p[1];
  const bx = b[0] - p[0];
  const by = b[1] - p[1];
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 0.3 || lb < 0.3) return p;
  const k = (la * lb) / (la + lb) / 3; // ruled by the shorter step, so uneven steps never overshoot
  return [p[0] - k * (ax / la + bx / lb), p[1] - k * (ay / la + by / lb), p[2]];
}

/** Add a tapered capsule (two circles joined by their outer tangents) to the current path. */
function capsule(ctx, x0, y0, r0, x1, y1, r1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const d = Math.hypot(dx, dy);
  if (d <= Math.abs(r1 - r0) || d < 1e-6) {
    const [x, y, r] = r0 >= r1 ? [x0, y0, r0] : [x1, y1, r1];
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, Math.PI * 2);
    return;
  }
  const th = Math.atan2(dy, dx);
  const ph = Math.acos(clamp((r0 - r1) / d, -1, 1));
  ctx.moveTo(x0 + r0 * Math.cos(th + ph), y0 + r0 * Math.sin(th + ph));
  ctx.arc(x0, y0, r0, th + ph, th - ph + Math.PI * 2);
  ctx.arc(x1, y1, r1, th - ph, th + ph);
  ctx.closePath();
}

const STEP = 3; // page units between width samples along a curve: small enough that no steps show
const MAX_STEPS = 24;

/** Point, unit normal and radius at t along the quadratic a -> c -> b. */
function sampleAt(a, c, b, t, size) {
  const u = 1 - t;
  const x = u * u * a[0] + 2 * u * t * c[0] + t * t * b[0];
  const y = u * u * a[1] + 2 * u * t * c[1] + t * t * b[1];
  let tx = 2 * u * (c[0] - a[0]) + 2 * t * (b[0] - c[0]);
  let ty = 2 * u * (c[1] - a[1]) + 2 * t * (b[1] - c[1]);
  const tl = Math.hypot(tx, ty) || 1;
  tx /= tl;
  ty /= tl;
  return [x, y, -ty, tx, widthAt(size, u * u * a[2] + 2 * u * t * c[2] + t * t * b[2]) / 2];
}

/**
 * Draw segment `i` of a stroke. Segments are numbered so that drawing
 * 0..segmentCount-1 in order gives the whole stroke, and drawing them one at a
 * time while the pen moves gives exactly the same picture.
 *
 * Pen ink is filled as one outline whose width follows the pressure smoothly,
 * like a real ballpoint line, rather than as separate fixed-width pieces.
 */
export function drawSegment(ctx, stroke, i, final) {
  const pts = stroke.points;
  const n = pts.length;
  if (n === 1) {
    if (!final) return;
    const [x, y, p] = pts[0];
    for (const core of ctx.inkGrain ? [false, true] : [false]) {
      ctx.fillStyle = inkStyle(ctx, stroke.color, inkAmount(p, 0), core);
      ctx.beginPath();
      ctx.arc(x, y, (widthAt(stroke.size, p) / 2) * (core ? CORE : 1), 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  // A quadratic curve from a, bent towards c, ending at b (a straight line for the two ends).
  let a, b, c;
  if (i === 0) {
    a = pts[0];
    b = mid(pts[0], through(pts, 1));
    c = mid(a, b);
  } else if (i < n - 1) {
    c = through(pts, i);
    a = mid(through(pts, i - 1), c);
    b = mid(c, through(pts, i + 1));
  } else {
    a = mid(through(pts, n - 2), pts[n - 1]);
    b = pts[n - 1];
    c = mid(a, b);
  }
  // One shade per piece, averaged over the neighbouring pen samples, so the ink darkens and
  // lightens gradually with no visible joins. Only samples up to i + 1 are used: those are
  // already known when this piece is drawn live, so live and redrawn ink match exactly.
  let sum = 0;
  let count = 0;
  for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 1); j++) {
    const g = j > 0 ? Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]) : 0;
    sum += inkAmount(pts[j][2], g);
    count++;
  }
  // A ballpoint drops a little extra ink where it first touches down.
  const amount = sum / count + (i === 0 ? 0.08 : i === 1 ? 0.04 : 0);
  const ra = widthAt(stroke.size, a[2]);
  const rb = widthAt(stroke.size, b[2]);
  const rc = widthAt(stroke.size, c[2]);
  const line = (core) => {
    const style = inkStyle(ctx, stroke.color, amount, core);
    const width = ((ra + rb + 2 * rc) / 4) * (core ? CORE : 1);
    if (ctx.joinLine?.(core, style, width, c, b)) return;
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.quadraticCurveTo(c[0], c[1], b[0], b[1]);
    ctx.stroke();
  };
  if (ctx.inkGrain) line(true);
  if (Math.max(ra, rb, rc) - Math.min(ra, rb, rc) < 0.4) {
    // Width barely changes here: a plain round-capped line looks the same and is much cheaper.
    line(false);
    return;
  }
  ctx.fillStyle = inkStyle(ctx, stroke.color, amount);
  const l1 = Math.hypot(c[0] - a[0], c[1] - a[1]);
  const l2 = Math.hypot(b[0] - c[0], b[1] - c[1]);
  const steps = clamp(Math.ceil((l1 + l2) / STEP), 1, MAX_STEPS);
  ctx.beginPath();
  const turn = l1 && l2 ? ((c[0] - a[0]) * (b[0] - c[0]) + (c[1] - a[1]) * (b[1] - c[1])) / (l1 * l2) : 1;
  if (turn < 0.5 || l1 + l2 < 1e-6) {
    // Hairpin turns (over 60 degrees): an outline would fold over itself, so join round capsules.
    let prev = sampleAt(a, c, b, 0, stroke.size);
    for (let s = 1; s <= steps; s++) {
      const cur = sampleAt(a, c, b, s / steps, stroke.size);
      capsule(ctx, prev[0], prev[1], prev[4], cur[0], cur[1], cur[4]);
      prev = cur;
    }
    ctx.fill();
    return;
  }
  // One outline: down the left edge, round the end, back up the right edge, round the start.
  const samples = [];
  for (let s = 0; s <= steps; s++) samples.push(sampleAt(a, c, b, s / steps, stroke.size));
  const [x0, y0, nx0, ny0, r0] = samples[0];
  ctx.moveTo(x0 + nx0 * r0, y0 + ny0 * r0);
  for (let s = 1; s <= steps; s++) {
    const [x, y, nx, ny, r] = samples[s];
    ctx.lineTo(x + nx * r, y + ny * r);
  }
  const [xe, ye, nxe, nye, re] = samples[steps];
  const ae = Math.atan2(nye, nxe);
  ctx.arc(xe, ye, re, ae, ae - Math.PI, true);
  for (let s = steps - 1; s >= 0; s--) {
    const [x, y, nx, ny, r] = samples[s];
    ctx.lineTo(x - nx * r, y - ny * r);
  }
  if (i === 0) {
    // Only the very start needs a round end: every other piece begins under the previous one's end cap.
    const as = Math.atan2(-ny0, -nx0);
    ctx.arc(x0, y0, r0, as, as - Math.PI, true);
  }
  ctx.closePath();
  ctx.fill();
}

/** Number of segments in a finished stroke: the lead-in, one curve per inner point, and the tail. */
export function segmentCount(n) {
  return n <= 1 ? 1 : n;
}

/**
 * How many of a growing stroke's segments can no longer change: each depends on the two samples
 * after it, and with `settling` those must be settled too (see settlePoint).
 */
export function finalSegments(n, settling = false) {
  return Math.max(0, n - (settling ? 4 : 2));
}

/** Get a context ready for ink. Give the paper colour when it is known: light ink is mixed towards it. */
export function prepare(ctx, paper) {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (paper) ctx.inkPaper = normalizeHex(paper) || "#ffffff";
  if (ctx.inkGrain) ctx.imageSmoothingEnabled = false; // or the grain blurs
}

/** Draw a whole stroke. `live`: it is still growing, so don't keep its outline. */
export function drawStroke(ctx, stroke, live = false) {
  const n = stroke.points.length;
  if (n === 0) return;
  const alpha = Number.isFinite(stroke.alpha) ? Math.min(Math.max(stroke.alpha, 0.05), 1) : 1;
  if (alpha < 1) {
    // Draw translucent strokes (highlighter) as a single continuous path with
    // multiply blending so neon ink glows brightly while keeping black text crisp.
    const pts = stroke.points;
    ctx.save();
    ctx.globalCompositeOperation = "multiply";
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = stroke.size;
    ctx.beginPath();
    if (n === 1) {
      ctx.arc(pts[0][0], pts[0][1], stroke.size / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < n - 1; i++) {
        const m = mid(pts[i], pts[i + 1]);
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], m[0], m[1]);
      }
      ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }
  const ops = live ? null : outlineOps(ctx, stroke);
  if (!ops) {
    for (let i = 0; i < segmentCount(n); i++) drawSegment(ctx, stroke, i, true);
    return;
  }
  for (const { style, width, path } of ops) {
    if (width) {
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.stroke(path);
    } else {
      ctx.fillStyle = style;
      ctx.fill(path);
    }
  }
}

// A finished stroke's outline is worked out once and kept, so redraws (undo, zoom, page
// turns, live updates) only fill ready-made shapes. It is recorded from drawSegment itself, so it
// looks like the ink drawn live, but like pieces of line are joined: far fewer shapes to draw.
const outlineCache = new WeakMap();
const SAME_WIDTH = 0.12; // page units: too small a step to see

function outlineOps(ctx, stroke) {
  if (typeof Path2D === "undefined") return null;
  const pts = stroke.points;
  const n = pts.length;
  const paper = ctx.inkPaper || "#ffffff";
  // In-place edits (moving, recolouring) change one of these, so a stale outline is never used.
  const key = `${n}|${pts[0]}|${pts[n >> 1]}|${pts[n - 1]}|${stroke.color}|${stroke.size}|${paper}`;
  const hit = outlineCache.get(stroke);
  const patterns = ctx.inkGrain?.patterns;
  if (hit && hit.points === pts && hit.key === key && hit.patterns === patterns) return hit.ops;
  const ops = []; // { style, width (0: a filled shape), path }
  let path = null;
  const lines = [null, null]; // the line being built along the edge, and along the core
  let core = 0;
  const rec = {
    joinLine(isCore, style, width, c, b) {
      core = Number(isCore);
      const line = lines[core];
      if (line?.style !== style || Math.abs(line.width - width) > SAME_WIDTH) return false;
      line.path.quadraticCurveTo(c[0], c[1], b[0], b[1]);
      return true;
    },
    inkPaper: paper,
    inkGrain: ctx.inkGrain,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    beginPath() { path = new Path2D(); },
    moveTo(x, y) { path.moveTo(x, y); },
    lineTo(x, y) { path.lineTo(x, y); },
    arc(x, y, r, a0, a1, ccw) { path.arc(x, y, r, a0, a1, ccw); },
    quadraticCurveTo(cx, cy, x, y) { path.quadraticCurveTo(cx, cy, x, y); },
    closePath() { path.closePath(); },
    fill() {
      ops.push({ style: this.fillStyle, width: 0, path });
      lines[0] = null; // the edge isn't one line here
    },
    stroke() { ops.push((lines[core] = { style: this.strokeStyle, width: this.lineWidth, path })); },
  };
  for (let i = 0; i < segmentCount(n); i++) drawSegment(rec, stroke, i, true);
  outlineCache.set(stroke, { points: pts, key, ops, patterns });
  return ops;
}

export function drawBackground(ctx, kind, w = PAGE_W, h = PAGE_H, paper = "#ffffff") {
  ctx.fillStyle = normalizeHex(paper) || "#ffffff";
  ctx.fillRect(0, 0, w, h);
  if (kind === "lined") {
    ctx.strokeStyle = RULE_COLOR;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let y = LINE_GAP * 2; y < h - LINE_GAP / 2; y += LINE_GAP) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.strokeStyle = MARGIN_COLOR;
    ctx.beginPath();
    ctx.moveTo(130, 0);
    ctx.lineTo(130, h);
    ctx.stroke();
  } else if (kind === "grid") {
    ctx.strokeStyle = RULE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = LINE_GAP / 2; x < w; x += LINE_GAP / 2) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = LINE_GAP / 2; y < h; y += LINE_GAP / 2) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
  } else if (kind === "dotted") {
    ctx.fillStyle = "#b8c3d1";
    for (let y = LINE_GAP / 2; y < h; y += LINE_GAP / 2) {
      for (let x = LINE_GAP / 2; x < w; x += LINE_GAP / 2) {
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
      }
    }
  }
}

/** [width, height] of a page; landscape swaps the portrait sides. */
export function pageSize(landscape) {
  return landscape ? [PAGE_H, PAGE_W] : [PAGE_W, PAGE_H];
}

export function drawPage(ctx, page, background, w = PAGE_W, h = PAGE_H, paper = "#ffffff") {
  drawBackground(ctx, background, w, h, paper);
  prepare(ctx, paper);
  for (const s of page.strokes) drawStroke(ctx, s);
}

/** Canvas pixels covered by a box in page units plus `pad`, or null if it is off the canvas. */
export function pixelArea(box, scale, width, height, pad = 0) {
  const x = Math.max(0, Math.floor((box.minX - pad) * scale));
  const y = Math.max(0, Math.floor((box.minY - pad) * scale));
  const w = Math.min(width, Math.ceil((box.maxX + pad) * scale)) - x;
  const h = Math.min(height, Math.ceil((box.maxY + pad) * scale)) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** Smallest area holding both; either may be null. */
export function joinAreas(a, b) {
  if (!a || !b) return a || b;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

const inkPad = (stroke) => stroke.size * 0.6 + 2; // from a stroke's line to the edge of its ink

/** Redraw one `area` (canvas pixels) of a page and leave the rest alone. Returns how many strokes it took. */
export function drawPageArea(ctx, page, background, w, h, paper, scale, area) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.beginPath();
  ctx.rect(area.x, area.y, area.w, area.h);
  ctx.clip();
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawBackground(ctx, background, w, h, paper);
  prepare(ctx, paper);
  let count = 0;
  for (const s of page.strokes) {
    const b = s._bounds || (s._bounds = strokeBounds(s));
    const pad = inkPad(s);
    if ((b.maxX + pad) * scale <= area.x || (b.minX - pad) * scale >= area.x + area.w
      || (b.maxY + pad) * scale <= area.y || (b.minY - pad) * scale >= area.y + area.h) continue;
    drawStroke(ctx, s);
    count++;
  }
  ctx.restore();
  return count;
}

/**
 * Box around everything drawn differently in two versions of a page's strokes; null if nothing is.
 * Pen samples are compared, not whole strokes, so rubbing out a spot in a long cursive word only
 * touches that spot.
 */
export function changedBounds(before, after) {
  const had = new Set(before);
  const has = new Set(after);
  const kept = after.filter((s) => had.has(s));
  // Each sample of the strokes found in one version only, with all that decides how it is drawn.
  const look = (strokes, other) => {
    const seen = new Map();
    let below = 0;
    for (const s of strokes) {
      if (!other.has(s)) s.points.forEach((p, i) => seen.set(p, [s.points[i - 1], s.points[i + 1], below, s.color, s.size, s.alpha]));
      else if (s !== kept[below++]) return null; // the order changed
    }
    return seen;
  };
  const was = look(before, has);
  const is = look(after, had);
  if (!was) return { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };
  let box = null;
  for (const [strokes, other, mine, theirs] of [[before, has, was, is], [after, had, is, was]]) {
    for (const s of strokes) {
      if (other.has(s)) continue;
      const pad = inkPad(s);
      s.points.forEach((p, i) => {
        const a = mine.get(p);
        const b = theirs.get(p);
        if (b && a.every((v, k) => v === b[k])) return;
        // A sample shapes the line up to three samples away on either side.
        const near = strokeBounds({ points: s.points.slice(Math.max(0, i - 4), i + 5) });
        box ||= { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
        box.minX = Math.min(box.minX, near.minX - pad);
        box.minY = Math.min(box.minY, near.minY - pad);
        box.maxX = Math.max(box.maxX, near.maxX + pad);
        box.maxY = Math.max(box.maxY, near.maxY + pad);
      });
    }
  }
  return box;
}

/** Tight bounding box of all ink on a page (with padding), or null if blank. */
export function pageInkBounds(page, pad = 48, pageW = PAGE_W, pageH = PAGE_H) {
  if (!page || !Array.isArray(page.strokes) || !page.strokes.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of page.strokes) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    const b = strokeBounds(s);
    const r = (Number.isFinite(s.size) ? s.size : 4) / 2;
    if (b.minX - r < minX) minX = b.minX - r;
    if (b.minY - r < minY) minY = b.minY - r;
    if (b.maxX + r > maxX) maxX = b.maxX + r;
    if (b.maxY + r > maxY) maxY = b.maxY + r;
  }
  if (!Number.isFinite(minX)) return null;
  let x0 = Math.max(0, Math.floor(minX - pad));
  let y0 = Math.max(0, Math.floor(minY - pad));
  let x1 = Math.min(pageW, Math.ceil(maxX + pad));
  let y1 = Math.min(pageH, Math.ceil(maxY + pad));
  if (x1 <= x0 || y1 <= y0) return null; // all ink is off the visible page
  // Ensure a comfortable minimum size so tiny notes don't become tiny slivers.
  if (x1 - x0 < 360) {
    const midX = (x0 + x1) / 2;
    x0 = Math.max(0, Math.floor(midX - 180));
    x1 = Math.min(pageW, x0 + 360);
  }
  if (y1 - y0 < 180) {
    const midY = (y0 + y1) / 2;
    y0 = Math.max(0, Math.floor(midY - 90));
    y1 = Math.min(pageH, y0 + 180);
  }
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** Render strokes onto a clean, background-free white canvas cropped to `bounds`. */
export function drawOcrPage(ctx, page, bounds) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, bounds.w, bounds.h);
  ctx.translate(-bounds.x, -bounds.y);
  prepare(ctx, "#ffffff");
  for (const s of page.strokes) drawStroke(ctx, s);
}

/** Distance from point p to segment ab. */
export function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** Box around a stroke's line, which swings a little wider than its samples in tight turns. */
export function strokeBounds(stroke) {
  const pts = stroke.points;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    const [cx, cy] = through(pts, i);
    minX = Math.min(minX, x, cx);
    minY = Math.min(minY, y, cy);
    maxX = Math.max(maxX, x, cx);
    maxY = Math.max(maxY, y, cy);
  }
  return { minX, minY, maxX, maxY };
}

/** True if a circle at (x, y) with radius r touches the stroke. */
export function strokeHitsCircle(stroke, x, y, r) {
  const pts = stroke.points;
  if (!pts.length) return false;
  const pad = r + stroke.size;
  const b = stroke._bounds || (stroke._bounds = strokeBounds(stroke));
  if (x < b.minX - pad || x > b.maxX + pad || y < b.minY - pad || y > b.maxY + pad) return false;
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= pad;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const c = pts[i];
    if (distToSegment(x, y, a[0], a[1], c[0], c[1]) <= r + widthAt(stroke.size, c[2]) / 2) return true;
  }
  return false;
}

function lerpPoint(a, b, t) {
  return roundPoint(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
}

/**
 * Precision vector eraser: subtract a circle (cx, cy, r) from a stroke.
 * Returns:
 * - `null` if the circle does not touch the stroke (caller keeps original object)
 * - `[]` if the entire stroke was erased
 * - an array of 1+ replacement strokes (with fresh IDs) for the surviving pieces
 */
export function splitStrokeByCircle(stroke, cx, cy, r) {
  const pts = stroke?.points;
  if (!Array.isArray(pts) || !pts.length) return null;
  const effR = Math.max(1, r + (Number.isFinite(stroke.size) ? stroke.size * 0.35 : 1));
  const pad = effR + (Number.isFinite(stroke.size) ? stroke.size : 4);
  const b = stroke._bounds || (stroke._bounds = strokeBounds(stroke));
  if (cx < b.minX - pad || cx > b.maxX + pad || cy < b.minY - pad || cy > b.maxY + pad) return null;

  if (pts.length === 1) {
    return Math.hypot(pts[0][0] - cx, pts[0][1] - cy) <= effR ? [] : null;
  }

  const r2 = effR * effR;
  let hit = false;
  const pieces = [];
  let current = null;

  const pushUnique = (arr, pt) => {
    const prev = arr[arr.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= 0.2) arr.push(pt);
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const c = pts[i + 1];
    const dx = c[0] - a[0];
    const dy = c[1] - a[1];
    const fx = a[0] - cx;
    const fy = a[1] - cy;
    const qa = dx * dx + dy * dy;
    const qb = 2 * (fx * dx + fy * dy);
    const qc = fx * fx + fy * fy - r2;

    if (qa < 1e-9) {
      if (qc <= 0) {
        hit = true;
        if (current) {
          pieces.push(current);
          current = null;
        }
      } else {
        if (!current) current = [a];
        pushUnique(current, c);
      }
      continue;
    }

    const disc = qb * qb - 4 * qa * qc;
    if (disc <= 0) {
      // Entire segment lies outside the eraser circle.
      if (!current) current = [a];
      pushUnique(current, c);
      continue;
    }

    const sq = Math.sqrt(disc);
    const t1 = (-qb - sq) / (2 * qa);
    const t2 = (-qb + sq) / (2 * qa);

    if (t2 <= 0 || t1 >= 1) {
      // Circle is along the infinite line, but outside [0, 1].
      if (!current) current = [a];
      pushUnique(current, c);
      continue;
    }

    // Segment intersects the eraser circle!
    hit = true;
    if (t1 > 0) {
      if (!current) current = [a];
      pushUnique(current, lerpPoint(a, c, t1));
      pieces.push(current);
      current = null;
    } else if (current) {
      pieces.push(current);
      current = null;
    }

    if (t2 < 1) {
      current = [lerpPoint(a, c, t2)];
      pushUnique(current, c);
    }
  }

  if (!hit) return null;
  if (current) pieces.push(current);

  const base = cleanStroke(stroke);
  const out = [];
  for (const seg of pieces) {
    if (!seg.length) continue;
    // Drop tiny 1-point dust specks left by slicing through the middle of a multi-point stroke.
    if (seg.length === 1 && Math.hypot(seg[0][0] - cx, seg[0][1] - cy) <= effR + 1) continue;
    out.push({ ...base, id: makeStrokeId(), points: seg });
  }
  return out;
}

/** Round a point for storage so notes stay small. */
export function roundPoint(x, y, p) {
  // NaN (e.g. from a zero-size canvas) becomes 0; infinities hit the bounds.
  const clamp = (v, lo, hi) => (Number.isNaN(v) ? 0 : Math.min(Math.max(v, lo), hi));
  return [
    // Long side on both axes so ink fits either orientation.
    Math.round(clamp(x, -500, PAGE_H + 500) * 10) / 10,
    Math.round(clamp(y, -500, PAGE_H + 500) * 10) / 10,
    Math.round(clamp(Number.isFinite(p) ? p : 0.5, 0, 1) * 1000) / 1000,
  ];
}

/**
 * Firefox on Android rounds pen positions to whole pixels, which puts small flats and corners in a
 * curve. Once the two samples after it are known, move sample `i` by at most `limit` (the size of
 * that rounding) towards the smooth curve through its neighbours.
 */
export function settlePoint(points, i, limit) {
  if (i < 2 || i > points.length - 3) return;
  const p = points[i];
  const settle = (k) => {
    const fit = (4 * (points[i - 1][k] + points[i + 1][k]) - points[i - 2][k] - points[i + 2][k] - 6 * p[k]) / 16;
    return p[k] + clamp(fit, -limit, limit);
  };
  points[i] = roundPoint(settle(0), settle(1), p[2]);
}

const USUAL = 0.55; // what the pressure someone usually writes with becomes, whatever pen they hold

/**
 * Get to know the hand holding the pen: { usual (raw pressure), strokes }. Pens report very different
 * numbers for the same force, so nothing can be judged by the number alone.
 */
export function learnHand(hand, pressures) {
  if (pressures.length < 8) return hand;
  const middle = [...pressures].sort((a, b) => a - b)[pressures.length >> 1];
  const strokes = Math.min((hand?.strokes ?? 0) + 1, 100); // settles quickly, then changes slowly
  const usual = hand ? hand.usual + (middle - hand.usual) / strokes : middle;
  return { usual: Math.round(usual * 1000) / 1000, strokes };
}

/**
 * Convert a raw pointer pressure into the value we store. `calibration` ({lo, hi}) is this
 * device's light and firm pressure, so every stylus uses the full range.
 */
export function normalisePressure(pointerType, pressure, previous, calibration = null, hand = null) {
  let p;
  if (pointerType === "pen") {
    if (!(pressure > 0)) p = previous ?? 0.5;
    else if (calibration) p = (pressure - calibration.lo) / (calibration.hi - calibration.lo);
    else if (!hand) p = pressure;
    else if (pressure <= hand.usual) p = (USUAL * pressure) / hand.usual;
    else p = USUAL + ((1 - USUAL) * (pressure - hand.usual)) / (1 - hand.usual);
  } else {
    p = 0.5; // mice and fingers have no real pressure
  }
  if (previous !== undefined && previous !== null) p = previous * 0.35 + p * 0.65; // light jitter smoothing without lag
  return Math.min(Math.max(p, 0.05), 1);
}

/**
 * True if a pen or mouse is not pressed. Only pressure tells for a pen: Firefox on Android can
 * report no buttons while it touches, and a side button can be held in the air. A pen pressed no
 * harder than `minPressure` counts as hovering too.
 */
export function isHovering(ev, minPressure = 0) {
  if (ev.pointerType !== "pen") return ev.pointerType === "mouse" && ev.buttons === 0;
  return !(ev.pressure > minPressure) && !(ev.getCoalescedEvents?.() || []).some((s) => s.pressure > minPressure);
}

/**
 * True if a touch contact looks like a resting palm/wrist rather than a finger
 * or passive capacitive stylus. Never rejects active pens or mice.
 */
export function isPalmTouch(ev) {
  if (!ev || ev.pointerType !== "touch") return false;
  const w = Number.isFinite(ev.width) && ev.width > 0 ? ev.width : 0;
  const h = Number.isFinite(ev.height) && ev.height > 0 ? ev.height : 0;
  if (w > 30 || h > 30) return true;
  if (w * h > 750) return true;
  const p = Number.isFinite(ev.pressure) ? ev.pressure : 0;
  if (p > 0.92 && (w > 22 || h > 22)) return true;
  return false;
}

/**
 * Pen-agnostic palm shield: returns true if an incoming touch event should be
 * ignored because an active pen is writing/hovering/recently used, or because
 * the contact geometry is palm-sized.
 */
export function shouldRejectTouch(ev, { activePointerType = null, lastPenAt = 0, now = 0, cooldownMs = 700 } = {}) {
  if (!ev || ev.pointerType !== "touch") return false;
  if (activePointerType === "pen") return true;
  if (Number.isFinite(lastPenAt) && lastPenAt > 0 && Number.isFinite(now) && now >= lastPenAt && now - lastPenAt < cooldownMs) {
    return true;
  }
  return isPalmTouch(ev);
}

/**
 * How to treat a touch contact: "reject" (palm, or the pen is touching the
 * screen), "gesture" (the pen was just near: a lone finger must not draw or
 * scroll, but two fingers may still pinch, e.g. with the pen held in the hand),
 * or "ok". Non-touch input is always "ok".
 */
export function touchPolicy(ev, opts = {}) {
  if (!ev || ev.pointerType !== "touch") return "ok";
  if (opts.activePointerType === "pen" || isPalmTouch(ev)) return "reject";
  return shouldRejectTouch(ev, opts) ? "gesture" : "ok";
}

/**
 * Velocity-adaptive coordinate smoothing to remove digitizer/palm micro-jitter
 * while keeping fast strokes and sharp corners responsive.
 */
export function smoothPoint(prev, raw) {
  if (!prev || !Array.isArray(prev) || prev.length < 2) return raw;
  const px = Number.isFinite(prev[0]) ? prev[0] : 0;
  const py = Number.isFinite(prev[1]) ? prev[1] : 0;
  const rx = Number.isFinite(raw[0]) ? raw[0] : px;
  const ry = Number.isFinite(raw[1]) ? raw[1] : py;
  const p = Number.isFinite(raw[2]) ? raw[2] : (Number.isFinite(prev[2]) ? prev[2] : 0.5);
  const d = Math.hypot(rx - px, ry - py);
  // Damp only sub-pixel digitiser buzz; real handwriting tracks almost 1:1 with zero lag.
  const alpha = d < 1.2 ? 0.42 : d < 4 ? 0.78 : d < 12 ? 0.90 : 0.97;
  return [px + (rx - px) * alpha, py + (ry - py) * alpha, p];
}

/**
 * Remove Android Chrome / active-stylus start-of-stroke V-kink glitches where
 * point 1 jumps away from point 0 and immediately reverses back to point 2.
 * Mutates `points` in place and returns true if any glitch point was removed.
 */
export function deglitchStrokeStart(points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  let removed = false;
  for (let pass = 0; pass < 2 && points.length >= 3; pass++) {
    const p0 = points[0];
    const p1 = points[1];
    const p2 = points[2];
    if (!p0 || !p1 || !p2) break;
    const v1x = p1[0] - p0[0];
    const v1y = p1[1] - p0[1];
    const v2x = p2[0] - p1[0];
    const v2y = p2[1] - p1[1];
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (!(l1 >= 3 && l2 >= 3)) break;
    const cosAngle = (v1x * v2x + v1y * v2y) / (l1 * l2);
    const d02 = Math.hypot(p2[0] - p0[0], p2[1] - p0[1]);
    // Sharp >107 deg reversal where p1 spiked outward and snapped back toward p0.
    if (cosAngle < -0.3 && d02 < 0.92 * Math.max(l1, l2)) {
      points.splice(1, 1);
      removed = true;
    } else {
      break;
    }
  }
  return removed;
}

const STROKE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
let _strokeSeq = 0;

/** Generate a short unique stroke ID for live sync and conflict-free merging. */
export function makeStrokeId() {
  _strokeSeq = (_strokeSeq + 1) % 46656;
  return `s_${Date.now().toString(36)}_${_strokeSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/** Normalise `#rgb`, `rgb`, `#rrggbb`, or `rrggbb` into `#rrggbb`, or `null` if invalid. */
export function normalizeHex(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  }
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
  return `#${s.toLowerCase()}`;
}

/** Convert HSV (h: 0..360, s: 0..1, v: 0..1) to `#rrggbb`. */
export function hsvToHex(h, s, v) {
  const hh = Number.isFinite(h) ? ((h % 360) + 360) % 360 : 0;
  const ss = Number.isFinite(s) ? Math.min(Math.max(s, 0), 1) : 0;
  const vv = Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0;
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (u) => Math.round((u + m) * 255).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Convert `#rrggbb` to `{ h: 0..360, s: 0..1, v: 0..1 }`. */
export function hexToHsv(hex) {
  const norm = normalizeHex(hex);
  if (!norm) return { h: 0, s: 0, v: 0 };
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

/** Strip private fields (like cached bounds) before saving. */
export function cleanStroke(stroke) {
  const out = { color: stroke.color, size: stroke.size, points: stroke.points };
  if (Number.isFinite(stroke.alpha) && stroke.alpha < 1) out.alpha = Math.round(stroke.alpha * 1000) / 1000;
  if (typeof stroke.id === "string" && STROKE_ID_RE.test(stroke.id)) out.id = stroke.id;
  return out;
}

/** Ray-casting test: true if point (px, py) lies inside polygon [[x, y], ...]. */
export function pointInPolygon(px, py, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const hit = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

/** True if a meaningful portion of `stroke` falls inside `poly`. */
export function strokeInLasso(stroke, poly) {
  if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length || !Array.isArray(poly) || poly.length < 3) {
    return false;
  }
  let insideCount = 0;
  let sumX = 0, sumY = 0;
  const pts = stroke.points;
  for (const [x, y] of pts) {
    sumX += x;
    sumY += y;
    if (pointInPolygon(x, y, poly)) insideCount++;
  }
  if (insideCount / pts.length >= 0.4) return true;
  return pointInPolygon(sumX / pts.length, sumY / pts.length, poly);
}

/** Clone a stroke translated by (dx, dy). */
export function translateStroke(stroke, dx, dy) {
  const out = {
    color: stroke.color,
    size: stroke.size,
    points: stroke.points.map(([x, y, p]) => roundPoint(x + dx, y + dy, p)),
  };
  if (Number.isFinite(stroke.alpha) && stroke.alpha < 1) out.alpha = stroke.alpha;
  if (typeof stroke.id === "string" && STROKE_ID_RE.test(stroke.id)) out.id = stroke.id;
  return out;
}

/** Tight bounding box around an array of strokes, or null if empty. */
export function selectionBounds(strokes, pad = 12) {
  if (!Array.isArray(strokes) || !strokes.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    const b = strokeBounds(s);
    const r = (Number.isFinite(s.size) ? s.size : 4) / 2;
    if (b.minX - r < minX) minX = b.minX - r;
    if (b.minY - r < minY) minY = b.minY - r;
    if (b.maxX + r > maxX) maxX = b.maxX + r;
    if (b.maxY + r > maxY) maxY = b.maxY + r;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

/**
 * Recognise a rough straight line, circle/ellipse, or rectangle from raw pen points.
 * Returns `{ kind, points }` or `null` if the stroke looks like freehand writing.
 */
export function detectShape(points) {
  if (!Array.isArray(points) || points.length < 5) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const avgP = points.reduce((acc, p) => acc + (Number.isFinite(p[2]) ? p[2] : 0.5), 0) / points.length;

  let pathLen = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (i > 0) pathLen += Math.hypot(x - points[i - 1][0], y - points[i - 1][1]);
  }
  if (pathLen < 35) return null;

  // 1. Straight line check
  const chord = Math.hypot(last[0] - first[0], last[1] - first[1]);
  if (chord >= 35 && pathLen <= chord * 1.22) {
    let maxDev = 0;
    for (const [x, y] of points) {
      const d = distToSegment(x, y, first[0], first[1], last[0], last[1]);
      if (d > maxDev) maxDev = d;
    }
    if (maxDev <= Math.max(14, chord * 0.08)) {
      const steps = 16;
      const snapped = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        snapped.push(roundPoint(first[0] + (last[0] - first[0]) * t, first[1] + (last[1] - first[1]) * t, avgP));
      }
      return { kind: "line", points: snapped };
    }
  }

  // 2. Closed shapes (circle/ellipse or rectangle)
  const w = maxX - minX;
  const h = maxY - minY;
  const span = Math.max(w, h);
  if (span < 30 || Math.min(w, h) < 20) return null;
  // A drawn shape goes round about once; colouring in covers its area many times over.
  if (pathLen > 2 * (w + h) * 1.6) return null;
  const closeDist = Math.hypot(last[0] - first[0], last[1] - first[1]);
  if (closeDist > Math.max(48, span * 0.28)) return null;

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = w / 2;
  const ry = h / 2;

  // Circle / Ellipse error
  let ellipseErr = 0;
  for (const [x, y] of points) {
    const nr = Math.hypot((x - cx) / rx, (y - cy) / ry);
    ellipseErr += Math.abs(nr - 1);
  }
  ellipseErr /= points.length;

  // Rectangle edge error
  let rectErr = 0;
  for (const [x, y] of points) {
    const dEdge = Math.min(Math.abs(x - minX), Math.abs(x - maxX), Math.abs(y - minY), Math.abs(y - maxY));
    rectErr += dEdge;
  }
  rectErr /= points.length;
  const rectNorm = rectErr / Math.min(w, h);

  // A rectangle actually reaches all four corners of its box. A circle never does (it passes
  // about a fifth of the size away), however wobbly it is, so this tells the two apart.
  const reach = Math.max(10, Math.min(w, h) * 0.12);
  const reachesCorners = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]].every(([qx, qy]) =>
    points.some(([x, y]) => Math.hypot(x - qx, y - qy) <= reach),
  );
  const isRect = reachesCorners && rectErr <= Math.max(16, Math.min(w, h) * 0.14);

  if (reachesCorners ? ellipseErr <= 0.17 && ellipseErr <= rectNorm * 1.15 : ellipseErr <= 0.24) {
    const isCircle = rx / ry >= 0.82 && rx / ry <= 1.22;
    const radX = isCircle ? (rx + ry) / 2 : rx;
    const radY = isCircle ? (rx + ry) / 2 : ry;
    const snapped = [];
    const segs = 48;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      snapped.push(roundPoint(cx + Math.cos(a) * radX, cy + Math.sin(a) * radY, avgP));
    }
    return { kind: isCircle ? "circle" : "ellipse", points: snapped };
  }

  if (isRect) {
    const corners = [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
      [minX, minY],
    ];
    const snapped = [];
    for (let e = 0; e < 4; e++) {
      const a = corners[e];
      const b = corners[e + 1];
      const steps = 8;
      for (let i = 0; i < steps; i++) {
        const t = i / steps;
        snapped.push(roundPoint(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, avgP));
      }
      // Repeat corner slightly so quadratic curves stay sharp at vertices.
      snapped.push(roundPoint(b[0], b[1], avgP));
    }
    return { kind: "rectangle", points: snapped };
  }

  return null;
}

/**
 * Fluid two-finger zoom. Given the zoom and finger positions when the pinch
 * began and the fingers now, return the new zoom plus the CSS scale and
 * translate (transform-origin 0 0, relative to the paper's top-left `origin`)
 * that keep the content under the starting midpoint under the current midpoint.
 */
export function pinchFrame({ zoom, dist0, mid0, origin }, dist, mid, minZoom, maxZoom) {
  const target = dist0 > 0 && dist > 0 ? zoom * (dist / dist0) : zoom;
  const next = Math.min(Math.max(target, minZoom), maxZoom);
  const scale = next / zoom;
  return {
    zoom: next,
    scale,
    tx: mid[0] - origin[0] - scale * (mid0[0] - origin[0]),
    ty: mid[1] - origin[1] - scale * (mid0[1] - origin[1]),
  };
}

/** The next preset zoom above (dir > 0) or below (dir < 0) `zoom`, or `zoom` itself at the ends. */
export function stepZoom(zoom, dir, presets) {
  const eps = 0.01;
  if (dir > 0) return presets.find((z) => z > zoom + eps) ?? zoom;
  return [...presets].reverse().find((z) => z < zoom - eps) ?? zoom;
}

/**
 * Work out a stylus's pressure range from samples written lightly and firmly.
 * Returns {lo, hi}, or null when the firm samples weren't clearly firmer.
 */
export function pressureCalibration(light, firm) {
  const pct = (xs, q) => {
    const v = xs.filter((x) => Number.isFinite(x) && x > 0).sort((m, n) => m - n);
    return v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : NaN;
  };
  const lo = pct(light, 0.1);
  const hi = pct(firm, 0.9);
  if (!(hi - lo >= 0.1) || lo < 0 || hi > 1) return null;
  return { lo: Math.round(lo * 1000) / 1000, hi: Math.round(hi * 1000) / 1000 };
}
