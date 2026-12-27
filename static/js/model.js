// The note being edited: pages of strokes, undo/redo, and which pages
// changed since the last save. No DOM access, so it can be tested in Node.

import { cleanStroke, makeStrokeId, splitStrokeByCircle, strokeBounds, strokeHitsCircle, translateStroke, BACKGROUNDS, normalizeHex } from "./ink.js";

export const MAX_PAGES = 300;
export const MAX_STROKES_PER_PAGE = 20000;
const MAX_HISTORY = 200;

export class NoteModel {
  constructor({ id, title = "", background = "lined", landscape = false, paper = "#ffffff", folder = "", pinned = false, revision = 0, pages = [] } = {}) {
    this.id = id;
    this.title = title;
    this.background = BACKGROUNDS.includes(background) ? background : "lined";
    this.landscape = landscape === true;
    this.paper = normalizeHex(paper) || "#ffffff";
    this.folder = typeof folder === "string" ? folder.slice(0, 60) : "";
    this.pinned = Boolean(pinned);
    this.revision = revision;
    this.pages = (pages.length ? pages : [{ strokes: [] }]).map((p) => ({
      strokes: Array.isArray(p.strokes) ? p.strokes.filter(isUsableStroke) : [],
    }));
    this.history = this.pages.map(() => ({ undo: [], redo: [] }));
    this._pageChange = this.pages.map(() => 0);
    this._metaChange = 0;
    this.dirtyPages = new Set();
    this.metaDirty = false;
    this.changeCounter = 0;
    this.deletedIds = new Set();
    this._pageDeleted = 0; // changeCounter at the last page delete the PC hasn't saved yet
  }

  get pageCount() {
    return this.pages.length;
  }

  _snapshot(i) {
    const h = this.history[i];
    h.undo.push(this.pages[i].strokes.slice());
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    h.redo.length = 0;
  }

  _touch(i) {
    this.changeCounter++;
    this._pageChange[i] = this.changeCounter;
    this.dirtyPages.add(i);
  }

  addStroke(i, stroke) {
    this._check(i);
    if (!isUsableStroke(stroke)) return false;
    if (this.pages[i].strokes.length >= MAX_STROKES_PER_PAGE) return false;
    const withId = stroke.id ? stroke : { ...stroke, id: makeStrokeId() };
    this._snapshot(i);
    this.pages[i].strokes.push(withId);
    if (withId.id) this.deletedIds.delete(withId.id);
    this._touch(i);
    return true;
  }

  /**
   * Erase strokes touched by the eraser circle.
   * - `mode: "precision"` splits strokes cleanly around the circle (vector partial eraser).
   * - `mode: "stroke"` removes any whole stroke the circle touches.
   * Returns the number of strokes modified or removed.
   */
  eraseAt(i, x, y, r, { snapshot = true, mode = "stroke" } = {}) {
    this._check(i);
    const strokes = this.pages[i].strokes;
    if (mode === "precision") {
      const next = [];
      const dropped = [];
      let changed = 0;
      for (const s of strokes) {
        const parts = splitStrokeByCircle(s, x, y, r);
        if (parts === null) {
          next.push(s);
        } else {
          changed++;
          dropped.push(s);
          for (const part of parts) {
            if (next.length < MAX_STROKES_PER_PAGE) next.push(part);
          }
        }
      }
      if (changed) {
        if (snapshot) this._snapshot(i);
        this.pages[i].strokes = next;
        for (const s of dropped) if (s.id) this.deletedIds.add(s.id);
        this._touch(i);
      }
      return changed;
    }
    const keep = [];
    const dropped = [];
    for (const s of strokes) {
      if (strokeHitsCircle(s, x, y, r)) dropped.push(s);
      else keep.push(s);
    }
    const removed = dropped.length;
    if (removed) {
      if (snapshot) this._snapshot(i);
      this.pages[i].strokes = keep;
      for (const s of dropped) if (s.id) this.deletedIds.add(s.id);
      this._touch(i);
    }
    return removed;
  }

