// FauxNotes - the browser app. Library of notes plus the pen editor.
import { api, ApiError, CLIENT_ID, DEVICE_ID, NetworkError, onApiFailure, pcReachable, sendLive } from "./api.js";
import {
  changedBounds, cleanStroke, deglitchStrokeStart, drawPage, drawPageArea, drawSegment, drawStroke, finalSegments,
  hexToHsv, hsvToHex, joinAreas, makeStrokeId, normalizeHex, pageSize, pinchFrame, pixelArea, prepare, stepZoom, touchPolicy,
  roundPoint, normalisePressure, learnHand, segmentCount, settlePoint, smoothPoint, strokeBounds, strokeInLasso, selectionBounds,
  detectShape, isHovering, pressureCalibration,
} from "./ink.js";
import { PaperGrain } from "./grain.js";
import { NoteModel, cleanFolderPath, folderView, modelFromDraft } from "./model.js";
import { installInstructions, isLocalNoteId, isMobileOrTabletDevice, isStandaloneMode, shouldShowInstallPrompt, vault } from "./offline.js";
import { buildPdf } from "./pdf.js";
import { drawPicture, encodePicture, pagePictures } from "./pictures.js";
import { PenLift } from "./predict.js";
import { WetInk } from "./wet.js";

const $ = (sel) => document.querySelector(sel);
const COLORS = [
  ["#111827", "Black"], ["#1d4ed8", "Blue"], ["#dc2626", "Red"],
  ["#15803d", "Green"], ["#7c3aed", "Purple"], ["#eab308", "Yellow"],
];
const HIGHLIGHT_COLORS = [
  ["#fff033", "Neon Yellow"], ["#58ff5e", "Neon Green"], ["#ff4fd8", "Neon Pink"],
  ["#38e8ff", "Neon Cyan"], ["#ff9b26", "Neon Orange"], ["#c06bff", "Neon Purple"],
];
const DEFAULT_COLOR_HEXES = new Set([...COLORS, ...HIGHLIGHT_COLORS].map(([c]) => c));
const MAX_SAVED_COLORS = 24;
const TOOLBAR_SAVED_COLORS = 4;
const SIZES = [[2.2, "Fine"], [3.6, "Medium"], [6, "Bold"]];
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]; // 1 = page fills the width
const ERASER_RADIUS = 16;
const MIN_POINT_GAP = 0.8;
const PAN_DEADZONE = 12;
const PEN_LIFT_MS = 60; // hovering for this long means the pen left the paper
// Like a ballpoint, a pen needs a little force before it leaves ink. A pen held just above the
// glass can report touches of 0.002 to 0.004; real strokes land at 0.12 or more.
const MIN_INK_PRESSURE = 0.05;
const LANDING_MS = 150; // pressing this soon after a light landing starts the stroke where the pen landed
const GLITCH_MS = 20; // a spike at the start of a stroke is a sensor glitch only if no hand could be that quick
const WRITE_ON = 16; // moving this far (page units) after a held shape snapped means it was a pause in writing
const PEN_COOLDOWN_MS = 700;
const SAVE_DELAY = 1200;
const SAVE_MAX_WAIT = 15000;
const MAX_IMAGES_PER_SAVE = 12;
const BACKUP_PREFIX = "pennotes:unsaved:";
const PREFS_KEY = "pennotes:prefs";

// ------------------------------------------------------------------ state
const prefs = loadPrefs();
const state = {
  model: null,
  page: 0,
  tool: "pen",
  color: prefs.color,
  highlightColor: prefs.highlightColor,
  savedColors: prefs.savedColors,
  hiddenDefaults: prefs.hiddenDefaults,
  emptyFolders: prefs.emptyFolders,
  paletteMode: "pen",
  size: prefs.size,
  penOnly: prefs.penOnly,
  eraserMode: prefs.eraserMode,
  zoom: 1,
  scale: 1,
  canvasRect: null,
  committedDirty: true,
  rafId: 0,
  drawnSegs: 0,
  tipRect: null, // canvas area of the live stroke's tip, which is drawn anew every time
  liveRect: null, // canvas area this stroke has touched so far
  shown: null, // what committedCanvas shows: { page, background, tint, strokes }
  liftedSel: null, // the drag whose selected ink committedCanvas leaves out
  overlaid: null, // area of the visible canvas that also shows a selection, a lasso, someone else's pen or the highlighter
  pxSize: 1, // CSS pixels per canvas pixel
  settleBy: 0, // how far off this pen's positions can be because the browser rounds them, in page units
  usedRawUpdate: false,
  activePointer: null,
  activePointerType: null,
  activeTool: null,
  lastPenAt: 0,
  pendingPen: null, // { id, landed } for a pen reported down but not pressed yet; landed: its light touch, if any
  downAt: 0, // event time at which the active pointer landed
  hoverSince: null, // when the active pointer started hovering, if its pointerup got lost
  strokeTiming: null, // developer mode: how the current stroke's events arrive
  stroke: null,
  lastPressure: null,
  lastPenDown: 0, // when the pen last touched down, for developer-mode idle notes
  lastErase: null,
  pan: null,
  touches: new Map(),
  pinch: null,
  lassoPath: null,
  selection: null,
  shapeTimer: null,
  shapeLastPt: null,
  shapeSnapped: false,
  shapeRaw: null, // the writing a snapped shape replaced
  shapeRefused: false, // the pen wrote on after a snap, so this stroke is writing
  pageStripOpen: false,
  activeFolder: "",
  eventSource: null,
  hadSseOpen: false,
  liveStatus: "connecting",
  liveClients: 1,
  pendingSync: 0,
  devMode: false,
  noteLocked: false, // the open note is locked (this device entered the PIN)
  relocking: null, // the request that locks this device again after leaving a locked note
  penAuto: false,
  folderDialog: "move",
  syncingOffline: false,
  offlinePollTimer: null,
  followRemote: prefs.followRemote,
  installPrompt: prefs.installPrompt,
  shapeSnap: prefs.shapeSnap,
  ballpoint: prefs.ballpoint, // ink breaks up on the paper's grain
  penCalibration: prefs.penCalibration, // this device's light and firm stylus pressure, or null
  penHand: prefs.penHand, // the pressure usually written with on this device: see learnHand
  pressures: [], // as the pen reported them for this stroke
  installDismissed: false,
  deferredInstall: null,
  remoteLive: new Map(),
  lastLiveSend: 0,
  liveSweepTimer: null,
  syncTimer: null,
  saving: new Set(),
  navSeq: 0,
  saveTimer: null,
  firstUnsavedAt: 0,
  retryDelay: 0,
  saveBlocked: false,
  forceNext: false,
  libraryNotes: [],
};

function loadPrefs() {
  // Settings carried from the http address on the switch to https (browsers store them per address).
  const carried = new URLSearchParams(location.search).get("prefs");
  if (carried) {
    try { localStorage.setItem(PREFS_KEY, carried); } catch { /* ignore */ }
    const url = new URL(location.href);
    url.searchParams.delete("prefs");
    history.replaceState(null, "", url);
  }
  const d = {
    color: COLORS[0][0],
    highlightColor: HIGHLIGHT_COLORS[0][0],
    savedColors: [],
    hiddenDefaults: [],
    emptyFolders: [],
    size: SIZES[1][0],
    penOnly: false,
    followRemote: true,
    eraserMode: "precision",
    installPrompt: true,
    shapeSnap: true,
    ballpoint: true,
    penCalibration: null,
    penHand: null,
  };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    const saved = Array.isArray(p.savedColors)
      ? [...new Set(p.savedColors.filter((c) => typeof c === "string" && hexRe.test(c)).map((c) => c.toLowerCase()))].slice(0, MAX_SAVED_COLORS)
      : [];
    return {
      color: typeof p.color === "string" && hexRe.test(p.color) ? p.color.toLowerCase() : d.color,
      highlightColor: typeof p.highlightColor === "string" && hexRe.test(p.highlightColor) ? p.highlightColor.toLowerCase() : d.highlightColor,
      savedColors: saved,
      emptyFolders: Array.isArray(p.emptyFolders) ? [...new Set(p.emptyFolders.map(cleanFolderPath).filter(Boolean))].slice(0, 200) : [],
      hiddenDefaults: Array.isArray(p.hiddenDefaults) ? p.hiddenDefaults.filter((c) => DEFAULT_COLOR_HEXES.has(c)) : [],
      size: SIZES.some(([s]) => s === p.size) ? p.size : d.size,
      // Older versions saved pen only when a pen was merely detected (penOnlyAuto still true);
      // only a choice made with the hand button counts as the lock.
      penOnly: p.penOnly === true && p.penOnlyAuto !== true,
      followRemote: typeof p.followRemote === "boolean" ? p.followRemote : d.followRemote,
      eraserMode: p.eraserMode === "stroke" || p.eraserMode === "precision" ? p.eraserMode : d.eraserMode,
      installPrompt: typeof p.installPrompt === "boolean" ? p.installPrompt : d.installPrompt,
      shapeSnap: typeof p.shapeSnap === "boolean" ? p.shapeSnap : d.shapeSnap,
      ballpoint: typeof p.ballpoint === "boolean" ? p.ballpoint : d.ballpoint,
      penCalibration: validCalibration(p.penCalibration),
      penHand: p.penHand?.usual > 0 && p.penHand.usual <= 1 && p.penHand.strokes > 0 ? p.penHand : d.penHand,
    };
  } catch {
    return d;
  }
}

function validCalibration(c) {
  const ok = c && Number.isFinite(c.lo) && Number.isFinite(c.hi) && c.lo >= 0 && c.hi <= 1 && c.hi - c.lo >= 0.1;
  return ok ? { lo: c.lo, hi: c.hi } : null;
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      color: state.color,
      highlightColor: state.highlightColor,
      savedColors: state.savedColors,
      hiddenDefaults: state.hiddenDefaults,
      emptyFolders: state.emptyFolders,
      size: state.size,
      penOnly: state.penOnly,
      followRemote: state.followRemote,
      eraserMode: state.eraserMode,
      installPrompt: state.installPrompt,
      shapeSnap: state.shapeSnap,
      ballpoint: state.ballpoint,
      penCalibration: state.penCalibration,
      penHand: state.penHand,
    }));
  } catch { /* storage full or disabled: preferences are optional */ }
}

function updateInstallBanner() {
  const banner = $("#install-banner");
  if (!banner) return;
  const show = shouldShowInstallPrompt({
    isMobile: isMobileOrTabletDevice(),
    isStandalone: isStandaloneMode(),
    promptEnabled: state.installPrompt,
    dismissed: state.installDismissed,
  });
  banner.hidden = !show;
}

function eraserRadius() {
  if (state.size <= 2.5) return 10;
  if (state.size >= 5.5) return 32;
  return ERASER_RADIUS;
}

// ---------------------------------------------------------------- helpers
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function toast(message, { error = false, ms = 3500 } = {}) {
  const t = el("div", { class: `toast${error ? " error" : ""}`, role: error ? "alert" : "status", text: message });
  $("#toasts").append(t);
  setTimeout(() => t.remove(), ms);
}

function openDialog(dlg) {
  if (typeof dlg.showModal === "function") {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute("open", "");
    dlg.setAttribute("data-fallback-open", "1");
  }
}

function closeDialog(dlg, returnValue) {
  if (returnValue !== undefined) dlg.returnValue = returnValue;
  if (typeof dlg.close === "function") {
    if (dlg.open) dlg.close(returnValue);
  } else {
    dlg.removeAttribute("open");
    dlg.removeAttribute("data-fallback-open");
    dlg.dispatchEvent(new Event("close"));
  }
}

function confirmDialog(title, body, okLabel = "Delete") {
  const dlg = $("#confirm");
  $("#confirm-title").textContent = title;
  $("#confirm-body").textContent = body;
  $("#confirm-ok").textContent = okLabel;
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.returnValue = "cancel";
    openDialog(dlg);
  });
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
function formatDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : dateFmt.format(d);
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

// ---------------------------------------------------------------- routing
function route() {
  const seq = ++state.navSeq;
  if (location.hash === "#/settings") {
    showLibrary(seq).then(() => {
      if (seq === state.navSeq) openSettingsDialog();
    });
    return;
  }
  const m = location.hash.match(/^#\/note\/([A-Za-z0-9_-]{1,80})$/);
  if (m) openNote(m[1], seq);
  else showLibrary(seq);
}

// ---------------------------------------------------------------- library
async function showLibrary(seq = state.navSeq) {
  await leaveEditor();
  if (seq !== state.navSeq) return;
  $("#editor").hidden = true;
  $("#library").hidden = false;
  document.title = "FauxNotes";
  await loadLibrary(seq);
}

async function loadLibrary(seq = state.navSeq) {
  $("#library-error").hidden = true;
  let waiting = true;
  // Show this device's copy if the PC doesn't answer at once.
  const showLocal = setTimeout(async () => {
    const notes = await vault.listNotes();
    if (!waiting || seq !== state.navSeq || !notes.length) return;
    state.libraryNotes = notes;
    renderLibrary();
  }, pcReachable ? 400 : 0);
  try {
    const data = await api("GET", "/api/notes", undefined, { timeout: 8000 }).finally(() => {
      waiting = false;
      clearTimeout(showLocal);
    });
    if (seq !== state.navSeq) return;
    const serverNotes = Array.isArray(data?.notes) ? data.notes : [];
    // The PC keeps the empty folders; this device keeps a copy to show them offline.
    if (Array.isArray(data?.folders)) {
      state.emptyFolders = data.folders.map(cleanFolderPath).filter(Boolean);
      savePrefs();
    }
    await vault.cacheLibraryList(serverNotes);
    state.libraryNotes = await vault.listNotes();
    renderLibrary();
    await refreshPendingCount();
    if (state.pendingSync > 0) syncOfflineQueue();
    downloadNotes();
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err instanceof ApiError && err.status === 401) {
      openLockDialog();
      return;
    }
    if (err instanceof NetworkError) {
      state.liveStatus = "offline";
      state.libraryNotes = await vault.listNotes();
      renderLibrary();
      await refreshPendingCount();
      return;
    }
    state.libraryNotes = [];
    $("#note-grid").replaceChildren();
    $("#library-empty").hidden = true;
    $("#no-results").hidden = true;
    $("#library-error").hidden = false;
    toast(err.message, { error: true });
  }
}

/** Keep every unlocked note's strokes on a tablet or phone, so all of them open without the PC. */
async function downloadNotes() {
  if (state.downloading || !isMobileOrTabletDevice()) return;
  state.downloading = true;
  try {
    for (const id of await vault.notesToDownload()) {
      if (state.model?.id === id) continue; // the open note saves itself
      try {
        const data = await api("GET", `/api/notes/${encodeURIComponent(id)}`);
        if (state.model?.id !== id) await vault.cacheNote(id, data.note, data.strokes);
      } catch (err) {
        // One bad note shouldn't stop the rest; a lost PC, a passcode or full storage does.
        if (!(err instanceof ApiError) || err.status === 401) throw err;
      }
    }
  } catch (err) {
    devReport(`offline download stopped: ${err.name}: ${err.message}`);
  } finally {
    state.downloading = false;
  }
}

const inFolder = (path, f) => path === f || path.startsWith(`${f}/`);

function renderLibrary() {
  // An empty folder needs remembering only until a note is filed in it or below it.
  const paths = state.libraryNotes.map((n) => n.folder || "");
  const stillEmpty = state.emptyFolders.filter((f) => !paths.some((p) => inFolder(p, f)));
  if (stillEmpty.length !== state.emptyFolders.length) {
    state.emptyFolders = stillEmpty;
    savePrefs();
  }
  renderNotebookBar();
  const q = $("#search").value.trim().toLowerCase();
  let folders = [];
  let notes;
  if (q) {
    // Search looks in every folder.
    notes = state.libraryNotes.filter((n) =>
      String(n.title || "").toLowerCase().includes(q) || String(n.folder || "").toLowerCase().includes(q));
  } else if (state.activeFolder === "__pinned__") {
    notes = state.libraryNotes.filter((n) => n.pinned);
  } else {
    ({ folders, notes } = folderView(state.libraryNotes, state.activeFolder, state.emptyFolders));
  }
  $("#library-empty").hidden = state.libraryNotes.length > 0;
  $("#no-results").hidden = !(state.libraryNotes.length > 0 && notes.length === 0 && folders.length === 0);
  $("#note-grid").replaceChildren(...folders.map(folderCard), ...notes.map(noteCard));
}

function folderCard(f) {
  const open = el("button", { class: "folder-card", type: "button", onclick: () => { state.activeFolder = f.path; renderLibrary(); } },
    icon("folder"),
    el("span", { class: "card-title", text: f.name }),
    el("span", { class: "card-meta", text: f.count ? `${f.count} note${f.count === 1 ? "" : "s"}` : "Empty" }));
  // Only empty folders can go; ones with notes disappear when their notes move out.
  const remove = f.count ? null : el("button", {
    class: "card-delete", type: "button", title: "Remove empty folder", "aria-label": `Remove folder ${f.name}`,
    onclick: async () => {
      if (!(await confirmDialog("Remove this folder?", `“${f.name}” and any empty folders inside it will be removed.`, "Remove folder"))) return;
      await updateFolders("DELETE", `/api/folders?path=${encodeURIComponent(f.path)}`);
    },
  }, icon("trash"));
  return el("li", { class: "folder-item" }, open, remove);
}

async function updateFolders(method, url, body) {
  try {
    const res = await api(method, url, body, { timeout: 8000, hasFallback: method === "POST" });
    state.emptyFolders = res.folders.map(cleanFolderPath).filter(Boolean);
    savePrefs();
    return true;
  } catch (err) {
    if (err instanceof NetworkError && method === "POST") {
      // shortcut: the PC never hears of a folder made offline, so it lasts only if a note is moved in
      // before the next sync; queue folder changes if that ever matters.
      state.emptyFolders.push(cleanFolderPath(body.path));
      savePrefs();
      toast("Folder added on this device. Move a note into it to keep it.");
      return true;
    }
    toast(err instanceof NetworkError ? "Connect to your PC to remove folders." : err.message, { error: true });
    return false;
  } finally {
    renderLibrary();
  }
}

function openFolderDialog(mode) {
  state.folderDialog = mode;
  const create = mode === "create";
  const here = state.activeFolder && state.activeFolder !== "__pinned__" ? state.activeFolder : "";
  $("#notebook-title").textContent = create ? "New folder" : "Move to folder";
  $("#notebook-lead").textContent = create
    ? `Inside: ${["All notes", ...(here ? here.split("/") : [])].join(" › ")}`
    : "Use / for folders inside folders. Leave blank for the top level.";
  $("#notebook-label").textContent = create ? "Folder name" : "Folder";
  $("#notebook-input").placeholder = create ? "e.g. Projects" : "e.g. Work/Projects";
  $("#notebook-input").value = create ? "" : state.model?.folder || "";
  // Offer every folder and each parent folder, so a note can go anywhere in the tree.
  const folders = create ? [] : [...new Set([...state.libraryNotes.map((n) => n.folder || ""), ...state.emptyFolders].flatMap((f) => {
    const parts = f.split("/").filter(Boolean);
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  }))].sort();
  $("#notebook-list").replaceChildren(...folders.map((f) => el("option", { value: f })));
  openDialog($("#notebook-dialog"));
  $("#notebook-input").focus();
}

