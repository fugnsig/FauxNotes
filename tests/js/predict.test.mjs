// Telling when the pen leaves the paper (predict.js).
import test from "node:test";
import assert from "node:assert/strict";
import { PenLift } from "../../static/js/predict.js";

/** Feed pressures (in thousandths, every `every` ms) to a PenLift; returns how many samples reached the paper and how many are held. */
function lift(pressures, every = 11.1, scale = 1) {
  const pen = new PenLift();
  const samples = pressures.map((p, i) => ({ timeStamp: 5000 + i * every, pressure: (p / 1000) * scale }));
  pen.start(samples[0]);
  const paper = [samples[0], ...samples.slice(1).flatMap((s) => pen.add(s))];
  assert.deepEqual([...paper, ...pen.held], samples, "each sample once, in order");
  return [paper.length, pen.held.length];
}

test("pen lift: the trip to the next letter is held back, whatever pressures the pen reports", () => {
  const recorded = [[[412, 560, 583, 68, 68, 68], 3], [[430, 579, 229, 229, 229], 3], [[390, 586, 114], 1], [[500, 510, 480, 330, 190, 60], 2],
    [[261, 508, 535, 500, 258, 258, 258], 2], [[603, 507, 288, 288], 1], [[537, 484, 320, 320, 320], 2]];
  for (const [pressures, air] of recorded) {
    for (const scale of [1, 0.2]) assert.deepEqual(lift(pressures, 11.1, scale), [pressures.length - air, air], `${pressures} x ${scale}`);
  }
  assert.deepEqual(lift([412, 560, 583, 583, 583, 583, 68, 68, 68, 68, 68, 68], 4.2), [6, 6], "a faster pen");
});

test("pen lift: writing is never held back for good", () => {
  assert.deepEqual(lift([500, 600, 200, 200, 210, 480, 500]), [7, 0], "a light join inside a word");
  assert.deepEqual(lift([500, 600, 200, 200, 210, 200, 190, 200, 205, 200]), [10, 0], "writing on lightly");
  assert.deepEqual(lift([500, 600, 200, 200, 210, 200, 190, 200, 205, 200, 40, 40]), [10, 2], "and then leaving");
  assert.deepEqual(lift(Array.from({ length: 40 }, (_, i) => 600 - i * 8)), [40, 0], "slowly getting lighter");
  assert.deepEqual(lift(Array(20).fill(1000)), [20, 0], "a pen without real pressure");
});

test("pen lift: ink after a turn waits until the pen turns out to write on", () => {
  /** How many samples may be drawn with each one that comes in. */
  const drawn = (path) => {
    const pen = new PenLift();
    const samples = path.map(([clientX, clientY, p], i) => ({ timeStamp: 5000 + i * 11.1, pressure: p / 1000, clientX, clientY }));
    pen.start(samples[0]);
    return samples.slice(1).map((s) => pen.ink(pen.add(s)).length);
  };
  const s = [[30, 0, 400], [20, 4, 520], [28, 12, 560], [34, 22, 570], [26, 32, 560], [18, 34, 550]];
  assert.deepEqual(drawn([...s, [24, 26, 380], [32, 18, 370], [40, 10, 360]]), [1, 1, 1, 1, 1, 0, 0, 0], "off to the next letter");
  assert.deepEqual(drawn([...s, [24, 26, 480], [32, 18, 470], [40, 10, 560]]), [1, 1, 1, 1, 1, 0, 0, 3], "pressing on");
  assert.deepEqual(drawn([...s, [22, 30, 440], [26, 26, 430], [30, 22, 440], [33, 19, 430]]), [1, 1, 1, 1, 1, 0, 0, 0, 4], "writing on more lightly: 40 ms");
  assert.deepEqual(drawn([...s, [10, 36, 480], [2, 38, 470]]), [1, 1, 1, 1, 1, 1, 1], "no turn, no wait");
});

test("pen lift: a line ends where the pen turned back for the next letter, but letters keep their strokes", () => {
  const ends = (path) => {
    const pen = new PenLift();
    const samples = path.map(([clientX, clientY, p], i) => ({ timeStamp: 5000 + i * 11.1, pressure: p / 1000, clientX, clientY }));
    pen.start(samples[0]);
    for (const s of samples.slice(1)) pen.add(s);
    return samples.indexOf(pen.turnedAt());
  };
  const s = [[30, 0, 400], [20, 4, 520], [28, 12, 560], [34, 22, 570], [26, 32, 560], [18, 34, 550]];
  assert.equal(ends([...s, [24, 26, 380], [32, 18, 380], [40, 10, 380]]), 5, "off to the next letter after an s");
  assert.equal(ends([...s, [24, 26, 540], [32, 18, 530], [40, 10, 380]]), -1, "still writing after the turn");
  assert.equal(ends([...s, [10, 36, 380], [2, 38, 380]]), -1, "no turn");
  const a = [[30, 0, 400], [20, 6, 520], [16, 16, 560], [24, 20, 570], [30, 10, 560], [31, 1, 550]];
  assert.equal(ends([...a, [31, 10, 480], [32, 19, 400], [33, 24, 200]]), -1, "the stem of an a");
});
