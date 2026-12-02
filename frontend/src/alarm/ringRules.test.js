import {
  FRESH_MS, matchesPicks, staffRingEvents, residentRingEvents, endedRingEvents, pushRingEvent,
  ALARM_SEEN_PARAM, seenAlarmKey,
} from './ringRules';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const MIN = 60 * 1000;
const none = () => false;

const note = (over = {}) => ({
  is_read: false, sent_at: ago(MIN), content: 'Flood in Bulacao', link: '/map?zone=1',
  alarm: { sound: 'Red', key: '1:Red', type: 'Flood' }, ...over,
});

test('staff: an unread alarm notification rings; read, silent or rung ones don\'t', () => {
  const list = [
    note(),
    note({ is_read: true, alarm: { sound: 'Red', key: '2:Red', type: 'Flood' } }),
    note({ alarm: null }),
    note({ alarm: { sound: 'Orange', key: '3:Orange', type: 'Fire' } }),
  ];
  const events = staffRingEvents(list, { now: NOW, hasRung: (k) => k === '3:Orange', firstLoad: false });
  expect(events).toEqual([
    { key: '1:Red', sound: 'Red', headline: 'EXTREME Flood alert', detail: 'Flood in Bulacao', link: '/map?zone=1' },
  ]);
});

test('staff: clear sounds read ALL CLEAR or WITHDRAWN', () => {
  const events = staffRingEvents([
    note({ content: 'WITHDRAWN: sent in error', alarm: { sound: 'clear', key: '1:clear', type: 'Flood' } }),
    note({ content: 'Resolved', alarm: { sound: 'clear', key: '2:clear', type: 'Flood' } }),
    note({ alarm: { sound: 'Green', key: '3:Green', type: '' } }),
  ], { now: NOW, hasRung: none, firstLoad: false });
  expect(events.map((e) => e.headline)).toEqual(['WITHDRAWN', 'ALL CLEAR', 'LOW Hazard alert']);
});

test('staff: on the first load only the last 30 minutes ring', () => {
  const list = [
    note({ sent_at: ago(10 * MIN) }),
    note({ sent_at: ago(2 * 60 * MIN), alarm: { sound: 'Red', key: '9:Red', type: 'Flood' } }),
  ];
  const events = staffRingEvents(list, { now: NOW, hasRung: none, firstLoad: true });
  expect(events.map((e) => e.key)).toEqual(['1:Red']);
});

test('staff: an arrival during the session rings whatever its timestamp', () => {
  const events = staffRingEvents([note({ sent_at: ago(2 * 60 * MIN) })], { now: NOW, hasRung: none, firstLoad: false });
  expect(events).toHaveLength(1);
});

const alert = (over = {}) => ({
  id: 5, type: 'Flood', severity: 'Red', barangays: ['Bulacao'], barangayIds: [1],
  hazardTypeId: 10, activatedAt: ago(5 * MIN), alertedAt: ago(5 * MIN), ...over,
});

test('resident: a new unseen matching alert rings; a seen one doesn\'t', () => {
  const opts = { now: NOW, seenKeys: [], picks: null, hasRung: none, firstLoad: false };
  expect(residentRingEvents([alert()], opts)).toEqual([
    { key: '5:Red', sound: 'Red', headline: 'EXTREME Flood alert', detail: 'In Bulacao.', link: '/map?zone=5' },
  ]);
  expect(residentRingEvents([alert()], { ...opts, seenKeys: ['5:Red'] })).toEqual([]);
  expect(residentRingEvents([alert()], { ...opts, hasRung: (k) => k === '5:Red' })).toEqual([]);
});

test('resident: a raise is a new key and rings', () => {
  const opts = { now: NOW, seenKeys: ['5:Orange'], picks: null, hasRung: (k) => k === '5:Orange', firstLoad: false };
  const events = residentRingEvents([alert({ severity: 'Orange' }), alert({ severity: 'Red' })], opts);
  expect(events.map((e) => e.key)).toEqual(['5:Red']);
});

test('resident: first load freshness uses alertedAt, else activatedAt', () => {
  const opts = { now: NOW, seenKeys: [], picks: null, hasRung: none, firstLoad: true };
  const old = alert({ alertedAt: ago(3 * 60 * MIN), activatedAt: ago(MIN), id: 6 });
  const fallback = alert({ alertedAt: null, activatedAt: ago(MIN), id: 7 });
  const stale = alert({ alertedAt: null, activatedAt: ago(3 * 60 * MIN), id: 8 });
  expect(residentRingEvents([old, fallback, stale], opts).map((e) => e.key)).toEqual(['7:Red']);
});

test('resident: picks filter by barangay and type; all-city and no picks ring for everything', () => {
  const a = alert();
  expect(matchesPicks(a, null)).toBe(true);
  expect(matchesPicks(a, { barangayIds: [], allCity: false, hazardTypeIds: [99] })).toBe(true);
  expect(matchesPicks(a, { barangayIds: [1], allCity: false, hazardTypeIds: [] })).toBe(true);
  expect(matchesPicks(a, { barangayIds: [2], allCity: false, hazardTypeIds: [] })).toBe(false);
  expect(matchesPicks(a, { barangayIds: [], allCity: true, hazardTypeIds: [] })).toBe(true);
  expect(matchesPicks(a, { barangayIds: [1], allCity: false, hazardTypeIds: [10] })).toBe(true);
  expect(matchesPicks(a, { barangayIds: [1], allCity: false, hazardTypeIds: [11] })).toBe(false);
  expect(matchesPicks(a, { barangayIds: [], allCity: true, hazardTypeIds: [11] })).toBe(false);
});