  /**
   * High-FPS batched eraser: applies an array of `[x, y]` circles in a single
   * pass over the page's strokes with an upfront path-wide bounding-box reject.
   */
  eraseAlongPath(i, points, r, { snapshot = false, mode = "stroke" } = {}) {
    this._check(i);
    if (!Array.isArray(points) || !points.length) return 0;
    if (points.length === 1) {
      return this.eraseAt(i, points[0][0], points[0][1], r, { snapshot, mode });
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of points) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const strokes = this.pages[i].strokes;
    const next = [];
    const dropped = [];
    let changed = 0;

    for (const s of strokes) {
      const pad = r + (Number.isFinite(s.size) ? s.size : 4) * 1.5;
      const b = s._bounds || (s._bounds = strokeBounds(s));
      if (b.maxX < minX - pad || b.minX > maxX + pad || b.maxY < minY - pad || b.minY > maxY + pad) {
        next.push(s);
        continue;
      }
      if (mode === "precision") {
        let cur = [s];
        let hit = false;
        for (const [px, py] of points) {
          if (!cur.length) break;
          let stepNext = null;
          for (let k = 0; k < cur.length; k++) {
            const parts = splitStrokeByCircle(cur[k], px, py, r);
            if (parts !== null) {
              if (!stepNext) stepNext = cur.slice(0, k);
              for (const part of parts) stepNext.push(part);
              hit = true;
            } else if (stepNext) {
              stepNext.push(cur[k]);
            }
          }
          if (stepNext) cur = stepNext;
        }
        if (!hit) {
          next.push(s);
        } else {
          changed++;
          dropped.push(s);
          for (const part of cur) {
            if (next.length < MAX_STROKES_PER_PAGE) next.push(part);
          }
        }
      } else {
        let hit = false;
        for (const [px, py] of points) {
          if (strokeHitsCircle(s, px, py, r)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          changed++;
          dropped.push(s);
        } else {
          next.push(s);
        }
      }
    }

    if (changed) {
      if (snapshot) this._snapshot(i);
      this.pages[i].strokes = next;
      for (const s of dropped) if (s.id) this.deletedIds.add(s.id);
      this._touch(i);
    }
    return changed;
  }

  /** Start an erase gesture: one undo step for the whole gesture. */
  beginErase(i) {
    this._check(i);
    this._snapshot(i);
  }

  /** Finish an erase gesture; drop the undo step if nothing was erased. */
  endErase(i) {
    const h = this.history[i];
    const top = h.undo[h.undo.length - 1];
    if (top && top.length === this.pages[i].strokes.length && top.every((s, k) => s === this.pages[i].strokes[k])) {
      h.undo.pop();
    }
  }

  canUndo(i) {
    return this.history[i].undo.length > 0;
  }

  canRedo(i) {
    return this.history[i].redo.length > 0;
  }

  /** True if something was undone, or `{ page }` (the page to show) if that brought a deleted page back. */
  undo(i) {
    this._check(i);
    const h = this.history[i];
    if (!h.undo.length) return false;
    const next = h.undo.pop();
    if (next.deletedPage) {
      const page = this._insertPage(next.at, next.deletedPage, next.history);
      if (page >= 0) return { page };
      h.undo.push(next); // the note is full: keep the page until there is room
      return false;
    }
    if (!Array.isArray(next)) {
      h.redo.push({ paper: this.paper });
      this.paper = next.paper;
      this._allPagesChanged();
      return true;
    }
    const prev = this.pages[i].strokes;
    h.redo.push(prev);
    this.pages[i].strokes = next;
    this._trackDiffIds(prev, next);
    this._touch(i);
    return true;
  }

  redo(i) {
    this._check(i);
    const h = this.history[i];
    if (!h.redo.length) return false;
    const next = h.redo.pop();
    if (!Array.isArray(next)) {
      h.undo.push({ paper: this.paper });
      this.paper = next.paper;
      this._allPagesChanged();
      return true;
    }
    const prev = this.pages[i].strokes;
    h.undo.push(prev);
    this.pages[i].strokes = next;
    this._trackDiffIds(prev, next);
    this._touch(i);
    return true;
  }

  _trackDiffIds(prev, next) {
    const nextIds = new Set();
    for (const s of next) {
      if (s.id) {
        nextIds.add(s.id);
        this.deletedIds.delete(s.id);
      }
    }
    for (const s of prev) {
      if (s.id && !nextIds.has(s.id)) this.deletedIds.add(s.id);
    }
  }

  clearPage(i) {
    this._check(i);
    if (!this.pages[i].strokes.length) return false;
    this._snapshot(i);
    for (const s of this.pages[i].strokes) if (s.id) this.deletedIds.add(s.id);
    this.pages[i].strokes = [];
    this._touch(i);
    return true;
  }

  /** Insert a blank page after `i`. Returns the new page's index. */
  addPage(after) {
    return this._insertPage(after + 1, { strokes: [] }, { undo: [], redo: [] });
  }

  _insertPage(index, page, history) {
    if (this.pages.length >= MAX_PAGES) return -1;
    const at = Math.min(Math.max(index, 0), this.pages.length);
    this.pages.splice(at, 0, page);
    this.history.splice(at, 0, history);
    this._pageChange.splice(at, 0, 0);
    this.changeCounter++;
    for (let k = at; k < this.pages.length; k++) {
      this._pageChange[k] = this.changeCounter;
      this.dirtyPages.add(k);
    }
    return at;
  }

  /** Delete page `i`. Undo on the page that takes its place brings it back. */
  deletePage(i) {
    this._check(i);
    if (this.pages.length === 1) return this.clearPage(0);
    const [deletedPage] = this.pages.splice(i, 1);
    const [history] = this.history.splice(i, 1);
    const h = this.history[Math.min(i, this.pages.length - 1)];
    h.undo.push({ deletedPage, history, at: i });
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    this._pageChange.splice(i, 1);
    this.changeCounter++;
    const shifted = new Set();
    for (const d of this.dirtyPages) if (d < i) shifted.add(d);
    for (let k = i; k < this.pages.length; k++) {
      this._pageChange[k] = this.changeCounter;
      shifted.add(k);
    }
    this.dirtyPages = shifted;
    this._pageDeleted = this.changeCounter;
    this._metaChange = this.changeCounter;
    this.metaDirty = true;
    return true;
  }

  /** Reorder page `from` to index `to`. Returns true if moved. */
  movePage(from, to) {
    this._check(from);
    this._check(to);
    if (from === to) return false;
    const [page] = this.pages.splice(from, 1);
    const [hist] = this.history.splice(from, 1);
    const [chg] = this._pageChange.splice(from, 1);
    this.pages.splice(to, 0, page);
    this.history.splice(to, 0, hist);
    this._pageChange.splice(to, 0, chg);
    this.changeCounter++;
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    for (let k = lo; k <= hi; k++) {
      this._pageChange[k] = this.changeCounter;
      this.dirtyPages.add(k);
    }
    this._metaChange = this.changeCounter;
    this.metaDirty = true;
    return true;
  }

  /** Translate a set of selected stroke indexes on page `i` by (dx, dy). */
  moveStrokes(i, indices, dx, dy) {
    this._check(i);
    const set = new Set(indices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.pages[i].strokes.length));
    if (!set.size || (!dx && !dy)) return false;
    this._snapshot(i);
    this.pages[i].strokes = this.pages[i].strokes.map((s, idx) => (set.has(idx) ? translateStroke(s, dx, dy) : s));
    this._touch(i);
    return true;
  }

