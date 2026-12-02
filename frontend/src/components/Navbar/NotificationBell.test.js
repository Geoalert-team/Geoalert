import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, MemoryRouter } from 'react-router-dom';
import NotificationBell from './NotificationBell';
import notificationsApi from '../../api/notificationsApi';
import { AlarmProvider } from '../../alarm/AlarmContext';
import { writeSoundOn } from '../../alarm/memory';

jest.mock('../../api/pushApi', () => ({ pushApi: { key: () => Promise.resolve({ enabled: false }) } }));
jest.mock('../../api/notificationsApi', () => ({
  __esModule: true,
  default: { list: jest.fn(), markRead: jest.fn(), markAllRead: jest.fn() },
}));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  window.localStorage.clear();
  notificationsApi.list.mockReset();
});

const roots = [];
afterEach(() => { roots.splice(0).forEach((root) => act(() => root.unmount())); });

const handles = [];
function fakePlayer(start = 'ready') {
  const player = {
    now: start,
    state: jest.fn(() => player.now),
    unlock: jest.fn(async () => {
      if (player.now === 'blocked') player.now = 'ready';
      return player.now === 'ready';
    }),
    play: jest.fn(() => {
      const handle = { stop: jest.fn(), done: new Promise(() => {}) };
      handles.push(handle);
      return handle;
    }),
  };
  return player;
}

const nowIso = () => new Date().toISOString();
const alertNote = (extra) => ({
  id: 7, category: 'hazard', content: 'Fire in Bulacao.', sent_at: nowIso(), is_read: false, link: '/map?zone=7',
  hazard: { severity: 'Red', type: 'Fire' }, alarm: { sound: 'Red', key: '7:Red', type: 'Fire' }, ...extra,
});
const reportNote = () => ({
  id: 8, category: 'report', content: 'A report was validated.', sent_at: nowIso(), is_read: false, link: null, alarm: null,
});

async function render(player, answers) {
  writeSoundOn(true);
  const queue = [...answers];
  let last = queue[0];
  notificationsApi.list.mockImplementation(() => {
    if (queue.length) last = queue.shift();
    return Promise.resolve({ results: last, unread_count: last.filter((n) => !n.is_read).length });
  });
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player} channelName="staff-bell-test">
          <NotificationBell />
        </AlarmProvider>
      </MemoryRouter>,
    );
  });
  return el;
}
const poll = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

test('an unread alert notification rings once across polls', async () => {
  const player = fakePlayer();
  await render(player, [[alertNote()]]);
  await settle();
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledWith('Red');
  await poll();
  await poll();
  await settle();
  expect(player.play).toHaveBeenCalledTimes(1);
});

test('report and approval notices never ring', async () => {
  const player = fakePlayer();
  await render(player, [[reportNote()]]);
  await settle();
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('opening the panel stops the alarm', async () => {
  const player = fakePlayer();
  const el = await render(player, [[alertNote()]]);
  await settle();
  expect(handles[handles.length - 1].stop).not.toHaveBeenCalled();
  await act(async () => { el.querySelector('.pn-bell-btn').click(); });
  expect(handles[handles.length - 1].stop).toHaveBeenCalled();
  expect(el.querySelector('.alarm-sound-row')).not.toBeNull();
});

test('tapping the bell while a ring is held never sounds it', async () => {
  const player = fakePlayer('blocked');
  const el = await render(player, [[], [alertNote()]]);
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

test('an old unread alert stays silent on later polls', async () => {
  const player = fakePlayer();
  const old = alertNote({ sent_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString() });
  await render(player, [[old]]);
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('an unread alert for a hazard that has since ended never rings', async () => {
  const player = fakePlayer();
  const ended = alertNote({ alarm: { sound: 'Red', key: '7:Red', type: 'Fire', active: false } });
  await render(player, [[], [ended]]);
  await settle();
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
});

test('a page opened by tapping a push never rings that alert again', async () => {
  const zone = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
  const key = `${zone}:Red`;
  window.history.replaceState(null, '', `/map?zone=${zone}&alarm_seen=${encodeURIComponent(key)}`);
  writeSoundOn(true);
  notificationsApi.list.mockImplementation(() => Promise.resolve({
    results: [alertNote({ alarm: { sound: 'Red', key, type: 'Fire' }, link: `/map?zone=${zone}` })],
    unread_count: 1,
  }));
  const player = fakePlayer();
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => {
    root.render(
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AlarmProvider player={player} channelName="staff-bell-test">
          <NotificationBell />
        </AlarmProvider>
      </BrowserRouter>,
    );
  });
  await settle();
  await poll();
  await settle();
  expect(player.play).not.toHaveBeenCalled();
  expect(window.location.search).toBe(`?zone=${zone}`);
  window.history.replaceState(null, '', '/');
});

// Last in the file: the alarm keeps what it couldn't save in memory for the page session
test('storage that refuses writes still rings an alert once across polls', async () => {
  const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  const player = fakePlayer();
  await render(player, [[], [alertNote({ alarm: { sound: 'Red', key: 'w1:Red', type: 'Fire' } })]]);
  await settle();
  await poll();
  await settle();
  await poll();
  await settle();
  await poll();
  await settle();
  expect(player.play).toHaveBeenCalledTimes(1);
  setItem.mockRestore();
});