test('resident: a zone with no known barangay matches every pick', () => {
  const picks = { barangayIds: [2], allCity: false, hazardTypeIds: [11] };
  expect(matchesPicks(alert({ barangayIds: [] }), picks)).toBe(true);
  const events = residentRingEvents([alert({ barangayIds: [], barangays: [] })],
    { now: NOW, seenKeys: [], picks, hasRung: none, firstLoad: false });
  expect(events[0].detail).toBe('In Talisay City.');
});

test('ended: a resolved zone that was showing chimes once; one never shown doesn\'t; one ended over 30 min ago doesn\'t', () => {
  const ended = [
    { id: 1, type: 'Flood', barangay_names: ['Bulacao'], barangay_ids: [1], hazard_type_id: 10, outcome: 'resolved', ended_at: ago(5 * MIN) },
    { id: 2, type: 'Flood', barangay_names: ['Bulacao'], barangay_ids: [1], hazard_type_id: 10, outcome: 'resolved', ended_at: ago(5 * MIN) },
    { id: 3, type: 'Flood', barangay_names: ['Bulacao'], barangay_ids: [1], hazard_type_id: 10, outcome: 'resolved', ended_at: ago(45 * MIN) },
    { id: 4, type: 'Fire', barangay_names: [], barangay_ids: [1], hazard_type_id: 10, outcome: 'withdrawn', ended_at: ago(MIN) },
  ];
  const opts = { now: NOW, showingIds: [1, 3, 4], picks: null, hasRung: none };
  const events = endedRingEvents(ended, opts);
  expect(events.map((e) => e.key)).toEqual(['1:clear', '4:clear']);
  expect(events[0]).toMatchObject({ sound: 'clear', headline: 'ALL CLEAR', detail: 'Flood in Bulacao has been resolved.' });
  expect(events[1]).toMatchObject({ headline: 'WITHDRAWN', detail: 'The Fire alert for Talisay City was published in error and withdrawn.' });
  expect(endedRingEvents(ended, { ...opts, hasRung: (k) => k === '1:clear' }).map((e) => e.key)).toEqual(['4:clear']);
  expect(endedRingEvents(ended, { ...opts, picks: { barangayIds: [2], allCity: false, hazardTypeIds: [] } }).map((e) => e.key)).toEqual([]);
});

test('pushRingEvent maps a service-worker message', () => {
  expect(pushRingEvent({ alarm: { key: '1:Red', sound: 'Red' }, title: 'T', body: 'B', url: '/u' }))
    .toEqual({ key: '1:Red', sound: 'Red', headline: 'T', detail: 'B', link: '/u' });
});

test('FRESH_MS is 30 minutes', () => { expect(FRESH_MS).toBe(1800000); });

test('staff: an unread alert whose hazard has ended stays silent; its all clear still rings', () => {
  const list = [
    note({ alarm: { sound: 'Red', key: '1:Red', type: 'Fire', active: false } }),
    note({ content: 'ALL CLEAR: the fire is out', alarm: { sound: 'clear', key: '1:clear', type: 'Fire', active: false } }),
    note({ alarm: { sound: 'Orange', key: '2:Orange', type: 'Flood', active: true } }),
  ];
  const events = staffRingEvents(list, { now: NOW, hasRung: none, firstLoad: true });
  expect(events.map((e) => e.key)).toEqual(['1:clear', '2:Orange']);
});

test("staff: an older server that doesn't say whether the hazard is live still rings", () => {
  const events = staffRingEvents([note()], { now: NOW, hasRung: none, firstLoad: false });
  expect(events.map((e) => e.key)).toEqual(['1:Red']);
});

test('ended: after the first load the 30-minute window no longer applies (a wrong device clock)', () => {
  const ended = [
    { id: 3, type: 'Flood', barangay_names: ['Bulacao'], barangay_ids: [1], hazard_type_id: 10, outcome: 'resolved', ended_at: ago(45 * MIN) },
  ];
  const opts = { now: NOW, showingIds: [3], picks: null, hasRung: none };
  expect(endedRingEvents(ended, { ...opts, firstLoad: true })).toEqual([]);
  expect(endedRingEvents(ended, { ...opts, firstLoad: false }).map((e) => e.key)).toEqual(['3:clear']);
  expect(endedRingEvents(ended, { ...opts, firstLoad: false, hasRung: (k) => k === '3:clear' })).toEqual([]);
});

test('seenAlarmKey reads a tapped push key from the address and ignores anything else', () => {
  const zone = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
  expect(seenAlarmKey(`?zone=${zone}&alarm_seen=${encodeURIComponent(`${zone}:Red`)}`)).toBe(`${zone}:Red`);
  expect(seenAlarmKey(`?alarm_seen=${zone}%3Aclear`)).toBe(`${zone}:clear`);
  expect(seenAlarmKey(`?alarm_seen=test%3A${zone}`)).toBe(`test:${zone}`);
  ['', '?zone=1', '?alarm_seen=', `?alarm_seen=${zone}:Purple`, '?alarm_seen=1:Red',
    `?alarm_seen=${zone}:Red:extra`, '?alarm_seen=<script>'].forEach((search) => {
    expect(seenAlarmKey(search)).toBeNull();
  });
  expect(ALARM_SEEN_PARAM).toBe('alarm_seen');
});