  /** Change the colour of selected strokes on page `i`. */
  recolorStrokes(i, indices, color) {
    this._check(i);
    if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(color)) return false;
    const set = new Set(indices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.pages[i].strokes.length));
    if (!set.size) return false;
    this._snapshot(i);
    this.pages[i].strokes = this.pages[i].strokes.map((s, idx) => (set.has(idx) ? { ...cleanStroke(s), color } : s));
    this._touch(i);
    return true;
  }

  /** Duplicate selected strokes offset by (dx, dy). Returns new stroke indexes. */
  duplicateStrokes(i, indices, dx = 28, dy = 28) {
    this._check(i);
    const valid = [...new Set(indices)].filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.pages[i].strokes.length).sort((a, b) => a - b);
    if (!valid.length) return [];
    const room = MAX_STROKES_PER_PAGE - this.pages[i].strokes.length;
    if (room <= 0) return [];
    const take = valid.slice(0, room);
    this._snapshot(i);
    const base = this.pages[i].strokes.length;
    const copies = take.map((idx) => ({ ...translateStroke(this.pages[i].strokes[idx], dx, dy), id: makeStrokeId() }));
    this.pages[i].strokes.push(...copies);
    this._touch(i);
    return copies.map((_, k) => base + k);
  }

  /** Delete selected strokes on page `i`. */
  deleteStrokes(i, indices) {
    this._check(i);
    const set = new Set(indices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < this.pages[i].strokes.length));
    if (!set.size) return false;
    this._snapshot(i);
    for (const idx of set) {
      const s = this.pages[i].strokes[idx];
      if (s && s.id) this.deletedIds.add(s.id);
    }
    this.pages[i].strokes = this.pages[i].strokes.filter((_, idx) => !set.has(idx));
    this._touch(i);
    return true;
  }

  setTitle(title) {
    const t = String(title).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
    if (t === this.title) return;
    this.title = t;
    this.changeCounter++;
    this._metaChange = this.changeCounter;
    this.metaDirty = true;
  }

  setFolder(folder) {
    const f = cleanFolderPath(folder);
    if (f === this.folder) return;
    this.folder = f;
    this.changeCounter++;
    this._metaChange = this.changeCounter;
    this.metaDirty = true;
  }

  setPinned(pinned) {
    const p = Boolean(pinned);
    if (p === this.pinned) return;
    this.pinned = p;
    this.changeCounter++;
    this._metaChange = this.changeCounter;
    this.metaDirty = true;
  }

  setBackground(bg) {
    if (!BACKGROUNDS.includes(bg) || bg === this.background) return;
    this.background = bg;
    this._allPagesChanged();
  }

  /** Change the paper colour; with page index `i`, Undo on that page brings the old colour back. */
  setPaper(hex, i) {
    const paper = normalizeHex(hex);
    if (!paper || paper === this.paper) return;
    if (Number.isInteger(i)) {
      this._check(i);
      // Paper changes share the page's undo list with stroke snapshots (arrays).
      const h = this.history[i];
      h.undo.push({ paper: this.paper });
      if (h.undo.length > MAX_HISTORY) h.undo.shift();
      h.redo.length = 0;
    }
    this.paper = paper;
    this._allPagesChanged();
  }

  /** Switch the whole note between portrait and landscape; ink keeps its coordinates. */
  setLandscape(on) {
    if (Boolean(on) === this.landscape) return;
    this.landscape = Boolean(on);
    this._allPagesChanged();
  }

  _allPagesChanged() {
    this.changeCounter++;
    this._metaChange = this.changeCounter;
    for (let k = 0; k < this.pages.length; k++) {
      this._pageChange[k] = this.changeCounter;
      this.dirtyPages.add(k);
    }
  }

  hasUnsaved() {
    return this.dirtyPages.size > 0 || this.metaDirty;
  }

  /** Everything needed to save, except page images (added by the caller). */
  toPayload() {
    return {
      title: this.title,
      background: this.background,
      landscape: this.landscape,
      paper: this.paper,
      folder: this.folder,
      pinned: this.pinned,
      revision: this.revision,
      page_deleted: this._pageDeleted > 0, // so the PC keeps the page in its trash
      pages: this.pages.map((p) => ({ strokes: p.strokes.map(cleanStroke) })),
    };
  }

  /** Mark a save as done. Pages changed while it was in flight stay dirty. */
  markSaved(savedPages, savedCounter, revision) {
    this.revision = revision;
    if (this._pageDeleted <= savedCounter) this._pageDeleted = 0;
    if (this.changeCounter === savedCounter) {
      this.dirtyPages.clear();
      this.metaDirty = false;
      this.deletedIds.clear();
    } else {
      for (const p of savedPages) {
        if (p < this._pageChange.length && this._pageChange[p] <= savedCounter) {
          this.dirtyPages.delete(p);
        }
      }
      if (this._metaChange <= savedCounter) {
        this.metaDirty = false;
      }
    }
  }

  /**
   * Apply a single stroke received live from another device without wiping
   * local undo history or marking the note dirty.
   */
  applyRemoteStroke(pageIdx, stroke) {
    if (!Number.isInteger(pageIdx) || pageIdx < 0 || pageIdx >= MAX_PAGES) return false;
    if (!isUsableStroke(stroke)) return false;
    while (this.pages.length <= pageIdx) {
      this.pages.push({ strokes: [] });
      this.history.push({ undo: [], redo: [] });
      this._pageChange.push(0);
    }
    const list = this.pages[pageIdx].strokes;
    if (stroke.id) {
      if (this.deletedIds.has(stroke.id)) return false;
      const existing = list.findIndex((s) => s.id === stroke.id);
      if (existing >= 0) {
        list[existing] = stroke;
        return true;
      }
    }
    if (list.length >= MAX_STROKES_PER_PAGE) return false;
    list.push(stroke);
    return true;
  }

  /**
   * Merge a remote note snapshot in-place, preserving local undo history and
   * combining concurrent stroke edits by stroke ID without conflict banners.
   */
  mergeRemote({ title, background, landscape, paper, folder, pinned, revision, pages } = {}) {
    const remotePages = (Array.isArray(pages) && pages.length ? pages : [{ strokes: [] }]).map((p) =>
      Array.isArray(p?.strokes) ? p.strokes.filter(isUsableStroke) : [],
    );
    const hadLocal = this.hasUnsaved();
    const prevCount = this.pages.length;

    if (!this.metaDirty) {
      if (typeof title === "string") this.title = title;
      if (BACKGROUNDS.includes(background)) this.background = background;
      if (typeof landscape === "boolean") this.landscape = landscape;
      if (normalizeHex(paper)) this.paper = normalizeHex(paper);
      if (typeof folder === "string") this.folder = cleanFolderPath(folder);
      if (typeof pinned === "boolean") this.pinned = pinned;
    }

    if (!hadLocal) {
      // Clean fast-forward: update pages in-place so undo stacks survive.
      while (this.pages.length < remotePages.length) {
        this.pages.push({ strokes: [] });
        this.history.push({ undo: [], redo: [] });
        this._pageChange.push(0);
      }
      if (this.pages.length > remotePages.length) {
        this.pages.length = remotePages.length;
        this.history.length = remotePages.length;
        this._pageChange.length = remotePages.length;
      }
      for (let i = 0; i < remotePages.length; i++) {
        this.pages[i].strokes = remotePages[i];
      }
      if (Number.isInteger(revision) && revision >= this.revision) this.revision = revision;
      return { merged: true, hadLocal: false, pageCountChanged: this.pages.length !== prevCount };
    }

    // Concurrent edits: merge strokes per page using stroke IDs + deletion tombstones.
    const targetCount = Math.min(MAX_PAGES, Math.max(this.pages.length, remotePages.length));
    while (this.pages.length < targetCount) {
      this.pages.push({ strokes: [] });
      this.history.push({ undo: [], redo: [] });
      this._pageChange.push(0);
    }

    for (let i = 0; i < targetCount; i++) {
      const rStrokes = remotePages[i] || [];
      const lStrokes = this.pages[i].strokes;
      if (!this.dirtyPages.has(i) && i < remotePages.length) {
        this.pages[i].strokes = rStrokes;
        continue;
      }
      const merged = [];
      const seenIds = new Set();
      const seenKeys = new Set();
      for (const s of rStrokes) {
        if (s.id) {
          if (this.deletedIds.has(s.id) || seenIds.has(s.id)) continue;
          seenIds.add(s.id);
          merged.push(s);
        } else {
          const key = strokeKey(s);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            merged.push(s);
          }
        }
      }
      for (const s of lStrokes) {
        if (merged.length >= MAX_STROKES_PER_PAGE) break;
        if (s.id) {
          if (seenIds.has(s.id)) continue;
          seenIds.add(s.id);
          merged.push(s);
        } else {
          const key = strokeKey(s);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            merged.push(s);
          }
        }
      }
      this.pages[i].strokes = merged;
      this._touch(i);
    }
    if (Number.isInteger(revision) && revision >= this.revision) this.revision = revision;
    return { merged: true, hadLocal: true, pageCountChanged: this.pages.length !== prevCount };
  }

  /** Data for the on-tablet safety copy used when the PC can't be reached. */
  toBackup() {
    return { ...this.toPayload(), id: this.id, dirty: [...this.dirtyPages], deletedIds: [...this.deletedIds], savedAt: Date.now() };
  }

  static fromBackup(b) {
    const m = new NoteModel(b);
    // Keep erase tombstones, or a later merge brings erased strokes back.
    for (const id of Array.isArray(b.deletedIds) ? b.deletedIds : []) m.deletedIds.add(id);
    m.changeCounter++;
    m._metaChange = m.changeCounter;
    if (b.page_deleted) m._pageDeleted = m.changeCounter;
    for (let k = 0; k < m.pages.length; k++) {
      m._pageChange[k] = m.changeCounter;
      m.dirtyPages.add(k);
    }
    m.metaDirty = true;
    return m;
  }

  _check(i) {
    if (!Number.isInteger(i) || i < 0 || i >= this.pages.length) throw new RangeError(`no page ${i}`);
  }
}

