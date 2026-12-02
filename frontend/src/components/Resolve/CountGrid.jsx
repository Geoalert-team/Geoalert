import React from 'react';
import { groupTotal } from './fireClose';

// Injured or fatalities by who and sex: responder and civilian rows, male /
// female / total columns, the BFP fire log's Injured (I-N) or Fatalities
// (O-T) block. Closing a fire calls the responders "Firefighter"; resolving
// a flood or landslide, "Responder". Styled with db-bfp- classes from
// Dashboard.css.
export default function CountGrid({ title, groups, form, errors, onChange, idPrefix, responder = 'Firefighter' }) {
  const rows = [[responder, groups.firefighter], ['Civilian', groups.civilian]];
  const error = [...groups.firefighter, ...groups.civilian].map((k) => errors[k]).find(Boolean);
  return (
    <fieldset className="db-bfp-grid">
      <legend>{title}</legend>
      <span />
      <span className="db-bfp-col">Male</span>
      <span className="db-bfp-col">Female</span>
      <span className="db-bfp-col">Total</span>
      {rows.map(([label, [male, female]]) => (
        <React.Fragment key={label}>
          <span className="db-bfp-row">{label}</span>
          {[male, female].map((key, i) => (
            <input
              key={key}
              id={`${idPrefix}-${key}`}
              type="number"
              min="0"
              step="1"
              inputMode="numeric"
              placeholder="—"
              aria-label={`${title}: ${label.toLowerCase()}, ${i ? 'female' : 'male'}`}
              aria-invalid={Boolean(errors[key])}
              value={form[key]}
              onChange={(e) => onChange(key, e.target.value)}
            />
          ))}
          <output className="db-bfp-total" aria-label={`${title}: ${label.toLowerCase()}, total`}>
            {groupTotal(form, [male, female]) === '' ? '—' : groupTotal(form, [male, female])}
          </output>
        </React.Fragment>
      ))}
      {error && <span className="db-bfp-err">{error}</span>}
    </fieldset>
  );
}
