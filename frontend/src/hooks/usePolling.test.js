import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useNotifications } from './useNotifications';
import { useHazardAlerts } from './useHazardAlerts';
import notificationsApi from '../api/notificationsApi';
import { hazardsApi } from '../api/hazardsApi';

jest.mock('../api/notificationsApi', () => ({ __esModule: true, default: { list: jest.fn() } }));
jest.mock('../api/hazardsApi', () => ({ hazardsApi: { listTagged: jest.fn() } }));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });

let visibility = 'visible';
beforeEach(() => {
  jest.useFakeTimers();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  notificationsApi.list.mockReset().mockResolvedValue({ results: [], unread_count: 0 });
  hazardsApi.listTagged.mockReset().mockResolvedValue({ data: { features: [] }, etag: null });
});
afterEach(() => {
  jest.useRealTimers();
  delete document.visibilityState;
});

function StaffProbe() {
  useNotifications({ enabled: true });
  return null;
}
function ResidentProbe() {
  useHazardAlerts();
  return null;
}

const HOOKS = [
  ['useNotifications', StaffProbe, () => notificationsApi.list],
  ['useHazardAlerts', ResidentProbe, () => hazardsApi.listTagged],
];

describe.each(HOOKS)('%s polling', (name, Probe, spy) => {
  async function mount() {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => { root.render(<Probe />); });
    return root;
  }
  const advance = (ms) => act(async () => { jest.advanceTimersByTime(ms); });

  test('a hidden tab still refreshes every 60 s', async () => {
    const root = await mount();
    expect(spy()).toHaveBeenCalledTimes(1);
    visibility = 'hidden';
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(1);
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(2);
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(2);
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(3);
    act(() => root.unmount());
  });

  test('a hidden tick landing just under 60 s still refreshes (Chrome aligns hidden timers)', async () => {
    const root = await mount();
    await advance(1000);
    // A visible moment refreshes at 1 s, so the timer's ticks fall 29 s and 59 s after it
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(spy()).toHaveBeenCalledTimes(2);
    visibility = 'hidden';
    await advance(29000);
    expect(spy()).toHaveBeenCalledTimes(2);
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(3);
    act(() => root.unmount());
  });

  test('a visible tab refreshes every 30 s', async () => {
    const root = await mount();
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(2);
    await advance(30000);
    expect(spy()).toHaveBeenCalledTimes(3);
    act(() => root.unmount());
  });

  test('coming back refreshes at once', async () => {
    const root = await mount();
    visibility = 'hidden';
    await advance(10000);
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(spy()).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });
});
