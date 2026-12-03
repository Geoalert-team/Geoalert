import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import PublicNavbar from '../../components/Navbar/PublicNavbar';
import { useAuth } from '../../context/AuthContext';
import { hazardsApi } from '../../api/hazardsApi';
import { historyApi } from '../../api/historyApi';
import { reportsApi } from '../../api/reportApi';
import ActiveZonesCard from '../../components/Resolve/ActiveZonesCard';
import RecordDetail from '../../components/History/RecordDetail';
import { BFP_HAZARDS, isBfpHazard } from '../../utils/roles';
import { Icon, Toast, formatDateTime, timeAgo } from './admin/adminShared';
import ReportQueue from './ReportQueue';
import IncidentReportForm, { BFP_OFFICES, BFP_POSITIONS } from './IncidentReportForm';
import '../css/Dashboard.css';
import '../css/AdminDashboard.css';
import '../css/DRRMODashboard.css';
import '../css/BarangayDashboard.css';

const RECENT = 5;
const TYPES = BFP_HAZARDS.join(',');

function hazardOf(feature) {
  const p = feature.properties || {};
  return p.hazard_type_name || p.hazard_type_details?.name || p.hazard_type_detail?.name || '';
}

/**
 * BFP personnel's dashboard. The BFP handles fires and nothing else: it
 * files fire reports for any barangay, validates and pushes fire reports to
 * the map or rejects them (the same queue as DRRMO's), and closes or
 * withdraws the fires on the map. Floods and landslides are the DRRMO's,
 * which also gives the second approval on an Extreme fire alert. An older
 * flood or landslide report the BFP filed still shows here, without the
 * decision buttons. The server holds BFP to fires on every call
 * (backend/utils/permissions.py handles and may_report).
 */
