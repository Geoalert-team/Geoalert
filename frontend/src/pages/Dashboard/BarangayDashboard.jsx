import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import PublicNavbar from '../../components/Navbar/PublicNavbar';
import { useAuth } from '../../context/AuthContext';
import { reportsApi } from '../../api/reportApi';
import { guidanceApi } from '../../api/guidanceApi';
import { Icon, Toast, formatDateTime, timeAgo } from './admin/adminShared';
import { HazardIcon, ReportPhotos, StatusTag } from './reportShared';
import { placeLabel } from './fireReport';
import IncidentReportForm from './IncidentReportForm';
import { isBfpHazard } from '../../utils/roles';
import '../css/Dashboard.css';
import '../css/AdminDashboard.css';
import '../css/DRRMODashboard.css';
import '../css/BarangayDashboard.css';

const REPORT_TABS = ['All', 'Pending', 'Validated', 'Rejected'];
const TAB_LABEL = { All: 'All', Pending: 'Awaiting review', Validated: 'Validated', Rejected: 'Rejected' };

// Who reviews a report: the BFP a fire, the DRRMO any other type (floods, landslides)
function reviewerOf(typeName) {
  return isBfpHazard(typeName) ? 'BFP' : 'DRRMO';
}

function GuidanceItem({ item }) {
  const [open, setOpen] = useState(false);
  const type = item.hazard_type_detail?.name || 'General';
  return (
    <li className={`brg-guide ${open ? 'is-open' : ''}`}>
      <button type="button" className="brg-guide-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <HazardIcon type={type} />
        <span className="brg-guide-text">
          <strong>{item.title}</strong>
          <span>{type}{item.timeline_phase ? ` · ${item.timeline_phase} the hazard` : ''}</span>
        </span>
        <Icon name="chevronRight" size={16} className="brg-guide-chevron" />
      </button>
      {open && <p className="brg-guide-body">{item.body}</p>}
    </li>
  );
}

