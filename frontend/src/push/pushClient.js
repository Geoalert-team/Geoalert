import { pushApi } from '../api/pushApi';
import { readPushAudience, writePushAudience } from '../alarm/memory';

const SW_URL = '/push-sw.js';
const IN_APP = /FBAN|FBAV|FB_IAB|Instagram|Messenger/;

export function pushSupport(env = { window, navigator }) {
  const win = env.window || {};
  const nav = env.navigator || {};
  const ua = nav.userAgent || '';
  if (IN_APP.test(ua)) return 'in-app-browser';

  const iosDevice =
    /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
  if (iosDevice) {
    const standalone =
      nav.standalone === true ||
      (typeof win.matchMedia === 'function' && Boolean(win.matchMedia('(display-mode: standalone)').matches));
    if (!standalone) return 'ios-needs-install';
  }
  if (!('serviceWorker' in nav) || !win.PushManager || !win.Notification) return 'unsupported';
  return 'supported';
}

export function urlBase64ToUint8Array(s) {
  const padded = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

const START_WAIT_MS = 15000;

// register() settles while a first-time worker is still installing, and
// subscribe() refuses until one is active ("Subscription failed - no active
// Service Worker"): a phone is slow enough to hit that on the first tap.
// So wait for it to start, or fail with a reason instead of hanging.
export async function activeRegistration(wait = START_WAIT_MS) {
  const sw = navigator.serviceWorker;
  const reg = await sw.register(SW_URL);
  if (reg.active) return reg;
  const worker = reg.installing || reg.waiting;
  let timer;
  const started = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('the alert service did not start in time')), wait);
    if (worker && typeof worker.addEventListener === 'function') {
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') resolve(reg);
        // Failed to install, and nothing else is on its way
        else if (worker.state === 'redundant' && !reg.active && !reg.installing && !reg.waiting) {
          reject(new Error('the alert service failed to start'));
        }
      });
    }
    // Settles once this site's worker is active, whichever copy that is
    Promise.resolve(sw.ready).then(() => resolve(reg), () => {});
  });
  try {
    return await started;
  } finally {
    clearTimeout(timer);
  }
}

// `ready` never settles when nothing is registered, so ask for the registration.
async function getRegistration() {
  const sw = navigator.serviceWorker;
  if (typeof sw.getRegistration === 'function') return (await sw.getRegistration()) || null;
  return sw.ready;
}

export async function currentSubscription() {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      // Harmless repeat: lets the browser pick up a new version of the worker.
      await navigator.serviceWorker.register(SW_URL);
    }
    const reg = await getRegistration();
    return reg ? (await reg.pushManager.getSubscription()) || null : null;
  } catch {
    return null;
  }
}

// An alert's alarm key ('<zone id>:<severity>'); all-clears and tests have no reminders
const ALERT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(Red|Orange|Green)$/;
const toldSeen = new Set(); // keys already sent from this page, so a bell opened again asks nothing

// Tells the server this device has seen these alerts, so their reminder pushes
// stop here. Fire and forget: never throws, and asks nothing without a subscription.
export async function markSeen(keys) {
  try {
    const fresh = [...new Set(Array.isArray(keys) ? keys : [])]
      .filter((k) => typeof k === 'string' && ALERT_KEY.test(k) && !toldSeen.has(k))
      .slice(0, 20);
    if (fresh.length === 0 || typeof navigator === 'undefined' || !navigator.serviceWorker) return;
    const reg = await getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) return;
    await pushApi.seen(sub.endpoint, fresh);
    fresh.forEach((k) => toldSeen.add(k));
  } catch { /* the reminders just keep coming */ }
}

// For tests: forget what this page has told the server
export function resetSeenMemory() {
  toldSeen.clear();
}

// What the server holds for this browser's subscription ({ subscribed, staff,
// yours }), or null when it couldn't be asked. A browser keeps a subscription
// the server never saved or has since dropped, so "On" waits for this.
export async function serverStatus(sub) {
  if (!sub) return { subscribed: false, staff: false, yours: false };
  try {
    return await pushApi.status(sub.endpoint);
  } catch {
    return null;
  }
}

const clip = (text) => (text.length > 140 ? `${text.slice(0, 139)}…` : text);

// Why the browser wouldn't subscribe, e.g. "AbortError: Registration failed - push service error"
function browserReason(err) {
  if (err && err.name && err.message) return clip(`${err.name}: ${err.message}`);
  return clip(String((err && (err.name || err.message)) || err || 'unknown'));
}