// Breadcrumb for the current folder (All notes › Work › Projects), plus Pinned.
function renderNotebookBar() {
  const bar = $("#notebook-bar");
  const paths = [...state.libraryNotes.map((n) => n.folder || ""), ...state.emptyFolders];
  const anyPinned = state.libraryNotes.some((n) => n.pinned);
  const cur = state.activeFolder;
  // A folder exists while some note is in it or below it; otherwise fall back to the top level.
  if ((cur === "__pinned__" && !anyPinned) || (cur && cur !== "__pinned__" && !paths.some((p) => p === cur || p.startsWith(`${cur}/`)))) {
    state.activeFolder = "";
  }
  bar.hidden = false;
  const go = (path) => () => { state.activeFolder = path; renderLibrary(); };
  const chips = [
    el("button", { class: `nb-chip${state.activeFolder === "" ? " active" : ""}`, type: "button", text: "All notes", onclick: go("") }),
  ];
  if (state.activeFolder && state.activeFolder !== "__pinned__") {
    const parts = state.activeFolder.split("/");
    parts.forEach((name, i) => {
      const path = parts.slice(0, i + 1).join("/");
      chips.push(el("span", { class: "nb-sep", text: "›", "aria-hidden": "true" }));
      chips.push(el("button", {
        class: `nb-chip${path === state.activeFolder ? " active" : ""}`, type: "button", onclick: go(path),
      }, icon("folder"), el("span", { text: name })));
    });
  }
  if (anyPinned) {
    chips.push(el("button", {
      class: `nb-chip nb-pinned${state.activeFolder === "__pinned__" ? " active" : ""}`,
      type: "button",
      onclick: go("__pinned__"),
    }, icon("pin"), el("span", { text: "Pinned" })));
  }
  chips.push(el("button", { class: "nb-chip nb-new", type: "button", onclick: () => openFolderDialog("create") },
    icon("plus"), el("span", { text: "New folder" })));
  bar.replaceChildren(...chips);
}

/** Draw card previews from this device's strokes, only for cards that are scrolled into view. */
const localThumbs = new WeakMap(); // thumb element -> note id
const thumbObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbObserver.unobserve(target);
    drawLocalThumb(target, localThumbs.get(target)).catch(() => {});
  }
}, { rootMargin: "200px" });

async function drawLocalThumb(thumb, id) {
  const { meta, strokes } = (await vault.getNote(id)) || {};
  if (!strokes?.pages?.length) return;
  const full = drawPicture({ ...meta, page: strokes.pages[0] });
  const small = document.createElement("canvas");
  small.width = 360;
  small.height = Math.round((360 * full.height) / full.width);
  small.getContext("2d").drawImage(full, 0, 0, small.width, small.height);
  thumb.replaceChildren(small);
}

function useLocalThumb(thumb, id) {
  thumb.replaceChildren(icon("logo"));
  localThumbs.set(thumb, id);
  thumbObserver.observe(thumb);
}

function noteCard(n) {
  const thumb = el("div", { class: n.locked ? "thumb locked" : "thumb" });
  if (n.locked) {
    thumb.append(icon("lock"));
  } else if (isLocalNoteId(n.id) || n.offline_pending || !pcReachable) {
    useLocalThumb(thumb, n.id);
  } else {
    const img = el("img", {
      alt: "",
      loading: "lazy",
      decoding: "async",
      src: `/api/notes/${encodeURIComponent(n.id)}/pages/1.png?r=${encodeURIComponent(n.revision ?? 0)}`,
    });
    img.addEventListener("error", () => useLocalThumb(thumb, n.id), { once: true });
    thumb.append(img);
  }
  const pages = Number(n.page_count) || 1;
  const meta = el("div", { class: "card-meta" },
    el("span", { text: `${formatDate(n.updated)} · ${pages} page${pages === 1 ? "" : "s"}` }),
    n.offline_pending ? el("span", { class: "badge-offline", text: "Queued" }) : null,
    n.locked ? el("span", { class: "badge", text: "Locked" }) : null,
    n.folder ? el("span", { class: "badge-folder", text: n.folder }) : null,
    n.has_transcription ? el("span", { class: "badge", text: "Transcribed" }) : null,
  );
  const pin = el("button", {
    class: `card-pin${n.pinned ? " pinned" : ""}`,
    type: "button",
    title: n.pinned ? "Unpin note" : "Pin note",
    "aria-label": n.pinned ? `Unpin ${n.title || "note"}` : `Pin ${n.title || "note"}`,
    onclick: async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        if (isLocalNoteId(n.id)) {
          await vault.updateLocalMeta(n.id, { pinned: !n.pinned });
          state.libraryNotes = await vault.listNotes();
          renderLibrary();
          return;
        }
        await api("PATCH", `/api/notes/${encodeURIComponent(n.id)}`, { pinned: !n.pinned }, { timeout: 8000, hasFallback: true });
        await loadLibrary();
      } catch (err) {
        if (err instanceof NetworkError) {
          await vault.updateLocalMeta(n.id, { pinned: !n.pinned });
          state.libraryNotes = await vault.listNotes();
          renderLibrary();
          await refreshPendingCount();
          return;
        }
        toast(err.message, { error: true });
      }
    },
  }, icon("pin"));
  const del = el("button", {
    class: "card-delete", type: "button", title: "Delete note", "aria-label": `Delete ${n.title || "note"}`,
    onclick: async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await deleteNote(n.id, n.title);
    },
  }, icon("trash"));
  const link = el("a", { class: "note-card", href: `#/note/${encodeURIComponent(n.id)}` },
    thumb, el("div", { class: "card-body" }, el("div", { class: "card-title", text: n.title || "Untitled note" }), meta), pin, del);
  return el("li", {}, link);
}

async function newNote() {
  const folder = state.activeFolder && state.activeFolder !== "__pinned__" ? state.activeFolder : "";
  try {
    const meta = await api("POST", "/api/notes", { title: "", folder }, { timeout: 6000, hasFallback: true });
    await vault.cacheNote(meta.id, meta, { format: 1, pages: [{ strokes: [] }] });
    location.hash = `#/note/${meta.id}`;
  } catch (err) {
    if (err instanceof NetworkError) {
      const created = await vault.createOfflineNote({ title: "", folder });
      await refreshPendingCount();
      toast("Created offline - will sync when back on your PC's Wi-Fi.");
      location.hash = `#/note/${created.note.id}`;
      return;
    }
    toast(err.message, { error: true });
  }
}

async function deleteNote(id, title) {
  const ok = await confirmDialog(
    "Delete this note?",
    isLocalNoteId(id)
      ? `“${title || "Untitled note"}” has not synced to your PC yet and will be removed from this device.`
      : `“${title || "Untitled note"}” will move to the trash. You can restore it from Settings for 30 days.`,
  );
  if (!ok) return;
  try {
    if (isLocalNoteId(id)) {
      await vault.markDeleted(id);
      clearBackup(id);
      await refreshPendingCount();
      toast("Offline note deleted");
    } else {
      await withNotePin(() => api("DELETE", `/api/notes/${encodeURIComponent(id)}`, undefined, { timeout: 8000, hasFallback: true }));
      await vault.markSynced(id, { deleted: true });
      clearBackup(id);
      toast("Note moved to the trash");
    }
    if (state.model?.id === id) {
      state.model = null;
      location.hash = "#/";
    } else {
      await loadLibrary();
    }
  } catch (err) {
    if (err instanceof NetworkError) {
      await vault.markDeleted(id);
      clearBackup(id);
      await refreshPendingCount();
      toast("Deleted offline - will remove from your PC on reconnect.");
      if (state.model?.id === id) {
        state.model = null;
        location.hash = "#/";
      } else {
        state.libraryNotes = await vault.listNotes();
        renderLibrary();
      }
      return;
    }
    toast(err.message, { error: true });
  }
}

// ----------------------------------------------------------------- editor
const canvas = $("#canvas");
const ctx = canvas.getContext("2d", { desynchronized: true, alpha: false });
const committedCanvas = document.createElement("canvas");
// Pages are drawn in plain memory and only copied to the screen, so they take as long, and look the same, whatever
// the graphics chip: on one tablet, the first page of grained ink drawn on the chip took five seconds.
const committedCtx = committedCanvas.getContext("2d", { alpha: false, willReadFrequently: true });
const patch = document.createElement("canvas").getContext("2d", { alpha: false, willReadFrequently: true });
const stage = $("#stage");
const paper = $("#paper");
const eraserCursor = $("#eraser-cursor");
// Chrome puts canvas ink straight on the screen (desynchronized). Other browsers don't, and are much faster
// with the live ink on its own small canvas.
const wet = ctx.getContextAttributes?.().desynchronized === true ? null : new WetInk(paper, committedCtx, (area) => {
  showPage(area);
  if (state.overlaid) redraw(false); // what lay over the page there has to go back on top
});
if (wet) setInterval(() => { if (state.model && !document.hidden) wet.wake(); }, 1000);
const grain = new PaperGrain();
const GRAIN_SCALE = 0.9; // canvas pixels per page unit; on a coarser canvas grain only looks like dirt

const HAS_POINTER_RAW = typeof window !== "undefined" && "onpointerrawupdate" in window;

function refreshCanvasRect() {
  state.canvasRect = canvas.getBoundingClientRect();
  return state.canvasRect;
}

/** A note as GET /api/notes/:id returns it, in the shape NoteModel and mergeRemote take. */
function serverFields(data) {
  return {
    title: data.note.title === "Untitled note" ? "" : data.note.title,
    background: data.note.background,
    landscape: data.note.landscape === true,
    paper: data.note.paper || "#ffffff",
    folder: data.note.folder || "",
    pinned: Boolean(data.note.pinned),
    revision: data.note.revision,
    pages: data.strokes.pages,
  };
}

async function openNote(id, seq = state.navSeq) {
  if (state.model?.id === id && !$("#editor").hidden) return;
  await leaveEditor();
  if (seq !== state.navSeq) return;
  // A note the library already knows is locked asks for the PIN first, so the editor never flashes up.
  const known = state.libraryNotes.find((n) => n.id === id) || (await vault.getNote(id))?.meta;
  if (known?.locked && !(await askNotePin())) {
    if (seq === state.navSeq) location.hash = "#/";
    return;
  }
  if (seq !== state.navSeq) return;
  $("#library").hidden = true;
  $("#editor").hidden = false;
  $("#conflict").hidden = true;
  state.saveBlocked = false;
  state.forceNext = false;
  state.retryDelay = 0;

  const backup = readBackup(id);
  const cached = await vault.getNote(id);
  let model = null;
  if (isLocalNoteId(id)) {
    if (!cached && !backup) {
      toast("That offline note was not found on this device.", { error: true });
      location.hash = "#/";
      return;
    }
    if (cached) model = modelFromDraft(cached);
  } else {
    try {
      const hasFallback = Boolean(cached?.strokes);
      const data = await api("GET", `/api/notes/${encodeURIComponent(id)}`, undefined, { timeout: hasFallback ? 3000 : 8000, hasFallback });
      if (seq !== state.navSeq) return;
      await vault.cacheNote(id, data.note, data.strokes);
      state.noteLocked = Boolean(data.note.locked);
      if (cached && cached.dirty && cached.strokes) {
        // Start from the unsynced draft and merge the PC's copy in, so neither side's strokes are lost.
        model = modelFromDraft(cached);
        model.mergeRemote(serverFields(data));
      } else {
        model = new NoteModel({ id, ...serverFields(data) });
      }
      if (data.note.recovered || data.strokes.recovered) toast("This note's files were damaged and have been repaired as far as possible.");
    } catch (err) {
      if (seq !== state.navSeq) return;
      if (err instanceof ApiError && err.status === 401) {
        openLockDialog();
        return;
      }
      if (err instanceof ApiError && err.status === 423) {
        // Ask over the library, not over whatever the editor last showed.
        $("#editor").hidden = true;
        $("#library").hidden = false;
        if (await askNotePin()) return openNote(id, seq);
        location.hash = "#/";
        return;
      }
      if (err instanceof ApiError && err.status === 404) {
        clearBackup(id);
        await vault.markSynced(id, { deleted: true });
        toast("That note no longer exists.", { error: true });
        location.hash = "#/";
        return;
      }
      if (cached && cached.strokes) {
        model = modelFromDraft(cached);
        state.liveStatus = "offline";
        updateLiveUi();
      } else if (!backup) {
        const msg = cached?.meta?.locked
          ? "Locked notes open only when your PC is reachable."
          : "This note hasn't been copied to this device yet. Open FauxNotes near your PC once.";
        toast(err instanceof NetworkError ? msg : err.message, { error: true });
        location.hash = "#/";
        return;
      }
    }
  }
  if (backup) {
    model = NoteModel.fromBackup(backup);
    toast("Restored changes that hadn't reached your PC yet.");
  }
  state.model = model;
  state.page = 0;
  $("#title").value = model.title;
  $("#background").value = model.background;
  syncPaperButton();
  syncOrientationButton();
  document.title = `${model.title || "Untitled note"} · FauxNotes`;
  state.zoom = 1;
  layoutCanvas();
  updateUi();
  setStatus(model.hasUnsaved() ? "unsaved" : "saved");
  if (model.hasUnsaved()) scheduleSave(0);
}

async function leaveEditor() {
  const m = state.model;
  if (!m) return;
  endStroke(null);
  clearTimeout(state.saveTimer);
  if (m.hasUnsaved()) {
    writeBackup(m);
    if (!pcReachable) {
      // No PC to wait for: keep the draft here; the offline queue uploads it later.
      await saveDraft(m);
      await refreshPendingCount();
    } else {
      // Try to save, but never keep the user waiting long: anything not saved
      // stays in the tablet's safety copy and is restored when the note opens.
      await Promise.race([saveNow({ immediate: true }), new Promise((r) => setTimeout(r, 4000))]);
    }
  }
  state.model = null;
  state.firstUnsavedAt = 0;
  state.retryDelay = 0;
  if (state.noteLocked) relockNotes();
}

// ----------------------------------------------------------------- locked notes
// One PIN, kept on the PC, opens every locked note. The PC refuses a locked note's pages,
// preview and PDF until this device enters it; leaving the note locks the device again.
function relockNotes() {
  state.noteLocked = false;
  // Kept so the next PIN check waits for it: otherwise a quick re-tap sees "still unlocked".
  state.relocking = api("POST", "/api/locked/lock").catch(() => {});
}

/** Unlock locked notes on this device, asking for the PIN (or to choose one if none is set yet).
 * Resolves true once the PC accepts it. */
async function askNotePin() {
  await state.relocking;
  let st = null;
  try {
    st = await api("GET", "/api/locked", undefined, { timeout: 8000 });
  } catch {
    // Let the dialog report it if the PC is unreachable.
  }
  if (st?.unlocked) return true;
  const dlg = $("#note-pin-dialog");
  const set = st ? !st.pin_set : false;
  $("#note-pin-title").textContent = set ? "Choose a PIN for locked notes" : "Enter PIN";
  $("#note-pin-lead").textContent = set
    ? "4 to 12 digits. The same PIN opens every locked note, on every device."
    : "This note is locked.";
  $("#note-pin-again-field").hidden = !set;
  $("#note-pin-again").required = set;
  $("#note-pin-submit").textContent = set ? "Set PIN" : "Unlock";
  $("#note-pin-error").hidden = true;
  $("#note-pin").value = "";
  $("#note-pin-again").value = "";
  return new Promise((resolve) => {
    const fail = (msg) => {
      $("#note-pin-error").textContent = msg;
      $("#note-pin-error").hidden = false;
      $("#note-pin").select();
    };
    const onSubmit = async (e) => {
      e.preventDefault();
      const pin = $("#note-pin").value.trim();
      if (!/^[0-9]{4,12}$/.test(pin)) return fail("Use 4 to 12 digits.");
      if (set && pin !== $("#note-pin-again").value.trim()) return fail("The two PINs don't match.");
      try {
        await api("POST", set ? "/api/locked/pin" : "/api/locked/unlock", { pin });
      } catch (err) {
        return fail(err instanceof NetworkError ? "Can't reach your PC." : err.message);
      }
      done(true);
      startLiveSync(); // reconnect so live strokes of this note reach the device
    };
    const done = (ok) => {
      $("#note-pin-form").removeEventListener("submit", onSubmit);
      dlg.removeEventListener("cancel", onCancel);
      $("#note-pin-cancel").onclick = null;
      document.body.classList.remove("note-pin-open");
      closeDialog(dlg);
      resolve(ok);
    };
    const onCancel = (e) => {
      e.preventDefault();
      done(false);
    };
    $("#note-pin-form").addEventListener("submit", onSubmit);
    dlg.addEventListener("cancel", onCancel);
    $("#note-pin-cancel").onclick = () => done(false);
    document.body.classList.add("note-pin-open");
    openDialog(dlg);
    $("#note-pin").focus();
  });
}

/** Run a request; if the note is locked, ask for the PIN once and try again. */
async function withNotePin(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 423) || !(await askNotePin())) throw err;
    try {
      return await fn();
    } finally {
      if (!state.model) relockNotes(); // in the library nothing stays unlocked
    }
  }
}

async function toggleNoteLock(m) {
  if (isLocalNoteId(m.id)) {
    toast("Let this note reach your PC before locking it.");
    return;
  }
  try {
    if (!state.noteLocked && !(await askNotePin())) return;
    const meta = await withNotePin(() =>
      api("PATCH", `/api/notes/${encodeURIComponent(m.id)}`, { locked: !state.noteLocked }));
    state.noteLocked = Boolean(meta.locked);
    await vault.cacheNote(m.id, meta); // a locked note's strokes leave this device's offline copy
    updateUi();
    toast(state.noteLocked ? "Note locked: opening it needs your PIN." : "Lock removed.");
  } catch (err) {
    toast(err instanceof NetworkError ? "Connect to your PC to lock or unlock notes." : err.message, { error: true });
  }
}

/** [width, height] of the open note's pages. */
const pageDims = () => pageSize(state.model?.landscape);

function syncOrientationButton() {
  const on = Boolean(state.model?.landscape);
  const b = $("#orientation");
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? "Landscape page: switch to portrait" : "Portrait page: switch to landscape";
}

/** Re-lay out the canvas after the open note's orientation changed. */
function applyOrientation() {
  syncOrientationButton();
  layoutCanvas();
  updateUi();
}

/** Page width in CSS px at zoom 1, and the zoom at which the whole page fits on screen. */
function zoomBasis() {
  const [pageW, pageH] = pageDims();
  const cs = getComputedStyle(stage);
  const padX = parseFloat(cs.paddingLeft || "0") + parseFloat(cs.paddingRight || "0");
  const padY = parseFloat(cs.paddingTop || "0") + parseFloat(cs.paddingBottom || "0");
  const baseW = Math.min(Math.max(stage.clientWidth - padX, 200), 1100);
  const fit = Math.max(stage.clientHeight - padY, 100) / ((baseW * pageH) / pageW);
  return { baseW, fit };
}

/** Zoom-out floor: half size, or further if needed to see the whole page in any orientation. */
function minZoom() {
  return Math.max(0.1, Math.min(ZOOMS[0], zoomBasis().fit));
}

function zoomPresets() {
  const min = minZoom();
  return [...new Set([min, ...ZOOMS.filter((z) => z > min)])];
}

