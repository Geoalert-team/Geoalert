import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import PushSetup from './PushSetup';
import { pushApi } from '../api/pushApi';
import { barangaysApi } from '../api/barangaysApi';
import { hazardsApi } from '../api/hazardsApi';
import * as client from './pushClient';
import { readPicks, writePicks, writePushAudience } from '../alarm/memory';

const mockSeed = jest.fn();
jest.mock('../alarm/AlarmContext', () => ({ useAlarm: () => ({ seed: mockSeed }) }));
jest.mock('../api/pushApi', () => ({ pushApi: { key: jest.fn() } }));
jest.mock('../api/barangaysApi', () => ({ barangaysApi: { list: jest.fn() } }));
jest.mock('../api/hazardsApi', () => ({ hazardsApi: { types: jest.fn() } }));
jest.mock('./pushClient', () => ({
  pushSupport: jest.fn(),
  currentSubscription: jest.fn(),
  turnOnPush: jest.fn(),
  turnOffPush: jest.fn(),
  sendTestPush: jest.fn(),
}));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
const roots = [];
beforeEach(() => {
  window.localStorage.clear();
  jest.clearAllMocks();
  pushApi.key.mockResolvedValue({ enabled: true, public_key: 'k' });
  barangaysApi.list.mockResolvedValue({
    features: [
      { id: 1, properties: { name: 'Bulacao' } },
      { id: 2, properties: { name: 'Lawaan I' } },
    ],
  });
  hazardsApi.types.mockResolvedValue([{ id: 10, name: 'Fire' }, { id: 11, name: 'Flood' }]);
  client.pushSupport.mockReturnValue('supported');
  client.currentSubscription.mockResolvedValue(null);
  client.turnOnPush.mockResolvedValue({ ok: true });
  client.turnOffPush.mockResolvedValue();
  client.sendTestPush.mockResolvedValue();
});
afterEach(() => { roots.splice(0).forEach((r) => act(() => r.unmount())); });

