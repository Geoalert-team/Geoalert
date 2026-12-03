import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, MemoryRouter, useLocation } from 'react-router-dom';
import { AlarmProvider, useAlarm } from './AlarmContext';
import AlarmBanner from './AlarmBanner';
import AlarmSoundRow from './AlarmSoundRow';
import { hasRung, writeSoundOn, SOUND_KEY } from './memory';
import { markSeen } from '../push/pushClient';

jest.mock('../push/pushClient', () => ({ markSeen: jest.fn() }));

// Another tab, as far as this one can tell: what it posts, and a way to receive
class FakeChannel {
  constructor(name) {
    this.name = name;
    this.posted = [];
    this.onmessage = null;
    FakeChannel.all.push(this);
  }

  postMessage(data) { this.posted.push(data); }

  close() { this.closed = true; }

  receive(data) { if (this.onmessage) this.onmessage({ data }); }
}
FakeChannel.all = [];

// A sound player whose audio is ready, blocked until a tap, or missing
function fakePlayer(start = 'ready') {
  const player = {
    now: start,
    state: jest.fn(() => player.now),
    unlock: jest.fn(async () => {
      if (player.now === 'blocked') player.now = 'ready';
      return player.now === 'ready';
    }),
    play: jest.fn(() => ({ stop: jest.fn(), done: new Promise(() => {}) })),
  };
  return player;
}

const ev = (key, sound, headline = `${sound} alert`, detail = `Detail for ${key}.`) => (
  { key, sound, headline, detail, link: `/map?zone=${key.split(':')[0]}` });

// The last provider rendered, and each named one (for tests with several tabs)
let alarm;
const alarms = {};
function Probe({ name }) {
  alarm = useAlarm();
  alarms[name] = alarm;
  return null;
}

const mounted = [];
async function render({ player, soundOn = true, currentKeys = ['z9:Red'], name = 'main' } = {}) {
  if (soundOn) writeSoundOn(true);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  mounted.push({ root, el });
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player}>
          <AlarmBanner />
          <AlarmSoundRow currentKeys={currentKeys} />
          <Probe name={name} />
        </AlarmProvider>
      </MemoryRouter>,
    );
  });
  return el;
}

const channel = () => FakeChannel.all[FakeChannel.all.length - 1];
// Another tab in the same browser: it shares this one's storage, so the claims too
async function renderTab(name, player, soundOn = true) {
  const el = await render({ player, soundOn, name });
  return { el, ch: channel(), tab: () => alarms[name] };
}
// The Web Locks queue: lock callbacks run one after another
function queueLocks() {
  let tail = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: jest.fn((lockName, cb) => { const run = tail.then(() => cb()); tail = run.catch(() => {}); return run; }) },
  });
}
const banner = (el) => el.querySelector('.alarm-banner');
const button = (el, text) => [...el.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const tap = () => act(async () => { window.dispatchEvent(new Event('pointerdown')); });
// Lets the provider's next-tick timer and its promises finish
const tick = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 10); }); });
const swMessage = (data) => act(async () => {
  navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data }));
});

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  window.localStorage.clear();
  markSeen.mockClear();
  FakeChannel.all = [];
  global.BroadcastChannel = FakeChannel;
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: new EventTarget() });
});
afterEach(async () => {
  while (mounted.length) {
    const { root, el } = mounted.pop();
    await act(async () => { root.unmount(); });
    el.remove();
  }
  delete global.BroadcastChannel;
  delete navigator.serviceWorker;
  delete navigator.locks;
  jest.restoreAllMocks();
});

test('sound is off by default: offers make no sound', async () => {
  const player = fakePlayer();
  const el = await render({ player, soundOn: false });
  expect(alarm.soundOn).toBe(false);
  expect(button(el, 'Turn on')).toBeTruthy();

  await act(() => alarm.offer([ev('z1:Red', 'Red')]));
  expect(player.play).not.toHaveBeenCalled();
  expect(hasRung('z1:Red')).toBe(false);
  expect(banner(el)).toBeNull();
});