function layoutCanvas() {
  if (!state.model) return;
  const [pageW, pageH] = pageDims();
  const { baseW } = zoomBasis();
  const cssW = Math.round(baseW * state.zoom);
  const cssH = Math.round((cssW * pageH) / pageW);
  const dpr = window.devicePixelRatio || 1;
  const backing = Math.min(dpr, 2600 / cssW, 4096 / cssH);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  paper.style.width = `${cssW}px`;
  canvas.width = Math.max(1, Math.round(cssW * backing));
  canvas.height = Math.max(1, Math.round(cssH * backing));
  committedCanvas.width = canvas.width;
  committedCanvas.height = canvas.height;
  state.scale = canvas.width / pageW;
  state.pxSize = cssW / canvas.width;
  state.shown = state.overlaid = null; // resizing wiped both canvases
  refreshCanvasRect();
  state.committedDirty = true;
  renderFrame();
}

function clearSelection() {
  state.selection = null;
  state.lassoPath = null;
  $("#selection-bar").hidden = true;
}

/** The stroke being written, if it is pen ink. (The highlighter is see-through, so it is always drawn whole.) */
function livePen() {
  const s = state.stroke;
  return s && !(s.alpha && s.alpha < 1) ? s : null;
}

function canFastInk() {
  return !state.committedDirty && Boolean(livePen())
    && (Boolean(wet) || !(state.overlaid || state.selection || state.lassoPath || state.remoteLive.size));
}

/** Paint active pen ink synchronously (zero rAF wait). */
function flushInkNow() {
  if (!state.model) return;
  if (canFastInk()) paintLiveInk();
  else redraw(false);
}

function redraw(committed = true) {
  if (!state.model) return;
  if (committed) {
    state.committedDirty = true;
    state.drawnSegs = 0;
    state.tipRect = null;
  }
  if (state.rafId) return;
  state.rafId = requestAnimationFrame(() => {
    state.rafId = 0;
    renderFrame();
  });
}

function restoreTip() {
  const r = state.tipRect;
  if (!r) return;
  state.tipRect = null;
  showPage(r);
}

/**
 * Copy an area of the finished page to the screen. Browsers may send a whole canvas to the graphics chip however
 * little of it is drawn, so a small area goes by way of a small canvas.
 */
function showPage({ x, y, w, h }) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (w * h * 4 > canvas.width * canvas.height) {
    ctx.drawImage(committedCanvas, x, y, w, h, x, y, w, h);
    return;
  }
  patch.canvas.width = w;
  patch.canvas.height = h;
  patch.drawImage(committedCanvas, -x, -y);
  ctx.drawImage(patch.canvas, x, y);
}

/**
 * Paint only the newest piece of the pen's stroke: segments that can't change any more, for good, then
 * the tip, which the next call takes back and draws again.
 */
function paintLiveInk() {
  const s = state.stroke;
  const settling = state.settleBy > 0;
  const tint = state.model.paper;
  if (wet) {
    wet.draw(s, wetView());
    return;
  }
  restoreTip();
  const end = finalSegments(s.points.length, settling);
  const from = state.drawnSegs;
  for (const c of [committedCtx, ctx]) {
    c.setTransform(state.scale, 0, 0, state.scale, 0, 0);
    prepare(c, tint);
    for (let i = from; i < end; i++) drawSegment(c, s, i, false);
  }
  state.drawnSegs = Math.max(from, end);
  for (let i = state.drawnSegs; i < s.points.length; i++) drawSegment(ctx, s, i, true);
  const box = strokeBounds({ points: s.points.slice(Math.max(0, from - 2)) });
  state.tipRect = pixelArea(box, state.scale, canvas.width, canvas.height, s.size * 1.4 + 4);
  state.liveRect = joinAreas(state.liveRect, state.tipRect);
}

const wetView = () => ({
  scale: state.scale, css: state.pxSize, width: canvas.width, height: canvas.height, paper: state.model.paper, settling: state.settleBy > 0,
});

/** Put the open page's own paper under the ink. */
function layPaper() {
  const fine = state.ballpoint && state.scale >= GRAIN_SCALE;
  if (fine) grain.turnTo(`${state.model.id}/${state.page}`);
  committedCtx.inkGrain = fine ? grain : null;
  if (!wet) ctx.inkGrain = committedCtx.inkGrain; // otherwise the screen only ever gets copies
}

/** The part of the page canvas that is out of date, in canvas pixels; null if none of it is. */
function dirtyArea(page) {
  const { background, paper: tint } = state.model;
  const was = state.shown;
  state.shown = { page, background, tint, strokes: page.strokes.slice() };
  if (was?.page !== page || was.background !== background || was.tint !== tint) return { x: 0, y: 0, w: canvas.width, h: canvas.height };
  const box = changedBounds(was.strokes, page.strokes);
  const changed = box && pixelArea(box, state.scale, canvas.width, canvas.height);
  return joinAreas(changed, wet ? wet.onPage : state.liveRect);
}

/** The area that whatever lies over the page takes up in this frame; null if nothing does. */
function overlayArea(sel) {
  const unit = 1 / Math.max(state.scale, 0.5);
  const boxes = [];
  if (state.stroke && !livePen()) boxes.push([strokeBounds(state.stroke), state.stroke.size]);
  if (state.lassoPath) boxes.push([strokeBounds({ points: state.lassoPath }), 2 * unit]);
  if (sel?.bounds) {
    const { minX, minY, maxX, maxY } = sel.bounds;
    const { dx, dy } = sel.drag ?? { dx: 0, dy: 0 };
    boxes.push([{ minX: minX + dx, minY: minY + dy, maxX: maxX + dx, maxY: maxY + dy }, 2 * unit]);
  }
  for (const { stroke } of state.remoteLive.values()) {
    if (stroke?.points?.length) boxes.push([strokeBounds(stroke), stroke.size + 15 * unit]); // with the dot at its tip
  }
  return boxes.map(([box, pad]) => pixelArea(box, state.scale, canvas.width, canvas.height, pad)).reduce((a, b) => joinAreas(a, b), null);
}

