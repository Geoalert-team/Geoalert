import React, { useCallback, useEffect, useState } from 'react';
import { adminApi } from '../../../api/adminApi';
import { ConfirmDialog, Icon, fieldErrors, formatDateTime } from './adminShared';

/**
 * Networks (IP addresses) whose wrong passwords blocked accounts, refused for
 * new devices: 15 minutes after the first account, 30 after the second,
 * blocked after the third until an admin unblocks it here (backend
 * apps/accounts/networks.py). Staff devices that signed in there before are
 * never refused, so this only matters for new devices. Shown on the Users
 * tab, under the accounts.
 */
export default function BlockedNetworks({ notify }) {
  const [rows, setRows] = useState(null);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(null); // the network being unblocked
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    return adminApi.networks.list()
      .then((data) => setRows(data.results || []))
      .catch(() => { setRows([]); setFailed(true); });
  }, []);

  useEffect(() => { load(); }, [load]);

  async function unblock() {
    setBusy(true);
    try {
      await adminApi.networks.unblock(confirm.ip);
      notify?.(`New devices on ${confirm.ip} can sign in again.`);
      setConfirm(null);
      load();
    } catch (err) {
      notify?.(fieldErrors(err).form || 'That network could not be unblocked. Please try again.', 'bad');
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
            Networks whose wrong passwords blocked accounts. New devices there are refused for 15 minutes, then
            30, then until you unblock them. Staff phones and computers that signed in there before still work.
          </p>
        </div>
      </div>

      {rows === null ? (
        <p className="adm-empty">Loading…</p>
      ) : failed ? (
        <div className="adm-empty">
          <p>The blocked networks could not be loaded.</p>
          <button type="button" className="adm-btn adm-btn-outline adm-btn-sm" onClick={load}>Try again</button>
        </div>
      ) : rows.length === 0 ? (
        <p className="adm-empty">No network is refused right now.</p>
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr><th>Network</th><th>Status</th><th>Why</th><th><span className="adm-sr">Actions</span></th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.ip}>
                  <td className="adm-mono adm-nowrap">{r.ip}</td>
                  <td className="adm-nowrap">
                    {r.blocked ? (
                      <span className="adm-status is-blocked"><span className="adm-status-dot" />Blocked</span>
                    ) : (
                      <span className="adm-status is-locked" title={formatDateTime(r.until)}>
                        <span className="adm-status-dot" />Refused until {formatDateTime(r.until)}
                      </span>
                    )}
                  </td>
                  <td className="adm-muted">{r.last}</td>
                  <td>
                    <div className="adm-row-actions">
                      <button
                        type="button"
                        className="adm-icon-btn adm-icon-btn-good"
                        title="Unblock network"
                        aria-label={`Unblock ${r.ip}`}
                        onClick={() => setConfirm(r)}
                      >
                        <Icon name="unlock" size={16} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          title="Unblock network?"
          message={`New devices on ${confirm.ip} will be able to sign in again, and its count starts over. Only do this if you know who is on that network.`}
          confirmLabel="Unblock"
          busy={busy}
          onConfirm={unblock}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  );
}