test('turning on plays a test chime and seeds the current keys so they never ring', async () => {
  const player = fakePlayer('blocked');
  const el = await render({ player, soundOn: false, currentKeys: ['z9:Red', 'z8:clear'] });

  await act(async () => { button(el, 'Turn on').click(); });
  expect(player.unlock).toHaveBeenCalled();
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Green', { once: true });
  expect(hasRung('z9:Red')).toBe(true);
  expect(hasRung('z8:clear')).toBe(true);
  expect(window.localStorage.getItem(SOUND_KEY)).toBe('on');
  expect(alarm.soundOn).toBe(true);
  expect(el.querySelector('.alarm-sound-row').textContent).toContain('On · Turn off');

  await act(() => alarm.offer([ev('z9:Red', 'Red'), ev('z8:clear', 'clear')]));
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(banner(el)).toBeNull();

  await act(async () => { button(el, 'Turn off').click(); });
  expect(alarm.soundOn).toBe(false);
  expect(window.localStorage.getItem(SOUND_KEY)).toBe('off');
});

test('an offered event plays once; offering the same key again stays silent', async () => {
  const player = fakePlayer();
  await render({ player });

  // The push message arrives first...
  await swMessage({ type: 'geoalert-alarm', alarm: { sound: 'Orange', key: 'z2:Orange' }, title: 'MODERATE Flood alert', body: 'Pooc.', url: '/map?zone=z2' });
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Orange');

  // ...then the bell's next poll offers the same alert
  await act(() => alarm.offer([ev('z2:Orange', 'Orange')]));
  await act(() => alarm.offer([ev('z2:Orange', 'Orange')]));
  expect(player.play).toHaveBeenCalledTimes(1);
});

test('the loudest of several events plays and the banner lists them all', async () => {
  const player = fakePlayer();
  const el = await render({ player });
  const events = [ev('a:Green', 'Green'), ev('b:Red', 'Red', 'EXTREME Fire alert', 'In Bulacao.'), ev('c:clear', 'clear', 'ALL CLEAR')];

  await act(() => alarm.offer(events));
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Red');

  const b = banner(el);
  expect(b.getAttribute('role')).toBe('alert');
  expect(b.classList.contains('alarm-banner--clear')).toBe(false);
  expect(b.classList.contains('alarm-banner--pending')).toBe(false);
  expect(b.textContent).toContain('EXTREME Fire alert');
  expect(b.textContent).toContain('In Bulacao.');
  expect(b.textContent).toContain('ALL CLEAR');
  const links = [...b.querySelectorAll('a')];
  expect(links.map((a) => a.textContent)).toEqual(['View', 'View', 'View']);
  expect(links.map((a) => a.getAttribute('href'))).toEqual(['/map?zone=a', '/map?zone=b', '/map?zone=c']);
  expect([...b.querySelectorAll('.alarm-banner-icon')].map((i) => i.textContent)).toEqual(['▲', '▲', '✓']);
  expect(button(el, 'Stop')).toBeTruthy();
  expect(channel().posted).toContainEqual({ type: 'ringing', events });

  // Going to look at one counts as seeing them
  await act(async () => { links[1].click(); });
  expect(player.play.mock.results[0].value.stop).toHaveBeenCalled();
  expect(banner(el)).toBeNull();
});

test('blocked audio holds the ring; the next tap plays it', async () => {
  const player = fakePlayer('blocked');
  const el = await render({ player });
  expect(alarm.audioState).toBe('blocked');
  expect(el.querySelector('.alarm-sound-row').textContent).toContain('Alarm sound paused: tap anywhere on the page to allow it');

  await act(() => alarm.offer([ev('z3:Red', 'Red', 'EXTREME Fire alert')]));
  expect(player.play).not.toHaveBeenCalled();
  expect(alarm.ringing).toBeNull();
  expect(alarm.pending).toEqual([ev('z3:Red', 'Red', 'EXTREME Fire alert')]);
  const b = banner(el);
  expect(b.classList.contains('alarm-banner--pending')).toBe(true);
  expect(b.textContent).toContain('New EXTREME Fire alert. Tap to sound the alarm.');
  expect(button(el, 'Sound')).toBeTruthy();
  expect(button(el, '×')).toBeTruthy();

  await tap();
  await tick();
  expect(player.unlock).toHaveBeenCalled();
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Red');
  expect(alarm.pending).toBeNull();
  expect(alarm.ringing).toHaveLength(1);
  expect(alarm.audioState).toBe('ready');
  expect(banner(el).classList.contains('alarm-banner--pending')).toBe(false);
  expect(el.querySelector('.alarm-sound-row').textContent).toContain('On · Turn off');
});