function renderFrame() {
  if (!state.model) return;
  if (!wet && canFastInk()) {
    paintLiveInk();
    return;
  }
  const page = state.model.pages[state.page];
  // Light ink is mixed towards the paper, on the live layer as on the finished page.
  ctx.inkPaper = committedCtx.inkPaper = normalizeHex(state.model.paper) || "#ffffff";
  const sel = state.selection && state.selection.page === state.page ? state.selection : null;
  const draggingSel = Boolean(sel && sel.drag && (sel.drag.dx || sel.drag.dy));

  if (state.liftedSel && !draggingSel) {
    state.liftedSel = null;
    state.committedDirty = true; // the dragged ink goes back on the page
  }
  let area = null; // where the finished page changed
  if (draggingSel) {
    if (state.committedDirty || state.liftedSel !== sel.drag) {
      // Once per drag, so that each frame only has to move the selected ink.
      const moving = new Set(sel.indices);
      committedCtx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
      drawPage(committedCtx, { strokes: page.strokes.filter((_, idx) => !moving.has(idx)) }, state.model.background, ...pageDims(), state.model.paper);
      state.liftedSel = sel.drag;
      state.committedDirty = false;
      state.shown = null;
      area = { x: 0, y: 0, w: canvas.width, h: canvas.height };
    }
  } else if (state.committedDirty) {
    if (state.shown?.page !== page) layPaper();
    area = dirtyArea(page);
    if (area) drawPageArea(committedCtx, page, state.model.background, ...pageDims(), state.model.paper, state.scale, area);
    wet?.reset();
    state.committedDirty = false;
    state.drawnSegs = 0;
    state.tipRect = null;
    state.liveRect = null;
  }
  // Take away what lay over the page in the last frame, and make room for what does now.
  const overlay = overlayArea(sel);
  area = joinAreas(area, joinAreas(state.overlaid, overlay));
  if (area) showPage(area);
  state.overlaid = overlay;
  if (livePen()) paintLiveInk();
  ctx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
  prepare(ctx);
  if (draggingSel) {
    ctx.translate(sel.drag.dx, sel.drag.dy);
    for (const idx of sel.indices) drawStroke(ctx, page.strokes[idx]);
    ctx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
  } else if (state.stroke && !livePen()) drawStroke(ctx, state.stroke, true);
  if (state.lassoPath && state.lassoPath.length > 1) {
    ctx.save();
    ctx.strokeStyle = "#58f777";
    ctx.fillStyle = "rgba(88, 247, 119, 0.10)";
    ctx.lineWidth = 2.5 / Math.max(state.scale, 0.5);
    ctx.setLineDash([8 / Math.max(state.scale, 0.5), 6 / Math.max(state.scale, 0.5)]);
    ctx.beginPath();
    ctx.moveTo(state.lassoPath[0][0], state.lassoPath[0][1]);
    for (let i = 1; i < state.lassoPath.length; i++) ctx.lineTo(state.lassoPath[i][0], state.lassoPath[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  if (sel && sel.bounds) {
    const dx = sel.drag ? sel.drag.dx : 0;
    const dy = sel.drag ? sel.drag.dy : 0;
    const b = sel.bounds;
    ctx.save();
    ctx.strokeStyle = "#58f777";
    ctx.fillStyle = "rgba(88, 247, 119, 0.08)";
    ctx.lineWidth = 2 / Math.max(state.scale, 0.5);
    ctx.setLineDash([7 / Math.max(state.scale, 0.5), 5 / Math.max(state.scale, 0.5)]);
    ctx.fillRect(b.minX + dx, b.minY + dy, b.maxX - b.minX, b.maxY - b.minY);
    ctx.strokeRect(b.minX + dx, b.minY + dy, b.maxX - b.minX, b.maxY - b.minY);
    ctx.restore();
  }
  const now = Date.now();
  for (const [cid, entry] of state.remoteLive) {
    if (now - entry.ts > 5000) {
      state.remoteLive.delete(cid);
      continue;
    }
    if (entry.noteId !== state.model.id || entry.page !== state.page || !entry.stroke) continue;
    drawStroke(ctx, entry.stroke, true);
    const pts = entry.stroke.points;
    if (pts && pts.length) {
      const [rx, ry] = pts[pts.length - 1];
      const r = 7 / Math.max(state.scale, 0.5);
      ctx.save();
      ctx.fillStyle = "rgba(88, 247, 119, 0.28)";
      ctx.beginPath();
      ctx.arc(rx, ry, r * 1.9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = entry.stroke.color || "#58f777";
      ctx.strokeStyle = "#58f777";
      ctx.lineWidth = 2 / Math.max(state.scale, 0.5);
      ctx.beginPath();
      ctx.arc(rx, ry, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }
}

function toPage(e) {
  const r = state.canvasRect || refreshCanvasRect();
  if (!(r.width > 0 && r.height > 0)) return [NaN, NaN];
  const [pageW, pageH] = pageDims();
  return [((e.clientX - r.left) * pageW) / r.width, ((e.clientY - r.top) * pageH) / r.height];
}

function updateUndoRedo() {
  const m = state.model;
  if (!m) return;
  $("#undo").disabled = !m.canUndo(state.page);
  $("#redo").disabled = !m.canRedo(state.page);
  $("#clear-page").disabled = !m.pages[state.page].strokes.length;
}

function updateUi() {
  const m = state.model;
  if (!m) return;
  $("#page-label").textContent = `${state.page + 1} / ${m.pageCount}`;
  syncPaperButton();
  $("#prev-page").disabled = state.page === 0;
  $("#next-page").disabled = state.page >= m.pageCount - 1;
  $("#undo").disabled = !m.canUndo(state.page);
  $("#redo").disabled = !m.canRedo(state.page);
  $("#clear-page").disabled = !m.pages[state.page].strokes.length;
  const presets = zoomPresets();
  $("#zoom-out").disabled = stepZoom(state.zoom, -1, presets) === state.zoom;
  $("#zoom-in").disabled = stepZoom(state.zoom, 1, presets) === state.zoom;
  const wantPalette = state.tool === "highlighter" ? "highlighter" : "pen";
  if (state.paletteMode !== wantPalette) renderColorSwatches(wantPalette);
  const activeColor = wantPalette === "highlighter" ? state.highlightColor : state.color;
  const presetList = wantPalette === "highlighter" ? HIGHLIGHT_COLORS : COLORS;
  const shownSaved = wantPalette === "pen"
    ? state.savedColors.filter((c) => !presetList.some(([p]) => p === c)).slice(0, TOOLBAR_SAVED_COLORS)
    : [];
  const isCustomColor = !presetList.some(([c]) => c === activeColor) && !shownSaved.includes(activeColor);
  for (const b of document.querySelectorAll("[data-tool]")) b.setAttribute("aria-checked", String(b.dataset.tool === state.tool));
  for (const b of document.querySelectorAll("[data-color]")) b.setAttribute("aria-checked", String(b.dataset.color === activeColor));
  const customSwatch = $("#custom-color-swatch");
  if (customSwatch) {
    customSwatch.setAttribute("aria-checked", String(isCustomColor));
    const dot = customSwatch.querySelector("span");
    if (dot) dot.style.background = isCustomColor ? activeColor : "";
  }
  for (const b of document.querySelectorAll("[data-size]")) b.setAttribute("aria-checked", String(Number(b.dataset.size) === state.size));
  const emBtn = $("#eraser-mode");
  if (emBtn) {
    emBtn.hidden = state.tool !== "eraser";
    emBtn.dataset.mode = state.eraserMode;
    emBtn.textContent = state.eraserMode === "precision" ? "Precision" : "Whole";
  }
  const handBtn = $("#pen-only");
  const auto = !state.penOnly && state.penAuto;
  handBtn.setAttribute("aria-pressed", String(penMode()));
  handBtn.dataset.auto = String(auto);
  handBtn.title = state.penOnly
    ? "Pen only (locked): fingers scroll. Tap to write with your finger."
    : auto
      ? "Pen detected: fingers scroll. Tap to write with your finger."
      : "Fingers write. Tap to lock pen only (using a pen also switches it on).";
  canvas.style.cursor = state.tool === "eraser" ? "none" : (state.tool === "lasso" ? "default" : "crosshair");
  $("#menu-pin span").textContent = m.pinned ? "Unpin note" : "Pin note";
  $("#menu-lock span").textContent = state.noteLocked ? "Remove lock" : "Lock note…";
  $("#page-label").setAttribute("aria-expanded", String(state.pageStripOpen));
  $("#page-strip").hidden = !state.pageStripOpen;
  if (state.pageStripOpen) renderPageStrip();
  const sel = state.selection && state.selection.page === state.page ? state.selection : null;
  $("#selection-bar").hidden = !sel;
  if (sel) {
    const n = sel.indices.length;
    $("#selection-count").textContent = `${n} stroke${n === 1 ? "" : "s"} selected`;
  }
}

function renderPageStrip() {
  const m = state.model;
  const strip = $("#page-strip");
  if (!m) return;
  const tiles = [];
  for (let i = 0; i < m.pageCount; i++) {
    const tile = el("div", { class: `page-tile${i === state.page ? " active" : ""}` },
      el("button", {
        class: "page-tile-mv",
        type: "button",
        title: "Move page left",
        disabled: i === 0 ? "disabled" : null,
        onclick: () => {
          if (m.movePage(i, i - 1)) {
            if (state.page === i) state.page = i - 1;
            else if (state.page === i - 1) state.page = i;
            clearSelection();
            redraw(); updateUi(); scheduleSave();
          }
        },
      }, icon("left")),
      el("button", {
        class: "page-tile-go",
        type: "button",
        text: `Page ${i + 1}`,
        onclick: () => goToPage(i),
      }),
      el("button", {
        class: "page-tile-mv",
        type: "button",
        title: "Move page right",
        disabled: i === m.pageCount - 1 ? "disabled" : null,
        onclick: () => {
          if (m.movePage(i, i + 1)) {
            if (state.page === i) state.page = i + 1;
            else if (state.page === i + 1) state.page = i;
            clearSelection();
            redraw(); updateUi(); scheduleSave();
          }
        },
      }, icon("right")),
    );
    tiles.push(tile);
  }
  strip.replaceChildren(...tiles);
}

function goToPage(i, { broadcast = true } = {}) {
  if (!state.model) return;
  const next = Math.min(Math.max(i, 0), state.model.pageCount - 1);
  if (next === state.page) return;
  endStroke(null);
  clearSelection();
  state.page = next;
  stage.scrollTop = 0;
  redraw();
  updateUi();
  if (broadcast && state.liveClients > 1) {
    sendLive(state.model.id, { kind: "page", page: next });
  }
}

// -------------------------------------------------------------- pointers
function touchDistance() {
  const pts = [...state.touches.values()];
  if (pts.length < 2) return 0;
  return Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
}

/** Pen hover or contact. Hover only cancels a palm pan; contact also ends a pinch, so a pen held while pinching doesn't interrupt it. */
function notePenActivity(contact = true) {
  state.lastPenAt = Date.now();
  // Any pen touch or hover switches to pen mode, even straight after choosing finger writing.
  if (!penMode()) {
    state.penAuto = true;
    updateUi();
    toast("Pen detected: fingers now scroll. Tap the hand button to write with your finger.");
  }
  if (state.pan) state.pan = null;
  if (contact) endPinch();
}

// Pen mode: fingers scroll instead of writing. Using a pen (touch or hover) always turns it on;
// the hand button turns it off until the pen is used again, or locks it on.
// Only the lock is saved: after a reload, fingers write until a pen is used again.
function penMode() {
  return state.penOnly || state.penAuto;
}

function touchOpts(now) {
  return { activePointerType: state.activePointerType, lastPenAt: state.lastPenAt, now, cooldownMs: PEN_COOLDOWN_MS };
}

function touchMidpoint() {
  const [a, b] = [...state.touches.values()];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

/** Two fingers down: start a fluid pinch. The paper is scaled with CSS until the fingers lift. */
function startPinch() {
  const dist = touchDistance();
  if (dist <= 10) return;
  const r = paper.getBoundingClientRect();
  state.pinch = { zoom: state.zoom, dist0: dist, mid0: touchMidpoint(), origin: [r.left, r.top], frame: null, engaged: false };
  paper.style.transformOrigin = "0 0";
  paper.style.willChange = "transform";
}

function movePinch() {
  const p = state.pinch;
  if (!p || state.touches.size !== 2) return;
  if (!p.engaged) {
    // Deadzone: resting fingers or a palm edge never zoom; start from here so there's no jump.
    const mid = touchMidpoint();
    const dist = touchDistance();
    if (Math.abs(dist - p.dist0) < PAN_DEADZONE && Math.hypot(mid[0] - p.mid0[0], mid[1] - p.mid0[1]) < PAN_DEADZONE) return;
    p.engaged = true;
    p.dist0 = dist;
    p.mid0 = mid;
  }
  p.frame = pinchFrame(p, touchDistance(), touchMidpoint(), minZoom(), ZOOMS[ZOOMS.length - 1]);
  paper.style.transform = `translate(${p.frame.tx}px, ${p.frame.ty}px) scale(${p.frame.scale})`;
}

/** Commit the pinch: re-render sharply at the new zoom and keep the pinched spot under the fingers. */
function endPinch() {
  const p = state.pinch;
  if (!p) return;
  state.pinch = null;
  paper.style.transform = "";
  paper.style.willChange = "";
  const f = p.frame;
  if (!f) return;
  const before = paper.getBoundingClientRect();
  // Fraction of the page that sat under the starting midpoint.
  const fx = (p.mid0[0] - p.origin[0]) / Math.max(before.width, 1);
  const fy = (p.mid0[1] - p.origin[1]) / Math.max(before.height, 1);
  const mid = [p.origin[0] + f.tx + f.scale * (p.mid0[0] - p.origin[0]), p.origin[1] + f.ty + f.scale * (p.mid0[1] - p.origin[1])];
  state.zoom = f.zoom;
  layoutCanvas();
  const after = paper.getBoundingClientRect();
  stage.scrollLeft += after.left + fx * after.width - mid[0];
  stage.scrollTop += after.top + fy * after.height - mid[1];
  refreshCanvasRect();
  updateUi();
}

/**
 * True while a pen or mouse only hovers, which never draws. Hover that lasts also ends a stroke whose
 * pointerup never came. Firefox on Android delivers the last hover move after pointerdown, so hover
 * from before the pen landed is ignored, and any contact proves the pen is still down.
 * A pen that is down but not pressed yet starts its stroke once it is, from where it landed.
 */
function handleHover(e) {
  const active = state.activePointer !== null && state.activePointerType === e.pointerType;
  const hovering = isHovering(e, minInkPressure());
  if (active) {
    if (!hovering) state.hoverSince = null;
    else if (e.timeStamp > state.downAt) {
      state.hoverSince ??= e.timeStamp;
      if (e.pointerType === "mouse" || e.timeStamp - state.hoverSince >= PEN_LIFT_MS) {
        devReport(`${e.pointerType} stroke ended by hover b=${e.buttons} p=${e.pressure}`);
        endStroke(e);
        if (e.pointerType === "pen") state.pendingPen = { id: e.pointerId, landed: null };
      }
    }
  }
  const pending = state.pendingPen;
  if (!hovering && pending?.id === e.pointerId) {
    const landed = pending.landed && e.timeStamp - pending.landed.timeStamp <= LANDING_MS ? pending.landed : e;
    onPointerDown(landed, true);
  }
  return hovering;
}

/** A pen pressed no harder than this counts as hovering: far less than this hand writes with. */
function minInkPressure() {
  return Math.min(MIN_INK_PRESSURE, state.penCalibration ? state.penCalibration.lo / 2 : (state.penHand?.usual ?? 0.1) / 10);
}

/** Developer mode: log how fast a pen stroke's events and frames really come on this device. */
function startStrokeTiming(e) {
  state.strokeTiming = null;
  if (!state.devMode || e.pointerType !== "pen") return;
  const t = { gap: [], age: [], work: [], frame: [], hover: 0, late: 0 };
  let last = e.timeStamp;
  let lastFrame = 0;
  const frame = (now) => {
    if (state.strokeTiming !== timing) return;
    if (lastFrame) t.frame.push(now - lastFrame);
    lastFrame = now;
    requestAnimationFrame(frame);
  };
  const show = (list) => {
    const a = [...list].sort((x, y) => x - y);
    return a.length ? `${a[a.length >> 1].toFixed(1)}/${a[a.length - 1].toFixed(1)}` : "-";
  };
  const timing = {
    add(ev, began) {
      if (ev.pointerType !== "pen") return;
      if (isHovering(ev)) {
        if (ev.timeStamp > state.downAt) t.hover++;
        else t.late++;
        return;
      }
      t.gap.push(ev.timeStamp - last);
      last = ev.timeStamp;
      t.age.push(began - ev.timeStamp);
      t.work.push(performance.now() - began);
    },
    report() {
      state.strokeTiming = null;
      const usual = [...t.frame].sort((x, y) => x - y)[t.frame.length >> 1];
      const skipped = t.frame.filter((f) => f > usual * 1.5).length;
      devReport(`pen stroke tool=${state.activeTool} skipped=${skipped}/${t.frame.length} events=${t.gap.length} points=${state.stroke?.points.length ?? 0} first=${(t.gap[0] ?? 0).toFixed(0)}ms `
        + `median/max ms: gap=${show(t.gap.slice(1))} age=${show(t.age)} work=${show(t.work)} frame=${show(t.frame)} `
        + `hover=${t.hover} late=${t.late} raw=${state.usedRawUpdate} canvas=${canvas.width}x${canvas.height}`);
    },
  };
  state.strokeTiming = timing;
  requestAnimationFrame(frame);
}

function onPointerDown(e, pressed = false) {
  const m = state.model;
  if (!m) return;
  const now = Date.now();
  if (e.pointerType === "pen") {
    if (state.devMode) {
      // Tells "the app never got the pen" (stylus or tablet asleep) apart from "the app ignored it".
      const idle = state.lastPenDown ? Math.round((now - state.lastPenDown) / 1000) : null;
      if (idle === null || idle >= 60) devReport(`pen down after ${idle === null ? "page load" : `${idle}s`} p=${e.pressure} tool=${state.tool}`);
      if (state.activePointer !== null) devReport(`pen down while ${state.activePointerType} pointer ${state.activePointer} is still active`);
    }
    state.lastPenDown = now;
    const hovering = pressed !== true && isHovering(e, minInkPressure());
    notePenActivity(!hovering);
    state.pendingPen = hovering ? { id: e.pointerId, landed: e.pressure > 0 ? e : null } : null;
    if (hovering) return;
    // The pen wins over a stray touch stroke, which is dropped. A stroke whose pointerup got lost is
    // kept but ends here, so no line joins it to this one.
    if (state.activePointer !== null) endStroke(state.activePointerType === "touch" ? null : e);
  }
  const policy = touchPolicy(e, touchOpts(now));
  if (e.pointerType === "touch") {
    if (state.devMode) {
      devReport(`touch ${policy} w=${e.width} h=${e.height} p=${e.pressure} penMode=${penMode()} locked=${state.penOnly} activePointer=${state.activePointerType}`);
    }
    if (policy === "reject") return;
    state.touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (state.touches.size === 2) {
      if (state.activePointer !== null && state.activePointerType === "touch") endStroke(null);
      if (state.activePointer !== null) return;
      state.pan = null;
      startPinch();
      return;
    }
    if (state.touches.size > 2) return;
    if (policy === "gesture") return; // pen nearby: one finger neither draws nor scrolls
  }
  if (state.activePointer !== null) return;
  if (e.pointerType === "touch" && penMode()) {
    // Fingers scroll the page ourselves (with a deadzone so resting touches don't jiggle).
    if (!state.pan) {
      state.pan = { id: e.pointerId, x: e.clientX, y: e.clientY, left: stage.scrollLeft, top: stage.scrollTop, started: false };
      try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    }
    return;
  }
  if (e.pointerType === "mouse" && e.button !== 0) return;
  state.pan = null; // the pen always wins over a resting hand
  e.preventDefault();
  if (!state.canvasRect) refreshCanvasRect();
  const [x, y] = toPage(e);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    if (state.devMode) devReport(`${e.pointerType} down ignored: no page position`);
    return;
  }
  const isEraserEnd = e.button === 5 || (e.buttons & 32) === 32;
  state.activeTool = isEraserEnd ? "eraser" : state.tool;
  state.activePointer = e.pointerId;
  state.activePointerType = e.pointerType;
  state.hoverSince = null;
  state.downAt = e.timeStamp;
  penLift.start(e);
  startStrokeTiming(e);
  try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  if (state.activeTool === "lasso") {
    const sel = state.selection && state.selection.page === state.page ? state.selection : null;
    if (sel && sel.bounds && x >= sel.bounds.minX && x <= sel.bounds.maxX && y >= sel.bounds.minY && y <= sel.bounds.maxY) {
      sel.drag = { startX: x, startY: y, dx: 0, dy: 0 };
      redraw();
    } else {
      if (state.selection || state.lassoPath) clearSelection();
      state.lassoPath = [[x, y]];
      redraw();
      updateUi();
    }
  } else if (state.activeTool === "pen" || state.activeTool === "highlighter") {
    if (state.selection || state.lassoPath) {
      clearSelection();
      redraw(false);
    }
    state.lastPressure = null;
    state.shapeSnapped = false;
    state.shapeRefused = false;
    state.shapeLastPt = [x, y];
    clearTimeout(state.shapeTimer);
    const p = inkPressure(e, null);
    state.lastPressure = p;
    state.pressures = [];
    state.drawnSegs = 0;
    state.tipRect = null;
    state.settleBy = pixelRounding(e, state.scale * state.pxSize);
    state.usedRawUpdate = false;
    state.stroke = state.activeTool === "highlighter"
      ? { id: makeStrokeId(), color: state.highlightColor, size: Math.min(state.size * 5, 36), alpha: 0.48, points: [roundPoint(x, y, 0.5)] }
      : { id: makeStrokeId(), color: state.color, size: state.size, points: [roundPoint(x, y, p)] };
    flushInkNow();
    emitLiveStroke("stroke-live", state.stroke, true);
  } else {
    if (state.selection || state.lassoPath) clearSelection();
    m.beginErase(state.page);
    state.lastErase = [x, y];
    eraseAt(x, y);
  }
}

/** Half a screen pixel in page units if this browser rounds pen positions to whole ones, else 0. */
function pixelRounding(e, cssPerUnit) {
  const dpr = window.devicePixelRatio || 1;
  const whole = (v) => Math.abs(v * dpr - Math.round(v * dpr)) < 0.001;
  return e.pointerType === "pen" && whole(e.clientX) && whole(e.clientY) ? 0.5 / (cssPerUnit * dpr) : 0;
}

function scheduleShapeSnap() {
  clearTimeout(state.shapeTimer);
  if (!state.shapeSnap || state.shapeSnapped || state.shapeRefused || !state.stroke || state.stroke.points.length < 5) return;
  state.shapeTimer = setTimeout(() => {
    if (!state.stroke || state.shapeSnapped) return;
    const snapped = detectShape(state.stroke.points);
    if (snapped) {
      state.shapeRaw = state.stroke.points;
      state.stroke.points = snapped.points;
      state.shapeSnapped = true;
      redraw(true);
      emitLiveStroke("stroke-live", state.stroke, true);
    }
  }, 380);
}

/** The samples of a move that really touched the page, whatever the tool. */
function contactSamples(e, landedAt = state.downAt, lightest = minInkPressure()) {
  const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
  const touching = [];
  for (const ev of events.length ? events : [e]) {
    // Android Chrome can put samples from before the pen landed, and hovering ones, into a stroke's first batch.
    if (ev.timeStamp < landedAt) continue;
    if (e.pointerType !== "pen") touching.push(ev);
    else if (ev.pressure > lightest) touching.push(...penLift.add(ev));
  }
  return touching;
}

const penLift = new PenLift();

function onPointerRawUpdate(e) {
  if (handleHover(e)) return;
  if (e.pointerId !== state.activePointer) return;
  if ((state.activeTool !== "pen" && state.activeTool !== "highlighter") || !state.stroke) return;
  if (e.pointerType === "pen") notePenActivity();
  state.usedRawUpdate = true;
  for (const ev of penLift.ink(contactSamples(e))) addPoint(ev);
  flushInkNow();
  emitLiveStroke("stroke-live", state.stroke, false);
}

function onPointerMove(e) {
  const began = performance.now();
  movePointer(e);
  state.strokeTiming?.add(e, began);
}

function movePointer(e) {
  const now = Date.now();
  const hovering = handleHover(e);
  if (e.pointerType === "pen") {
    notePenActivity(!hovering);
  } else if (e.pointerType === "touch") {
    const policy = touchPolicy(e, touchOpts(now));
    if (policy !== "ok") {
      if (state.pan && e.pointerId === state.pan.id) state.pan = null;
      if (e.pointerId === state.activePointer && state.activePointerType === "touch") endStroke(null);
      // A finger of a (possible) pinch stays tracked while the pen is only near.
      if (policy === "reject" || !state.touches.has(e.pointerId)) {
        state.touches.delete(e.pointerId);
        return;
      }
      state.touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (state.pinch) movePinch();
      return;
    }
  }
  if (e.pointerType === "touch" && state.touches.has(e.pointerId)) {
    state.touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (state.pinch) {
      movePinch();
      return;
    }
  }
  if (state.pan && e.pointerId === state.pan.id) {
    const dx = e.clientX - state.pan.x;
    const dy = e.clientY - state.pan.y;
    if (!state.pan.started) {
      if (Math.hypot(dx, dy) < PAN_DEADZONE) return;
      state.pan.started = true;
      state.pan.x = e.clientX;
      state.pan.y = e.clientY;
      state.pan.left = stage.scrollLeft;
      state.pan.top = stage.scrollTop;
      return;
    }
    stage.scrollLeft = state.pan.left - dx;
    stage.scrollTop = state.pan.top - dy;
    return;
  }
  updateEraserCursor(e);
  if (hovering || e.pointerId !== state.activePointer) return;
  e.preventDefault();
  if (state.activeTool === "lasso") {
    const at = contactSamples(e).pop();
    if (!at) return;
    const [x, y] = toPage(at);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (state.selection && state.selection.drag) {
      state.selection.drag.dx = x - state.selection.drag.startX;
      state.selection.drag.dy = y - state.selection.drag.startY;
      redraw(false);
    } else if (state.lassoPath) {
      const last = state.lassoPath[state.lassoPath.length - 1];
      if (Math.hypot(x - last[0], y - last[1]) >= 4) {
        state.lassoPath.push([x, y]);
        redraw(false);
      }
    }
  } else if ((state.activeTool === "pen" || state.activeTool === "highlighter") && state.stroke) {
    if (!state.usedRawUpdate) {
      for (const ev of penLift.ink(contactSamples(e))) addPoint(ev);
      flushInkNow();
      emitLiveStroke("stroke-live", state.stroke, false);
    }
  } else if (state.activeTool === "eraser") {
    const r = eraserRadius();
    const stepGap = Math.max(r * 0.75, 6);
    const pts = [];
    for (const ev of contactSamples(e)) {
      const [x, y] = toPage(ev);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const [lx, ly] = state.lastErase;
      const dist = Math.hypot(x - lx, y - ly);
      const steps = Math.min(Math.max(1, Math.ceil(dist / stepGap)), 32);
      for (let s = 1; s <= steps; s++) {
        pts.push([lx + ((x - lx) * s) / steps, ly + ((y - ly) * s) / steps]);
      }
      state.lastErase = [x, y];
    }
    if (pts.length && state.model.eraseAlongPath(state.page, pts, r, { snapshot: false, mode: state.eraserMode })) {
      redraw(true);
    }
  }
}

function addPoint(ev) {
  const s = state.stroke;
  const [rx, ry] = toPage(ev);
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) return;
  if (state.shapeSnapped) {
    const [hx, hy] = state.shapeRaw[state.shapeRaw.length - 1];
    if (Math.hypot(rx - hx, ry - hy) < WRITE_ON) return;
    // The pen writes on, so that was a pause in a word, not a finished shape: bring the writing back.
    s.points = state.shapeRaw;
    state.shapeSnapped = false;
    state.shapeRefused = true;
    redraw(true);
  }
  const last = s.points[s.points.length - 1];
  if (ev.pointerType === "pen") state.pressures.push(ev.pressure);
  const p = inkPressure(ev, state.lastPressure);
  // Active pens track raw 1:1 hardware coordinates (zero smoothing lag); touch/mouse uses adaptive smoothing.
  const [x, y] = ev.pointerType === "pen" ? [rx, ry] : smoothPoint(last, [rx, ry, p]);
  if (Math.hypot(x - last[0], y - last[1]) < MIN_POINT_GAP) return;
  if (s.points.length >= 19000) return; // stay under the server's per-stroke limit
  state.lastPressure = p;
  s.points.push(roundPoint(x, y, p));
  if (s.points.length <= 4 && ev.timeStamp - state.downAt < GLITCH_MS && deglitchStrokeStart(s.points)) redraw(true);
  if (state.settleBy) settlePoint(s.points, s.points.length - 3, state.settleBy);
  if (!state.shapeLastPt || Math.hypot(x - state.shapeLastPt[0], y - state.shapeLastPt[1]) > 8) {
    state.shapeLastPt = [x, y];
    scheduleShapeSnap();
  }
}

/** How firmly this sample lays down its ink, 0 to 1. A highlighter's is always even. */
function inkPressure(ev, previous) {
  if (state.activeTool === "highlighter") return 0.5;
  return normalisePressure(ev.pointerType, ev.pressure, previous, state.penCalibration, state.penHand);
}

/** The pen lifted. What it did in the air is dropped, but its line runs on to about where it left the paper. */
function runOut() {
  if (penLift.turnedAt()) return;
  for (const ev of penLift.waiting) addPoint(ev);
  const { points } = state.stroke;
  const [first] = penLift.held;
  if (points.length < 2 || state.shapeSnapped || !first || !penLift.end) return;
  const { share, pressure } = penLift.end;
  const [[bx, by], [ax, ay]] = points.slice(-2);
  const [x, y] = toPage(first);
  const [dx, dy, ex, ey] = [x - ax, y - ay, ax - bx, ay - by];
  const far = Math.hypot(dx, dy);
  // A pen that turned first was off to the next letter: there, this would leave a hook.
  if (far * share < MIN_POINT_GAP || !(dx * ex + dy * ey > 0.7 * far * Math.hypot(ex, ey))) return;
  points.push(roundPoint(ax + dx * share, ay + dy * share, inkPressure({ pointerType: "pen", pressure }, state.lastPressure)));
}

function eraseAt(x, y) {
  if (state.model.eraseAt(state.page, x, y, eraserRadius(), { snapshot: false, mode: state.eraserMode })) {
    redraw();
    scheduleSave();
  }
}

function onPointerUp(e) {
  if (e.pointerType === "pen") {
    notePenActivity();
    state.pendingPen = null;
  }
  if (e.pointerType === "touch") {
    state.touches.delete(e.pointerId);
    if (state.touches.size < 2) endPinch();
  }
  if (state.pan && e.pointerId === state.pan.id) {
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    state.pan = null;
  }
  if (e.pointerId !== state.activePointer) return;
  // A touch cancelled by the browser (it decided to scroll) should not draw.
  const keep = !(e.type === "pointercancel" && e.pointerType === "touch");
  endStroke(keep ? e : null);
}

function endStroke(e) {
  const m = state.model;
  clearTimeout(state.shapeTimer);
  if (state.activePointer !== null) {
    try { canvas.releasePointerCapture(state.activePointer); } catch { /* already released */ }
  }
  state.activePointer = null;
  state.activePointerType = null;
  state.strokeTiming?.report();
  if (!m) {
    state.stroke = null;
    state.lassoPath = null;
    return;
  }
  if (state.activeTool === "lasso") {
    if (state.selection && state.selection.drag) {
      const { dx, dy } = state.selection.drag;
      state.selection.drag = null;
      if (e && (Math.abs(dx) > 1 || Math.abs(dy) > 1)) {
        if (m.moveStrokes(state.page, state.selection.indices, dx, dy)) {
          const picked = state.selection.indices.map((idx) => m.pages[state.page].strokes[idx]).filter(Boolean);
          state.selection.bounds = selectionBounds(picked);
          scheduleSave();
        }
      }
      redraw();
    } else if (state.lassoPath) {
      const poly = state.lassoPath;
      state.lassoPath = null;
      if (e && poly.length >= 3) {
        const strokes = m.pages[state.page].strokes;
        const indices = [];
        for (let i = 0; i < strokes.length; i++) {
          if (strokeInLasso(strokes[i], poly)) indices.push(i);
        }
        if (indices.length) {
          const picked = indices.map((idx) => strokes[idx]);
          state.selection = { page: state.page, indices, bounds: selectionBounds(picked), drag: null };
        }
      }
      redraw();
    }
  } else if ((state.activeTool === "pen" || state.activeTool === "highlighter") && state.stroke) {
    if (e) runOut();
    const s = state.stroke;
    const wasDrawnSegs = state.drawnSegs;
    state.stroke = null;
    state.drawnSegs = 0;
    state.shapeSnapped = false;
    if (e) {
      const hand = learnHand(state.penHand, state.pressures);
      if (hand !== state.penHand) {
        state.penHand = hand;
        savePrefs();
      }
      if (m.addStroke(state.page, s)) {
        emitLiveStroke("stroke-end", s, true);
        scheduleSave();
      }
      if (!state.committedDirty) {
        state.shown?.strokes.push(s);
        if (s.alpha && s.alpha < 1) {
          // O(1) highlighter commit: draw only this stroke onto committedCanvas.
          committedCtx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
          prepare(committedCtx);
          drawStroke(committedCtx, s);
          redraw(false);
        } else if (wet) {
          wet.lift(s, wetView());
        } else {
          // O(1) opaque pen commit: paint only the tail.
          restoreTip();
          const total = segmentCount(s.points.length);
          committedCtx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
          prepare(committedCtx);
          ctx.setTransform(state.scale, 0, 0, state.scale, 0, 0);
          prepare(ctx);
          for (let i = wasDrawnSegs; i < total; i++) {
            drawSegment(committedCtx, s, i, true);
            drawSegment(ctx, s, i, true);
          }
          if (state.remoteLive.size > 0) redraw(false);
        }
        state.liveRect = null;
      } else {
        redraw(true);
      }
    } else {
      redraw(true);
    }
    state.activeTool = null;
    updateUndoRedo();
    return;
  } else if (state.activeTool === "eraser") {
    m.endErase(state.page);
    if (m.hasUnsaved()) scheduleSave();
    state.activeTool = null;
    updateUndoRedo();
    return;
  }
  state.activeTool = null;
  updateUi();
}

function updateEraserCursor(e) {
  if (state.tool !== "eraser" || e.pointerType === "touch") {
    if (!eraserCursor.hidden) eraserCursor.hidden = true;
    return;
  }
  const r = state.canvasRect || refreshCanvasRect();
  const d = (eraserRadius() * 2 * r.width) / pageDims()[0];
  eraserCursor.hidden = false;
  eraserCursor.style.width = `${d}px`;
  eraserCursor.style.height = `${d}px`;
  eraserCursor.style.transform = `translate(${e.clientX - r.left - d / 2}px, ${e.clientY - r.top - d / 2}px)`;
}

// ---------------------------------------------------------------- saving
function setStatus(kind, detail = "") {
  const box = $("#status");
  const map = {
    saved: ["check", "Saved"],
    saving: ["redo", "Saving…"],
    unsaved: ["pen", "Unsaved changes"],
    offline: ["cloud-off", "Saved on this device · will sync"],
    error: ["alert", detail ? `Not saved: ${detail}` : "Not saved"],
    conflict: ["alert", "Changed on another device"],
  };
  const [ic, text] = map[kind] || map.saved;
  box.dataset.state = kind;
  box.querySelector("use").setAttribute("href", `#i-${ic}`);
  box.querySelector(".status-text").textContent = text;
  box.title = text;
}

function scheduleSave(delay = SAVE_DELAY) {
  const m = state.model;
  if (!m) return;
  state.saveBlocked = false;
  if (!state.firstUnsavedAt) state.firstUnsavedAt = Date.now();
  if (!state.saving.has(m)) setStatus("unsaved");
  clearTimeout(state.saveTimer);
  const waited = Date.now() - state.firstUnsavedAt;
  const wait = waited > SAVE_MAX_WAIT ? 0 : delay;
  state.saveTimer = setTimeout(() => saveNow(), wait);
}

/** The note as a PDF file, made on this device so it works without the PC. */
async function notePdf(m) {
  const pages = [];
  for (const page of m.toPayload().pages) {
    const c = drawPicture({ page, background: m.background, landscape: m.landscape, paper: m.paper });
    const { width: w, height: h } = c;
    const data = await encodePicture(c, "image/jpeg", 0.88);
    pages.push({ jpg: Uint8Array.from(atob(data.split(",")[1]), (c) => c.charCodeAt(0)), w, h });
  }
  const title = m.title || "Note";
  const name = `${title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Note"}.pdf`;
  return new File([buildPdf(pages, title)], name, { type: "application/pdf" });
}

function downloadFile(file) {
  const a = el("a", { href: URL.createObjectURL(file), download: file.name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/** Render the page pictures the PC stores for each page in `indices` into `payload.images`. */
async function addPageImages(payload, indices) {
  payload.images = {};
  const { background, landscape, paper: tint } = payload;
  for (const i of indices) {
    payload.images[String(i)] = await pagePictures({ page: payload.pages[i], background, landscape, paper: tint });
    if (indices.length > 1) await nextFrame();
  }
}

/** Keep a draft in this device's storage. Full storage must not stop saving to the PC. */
async function saveDraft(m) {
  try {
    await vault.saveLocalDraft(m, { dirty: true });
  } catch (err) {
    devReport(`draft not stored: ${err.name}: ${err.message}`);
    toast("This device's storage is full, so new writing may be lost. Free some space.", { error: true, ms: 6000 });
  }
}

async function saveNow({ immediate = false } = {}) {
  const m = state.model;
  if (!m || state.saving.has(m) || state.saveBlocked || !m.hasUnsaved()) return false;
  // Never run heavy image encoding mid-stroke, mid-erase, or right between letters.
  if (!immediate && (state.activePointer !== null || (state.lastPenAt && Date.now() - state.lastPenAt < 500))) {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => saveNow(), 550);
    return false;
  }
  clearTimeout(state.saveTimer);
  state.saving.add(m);
  setStatus("saving");
  writeBackup(m);
  await saveDraft(m);
  await refreshPendingCount();
  if (isLocalNoteId(m.id)) {
    // Offline-created note: try promoting & syncing to the PC now, or stay safely queued.
    state.saving.delete(m);
    const synced = await syncOfflineQueue();
    if (!synced && state.model === m) {
      setStatus("offline");
    }
    return synced > 0;
  }
  const counter = m.changeCounter;
  const allDirty = [...m.dirtyPages].filter((i) => i < m.pageCount).sort((a, b) => a - b);
  const dirty = allDirty.slice(0, MAX_IMAGES_PER_SAVE);
  const payload = m.toPayload();
  if (state.forceNext) payload.force = true;
  try {
    // Check first, rather than draw page images for a PC that isn't there.
    if (!pcReachable) await api("GET", "/api/health", undefined, { timeout: 4000 });
    await addPageImages(payload, dirty);
    const meta = await api("PUT", `/api/notes/${encodeURIComponent(m.id)}`, payload, { timeout: 120000 });
    const batchComplete = dirty.length === allDirty.length;
    m.markSaved(dirty, batchComplete ? counter : -1, meta.revision);
    if (!batchComplete) {
      // Only clear the pages we actually uploaded in this batch.
      for (const p of dirty) {
        if (p < m._pageChange.length && m._pageChange[p] <= counter) m.dirtyPages.delete(p);
      }
    }
    // Keep the safety copy & IndexedDB vault in step even if the user has left this note.
    if (m.hasUnsaved()) {
      writeBackup(m);
      await saveDraft(m);
    } else {
      clearBackup(m.id);
      await vault.markSynced(m.id, { meta, strokes: { format: 1, pages: payload.pages } });
    }
    await refreshPendingCount();
    if (state.model !== m) return true;
    state.forceNext = false;
    state.retryDelay = 0;
    if (m.hasUnsaved()) {
      setStatus("unsaved");
    } else {
      state.firstUnsavedAt = 0;
      setStatus("saved");
    }
    return true;
  } catch (err) {
    if (state.model !== m) return false;
    if (err instanceof ApiError && err.status === 401) {
      state.saveBlocked = true;
      openLockDialog();
    } else if (err instanceof ApiError && err.status === 423) {
      // The unlock ran out while the note was open: changes stay on this device until the PIN is entered.
      state.saveBlocked = true;
      askNotePin().then((ok) => {
        if (!ok || state.model !== m) return;
        state.saveBlocked = false;
        scheduleSave(0);
      });
    } else if (err instanceof ApiError && err.status === 409) {
      // Auto-merge concurrent edits by stroke ID instead of interrupting with a conflict banner.
      const merged = await autoMergeOnConflict(m);
      if (merged) {
        return false;
      }
      state.saveBlocked = true;
      setStatus("conflict");
      $("#conflict").hidden = false;
    } else if (err instanceof NetworkError || (err instanceof ApiError && err.status >= 500)) {
      if (err instanceof NetworkError) setStatus("offline");
      else setStatus("error", err.message);
      state.retryDelay = Math.min(Math.max(2000, state.retryDelay * 2), 30000);
      clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => saveNow(), state.retryDelay);
    } else {
      state.saveBlocked = true;
      setStatus("error", err.message);
      toast(`Couldn't save: ${err.message}. Your changes are kept on this tablet.`, { error: true, ms: 6000 });
    }
    return false;
  } finally {
    state.saving.delete(m);
    const cur = state.model;
    if (cur && cur.hasUnsaved() && !state.saveBlocked && !state.retryDelay) scheduleSave();
  }
}

function backupKey(id) {
  return BACKUP_PREFIX + id;
}

function writeBackup(m = state.model) {
  if (!m || !m.hasUnsaved()) return;
  try {
    localStorage.setItem(backupKey(m.id), JSON.stringify(m.toBackup()));
  } catch {
    toast("This tablet's storage is full, so unsaved changes can't be kept if the page closes.", { error: true });
  }
}

function readBackup(id) {
  try {
    const raw = localStorage.getItem(backupKey(id));
    if (!raw) return null;
    const b = JSON.parse(raw);
    return b && b.id === id && Array.isArray(b.pages) ? b : null;
  } catch {
    return null;
  }
}

function clearBackup(id) {
  try { localStorage.removeItem(backupKey(id)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- wiring
function applyChosenColor(hex) {
  const c = normalizeHex(hex);
  if (!c) return;
  if (state.tool === "highlighter") state.highlightColor = c;
  else state.color = c;
  if (state.selection && state.model && state.selection.page === state.page) {
    if (state.model.recolorStrokes(state.page, state.selection.indices, c)) {
      redraw(); scheduleSave();
    }
  } else if (state.tool === "eraser" || state.tool === "lasso") {
    state.tool = "pen";
  }
  savePrefs();
  updateUi();
}

function renderColorSwatches(mode = state.tool === "highlighter" ? "highlighter" : "pen") {
  state.paletteMode = mode;
  const list = (mode === "highlighter" ? HIGHLIGHT_COLORS : COLORS).filter(([c]) => !state.hiddenDefaults.includes(c));
  const all = mode === "pen"
    ? [
        ...list,
        ...state.savedColors
          .filter((c) => !list.some(([p]) => p === c))
          .slice(0, TOOLBAR_SAVED_COLORS)
          .map((c) => [c, `Custom ${c.toUpperCase()}`]),
      ]
    : list;
  const nodes = all.map(([c, name]) => {
    const b = el("button", { class: "swatch", type: "button", role: "radio", title: name, "aria-label": name, "data-color": c }, el("span"));
    b.firstChild.style.background = c;
    b.addEventListener("click", () => applyChosenColor(c));
    return b;
  });
  const customBtn = el("button", {
    id: "custom-color-swatch",
    class: "swatch swatch-custom",
    type: "button",
    role: "radio",
    title: "Custom rainbow colour wheel & hex picker",
    "aria-label": "Custom colour picker",
    "aria-checked": "false",
  }, el("span"));
  customBtn.addEventListener("click", () => openColorDialog("ink"));
  nodes.push(customBtn);
  $("#colors").replaceChildren(...nodes);
}

// --------------------------------------------------------- rainbow colour wheel
const pickerState = { h: 0, s: 1, v: 1, wheelCache: null, dragging: false };

function buildWheelCache(size) {
  const off = document.createElement("canvas");
  off.width = size;
  off.height = size;
  const wctx = off.getContext("2d");
  const img = wctx.createImageData(size, size);
  const data = img.data;
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > r) continue;
      const sat = dist / r;
      let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (deg < 0) deg += 360;
      const hex = hsvToHex(deg, sat, 1);
      const idx = (y * size + x) * 4;
      data[idx] = parseInt(hex.slice(1, 3), 16);
      data[idx + 1] = parseInt(hex.slice(3, 5), 16);
      data[idx + 2] = parseInt(hex.slice(5, 7), 16);
      // Smooth 1.5px anti-aliased outer edge
      data[idx + 3] = dist > r - 1.5 ? Math.round(((r - dist) / 1.5) * 255) : 255;
    }
  }
  wctx.putImageData(img, 0, 0);
  return off;
}

function drawColorWheel() {
  const c = $("#color-wheel");
  if (!c) return;
  const wctx = c.getContext("2d");
  const size = c.width;
  if (!pickerState.wheelCache || pickerState.wheelCache.width !== size) {
    pickerState.wheelCache = buildWheelCache(size);
  }
  wctx.clearRect(0, 0, size, size);
  wctx.drawImage(pickerState.wheelCache, 0, 0);
  // Darken wheel subtly to match selected brightness
  if (pickerState.v < 1) {
    wctx.save();
    wctx.beginPath();
    wctx.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2);
    wctx.fillStyle = `rgba(0, 0, 0, ${1 - pickerState.v})`;
    wctx.fill();
    wctx.restore();
  }
  // Draw crisp selection reticle
  const r = size / 2 - 2;
  const rad = (pickerState.h * Math.PI) / 180;
  const rx = size / 2 + Math.cos(rad) * pickerState.s * r;
  const ry = size / 2 + Math.sin(rad) * pickerState.s * r;
  wctx.save();
  wctx.beginPath();
  wctx.arc(rx, ry, 8, 0, Math.PI * 2);
  wctx.fillStyle = hsvToHex(pickerState.h, pickerState.s, pickerState.v);
  wctx.fill();
  wctx.lineWidth = 2.5;
  wctx.strokeStyle = "#ffffff";
  wctx.stroke();
  wctx.beginPath();
  wctx.arc(rx, ry, 9.5, 0, Math.PI * 2);
  wctx.lineWidth = 1.2;
  wctx.strokeStyle = "rgba(0,0,0,0.6)";
  wctx.stroke();
  wctx.restore();
}

function syncColorDialogUi({ fromHexInput = false } = {}) {
  const hex = hsvToHex(pickerState.h, pickerState.s, pickerState.v);
  $("#color-preview").style.background = hex;
  if (!fromHexInput) $("#color-hex").value = hex.toUpperCase();
  $("#color-val").value = String(Math.round(pickerState.v * 100));
  drawColorWheel();
}

// Built-in colours for the current pen or highlighter; × hides one, Restore brings them all back.
function renderDefaultColorsInDialog() {
  const all = state.paletteMode === "highlighter" ? HIGHLIGHT_COLORS : COLORS;
  const shown = all.filter(([c]) => !state.hiddenDefaults.includes(c));
  const changed = () => {
    savePrefs();
    renderDefaultColorsInDialog();
    renderColorSwatches(state.paletteMode);
    updateUi();
  };
  const nodes = shown.map(([hex, name]) => {
    const pick = el("button", {
      class: "saved-swatch-btn", type: "button", title: `Use ${name}`, "aria-label": `Use ${name}`,
      onclick: () => {
        Object.assign(pickerState, hexToHsv(hex));
        syncColorDialogUi();
      },
    });
    pick.style.background = hex;
    const del = el("button", {
      class: "saved-swatch-del", type: "button", title: `Remove ${name}`, "aria-label": `Remove ${name}`, text: "×",
      onclick: (e) => {
        e.stopPropagation();
        state.hiddenDefaults = [...state.hiddenDefaults, hex];
        changed();
      },
    });
    return el("div", { class: "saved-swatch-wrap" }, pick, del);
  });
  if (shown.length < all.length) {
    nodes.push(el("button", {
      class: "btn btn-small", type: "button", text: "Restore",
      title: "Bring back the removed built-in colours",
      onclick: () => {
        const mine = new Set(all.map(([c]) => c));
        state.hiddenDefaults = state.hiddenDefaults.filter((c) => !mine.has(c));
        changed();
      },
    }));
  }
  $("#default-colors-list").replaceChildren(...nodes);
}

function renderSavedColorsInDialog() {
  const list = $("#saved-colors-list");
  if (!list) return;
  if (!state.savedColors.length) {
    list.replaceChildren(el("span", { class: "settings-hint", text: "No saved colours yet. Click + Save above to keep your favourites." }));
    return;
  }
  list.replaceChildren(...state.savedColors.map((hex) => {
    const pick = el("button", {
      class: "saved-swatch-btn",
      type: "button",
      title: `Use ${hex.toUpperCase()}`,
      "aria-label": `Use ${hex.toUpperCase()}`,
      onclick: () => {
        const hsv = hexToHsv(hex);
        pickerState.h = hsv.h;
        pickerState.s = hsv.s;
        pickerState.v = hsv.v;
        // Bump recently used saved colour to the front so the toolbar keeps your top 4.
        state.savedColors = [hex, ...state.savedColors.filter((c) => c !== hex)].slice(0, MAX_SAVED_COLORS);
        savePrefs();
        renderSavedColorsInDialog();
        renderColorSwatches();
        syncColorDialogUi();
      },
    });
    pick.style.background = hex;
    const del = el("button", {
      class: "saved-swatch-del",
      type: "button",
      title: `Remove ${hex.toUpperCase()}`,
      "aria-label": `Remove ${hex.toUpperCase()}`,
      text: "×",
      onclick: (e) => {
        e.stopPropagation();
        state.savedColors = state.savedColors.filter((c) => c !== hex);
        savePrefs();
        renderSavedColorsInDialog();
        renderColorSwatches();
        updateUi();
      },
    });
    return el("div", { class: "saved-swatch-wrap" }, pick, del);
  }));
}

function pickFromWheelEvent(e) {
  const c = $("#color-wheel");
  const rect = c.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return;
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const r = rect.width / 2 - 2;
  const dx = e.clientX - rect.left - cx;
  const dy = e.clientY - rect.top - cy;
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  pickerState.h = deg;
  pickerState.s = Math.min(Math.hypot(dx, dy) / Math.max(r, 1), 1);
  if (pickerState.v < 0.08) pickerState.v = 0.85;
  syncColorDialogUi();
}

// The colour wheel serves the pens and the paper; this says which one "Use colour" applies to.
let colorTarget = "ink";

function syncPaperButton() {
  $("#paper-btn").firstElementChild.style.background = state.model?.paper || "#ffffff";
}

function setPaperColor(hex) {
  if (!state.model) return;
  state.model.setPaper(hex, state.page);
  redraw();
  updateUi();
  scheduleSave();
}

function openColorDialog(target = "ink") {
  colorTarget = target;
  $("#color-white").hidden = target !== "paper";
  $("#default-colors-block").hidden = target === "paper";
  if (target !== "paper") renderDefaultColorsInDialog();
  const active = target === "paper" ? state.model?.paper || "#ffffff" : state.tool === "highlighter" ? state.highlightColor : state.color;
  const hsv = hexToHsv(active);
  pickerState.h = hsv.h;
  pickerState.s = hsv.s;
  pickerState.v = hsv.v;
  $("#color-dialog-title").textContent =
    target === "paper" ? "Paper colour" : state.tool === "highlighter" ? "Custom highlighter colour" : "Custom pen colour";
  renderSavedColorsInDialog();
  syncColorDialogUi();
  openDialog($("#color-dialog"));
}

function buildToolbar() {
  renderColorSwatches("pen");
  $("#sizes").replaceChildren(...SIZES.map(([s, name]) => {
    const dot = el("span", { class: "size-dot" });
    const d = Math.round(4 + s * 2);
    dot.style.width = `${d}px`;
    dot.style.height = `${d}px`;
    const b = el("button", { class: "tool-btn", type: "button", role: "radio", title: name, "aria-label": `${name} size`, "data-size": String(s) }, dot);
    b.addEventListener("click", () => { state.size = s; savePrefs(); updateUi(); });
    return b;
  }));
}

function act(fn) {
  return () => {
    if (!state.model) return;
    fn(state.model);
    redraw();
    updateUi();
  };
}

function closeMenu() {
  $("#menu").hidden = true;
  $("#menu-btn").setAttribute("aria-expanded", "false");
}

async function menuAction(action) {
  closeMenu();
  const m = state.model;
  if (!m) return;
  if (action === "toggle-lock") {
    await toggleNoteLock(m);
  } else if (action === "toggle-pin") {
    m.setPinned(!m.pinned);
    updateUi();
    scheduleSave(0);
    toast(m.pinned ? "Note pinned" : "Note unpinned");
  } else if (action === "notebook") {
    openFolderDialog("move");
  } else if (action === "pdf") {
    if (!pcReachable || isLocalNoteId(m.id)) {
      downloadFile(await notePdf(m));
      toast("PDF downloaded.");
      return;
    }
    const url = `/api/notes/${encodeURIComponent(m.id)}/note.pdf`;
    if (!m.hasUnsaved() && m.revision > 0) {
      window.open(url, "_blank", "noopener");
      return;
    }
    // Open synchronously during the user gesture so mobile browsers don't block the popup.
    const win = window.open("about:blank", "_blank");
    if (win) win.opener = null;
    if (m.revision === 0 && !m.hasUnsaved()) m.dirtyPages.add(0);
    const ok = await saveNow();
    if (ok && m.revision > 0) {
      if (win) win.location.href = url;
      else window.open(url, "_blank", "noopener");
    } else {
      if (win) win.close();
      downloadFile(await notePdf(m));
      toast("PDF downloaded.");
    }
  } else if (action === "share") {
    await shareNote(m);
  } else if (action === "clear-page") {
    const page = state.page; // another device can turn the page while the question is open
    if (await confirmDialog("Clear this page?", "Everything on this page will be erased. You can undo this.", "Clear page")) {
      m.clearPage(page);
      redraw(); updateUi(); scheduleSave();
    }
  } else if (action === "delete-page") {
    const only = m.pageCount === 1;
    const page = state.page;
    const msg = only
      ? "This is the only page, so it will be cleared instead. You can undo this."
      : `Page ${page + 1} will be removed from this note. Undo brings it back until you leave the note. If it was saved to your PC, you can restore it from Settings for 30 days.`;
    if (await confirmDialog("Delete this page?", msg, only ? "Clear page" : "Delete page")) {
      m.deletePage(page);
      state.page = Math.min(page, m.pageCount - 1);
      redraw(); updateUi(); scheduleSave();
      if (!only) toast("Page deleted. Undo brings it back.");
    }
  } else if (action === "delete-note") {
    await deleteNote(m.id, m.title);
  }
}

// Developer mode: this device's errors are kept (capped) from page load and sent to the PC's
// log once the PC says developer mode is on, so problems before a connection still arrive.
const devLog = [];
let devFlushing = false;
function devReport(msg) {
  devLog.push(`${new Date().toISOString()} ${msg}`);
  if (devLog.length > 300) devLog.shift();
  flushDevLog();
}
async function flushDevLog() {
  if (!state.devMode || devFlushing || !devLog.length) return;
  devFlushing = true;
  const entries = devLog.splice(0, 100);
  try {
    const res = await fetch("/api/debug/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    devLog.unshift(...entries);
    devFlushing = false;
    return;
  }
  devFlushing = false;
  flushDevLog();
}
function startDevLog() {
  onApiFailure(devReport);
  window.addEventListener("error", (e) => devReport(`script error: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}`));
  window.addEventListener("unhandledrejection", (e) => devReport(`unhandled: ${e.reason?.stack || e.reason}`));
  window.addEventListener("online", () => devReport("browser says online"));
  window.addEventListener("offline", () => devReport("browser says offline"));
  devReport(`page ${location.href} secure=${window.isSecureContext} online=${navigator.onLine} ` +
    `sw=${Boolean(navigator.serviceWorker?.controller)} share=${typeof navigator.share} ua=${navigator.userAgent}`);
  const learn = () => api("GET", "/api/settings").then((i) => { state.devMode = Boolean(i.dev_mode); flushDevLog(); }).catch(() => {});
  learn();
  setInterval(() => (state.devMode ? flushDevLog() : learn()), 30000);
}

async function secureUrl() {
  const url = new URL(location.href);
  url.protocol = "https:";
  // Android often can't resolve .local names over https; the PC's LAN address always works.
  if (url.hostname.endsWith(".local")) {
    try {
      url.host = new URL((await api("GET", "/api/connect")).ip_url).host;
    } catch { /* keep the name */ }
  }
  try { url.searchParams.set("prefs", localStorage.getItem(PREFS_KEY) || "{}"); } catch { /* ignore */ }
  return url.href;
}

// The secure address works offline too; a tablet moves to it once it trusts FauxNotes' certificate.
// Browser storage is per address, so queued notes sync to the PC first; this runs again when the queue empties.
let upgradeProbed = false;
async function upgradeIfTrusted() {
  if (upgradeProbed || window.isSecureContext || location.protocol !== "http:" || state.pendingSync > 0) return;
  if (state.activePointer !== null || state.model?.hasUnsaved()) return;
  upgradeProbed = true;
  const target = await secureUrl();
  try {
    await fetch(`${new URL(target).origin}/api/health`, { mode: "no-cors", cache: "no-store" });
  } catch {
    devReport(`https probe to ${target} failed`);
    return; // certificate not installed (or no HTTPS): keep using http
  }
  if (state.pendingSync > 0 || state.activePointer !== null || state.model?.hasUnsaved()) {
    upgradeProbed = false; // something changed during the probe; try again later
    return;
  }
  location.replace(target);
}

// saveNow() returns false when there is nothing to save, so check the note itself.
async function ensureSaved(m) {
  if (m.revision === 0 && !m.hasUnsaved()) m.dirtyPages.add(0);
  if (m.hasUnsaved()) await saveNow({ immediate: true });
  return !m.hasUnsaved() && m.revision > 0;
}

// Browsers only open the share sheet right after a tap. Saving and fetching the PDF can
// outlast the first one, so then ask for a second tap and share inside it.
function shareFile(data) {
  if (navigator.userActivation?.isActive) return navigator.share(data);
  const dlg = $("#share-ready");
  const btn = $("#share-ready-go");
  $("#share-ready-name").textContent = data.files[0].name;
  return new Promise((resolve, reject) => {
    const go = () => resolve(navigator.share(data));
    btn.addEventListener("click", go, { once: true });
    dlg.addEventListener("close", () => {
      btn.removeEventListener("click", go);
      if (dlg.returnValue !== "share") reject(new DOMException("Share cancelled", "AbortError"));
    }, { once: true });
    dlg.returnValue = "cancel";
    openDialog(dlg);
  });
}

/** Explain the one-time certificate setup; resolves to "secure", "pdf" or "cancel". */
function askSecureSetup({ offerPdf }) {
  const dlg = $("#secure-dialog");
  $("#secure-pdf").hidden = !offerPdf;
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true });
    dlg.returnValue = "cancel";
    openDialog(dlg);
  });
}

async function openSecureVersion(m) {
  if (state.pendingSync > 0) await syncOfflineQueue();
  if (state.pendingSync > 0 || (m && !(await ensureSaved(m)))) {
    toast("Let your notes finish syncing first, then try again.", { error: true });
  } else {
    location.href = await secureUrl();
  }
}

/** Settings: say whether this device could open FauxNotes and every note with the PC switched off. */
async function updateOfflineInfo() {
  const box = $("#settings-offline-info");
  $("#settings-offline-setup").hidden = window.isSecureContext;
  if (!window.isSecureContext) {
    box.textContent = "Not set up. This address needs your PC every time you open FauxNotes.";
    return;
  }
  const appReady = Boolean(window.caches && (await caches.match("/")));
  const waiting = (await vault.notesToDownload()).length;
  box.textContent = !appReady ? "Not ready yet. Reload FauxNotes while your PC is reachable."
    : waiting ? `Almost ready: ${waiting} note${waiting === 1 ? " is" : "s are"} not on this device yet. Keep the library open near your PC.`
      : "Ready. FauxNotes and all your unlocked notes open without the PC. Locked notes still need it.";
}

async function shareNote(m) {
  // Firefox can't share files even over https, so the certificate setup would gain nothing there.
  const canEverShareFiles = !/Firefox\//.test(navigator.userAgent);
  if (!window.isSecureContext && canEverShareFiles) {
    const choice = await askSecureSetup({ offerPdf: true });
    if (choice === "secure") {
      await openSecureVersion(m);
      return;
    }
    if (choice !== "pdf") return;
  }
  let file;
  try {
    file = await notePdf(m);
  } catch (err) {
    devReport(`share: making the PDF failed: ${err.name}: ${err.message}`);
    toast(`Couldn't prepare the PDF to share (${err.message || err.name}).`, { error: true, ms: 8000 });
    return;
  }
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await shareFile({ files: [file], title: m.title || "Note" });
      return;
    } catch (err) {
      devReport(`share: ${err.name}: ${err.message}`);
      if (err.name === "AbortError") return;
    }
  } else {
    devReport(`share: canShare(files) is false or missing (${typeof navigator.canShare})`);
  }
  downloadFile(file);
  toast("PDF downloaded. Share it from your Downloads.");
}

