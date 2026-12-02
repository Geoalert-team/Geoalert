import {
  hasRung, markRung, claim, readSoundOn, writeSoundOn,
  readShowing, writeShowing, readPicks, writePicks, KEEP_MS, RANG_KEY, PICKS_KEY,
  readPushAudience, writePushAudience, PUSH_AUDIENCE_KEY,
} from './memory';

beforeEach(() => {
  window.localStorage.clear();
  delete navigator.locks;
});
afterEach(() => { jest.restoreAllMocks(); });

test('claim returns true once per key', async () => {
  expect(await claim('z1:Red')).toBe(true);
  expect(await claim('z1:Red')).toBe(false);
  expect(hasRung('z1:Red')).toBe(true);
  expect(await claim('z1:clear')).toBe(true);
});

test('two claims at the same time give one true', async () => {
  // Run lock callbacks one after another, as the real Web Locks queue does.
  let tail = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: jest.fn((name, cb) => { const run = tail.then(() => cb()); tail = run.catch(() => {}); return run; }) },
  });
  const results = await Promise.all([claim('z2:Orange'), claim('z2:Orange')]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(navigator.locks.request).toHaveBeenCalledWith('geoalert-alarm-rang', expect.any(Function));
});

test('entries older than three days are pruned', () => {
  const now = Date.now();
  markRung(['old:Red'], now - KEEP_MS - 1000);
  markRung(['fresh:Red'], now);
  expect(hasRung('old:Red')).toBe(false);
  expect(hasRung('fresh:Red')).toBe(true);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(RANG_KEY)))).toEqual(['fresh:Red']);
});

test('with storage blocked, a key still rings only once per page session', async () => {
  jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  expect(await claim('a')).toBe(true);
  expect(await claim('a')).toBe(false);
  expect(hasRung('a')).toBe(true);
});

test('sound is off until turned on, and remembered', () => {
  expect(readSoundOn()).toBe(false);
  writeSoundOn(true);
  expect(readSoundOn()).toBe(true);
  writeSoundOn(false);
  expect(readSoundOn()).toBe(false);
});

test('showing round-trips and is null when empty', () => {
  expect(readShowing()).toBeNull();
  writeShowing(['1:Red', '2:Green'], 123);
  expect(readShowing()).toEqual({ ids: ['1:Red', '2:Green'], at: 123 });
});

test('picks round-trip and clear', () => {
  expect(readPicks()).toBeNull();
  const picks = { barangayIds: [3, 4], allCity: false, hazardTypeIds: [1] };
  writePicks(picks);
  expect(readPicks()).toEqual(picks);
  expect(window.localStorage.getItem(PICKS_KEY)).not.toBeNull();
  writePicks(null);
  expect(readPicks()).toBeNull();
});

test('storage that reads but refuses writes (full, old Safari private mode) still rings a key once', async () => {
  const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  // Each poll claims the same alert again
  expect(await claim('full:Red')).toBe(true);
  expect(await claim('full:Red')).toBe(false);
  expect(await claim('full:Red')).toBe(false);
  expect(window.localStorage.getItem(RANG_KEY)).toBeNull();
  setItem.mockRestore();
  // A write that works again hands the key back to storage
  markRung(['later:Red']);
  expect(JSON.parse(window.localStorage.getItem(RANG_KEY))).toHaveProperty('full:Red');
  expect(hasRung('later:Red')).toBe(true);
});

test('which audience made the push subscription is remembered, and cleared', () => {
  expect(readPushAudience()).toBeNull();
  writePushAudience('staff');
  expect(readPushAudience()).toBe('staff');
  expect(window.localStorage.getItem(PUSH_AUDIENCE_KEY)).toBe('staff');
  writePushAudience('resident');
  expect(readPushAudience()).toBe('resident');
  writePushAudience(null);
  expect(readPushAudience()).toBeNull();
  window.localStorage.setItem(PUSH_AUDIENCE_KEY, 'someone');
  expect(readPushAudience()).toBeNull();
});
