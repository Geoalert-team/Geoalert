import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import BlockedNetworks from './BlockedNetworks';
import { adminApi } from '../../../api/adminApi';

jest.mock('../../../api/adminApi', () => ({
  adminApi: { networks: { list: jest.fn(), block: jest.fn(), unblock: jest.fn() } },
}));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { document.body.innerHTML = ''; jest.clearAllMocks(); });

const NOW = new Date().toISOString();
const staff = { id: 'u1', name: 'Nicola Lumosbog', role: 'Barangay_Personnel', active: true, lock: '' };

function network(over) {
  return {
    ip: '203.0.113.5', status: 'clear', blocked: false, until: null, strikes: 0, by_admin: false, last: '',
    last_seen: NOW, failed: 0, refused: 0, accounts: [], accounts_total: 0, ...over,
  };
}

const BLOCKED = network({
  status: 'blocked', blocked: true, strikes: 3, failed: 15, last: 'Strike 3: wrong passwords from 203.0.113.5 blocked a@test.ph',
  accounts: [
    { email: 'guess1@test.ph', account: null, failed: 10, refused: 2, signed_in: 0, last: NOW },
    { email: 'guess2@test.ph', account: null, failed: 5, refused: 0, signed_in: 0, last: NOW },
  ],
  accounts_total: 2,
});
const OFFICE = network({
  ip: '198.51.100.7', failed: 2,
  accounts: [{ email: 'nicola@test.ph', account: staff, failed: 2, refused: 0, signed_in: 4, last: NOW }],
  accounts_total: 1,
});

async function render(results, notify = jest.fn(), yourIp = '198.51.100.7') {
  adminApi.networks.list.mockResolvedValue({ results, your_ip: yourIp });
  const el = document.createElement('div');
  document.body.appendChild(el);
  await act(async () => { createRoot(el).render(<BlockedNetworks notify={notify} />); });
  return el;
}

const dialog = () => document.body.querySelector('[role="dialog"]');
const button = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const click = (node) => act(async () => { node.click(); });

test('lists blocked and clear networks, with who was tried from each', async () => {
  const el = await render([BLOCKED, OFFICE]);
  const rows = [...el.querySelectorAll('.adm-table > tbody > tr')];
  expect(rows.map((r) => r.querySelector('.adm-mono').textContent)).toEqual(['203.0.113.5', '198.51.100.7']);
  expect(rows[0].textContent).toContain('Blocked');
  expect(rows[0].textContent).toContain('2 emails tried');
  expect(rows[1].textContent).toContain('Not blocked');
  expect(rows[1].textContent).toContain('You'); // the admin's own network
  expect(rows[1].textContent).toContain('1 account signed in here');

  // Opening the blocked network shows the emails tried, none of them an account
  await click(el.querySelector('[aria-label="Show the accounts tried from 203.0.113.5"]'));
  const detail = el.querySelector('.adm-networks-detail');
  expect(detail.textContent).toContain('guess1@test.ph');
  expect(detail.textContent).toContain('No such account');
  expect(detail.textContent).toContain('looks like someone guessing');

  // The office network: a staff account signed in fine from it
  await click(el.querySelector('[aria-label="Show the accounts tried from 198.51.100.7"]'));
  const office = el.querySelectorAll('.adm-networks-detail')[1];
  expect(office.textContent).toContain('Nicola Lumosbog');
  expect(office.textContent).toContain('signed in successfully from here');
});

test('unblocks a network after showing what was tried from it', async () => {
  adminApi.networks.unblock.mockResolvedValue({ message: 'ok' });
  const notify = jest.fn();
  const el = await render([BLOCKED], notify);
  await click(el.querySelector('[aria-label="Unblock 203.0.113.5"]'));
  expect(dialog().textContent).toContain('Emails tried from here: guess1@test.ph, guess2@test.ph');
  expect(dialog().textContent).toContain('No account has signed in successfully from here');
  await click(button(dialog(), 'Unblock'));
  expect(adminApi.networks.unblock).toHaveBeenCalledWith('203.0.113.5');
  expect(notify).toHaveBeenCalledWith('New devices on 203.0.113.5 can sign in again.');
  expect(adminApi.networks.list).toHaveBeenCalledTimes(2); // reloaded
});

test('blocks a clear network from its row, warning when it is your own', async () => {
  adminApi.networks.block.mockResolvedValue({ message: 'ok' });
  const notify = jest.fn();
  const el = await render([OFFICE], notify);
  await click(el.querySelector('[aria-label="Block 198.51.100.7"]'));
  expect(dialog().textContent).toContain('This is the network you are on now');
  expect(dialog().textContent).toContain('Nicola Lumosbog signed in from here before');
  await click(button(dialog(), 'Block'));
  expect(adminApi.networks.block).toHaveBeenCalledWith('198.51.100.7');
  expect(notify).toHaveBeenCalledWith('New devices on 198.51.100.7 are blocked.');
});

test('blocks a network by its address, and says why one is refused', async () => {
  adminApi.networks.block
    .mockRejectedValueOnce({ data: { ip: 'Not a network address.' } })
    .mockResolvedValueOnce({ message: 'New devices on 192.0.2.9 are blocked.' });
  const notify = jest.fn();
  const el = await render([], notify);
  expect(el.textContent).toContain('No network is blocked');
  await click(button(el, 'Block a network'));
  const input = dialog().querySelector('input');
  const type = (value) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  await click(button(dialog(), 'Block'));
  expect(dialog().textContent).toContain('Enter a network address');
  expect(adminApi.networks.block).not.toHaveBeenCalled();

  await type('not-an-ip');
  await click(button(dialog(), 'Block'));
  expect(dialog().textContent).toContain('Not a network address.');

  await type(' 192.0.2.9 ');
  await click(button(dialog(), 'Block'));
  expect(adminApi.networks.block).toHaveBeenLastCalledWith('192.0.2.9');
  expect(notify).toHaveBeenCalledWith('New devices on 192.0.2.9 are blocked.');
  expect(dialog()).toBeNull();
});