async function openConnectDialog() {
  const dlg = $("#connect-dialog");
  $("#connect-qr").src = `/api/connect/qr.svg?t=${Date.now()}`;
  try {
    const info = await api("GET", "/api/connect", undefined, { timeout: 4000 });
    const primary = info.primary_url || location.origin;
    $("#connect-primary-url").textContent = primary;
    const showFallback = Boolean(info.ip_url && info.ip_url !== primary);
    $("#connect-fallback").hidden = !showFallback;
    if (showFallback) $("#connect-ip-url").textContent = info.ip_url;
  } catch {
    $("#connect-primary-url").textContent = location.origin;
    $("#connect-fallback").hidden = true;
  }
  openDialog(dlg);
}

function updateSettingsPreview() {
  const rawName = ($("#settings-mdns").value || "notes.local").trim().toLowerCase().replace(/\.+$/, "");
  const name = rawName ? (rawName.endsWith(".local") ? rawName : `${rawName}.local`) : "notes.local";
  const port = Number($("#settings-port").value) || 8008;
  $("#settings-preview-url").textContent = port === 80 ? `http://${name}` : `http://${name}:${port}`;
  for (const b of document.querySelectorAll("[data-preset-port]")) {
    b.classList.toggle("active", Number(b.dataset.presetPort) === port);
  }
}