// Why the server refused, from its answer: a detail, the first field error, or the status
export function serverReason(err) {
  const res = err && err.response;
  if (!res) return 'no answer from the server';
  const data = res.data;
  if (data && typeof data === 'object') {
    if (typeof data.detail === 'string') return clip(data.detail);
    const [field, msgs] = Object.entries(data)[0] || [];
    const first = Array.isArray(msgs) ? msgs[0] : msgs;
    if (field && first && typeof first !== 'object') {
      return clip(field === 'non_field_errors' ? String(first) : `${field}: ${first}`);
    }
    if (field && first && typeof first === 'object') {
      const [inner, innerMsgs] = Object.entries(first)[0] || [];
      if (inner) return clip(`${field}.${inner}: ${Array.isArray(innerMsgs) ? innerMsgs[0] : innerMsgs}`);
    }
  }
  return `HTTP ${res.status}`;
}

// Residents pass their picks; staff pass null (the server links the
// subscription to the signed-in account). Which of the two made it is
// remembered, so each panel and sign-out only treat their own as theirs.
// A failure says which side refused (step 'browser' or 'server') and why.
export async function turnOnPush(picks) {
  try {
    // Must come first: it has to run inside the caller's click.
    const permission = await Notification.requestPermission();
    // 'default' means the request was closed, or the browser muted it (Chrome
    // shows a small icon in the address bar instead): not a block
    if (permission !== 'granted') return { ok: false, reason: permission === 'denied' ? 'denied' : 'dismissed' };

    let enabled;
    let publicKey;
    try {
      ({ enabled, public_key: publicKey } = await pushApi.key());
    } catch (err) {
      return { ok: false, reason: 'error', step: 'server', detail: serverReason(err) };
    }
    if (!enabled || !publicKey) return { ok: false, reason: 'disabled' };

    let sub;
    let before = null;
    try {
      const reg = await activeRegistration();
      try {
        before = (await reg.pushManager.getSubscription()) || null;
      } catch { /* treated as none */ }
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    } catch (err) {
      return { ok: false, reason: 'error', step: 'browser', detail: browserReason(err) };
    }
    const json = sub.toJSON();
    try {
      await pushApi.subscribe({
        endpoint: json.endpoint,
        keys: json.keys,
        barangays: picks ? picks.barangayIds || [] : [],
        hazard_types: picks ? picks.hazardTypeIds || [] : [],
        all_city: picks ? Boolean(picks.allCity) : false,
      });
    } catch (err) {
      // The server has no row for it: a new browser subscription would only
      // make this device look subscribed. One that was here before stays.
      if (!before) {
        try { await sub.unsubscribe(); } catch { /* nothing more to do */ }
      }
      return { ok: false, reason: 'error', step: 'server', detail: serverReason(err) };
    }
    writePushAudience(picks ? 'resident' : 'staff');
    return { ok: true };
  } catch {
    return { ok: false, reason: typeof Notification === 'undefined' ? 'unsupported' : 'error' };
  }
}

export async function turnOffPush() {
  let sub = null;
  try {
    sub = await currentSubscription();
  } catch { /* nothing to undo */ }
  writePushAudience(null);
  if (!sub) return;
  const endpoint = sub.endpoint;
  try { await sub.unsubscribe(); } catch { /* still tell the server */ }
  try { await pushApi.unsubscribe(endpoint); } catch { /* the server drops dead endpoints itself */ }
}

// Why a test alert wasn't sent, for the panel to show as it is
export function testFailure(err) {
  const res = err && err.response;
  if (res && res.status === 429) {
    // DRF gives the wait in Retry-After, and in its words as a fallback
    const headers = res.headers || {};
    let seconds = Number(headers['retry-after'] ?? headers['Retry-After']);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      const m = /available in (\d+) second/.exec((res.data && res.data.detail) || '');
      seconds = m ? Number(m[1]) : NaN;
    }
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.ceil(seconds / 60)) : null;
    return 'Too many test alerts from this network. '
      + (minutes ? `Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` : 'Try again later.');
  }
  if (res && res.status === 404) {
    return "The server doesn't have this device's alerts. Turn alerts off, then on again.";
  }
  return `Couldn't send the test alert (${serverReason(err)}). Please try again.`;
}

// Rejects with an Error whose message says why, in words for the panel
export async function sendTestPush(delaySeconds = 20) {
  const sub = await currentSubscription();
  if (!sub) return;
  try {
    await pushApi.test(sub.endpoint, delaySeconds);
  } catch (err) {
    throw new Error(testFailure(err));
  }
}

// For logout: turns off a subscription staff made, and never throws. A
// resident's (made before signing in) stays. One whose maker is unknown
// (storage blocked, or made before this was remembered) is treated as staff,
// as sign-out always did.
export async function forgetStaffPush() {
  try {
    if (readPushAudience() === 'resident') return;
    await turnOffPush();
  } catch { /* ignore */ }
}
