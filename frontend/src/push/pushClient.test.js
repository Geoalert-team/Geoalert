import {
  pushSupport, urlBase64ToUint8Array, turnOnPush, turnOffPush, sendTestPush, forgetStaffPush,
} from './pushClient';
import { readPushAudience, writePushAudience } from '../alarm/memory';
import { pushApi } from '../api/pushApi';

jest.mock('../api/pushApi', () => ({
  pushApi: { key: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), test: jest.fn() },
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
    pushApi.subscribe.mockRejectedValue(new Error('429'));
    expect(await turnOnPush({ barangayIds: [3], allCity: false, hazardTypeIds: [] })).toEqual({ ok: false, reason: 'error' });
    expect(pushManager.subscribe).toHaveBeenCalled();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(readPushAudience()).toBeNull();
  });

  it('a failed save keeps a browser subscription that was there before', async () => {
    pushApi.subscribe.mockRejectedValue(new Error('offline'));
    expect(await turnOnPush(null)).toEqual({ ok: false, reason: 'error' });
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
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
});