function openLockDialog() {
  const dlg = $("#lock-dialog");
  $("#lock-error").hidden = true;
  $("#lock-pin").value = "";
  openDialog(dlg);
  $("#lock-pin").focus();
}

let pinClearRequested = false;

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function updateTrashUi(trash) {
  const badge = $("#settings-trash-badge");
  const info = $("#settings-trash-info");
  const btn = $("#settings-empty-trash");
  if (!badge || !info || !btn) return;
  const count = Number(trash?.count) || 0;
  const bytes = Number(trash?.bytes) || 0;
  const days = Number(trash?.retention_days) || 30;
  $("#settings-trash-items").hidden = count === 0;
  if (count === 0) {
    badge.textContent = "Empty";
    info.textContent = `Deleted notes and pages auto-purge after ${days} days.`;
    btn.hidden = true;
  } else {
    badge.textContent = `${count} item${count === 1 ? "" : "s"} · ${formatBytes(bytes)}`;
    info.textContent = `Auto-purges after ${days} days. Emptying it now works only on the PC itself.`;
    btn.hidden = false;
  }
}

async function loadTrashList() {
  try {
    const trash = await api("GET", "/api/trash", undefined, { timeout: 8000 });
    updateTrashUi(trash);
    $("#settings-trash-list").replaceChildren(...trash.items.map(trashItem));
  } catch (err) {
    toast(err.message, { error: true });
  }
}

function trashItem(item) {
  const url = `/api/trash/${encodeURIComponent(item.name)}`;
  const thumb = el("div", { class: item.locked ? "thumb locked" : "thumb" },
    item.locked ? icon("lock") : el("img", { alt: "", loading: "lazy", decoding: "async", src: `${url}/page.png` }));
  const restore = el("button", {
    class: "btn btn-small", type: "button", text: "Restore", "aria-label": `Restore ${item.title}`,
    onclick: async () => {
      restore.disabled = true;
      try {
        await withNotePin(() => api("POST", `${url}/restore`, undefined, { timeout: 8000 }));
        toast(`“${item.title}” is back in your library`);
        if (!$("#library").hidden) await loadLibrary();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 423)) toast(err.message, { error: true }); // 423: the PIN was cancelled
      }
      await loadTrashList();
    },
  });
  return el("li", { class: "trash-item" }, thumb,
    el("div", { class: "trash-item-text" }, el("div", { text: item.title }),
      el("div", { class: "settings-hint", text: `Deleted ${formatDate(item.deleted)} · ${item.page_count} page${item.page_count === 1 ? "" : "s"}` })),
    restore);
}

function updateCalibrationInfo() {
  const c = state.penCalibration;
  $("#settings-calibration-info").textContent = c
    ? `Calibrated for this device (light ${c.lo.toFixed(2)}, firm ${c.hi.toFixed(2)}).`
    : "Teach FauxNotes how lightly and firmly your stylus presses, so the ink uses its full range. Each device keeps its own.";
}

let padInk = null; // live ink on the calibration pad

/** Two short writing passes, light then firm, give this device's pressure range. */
function openCalibration() {
  const dlg = $("#calibrate-dialog");
  const pad = $("#calibrate-pad");
  const pctx = pad.getContext("2d");
  const samples = [[], []];
  let step = 0;
  // Ink on the pad follows the same rules as a note page: your pen colour and size at the editor's
  // zoom, the same pressure, glitch filtering and smoothing.
  const ink = (padInk ??= new WetInk(pad.parentElement, pctx));
  let k = 1; // pad pixels per page unit
  let css = 1; // CSS pixels per pad pixel
  let live = null; // { id, stroke, start, last, settleBy } for the pen that is writing
  let penSeen = false;
  const next = $("#calibrate-next");
  const fail = (msg) => {
    $("#calibrate-error").textContent = msg;
    $("#calibrate-error").hidden = false;
  };
  const paint = () => {
    const dpr = window.devicePixelRatio || 1;
    const r = pad.getBoundingClientRect();
    if (r.width > 0) {
      pad.width = Math.round(r.width * dpr);
      pad.height = Math.round(r.height * dpr);
      css = r.width / pad.width;
    }
    k = state.scale > 0 ? state.scale : dpr;
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.fillStyle = "#ffffff";
    pctx.fillRect(0, 0, pad.width, pad.height);
  };
  const view = () => ({ scale: k, css, width: pad.width, height: pad.height, paper: "#ffffff", settling: live.settleBy > 0 });
  const show = () => {
    $("#calibrate-step").textContent = step === 0
      ? "1 of 2: write a few words here, as lightly as you normally write."
      : "2 of 2: now write again, pressing firmly.";
    next.textContent = step === 0 ? "Next" : "Save";
    next.disabled = true;
    $("#calibrate-error").hidden = true;
    live = null;
    ink.reset();
    paint();
  };
  const toPad = (e) => {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) * pad.width) / r.width / k, ((e.clientY - r.top) * pad.height) / r.height / k];
  };
  const ingest = (e) => {
    const st = live.stroke;
    for (const ev of penLift.ink(contactSamples(e, live.start, 0.01))) {
      const [x, y] = toPad(ev);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const lastPt = st.points[st.points.length - 1];
      if (Math.hypot(x - lastPt[0], y - lastPt[1]) < MIN_POINT_GAP) continue;
      samples[step].push(ev.pressure);
      live.last = normalisePressure("pen", ev.pressure, live.last, state.penCalibration, state.penHand);
      st.points.push(roundPoint(x, y, live.last));
      if (st.points.length <= 4 && ev.timeStamp - live.start < GLITCH_MS && deglitchStrokeStart(st.points)) ink.reset();
      if (live.settleBy) settlePoint(st.points, st.points.length - 3, live.settleBy);
    }
    ink.draw(st, view());
    next.disabled = samples[step].length < 40;
  };
  pad.onpointerdown = (e) => {
    e.preventDefault();
    if (e.pointerType !== "pen") {
      // Palms and fingers are ignored, as on a note; only hint when no pen has been used yet.
      if (!penSeen && !live) fail("Use your stylus for this: fingers have no pressure.");
      return;
    }
    if (live || isHovering(e, 0.01)) return; // under that, the pen is only just above the glass
    penSeen = true;
    $("#calibrate-error").hidden = true;
    try {
      pad.setPointerCapture(e.pointerId);
    } catch {
      // the pen already lifted; keep the stroke anyway
    }
    const [x, y] = toPad(e);
    samples[step].push(e.pressure);
    const pr = normalisePressure("pen", e.pressure, null, state.penCalibration, state.penHand);
    live = {
      id: e.pointerId,
      stroke: { color: state.color, size: state.size, points: [roundPoint(x, y, pr)] },
      start: Number.isFinite(e.timeStamp) ? e.timeStamp : 0,
      last: pr,
      settleBy: pixelRounding(e, k * css),
    };
    penLift.start(e);
    ink.draw(live.stroke, view());
  };
  let rawUpdates = false; // once the faster raw events arrive, ordinary moves repeat them
  const padMove = (e) => {
    if (e.pointerType !== "pen") return;
    if (isHovering(e)) return;
    if (!live) pad.onpointerdown(e); // the pen was reported down before it had pressure
    else if (e.pointerId === live.id) ingest(e);
  };
  pad.onpointerrawupdate = (e) => {
    rawUpdates = true;
    padMove(e);
  };
  pad.onpointermove = (e) => {
    if (!rawUpdates) padMove(e);
  };
  pad.onpointerup = pad.onpointercancel = (e) => {
    if (!live || e.pointerId !== live.id) return;
    ink.lift(live.stroke, view());
    live = null;
  };
  next.onclick = () => {
    if (step === 0) {
      step = 1;
      show();
      return;
    }
    const cal = pressureCalibration(samples[0], samples[1]);
    if (!cal) {
      samples[1] = [];
      show();
      fail("The firm writing wasn't clearly firmer than the light writing. Try again, pressing harder.");
      return;
    }
    state.penCalibration = cal;
    savePrefs();
    updateCalibrationInfo();
    closeDialog(dlg);
    toast("Pen calibrated.");
  };
  $("#calibrate-reset").onclick = () => {
    state.penCalibration = null;
    savePrefs();
    updateCalibrationInfo();
    closeDialog(dlg);
    toast("Pen calibration reset.");
  };
  openDialog(dlg);
  show(); // after opening, so the pad's on-screen size is known
}