function strokeKey(s) {
  const first = s.points[0] || [0, 0];
  const last = s.points[s.points.length - 1] || [0, 0];
  return `${s.color}|${s.size}|${s.alpha ?? 1}|${s.points.length}|${first[0]},${first[1]}|${last[0]},${last[1]}`;
}

/**
 * Build a model from an offline vault record. An unsynced draft has every page
 * marked unsaved, so mergeRemote with the PC's copy keeps both sides' strokes.
 */
export function modelFromDraft(rec) {
  const meta = rec.meta || {};
  const fields = {
    id: rec.id,
    title: meta.title === "Untitled note" ? "" : meta.title || "",
    background: meta.background || "lined",
    landscape: meta.landscape === true,
    paper: meta.paper || "#ffffff",
    folder: meta.folder || "",
    pinned: Boolean(meta.pinned),
    revision: meta.revision || 0,
    pages: rec.strokes?.pages || [{ strokes: [] }],
  };
  if (!(rec.dirty || rec.isLocalOnly)) return new NoteModel(fields);
  return NoteModel.fromBackup({ ...fields, deletedIds: rec.deletedIds });
}

/** Folder path such as "Work/Projects": "/" nests folders; blank parts are dropped (same as the PC). */
export function cleanFolderPath(value) {
  const parts = String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\\/g, "/").split("/");
  return parts.map((p) => p.trim()).filter(Boolean).join("/").slice(0, 120).replace(/[/ ]+$/, "");
}

