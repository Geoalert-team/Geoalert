import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import BFPDashboard from './BFPDashboard';
import { reportsApi } from '../../api/reportApi';

jest.mock('../../components/Navbar/PublicNavbar', () => () => null);
jest.mock('../../components/History/RecordDetail', () => () => null);
jest.mock('../../components/Map/ReportLocationMap', () => () => null);
jest.mock('../../components/Map/PurokPreviewMap', () => () => null);
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { full_name: 'Fire Officer', role: { name: 'BFP_Personnel' } } }),
}));
// The props each card and the form were given
const mockSeen = {};
jest.mock('../../components/Resolve/ActiveZonesCard', () => (props) => {
  mockSeen.zones = props;
  return null;
});
jest.mock('./IncidentReportForm', () => ({
  __esModule: true,
  BFP_POSITIONS: ['Fire Officer I'],
  BFP_OFFICES: ['Talisay City Fire Station'],
  default: (props) => {
    mockSeen.form = props;
    return <form data-testid="report-form" />;
  },
}));
jest.mock('../../api/hazardsApi', () => ({
  hazardsApi: {
    list: () => Promise.resolve({
      features: [
        { id: 'z1', properties: { hazard_type_name: 'Fire', severity: 'Orange' } },
        { id: 'z2', properties: { hazard_type_name: 'Flood', severity: 'Red' } },
        { id: 'z3', properties: { hazard_type_name: 'Landslide', severity: 'Red' } },
      ],
    }),
  },
}));
jest.mock('../../api/historyApi', () => ({
  historyApi: { page: () => Promise.resolve({ count: 0, results: [] }) },
}));
jest.mock('../../api/reportApi', () => ({ reportsApi: { list: jest.fn() } }));

const REPORTS = [
  { id: 'r1', status: 'Validated', hazard_zone: 'z1', description: 'House on fire',
    hazard_type_details: { name: 'Fire' }, barangay_details: { name: 'Zone 12' },
    created_at: '2026-10-29T08:00:00Z', puroks: [], photos: [] },
  { id: 'r2', status: 'Pending', hazard_zone: null, description: 'Smoke from a warehouse roof',
    hazard_type_details: { name: 'Fire' }, barangay_details: { name: 'Tabunok' },
    created_at: '2026-10-29T09:00:00Z', puroks: [], photos: [] },
];

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
// The test setup resets mocks before every test, so the default list is set here
beforeEach(() => { reportsApi.list.mockImplementation(() => Promise.resolve(REPORTS)); });

async function render() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  await act(async () => {
    createRoot(el).render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><BFPDashboard /></MemoryRouter>);
  });
  return el;
}
const metric = (el, label) => [...el.querySelectorAll('.adm-metric')]
  .find((m) => m.textContent.includes(label)).querySelector('.adm-metric-value').textContent;
const button = (el, text) => [...el.querySelectorAll('button')].find((b) => b.textContent.includes(text));

test('counts the fires on the map, not the floods, and the reports waiting for BFP', async () => {
  const el = await render();
  expect(metric(el, 'Active fires')).toBe('1');
  expect(metric(el, 'Awaiting your review')).toBe('1');
});

test('BFP validates and pushes or rejects a waiting report itself', async () => {
  const el = await render();
  const rows = el.querySelectorAll('.drm-report');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Smoke from a warehouse roof');
  expect(rows[0].textContent).toContain('Validate and push');
  expect(rows[0].textContent).toContain('Reject');
});

test('the active hazards card lists fires only', async () => {
  await render();
  expect(mockSeen.zones.types).toEqual(['Fire']);
});

test('File a report opens the form for fires only, with BFP ranks', async () => {
  const el = await render();
  expect(el.querySelector('[data-testid="report-form"]')).toBeNull();
  await act(async () => { button(el, 'File a report').click(); });
  expect(el.querySelector('[data-testid="report-form"]')).not.toBeNull();
  expect(mockSeen.form.types).toEqual(['Fire']);
  expect(mockSeen.form.positions).toEqual(['Fire Officer I']);

  // Sending closes the form and reloads the list
  reportsApi.list.mockClear();
  await act(async () => { mockSeen.form.onSent('Fire'); });
  expect(el.querySelector('[data-testid="report-form"]')).toBeNull();
  expect(reportsApi.list).toHaveBeenCalled();
});

test('an older flood or landslide report the BFP filed is listed for the DRRMO to decide', async () => {
  reportsApi.list.mockImplementation(() => Promise.resolve([
    ...REPORTS,
    { id: 'r3', status: 'Pending', hazard_zone: null, description: 'Rocks on the mountain road',
      hazard_type_details: { name: 'Landslide' }, barangay_details: { name: 'Manipis' },
      created_at: '2026-10-29T10:00:00Z', puroks: [], photos: [] },
    { id: 'r4', status: 'Pending', hazard_zone: null, description: 'Knee-deep water on the highway',
      hazard_type_details: { name: 'Flood' }, barangay_details: { name: 'Tabunok' },
      created_at: '2026-10-29T11:00:00Z', puroks: [], photos: [] },
  ]));
  const el = await render();
  expect(metric(el, 'Awaiting your review')).toBe('1');
  for (const words of ['Rocks on the mountain road', 'Knee-deep water on the highway']) {
    const row = [...el.querySelectorAll('.drm-report')].find((r) => r.textContent.includes(words));
    expect(row.textContent).toContain('Sent to the DRRMO, which decides it.');
    expect(row.textContent).not.toMatch(/Validate and push|Reject/);
  }
});