async function openSettingsDialog() {
  updateCalibrationInfo();
  updateOfflineInfo().catch(() => {});
  const dlg = $("#settings-dialog");
  const errBox = $("#settings-error");
  errBox.hidden = true;
  pinClearRequested = false;
  $("#settings-trash-items").open = false; // opening it loads the list afresh
  $("#settings-pin").value = "";
  const installCb = $("#settings-install-prompt");
  if (installCb) installCb.checked = state.installPrompt;
  $("#settings-shape-snap").checked = state.shapeSnap;
  $("#settings-ballpoint").checked = state.ballpoint;
  try {
    const info = await api("GET", "/api/settings", undefined, { timeout: 4000, hasFallback: true });
    $("#settings-port").value = String(info.port || 8008);
    $("#settings-mdns").value = info.mdns_name || "notes.local";
    $("#settings-save").disabled = false;
    const hasPin = Boolean(info.pin_enabled);
    $("#settings-pin-badge").textContent = hasPin ? "On" : "Off";
    $("#settings-pin-clear").hidden = !hasPin;
    $("#settings-pin").placeholder = hasPin ? "Enter new passcode to change" : "Enter 4+ characters to lock";
    updateTrashUi(info.trash);
    $("#settings-dev-mode").checked = Boolean(info.dev_mode);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      openLockDialog();
      return;
    }
    $("#settings-port").value = location.port || "80";
    $("#settings-mdns").value = "notes.local";
  }
  updateSettingsPreview();
  openDialog(dlg);
}

async function saveSettingsForm(e) {
  e.preventDefault();
  const errBox = $("#settings-error");
  errBox.hidden = true;
  const port = Number($("#settings-port").value);
  const mdnsName = ($("#settings-mdns").value || "notes.local").trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errBox.textContent = "Please enter a port number between 1 and 65535.";
    errBox.hidden = false;
    return;
  }
  // Browser storage is per address, so a new port would strand notes still queued here.
  const curPort = Number(location.port) || 80;
  if (port !== curPort && state.pendingSync > 0) {
    errBox.textContent = "Let your queued notes sync to the PC first, then change the port.";
    errBox.hidden = false;
    return;
  }
  const body = { port, mdns_name: mdnsName };
  const pinVal = $("#settings-pin").value.trim();
  if (pinVal) {
    if (pinVal.length < 4) {
      errBox.textContent = "Passcode must be at least 4 characters.";
      errBox.hidden = false;
      return;
    }
    body.pin = pinVal;
  } else if (pinClearRequested) {
    body.pin = "";
  }
  const installCb = $("#settings-install-prompt");
  if (installCb) {
    state.installPrompt = installCb.checked;
    if (state.installPrompt) state.installDismissed = false;
    savePrefs();
    updateInstallBanner();
  }
  const saveBtn = $("#settings-save");
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving…";
  try {
    const res = await api("PUT", "/api/settings", body);
    closeDialog($("#settings-dialog"));
    if (location.hash === "#/settings") history.replaceState(null, "", "#/");
    if (!res.changed) {
      toast(res.pin_changed ? (res.pin_enabled ? "Passcode enabled" : "Passcode removed") : "Settings saved");
      return;
    }
    toast(`Switching to ${res.easy_url || res.local_url}…`, { ms: 4000 });
    const host = location.hostname || "localhost";
    const target = port === 80 ? `http://${host}/` : `http://${host}:${port}/`;
    setTimeout(() => { location.href = target; }, 700);
  } catch (err) {
    errBox.textContent = err.message || "Could not save settings.";
    errBox.hidden = false;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save & Switch";
  }
}

function emitLiveStroke(kind, stroke, immediate = false) {
  const m = state.model;
  if (!m || !stroke || state.liveClients < 2) return;
  if (stroke.points.length > 4000) return;
  const now = Date.now();
  if (!immediate && now - state.lastLiveSend < 65) return;
  state.lastLiveSend = now;
  const noteId = m.id;
  const page = state.page;
  if (immediate) {
    sendLive(noteId, { kind, page, stroke: cleanStroke(stroke) });
  } else {
    setTimeout(() => {
      if (state.model?.id === noteId) sendLive(noteId, { kind, page, stroke: cleanStroke(stroke) });
    }, 0);
  }
}

function updateLiveUi() {
  const count = Math.max(0, state.liveClients);
  const pending = state.pendingSync || 0;
  const pillState = state.liveStatus === "live" && count >= 2 ? "linked" : state.liveStatus;
  const libPill = $("#lib-live-pill");
  if (libPill) {
    libPill.dataset.state = pillState;
    const lbl = libPill.querySelector(".live-label");
    if (pillState === "offline") {
      lbl.textContent = pending > 0 ? `Offline · ${pending} queued` : "Offline";
      libPill.title = pending > 0
        ? `Offline mode - ${pending} note${pending === 1 ? "" : "s"} waiting to sync to your PC`
        : "Offline mode - edits stay saved on this device";
    } else if (pending > 0 && state.syncingOffline) {
      lbl.textContent = `Syncing (${pending})…`;
      libPill.title = "Uploading offline notes to your PC…";
    } else if (pillState === "linked") {
      lbl.textContent = `Live · ${count}`;
      libPill.title = `${count} devices connected for live sync`;
    } else if (pillState === "live") {
      lbl.textContent = "Live";
      libPill.title = "Live sync ready";
    } else {
      lbl.textContent = pending > 0 ? `Syncing · ${pending}` : "Syncing…";
      libPill.title = "Connecting live sync…";
    }
  }
  const followBtn = $("#follow-btn");
  if (followBtn) {
    followBtn.dataset.state = pillState;
    followBtn.setAttribute("aria-pressed", String(state.followRemote));
    const lbl = followBtn.querySelector(".live-label");
    if (pillState === "offline") {
      lbl.textContent = pending > 0 ? `Offline · ${pending}` : "Offline";
      followBtn.title = "Offline mode - edits are saved locally and will sync automatically on home Wi-Fi";
    } else if (pillState === "linked") {
      lbl.textContent = state.followRemote ? `Following · ${count}` : `Live · ${count}`;
      followBtn.title = state.followRemote
        ? `${count} devices live - following page switches (click to pause)`
        : `${count} devices live - click to follow page switches`;
    } else if (pillState === "live") {
      lbl.textContent = state.followRemote ? "Live" : "Live (paused)";
      followBtn.title = state.followRemote
        ? "Live sync ready - auto-follow enabled (click to pause)"
        : "Live sync ready - auto-follow paused (click to enable)";
    } else {
      lbl.textContent = "Syncing…";
      followBtn.title = "Reconnecting live sync…";
    }
  }
}

async function refreshPendingCount() {
  state.pendingSync = await vault.getPendingCount();
  updateLiveUi();
  if (state.pendingSync === 0) upgradeIfTrusted();
  if (state.pendingSync > 0 && !state.offlinePollTimer) {
    state.offlinePollTimer = setInterval(() => {
      if (state.pendingSync > 0) syncOfflineQueue();
    }, 15000);
  } else if (state.pendingSync === 0 && state.offlinePollTimer) {
    clearInterval(state.offlinePollTimer);
    state.offlinePollTimer = null;
  }
}

async function syncOfflineQueue() {
  if (state.syncingOffline) return 0;
  state.syncingOffline = true; // before any await, or two syncs started together upload a new note twice
  let syncedCount = 0;
  try {
    const pending = await vault.getPendingNotes();
    if (!pending.length) return 0;
    updateLiveUi();
    // Quick reachability probe before doing any rendering work.
    await api("GET", "/api/health", undefined, { timeout: 4000 });
    for (const rec of pending) {
      if (rec.deleted) {
        try {
          await api("DELETE", `/api/notes/${encodeURIComponent(rec.id)}`);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) throw err;
        }
        await vault.markSynced(rec.id, { deleted: true });
        clearBackup(rec.id);
        syncedCount++;
        continue;
      }

      const activeOpen = state.model && state.model.id === rec.id;
      const model = activeOpen ? state.model : modelFromDraft(rec);

      if (rec.isLocalOnly || isLocalNoteId(rec.id)) {
        const created = await api("POST", "/api/notes", {
          title: model.title,
          folder: model.folder,
          pinned: model.pinned,
        });
        const realId = created.id;
        // Re-key the draft at once: if the upload below fails, the next sync retries it
        // as an existing note instead of creating yet another one.
        await vault.promoteLocal(rec.id, realId, created.revision);
        clearBackup(rec.id);
        model.revision = created.revision;
        if (activeOpen && state.model === model) {
          model.id = realId;
          history.replaceState(null, "", `#/note/${encodeURIComponent(realId)}`);
        }
        const counter = model.changeCounter;
        const payload = model.toPayload();
        await addPageImages(payload, [...payload.pages.keys()]);
        const saved = await api("PUT", `/api/notes/${encodeURIComponent(realId)}`, payload, { timeout: 120000 });
        await vault.markSynced(realId, { meta: saved, strokes: { format: 1, pages: payload.pages } });
        if (activeOpen && state.model === model) {
          model.markSaved([...Array(payload.pages.length).keys()], counter, saved.revision);
          setStatus("saved");
        }
        syncedCount++;
        continue;
      }

      // Existing server note edited offline: fetch latest, merge stroke-by-stroke, then upload!
      if (!rec.strokes) {
        // Metadata-only offline update (e.g. pin/folder change from Library).
        const updated = await api("PATCH", `/api/notes/${encodeURIComponent(rec.id)}`, {
          title: rec.meta.title,
          folder: rec.meta.folder || "",
          pinned: Boolean(rec.meta.pinned),
        });
        await vault.markSynced(rec.id, { meta: updated, strokes: null });
        syncedCount++;
        continue;
      }

      const oldId = rec.id;
      let noteId = oldId;
      try {
        const remote = await api("GET", `/api/notes/${encodeURIComponent(oldId)}`, undefined, { timeout: 8000 });
        model.metaDirty = true;
        for (let k = 0; k < model.pageCount; k++) model.dirtyPages.add(k);
        model.mergeRemote(serverFields(remote));
        if (activeOpen) clearSelection(); // merged strokes are reordered, so a selection would point at others
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          // Note was deleted on PC while offline: recreate it so offline writing is never lost!
          const created = await api("POST", "/api/notes", {
            title: model.title,
            folder: model.folder,
            pinned: model.pinned,
          });
          model.revision = created.revision;
          noteId = created.id;
        } else {
          throw err;
        }
      }

      const counter = model.changeCounter;
      const payload = model.toPayload();
      await addPageImages(payload, [...payload.pages.keys()]);
      const saved = await api("PUT", `/api/notes/${encodeURIComponent(noteId)}`, payload, { timeout: 120000 });
      // Sync the old id away, or a note deleted on the PC is re-created on every sync.
      await vault.markSynced(oldId, { newId: noteId, meta: saved, strokes: { format: 1, pages: payload.pages } });
      clearBackup(oldId);
      if (activeOpen && state.model === model) {
        if (noteId !== oldId) {
          model.id = noteId;
          history.replaceState(null, "", `#/note/${encodeURIComponent(noteId)}`);
        }
        model.markSaved([...Array(payload.pages.length).keys()], counter, saved.revision);
        redraw();
        updateUi();
        setStatus("saved");
      }
      syncedCount++;
    }
    if (syncedCount > 0) {
      toast(`Synced ${syncedCount} offline note${syncedCount === 1 ? "" : "s"} to your PC`);
      if (!$("#library").hidden) await loadLibrary();
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      openLockDialog();
    } else if (err instanceof NetworkError) {
      state.liveStatus = "offline";
    } else {
      // Anything else would leave notes queued forever without a word, so say so.
      toast(`Couldn't sync offline notes: ${err.message}. They stay saved on this device.`, { error: true, ms: 6000 });
    }
  } finally {
    state.syncingOffline = false;
    await refreshPendingCount();
  }
  return syncedCount;
}

async function autoMergeOnConflict(m) {
  try {
    const data = await api("GET", `/api/notes/${encodeURIComponent(m.id)}`);
    if (state.model !== m) return false;
    const wasLandscape = m.landscape;
    m.mergeRemote(serverFields(data));
    clearSelection(); // the merge reorders strokes, so selected indices would point at others
    state.page = Math.min(state.page, m.pageCount - 1);
    if (document.activeElement !== $("#title")) $("#title").value = m.title;
    $("#background").value = m.background;
    syncPaperButton();
    if (m.landscape !== wasLandscape) applyOrientation();
    $("#conflict").hidden = true;
    redraw();
    updateUi();
    setStatus("unsaved");
    scheduleSave(150);
    return true;
  } catch {
    return false;
  }
}

async function syncCurrentNote(id) {
  const m = state.model;
  if (!m || m.id !== id || state.activePointer !== null || state.saving.has(m)) return;
  try {
    const data = await api("GET", `/api/notes/${encodeURIComponent(id)}`);
    if (state.model !== m || state.activePointer !== null || state.saving.has(m)) return;
    if (data.note.revision < m.revision) return;
    const wasLandscape = m.landscape;
    const res = m.mergeRemote(serverFields(data));
    clearSelection(); // the merge reorders strokes, so selected indices would point at others
    state.page = Math.min(state.page, m.pageCount - 1);
    if (document.activeElement !== $("#title")) $("#title").value = m.title;
    $("#background").value = m.background;
    syncPaperButton();
    if (m.landscape !== wasLandscape) applyOrientation();
    document.title = `${m.title || "Untitled note"} · FauxNotes`;
    $("#conflict").hidden = true;
    if (res.hadLocal) {
      redraw();
      updateUi();
      scheduleSave(250);
    } else {
      redraw();
      updateUi();
      setStatus("saved");
    }
  } catch { /* ignore transient live-sync errors */ }
}

function scheduleLiveSweep() {
  clearTimeout(state.liveSweepTimer);
  if (!state.remoteLive.size) return;
  state.liveSweepTimer = setTimeout(() => {
    const now = Date.now();
    let changed = false;
    for (const [cid, entry] of state.remoteLive) {
      if (now - entry.ts >= 4500) {
        state.remoteLive.delete(cid);
        changed = true;
      }
    }
    if (changed && state.model) redraw();
    if (state.remoteLive.size) scheduleLiveSweep();
  }, 1500);
}

function resyncActiveView() {
  if (!$("#library").hidden) {
    loadLibrary();
  } else if (state.model) {
    syncCurrentNote(state.model.id);
  }
}

function startLiveSync() {
  if (!window.EventSource) {
    state.liveStatus = "offline";
    updateLiveUi();
    return;
  }
  if (state.eventSource) {
    try { state.eventSource.close(); } catch { /* ignore */ }
    state.eventSource = null;
  }
  state.liveStatus = "connecting";
  updateLiveUi();
  const es = new EventSource(`/api/events?device=${encodeURIComponent(DEVICE_ID)}`);
  state.eventSource = es;
  es.addEventListener("open", () => {
    state.liveStatus = "live";
    updateLiveUi();
    syncOfflineQueue();
    if (state.hadSseOpen || !pcReachable) resyncActiveView();
    state.hadSseOpen = true;
  });
  es.addEventListener("error", () => {
    devReport(`live sync error, readyState=${es.readyState}`);
    state.liveStatus = navigator.onLine ? "connecting" : "offline";
    updateLiveUi();
  });
  es.addEventListener("message", (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (!ev || !ev.kind) return;

    if (ev.kind === "presence") {
      if (Number.isInteger(ev.clients)) state.liveClients = ev.clients;
      state.liveStatus = "live";
      updateLiveUi();
      return;
    }
    if (ev.kind === "resync") {
      if (Number.isInteger(ev.clients)) state.liveClients = ev.clients;
      state.liveStatus = "live";
      updateLiveUi();
      resyncActiveView();
      return;
    }

    // Skip our own echoes.
    if (ev.clientId && ev.clientId === CLIENT_ID) return;

    if (!$("#library").hidden) {
      if (ev.kind === "created" || ev.kind === "updated" || ev.kind === "meta" || ev.kind === "deleted") {
        clearTimeout(state.syncTimer);
        state.syncTimer = setTimeout(() => { if (!$("#library").hidden) loadLibrary(); }, 150);
      }
      return;
    }

    const m = state.model;
    if (!m || ev.id !== m.id) return;

    if (ev.kind === "deleted") {
      state.remoteLive.clear();
      clearBackup(m.id);
      state.model = null;
      toast("This note was deleted on another device.");
      location.hash = "#/";
      return;
    }

    if (ev.kind === "stroke-live" && ev.stroke) {
      const cid = ev.clientId || "remote";
      const targetPage = Number.isInteger(ev.page) ? ev.page : 0;
      state.remoteLive.set(cid, { noteId: ev.id, page: targetPage, stroke: ev.stroke, ts: Date.now() });
      if (state.followRemote && targetPage !== state.page && state.activePointer === null && !m.hasUnsaved()) {
        if (targetPage < m.pageCount) goToPage(targetPage, { broadcast: false });
      }
      if (targetPage === state.page) redraw(false);
      scheduleLiveSweep();
      return;
    }

    if (ev.kind === "stroke-end" && ev.stroke) {
      const cid = ev.clientId || "remote";
      state.remoteLive.delete(cid);
      const targetPage = Number.isInteger(ev.page) ? ev.page : 0;
      const applied = m.applyRemoteStroke(targetPage, ev.stroke);
      if (state.followRemote && targetPage !== state.page && state.activePointer === null && !m.hasUnsaved()) {
        goToPage(targetPage, { broadcast: false });
      } else if (applied && targetPage === state.page) {
        redraw();
        updateUi();
      } else if (applied) {
        updateUi();
      }
      return;
    }

    if (ev.kind === "page" && Number.isInteger(ev.page)) {
      if (state.followRemote && ev.page !== state.page && state.activePointer === null && !m.hasUnsaved()) {
        if (ev.page >= 0 && ev.page < m.pageCount) goToPage(ev.page, { broadcast: false });
      }
      return;
    }

    if ((ev.kind === "updated" && ev.revision > m.revision) || ev.kind === "meta") {
      syncCurrentNote(m.id);
    }
  });
}