/**
 * What the library shows inside folder `cur` ("" = top level): its subfolders, each with
 * how many notes it holds at any depth, and the notes filed directly in it.
 */
export function folderView(notes, cur, emptyFolders = []) {
  const prefix = cur ? `${cur}/` : "";
  const counts = new Map();
  const here = [];
  for (const n of notes) {
    const f = n.folder || "";
    if (f === cur) here.push(n);
    else if (f.startsWith(prefix)) {
      const name = f.slice(prefix.length).split("/")[0];
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  // Folders made with "New folder" that hold no notes yet.
  for (const f of emptyFolders) {
    if (f !== cur && f.startsWith(prefix)) {
      const name = f.slice(prefix.length).split("/")[0];
      if (!counts.has(name)) counts.set(name, 0);
    }
  }
  const folders = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, path: prefix + name, count }));
  return { folders, notes: here };
}

export function isUsableStroke(s) {
  return (
    s &&
    typeof s === "object" &&
    typeof s.color === "string" &&
    /^#[0-9a-fA-F]{6}$/.test(s.color) &&
    Number.isFinite(s.size) &&
    Array.isArray(s.points) &&
    s.points.length > 0 &&
    s.points.every((p) => Array.isArray(p) && p.length >= 2 && p.slice(0, 3).every(Number.isFinite))
  );
}
