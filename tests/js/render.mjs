// Renders pages exactly as the browser does, using a real canvas library,
// so tests can build the same save requests the tablet sends.
import { createCanvas } from "@napi-rs/canvas";
import { PAGE_W, PAGE_H, drawPage } from "../../static/js/ink.js";

export function renderImages(page, background) {
  const c = createCanvas(PAGE_W, PAGE_H);
  const ctx = c.getContext("2d");
  drawPage(ctx, page, background);
  return { png: c.toDataURL("image/png"), jpg: c.toDataURL("image/jpeg", 0.88) };
}

/** A handwriting-like scribble: wavy lines of "words" with varying pressure. */
export function scribble(seed = 1, lines = 6) {
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const strokes = [];
  for (let line = 0; line < lines; line++) {
    const baseY = 186 + line * 62 - 14;
    let x = 160;
    while (x < 1100) {
      const len = 40 + rand() * 120;
      const pts = [];
      for (let t = 0; t <= len; t += 3) {
        const y = baseY + Math.sin((t / 9) + rand()) * 14 * rand();
        pts.push([Math.round((x + t) * 10) / 10, Math.round(y * 10) / 10, Math.round((0.3 + 0.6 * rand()) * 1000) / 1000]);
      }
      strokes.push({ color: "#111827", size: 3.6, points: pts });
      x += len + 30;
    }
  }
  return strokes;
}

export { PAGE_W, PAGE_H };