function wire() {
  buildToolbar();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Service Worker requires HTTPS or localhost; IndexedDB offline vault still works on HTTP LAN.
    });
  }
  // Without this the browser may delete the notes kept on this device when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  window.addEventListener("vault-blocked", () => {
    toast("Close FauxNotes in your other tabs to finish updating.", { error: true, ms: 10000 });
  });
  startDevLog();
  refreshPendingCount();
  // Persistently stop the Home screen prompt (installed, or user opted out).
  const stopInstallPrompt = () => {
    state.deferredInstall = null;
    state.installDismissed = true;
    if (state.installPrompt) {
      state.installPrompt = false;
      savePrefs();
      const cb = $("#settings-install-prompt");
      if (cb) cb.checked = false;
    }
    updateInstallBanner();
  };
  // Launched from the Home screen once: remember it so the browser tab stops asking too.
  if (isStandaloneMode()) stopInstallPrompt();
  updateInstallBanner();
  startLiveSync();
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstall = e;
    updateInstallBanner();
  });
  window.addEventListener("appinstalled", () => {
    stopInstallPrompt();
    toast("FauxNotes added to your Home screen!");
  });
  $("#install-action").addEventListener("click", async () => {
    if (state.deferredInstall) {
      const promptEv = state.deferredInstall;
      state.deferredInstall = null;
      try {
        await promptEv.prompt();
        const choice = await promptEv.userChoice;
        if (choice && choice.outcome === "accepted") {
          stopInstallPrompt();
          return;
        }
      } catch { /* fall through to manual guide */ }
    }
    const guide = installInstructions();
    $("#install-steps").replaceChildren(...guide.steps.map((s) => el("li", { text: s })));
    $("#install-flag-box").hidden = !guide.showChromiumFlag;
    $("#install-origin-url").textContent = location.origin;
    openDialog($("#install-dialog"));
  });
  $("#install-dismiss").addEventListener("click", () => {
    state.installDismissed = true;
    updateInstallBanner();
  });
  const neverAskInstall = () => {
    stopInstallPrompt();
    closeDialog($("#install-dialog"));
    toast("You can re-enable the Home screen prompt anytime in Settings.");
  };
  $("#install-never").addEventListener("click", neverAskInstall);
  $("#install-never-banner").addEventListener("click", neverAskInstall);
  $("#install-copy-origin").addEventListener("click", async () => {
    const text = $("#install-origin-url").textContent || location.origin;
    try {
      await navigator.clipboard.writeText(text);
      toast("Address copied");
    } catch {
      toast(text);
    }
  });
  $("#settings-calibrate").addEventListener("click", openCalibration);
  $("#settings-offline-setup").addEventListener("click", async () => {
    if ((await askSecureSetup({ offerPdf: false })) === "secure") await openSecureVersion(state.model);
  });
  $("#settings-reset-note-pin").addEventListener("click", async () => {
    if (!(await confirmDialog("Reset the PIN for locked notes?", "Locked notes stay locked. The next one you open asks you to choose a new PIN.", "Reset PIN"))) return;
    try {
      await api("DELETE", "/api/locked/pin");
      toast("PIN reset. Open a locked note to choose a new one.");
    } catch (err) {
      toast(err instanceof ApiError && err.status === 403 ? "Reset the PIN on the PC itself." : err.message, { error: true });
    }
  });
  $("#settings-dev-mode").addEventListener("change", async (e) => {
    try {
      const res = await api("PUT", "/api/settings", { dev_mode: e.target.checked });
      state.devMode = Boolean(res.dev_mode);
      if (state.devMode) devReport("developer mode turned on from this device");
      toast(state.devMode ? "Developer mode on: logging to logs\\fauxnotes.log on your PC" : "Developer mode off");
    } catch (err) {
      e.target.checked = !e.target.checked;
      toast(`Couldn't change developer mode: ${err.message}`, { error: true });
    }
  });
  $("#settings-shape-snap").addEventListener("change", (e) => {
    state.shapeSnap = e.target.checked;
    savePrefs();
  });
  $("#settings-ballpoint").addEventListener("change", (e) => {
    state.ballpoint = e.target.checked;
    savePrefs();
    state.shown = null; // the whole page looks different now
    redraw();
  });
  $("#settings-install-prompt").addEventListener("change", (e) => {
    state.installPrompt = e.target.checked;
    if (state.installPrompt) state.installDismissed = false;
    savePrefs();
    updateInstallBanner();
  });
  $("#settings-trash-items").addEventListener("toggle", (e) => { if (e.target.open) loadTrashList(); });
  $("#settings-empty-trash").addEventListener("click", async () => {
    const ok = await confirmDialog(
      "Empty trash permanently?",
      "Every deleted note and page in notes/.trash will be permanently erased from your PC and cannot be recovered.",
    );
    if (!ok) return;
    try {
      const res = await api("DELETE", "/api/trash");
      updateTrashUi({ count: 0, bytes: 0, retention_days: 30 });
      toast(`Emptied trash (${res.removed} item${res.removed === 1 ? "" : "s"}, freed ${formatBytes(res.freed_bytes)})`);
    } catch (err) {
      toast(err instanceof ApiError && err.status === 403 ? "Empty the trash on the PC itself." : err.message || "Could not empty trash.", { error: true });
    }
  });
  $("#follow-btn").addEventListener("click", () => {
    state.followRemote = !state.followRemote;
    savePrefs();
    updateLiveUi();
    toast(state.followRemote ? "Follow mode on: switching pages with other devices." : "Follow mode paused.");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (!state.eventSource || state.eventSource.readyState === EventSource.CLOSED) {
        startLiveSync();
      }
      syncOfflineQueue().then(() => resyncActiveView());
    }
  });
  window.addEventListener("online", () => {
    if (!state.eventSource || state.eventSource.readyState === EventSource.CLOSED) {
      startLiveSync();
    }
    syncOfflineQueue().then(() => resyncActiveView());
  });
  window.addEventListener("offline", () => {
    state.liveStatus = "offline";
    updateLiveUi();
  });
  $("#new-note").addEventListener("click", newNote);
  $("#empty-new").addEventListener("click", newNote);
  $("#connect-btn").addEventListener("click", openConnectDialog);
  $("#empty-connect").addEventListener("click", openConnectDialog);
  $("#qr-frame").addEventListener("click", () => {
    $("#connect-dialog").classList.toggle("qr-large");
  });
  $("#settings-btn").addEventListener("click", openSettingsDialog);
  $("#settings-cancel").addEventListener("click", () => {
    closeDialog($("#settings-dialog"));
    if (location.hash === "#/settings") history.replaceState(null, "", "#/");
  });
  $("#settings-form").addEventListener("submit", saveSettingsForm);
  const wheel = $("#color-wheel");
  wheel.addEventListener("pointerdown", (e) => {
    pickerState.dragging = true;
    try { wheel.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    pickFromWheelEvent(e);
  });
  wheel.addEventListener("pointermove", (e) => {
    if (pickerState.dragging) pickFromWheelEvent(e);
  });
  const endWheel = () => { pickerState.dragging = false; };
  wheel.addEventListener("pointerup", endWheel);
  wheel.addEventListener("pointercancel", endWheel);
  $("#color-val").addEventListener("input", (e) => {
    pickerState.v = Math.min(Math.max(Number(e.target.value) / 100, 0), 1);
    syncColorDialogUi();
  });
  // Enter would otherwise "submit" via the form's first button, Close, and drop the colour.
  $("#color-hex").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("#color-apply").click();
    }
  });
  $("#color-hex").addEventListener("input", (e) => {
    const norm = normalizeHex(e.target.value);
    if (!norm) return;
    const hsv = hexToHsv(norm);
    pickerState.h = hsv.h;
    pickerState.s = hsv.s;
    pickerState.v = hsv.v;
    syncColorDialogUi({ fromHexInput: true });
  });
  $("#color-save-swatch").addEventListener("click", () => {
    const hex = normalizeHex($("#color-hex").value) || hsvToHex(pickerState.h, pickerState.s, pickerState.v);
    if (!state.savedColors.includes(hex)) {
      state.savedColors = [hex, ...state.savedColors].slice(0, MAX_SAVED_COLORS);
      savePrefs();
      renderSavedColorsInDialog();
      renderColorSwatches();
      updateUi();
      toast(`Saved ${hex.toUpperCase()} to custom colours`);
    } else {
      toast(`${hex.toUpperCase()} is already saved`);
    }
  });
  $("#color-apply").addEventListener("click", () => {
    const hex = normalizeHex($("#color-hex").value) || hsvToHex(pickerState.h, pickerState.s, pickerState.v);
    if (colorTarget === "paper") {
      setPaperColor(hex);
    } else {
      applyChosenColor(hex);
    }
  });
  $("#settings-pin-clear").addEventListener("click", () => {
    pinClearRequested = true;
    $("#settings-pin").value = "";
    $("#settings-pin-badge").textContent = "Will remove";
    $("#settings-pin-clear").hidden = true;
  });
  $("#lock-dialog").addEventListener("cancel", (e) => e.preventDefault());
  $("#lock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = $("#lock-error");
    errBox.hidden = true;
    const pin = $("#lock-pin").value;
    try {
      await api("POST", "/api/auth/unlock", { pin });
      closeDialog($("#lock-dialog"));
      state.saveBlocked = false;
      startLiveSync();
      if (state.model?.hasUnsaved()) scheduleSave(0);
      else route();
    } catch (err) {
      errBox.textContent = err.message || "Incorrect passcode.";
      errBox.hidden = false;
      $("#lock-pin").select();
    }
  });
  $("#settings-port").addEventListener("input", updateSettingsPreview);
  $("#settings-mdns").addEventListener("input", updateSettingsPreview);
  for (const b of document.querySelectorAll("[data-preset-port]")) {
    b.addEventListener("click", () => {
      $("#settings-port").value = b.dataset.presetPort;
      updateSettingsPreview();
    });
  }
  $("#connect-copy").addEventListener("click", async () => {
    const text = $("#connect-primary-url").textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      toast("Address copied");
    } catch {
      toast("Select the address above to copy it");
    }
  });
  $("#library-retry").addEventListener("click", () => loadLibrary());
  $("#search").addEventListener("input", renderLibrary);
  $("#back").addEventListener("click", () => { location.hash = "#/"; });

  $("#title").addEventListener("input", (e) => {
    if (!state.model) return;
    state.model.setTitle(e.target.value);
    document.title = `${state.model.title || "Untitled note"} · FauxNotes`;
    scheduleSave();
  });
  $("#title").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
  $("#orientation").addEventListener("click", () => {
    if (!state.model) return;
    clearSelection();
    state.model.setLandscape(!state.model.landscape);
    applyOrientation();
    scheduleSave();
  });
  $("#color-white").addEventListener("click", () => {
    setPaperColor("#ffffff");
    closeDialog($("#color-dialog"));
  });
  $("#paper-btn").addEventListener("click", () => {
    if (state.model) openColorDialog("paper");
  });
  $("#background").addEventListener("change", (e) => {
    if (!state.model) return;
    state.model.setBackground(e.target.value);
    redraw();
    scheduleSave();
  });

  for (const b of document.querySelectorAll("[data-tool]")) {
    b.addEventListener("click", () => {
      if (b.dataset.tool !== "lasso") clearSelection();
      state.tool = b.dataset.tool;
      redraw();
      updateUi();
    });
  }
  $("#sel-duplicate").addEventListener("click", () => {
    const m = state.model;
    const sel = state.selection;
    if (!m || !sel || sel.page !== state.page) return;
    const added = m.duplicateStrokes(state.page, sel.indices);
    if (added.length) {
      const picked = added.map((idx) => m.pages[state.page].strokes[idx]);
      state.selection = { page: state.page, indices: added, bounds: selectionBounds(picked), drag: null };
      redraw(); updateUi(); scheduleSave();
    }
  });
  $("#sel-delete").addEventListener("click", async () => {
    const m = state.model;
    const sel = state.selection;
    if (!m || !sel || sel.page !== state.page) return;
    const n = sel.indices.length;
    if (!(await confirmDialog("Delete the selection?", `${n} selected stroke${n === 1 ? "" : "s"} will be erased. You can undo this.`))) return;
    if (state.selection !== sel) return; // a sync cleared it while the question was open
    if (m.deleteStrokes(state.page, sel.indices)) {
      clearSelection();
      redraw(); updateUi(); scheduleSave();
    }
  });
  $("#sel-done").addEventListener("click", () => { clearSelection(); redraw(); updateUi(); });
  $("#page-label").addEventListener("click", () => {
    state.pageStripOpen = !state.pageStripOpen;
    updateUi();
  });
  $("#notebook-cancel").addEventListener("click", () => closeDialog($("#notebook-dialog")));
  $("#notebook-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.folderDialog === "create") {
      const here = state.activeFolder && state.activeFolder !== "__pinned__" ? state.activeFolder : "";
      const name = cleanFolderPath($("#notebook-input").value);
      if (!name) return;
      const path = cleanFolderPath(here ? `${here}/${name}` : name);
      closeDialog($("#notebook-dialog"));
      state.activeFolder = path;
      await updateFolders("POST", "/api/folders", { path });
      return;
    }
    if (!state.model) return;
    state.model.setFolder($("#notebook-input").value);
    closeDialog($("#notebook-dialog"));
    scheduleSave(0);
    toast(state.model.folder ? `Moved to "${state.model.folder.replaceAll("/", " › ")}"` : "Removed from folder");
  });
  $("#undo").addEventListener("click", act((m) => {
    clearSelection();
    const done = m.undo(state.page);
    if (!done) return;
    state.page = done.page ?? state.page;
    scheduleSave();
  }));
  $("#redo").addEventListener("click", act((m) => { clearSelection(); if (m.redo(state.page)) scheduleSave(); }));
  $("#clear-page").addEventListener("click", () => { clearSelection(); menuAction("clear-page"); });
  $("#prev-page").addEventListener("click", () => goToPage(state.page - 1));
  $("#next-page").addEventListener("click", () => goToPage(state.page + 1));
  $("#add-page").addEventListener("click", () => {
    const m = state.model;
    if (!m) return;
    const at = m.addPage(state.page);
    if (at < 0) { toast("A note can have up to 300 pages."); return; }
    state.page = at;
    stage.scrollTop = 0;
    redraw(); updateUi(); scheduleSave();
  });
  $("#pen-only").addEventListener("click", () => {
    if (penMode()) {
      // Fingers write until the pen is used again, which switches pen mode back on.
      state.penOnly = false;
      state.penAuto = false;
      toast("Fingers write. Using the pen switches back to pen mode.");
    } else {
      state.penOnly = true;
      toast("Pen only locked: fingers scroll.");
    }
    savePrefs();
    updateUi();
  });
  $("#eraser-mode").addEventListener("click", () => {
    state.eraserMode = state.eraserMode === "precision" ? "stroke" : "precision";
    savePrefs();
    updateUi();
    toast(state.eraserMode === "precision" ? "Precision eraser: erases only what you touch." : "Whole-stroke eraser: removes entire touched strokes.");
  });
  wireToolbarHints();
  $("#zoom-in").addEventListener("click", () => setZoom(stepZoom(state.zoom, 1, zoomPresets())));
  $("#zoom-out").addEventListener("click", () => setZoom(stepZoom(state.zoom, -1, zoomPresets())));

  $("#menu-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("#menu");
    menu.hidden = !menu.hidden;
    $("#menu-btn").setAttribute("aria-expanded", String(!menu.hidden));
  });
  $("#menu").addEventListener("click", (e) => {
    const item = e.target.closest("[data-action]");
    if (item) menuAction(item.dataset.action);
  });
  document.addEventListener("click", (e) => { if (!e.target.closest(".menu-wrap")) closeMenu(); });

  $("#conflict-load").addEventListener("click", async () => {
    const id = state.model?.id;
    if (!id) return;
    clearBackup(id);
    await vault.markSynced(id, { deleted: true }); // drop the offline draft too, or openNote merges it back
    state.model = null;
    $("#conflict").hidden = true;
    await openNote(id);
  });
  $("#conflict-keep").addEventListener("click", () => {
    $("#conflict").hidden = true;
    state.forceNext = true;
    state.saveBlocked = false;
    saveNow();
  });

  canvas.addEventListener("pointerenter", (e) => {
    if (e.pointerType === "pen") notePenActivity(false);
  });
  canvas.addEventListener("pointerdown", (e) => onPointerDown(e));
  if (HAS_POINTER_RAW) canvas.addEventListener("pointerrawupdate", onPointerRawUpdate);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", () => { $("#eraser-cursor").hidden = true; });
  canvas.addEventListener("lostpointercapture", (e) => {
    if (state.pan && e.pointerId === state.pan.id) state.pan = null;
    if (e.pointerId === state.activePointer) endStroke(e);
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  stage.addEventListener("scroll", () => { state.canvasRect = null; }, { passive: true });
  new ResizeObserver(() => requestAnimationFrame(() => layoutCanvas())).observe(stage);

  document.addEventListener("keydown", (e) => {
    if ($("#editor").hidden || !state.model) return;
    if (e.target.closest("input, select, textarea, dialog")) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === "z" && !e.shiftKey) { e.preventDefault(); $("#undo").click(); }
    else if (mod && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); $("#redo").click(); }
    else if (mod && k === "s") { e.preventDefault(); saveNow(); }
    else if (!mod && k === "p") { clearSelection(); state.tool = "pen"; redraw(); updateUi(); }
    else if (!mod && k === "h") { clearSelection(); state.tool = "highlighter"; redraw(); updateUi(); }
    else if (!mod && k === "e") { clearSelection(); state.tool = "eraser"; redraw(); updateUi(); }
    else if (!mod && k === "l") { state.tool = "lasso"; updateUi(); }
    else if ((k === "delete" || k === "backspace") && state.selection && state.selection.page === state.page) {
      e.preventDefault();
      $("#sel-delete").click();
    }
    else if (k === "escape" && !$("#menu").hidden) { closeMenu(); $("#menu-btn").focus(); }
    else if (k === "escape" && state.selection) { clearSelection(); redraw(); updateUi(); }
    else if (k === "pagedown" || (k === "arrowright" && !mod)) goToPage(state.page + 1);
    else if (k === "pageup" || (k === "arrowleft" && !mod)) goToPage(state.page - 1);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.model) {
      writeBackup();
      saveNow();
    }
  });
  window.addEventListener("pagehide", () => {
    writeBackup();
    if (state.eventSource) {
      try { state.eventSource.close(); } catch { /* ignore */ }
      state.eventSource = null;
    }
  });
  window.addEventListener("beforeunload", (e) => {
    if (state.model?.hasUnsaved()) {
      writeBackup();
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("online", () => { if (state.model?.hasUnsaved()) saveNow(); });
  window.addEventListener("hashchange", route);
}

/** Show fades/chevrons at the toolbar's edges while there are more tools to scroll to; tapping one scrolls. */
function wireToolbarHints() {
  const tb = $(".toolbar");
  const left = $("#toolbar-more-left");
  const right = $("#toolbar-more-right");
  const update = () => {
    const max = tb.scrollWidth - tb.clientWidth;
    left.hidden = tb.scrollLeft <= 2;
    right.hidden = tb.scrollLeft >= max - 2;
  };
  tb.addEventListener("scroll", update, { passive: true });
  window.addEventListener("resize", update);
  if (window.ResizeObserver) new ResizeObserver(update).observe(tb); // also fires when the editor is shown
  left.addEventListener("click", () => tb.scrollBy({ left: -tb.clientWidth * 0.7, behavior: "smooth" }));
  right.addEventListener("click", () => tb.scrollBy({ left: tb.clientWidth * 0.7, behavior: "smooth" }));
  update();
}

function setZoom(z) {
  const next = Math.min(Math.max(z, minZoom()), ZOOMS[ZOOMS.length - 1]);
  if (next === state.zoom) return;
  const fx = stage.scrollLeft / Math.max(stage.scrollWidth, 1);
  const fy = stage.scrollTop / Math.max(stage.scrollHeight, 1);
  state.zoom = next;
  layoutCanvas();
  stage.scrollLeft = fx * stage.scrollWidth;
  stage.scrollTop = fy * stage.scrollHeight;
  updateUi();
}

if (!window.PointerEvent || !window.fetch || !window.HTMLCanvasElement) {
  $("#compat-banner").hidden = false;
  $("#library").hidden = true;
} else {
  wire();
  route();
}
