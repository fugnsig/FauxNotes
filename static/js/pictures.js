// The pictures the PC keeps of each page: PNG, JPEG for the PDF, and bare ink for text recognition.
// This file is also the worker that draws them, so that saving never holds up the pen.

import { drawOcrPage, drawPage, pageInkBounds, pageSize } from "./ink.js";

const ANSWER_MS = 20000;
const onPage = typeof document !== "undefined";
const newCanvas = () => (onPage ? document.createElement("canvas") : new OffscreenCanvas(1, 1));
let whole = null;
let crop = null;
let worker = null; // false: this browser can't, so the page draws its pictures itself

/**
 * Draw a full page on a shared canvas: read it before the next await.
 * `job`: { page, background, landscape, paper }
 */
export function drawPicture({ page, background, landscape, paper }) {
  const [w, h] = pageSize(landscape);
  whole ||= newCanvas();
  if (whole.width !== w || whole.height !== h) {
    whole.width = w;
    whole.height = h;
  }
  const ctx = whole.getContext("2d", { alpha: false, willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  drawPage(ctx, page, background, w, h, paper);
  return whole;
}

/** What a canvas shows now, as a data URL. */
export async function encodePicture(c, type, quality) {
  const blob = c.convertToBlob
    ? await c.convertToBlob({ type, quality })
    : c.toBlob && await new Promise((done) => { c.toBlob(done, type, quality); });
  if (!blob) return c.toDataURL(type, quality);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Image encoding failed"));
    reader.readAsDataURL(blob);
  });
}

async function drawAll(job) {
  const c = drawPicture(job);
  const [png, jpg] = await Promise.all([encodePicture(c, "image/png"), encodePicture(c, "image/jpeg", 0.88)]);
  const out = { png, jpg };
  const bounds = pageInkBounds(job.page, 48, ...pageSize(job.landscape));
  if (bounds) {
    crop ||= newCanvas();
    crop.width = bounds.w;
    crop.height = bounds.h;
    drawOcrPage(crop.getContext("2d", { alpha: false, willReadFrequently: true }), job.page, bounds);
    out.ocr_png = await encodePicture(crop, "image/png");
  }
  return out;
}

async function askWorker(job) {
  const { port1, port2 } = new MessageChannel();
  let timer;
  let fail;
  try {
    return await new Promise((resolve, reject) => {
      fail = () => reject(new Error("no pictures from the worker"));
      timer = setTimeout(fail, ANSWER_MS);
      worker.addEventListener("error", fail);
      port1.onmessage = ({ data }) => (data ? resolve(data) : fail());
      worker.postMessage(job, [port2]);
    });
  } finally {
    clearTimeout(timer);
    worker?.removeEventListener("error", fail);
    port1.close();
  }
}

/** { png, jpg, ocr_png } of one page as data URLs; ocr_png only if there is ink. */
export async function pagePictures(job) {
  if (worker !== false) {
    try {
      worker ||= new Worker(new URL("./pictures.js", import.meta.url), { type: "module" });
      return await askWorker(job);
    } catch {
      worker?.terminate?.();
      worker = false;
    }
  }
  return drawAll(job);
}

if (!onPage && typeof OffscreenCanvas !== "undefined") {
  self.onmessage = ({ data, ports: [port] }) => {
    drawAll(data).then((out) => port.postMessage(out), () => port.postMessage(null));
  };
}
