import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import ResidentAlertBell from './ResidentAlertBell';
import { hazardsApi } from '../../api/hazardsApi';
import { AlarmProvider } from '../../alarm/AlarmContext';
import { writeSoundOn, readShowing } from '../../alarm/memory';

jest.mock('../../api/pushApi', () => ({ pushApi: { key: () => Promise.resolve({ enabled: false }) } }));
jest.mock('../../api/hazardsApi', () => ({ hazardsApi: { listTagged: jest.fn(), ended: jest.fn() } }));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => { window.localStorage.clear(); });
// Bells left mounted would keep polling in later tests
const roots = [];
afterEach(() => { roots.splice(0).forEach((root) => act(() => root.unmount())); });

const SEEN_KEY = 'geoalert.seenHazardAlerts';
const zone = (id, props) => ({ type: 'Feature', id, geometry: null, properties: { status: 'Active', ...props } });
const FEED = {
  features: [
    zone('g1', { severity: 'Green', hazard_type_name: 'Flood', barangay_name: 'Pooc', activated_at: new Date().toISOString() }),
    zone('r1', { severity: 'Red', hazard_type_name: 'Fire', barangay_name: 'Bulacao' }),
  ],
};

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

async function render(answer) {
  hazardsApi.listTagged.mockImplementation(answer);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ResidentAlertBell />
        <Where />
      </MemoryRouter>,
    );
  });
  return el;
}
const feed = (data) => () => Promise.resolve({ data, etag: null });
const badge = (el) => el.querySelector('.pn-bell-badge')?.textContent ?? null;
const openPanel = (el) => act(() => { el.querySelector('.pn-bell-btn').click(); });

test('the badge counts alerts this browser has not seen; opening the panel clears it', async () => {
  const el = await render(feed(FEED));
  expect(badge(el)).toBe('2');
  expect(el.querySelector('.pn-bell-btn').getAttribute('aria-label')).toBe('Hazard alerts, 2 new');

  openPanel(el);
  expect(badge(el)).toBeNull();
  expect(JSON.parse(window.localStorage.getItem(SEEN_KEY)).sort()).toEqual(['g1:Green', 'r1:Red']);
  // Still marked new while the panel is open, worst first
  const titles = [...el.querySelectorAll('.nb-item-title')].map((t) => t.textContent);
  expect(titles).toEqual(['Fire alert · Extreme risk', 'Flood alert · Low risk']);
  expect(el.querySelectorAll('.nb-item.is-unread')).toHaveLength(2);
  expect(el.querySelector('.nb-count').textContent).toBe('2 new');
  expect(el.querySelector('.nb-item-content').textContent).toMatch(/^In Bulacao\./);
});

test('remembers what was seen; a zone raised to a higher level is new again', async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['g1:Green', 'r1:Orange']));
  const el = await render(feed(FEED));
  expect(badge(el)).toBe('1');
  openPanel(el);
  expect([...el.querySelectorAll('.nb-item.is-unread .nb-item-title')].map((t) => t.textContent))
    .toEqual(['Fire alert · Extreme risk']);
});

test('tapping an alert opens its zone on the map', async () => {
  const el = await render(feed(FEED));
  openPanel(el);
  act(() => { el.querySelector('.nb-item').click(); });
  expect(el.querySelector('[data-testid="where"]').textContent).toBe('/map?zone=r1');
  expect(el.querySelector('.nb-panel')).toBeNull();
});

test('no active hazards: no badge, and the panel says so', async () => {
  const el = await render(feed({ features: [] }));
  expect(badge(el)).toBeNull();
  openPanel(el);
  expect(el.querySelector('.nb-empty strong').textContent).toBe('No active hazard alerts');
});

test('a failed load is never shown as "no alerts"', async () => {
  const el = await render(() => Promise.reject(new Error('offline')));
  expect(badge(el)).toBeNull();
  openPanel(el);
  expect(el.querySelector('.nb-empty strong').textContent).toBe('Checking for hazard alerts…');
});

// ---- the alarm: the bell offers rings and checks for all-clears ----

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

const nowIso = () => new Date().toISOString();
// The all-clear check asks from 15 minutes before the last change, for a device clock that runs fast
const MARGIN = 15 * 60 * 1000;
const red = () => ({ features: [zone('r1', { severity: 'Red', hazard_type_name: 'Fire', barangay_name: 'Bulacao', alerted_at: nowIso() })] });
const endedFire = (extra) => ({
  id: 'r1', type: 'Fire', hazard_type_id: 1, severity: 'Red', barangay_ids: [], barangay_names: ['Bulacao'],
  outcome: 'resolved', ended_at: nowIso(), ...extra,
});

// A bell inside the alarm, with sound on. `polls` is a list that each poll takes the next answer from.
async function renderRinging(player, polls) {
  writeSoundOn(true);
  const queue = [...polls];
  let last = queue[0];
  hazardsApi.listTagged.mockImplementation(() => {
    if (queue.length) last = queue.shift();
    return Promise.resolve({ data: last, etag: null });
  });
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player} channelName="resident-bell-test">
          <ResidentAlertBell />
        </AlarmProvider>
      </MemoryRouter>,
    );
  });
  return el;
}
const poll = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

beforeEach(() => { hazardsApi.ended.mockReset(); });

test('a new alert arriving on the next poll rings', async () => {
  const player = fakePlayer();
  await renderRinging(player, [{ features: [] }, red()]);
  expect(player.play).not.toHaveBeenCalled();
  await poll();
  await settle();
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Red');
});

