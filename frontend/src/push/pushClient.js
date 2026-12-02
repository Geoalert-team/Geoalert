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

// Residents pass their picks; staff pass null (the server links the
// subscription to the signed-in account). Which of the two made it is
// remembered, so each panel and sign-out only treat their own as theirs.
export async function turnOnPush(picks) {
  try {
    // Must come first: it has to run inside the caller's click.
    const permission = await Notification.requestPermission();
    // 'default' means the request was closed, or the browser muted it (Chrome
    // shows a small icon in the address bar instead): not a block
    if (permission !== 'granted') return { ok: false, reason: permission === 'denied' ? 'denied' : 'dismissed' };

    const { enabled, public_key: publicKey } = await pushApi.key();
    if (!enabled || !publicKey) return { ok: false, reason: 'disabled' };

    const reg = await navigator.serviceWorker.register(SW_URL);
    let before = null;
    try {
      before = (await reg.pushManager.getSubscription()) || null;
    } catch { /* treated as none */ }
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    const json = sub.toJSON();
    try {
      await pushApi.subscribe({
        endpoint: json.endpoint,
        keys: json.keys,
        barangays: picks ? picks.barangayIds || [] : [],
        hazard_types: picks ? picks.hazardTypeIds || [] : [],
        all_city: picks ? Boolean(picks.allCity) : false,
      });
    } catch {
      // The server has no row for it: a new browser subscription would only
      // make this device look subscribed. One that was here before stays.
      if (!before) {
        try { await sub.unsubscribe(); } catch { /* nothing more to do */ }
      }
      return { ok: false, reason: 'error' };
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

export async function sendTestPush(delaySeconds = 20) {
  const sub = await currentSubscription();
  if (!sub) return;
  await pushApi.test(sub.endpoint, delaySeconds);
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
