// Small fetch wrapper: JSON in and out, timeouts, and clear error types.

export const CLIENT_ID = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

function loadOrCreateDeviceId() {
  const key = "fauxnotes:deviceId";
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[A-Za-z0-9_-]{4,48}$/.test(saved)) return saved;
    const fresh = `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export const DEVICE_ID = loadOrCreateDeviceId();

export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data || {};
  }
}

export class NetworkError extends Error {
  constructor(message) {
    super(message);
    this.name = "NetworkError";
  }
}

let failureHook = null;
/** Developer mode: called with a description of every failed request. */
export function onApiFailure(fn) {
  failureHook = fn;
}

/** False once a request fails to reach the PC, until one gets through again. */
export let pcReachable = true;

/** `hasFallback`: this device can do it alone, so don't wait again for a PC that just didn't answer. */
export async function api(method, url, body, { timeout = 30000, hasFallback = false } = {}) {
  if (hasFallback && !pcReachable) throw new NetworkError("Can't reach your PC");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    const headers = { "X-Client-Id": CLIENT_ID };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    pcReachable = true;
  } catch (err) {
    pcReachable = false;
    failureHook?.(`${method} ${url} failed: ${err?.name}: ${err?.message}`);
    throw new NetworkError(err && err.name === "AbortError" ? "The PC took too long to answer" : "Can't reach your PC");
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    failureHook?.(`${method} ${url} -> HTTP ${res.status} ${(data && data.error) || ""}`);
    throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`, data);
  }
  return data;
}

/** Fire-and-forget live-sync event (in-progress stroke, stroke-end, or page switch). */
export function sendLive(noteId, payload) {
  if (!noteId || !payload) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  fetch(`/api/notes/${encodeURIComponent(noteId)}/live`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": CLIENT_ID },
    body: JSON.stringify(payload),
    signal: controller.signal,
    cache: "no-store",
  })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}