async function render(props) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => { root.render(<PushSetup {...props} />); });
  return el;
}
const button = (el, text) => [...el.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const click = async (node) => { await act(async () => { node.click(); }); };
const box = (el, label) => [...el.querySelectorAll('label')].find((l) => l.textContent.trim() === label).querySelector('input');

test('hidden when the server has push off', async () => {
  pushApi.key.mockResolvedValue({ enabled: false, public_key: '' });
  const el = await render({ audience: 'resident' });
  expect(el.innerHTML).toBe('');
});

test('resident turns on alerts with picked barangays and types', async () => {
  const el = await render({ audience: 'resident' });
  expect(el.textContent).toContain('Alerts on this phone');
  await click(button(el, 'Set up'));
  await click(box(el, 'Bulacao'));
  await click(box(el, 'Flood'));
  await click(button(el, 'Turn on alerts'));
  expect(client.turnOnPush).toHaveBeenCalledWith({ barangayIds: [1], allCity: false, hazardTypeIds: [10] });
  expect(readPicks()).toEqual({ barangayIds: [1], allCity: false, hazardTypeIds: [10] });
  expect(el.textContent).toContain('Android');
});

test('all types ticked is stored as an empty list', async () => {
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(box(el, 'Fire').checked).toBe(true);
  expect(box(el, 'Flood').checked).toBe(true);
  await click(box(el, 'All of Talisay City'));
  await click(button(el, 'Turn on alerts'));
  expect(client.turnOnPush).toHaveBeenCalledWith({ barangayIds: [], allCity: true, hazardTypeIds: [] });
});

test('a resident must pick a barangay or all of Talisay City', async () => {
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(button(el, 'Turn on alerts').disabled).toBe(true);
  await click(box(el, 'Lawaan I'));
  expect(button(el, 'Turn on alerts').disabled).toBe(false);
  await click(box(el, 'Lawaan I'));
  expect(button(el, 'Turn on alerts').disabled).toBe(true);
  await click(box(el, 'All of Talisay City'));
  expect(button(el, 'Turn on alerts').disabled).toBe(false);
});

test("saving new picks seeds current alerts so they don't ring", async () => {
  writePicks({ barangayIds: [1], allCity: false, hazardTypeIds: [] });
  client.currentSubscription.mockResolvedValue({ endpoint: 'https://fcm.googleapis.com/x' });
  const alerts = [
    { id: 'a', severity: 'Red', barangayIds: [1], hazardTypeId: 10 },
    { id: 'b', severity: 'Orange', barangayIds: [2], hazardTypeId: 10 },
  ];
  const el = await render({ audience: 'resident', alerts });
  await click(button(el, 'Set up'));
  await click(box(el, 'Lawaan I'));
  await click(button(el, 'Save'));
  expect(mockSeed).toHaveBeenCalledWith(['b:Orange']);
  // Both barangays ticked is the whole city
  expect(client.turnOnPush).toHaveBeenCalledWith({ barangayIds: [1, 2], allCity: true, hazardTypeIds: [] });
  expect(readPicks().barangayIds).toEqual([1, 2]);
});

test('ticking All of Talisay City ticks every barangay, and unticking it clears them', async () => {
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(box(el, 'All of Talisay City'));
  expect(box(el, 'Bulacao').checked).toBe(true);
  expect(box(el, 'Lawaan I').checked).toBe(true);
  await click(box(el, 'All of Talisay City'));
  expect(box(el, 'All of Talisay City').checked).toBe(false);
  expect(box(el, 'Bulacao').checked).toBe(false);
  expect(box(el, 'Lawaan I').checked).toBe(false);
  expect(button(el, 'Turn on alerts').disabled).toBe(true);
});

test('ticking every barangay ticks All of Talisay City; unticking one unticks it', async () => {
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(box(el, 'Bulacao'));
  expect(box(el, 'All of Talisay City').checked).toBe(false);
  await click(box(el, 'Lawaan I'));
  expect(box(el, 'All of Talisay City').checked).toBe(true);
  await click(box(el, 'Bulacao'));
  expect(box(el, 'All of Talisay City').checked).toBe(false);
  expect(box(el, 'Lawaan I').checked).toBe(true);
  await click(button(el, 'Turn on alerts'));
  expect(client.turnOnPush).toHaveBeenCalledWith({ barangayIds: [2], allCity: false, hazardTypeIds: [] });
});

test('unticking one barangay after All of Talisay City keeps the others', async () => {
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(box(el, 'All of Talisay City'));
  await click(box(el, 'Bulacao'));
  expect(box(el, 'All of Talisay City').checked).toBe(false);
  expect(box(el, 'Bulacao').checked).toBe(false);
  expect(box(el, 'Lawaan I').checked).toBe(true);
});

test('saved picks covering every barangay open with All of Talisay City ticked', async () => {
  writePicks({ barangayIds: [1, 2], allCity: false, hazardTypeIds: [] });
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(box(el, 'All of Talisay City').checked).toBe(true);
});

test('iPhone outside the Home Screen sees the install steps instead of the button', async () => {
  client.pushSupport.mockReturnValue('ios-needs-install');
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(el.textContent).toContain('1. Tap Share');
  expect(el.textContent).toContain('2. Tap Add to Home Screen');
  expect(el.textContent).toContain('3. Open GeoAlert from the new icon and tap Turn on alerts');
  expect(button(el, 'Turn on alerts')).toBeUndefined();
});

test('in-app browser sees the open-in-Chrome tip', async () => {
  client.pushSupport.mockReturnValue('in-app-browser');
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(el.textContent).toContain('Open this page in Chrome to get alerts.');
  expect(button(el, 'Turn on alerts')).toBeUndefined();
});

test('unsupported browsers are told so', async () => {
  client.pushSupport.mockReturnValue('unsupported');
  const el = await render({ audience: 'staff' });
  await click(button(el, 'Turn on'));
  expect(el.textContent).toContain("This browser can't receive alerts when GeoAlert is closed.");
});

test('denied permission shows how to allow it', async () => {
  client.turnOnPush.mockResolvedValue({ ok: false, reason: 'denied' });
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(box(el, 'All of Talisay City'));
  await click(button(el, 'Turn on alerts'));
  expect(el.textContent).toContain("Notifications are blocked for this site. Allow them in your browser's site settings, then try again.");
  expect(button(el, 'Turn on alerts')).toBeUndefined();
});

test('a dismissed or hidden permission request says where to allow it, and the button stays', async () => {
  client.turnOnPush.mockResolvedValue({ ok: false, reason: 'dismissed' });
  const el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(box(el, 'All of Talisay City'));
  await click(button(el, 'Turn on alerts'));
  expect(el.textContent).toContain(
    "The browser didn't show the notification request, or it was closed. Tap the icon at the left of the address bar, open Permissions, allow Notifications, then tap Turn on alerts again."
  );
  expect(button(el, 'Turn on alerts')).toBeDefined();
});

test('staff turn on without picks', async () => {
  const el = await render({ audience: 'staff' });
  expect(el.textContent).toContain('Alerts on this device');
  await click(button(el, 'Turn on'));
  expect(el.textContent).toContain("You'll get the same alerts as your bell");
  expect(el.querySelector('input[type="checkbox"]')).toBeNull();
  // the row's button now reads Back; the panel's Turn on is the only one left
  await click(button(el, 'Turn on'));
  expect(client.turnOnPush).toHaveBeenCalledWith(null);
});

test('test alert shows the close-the-browser message', async () => {
  client.currentSubscription.mockResolvedValue({ endpoint: 'https://fcm.googleapis.com/x' });
  const el = await render({ audience: 'staff' });
  await click(button(el, 'Turn on'));
  await click(button(el, 'Send a test alert'));
  expect(client.sendTestPush).toHaveBeenCalledWith(20);
  expect(el.textContent).toContain('Sent. Close the browser now: the test arrives in about 20 seconds.');
});

// ---- each panel only calls its own subscription "On" ----

test("the staff panel doesn't call a resident's subscription on, and Turn on links it to the account", async () => {
  writePushAudience('resident');
  client.currentSubscription.mockResolvedValue({ endpoint: 'https://fcm.googleapis.com/x' });
  const el = await render({ audience: 'staff' });
  expect(el.textContent).not.toContain('· On');
  await click(button(el, 'Turn on'));
  expect(button(el, 'Turn off')).toBeUndefined();
  await click(button(el, 'Turn on'));
  expect(client.turnOnPush).toHaveBeenCalledWith(null);
  expect(el.textContent).toContain('· On');
});

test("the resident panel doesn't call a staff subscription on", async () => {
  writePushAudience('staff');
  client.currentSubscription.mockResolvedValue({ endpoint: 'https://fcm.googleapis.com/x' });
  const el = await render({ audience: 'resident' });
  expect(el.textContent).not.toContain('· On');
  await click(button(el, 'Set up'));
  expect(button(el, 'Turn on alerts')).toBeTruthy();
  expect(button(el, 'Turn off')).toBeUndefined();
});

test("each panel calls its own subscription on, and one whose maker is unknown", async () => {
  client.currentSubscription.mockResolvedValue({ endpoint: 'https://fcm.googleapis.com/x' });
  writePushAudience('resident');
  let el = await render({ audience: 'resident' });
  expect(el.textContent).toContain('· On');
  writePushAudience('staff');
  el = await render({ audience: 'staff' });
  expect(el.textContent).toContain('· On');
  writePushAudience(null);
  el = await render({ audience: 'staff' });
  expect(el.textContent).toContain('· On');
});

// ---- no push here: the picks still choose what the page's alarm rings for ----

test('an iPhone outside the Home Screen can still save picks for the alarm on the page', async () => {
  client.pushSupport.mockReturnValue('ios-needs-install');
  const alerts = [
    { id: 'a', severity: 'Red', barangayIds: [1], hazardTypeId: 10 },
    { id: 'b', severity: 'Orange', barangayIds: [2], hazardTypeId: 10 },
  ];
  writePicks({ barangayIds: [1], allCity: false, hazardTypeIds: [] });
  const el = await render({ audience: 'resident', alerts });
  await click(button(el, 'Set up'));
  expect(el.textContent).toContain('2. Tap Add to Home Screen');
  await click(box(el, 'Lawaan I'));
  await click(button(el, 'Save'));
  // Both barangays ticked is the whole city
  expect(readPicks()).toEqual({ barangayIds: [1, 2], allCity: true, hazardTypeIds: [] });
  expect(mockSeed).toHaveBeenCalledWith(['b:Orange']);
  expect(client.turnOnPush).not.toHaveBeenCalled();
  expect(el.textContent).toContain('Saved.');
});

test('in-app browsers and blocked notifications can still save picks', async () => {
  client.pushSupport.mockReturnValue('in-app-browser');
  let el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  expect(el.textContent).toContain('Open this page in Chrome to get alerts.');
  expect(button(el, 'Save').disabled).toBe(true);
  await click(box(el, 'All of Talisay City'));
  await click(button(el, 'Save'));
  expect(readPicks()).toEqual({ barangayIds: [], allCity: true, hazardTypeIds: [] });

  client.pushSupport.mockReturnValue('supported');
  client.turnOnPush.mockResolvedValue({ ok: false, reason: 'denied' });
  el = await render({ audience: 'resident' });
  await click(button(el, 'Set up'));
  await click(button(el, 'Turn on alerts'));
  expect(el.textContent).toContain('Notifications are blocked for this site.');
  // The whole city was saved, so every box is ticked: tapping Bulacao unticks it
  await click(box(el, 'Bulacao'));
  await click(button(el, 'Save'));
  expect(readPicks()).toEqual({ barangayIds: [2], allCity: false, hazardTypeIds: [] });
  expect(client.turnOnPush).toHaveBeenCalledTimes(1);
});

test('staff without push get no Save', async () => {
  client.pushSupport.mockReturnValue('unsupported');
  const el = await render({ audience: 'staff' });
  await click(button(el, 'Turn on'));
  expect(button(el, 'Save')).toBeUndefined();
});