test('a first tap that opens the bell cancels the held ring with no sound', async () => {
  const player = fakePlayer('blocked');
  const el = await render({ player });
  await act(() => alarm.offer([ev('z4:Red', 'Red')]));
  expect(alarm.pending).toHaveLength(1);

  // The tap lands on the bell: its click handler marks the alert seen in the same tick
  await act(async () => {
    window.dispatchEvent(new Event('pointerdown'));
    alarm.seenNow();
  });
  await tick();
  expect(player.play).not.toHaveBeenCalled();
  expect(alarm.pending).toBeNull();
  expect(alarm.ringing).toBeNull();
  expect(banner(el)).toBeNull();
});

test('a held ring older than two minutes is dropped on the next tap', async () => {
  const t0 = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
  const player = fakePlayer('blocked');
  const el = await render({ player });
  await act(() => alarm.offer([ev('z5:Red', 'Red')]));
  expect(alarm.pending).toHaveLength(1);

  clock.mockReturnValue(t0 + 2 * 60 * 1000 + 1);
  await tap();
  await tick();
  expect(player.play).not.toHaveBeenCalled();
  expect(alarm.pending).toBeNull();
  expect(banner(el)).toBeNull();
});

test("Stop and opening a bell tell the server what was seen here, so this device's reminders stop", async () => {
  const player = fakePlayer();
  const el = await render({ player });
  await act(() => alarm.offer([ev('z9:Red', 'Red'), ev('a1:Green', 'Green')]));
  await act(async () => { button(el, 'Stop').click(); });
  expect(markSeen).toHaveBeenCalledTimes(1);
  expect(markSeen).toHaveBeenCalledWith(['z9:Red', 'a1:Green']);

  // A bell opened with nothing ringing: the alerts it shows are seen
  markSeen.mockClear();
  await act(async () => { alarm.seenNow(['k1:Orange', 'k2:Green']); });
  expect(markSeen).toHaveBeenCalledTimes(1);
  expect(markSeen).toHaveBeenCalledWith(['k1:Orange', 'k2:Green']);

  // A pointer handler passes its event, not keys; nothing rang, so nothing is told
  markSeen.mockClear();
  await act(async () => { alarm.seenNow(new Event('pointerdown')); });
  expect(markSeen).not.toHaveBeenCalled();

  // A stop that came from another tab is that tab's to report
  await act(() => alarm.offer([ev('z3:Orange', 'Orange')]));
  await act(async () => { channel().receive({ type: 'stop' }); });
  expect(markSeen).not.toHaveBeenCalled();
});

test('Stop and Escape end the ring and tell other tabs', async () => {
  const player = fakePlayer();
  const el = await render({ player });

  await act(() => alarm.offer([ev('z6:Red', 'Red')]));
  const siren = player.play.mock.results[0].value;
  await act(async () => { button(el, 'Stop').click(); });
  expect(siren.stop).toHaveBeenCalled();
  expect(banner(el)).toBeNull();
  expect(alarm.ringing).toBeNull();
  expect(channel().posted.filter((m) => m.type === 'stop')).toHaveLength(1);

  await act(() => alarm.offer([ev('z7:Orange', 'Orange')]));
  const alarmTone = player.play.mock.results[1].value;
  expect(banner(el)).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  await tick();
  expect(alarmTone.stop).toHaveBeenCalled();
  expect(banner(el)).toBeNull();
  expect(channel().posted.filter((m) => m.type === 'stop')).toHaveLength(2);
});

test("another tab's ringing message shows the banner without sound", async () => {
  const player = fakePlayer();
  const el = await render({ player });
  expect(channel().name).toBe('geoalert-alarm');
  const clear = ev('z8:clear', 'clear', 'ALL CLEAR', 'Fire in Bulacao has been resolved.');

  await act(async () => { channel().receive({ type: 'ringing', events: [clear] }); });
  expect(player.play).not.toHaveBeenCalled();
  const b = banner(el);
  expect(b.classList.contains('alarm-banner--clear')).toBe(true);
  expect(b.textContent).toContain('ALL CLEAR');
  expect(b.textContent).toContain('Fire in Bulacao has been resolved.');
  expect(b.querySelector('.alarm-banner-icon').textContent).toBe('✓');

  // Stop in that tab ends it here, and this tab doesn't echo the stop back
  await act(async () => { channel().receive({ type: 'stop' }); });
  expect(banner(el)).toBeNull();
  expect(channel().posted).toEqual([]);
});

