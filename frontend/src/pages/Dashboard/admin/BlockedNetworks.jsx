import React, { useCallback, useEffect, useState } from 'react';
import { adminApi } from '../../../api/adminApi';
import { ConfirmDialog, Icon, Modal, RoleBadge, fieldErrors, formatDateTime, timeAgo } from './adminShared';

/**
 * Networks (IP addresses) and their sign-in attempts (backend
 * apps/accounts/networks.py). A network whose wrong passwords block accounts
 * is refused for new devices: 15 minutes after the first account, 30 after
 * the second, blocked after the third until an admin unblocks it here. An
 * admin can also block one by hand, from its row or by typing its address.
 * Devices that signed in there before are never refused, so a block only
 * holds back new devices. Each row opens to the emails tried from it and the
 * accounts that signed in there fine, to tell staff typing badly from someone
 * guessing. Shown on the Users tab, under the accounts.
 */

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function listNames(names, max = 3) {
  const shown = names.slice(0, max);
  const more = names.length - shown.length;
  return shown.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

// The emails tried from a network, those that are real accounts, and the accounts that signed in there fine
function summarise(row) {
  const tried = row.accounts.filter((a) => a.failed || a.refused);
  return {
    tried,
    real: tried.filter((a) => a.account),
    signedIn: row.accounts.filter((a) => a.signed_in && a.account),
  };
}

function NetworkStatus({ row }) {
  if (row.status === 'blocked') {
    return (
      <span className="adm-status is-blocked">
        <span className="adm-status-dot" />{row.by_admin ? 'Blocked by an admin' : 'Blocked'}
      </span>
    );
  }
  if (row.status === 'refused') {
    return (
      <span className="adm-status is-locked" title={formatDateTime(row.until)}>
        <span className="adm-status-dot" />Refused until {formatDateTime(row.until)}
      </span>
    );
  }
  return <span className="adm-status is-inactive"><span className="adm-status-dot" />Not blocked</span>;
}

function AccountCell({ account }) {
  if (!account) return <span className="adm-muted">No such account</span>;
  return (
    <span className="adm-networks-account">
      <span>{account.name}</span>
      <RoleBadge role={account.role} />
      {!account.active && <span className="adm-muted">Inactive</span>}
      {account.active && account.lock === 'blocked' && <span className="adm-networks-flag">Blocked</span>}
      {account.active && account.lock === 'locked' && <span className="adm-networks-flag">Locked</span>}
    </span>
  );
}

// What the attempts suggest, said as facts: the admin decides
function Hints({ row }) {
  const { tried, real, signedIn } = summarise(row);
  const hints = [];
  if (signedIn.length) {
    hints.push(['good', `${listNames(signedIn.map((a) => a.account.name))} signed in successfully from here. `
      + 'If they are your staff, this is probably an office or mobile network they use.']);
  } else if (tried.length) {
    hints.push(['warn', 'No account has signed in successfully from here in the last 30 days.']);
  }
  if (tried.length && !real.length) {
    hints.push(['bad', `None of the ${plural(tried.length, 'email')} tried here has an account, which looks like someone guessing.`]);
  }
  if (row.last && row.status !== 'clear') hints.push(['neutral', row.last]);
  if (!hints.length) return null;
  return (
    <ul className="adm-networks-hints">
      {hints.map(([tone, text]) => <li key={text} className={`is-${tone}`}>{text}</li>)}
    </ul>
  );
}

function Attempts({ row }) {
  if (!row.accounts.length) {
    return <p className="adm-muted adm-networks-none">No sign-ins from this network in the last 30 days.</p>;
  }
  return (
    <>
      <div className="adm-table-wrap">
        <table className="adm-networks-accounts">
          <thead>
            <tr>
              <th>Email tried</th><th>Account</th><th>Failed</th><th>Refused</th><th>Signed in</th><th>Last</th>
            </tr>
          </thead>
          <tbody>
            {row.accounts.map((a) => (
              <tr key={a.email}>
                <td className="adm-mono">{a.email}</td>
                <td><AccountCell account={a.account} /></td>
                <td>{a.failed || '—'}</td>
                <td>{a.refused || '—'}</td>
                <td>{a.signed_in || '—'}</td>
                <td className="adm-nowrap" title={formatDateTime(a.last)}>{timeAgo(a.last)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {row.accounts_total > row.accounts.length && (
        <p className="adm-muted adm-networks-none">
          And {plural(row.accounts_total - row.accounts.length, 'more email')} not shown.
        </p>
      )}
    </>
  );
}

function confirmMessage(kind, row, yourIp) {
  const { tried, signedIn } = summarise(row);
  const names = listNames(signedIn.map((a) => a.account.name));
  if (kind === 'block') {
    return `New devices on ${row.ip} will be refused for every account until you unblock it. `
      + 'Phones and computers that signed in there before still work.'
      + (signedIn.length ? ` ${names} signed in from here before.` : '')
      + (row.ip === yourIp ? ' This is the network you are on now.' : '');
  }
  return `New devices on ${row.ip} will be able to sign in again, and its count starts over.`
    + (tried.length ? ` Emails tried from here: ${listNames(tried.map((a) => a.email))}.` : '')
    + (signedIn.length ? ` Signed in successfully from here: ${names}.`
      : ' No account has signed in successfully from here.')
    + ' Only do this if you know who is on that network.';
}

function BlockNetworkDialog({ yourIp, onClose, onBlocked }) {
  const [ip, setIp] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (!ip.trim()) {
      setError('Enter a network address, like 203.0.113.5.');
      return;
    }
    setBusy(true);
    try {
      const res = await adminApi.networks.block(ip.trim());
      onBlocked(res?.message || `New devices on ${ip.trim()} are blocked.`);
    } catch (err) {
      const errs = fieldErrors(err);
      setError(errs.ip || errs.form || 'That network could not be blocked. Please try again.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Block a network"
      subtitle="New devices on it are refused for every account until you unblock it."
      onClose={onClose}
      width={460}
      labelId="adm-block-network-title"
      footer={(
        <>
          <button type="button" className="adm-btn adm-btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" form="adm-block-network" className="adm-btn adm-btn-danger" disabled={busy}>
            {busy ? 'Working…' : 'Block'}
          </button>
        </>
      )}
    >
      <form id="adm-block-network" onSubmit={submit} noValidate>
        <div className={`adm-field${error ? ' has-error' : ''}`}>
          <label htmlFor="adm-block-network-ip">Network address (IP)</label>
          <input
            id="adm-block-network-ip"
            className="adm-mono"
            value={ip}
            onChange={(e) => { setIp(e.target.value); setError(''); }}
            placeholder="203.0.113.5"
            autoComplete="off"
            autoFocus
          />
          {error ? <p className="adm-field-error" role="alert">{error}</p> : (
            <p className="adm-field-hint">
              {ip.trim() && ip.trim() === yourIp
                ? 'This is the network you are on now. Your own devices keep working; other staff here on new devices would be refused.'
                : 'Phones and computers that signed in there before still work.'}
            </p>
          )}
        </div>
      </form>
    </Modal>
  );
}

export default function BlockedNetworks({ notify }) {
  const [rows, setRows] = useState(null);
  const [yourIp, setYourIp] = useState(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(() => new Set()); // the networks whose attempts are shown
  const [confirm, setConfirm] = useState(null); // { kind: 'block' | 'unblock', row }
  const [adding, setAdding] = useState(false); // the "Block a network" dialog
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    return adminApi.networks.list()
      .then((data) => { setRows(data.results || []); setYourIp(data.your_ip || null); })
      .catch(() => { setRows([]); setFailed(true); });
  }, []);

  useEffect(() => { load(); }, [load]);

  function toggle(ip) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(ip)) next.delete(ip); else next.add(ip);
      return next;
    });
  }

  async function act() {
    const { kind, row } = confirm;
    setBusy(true);
    try {
      if (kind === 'block') {
        await adminApi.networks.block(row.ip);
        notify?.(`New devices on ${row.ip} are blocked.`);
      } else {
        await adminApi.networks.unblock(row.ip);
        notify?.(`New devices on ${row.ip} can sign in again.`);
      }
      setConfirm(null);
      load();
    } catch (err) {
      notify?.(fieldErrors(err).form || `That network could not be ${kind}ed. Please try again.`, 'bad');
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="adm-card adm-card-flush adm-networks">
      <div className="adm-card-head adm-networks-head">
        <div>
          <h2>Blocked networks</h2>
          <p>
            Networks blocked or refused for new devices, and those with failed sign-ins in the last 30 days. Wrong
            passwords that block accounts refuse a network for 15 minutes, then 30, then until you unblock it.
            Open a network to see which accounts were tried from it. Staff phones and computers that signed in
            there before still work.
          </p>
        </div>
        <div className="adm-networks-tools">
          <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={load}>
            <Icon name="refresh" size={15} />Refresh
          </button>
          <button type="button" className="adm-btn adm-btn-outline adm-btn-sm" onClick={() => setAdding(true)}>
            <Icon name="lock" size={15} />Block a network
          </button>
        </div>
      </div>

      {rows === null ? (
        <p className="adm-empty">Loading…</p>
      ) : failed ? (
        <div className="adm-empty">
          <p>The networks could not be loaded.</p>
          <button type="button" className="adm-btn adm-btn-outline adm-btn-sm" onClick={load}>Try again</button>
        </div>
      ) : rows.length === 0 ? (
        <p className="adm-empty">No network is blocked, and none has failed sign-ins in the last 30 days.</p>
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Network</th><th>Status</th><th>Accounts tried</th><th>Last try</th>
                <th><span className="adm-sr">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const { tried, real, signedIn } = summarise(r);
                const shown = open.has(r.ip);
                return (
                  <React.Fragment key={r.ip}>
                    <tr className={shown ? 'is-open' : undefined}>
                      <td className="adm-nowrap">
                        <button
                          type="button"
                          className="adm-networks-toggle"
                          aria-expanded={shown}
                          aria-label={`${shown ? 'Hide' : 'Show'} the accounts tried from ${r.ip}`}
                          onClick={() => toggle(r.ip)}
                        >
                          <Icon name={shown ? 'chevronDown' : 'chevronRight'} size={16} />
                          <span className="adm-mono">{r.ip}</span>
                        </button>
                        {r.ip === yourIp && <span className="adm-networks-you">You</span>}
                      </td>
                      <td className="adm-nowrap"><NetworkStatus row={r} /></td>
                      <td>
                        <div>{tried.length ? `${plural(tried.length, 'email')} tried` : 'No failed tries'}</div>
                        <div className="adm-muted adm-networks-sub">
                          {real.length} with an account · {signedIn.length
                            ? `${plural(signedIn.length, 'account')} signed in here` : 'no one signed in here'}
                        </div>
                      </td>
                      <td className="adm-nowrap" title={formatDateTime(r.last_seen)}>{timeAgo(r.last_seen)}</td>
                      <td>
                        <div className="adm-row-actions">
                          {r.status === 'clear' ? (
                            <button
                              type="button"
                              className="adm-btn adm-btn-ghost adm-btn-sm"
                              aria-label={`Block ${r.ip}`}
                              onClick={() => setConfirm({ kind: 'block', row: r })}
                            >
                              <Icon name="lock" size={15} />Block
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="adm-btn adm-btn-ghost adm-btn-sm adm-networks-unblock"
                              aria-label={`Unblock ${r.ip}`}
                              onClick={() => setConfirm({ kind: 'unblock', row: r })}
                            >
                              <Icon name="unlock" size={15} />Unblock
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {shown && (
                      <tr className="adm-networks-detail">
                        <td colSpan={5}>
                          <Hints row={r} />
                          <Attempts row={r} />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.kind === 'block' ? 'Block network?' : 'Unblock network?'}
          message={confirmMessage(confirm.kind, confirm.row, yourIp)}
          confirmLabel={confirm.kind === 'block' ? 'Block' : 'Unblock'}
          danger={confirm.kind === 'block'}
          busy={busy}
          onConfirm={act}
          onCancel={() => setConfirm(null)}
        />
      )}

      {adding && (
        <BlockNetworkDialog
          yourIp={yourIp}
          onClose={() => setAdding(false)}
          onBlocked={(message) => { setAdding(false); notify?.(message); load(); }}
        />
      )}
    </section>
  );
}
