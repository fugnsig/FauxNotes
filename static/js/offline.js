// Local offline vault for FauxNotes: stores cached library metadata, full note
// strokes, offline-created notes, and pending sync/delete state in IndexedDB
// (with an in-memory backend option for Node unit & fuzz tests).

const DB_NAME = "fauxnotes-vault";
const DB_VERSION = 1;
const STORE_NAME = "notes";
const LOCAL_PREFIX = "local-";
export const MAX_CACHED_STROKES = 50;

export function isLocalNoteId(id) {
  return typeof id === "string" && id.startsWith(LOCAL_PREFIX);
}

/** True when running in an Android browser (tablet or phone). */
export function isAndroidDevice(userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "") {
  return /android/i.test(String(userAgent || ""));
}

/** True when running on an Android or iOS/iPadOS mobile/tablet browser. */
export function isMobileOrTabletDevice(userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "") {
  const ua = String(userAgent || "");
  if (/android|iphone|ipad|ipod/i.test(ua)) return true;
  // Modern iPadOS reports Macintosh in UA with multi-touch support.
  if (typeof navigator !== "undefined" && /macintosh/i.test(ua) && Number(navigator.maxTouchPoints) > 1) return true;
  return false;
}

/** Detect mobile OS and browser family to show tailored Home-screen instructions. */
export function detectMobileBrowser(userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "") {
  const ua = String(userAgent || "");
  const isAndroid = /android/i.test(ua);
  const isIos = !isAndroid && (/iphone|ipad|ipod/i.test(ua) || (typeof navigator !== "undefined" && /macintosh/i.test(ua) && Number(navigator.maxTouchPoints) > 1));
  const os = isAndroid ? "android" : isIos ? "ios" : "other";
  if (isIos) {
    return { os, browser: /crios/i.test(ua) ? "chrome-ios" : /fxios/i.test(ua) ? "firefox-ios" : "safari", isChromium: false };
  }
  if (/samsungbrowser/i.test(ua)) return { os, browser: "samsung", isChromium: false };
  if (/firefox|fxios/i.test(ua)) return { os, browser: "firefox", isChromium: false };
  if (/edga|edg\//i.test(ua)) return { os, browser: "edge", isChromium: true };
  if (/opr\/|opera/i.test(ua)) return { os, browser: "opera", isChromium: false };
  if (/vivaldi/i.test(ua)) return { os, browser: "vivaldi", isChromium: true };
  if (/chrome|crios|chromium/i.test(ua)) return { os, browser: "chrome", isChromium: true };
  return { os, browser: "other", isChromium: false };
}

/** Return browser-specific 2-step instructions for adding FauxNotes to the Home screen. */
export function installInstructions(userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "") {
  const { os, browser, isChromium } = detectMobileBrowser(userAgent);
  if (os === "ios") {
    return {
      browser,
      showChromiumFlag: false,
      steps: [
        "Tap the Share button (square with an up arrow) in your browser.",
        "Scroll down, tap Add to Home Screen, then tap Add.",
      ],
    };
  }
  if (browser === "samsung") {
    return {
      browser,
      showChromiumFlag: false,
      steps: [
        "Tap the ≡ menu in the bottom-right corner of Samsung Internet.",
        "Tap Add page to -> Home screen, then tap Add.",
      ],
    };
  }
  if (browser === "firefox") {
    return {
      browser,
      showChromiumFlag: false,
      steps: [
        "Tap the ⋮ menu in Firefox.",
        "Tap Add to Home screen (or Install), then tap Add.",
      ],
    };
  }
  if (browser === "edge") {
    return {
      browser,
      showChromiumFlag: true,
      steps: [
        "Tap the ≡ menu at the bottom of Microsoft Edge.",
        "Tap Add to phone, then tap Add.",
      ],
    };
  }
  if (browser === "opera") {
    return {
      browser,
      showChromiumFlag: false,
      steps: [
        "Tap the ⋮ menu in Opera.",
        "Tap Home screen, then tap Add.",
      ],
    };
  }
  if (isChromium) {
    return {
      browser,
      showChromiumFlag: true,
      steps: [
        "Tap the ⋮ menu in the top-right corner of your browser.",
        "Tap Add to Home screen (or Install app), then tap Add.",
      ],
    };
  }
  return {
    browser,
    showChromiumFlag: false,
    steps: [
      "Open your browser's menu (⋮ or ≡).",
      "Choose Add to Home screen (or Install app), then tap Add.",
    ],
  };
}

/** True when already launched from the Home Screen as a standalone PWA. */
export function isStandaloneMode() {
  if (typeof window === "undefined") return false;
  try {
    if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
    if (typeof navigator !== "undefined" && navigator.standalone === true) return true;
  } catch { /* ignore */ }
  return false;
}

/** Decide whether to show the mobile/tablet Add-to-Home-Screen prompt banner. */
export function shouldShowInstallPrompt({ isMobile = false, isAndroid = false, isStandalone = false, promptEnabled = true, dismissed = false } = {}) {
  return Boolean((isMobile || isAndroid) && !isStandalone && promptEnabled && !dismissed);
}

export function makeLocalNoteId() {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${LOCAL_PREFIX}${ts}-${rand}`;
}

/** In-memory Map backend implementing the same async store interface as IndexedDB. */
export class MemoryVaultBackend {
  constructor() {
    this._map = new Map();
  }
  async get(id) {
    const v = this._map.get(id);
    return v ? structuredClone(v) : null;
  }
  async put(record) {
    this._map.set(record.id, structuredClone(record));
  }
  async delete(id) {
    this._map.delete(id);
  }
  async getAll() {
    return [...this._map.values()].map((v) => structuredClone(v));
  }
}

/** Browser IndexedDB backend (gracefully degrades to MemoryVaultBackend if unavailable). */
class IndexedDbBackend {
  constructor() {
    this._dbPromise = null;
    this._fallback = null;
  }
  _open() {
    if (this._fallback) return Promise.resolve(null);
    if (this._dbPromise) return this._dbPromise;
    if (typeof indexedDB === "undefined") {
      this._fallback = new MemoryVaultBackend();
      return Promise.resolve(null);
    }
    this._dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "id" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          this._fallback = new MemoryVaultBackend();
          resolve(null);
        };
      } catch {
        this._fallback = new MemoryVaultBackend();
        resolve(null);
      }
    });
    return this._dbPromise;
  }
  async _tx(mode, fn) {
    const db = await this._open();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }
  async get(id) {
    const db = await this._open();
    if (!db) return this._fallback.get(id);
    return this._tx("readonly", (s) => s.get(id));
  }
  async put(record) {
    const db = await this._open();
    if (!db) return this._fallback.put(record);
    await this._tx("readwrite", (s) => s.put(record));
  }
  async delete(id) {
    const db = await this._open();
    if (!db) return this._fallback.delete(id);
    await this._tx("readwrite", (s) => s.delete(id));
  }
  async getAll() {
    const db = await this._open();
    if (!db) return this._fallback.getAll();
    const res = await this._tx("readonly", (s) => s.getAll());
    return Array.isArray(res) ? res : [];
  }
}

function isoNow() {
  return new Date().toISOString();
}

export class OfflineVault {
  constructor(backend = null) {
    this._db = backend || new IndexedDbBackend();
  }

  /** Merge the server's library list into the local vault without clobbering dirty/offline notes. */
  async cacheLibraryList(serverNotes) {
    if (!Array.isArray(serverNotes)) return;
    const existing = await this._db.getAll();
    const byId = new Map(existing.map((r) => [r.id, r]));
    const serverIds = new Set();

    for (const meta of serverNotes) {
      if (!meta || typeof meta.id !== "string") continue;
      serverIds.add(meta.id);
      const cur = byId.get(meta.id);
      if (cur && (cur.dirty || cur.deleted || cur.isLocalOnly)) continue;
      await this._db.put({
        id: meta.id,
        meta,
        strokes: meta.locked ? null : cur?.strokes || null, // locked notes are never kept on the device
        dirty: false,
        isLocalOnly: false,
        deleted: false,
        updatedAt: Date.now(),
      });
    }

    // Remove clean cached notes that were deleted on the server.
    for (const rec of existing) {
      if (!rec.isLocalOnly && !rec.dirty && !rec.deleted && !serverIds.has(rec.id)) {
        await this._db.delete(rec.id);
      }
    }
  }

  /** Cache a fetched note's metadata + strokes for offline viewing/editing. */
  async cacheNote(id, meta, strokes) {
    if (!id || !meta) return;
    const cur = await this._db.get(id);
    if (cur && (cur.dirty || cur.deleted)) return;
    await this._db.put({
      id,
      meta,
      strokes: meta.locked ? null : strokes || { format: 1, pages: [{ strokes: [] }] },
      dirty: false,
      isLocalOnly: false,
      deleted: false,
      updatedAt: Date.now(),
    });
    await this.pruneCleanStrokes();
  }

  /**
   * LRU storage bound: keep full strokes for all dirty/offline notes plus the
   * most recently opened `maxCached` clean notes; strip strokes (keeping meta)
   * from older clean entries so tablet storage never creeps indefinitely.
   */
  async pruneCleanStrokes(maxCached = MAX_CACHED_STROKES) {
    const all = await this._db.getAll();
    const cleanWithStrokes = all
      .filter((r) => !r.dirty && !r.isLocalOnly && !r.deleted && r.strokes)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (cleanWithStrokes.length <= maxCached) return 0;
    let pruned = 0;
    for (const rec of cleanWithStrokes.slice(maxCached)) {
      await this._db.put({ ...rec, strokes: null });
      pruned++;
    }
    return pruned;
  }

  /** Create a brand new note while offline. */
  async createOfflineNote({ title = "", folder = "", pinned = false, background = "lined" } = {}) {
    const id = makeLocalNoteId();
    const now = isoNow();
    const cleanTitle = String(title || "").trim().slice(0, 200) || "Untitled note";
    const meta = {
      format: 1,
      id,
      title: cleanTitle,
      created: now,
      updated: now,
      revision: 0,
      page_count: 1,
      background,
      folder: String(folder || "").trim().slice(0, 60),
      pinned: Boolean(pinned),
      has_transcription: false,
      offline_pending: true,
    };
    const strokes = { format: 1, pages: [{ strokes: [] }] };
    await this._db.put({
      id,
      meta,
      strokes,
      dirty: true,
      isLocalOnly: true,
      deleted: false,
      updatedAt: Date.now(),
    });
    return { note: meta, strokes };
  }

  /** Persist a NoteModel draft locally (used on every edit/save so nothing is ever lost). */
  async saveLocalDraft(model, { dirty = true } = {}) {
    if (!model || !model.id) return;
    const cur = await this._db.get(model.id);
    const now = isoNow();
    const payload = model.toPayload();
    const isLocalOnly = Boolean(cur?.isLocalOnly || isLocalNoteId(model.id));
    const meta = {
      ...(cur?.meta || { format: 1, created: now, has_transcription: false }),
      id: model.id,
      title: payload.title || "Untitled note",
      updated: now,
      revision: model.revision,
      page_count: payload.pages.length,
      background: payload.background,
      landscape: Boolean(payload.landscape),
      paper: payload.paper || "#ffffff",
      folder: payload.folder || "",
      pinned: Boolean(payload.pinned),
      offline_pending: Boolean(dirty || isLocalOnly),
    };
    await this._db.put({
      id: model.id,
      meta,
      strokes: { format: 1, pages: payload.pages },
      deletedIds: [...(model.deletedIds || [])],
      dirty: Boolean(dirty || isLocalOnly),
      isLocalOnly,
      deleted: false,
      updatedAt: Date.now(),
    });
  }

  /** Update lightweight metadata (pin/folder/title) offline. */
  async updateLocalMeta(id, patch) {
    const cur = await this._db.get(id);
    if (!cur || cur.deleted) return null;
    const meta = { ...cur.meta, updated: isoNow(), offline_pending: true };
    if ("title" in patch) meta.title = String(patch.title || "").trim().slice(0, 200) || "Untitled note";
    if ("folder" in patch) meta.folder = String(patch.folder || "").trim().slice(0, 60);
    if ("pinned" in patch) meta.pinned = Boolean(patch.pinned);
    const updated = { ...cur, meta, dirty: true, updatedAt: Date.now() };
    await this._db.put(updated);
    return meta;
  }

  /** Delete a note offline (removes local-only notes immediately; queues server notes for deletion). */
  async markDeleted(id) {
    const cur = await this._db.get(id);
    if (!cur) return;
    if (cur.isLocalOnly || isLocalNoteId(id)) {
      await this._db.delete(id);
    } else {
      await this._db.put({ ...cur, deleted: true, dirty: true, updatedAt: Date.now() });
    }
  }

  /** Move an offline-created draft to the id the PC gave it. It stays queued, so a
   * failed upload retries the save instead of creating another note. */
  async promoteLocal(localId, newId, revision) {
    const cur = await this._db.get(localId);
    if (!cur) return;
    await this._db.put({
      ...cur,
      id: newId,
      meta: { ...cur.meta, id: newId, revision },
      isLocalOnly: false,
      dirty: true,
      updatedAt: Date.now(),
    });
    await this._db.delete(localId);
  }

  async getNote(id) {
    const rec = await this._db.get(id);
    if (!rec || rec.deleted) return null;
    return rec;
  }

  /** Return all non-deleted notes sorted pinned-first, then newest updated first. */
  async listNotes() {
    const all = await this._db.getAll();
    const visible = all
      .filter((r) => !r.deleted && r.meta)
      .map((r) => ({ ...r.meta, offline_pending: Boolean(r.dirty || r.isLocalOnly) }));
    visible.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return String(b.updated || "").localeCompare(String(a.updated || ""));
    });
    return visible;
  }

  async getPendingNotes() {
    const all = await this._db.getAll();
    return all
      .filter((r) => r.dirty || r.isLocalOnly || r.deleted)
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  }

  async getPendingCount() {
    const pending = await this.getPendingNotes();
    return pending.length;
  }

  /** Mark a note synced after pushing to the PC (handling ID promotion for offline-created notes). */
  async markSynced(localId, { newId = localId, meta = null, strokes = null, deleted = false } = {}) {
    if (deleted) {
      await this._db.delete(localId);
      return;
    }
    if (newId !== localId) {
      await this._db.delete(localId);
    }
    if (meta) {
      await this._db.put({
        id: newId,
        meta: { ...meta, offline_pending: false },
        strokes: strokes || null,
        dirty: false,
        isLocalOnly: false,
        deleted: false,
        updatedAt: Date.now(),
      });
    }
  }
}

export const vault = new OfflineVault();