test('a service worker alarm message rings', async () => {
  const player = fakePlayer();
  const el = await render({ player });

  // Not the push worker's alarm: ignored
  await swMessage({ type: 'geoalert-alarm', title: 'No alarm', body: '', url: '/' });
  await swMessage({ type: 'something-else', alarm: { sound: 'Red', key: 'x:Red' }, title: 'Other', body: '', url: '/' });
  await swMessage(null);
  expect(player.play).not.toHaveBeenCalled();
  expect(banner(el)).toBeNull();

  await swMessage({
    type: 'geoalert-alarm',
    alarm: { sound: 'Red', key: '7:Red' },
    title: 'EXTREME Fire alert',
    body: 'Bulacao, Lawaan I. Tap to see the hazard zone and what to do.',
    url: '/map?zone=7',
  });
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Red');
  expect(hasRung('7:Red')).toBe(true);
  const b = banner(el);
  expect(b.textContent).toContain('EXTREME Fire alert');
  expect(b.textContent).toContain('Bulacao, Lawaan I.');
  expect(b.querySelector('a').getAttribute('href')).toBe('/map?zone=7');
});

test('a failed lock still rings, and only once', async () => {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: jest.fn(() => Promise.reject(new Error('lock refused'))) },
  });
  const player = fakePlayer();
  await render({ player });

  await act(() => alarm.offer([ev('z10:Orange', 'Orange')]));
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Orange');
  await act(() => alarm.offer([ev('z10:Orange', 'Orange')]));
  expect(player.play).toHaveBeenCalledTimes(1);
});

test("the sound row says when this browser can't play the alarm", async () => {
  const el = await render({ player: fakePlayer('unsupported'), soundOn: false });
  expect(el.querySelector('.alarm-sound-row').textContent).toContain("This browser can't play the alarm sound.");
  expect(button(el, 'Turn on')).toBeUndefined();
});

test('firstLoad is true for each audience until it has loaded once', async () => {
  await render({ player: fakePlayer() });
  expect(alarm.firstLoad('staff')).toBe(true);
  expect(alarm.firstLoad('resident')).toBe(true);
  alarm.loaded('staff');
  expect(alarm.firstLoad('staff')).toBe(false);
  expect(alarm.firstLoad('resident')).toBe(true);
  alarm.seed(['s:Green']);
  expect(hasRung('s:Green')).toBe(true);
});

test('a blocked tab that wins the claim hands the ring to a ready tab', async () => {
  const blocked = fakePlayer('blocked');
  const ready = fakePlayer('ready');
  const a = await renderTab('A', blocked);
  const b = await renderTab('B', ready);
  const red = ev('z11:Red', 'Red', 'EXTREME Fire alert');

  // The push reached A first: A wins the claim but can't sound it
  await act(() => a.tab().offer([red]));
  expect(blocked.play).not.toHaveBeenCalled();
  const handOver = a.ch.posted.find((m) => m.type === 'pending');
  expect(handOver).toEqual({ type: 'pending', events: [red] });
  // B's own claim of the same key loses
  await act(() => b.tab().offer([red]));
  expect(ready.play).not.toHaveBeenCalled();

  // A's message reaches B, which sounds it and says so
  await act(async () => { b.ch.receive(handOver); });
  expect(ready.play).toHaveBeenCalledTimes(1);
  expect(ready.play).toHaveBeenCalledWith('Red');
  const ringingMsg = b.ch.posted.find((m) => m.type === 'ringing');
  expect(ringingMsg).toEqual({ type: 'ringing', events: [red] });

  // B's message reaches A: A drops its hold and shows the banner silently
  await act(async () => { a.ch.receive(ringingMsg); });
  expect(a.tab().pending).toBeNull();
  expect(a.tab().ringing).toEqual([red]);
  await tap();
  await tick();
  expect(blocked.play).not.toHaveBeenCalled();
  expect(ready.play).toHaveBeenCalledTimes(1);
});

test('two ready tabs never both ring a relayed alarm', async () => {
  queueLocks();
  const first = fakePlayer();
  const second = fakePlayer();
  const b = await renderTab('B', first);
  const c = await renderTab('C', second);
  const handOver = { type: 'pending', events: [ev('z12:Orange', 'Orange')] };

  await act(async () => {
    b.ch.receive(handOver);
    c.ch.receive(handOver);
  });
  expect(first.play.mock.calls.length + second.play.mock.calls.length).toBe(1);
  expect(hasRung('relay:z12:Orange')).toBe(true);
});

