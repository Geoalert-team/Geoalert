// What this browser already rang, plus the sound setting and the resident's picks.
// Storage can be blocked (private window), so every read and write falls back to
// a copy kept in this module: "rings once per page session" still holds.
export const RANG_KEY = 'geoalert.alarm.rang';
export const SOUND_KEY = 'geoalert.alarm.sound';
export const SHOWING_KEY = 'geoalert.alarm.showing';
export const PICKS_KEY = 'geoalert.alertPicks';
export const PUSH_AUDIENCE_KEY = 'geoalert.push.audience';
export const KEEP_MS = 3 * 24 * 3600 * 1000;

const LOCK_NAME = 'geoalert-alarm-rang';
const fallback = new Map();
// Keys whose last write failed while reads may still work (storage full, old
// Safari private mode): storage holds a stale value, so the copy here wins
const unsaved = new Set();

function read(key) {
  if (unsaved.has(key)) return fallback.get(key) ?? null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? null : raw;
  } catch {
    return fallback.has(key) ? fallback.get(key) : null;
  }
}

function write(key, value) {
  fallback.set(key, value);
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    unsaved.delete(key);
  } catch {
    // blocked or full: the in-memory copy is all we have
    unsaved.add(key);
  }
}

function readJson(key) {
  try {
    const raw = read(key);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function readRang() {
  const value = readJson(RANG_KEY);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function hasRung(key) {
  return Object.prototype.hasOwnProperty.call(readRang(), key);
}

export function markRung(keys, now = Date.now()) {
  const kept = {};
  for (const [k, at] of Object.entries(readRang())) {
    if (typeof at === 'number' && now - at <= KEEP_MS) kept[k] = at;
  }
  for (const k of keys) kept[k] = now;
  write(RANG_KEY, JSON.stringify(kept));
}

// The lock makes check-and-mark atomic across tabs; without it a single tab is safe anyway.
export function claim(key, now = Date.now()) {
  const attempt = () => {
    if (hasRung(key)) return false;
    markRung([key], now);
    return true;
  };
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return Promise.resolve(locks.request(LOCK_NAME, async () => attempt()));
  }
  return Promise.resolve(attempt());
}

export function readSoundOn() {
  return read(SOUND_KEY) === 'on';
}

export function writeSoundOn(on) {
  write(SOUND_KEY, on ? 'on' : 'off');
}

export function readShowing() {
  const v = readJson(SHOWING_KEY);
  if (!v || !Array.isArray(v.ids) || typeof v.at !== 'number') return null;
  return { ids: v.ids, at: v.at };
}

export function writeShowing(ids, at) {
  write(SHOWING_KEY, JSON.stringify({ ids, at }));
}

export function readPicks() {
  const v = readJson(PICKS_KEY);
  if (!v || typeof v !== 'object') return null;
  return {
    barangayIds: Array.isArray(v.barangayIds) ? v.barangayIds : [],
    allCity: Boolean(v.allCity),
    hazardTypeIds: Array.isArray(v.hazardTypeIds) ? v.hazardTypeIds : [],
  };
}

export function writePicks(picks) {
  write(PICKS_KEY, picks ? JSON.stringify(picks) : null);
}

// Who made this browser's push subscription: 'staff' or 'resident', or null
// when unknown (never set, cleared on turning off, or storage blocked)
export function readPushAudience() {
  const v = read(PUSH_AUDIENCE_KEY);
  return v === 'staff' || v === 'resident' ? v : null;
}

export function writePushAudience(audience) {
  write(PUSH_AUDIENCE_KEY, audience === 'staff' || audience === 'resident' ? audience : null);
}
