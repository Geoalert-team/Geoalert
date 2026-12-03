import {
  pushSupport, urlBase64ToUint8Array, turnOnPush, turnOffPush, sendTestPush, forgetStaffPush,
  serverStatus, serverReason, activeRegistration, markSeen, resetSeenMemory,
} from './pushClient';
import { readPushAudience, writePushAudience } from '../alarm/memory';
import { pushApi } from '../api/pushApi';

jest.mock('../api/pushApi', () => ({
  pushApi: {
    key: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), test: jest.fn(), status: jest.fn(), seen: jest.fn(),
  },
}));

const CHROME = 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605 Safari/604';
const VAPID =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';

const fullWindow = (extra = {}) => ({
  PushManager: function PushManager() {},
  Notification: { permission: 'default' },
  matchMedia: () => ({ matches: false }),
  ...extra,
});
const nav = (ua, extra = {}) => ({ userAgent: ua, serviceWorker: {}, ...extra });

describe('pushSupport', () => {
  it('in-app browsers are detected', () => {
    ['FBAN/FBIOS', 'FBAV/400', 'FB_IAB/FB4A', 'Instagram 300', 'Messenger'].forEach((tag) => {
      expect(pushSupport({ window: fullWindow(), navigator: nav(`${CHROME} ${tag}`) })).toBe('in-app-browser');
    });
  });

  it('an iPhone outside the Home Screen needs install; inside it is supported', () => {
    expect(pushSupport({ window: fullWindow(), navigator: nav(IPHONE) })).toBe('ios-needs-install');
    expect(pushSupport({ window: fullWindow(), navigator: nav(IPHONE, { standalone: true }) })).toBe('supported');
    const standaloneWin = fullWindow({ matchMedia: (q) => ({ matches: q.includes('standalone') }) });
    expect(pushSupport({ window: standaloneWin, navigator: nav(IPHONE) })).toBe('supported');
    const ipadAsMac = nav('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari', { maxTouchPoints: 5 });
    expect(pushSupport({ window: fullWindow(), navigator: ipadAsMac })).toBe('ios-needs-install');
  });

  it('missing PushManager is unsupported', () => {
    const w = fullWindow();
    delete w.PushManager;
    expect(pushSupport({ window: w, navigator: nav(CHROME) })).toBe('unsupported');
    expect(pushSupport({ window: fullWindow(), navigator: { userAgent: CHROME } })).toBe('unsupported');
    expect(pushSupport({ window: fullWindow(), navigator: nav(CHROME) })).toBe('supported');
  });
});

describe('urlBase64ToUint8Array', () => {
  it('decodes a VAPID key to 65 bytes', () => {
    const out = urlBase64ToUint8Array(VAPID);
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.length).toBe(65);
    expect(out[0]).toBe(4);
  });
});

