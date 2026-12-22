// Runs app.js's real pointer handlers with the page stubbed out, fed the event shapes tablets send.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ink from "../../static/js/ink.js";
import { PenLift } from "../../static/js/predict.js";

const src = readFileSync(new URL("../../static/js/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const grab = (name) => {
  const m = src.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}\\n`, "m"));
  assert.ok(m, `${name} not found in app.js`);
  return m[0];
};
const HANDLERS = ["handleHover", "minInkPressure", "onPointerDown", "contactSamples", "onPointerRawUpdate", "onPointerMove", "movePointer", "addPoint", "inkPressure", "runOut", "scheduleShapeSnap", "onPointerUp", "paintLiveInk"].map(grab).join("\n");
const constant = (name) => Number(src.match(new RegExp(`const ${name} = ([\\d.]+)`))[1]);
const CONSTANTS = Object.fromEntries(["PEN_LIFT_MS", "MIN_INK_PRESSURE", "LANDING_MS", "GLITCH_MS", "WRITE_ON"].map((n) => [n, constant(n)]));

/**
 * Play [type, x, buttons, pressure, ms since the last event, y] steps; returns each stroke's x positions.
 * `frames` receives what was on the screen after each step of a stroke, next to the finished stroke.
 */
function play(steps, { raw, tool = "pen", shapeSnap = false, penHand = null, frames = [] }) {
  const strokes = [];
  let shown = [];
  const erased = [];
  const noop = () => {};
  const state = {
    model: { beginErase: noop, eraseAlongPath: (_, pts) => { erased.push(...pts.map((p) => p[0])); } },
    tool, size: 3, color: "#000000", activePointer: null, activePointerType: null, pendingPen: null, hoverSince: null,
    touches: new Map(), canvasRect: {}, penCalibration: null, penHand, downAt: 0, strokeTiming: null, shapeSnap,
  };
  let held = null; // what the app does once the pen has rested a while
  const env = {
    ...ink, ...CONSTANTS, state, MIN_POINT_GAP: 0.5, stage: {},
    canvas: { setPointerCapture: noop, releasePointerCapture: noop },
    touchOpts: () => ({}), penMode: () => true, toPage: (e) => [e.x, e.y], makeStrokeId: () => "s", eraserRadius: () => 5,
    eraseAt: (x) => erased.push(x), pixelRounding: () => 0, penLift: new PenLift(), setTimeout: (fn) => { held = fn; }, clearTimeout: () => { held = null; },
    wet: { draw: (stroke) => shown.push(stroke.points.map((p) => p[0])) }, wetView: () => ({}), flushInkNow: () => h.paintLiveInk(),
    endStroke() {
      if (state.stroke) h.runOut();
      if (state.stroke) strokes.push(state.stroke.points.map((p) => p[0]));
      frames.push(...shown.map((ink) => [ink, strokes.at(-1)]));
      shown = [];
      if (state.lassoPath) strokes.push(state.lassoPath.map((p) => p[0]));
      state.stroke = state.activePointer = state.activePointerType = null;
    },
  };
  for (const n of ["notePenActivity", "refreshCanvasRect", "emitLiveStroke", "clearSelection", "redraw", "updateUi",
    "updateEraserCursor", "endPinch", "devReport", "startStrokeTiming"]) env[n] = noop;
  const h = new Function(...Object.keys(env), `${HANDLERS}\nreturn { onPointerDown, onPointerMove, onPointerRawUpdate, onPointerUp, runOut, paintLiveInk };`)(...Object.values(env));
  let t = 1000;
  for (const [type, x, buttons, pressure, wait = 8, y = 100] of steps) {
    t += wait;
    const e = { type: `pointer${type}`, pointerType: "pen", pointerId: 1, x, y, clientX: x, clientY: y, buttons, pressure, button: 0, timeStamp: t, preventDefault: noop };
    if (type === "rest") held?.();
    else if (type === "down") h.onPointerDown(e);
    else if (type === "up") h.onPointerUp(e);
    else {
      if (raw) h.onPointerRawUpdate(e);
      h.onPointerMove(e);
    }
  }
  assert.equal(state.stroke ?? null, null, "a stroke was left open");
  return tool === "eraser" ? erased : strokes;
}

const CASES = {
  "Firefox on Android: a hover move from before the pen landed arrives late": [
    [["move", 8, 0, 0], ["down", 10, 1, 0.3], ["move", 9, 0, 0, -8], ["move", 30, 1, 0.3, 90], ["move", 40, 1, 0.3], ["up", 40, 0, 0]], [[10, 30, 40]]],
  "one zero-pressure move, then the pen rests before moving on": [
    [["down", 10, 1, 0.3], ["move", 20, 1, 0.3], ["move", 21, 1, 0], ["move", 30, 1, 0.3, 200], ["up", 30, 0, 0]], [[10, 20, 30]]],
  "Chrome: normal stroke, then hover": [
    [["down", 10, 1, 0.3], ["move", 20, 1, 0.3], ["move", 30, 1, 0.3], ["up", 30, 0, 0], ["move", 90, 0, 0]], [[10, 20, 30]]],
  "Firefox on Android: no buttons reported while touching": [
    [["down", 10, 1, 0.3], ["move", 20, 0, 0.3], ["move", 30, 0, 0.3], ["up", 30, 0, 0], ["move", 90, 0, 0]], [[10, 20, 30]]],
  "stray zero-pressure moves don't break the line": [
    [["down", 10, 1, 0.3], ["move", 15, 1, 0], ["move", 20, 1, 0.3], ["move", 25, 0, 0], ["move", 30, 1, 0.3], ["up", 30, 0, 0]], [[10, 20, 30]]],
  "S Pen just above the glass: a feather touch leaves no dot": [
    [["down", 10, 1, 0.002], ["move", 9, 0, 0, -3], ["up", 10, 0, 0.152, 54]], []],
  "a feather touch that slides leaves no line": [
    [["down", 10, 1, 0.002], ["move", 20, 1, 0.02], ["move", 30, 1, 0.03], ["up", 30, 0, 0.01]], [], { usual: 0.5, strokes: 9 }],
  "a light landing that presses on starts where the pen landed": [
    [["down", 10, 1, 0.004], ["move", 20, 1, 0.4, 60], ["move", 30, 1, 0.4], ["up", 30, 0, 0]], [[10, 20, 30]]],
  "leaving for the next letter while the old pressure is still reported: no strand": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.58], ["move", 30, 1, 0.58], ["move", 48, 1, 0.07], ["move", 66, 1, 0.07], ["move", 84, 1, 0.07], ["up", 84, 0, 0.07]], [[10, 20, 30, 41.5]]],
  "the same with a pen that reports low pressures": [
    [["down", 10, 1, 0.1], ["move", 20, 1, 0.116], ["move", 30, 1, 0.116], ["move", 48, 1, 0.014], ["move", 66, 1, 0.014], ["move", 84, 1, 0.014], ["up", 84, 0, 0.014]], [[10, 20, 30, 41.5]]],
  "in the air, but still reporting more than half of the pressure: no strand": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.58], ["move", 30, 1, 0.58], ["move", 40, 1, 0.3], ["move", 58, 1, 0.3], ["move", 76, 1, 0.3], ["up", 76, 0, 0.3]], [[10, 20, 30, 40]]],
  "turning back for the next letter while lifting: the line ends at the turn": [
    [["down", 10, 1, 0.261], ["move", 22, 1, 0.508, 11], ["move", 34, 1, 0.535, 11], ["move", 33, 1, 0.5, 11], ["move", 27, 1, 0.258, 11], ["move", 20, 1, 0.258, 11], ["move", 12, 1, 0.258, 11], ["up", 12, 0, 0.258]], [[10, 22, 34, 33]]],
  "turning back and writing on: nothing is lost": [
    [["down", 10, 1, 0.3], ["move", 22, 1, 0.5, 11], ["move", 34, 1, 0.53, 11], ["move", 28, 1, 0.4, 11], ["move", 22, 1, 0.4, 11], ["move", 16, 1, 0.42, 11], ["move", 12, 1, 0.45, 11], ["move", 8, 1, 0.47, 11], ["up", 8, 0, 0]], [[10, 22, 34, 28, 22, 16, 12, 8]]],
  "a letter that ends in a flick sideways keeps it": [
    [["down", 10, 1, 0.3], ["move", 22, 1, 0.5, 11], ["move", 34, 1, 0.53, 11], ["move", 33, 1, 0.4, 11, 91], ["move", 31, 1, 0.35, 11, 84], ["up", 31, 0, 0, 5, 84]], [[10, 22, 34, 33, 31]]],
  "a light join inside a cursive word stays": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.6], ["move", 30, 1, 0.2], ["move", 40, 1, 0.2], ["move", 50, 1, 0.5], ["up", 50, 0, 0]], [[10, 20, 30, 40, 50]]],
  "writing on lightly stays": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.6], ["move", 30, 1, 0.2], ["move", 40, 1, 0.2, 40], ["move", 50, 1, 0.2, 30], ["move", 60, 1, 0.2], ["up", 60, 0, 0]], [[10, 20, 30, 40, 50, 60]]],
  "turning away towards the next letter leaves no hook": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.58], ["move", 30, 1, 0.58], ["move", 18, 1, 0.07], ["move", 6, 1, 0.07], ["up", 6, 0, 0]], [[10, 20, 30]]],
  "a word written lightly from the start": [
    [["down", 10, 1, 0.12], ["move", 20, 1, 0.14], ["move", 30, 1, 0.13], ["up", 30, 0, 0]], [[10, 20, 30]]],
  "a stroke still open while the pen floats above the glass adds nothing": [
    [["down", 10, 1, 0.5], ["move", 20, 1, 0.5], ["move", 40, 1, 0.003], ["move", 60, 1, 0.004, 40], ["move", 80, 1, 0.003, 40], ["move", 100, 1, 0.003, 40]], [[10, 20]]],
  "a light touch that rests, then presses, starts where it presses": [
    [["down", 10, 1, 0.004], ["move", 50, 1, 0.4, 400], ["move", 60, 1, 0.4], ["up", 60, 0, 0]], [[50, 60]]],
  "a deliberate dot": [
    [["down", 10, 1, 0.537], ["up", 10, 0, 0.388, 52]], [[10]]],
  "a quick hook at the start keeps its turn": [
    [["down", 10, 1, 0.3], ["move", 22, 1, 0.3, 45], ["move", 14, 1, 0.3, 11], ["up", 14, 0, 0]], [[10, 22, 14]]],
  "a spike in the first milliseconds is dropped": [
    [["down", 10, 1, 0.3], ["move", 40, 1, 0.3, 3], ["move", 12, 1, 0.3, 3], ["move", 16, 1, 0.3], ["up", 16, 0, 0]], [[10, 12, 16]]],
  "hover only, side button held": [
    [["move", 10, 0, 0], ["down", 20, 2, 0], ["move", 30, 2, 0], ["move", 40, 2, 0, 100], ["up", 40, 0, 0]], []],
  "lost pointerup: hovering adds nothing and ends the stroke": [
    [["down", 10, 1, 0.3], ["move", 20, 1, 0.3], ["move", 80, 0, 0], ["move", 90, 0, 0, 100]], [[10, 20]]],
  "pressure arrives after pointerdown": [
    [["down", 10, 1, 0], ["move", 20, 1, 0.3], ["move", 30, 1, 0.3], ["up", 30, 0, 0]], [[20, 30]]],
  "lift and land without pointerup: two strokes, no joining line": [
    [["down", 10, 1, 0.3], ["move", 20, 1, 0.3], ["move", 50, 0, 0], ["down", 90, 1, 0.3], ["move", 95, 1, 0.3], ["up", 95, 0, 0]], [[10, 20], [90, 95]]],
  "a long hover without pointerup, then contact: two strokes, no joining line": [
    [["down", 10, 1, 0.3], ["move", 20, 1, 0.3], ["move", 50, 1, 0], ["move", 70, 1, 0, 100], ["move", 90, 1, 0.3], ["move", 95, 1, 0.3], ["up", 95, 0, 0]], [[10, 20], [90, 95]]],
};

for (const [name, [steps, want, penHand]] of Object.entries(CASES)) {
  test(`pen: ${name}`, () => {
    for (const raw of [true, false]) assert.deepEqual(play(steps, { raw, penHand }), want, `raw updates: ${raw}`);
  });
}

test("pen: ink that was shown is never taken back", () => {
  for (const [name, [steps, , penHand]] of Object.entries(CASES)) {
    if (name.startsWith("a spike")) continue; // a sensor glitch, gone after 20 ms
    for (const raw of [true, false]) {
      const frames = [];
      play(steps, { raw, penHand, frames });
      for (const [ink, stroke] of frames) assert.deepEqual(ink, stroke.slice(0, ink.length), name);
    }
  }
});

test("pen: how light counts as hovering follows the hand, not the brand of pen", () => {
  const touch = (pressure) => [["down", 10, 1, pressure], ["move", 20, 1, pressure], ["up", 20, 0, 0]];
  for (const raw of [true, false]) {
    assert.deepEqual(play(touch(0.03), { raw, penHand: { usual: 0.15, strokes: 9 } }), [[10, 20]]);
    assert.deepEqual(play(touch(0.03), { raw, penHand: { usual: 0.55, strokes: 9 } }), []);
    assert.deepEqual(play(touch(0.004), { raw }), []);
  }
});

test("pen: a pause in a cursive word is not a shape", () => {
  const word = [10, 20, 30, 40, 50, 60, 70];
  const steps = [["down", 10, 1, 0.3], ...word.slice(1).map((x) => ["move", x, 1, 0.3]), ["rest", 70, 1, 0.3, 400]];
  const [line] = play([...steps, ["move", 74, 1, 0.3], ["up", 74, 0, 0]], { shapeSnap: true });
  assert.equal(line.length, 17, "held, then lifted: a straight line");
  const written = play([...steps, ["move", 74, 1, 0.3], ["move", 100, 1, 0.3], ["rest", 100, 1, 0.3, 400], ["move", 110, 1, 0.3], ["up", 110, 0, 0]], { shapeSnap: true });
  assert.deepEqual(written, [[...word, 100, 110]], "held, then written on: the whole word");
});

test("pen: no tool follows a pen that is already in the air", () => {
  const steps = [["down", 10, 1, 0.5], ["move", 20, 1, 0.58], ["move", 30, 1, 0.58], ["move", 48, 1, 0.07], ["move", 66, 1, 0.07], ["up", 66, 0, 0.07]];
  assert.equal(Math.max(...play(steps, { tool: "eraser" })), 30);
  assert.deepEqual(play(steps, { tool: "lasso" }), [[10, 20, 30]]);
  assert.deepEqual(play(steps, { tool: "highlighter" }), [[10, 20, 30, 41.5]]);
});

test("pen: a hovering eraser erases nothing", () => {
  for (const raw of [true, false]) {
    assert.deepEqual(play([["down", 10, 1, 0.3], ["move", 50, 0, 0], ["move", 90, 0, 0, 100]], { raw, tool: "eraser" }), [10]);
  }
});

test("what lies over the page takes up only the area it covers", () => {
  const code = ["livePen", "overlayArea"].map(grab).join("\n");
  const area = (state) => new Function("state", "canvas", ...Object.keys(ink), `${code}\nreturn overlayArea(state.selection);`)(
    { scale: 1, remoteLive: new Map(), ...state }, { width: 1240, height: 1754 }, ...Object.values(ink));
  const covers = (a, left, top, right, bottom) => a.x <= left && a.y <= top && a.x + a.w >= right && a.y + a.h >= bottom && a.w * a.h < 4 * (right - left) * (bottom - top);
  assert.equal(area({}), null);
  assert.equal(area({ stroke: { size: 4, points: [[100, 100, 0.5], [200, 200, 0.5]] } }), null, "pen ink has its own way to the screen");
  assert.ok(covers(area({ stroke: { size: 36, alpha: 0.48, points: [[100, 300, 0.5], [500, 300, 0.5]] } }), 82, 282, 518, 318), "highlighter");
  assert.ok(covers(area({ lassoPath: [[100, 100], [300, 120], [200, 300]] }), 100, 100, 300, 300), "lasso");
  const bounds = { minX: 100, minY: 100, maxX: 300, maxY: 200 };
  assert.ok(covers(area({ selection: { bounds, drag: null } }), 99, 99, 301, 201), "selection");
  assert.ok(covers(area({ selection: { bounds, drag: { dx: 400, dy: 50 } } }), 499, 149, 701, 251), "selection while it is dragged");
  assert.ok(covers(area({ remoteLive: new Map([["other", { stroke: { size: 4, points: [[600, 600, 0.5], [640, 640, 0.5]] } }]]) }), 598, 598, 655, 655), "another device's pen, with the dot at its tip");
});
