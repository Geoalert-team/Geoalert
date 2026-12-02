import { activeAlerts, alertKey, placesText, unseenAlerts } from './hazardAlerts';

const zone = (id, props) => ({ type: 'Feature', id, geometry: null, properties: { status: 'Active', ...props } });

test('worst severity first, then newest first', () => {
  const alerts = activeAlerts({
    type: 'FeatureCollection',
    features: [
      zone('a', { severity: 'Green', activated_at: '2026-10-26T09:00:00Z' }),
      zone('b', { severity: 'Orange', activated_at: '2026-10-26T08:00:00Z' }),
      zone('c', { severity: 'Red', activated_at: '2026-10-25T08:00:00Z' }),
      zone('d', { severity: 'Orange', activated_at: '2026-10-26T10:00:00Z' }),
    ],
  });
  expect(alerts.map((a) => a.id)).toEqual(['c', 'd', 'b', 'a']);
});

test('names the barangay the zone is filed under, or none', () => {
  const [filed, unfiled] = activeAlerts({
    features: [
      zone('a', { severity: 'Red', barangay_name: 'Lawaan I' }),
      zone('b', { severity: 'Orange' }),
    ],
  });
  expect(filed.barangays).toEqual(['Lawaan I']);
  expect(unfiled.barangays).toEqual([]);
});

test('skips zones that are not Active, and reads the id from properties too', () => {
  const alerts = activeAlerts({
    features: [
      zone('a', { severity: 'Red', status: 'Resolved' }),
      { type: 'Feature', properties: { id: 'b', status: 'Active', severity: 'Green' } },
    ],
  });
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({ id: 'b', type: 'Hazard' });
});

test('no feed, no alerts', () => {
  expect(activeAlerts(null)).toEqual([]);
  expect(activeAlerts({ results: { features: [] } })).toEqual([]);
});

test('an alert is new until seen, and new again when its severity changes', () => {
  const moderate = { id: 'a', severity: 'Orange' };
  const other = { id: 'b', severity: 'Green' };
  expect(unseenAlerts([moderate, other], [])).toEqual([moderate, other]);
  expect(unseenAlerts([moderate, other], [alertKey(moderate)])).toEqual([other]);
  const raised = { id: 'a', severity: 'Red' };
  expect(unseenAlerts([raised], [alertKey(moderate)])).toEqual([raised]);
});

test('placesText lists a few places, then counts the rest', () => {
  expect(placesText([])).toBe('Talisay City');
  expect(placesText(['Bulacao'])).toBe('Bulacao');
  expect(placesText(['Bulacao', 'Pooc'])).toBe('Bulacao and Pooc');
  expect(placesText(['Bulacao', 'Pooc', 'Lagtang'])).toBe('Bulacao, Pooc and Lagtang');
  expect(placesText(['Bulacao', 'Pooc', 'Lagtang', 'Tabunok'])).toBe('Bulacao, Pooc and 2 more');
});

test('maps barangayIds, hazardTypeId and alertedAt, preferring barangay_names', () => {
  const [a] = activeAlerts({
    features: [zone('a', {
      severity: 'Red', barangay_name: 'Lawaan I', barangay_names: ['Lawaan I', 'Bulacao'],
      barangay_ids: [4, 7], hazard_type_id: 2, alerted_at: '2026-12-02T01:00:00Z',
    })],
  });
  expect(a.barangays).toEqual(['Lawaan I', 'Bulacao']);
  expect(a.barangayIds).toEqual([4, 7]);
  expect(a.hazardTypeId).toBe(2);
  expect(a.alertedAt).toBe('2026-12-02T01:00:00Z');
});

test('still works with only barangay_name and none of the new properties', () => {
  const [a] = activeAlerts({ features: [zone('a', { severity: 'Red', barangay_name: 'Lawaan I' })] });
  expect(a.barangays).toEqual(['Lawaan I']);
  expect(a.barangayIds).toEqual([]);
  expect(a.hazardTypeId).toBeNull();
  expect(a.alertedAt).toBeNull();
});