export default function BFPDashboard() {
  const { user } = useAuth();
  const [zones, setZones] = useState(null); // active fire features
  const [reports, setReports] = useState([]); // fire reports, and any older one of its own
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [recent, setRecent] = useState(null); // { count, results } of fire records
  const [thisYear, setThisYear] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [filing, setFiling] = useState(false);
  const [toast, setToast] = useState(null);
  const clearToast = useCallback(() => setToast(null), []);
  const formRef = useRef(null);
  // The record open in full, and the row to return focus to on close
  const [openId, setOpenId] = useState(null);
  const opener = useRef(null);
  const closeRecord = useCallback(() => {
    setOpenId(null);
    opener.current?.focus();
  }, []);

  const load = useCallback(() => {
    setRefreshing(true);
    const year = new Date().getFullYear();
    return Promise.all([
      hazardsApi.list()
        .then((geo) => setZones((geo.features || []).filter((f) => isBfpHazard(hazardOf(f)))))
        .catch(() => setZones([])),
      // The server sends BFP the fire reports, and its own of any type
      reportsApi.list()
        .then((data) => { setReports(Array.isArray(data) ? data : data.results || []); setFailed(false); })
        .catch(() => { setReports([]); setFailed(true); }),
      historyApi.page({ types: TYPES, limit: RECENT })
        .then(setRecent)
        .catch(() => setRecent({ count: 0, results: [] })),
      historyApi.page({ types: TYPES, date_from: `${year}-01-01`, limit: 1 })
        .then((data) => setThisYear(data.count))
        .catch(() => setThisYear(null)),
    ]).finally(() => {
      setLoading(false);
      setRefreshing(false);
      setUpdatedAt(new Date());
    });
  }, []);

  useEffect(() => { load(); }, [load]);

  // Opening the form scrolls to it; the header button stays put
  useEffect(() => {
    if (filing) formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [filing]);

  function sent(typeName) {
    setFiling(false);
    setToast({
      id: Date.now(),
      tone: 'good',
      message: `${typeName || 'Fire'} report is in the list below. Validate and push it to put it on the map.`,
    });
    load();
  }

  // The BFP decides fires; an older flood or landslide report of its own is the DRRMO's
  const decides = (r) => isBfpHazard(r.hazard_type_details?.name);
  const waiting = reports.filter((r) => r.status === 'Pending' && decides(r));
  const latest = recent?.results?.[0];

  return (
    <div className="db adm drm brg">
      <PublicNavbar />
      <div className="adm-wrap">
        <header className="adm-header">
          <div>
            <p className="adm-eyebrow">Bureau of Fire Protection</p>
            <h1>BFP dashboard</h1>
            <p className="adm-lede">
              File fire reports, and handle every fire report: validate and push it to the map or reject it, and
              close the fire when it is over. Floods and landslides are the DRRMO's, which also gives the second
              approval on an Extreme fire alert.
            </p>
          </div>
          <div className="adm-header-side">
            <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={load} disabled={refreshing} title="Refresh data">
              <Icon name="refresh" size={15} className={refreshing ? 'adm-spin' : ''} />
              {updatedAt ? `Updated ${updatedAt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}` : 'Refresh'}
            </button>
            <button
              type="button"
              className="adm-btn adm-btn-outline adm-btn-sm"
              aria-expanded={filing}
              onClick={() => setFiling((f) => !f)}
            >
              <Icon name={filing ? 'x' : 'plus'} size={15} /> {filing ? 'Close the form' : 'File a report'}
            </button>
            <Link to="/map" className="adm-btn adm-btn-primary adm-btn-sm drm-map-link">
              Open hazard map <Icon name="arrowRight" size={15} />
            </Link>
          </div>
        </header>

        <div className="adm-metrics">
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-amber"><Icon name="flame" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Active fires</span>
              <span className="adm-metric-value">{zones ? zones.length : '—'}</span>
              <span className="adm-metric-note">Shown on the public map</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-navy"><Icon name="alert" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Awaiting your review</span>
              <span className="adm-metric-value">{loading ? '—' : waiting.length}</span>
              <span className="adm-metric-note">Reports not on the map yet</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-green"><Icon name="check" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Filed this year</span>
              <span className="adm-metric-value">{thisYear ?? '—'}</span>
              <span className="adm-metric-note">Fires in the history since January</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-blue"><Icon name="clock" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Last one</span>
              <span className="adm-metric-value">{latest ? timeAgo(latest.occurred_at) : '—'}</span>
              <span className="adm-metric-note">{latest ? formatDateTime(latest.occurred_at) : 'None on record'}</span>
            </div>
          </div>
        </div>

        {filing && (
          <div ref={formRef}>
            <IncidentReportForm
              user={user}
              types={BFP_HAZARDS}
              positions={BFP_POSITIONS}
              offices={BFP_OFFICES}
              lede="A fire your station has seen, in any barangay. It goes into the list below for your decision. Floods and landslides are reported by the barangays."
              photoHint="A wide shot of how far it reaches and a close one of how bad it is help whoever validates it."
              onSent={sent}
            />
          </div>
        )}

        {/* What needs a decision first: reports, then live hazards */}
        <ReportQueue
          reports={reports}
          loading={loading}
          failed={failed}
          onChanged={load}
          title="Fire reports"
          lede="From barangays and the BFP, as soon as they are sent. Validate and push one to put it on the map and alert the barangays, attach it to one already live, or reject it. An older flood or landslide report you filed is listed too; the DRRMO decides it."
          canDecide={decides}
          otherNote={() => 'Sent to the DRRMO, which decides it.'}
        />

        <ActiveZonesCard types={BFP_HAZARDS} onResolved={load} />

        <section className="adm-card adm-card-flush">
          <div className="drm-section-head">
            <div>
              <h2>Recent fires</h2>
              <p>
                The latest in the history, with the figures they were closed with.{' '}
                <Link to="/app/history">See every record</Link>
              </p>
            </div>
          </div>
          <div style={{ padding: '0 20px 20px' }}>
            {recent === null ? (
              <p className="db-hint">Loading…</p>
            ) : recent.results.length === 0 ? (
              <p className="db-empty">No fires are on record yet.</p>
            ) : (
              <div className="db-list">
                {recent.results.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className="db-item db-item-clickable db-record-row"
                    onClick={(e) => { opener.current = e.currentTarget; setOpenId(r.id); }}
                  >
                    <span className="db-item-head">
                      <span className="db-item-title">
                        {r.hazard_type_detail?.name || r.hazard_type_name || 'Hazard'} -{' '}
                        {r.barangay_detail?.name || r.barangay_detail?.properties?.name || 'Unspecified barangay'}
                      </span>
                      <span className="db-record-open" aria-hidden="true">View details ›</span>
                    </span>
                    {r.description && <span className="db-item-meta">{r.description}</span>}
                    <span className="db-item-meta">{formatDateTime(r.occurred_at)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {openId && <RecordDetail recordId={openId} onClose={closeRecord} />}
      <Toast key={toast?.id} toast={toast} onDone={clearToast} />
    </div>
  );
}
