import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import BlockedNetworks from './BlockedNetworks';
import { adminApi } from '../../../api/adminApi';

jest.mock('../../../api/adminApi', () => ({ adminApi: { networks: { list: jest.fn(), unblock: jest.fn() } } }));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });

async function render(notify = jest.fn()) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  await act(async () => { createRoot(el).render(<BlockedNetworks notify={notify} />); });
  return el;
}

test('lists refused and blocked networks and unblocks one', async () => {
  adminApi.networks.list.mockResolvedValue({ results: [
    { ip: '203.0.113.5', strikes: 3, blocked: true, until: null, last: 'Strike 3: blocked a@test.ph' },
    { ip: '198.51.100.7', strikes: 1, blocked: false, until: '2026-12-02T13:15:00Z', last: 'Strike 1' },
  ] });
  adminApi.networks.unblock.mockResolvedValue({ message: 'ok' });
  const notify = jest.fn();
  const el = await render(notify);
  const rows = [...el.querySelectorAll('tbody tr')];
  expect(rows.map((r) => r.querySelector('td').textContent)).toEqual(['203.0.113.5', '198.51.100.7']);
  expect(rows[0].textContent).toContain('Blocked');
  expect(rows[1].textContent).toContain('Refused until');

  await act(async () => { rows[0].querySelector('[aria-label="Unblock 203.0.113.5"]').click(); });
  const confirm = [...document.body.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Unblock');
  await act(async () => { confirm.click(); });
  expect(adminApi.networks.unblock).toHaveBeenCalledWith('203.0.113.5');
  expect(notify).toHaveBeenCalledWith('New devices on 203.0.113.5 can sign in again.');
});

test('says so when no network is refused', async () => {
  adminApi.networks.list.mockResolvedValue({ results: [] });
  const el = await render();
  expect(el.textContent).toContain('No network is refused right now.');
});