describe('turn on and off', () => {
  let subscription;
  let pushManager;
  let register;

  beforeEach(() => {
    jest.clearAllMocks();
    subscription = {
      endpoint: 'https://fcm.googleapis.com/x',
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'P', auth: 'A' } }),
      unsubscribe: jest.fn().mockResolvedValue(true),
    };
    pushManager = {
      subscribe: jest.fn().mockResolvedValue(subscription),
      getSubscription: jest.fn().mockResolvedValue(subscription),
    };
    register = jest.fn().mockResolvedValue({ pushManager });
    Object.defineProperty(global.navigator, 'serviceWorker', {
      configurable: true,
      value: { register, ready: Promise.resolve({ pushManager }) },
    });
    global.Notification = { permission: 'default', requestPermission: jest.fn().mockResolvedValue('granted') };
    pushApi.key.mockResolvedValue({ enabled: true, public_key: VAPID });
    pushApi.subscribe.mockResolvedValue({});
    pushApi.unsubscribe.mockResolvedValue({});
    pushApi.test.mockResolvedValue({});
  });

  it('turnOnPush asks permission, subscribes and sends the picks', async () => {
    const res = await turnOnPush({ barangayIds: [3, 4], allCity: false, hazardTypeIds: [1] });
    expect(res).toEqual({ ok: true });
    expect(global.Notification.requestPermission).toHaveBeenCalled();
    expect(register).toHaveBeenCalledWith('/push-sw.js');
    const opts = pushManager.subscribe.mock.calls[0][0];
    expect(opts.userVisibleOnly).toBe(true);
    expect(opts.applicationServerKey.length).toBe(65);
    expect(pushApi.subscribe).toHaveBeenCalledWith({
      endpoint: 'https://fcm.googleapis.com/x',
      keys: { p256dh: 'P', auth: 'A' },
      barangays: [3, 4],
      hazard_types: [1],
      all_city: false,
    });
    await turnOnPush(null);
    expect(pushApi.subscribe).toHaveBeenLastCalledWith(
      expect.objectContaining({ barangays: [], hazard_types: [], all_city: false })
    );
  });

  it('turnOnPush reports denied permission and does not subscribe', async () => {
    global.Notification.requestPermission.mockResolvedValue('denied');
    expect(await turnOnPush(null)).toEqual({ ok: false, reason: 'denied' });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(pushApi.subscribe).not.toHaveBeenCalled();
  });

  it('turnOnPush tells a dismissed or hidden permission request apart from a block', async () => {
    // Chrome can mute the request (a small icon in the address bar) or the
    // person can close it: the answer is 'default', not 'denied'
    global.Notification.requestPermission.mockResolvedValue('default');
    expect(await turnOnPush(null)).toEqual({ ok: false, reason: 'dismissed' });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(pushApi.subscribe).not.toHaveBeenCalled();
  });

  it('turnOnPush reports disabled when the server has no keys', async () => {
    pushApi.key.mockResolvedValue({ enabled: false, public_key: '' });
    expect(await turnOnPush(null)).toEqual({ ok: false, reason: 'disabled' });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('turnOffPush unsubscribes in the browser and on the server even if one fails', async () => {
    subscription.unsubscribe.mockRejectedValue(new Error('boom'));
    await expect(turnOffPush()).resolves.toBeUndefined();
    expect(pushApi.unsubscribe).toHaveBeenCalledWith('https://fcm.googleapis.com/x');
    subscription.unsubscribe.mockResolvedValue(true);
    pushApi.unsubscribe.mockRejectedValue(new Error('net'));
    await expect(turnOffPush()).resolves.toBeUndefined();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('a failed save on the server undoes a browser subscription this call made', async () => {
    window.localStorage.clear();
    pushManager.getSubscription.mockResolvedValue(null);
    pushApi.subscribe.mockRejectedValue({ response: { status: 429, data: { detail: 'Request was throttled.' } } });
    expect(await turnOnPush({ barangayIds: [3], allCity: false, hazardTypeIds: [] })).toEqual({
      ok: false, reason: 'error', step: 'server', detail: 'Request was throttled.',
    });
    expect(pushManager.subscribe).toHaveBeenCalled();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(readPushAudience()).toBeNull();
  });

  it('a failed save keeps a browser subscription that was there before', async () => {
    pushApi.subscribe.mockRejectedValue(new Error('offline'));
    expect(await turnOnPush(null)).toEqual({
      ok: false, reason: 'error', step: 'server', detail: 'no answer from the server',
    });
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
  });

  it("a browser that won't subscribe is reported as the browser's refusal, with its reason", async () => {
    const err = new Error('Registration failed - push service error');
    err.name = 'AbortError';
    pushManager.subscribe.mockRejectedValue(err);
    expect(await turnOnPush(null)).toEqual({
      ok: false, reason: 'error', step: 'browser', detail: 'AbortError: Registration failed - push service error',
    });
    expect(pushApi.subscribe).not.toHaveBeenCalled();

    register.mockRejectedValue(new TypeError('Failed to register a ServiceWorker'));
    expect(await turnOnPush(null)).toMatchObject({ ok: false, step: 'browser', detail: 'TypeError: Failed to register a ServiceWorker' });
  });

  // A first-time worker that is still installing, as a slow phone leaves it
  const installingWorker = () => {
    const listeners = [];
    return {
      state: 'installing',
      addEventListener: (type, fn) => { if (type === 'statechange') listeners.push(fn); },
      become(state) { this.state = state; listeners.forEach((fn) => fn()); },
    };
  };
  const neverReady = () => new Promise(() => {});

  it('the first tap waits for a new worker to start before subscribing (no "no active Service Worker")', async () => {
    const worker = installingWorker();
    const reg = { pushManager, active: null, installing: worker, waiting: null };
    register.mockResolvedValue(reg);
    navigator.serviceWorker.ready = neverReady();
    pushManager.subscribe.mockImplementation(() =>
      reg.active ? Promise.resolve(subscription) : Promise.reject(Object.assign(
        new Error("Failed to execute 'subscribe' on 'PushManager': Subscription failed - no active Service Worker"),
        { name: 'AbortError' },
      )));

    const pending = turnOnPush(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    worker.become('installed');
    worker.become('activating');
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    reg.active = worker;
    reg.installing = null;
    worker.become('activated');
    expect(await pending).toEqual({ ok: true });
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
  });

  it('a worker that fails to install is reported, not left hanging', async () => {
    const worker = installingWorker();
    const reg = { pushManager, active: null, installing: worker, waiting: null };
    register.mockResolvedValue(reg);
    navigator.serviceWorker.ready = neverReady();
    const pending = turnOnPush(null);
    await new Promise((r) => setTimeout(r, 0));
    reg.installing = null;
    worker.become('redundant');
    expect(await pending).toEqual({
      ok: false, reason: 'error', step: 'browser', detail: 'Error: the alert service failed to start',
    });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('an already running worker is used straight away; one that never starts times out', async () => {
    register.mockResolvedValue({ pushManager, active: {} });
    navigator.serviceWorker.ready = neverReady();
    await expect(activeRegistration(50)).resolves.toMatchObject({ pushManager });

    register.mockResolvedValue({ pushManager, active: null, installing: null, waiting: null });
    await expect(activeRegistration(50)).rejects.toThrow('the alert service did not start in time');
  });

  it('serverStatus asks the server about this subscription, and is null when it cannot', async () => {
    pushApi.status.mockResolvedValue({ subscribed: true, staff: false, yours: false });
    expect(await serverStatus(subscription)).toEqual({ subscribed: true, staff: false, yours: false });
    expect(pushApi.status).toHaveBeenCalledWith('https://fcm.googleapis.com/x');
    pushApi.status.mockRejectedValue(new Error('net'));
    expect(await serverStatus(subscription)).toBeNull();
    pushApi.status.mockClear();
    expect(await serverStatus(null)).toEqual({ subscribed: false, staff: false, yours: false });
    expect(pushApi.status).not.toHaveBeenCalled();
  });

  it('turning on remembers who made the subscription; turning off forgets it', async () => {
    window.localStorage.clear();
    await turnOnPush({ barangayIds: [3], allCity: false, hazardTypeIds: [] });
    expect(readPushAudience()).toBe('resident');
    await turnOnPush(null);
    expect(readPushAudience()).toBe('staff');
    await turnOffPush();
    expect(readPushAudience()).toBeNull();
  });

  it("signing out turns off staff's subscription and an unknown one, never a resident's", async () => {
    writePushAudience('resident');
    await forgetStaffPush();
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    expect(pushApi.unsubscribe).not.toHaveBeenCalled();
    expect(readPushAudience()).toBe('resident');

    writePushAudience('staff');
    await forgetStaffPush();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushApi.unsubscribe).toHaveBeenCalledWith('https://fcm.googleapis.com/x');
    expect(readPushAudience()).toBeNull();

    // Unknown (made before this was remembered, or storage blocked): as before, turned off
    await forgetStaffPush();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('sendTestPush calls the server with the endpoint, or nothing without a subscription', async () => {
    await sendTestPush();
    expect(pushApi.test).toHaveBeenCalledWith('https://fcm.googleapis.com/x', 20);
    pushManager.getSubscription.mockResolvedValue(null);
    pushApi.test.mockClear();
    await sendTestPush(5);
    expect(pushApi.test).not.toHaveBeenCalled();
  });

  it('markSeen tells the server the alert keys this device saw, once each, and never throws', async () => {
    resetSeenMemory();
    const Z = '581cf4b2-549c-4667-9469-5336b58344d8';
    const endpoint = 'https://fcm.googleapis.com/x';
    pushApi.seen.mockResolvedValue({ ok: true });
    // All-clears, tests and anything not an alert key have no reminders
    await markSeen([`${Z}:Orange`, `${Z}:clear`, `test:${Z}`, 'z9:Red', `${Z}:Orange`]);
    expect(pushApi.seen).toHaveBeenCalledTimes(1);
    expect(pushApi.seen).toHaveBeenCalledWith(endpoint, [`${Z}:Orange`]);

    // Already told from this page; an event instead of keys; nothing to tell
    pushApi.seen.mockClear();
    await markSeen([`${Z}:Orange`]);
    await markSeen(new Event('pointerdown'));
    await markSeen([]);
    expect(pushApi.seen).not.toHaveBeenCalled();

    // No subscription on this browser: nothing to ask
    pushManager.getSubscription.mockResolvedValue(null);
    await markSeen([`${Z}:Red`]);
    expect(pushApi.seen).not.toHaveBeenCalled();

    // A failure never throws, and the key is tried again next time
    pushManager.getSubscription.mockResolvedValue(subscription);
    pushApi.seen.mockRejectedValue(new Error('offline'));
    await expect(markSeen([`${Z}:Red`])).resolves.toBeUndefined();
    pushApi.seen.mockResolvedValue({ ok: true });
    await markSeen([`${Z}:Red`]);
    expect(pushApi.seen).toHaveBeenLastCalledWith(endpoint, [`${Z}:Red`]);
  });

  it('a refused test alert says why: the hourly limit and when to try again, or the reason', async () => {
    pushApi.test.mockRejectedValue({
      response: { status: 429, headers: { 'retry-after': '1680' }, data: { detail: 'Request was throttled.' } },
    });
    await expect(sendTestPush()).rejects.toThrow('Too many test alerts from this network. Try again in 28 minutes.');

    // No header: the wait comes from DRF's words
    pushApi.test.mockRejectedValue({
      response: { status: 429, headers: {}, data: { detail: 'Request was throttled. Expected available in 40 seconds.' } },
    });
    await expect(sendTestPush()).rejects.toThrow('Try again in 1 minute.');

    pushApi.test.mockRejectedValue({ response: { status: 429, headers: {}, data: {} } });
    await expect(sendTestPush()).rejects.toThrow('Too many test alerts from this network. Try again later.');

    pushApi.test.mockRejectedValue({ response: { status: 404, data: { detail: 'Unknown subscription.' } } });
    await expect(sendTestPush()).rejects.toThrow("The server doesn't have this device's alerts. Turn alerts off, then on again.");

    pushApi.test.mockRejectedValue({ response: { status: 503, data: { detail: 'Push is not available.' } } });
    await expect(sendTestPush()).rejects.toThrow("Couldn't send the test alert (Push is not available.). Please try again.");

    pushApi.test.mockRejectedValue(new Error('Network Error'));
    await expect(sendTestPush()).rejects.toThrow("Couldn't send the test alert (no answer from the server). Please try again.");
  });
});

describe('serverReason', () => {
  it('reads the detail, the first field error, a nested key error, or the status', () => {
    expect(serverReason({ response: { status: 503, data: { detail: 'Push is not available.' } } }))
      .toBe('Push is not available.');
    expect(serverReason({ response: { status: 400, data: { endpoint: ['This is not a supported push endpoint.'] } } }))
      .toBe('endpoint: This is not a supported push endpoint.');
    expect(serverReason({ response: { status: 400, data: { non_field_errors: ['Pick a barangay or all of the city.'] } } }))
      .toBe('Pick a barangay or all of the city.');
    expect(serverReason({ response: { status: 400, data: { keys: { p256dh: ['p256dh is not a valid P-256 key.'] } } } }))
      .toBe('keys.p256dh: p256dh is not a valid P-256 key.');
    expect(serverReason({ response: { status: 502, data: '<html>' } })).toBe('HTTP 502');
    expect(serverReason(new Error('Network Error'))).toBe('no answer from the server');
  });
});