export default function BarangayDashboard() {
  const { user } = useAuth();

  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [guidance, setGuidance] = useState([]);
  const [toast, setToast] = useState(null);

  const [tab, setTab] = useState('All');
  const [search, setSearch] = useState('');

  const refreshReports = useCallback(() => (
    reportsApi.list()
      .then((data) => setReports(Array.isArray(data) ? data : data.results || []))
      .catch(() => setReports([]))
      .finally(() => setLoading(false))
  ), []);

  useEffect(() => {
    refreshReports();
    guidanceApi.list().then((data) => setGuidance((data.results || data).filter((g) => g.is_published !== false).slice(0, 4))).catch(() => setGuidance([]));
  }, [refreshReports]);

  const clearToast = useCallback(() => setToast(null), []);

  function sent(typeName) {
    setTab('All');
    setToast({ id: Date.now(), tone: 'good', message: `Report sent. The ${reviewerOf(typeName)} will review it shortly.` });
    refreshReports();
  }

  const counts = useMemo(() => {
    const c = { All: reports.length, Pending: 0, Validated: 0, Rejected: 0 };
    reports.forEach((r) => { if (c[r.status] !== undefined) c[r.status] += 1; });
    return c;
  }, [reports]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return reports
      .filter((r) => tab === 'All' || r.status === tab)
      .filter((r) => !q || [r.hazard_type_details?.name, r.barangay_details?.name, r.description, r.review_note, r.severity_estimate]
        .some((v) => (v || '').toLowerCase().includes(q)));
  }, [reports, tab, search]);

  const lastReport = reports[0];
  const assignedName = user?.assigned_barangay_name || user?.assigned_barangay?.name || '';

  return (
    <div className="db adm drm brg">
      <PublicNavbar />
      <div className="adm-wrap">
        <header className="adm-header">
          <div>
            <p className="adm-eyebrow">{assignedName ? `Barangay ${assignedName}` : 'Barangay personnel'}</p>
            <h1>Barangay dashboard</h1>
            <p className="adm-lede">
              Report incidents in your barangay and follow their review. The BFP reviews fire reports; the
              DRRMO reviews floods, landslides and the rest.
            </p>
          </div>
          <div className="adm-header-side">
            <Link to="/map" className="adm-btn adm-btn-ghost adm-btn-sm drm-map-link">
              View hazard map <Icon name="arrowRight" size={15} />
            </Link>
          </div>
        </header>

        <div className="adm-metrics">
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-navy"><Icon name="list" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Reports submitted</span>
              <span className="adm-metric-value">{loading ? '—' : counts.All}</span>
              <span className="adm-metric-note">{lastReport ? `Last one ${timeAgo(lastReport.created_at).toLowerCase()}` : 'None yet'}</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-amber"><Icon name="clock" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Awaiting review</span>
              <span className="adm-metric-value">{loading ? '—' : counts.Pending}</span>
              <span className="adm-metric-note">Being checked by the BFP or DRRMO</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-green"><Icon name="check" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Validated</span>
              <span className="adm-metric-value">{loading ? '—' : counts.Validated}</span>
              <span className="adm-metric-note">Confirmed by the BFP or DRRMO</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon brg-metric-red"><Icon name="x" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Rejected</span>
              <span className="adm-metric-value">{loading ? '—' : counts.Rejected}</span>
              <span className="adm-metric-note">{counts.Rejected ? 'See the reviewer\'s reason' : 'None rejected'}</span>
            </div>
          </div>
        </div>

        <div className="brg-grid">
          {/* ---------- Submit form ---------- */}
          <IncidentReportForm
            user={user}
            lede="Fire reports go to the BFP; floods, landslides and other hazards to the DRRMO."
            photoHint="Pictures of what you can see help the BFP or DRRMO judge this faster — a wide shot of how far it reaches and a close one of how bad it is."
            onSent={sent}
          />

          {/* ---------- Your reports + guidance ---------- */}
          <div className="brg-side">
            <section className="adm-card adm-card-flush">
              <div className="drm-section-head">
                <h2>Your reports</h2>
                <p>Track what the BFP or DRRMO decided on each report you sent.</p>
              </div>
              <nav className="adm-tabs drm-status-tabs" role="tablist" aria-label="Report status">
                {REPORT_TABS.map((t) => (
                  <button key={t} type="button" role="tab" aria-selected={tab === t} className={`adm-tab ${tab === t ? 'is-active' : ''}`} onClick={() => setTab(t)}>
                    {TAB_LABEL[t]}
                    <span className="adm-tab-count">{counts[t]}</span>
                  </button>
                ))}
              </nav>
              <div className="adm-toolbar">
                <div className="adm-search drm-search">
                  <Icon name="search" size={16} />
                  <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search your reports…" aria-label="Search your reports" />
                </div>
              </div>

              {loading ? (
                <p className="adm-empty">Loading your reports…</p>
              ) : visible.length === 0 ? (
                <div className="adm-empty">
                  <Icon name={search ? 'search' : 'list'} size={28} />
                  <p>{search ? 'No reports match your search.' : reports.length ? 'No reports in this list.' : 'You haven\'t sent any reports yet.'}</p>
                </div>
              ) : (
                <ul className="drm-list">
                  {visible.map((r) => (
                    <li key={r.id} className="drm-report brg-report">
                      <HazardIcon type={r.hazard_type_details?.name} />
                      <div className="drm-report-body">
                        <div className="drm-report-head">
                          <span className="drm-report-title">
                            {r.hazard_type_details?.name || 'Incident'}
                            <span className="drm-report-place">{r.barangay_details?.name ? ` · ${r.barangay_details.name}` : ''}</span>
                          </span>
                          <StatusTag status={r.status} />
                        </div>
                        <p className="drm-report-desc">{r.description}</p>
                        <ReportPhotos report={r} alt={`Photo you sent with the ${r.hazard_type_details?.name || 'incident'} report`} />
                        <p className="drm-report-meta">
                          <span title={formatDateTime(r.created_at)}>Sent {timeAgo(r.created_at).toLowerCase()}</span>
                          {r.started_at && <span>Started {formatDateTime(r.started_at)}</span>}
                          {placeLabel(r) && <span>{placeLabel(r)}</span>}
                          {r.severity_estimate && <span>Severity: {r.severity_estimate}</span>}
                          {r.reviewed_at && <span>Reviewed {timeAgo(r.reviewed_at).toLowerCase()}</span>}
                        </p>
                        {r.review_note && (
                          <div className={`brg-note ${r.status === 'Rejected' ? 'is-bad' : ''}`}>
                            <strong>{r.reviewed_by_name ? `Note from ${r.reviewed_by_name}` : 'Review note'}</strong>
                            {r.review_note}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="adm-card">
              <div className="adm-card-head">
                <div>
                  <h2>Safety guidance</h2>
                  <p>Latest advice published by the DRRMO.</p>
                </div>
                <Link to="/what-to-do" className="adm-link">All guides <Icon name="arrowRight" size={14} /></Link>
              </div>
              {guidance.length === 0 ? (
                <p className="adm-muted">No guidance published yet.</p>
              ) : (
                <ul className="brg-guides">
                  {guidance.map((g) => <GuidanceItem key={g.id} item={g} />)}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>
      <Toast key={toast?.id} toast={toast} onDone={clearToast} />
    </div>
  );
}