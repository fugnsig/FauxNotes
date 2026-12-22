// Page pictures (pictures.js): a worker draws them; if it can't, the page does and the save still goes through.
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";

globalThis.document = {
  createElement() {
    const c = createCanvas(1, 1);
    c.toBlob = c.convertToBlob = undefined; // toDataURL needs no FileReader, which Node lacks
    return c;
  },
};
const ink = { page: { strokes: [{ color: "#111827", size: 4, points: [[100, 100, 0.5], [300, 200, 0.5]] }] }, background: "lined", landscape: false, paper: "#ffffff" };

/** A fresh copy of the module, with `Worker` replaced. */
async function withWorker(name, postMessage, listen = () => {}) {
  let started = 0;
  globalThis.Worker = class {
    constructor() { started++; }
    addEventListener(type, fn) { listen(fn); }
    removeEventListener() {}
    terminate() {}
    postMessage(job, [port]) { postMessage(job, port); }
  };
  const { pagePictures } = await import(`../../static/js/pictures.js?${name}`);
  return { pagePictures, started: () => started };
}
const drawn = (out) => out.png.startsWith("data:image/png;base64,") && out.jpg.startsWith("data:image/jpeg;base64,") && out.ocr_png.length > 200;

test("pictures: the worker draws them, and starts once", async () => {
  const w = await withWorker("ok", (job, port) => port.postMessage({ png: "from the worker", ink: job.page.strokes.length }));
  assert.deepEqual(await w.pagePictures(ink), { png: "from the worker", ink: 1 });
  await w.pagePictures(ink);
  assert.equal(w.started(), 1);
});

test("pictures: a worker that can't start or can't draw is not asked again", async () => {
  const cases = { start: [() => {}, (fn) => setTimeout(fn)], draw: [(job, port) => port.postMessage(null)] };
  for (const [name, args] of Object.entries(cases)) {
    const w = await withWorker(name, ...args);
    assert.ok(drawn(await w.pagePictures(ink)), name);
    assert.ok(drawn(await w.pagePictures(ink)), name);
    assert.equal(w.started(), 1, name);
  }
});

test("pictures: a worker that never answers doesn't hold up the save for good", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = await withWorker("silent", () => {});
  const out = w.pagePictures(ink);
  t.mock.timers.tick(20000);
  assert.ok(drawn(await out));
});

test("pictures: a blank page has no text to recognise", async () => {
  const w = await withWorker("blank", (job, port) => port.postMessage(null));
  assert.equal((await w.pagePictures({ ...ink, page: { strokes: [] } })).ocr_png, undefined);
});
