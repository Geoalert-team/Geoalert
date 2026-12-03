import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import IncidentReportForm from './IncidentReportForm';

jest.mock('../../components/Map/PurokPreviewMap', () => () => null);
jest.mock('../../api/barangaysApi', () => ({
  barangaysApi: {
    list: () => Promise.resolve({ features: [] }),
    puroks: () => Promise.resolve({ type: 'FeatureCollection', features: [] }),
  },
}));
jest.mock('../../api/hazardsApi', () => ({
  hazardsApi: { types: () => Promise.resolve([{ id: 1, name: 'Fire' }, { id: 2, name: 'Flood' }]) },
}));
jest.mock('../../api/reportApi', () => ({ reportsApi: { submit: () => Promise.resolve({}) } }));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });

async function render(user, props = {}) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  await act(async () => { createRoot(el).render(<IncidentReportForm user={user} {...props} />); });
  return el;
}

const typeRadios = (el) => [...el.querySelectorAll('input[name="hazard_type"]')];

test('the position on the account is filled in, not chosen', async () => {
  const el = await render({ full_name: 'Ivan T. Fernandez', position: 'Barangay Secretary' });
  expect(el.querySelector('#brg-position')).toBeNull();
  expect(el.textContent).toContain('Barangay Secretary · from your account');
});

test('an account with no position picks one', async () => {
  const el = await render({ full_name: 'Ivan T. Fernandez', position: '' });
  const select = el.querySelector('select#brg-position');
  expect(select).not.toBeNull();
  expect(select.value).toBe('');
});

test("a form for one type, the BFP's fires, has it chosen already", async () => {
  const el = await render({ full_name: 'Fire Officer', position: 'Fire Officer I' }, { types: ['Fire'] });
  expect(typeRadios(el).map((r) => [r.value, r.checked])).toEqual([['1', true]]);
});

test('a form for every type leaves the choice to the reporter', async () => {
  const el = await render({ full_name: 'Ivan T. Fernandez', position: 'Barangay Secretary' });
  expect(typeRadios(el).map((r) => r.checked)).toEqual([false, false]);
});
