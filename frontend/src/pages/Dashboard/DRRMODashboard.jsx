import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { MODELS_PATH } from '../paths';
import PublicNavbar from '../../components/Navbar/PublicNavbar';
import { hazardsApi } from '../../api/hazardsApi';
import { reportsApi } from '../../api/reportApi';
import { useAuth } from '../../context/AuthContext';
import { Icon, timeAgo } from './admin/adminShared';
import ReportQueue from './ReportQueue';
import ActiveZonesCard from '../../components/Resolve/ActiveZonesCard';
import AwaitingApprovalCard from '../../components/Resolve/AwaitingApprovalCard';
import BarangayLikelihood from '../../components/Forecast/BarangayLikelihood';
import '../css/Dashboard.css';
import '../css/AdminDashboard.css';
import '../css/DRRMODashboard.css';

const typeOf = (r) => r.hazard_type_details?.name || '';

export default function DRRMODashboard() {
  // The DRRMO decides floods and landslides; fires are the BFP's (utils/roles.js)
  const { canHandle } = useAuth();
  const [hazards, setHazards] = useState(null);
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(null);

  const load = useCallback(() => {
    setRefreshing(true);
    return Promise.all([
      reportsApi.list()
        .then((data) => { setReports(Array.isArray(data) ? data : data.results || []); setFailed(false); })
        .catch(() => { setReports([]); setFailed(true); }),
      hazardsApi.list()
        .then(setHazards)
        .catch(() => setHazards({ features: [] })),
    ]).finally(() => {
      setLoading(false);
      setRefreshing(false);
      setUpdatedAt(new Date());
    });
  }, []);

  useEffect(() => { load(); }, [load]);

  // Counts for the stat cards and tabs
  const counts = useMemo(() => {
    const c = { Pending: 0, Validated: 0, Rejected: 0, All: reports.length };
    reports.forEach((r) => { if (c[r.status] !== undefined) c[r.status] += 1; });
    return c;
  }, [reports]);

  // Pending reports the DRRMO decides, and those waiting on the BFP
  const pending = useMemo(
    () => reports.filter((r) => r.status === 'Pending' && canHandle(typeOf(r))),
    [reports, canHandle],
  );
  const withBfp = counts.Pending - pending.length;

  // Replaces the old "People affected" total. The report form no longer
  // collects casualty counts, so that figure could only ever read zero — and
  // a dashboard saying nobody is affected during a flood is worse than no
  // figure at all. How many barangays have a hazard on the map is the honest
  // measure of spread. (It used to count pending reports' barangays, which
  // read 0 while a validated fire was live.)
  const barangaysAffected = useMemo(
    () => new Set((hazards?.features || []).map((f) => f.properties?.barangay_name).filter(Boolean)).size,
    [hazards],
  );

  const oldestPending = pending.reduce((old, r) => (!old || new Date(r.created_at) < new Date(old) ? r.created_at : old), null);
  const activeHazards = hazards?.features?.length;

  return (
    <div className="db adm drm">
      <PublicNavbar />
      <div className="adm-wrap">
        <header className="adm-header">
          <div>
            <p className="adm-eyebrow">Disaster Risk Reduction and Management Office</p>
            <h1>DRRMO dashboard</h1>
            <p className="adm-lede">
              Every incident report and active hazard zone. You validate or reject flood and landslide reports and
              close those hazards. Fire reports are the BFP's: you follow them and give the second approval on an
              Extreme alert.
            </p>
          </div>
          <div className="adm-header-side">
            <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={load} disabled={refreshing} title="Refresh data">
              <Icon name="refresh" size={15} className={refreshing ? 'adm-spin' : ''} />
              {updatedAt ? `Updated ${updatedAt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}` : 'Refresh'}
            </button>
            <Link to="/map" className="adm-btn adm-btn-primary adm-btn-sm drm-map-link">
              Open hazard map <Icon name="arrowRight" size={15} />
            </Link>
          </div>
        </header>

        <div className="adm-metrics">
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-amber"><Icon name="clock" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Awaiting your review</span>
              <span className="adm-metric-value">{loading ? '—' : pending.length}</span>
              <span className="adm-metric-note">
                {pending.length ? `Oldest waiting ${timeAgo(oldestPending).toLowerCase()}` : 'All caught up'}
                {withBfp > 0 ? ` · ${withBfp} fire${withBfp === 1 ? '' : 's'} with the BFP` : ''}
              </span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-navy"><Icon name="alert" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Active hazard zones</span>
              <span className="adm-metric-value">{activeHazards ?? '—'}</span>
              <span className="adm-metric-note">Shown on the public map</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-blue"><Icon name="building" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Barangays affected</span>
              <span className="adm-metric-value">{hazards ? barangaysAffected : '—'}</span>
              <span className="adm-metric-note">With an active hazard</span>
            </div>
          </div>
          <div className="adm-metric">
            <span className="adm-metric-icon adm-metric-green"><Icon name="check" size={20} /></span>
            <div className="adm-metric-text">
              <span className="adm-metric-label">Validated reports</span>
              <span className="adm-metric-value">{loading ? '—' : counts.Validated}</span>
              <span className="adm-metric-note">{counts.Rejected} rejected</span>
            </div>
          </div>
        </div>

        <AwaitingApprovalCard onChanged={load} />

        {/* What needs a decision first: reports, then live zones, then the outlook */}
        <ReportQueue
          reports={reports}
          loading={loading}
          failed={failed}
          onChanged={load}
          lede="From barangay and BFP personnel. You validate or reject flood and landslide reports; fire reports are listed so you can follow them, and the BFP decides them."
          canDecide={(r) => canHandle(typeOf(r))}
          otherNote={() => 'With the BFP, which decides it.'}
        />

        <ActiveZonesCard onResolved={load} />

        {/* What the hazard models say is coming, so the office can prepare ahead */}
        <section className="adm-card">
          <div className="drm-section-head">
            <div>
              <h2>Likely fires</h2>
              <p>
                Barangays the fire model rates most likely to have a fire: next month to start, or pick a
                month, a month and year, or a date. Flood and landslide susceptibility is on the map.{' '}
                <Link to={MODELS_PATH}>How the prediction models work</Link>
              </p>
            </div>
          </div>
          <BarangayLikelihood compact limit={5} />
        </section>
      </div>
    </div>
  );
}