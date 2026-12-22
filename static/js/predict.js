// Whether the pen is writing or about to leave the paper.

const FORCE_MS = 250; // half of the force a pen wrote with is forgotten after this long
const FIRM = 0.93; // from this share of that force on, it still writes as firmly as before
const LEAVING = 0.45; // under this share of it, the pen may be leaving the paper
const LEAVING_MS = 60; // a pen that leaves is gone after this long; otherwise it writes on, lightly
const TURN_MS = 40; // a stroke of a letter keeps its force for longer than this after a turn
const TRAIL = 64; // samples to look back on when the pen has lifted

const gap = (a, b) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
const way = (samples) => samples.reduce((sum, s, i) => (i ? sum + gap(samples[i - 1], s) : 0), 0);

/**
 * Tells writing from the pen's way to the next letter. A pen goes light as it lifts, and is often in the air
 * already while touches are still reported: taken for writing, those are strands between the letters. Force is only
 * compared with the same stroke's, as every pen reports it differently. Samples are pointer events.
 */
export class PenLift {
  constructor() {
    this.held = []; // samples that count only if the pen turns out to be still on the paper
  }

  /** The pen landed. */
  start(sample) {
    this.held = [];
    this.waiting = []; // samples on the paper that leave no ink yet: see ink()
    this.trail = [sample];
    this.force = sample.pressure;
    this.firm = sample; // the last one pressed as firmly as the writing before it
  }

  /** The samples that are on the paper, now that `sample` came in: none, just this one, or held ones too. */
  add(sample) {
    const { held, trail } = this;
    const { pressure, timeStamp } = sample;
    const last = trail[trail.length - 1];
    trail.push(sample);
    if (trail.length > TRAIL) trail.shift();
    this.force = Math.max(this.force * 0.5 ** ((timeStamp - last.timeStamp) / FORCE_MS), pressure);
    if (pressure >= this.force * FIRM) this.firm = sample;
    const limit = this.force * LEAVING;
    const light = pressure < limit;
    // In the air, pens go on reporting the last force they measured; on paper it never stands still for long.
    if (light || (pressure === last.pressure && this.firm !== sample)) {
      // How far along the way to the first light sample the pen passed the limit.
      if (!held.length) this.end = light ? { pressure: limit, share: (last.pressure - limit) / (last.pressure - pressure) } : null;
      held.push(sample);
      if (timeStamp - held[0].timeStamp < LEAVING_MS) return [];
      this.force = pressure;
      this.firm = sample;
    } else held.push(sample);
    return held.splice(0);
  }

  /**
   * Of samples that are on the paper, those to draw now. The ones after a turn wait until the pen turns out to write
   * on: ink that was shown must never go away again, as a line that shrinks back looks like elastic.
   */
  ink(samples) {
    const { waiting } = this;
    waiting.push(...samples);
    const turn = this.turnedAt(0)?.timeStamp ?? Infinity;
    return waiting.splice(0, waiting.filter((s) => s.timeStamp <= turn).length);
  }

  /**
   * If the pen lifted now: the sample its line should end at, if its force gave way as soon as it had turned back
   * there: what followed was its way to the next letter. Else null. `turn`: the cosine of the least turn that counts.
   */
  turnedAt(turn = -0.5) {
    const { trail, firm, held } = this;
    const last = trail[trail.length - 1];
    if (firm === last || (held[0] ?? last).timeStamp - firm.timeStamp > TURN_MS) return null;
    const from = trail.filter((s) => s.timeStamp <= firm.timeStamp - 20 && gap(s, firm) >= 1.5).pop();
    if (!from) return null;
    const [ax, ay, bx, by] = [firm.clientX - from.clientX, firm.clientY - from.clientY, last.clientX - firm.clientX, last.clientY - firm.clientY];
    const back = ax * bx + ay * by < turn * Math.hypot(ax, ay) * Math.hypot(bx, by);
    // Letters are written downwards, and the way to the next one is shorter than they are: an "a" keeps its stem.
    const at = trail.indexOf(firm);
    return back && by <= Math.abs(bx) / 2 && way(trail.slice(at)) < way(trail.slice(0, at + 1)) ? firm : null;
  }
}
