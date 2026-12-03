import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { barangaysApi } from '../../api/barangaysApi';
import { reportsApi } from '../../api/reportApi';
import { hazardsApi } from '../../api/hazardsApi';
import { Icon, fieldErrors } from './admin/adminShared';
import { HazardIcon } from './reportShared';
import PurokPreviewMap from '../../components/Map/PurokPreviewMap';
import { puroksOf } from '../../components/Map/purokStyle';
import {
  MAX_PUROKS, areaFields, hazardNoun, hazardSwitchErrors, isFireType, localNow, purokOptions,
  purokPins, reportPayload, validateReport, withBarangay, withHazardType,
} from './fireReport';

// The incident report form, moved here from BarangayDashboard.jsx so the BFP
// dashboard files reports with the same one. Styles are the barangay
// dashboard's (css/BarangayDashboard.css, brg- classes).

export const BARANGAY_POSITIONS = [
  'Punong Barangay',
  'Barangay Kagawad',
  'Barangay Secretary',
  'Barangay Treasurer',
  'SK Chairperson',
  'BDRRM Officer',
  'Barangay Tanod',
  'Barangay Health Worker',
];

export const BARANGAY_OFFICES = [
  'Office of the Punong Barangay',
  'Barangay Council',
  'BDRRM Committee',
  'Barangay Peacekeeping Action Team',
  'Barangay Health Center',
  'Sangguniang Kabataan',
];

// The BFP's ranks (RA 11589) and the units of a city fire station
export const BFP_POSITIONS = [
  'Fire Officer I',
  'Fire Officer II',
  'Fire Officer III',
  'Senior Fire Officer I',
  'Senior Fire Officer II',
  'Senior Fire Officer III',
  'Senior Fire Officer IV',
  'Fire Inspector',
  'Fire Senior Inspector',
  'Fire Chief Inspector',
  'City Fire Marshal',
];

export const BFP_OFFICES = [
  'Talisay City Fire Station',
  'Fire Sub-Station',
  'Fire Safety Enforcement Section',
  'Operations Section',
  'Special Rescue Unit',
  'Emergency Medical Services',
];

// A saved value outside the list (e.g. an older free-text entry) stays selectable
function withCurrent(options, current) {
  return current && !options.includes(current) ? [current, ...options] : options;
}

// Matches MAX_PHOTO_BYTES in apps/reports/serializers.py. Checked here as
// well so a 12 MB photo is refused before it is pushed up a barangay's
// connection, not after.
const MAX_PHOTO_MB = 5;

// Matches MAX_PHOTOS_PER_REPORT in apps/reports/serializers.py
const MAX_PHOTOS = 5;

/**
 * The barangay this account is assigned to, as a string id or ''.
 *
 * Two serializers return this field in two shapes: the signed-in user comes
 * from UserSerializer, where assigned_barangay is a plain id, while the
 * admin user list nests an object. Reading `.id` off the number gave
 * undefined, which left the form's barangay empty while the UI still treated
 * the account as assigned — the field locked itself to a barangay it could
 * not name and the form refused to submit, with no dropdown to escape with.
 * Accepting both shapes means neither serializer can break this again.
 */
export function assignedBarangayId(user) {
  const value = user?.assigned_barangay;
  if (value === null || value === undefined || value === '') return '';
  return String(value?.id ?? value);
}

function emptyForm(user) {
  return {
    barangay: assignedBarangayId(user),
    hazard_type: '',
    description: '',
    position: user?.position || '',
    agency: '',
    // When it started (and whether the reporter changed it), and the ids of
    // the puroks it is in, which is where the report is placed
    started_at: localNow(),
    started_at_edited: false,
    puroks: [],
  };
}

/**
 * Props:
 *   user           the signed-in account; its assigned barangay, if any,
 *                  is locked in, otherwise the reporter picks one
 *   types          hazard type names offered, e.g. the BFP's ['Fire'] (one
 *                  is chosen already); left out, every type
 *   positions, offices   the choices for "Your details"
 *   lede, submitLabel, photoHint   the words around the form
 *   onSent(typeName)     after a report is saved, with its hazard type's name
 */