test('a blocked tab keeps another tab\'s held ring, so a tap there plays it; a tab with sound off ignores it', async () => {
  const off = fakePlayer();
  const offTab = await renderTab('off', off, false);
  const blocked = fakePlayer('blocked');
  const held = await renderTab('held', blocked);
  const green = ev('z15:Green', 'Green');

  await act(async () => {
    offTab.ch.receive({ type: 'pending', events: [green] });
    held.ch.receive({ type: 'pending', events: [green] });
  });
  expect(offTab.tab().pending).toBeNull();
  expect(held.tab().pending).toEqual([green]);
  expect(held.ch.posted).toEqual([]);

  await tap();
  await tick();
  expect(blocked.play).toHaveBeenCalledTimes(1);
  expect(blocked.play).toHaveBeenCalledWith('Green');
  expect(off.play).not.toHaveBeenCalled();
});

test('a held event older than two minutes is dropped even when a newer one joins the hold', async () => {
  const t0 = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
  const player = fakePlayer('blocked');
  await render({ player });
  const red = ev('z13:Red', 'Red');
  const green = ev('z14:Green', 'Green');

  await act(() => alarm.offer([red]));
  clock.mockReturnValue(t0 + 110 * 1000);
  await act(() => alarm.offer([green]));
  expect(alarm.pending).toEqual([red, green]);

  clock.mockReturnValue(t0 + 180 * 1000);
  await tap();
  await tick();
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Green');
  expect(alarm.ringing).toEqual([green]);
  expect(alarm.pending).toBeNull();
});

// ---- the sound setting is shared by every tab; a tapped push is never rung again ----

const storageEvent = (newValue, key = SOUND_KEY) => act(async () => {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
});

test('turning sound off in another tab silences this one, ringing included', async () => {
  const player = fakePlayer();
  const el = await render({ player });
  await act(() => alarm.offer([ev('z20:Red', 'Red')]));
  const siren = player.play.mock.results[0].value;
  expect(banner(el)).not.toBeNull();

  window.localStorage.setItem(SOUND_KEY, 'off');
  await storageEvent('off');
  expect(alarm.soundOn).toBe(false);
  expect(siren.stop).toHaveBeenCalled();
  expect(banner(el)).toBeNull();
  expect(el.querySelector('.alarm-sound-row').textContent).not.toContain('On · Turn off');

  // A background tab no longer claims and plays the siren
  await act(() => alarm.offer([ev('z21:Red', 'Red')]));
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(hasRung('z21:Red')).toBe(false);
});

test('turning sound on in another tab lets this one ring', async () => {
  const player = fakePlayer();
  await render({ player, soundOn: false });
  window.localStorage.setItem(SOUND_KEY, 'on');
  await storageEvent('on');
  expect(alarm.soundOn).toBe(true);
  await act(() => alarm.offer([ev('z22:Orange', 'Orange')]));
  expect(player.play).toHaveBeenCalledWith('Orange');

  // Other keys changing leave the setting alone
  await storageEvent('x', 'geoalert.alertPicks');
  expect(alarm.soundOn).toBe(true);
});

test('a tap never wakes audio for someone who has not turned sound on', async () => {
  const player = fakePlayer('blocked');
  await render({ player, soundOn: false });
  await tap();
  await tick();
  expect(player.unlock).not.toHaveBeenCalled();
});

const ZONE = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';

async function renderAt(url, player) {
  writeSoundOn(true);
  window.history.replaceState(null, '', url);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  mounted.push({ root, el });
  let where;
  function Where() {
    where = useLocation();
    return null;
  }
  await act(async () => {
    root.render(
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player}>
          <Probe name="main" />
          <Where />
        </AlarmProvider>
      </BrowserRouter>,
    );
  });
  return () => where;
}

test('a page opened from a tapped push marks its alarm as rung and drops the key from the address', async () => {
  const player = fakePlayer();
  const key = `${ZONE}:Red`;
  const where = await renderAt(`/map?zone=${ZONE}&alarm_seen=${encodeURIComponent(key)}#top`, player);
  expect(hasRung(key)).toBe(true);
  expect(window.location.search).toBe(`?zone=${ZONE}`);
  expect(where().search).toBe(`?zone=${ZONE}`);
  expect(where().pathname).toBe('/map');
  expect(window.location.hash).toBe('#top');

  await act(() => alarm.offer([ev(key, 'Red')]));
  expect(player.play).not.toHaveBeenCalled();
  window.history.replaceState(null, '', '/');
});

test('an alarm_seen value that is not an alarm key is ignored', async () => {
  const player = fakePlayer();
  await renderAt('/?alarm_seen=whatever', player);
  expect(window.localStorage.getItem('geoalert.alarm.rang')).toBeNull();
  window.history.replaceState(null, '', '/');
});
