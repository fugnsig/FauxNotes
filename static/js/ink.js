// Drawing and geometry for pen strokes. Pure functions, no DOM access, so
// they run the same in the browser and in Node tests.

export const PAGE_W = 1240;
export const PAGE_H = 1754;

export const BACKGROUNDS = Object.freeze(["blank", "lined", "grid", "dotted"]);
const RULE_COLOR = "#d5dde8";
const MARGIN_COLOR = "#f1c6c6";
const LINE_GAP = 62;

/** Width of a stroke at a given pressure (0..1). */
export function widthAt(size, pressure) {
  const p = Number.isFinite(pressure) ? Math.min(Math.max(pressure, 0), 1) : 0.5;
  return size * (0.35 + 0.95 * p);
}

const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/**
 * Draw segment `i` of a stroke. Segments are numbered so that drawing
 * 0..segmentCount-1 in order gives the whole stroke, and drawing them one at a
 * time while the pen moves gives exactly the same picture.
 */
export function drawSegment(ctx, stroke, i, final) {
  const pts = stroke.points;
  const n = pts.length;
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  if (n === 1) {
    if (!final) return;
    const w = widthAt(stroke.size, pts[0][2]);
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], w / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  if (i === 0) {
    // From the first point to the midpoint of the first pair.
    const m = mid(pts[0], pts[1]);
    ctx.lineWidth = widthAt(stroke.size, pts[0][2]);
    ctx.moveTo(pts[0][0], pts[0][1]);
    ctx.lineTo(m[0], m[1]);
  } else if (i < n - 1) {
    // Smooth curve through point i, between the midpoints on either side.
    const a = mid(pts[i - 1], pts[i]);
    const b = mid(pts[i], pts[i + 1]);
    ctx.lineWidth = widthAt(stroke.size, pts[i][2]);
    ctx.moveTo(a[0], a[1]);
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], b[0], b[1]);
  } else {
    // Tail: last midpoint to the last point.
    const a = mid(pts[n - 2], pts[n - 1]);
    ctx.lineWidth = widthAt(stroke.size, pts[n - 1][2]);
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
  }
  ctx.stroke();
}

/**
 * Number of segments in a finished stroke: the lead-in, one curve per inner
 * point, and the tail. While the pen moves with n points, segments 0..n-2
 * are already final; the tail (n-1) is drawn when the pen lifts.
 */
export function segmentCount(n) {
  return n <= 1 ? 1 : n;
}

export function prepare(ctx) {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

export function drawStroke(ctx, stroke) {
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
  for (let i = 0; i < segmentCount(n); i++) drawSegment(ctx, stroke, i, true);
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
  prepare(ctx);
  for (const s of page.strokes) drawStroke(ctx, s);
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
  prepare(ctx);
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

export function strokeBounds(stroke) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of stroke.points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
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

/** Convert a raw pointer pressure into the value we store. */
export function normalisePressure(pointerType, pressure, previous) {
  let p;
  if (pointerType === "pen") {
    p = pressure > 0 ? pressure : previous ?? 0.5;
  } else {
    p = 0.5; // mice and fingers have no real pressure
  }
  if (previous !== undefined && previous !== null) p = previous * 0.35 + p * 0.65; // light jitter smoothing without lag
  return Math.min(Math.max(p, 0.05), 1);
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

  if (ellipseErr <= 0.17 && ellipseErr <= rectNorm * 1.15) {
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

  if (rectErr <= Math.max(16, Math.min(w, h) * 0.14)) {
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