export default function IncidentReportForm({
  user, types = null, positions = BARANGAY_POSITIONS, offices = BARANGAY_OFFICES,
  lede, submitLabel = 'Send report', photoHint, onSent,
}) {
  const assignedId = assignedBarangayId(user);
  const [barangays, setBarangays] = useState([]);
  const [hazardTypes, setHazardTypes] = useState([]);

  const [form, setForm] = useState(() => emptyForm(user));
  // Each entry is { file, preview, key }. preview is an object URL and has
  // to be revoked by hand, or every pick leaks the image for as long as the
  // page stays open.
  const [photos, setPhotos] = useState([]);
  const fileInput = useRef(null);
  const [errors, setErrors] = useState({});
  // Barangay outlines by id, so the pin map can centre on the right one
  const [barangayShapes, setBarangayShapes] = useState(new Map());
  // Purok outlines, so a report can name its puroks
  const [purokGeo, setPurokGeo] = useState(null);
  // 'loading' | 'ready' | 'failed': a report can't name its puroks
  // without the list, so a failed load says so and offers to try again
  const [purokStatus, setPurokStatus] = useState('loading');
  const loadPuroks = useCallback(() => {
    setPurokStatus('loading');
    barangaysApi.puroks()
      .then((geo) => { setPurokGeo(geo); setPurokStatus('ready'); })
      .catch(() => { setPurokGeo(null); setPurokStatus('failed'); });
  }, []);
  const [busy, setBusy] = useState(false);

  const typesKey = types ? types.map((t) => t.toLowerCase()).join(',') : '';

  useEffect(() => {
    barangaysApi.list()
      .then((geo) => {
        setBarangayShapes(new Map((geo?.features || []).map((f) => [String(f.id ?? f.properties?.id), f])));
        const list = (geo?.features || [])
          // The GeoJSON id sits on the feature itself, not inside properties
          .map((f) => ({
            id: f.id ?? f.properties?.id,
            name: f.properties?.name,
            // Shown on the form as the report's region, province and city
            municipality: f.properties?.municipality,
            province: f.properties?.province,
            region: f.properties?.region,
          }))
          .filter((b) => b.id != null && b.name)
          .sort((a, b) => a.name.localeCompare(b.name));
        setBarangays(list);
      })
      .catch(() => setBarangays([]));
    loadPuroks();
    hazardsApi.types()
      .then((data) => {
        const all = data.results || data;
        setHazardTypes(typesKey ? all.filter((t) => typesKey.split(',').includes((t.name || '').toLowerCase())) : all);
      })
      .catch(() => setHazardTypes([]));
  }, [loadPuroks, typesKey]);

  // The signed-in user may arrive after the first render
  useEffect(() => {
    if (!user) return;
    setForm((f) => ({
      ...f,
      barangay: f.barangay || assignedBarangayId(user),
      position: f.position || user.position || '',
    }));
  }, [user]);

  // A form offering one type (the BFP's, fires) has it chosen already,
  // also again after a report is sent and the form starts over
  useEffect(() => {
    if (hazardTypes.length === 1 && !form.hazard_type) {
      setForm((f) => withHazardType(f, String(hazardTypes[0].id)));
    }
  }, [hazardTypes, form.hazard_type]);

  function set(field, value) {
    setForm((f) => ({ ...f, [field]: value }));
    if (errors[field] || errors.form) setErrors((e) => ({ ...e, [field]: undefined, form: undefined }));
  }

  // Release every preview if the page is left mid-report. The ref keeps the
  // current list without making this effect re-run on each pick, which would
  // revoke the URLs of images still on screen.
  const photosRef = useRef(photos);
  photosRef.current = photos;
  useEffect(() => () => {
    photosRef.current.forEach((p) => URL.revokeObjectURL(p.preview));
  }, []);

  function clearPhotos() {
    photos.forEach((p) => URL.revokeObjectURL(p.preview));
    setPhotos([]);
    if (fileInput.current) fileInput.current.value = '';
    setErrors((e) => ({ ...e, photos: undefined }));
  }

  function removePhoto(key) {
    setPhotos((list) => {
      const gone = list.find((p) => p.key === key);
      if (gone) URL.revokeObjectURL(gone.preview);
      return list.filter((p) => p.key !== key);
    });
    setErrors((e) => ({ ...e, photos: undefined }));
  }

  function addPhotos(fileList) {
    const picked = Array.from(fileList || []);
    // Clearing the input matters: without it, choosing the same file again
    // fires no change event and the photo silently does not come back.
    if (fileInput.current) fileInput.current.value = '';
    if (picked.length === 0) return;

    const problems = [];
    const accepted = [];

    for (const file of picked) {
      if (!file.type.startsWith('image/')) {
        problems.push(`${file.name} is not a photo.`);
      } else if (file.size > MAX_PHOTO_MB * 1024 * 1024) {
        problems.push(`${file.name} is ${(file.size / 1024 / 1024).toFixed(1)} MB.`);
      } else {
        accepted.push(file);
      }
    }

    setPhotos((list) => {
      const room = MAX_PHOTOS - list.length;
      if (accepted.length > room) {
        problems.push(`Only ${MAX_PHOTOS} photos can be attached to one report.`);
      }
      const added = accepted.slice(0, Math.max(0, room)).map((file) => ({
        file,
        preview: URL.createObjectURL(file),
        // Date.now() alone collides when several files are added at once
        key: `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`,
      }));
      return [...list, ...added];
    });

    setErrors((e) => ({
      ...e,
      photos: problems.length
        ? `${problems.join(' ')} Photos must be JPG or PNG, each under ${MAX_PHOTO_MB} MB.`
        : undefined,
      form: undefined,
    }));
  }

  // Every report asks when and where (the BFP log's columns A-F), and is
  // placed at its puroks: the map only shows them, it takes no pin.
  const fire = isFireType(hazardTypes, form.hazard_type);
  const noun = hazardNoun(hazardTypes, form.hazard_type);
  const barangayPuroks = useMemo(() => puroksOf(purokGeo, form.barangay), [purokGeo, form.barangay]);
  const hasPuroks = Boolean(barangayPuroks?.features.length);
  const purokChoices = useMemo(
    () => purokOptions(purokGeo, form.barangay, form.puroks),
    [purokGeo, form.barangay, form.puroks],
  );
  const chosenPuroks = useMemo(() => {
    const byId = new Map((barangayPuroks?.features || []).map((f) => [String(f.id), f]));
    return form.puroks.map((id) => byId.get(id)).filter(Boolean);
  }, [barangayPuroks, form.puroks]);

  function validate() {
    return validateReport(form, { noun, hasPuroks, purokStatus });
  }

  function chooseHazard(id) {
    setForm((f) => withHazardType(f, id));
    setErrors((e) => ({ ...hazardSwitchErrors(e), hazard_type: undefined, form: undefined }));
  }

  function chooseBarangay(id) {
    setForm((f) => withBarangay(f, id));
    setErrors((e) => ({ ...e, barangay: undefined, puroks: undefined, form: undefined }));
  }

  function setStartedAt(value) {
    setForm((f) => ({ ...f, started_at: value, started_at_edited: true }));
    if (errors.started_at || errors.form) setErrors((e) => ({ ...e, started_at: undefined, form: undefined }));
  }

  function addPurok(id) {
    if (!id) return;
    setForm((f) => (f.puroks.includes(id) || f.puroks.length >= MAX_PUROKS ? f : { ...f, puroks: [...f.puroks, id] }));
    if (errors.puroks || errors.form) setErrors((e) => ({ ...e, puroks: undefined, form: undefined }));
  }

  function removePurok(id) {
    setForm((f) => ({ ...f, puroks: f.puroks.filter((p) => p !== id) }));
  }

  async function submit(e) {
    e.preventDefault();
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) return;

    const typeName = hazardTypes.find((t) => String(t.id) === String(form.hazard_type))?.name || '';
    setBusy(true);
    try {
      await reportsApi.submit({ ...reportPayload(form), photos: photos.map((p) => p.file) });
      setForm({ ...emptyForm(user), position: form.position, agency: form.agency });
      clearPhotos();
      setErrors({});
      onSent?.(typeName);
    } catch (err) {
      setErrors(fieldErrors(err));
    } finally {
      setBusy(false);
    }
  }

  // The name from the API, or looked up in the list the form already loaded
  // if an older backend is serving this build.
  const assignedName = user?.assigned_barangay_name
    || user?.assigned_barangay?.name
    || barangays.find((b) => String(b.id) === assignedId)?.name
    || '';
  const barangayName = assignedName
    || barangays.find((b) => String(b.id) === String(form.barangay))?.name;
  // The report's barangay, for its region, province and city
  const reportBarangay = barangays.find((b) => String(b.id) === String(assignedId || form.barangay));
  // The position an admin set on the account: filled in, not chosen (the
  // server records it whatever the form sends)
  const accountPosition = (user?.position || '').trim();

  return (
    <form className="adm-card brg-form" onSubmit={submit} noValidate>
      <div className="adm-card-head">
        <div>
          <h2>Submit an incident report</h2>
          <p>{lede || 'Tell the responders what is happening.'} Fields marked * are required.</p>
        </div>
      </div>

      {errors.form && <div className="adm-alert" role="alert"><Icon name="info" size={16} />{errors.form}</div>}

      <div className="brg-step">
        <h3><span className="adm-step">1</span>Where and what</h3>
        <div className={`adm-field ${errors.barangay ? 'has-error' : ''}`}>
          <label htmlFor="brg-barangay">Barangay<span className="adm-req">*</span></label>
          {assignedId && assignedName ? (
            <div className="brg-locked">
              <Icon name="building" size={16} />
              <span><strong>{assignedName}</strong> · your assigned barangay</span>
            </div>
          ) : (
            <select id="brg-barangay" value={form.barangay} onChange={(e) => chooseBarangay(e.target.value)}>
              <option value="">{barangays.length ? 'Select a barangay' : 'Loading barangays…'}</option>
              {barangays.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          {errors.barangay && <p className="adm-field-error">{errors.barangay}</p>}
        </div>

        {/* The BFP fire log's region, province and city columns. Set
            by the barangay, so they are shown, not asked. */}
        {reportBarangay && (
          <dl className="brg-area">
            {areaFields(reportBarangay).map((f) => (
              <div key={f.key} className="adm-field">
                <dt>{f.label}</dt>
                <dd className="brg-locked"><strong>{f.value || '—'}</strong></dd>
              </div>
            ))}
          </dl>
        )}

        <div className={`adm-field ${errors.hazard_type ? 'has-error' : ''}`}>
          <label>Type of hazard<span className="adm-req">*</span></label>
          <div className="brg-choice-row" role="radiogroup" aria-label="Type of hazard">
            {hazardTypes.length === 0 && <span className="adm-muted">Loading hazard types…</span>}
            {hazardTypes.map((t) => {
              const checked = String(form.hazard_type) === String(t.id);
              return (
                <label key={t.id} className={`brg-choice ${checked ? 'is-checked' : ''}`}>
                  <input type="radio" name="hazard_type" value={t.id} checked={checked} onChange={() => chooseHazard(String(t.id))} />
                  <HazardIcon type={t.name} size="sm" />
                  {t.name}
                </label>
              );
            })}
          </div>
          {errors.hazard_type && <p className="adm-field-error">{errors.hazard_type}</p>}
        </div>

        <div className={`adm-field ${errors.started_at ? 'has-error' : ''}`}>
          <label htmlFor="brg-started">When it started<span className="adm-req">*</span></label>
          <input
            id="brg-started"
            type="datetime-local"
            value={form.started_at}
            max={localNow()}
            onChange={(e) => setStartedAt(e.target.value)}
          />
          {errors.started_at && <p className="adm-field-error">{errors.started_at}</p>}
        </div>

        <div className={`adm-field ${errors.puroks ? 'has-error' : ''}`}>
          <label htmlFor="brg-purok-add">
            Purok / Sitio
            {hasPuroks || purokStatus !== 'ready'
              ? <span className="adm-req">*</span>
              : <span className="brg-optional">optional</span>}
          </label>
          {chosenPuroks.length > 0 && (
            <div className="db-chips brg-purok-chips">
              {chosenPuroks.map((f) => (
                <span key={f.id} className="db-chip brg-purok-chip">
                  {f.properties?.name}
                  <button
                    type="button"
                    onClick={() => removePurok(String(f.id))}
                    aria-label={`Remove ${f.properties?.name}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {purokStatus === 'loading' && <p className="adm-muted">Loading the puroks…</p>}
          {purokStatus === 'failed' && (
            <div className="adm-alert" role="alert">
              <Icon name="info" size={16} />
              The purok list didn&apos;t load.
              <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={loadPuroks}>Try again</button>
            </div>
          )}
          {purokStatus === 'ready' && hasPuroks && (
            <select
              id="brg-purok-add"
              value=""
              onChange={(e) => addPurok(e.target.value)}
              disabled={form.puroks.length >= MAX_PUROKS || purokChoices.length === 0}
            >
              <option value="">
                {form.puroks.length >= MAX_PUROKS
                  ? `Up to ${MAX_PUROKS} puroks`
                  : form.puroks.length ? '+ Add another purok' : 'Choose the purok or sitio'}
              </option>
              {purokChoices.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          )}
          {errors.puroks && <p className="adm-field-error">{errors.puroks}</p>}
        </div>

        <div className="adm-field">
          <label>Where exactly</label>
          <PurokPreviewMap
            barangay={barangayShapes.get(String(form.barangay)) || null}
            puroks={chosenPuroks}
            pins={purokPins(purokGeo, form.puroks)}
          />
        </div>
      </div>

      <div className="brg-step">
        <h3><span className="adm-step">2</span>What are you seeing?</h3>
        <div className={`adm-field ${errors.description ? 'has-error' : ''}`}>
          <label htmlFor="brg-desc">Description<span className="adm-req">*</span></label>
          <textarea
            id="brg-desc"
            rows={4}
            maxLength={1000}
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
            placeholder={fire
              ? 'What is burning, how big it is, whether it is spreading, and what help is needed.'
              : 'What happened, how far it reaches, how bad it looks, and what help is needed.'}
          />
          <div className="brg-desc-foot">
            {errors.description ? <p className="adm-field-error">{errors.description}</p> : <span />}
            <span className="brg-count">{form.description.length}/1000</span>
          </div>
        </div>

        {/* capture="environment" opens the rear camera straight away on
            a phone, which is how most of these will be taken. On a
            laptop it is ignored and this is an ordinary file picker. */}
        <div className={`adm-field ${errors.photos ? 'has-error' : ''}`}>
          <label htmlFor="brg-photo">
            Photos <span className="brg-optional">optional</span>
            {photos.length > 0 && (
              <span className="brg-photo-count">{photos.length} of {MAX_PHOTOS}</span>
            )}
          </label>

          {photos.length > 0 && (
            <ul className="brg-photo-grid">
              {photos.map((p) => (
                <li key={p.key} className="brg-photo-thumb">
                  <img src={p.preview} alt={`Attached: ${p.file.name}`} />
                  <button
                    type="button"
                    className="brg-photo-remove"
                    onClick={() => removePhoto(p.key)}
                    title={`Remove ${p.file.name}`}
                    aria-label={`Remove ${p.file.name}`}
                  >
                    <Icon name="x" size={14} strokeWidth={3} />
                  </button>
                  <span className="brg-photo-size">
                    {(p.file.size / 1024 / 1024).toFixed(1)} MB
                  </span>
                </li>
              ))}
            </ul>
          )}

          {photos.length < MAX_PHOTOS && (
            <label className="brg-photo-drop" htmlFor="brg-photo">
              <Icon name="camera" size={22} />
              <span>
                <strong>{photos.length ? 'Add another photo' : 'Add photos'}</strong>
                <small>JPG or PNG, up to {MAX_PHOTO_MB} MB each</small>
              </span>
            </label>
          )}

          <input
            id="brg-photo"
            ref={fileInput}
            type="file"
            accept="image/*"
            capture="environment"
            multiple
            className="brg-photo-input"
            onChange={(e) => addPhotos(e.target.files)}
          />
          {errors.photos
            ? <p className="adm-field-error">{errors.photos}</p>
            : (
              <p className="adm-hint">
                {photoHint || 'Pictures of what you can see help the responders judge this faster — a wide shot of how far it reaches and a close one of how bad it is.'}
              </p>
            )}
        </div>
      </div>

      <div className="brg-step">
        <h3><span className="adm-step">3</span>Your details</h3>
        <div className="adm-form-grid adm-grid-2">
          <div className="adm-field">
            <label htmlFor={accountPosition ? undefined : 'brg-position'}>Position</label>
            {accountPosition ? (
              <div className="brg-locked">
                <Icon name="user" size={16} />
                <span><strong>{accountPosition}</strong> · from your account</span>
              </div>
            ) : (
              <select id="brg-position" value={form.position} onChange={(e) => set('position', e.target.value)}>
                <option value="">Select a position</option>
                {withCurrent(positions, form.position).map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
          </div>
          <div className="adm-field">
            <label htmlFor="brg-agency">Office or agency</label>
            <select id="brg-agency" value={form.agency} onChange={(e) => set('agency', e.target.value)}>
              <option value="">Select an office</option>
              {withCurrent(offices, form.agency).map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          </div>
        </div>
        <p className="adm-field-hint">Sent as {user?.full_name || 'you'}{barangayName ? ` for Barangay ${barangayName}` : ''}.</p>
      </div>

      <div className="brg-submit">
        <button type="submit" className="adm-btn adm-btn-primary" disabled={busy}>
          <Icon name="arrowRight" size={16} />
          {busy ? 'Sending…' : submitLabel}
        </button>
      </div>
    </form>
  );
}