test("alerts already seen don't ring on load", async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['r1:Red']));
  const player = fakePlayer();
  await renderRinging(player, [red()]);
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('an alert arriving while the panel is open still rings', async () => {
  const player = fakePlayer();
  const el = await renderRinging(player, [{ features: [] }, red()]);
  openPanel(el);
  await poll();
  await settle();
  expect(player.play).toHaveBeenCalledWith('Red');
});

test('a zone that ends while shown chimes ALL CLEAR', async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['r1:Red']));
  hazardsApi.ended.mockResolvedValue({ results: [endedFire()] });
  const player = fakePlayer();
  await renderRinging(player, [red(), { features: [] }]);
  await settle();
  expect(readShowing().ids).toEqual(['r1']);
  const at = readShowing().at;
  await poll();
  await settle();
  expect(hazardsApi.ended).toHaveBeenCalledWith(new Date(at - MARGIN).toISOString());
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('clear');
  expect(readShowing().ids).toEqual([]);
});

test('a failed ended check retries on the next poll', async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['r1:Red']));
  hazardsApi.ended.mockRejectedValueOnce(new Error('404')).mockResolvedValue({ results: [endedFire()] });
  const player = fakePlayer();
  await renderRinging(player, [red(), { features: [] }]);
  await settle();
  const at = readShowing().at;
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  expect(readShowing()).toEqual({ ids: ['r1'], at });
  await poll();
  await settle();
  expect(hazardsApi.ended).toHaveBeenCalledTimes(2);
  expect(hazardsApi.ended).toHaveBeenLastCalledWith(new Date(at - MARGIN).toISOString());
  expect(player.play).toHaveBeenCalledWith('clear');
});

test("a failed ended check retries even when the map's tag has not changed", async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['r1:Red']));
  hazardsApi.ended.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ results: [endedFire()] });
  const answers = [
    { data: red(), etag: 'e1' },
    { data: { features: [] }, etag: 'e2' },
    { data: { features: [] }, etag: 'e2' },
  ];
  hazardsApi.listTagged.mockImplementation(() => Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]));
  writeSoundOn(true);
  const player = fakePlayer();
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player} channelName="resident-bell-test">
          <ResidentAlertBell />
        </AlarmProvider>
      </MemoryRouter>,
    );
  });
  await settle();
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  await poll();
  await settle();
  expect(hazardsApi.ended).toHaveBeenCalledTimes(2);
  expect(player.play).toHaveBeenCalledWith('clear');
});

test('the existing badge and list behave as before with the alarm on', async () => {
  const player = fakePlayer();
  const el = await renderRinging(player, [FEED]);
  expect(badge(el)).toBe('2');
  openPanel(el);
  expect(badge(el)).toBeNull();
  expect([...el.querySelectorAll('.nb-item-title')].map((t) => t.textContent))
    .toEqual(['Fire alert · Extreme risk', 'Flood alert · Low risk']);
  expect(el.querySelector('.alarm-sound-row')).not.toBeNull();
});

test('tapping the bell while a ring is held never sounds it', async () => {
  const player = fakePlayer('blocked');
  const el = await renderRinging(player, [{ features: [] }, red()]);
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  const button = el.querySelector('.pn-bell-btn');
  await act(async () => { button.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
  await settle();
  await act(async () => { button.click(); });
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('an old unseen alert stays silent after the bell remounts', async () => {
  writeSoundOn(true);
  const old = { features: [zone('r1', { severity: 'Red', hazard_type_name: 'Fire', barangay_name: 'Bulacao', alerted_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString() })] };
  hazardsApi.listTagged.mockImplementation(() => Promise.resolve({ data: old, etag: null }));
  const player = fakePlayer();
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  const tree = (withBell) => (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AlarmProvider player={player} channelName="resident-bell-test">
        {withBell && <ResidentAlertBell />}
      </AlarmProvider>
    </MemoryRouter>
  );
  await act(async () => { root.render(tree(true)); });
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  await act(async () => { root.render(tree(false)); });
  await act(async () => { root.render(tree(true)); });
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('a zone that ends while shown chimes ALL CLEAR even when the device clock runs 45 minutes fast', async () => {
  window.localStorage.setItem(SEEN_KEY, JSON.stringify(['r1:Red']));
  // The server's end time looks 45 minutes old to this device
  hazardsApi.ended.mockResolvedValue({ results: [endedFire({ ended_at: new Date(Date.now() - 45 * 60 * 1000).toISOString() })] });
  const player = fakePlayer();
  await renderRinging(player, [red(), { features: [] }]);
  await settle();
  const at = readShowing().at;
  await poll();
  await settle();
  expect(hazardsApi.ended).toHaveBeenCalledWith(new Date(at - MARGIN).toISOString());
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('clear');
});

test('on the first load an all clear older than 30 minutes stays silent', async () => {
  // Left from an earlier visit: r1 was showing, and it has since ended
  window.localStorage.setItem('geoalert.alarm.showing', JSON.stringify({ ids: ['r1'], at: Date.now() - 3 * 3600 * 1000 }));
  hazardsApi.ended.mockResolvedValue({ results: [endedFire({ ended_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString() })] });
  const player = fakePlayer();
  await renderRinging(player, [{ features: [] }]);
  await settle();
  expect(hazardsApi.ended).toHaveBeenCalledTimes(1);
  expect(player.play).not.toHaveBeenCalled();
});
