// What resolving a flood or landslide asks, checks and sends. The flood and
// landslide log's sub category (from its list for the hazard type) and cause
// or weather system; injured and fatalities by responder and civilian, male
// and female, the estimated damage and affected structures, as a fire is
// closed with; families and persons affected; and what happened. The server
// checks the same rules with the same words (apps/history/flood_landslide.py
// close_fields).
//
// Blank means not counted, never 0: a count nobody has yet stays null in the
// record, so an uncounted flood doesn't read as one nobody was hurt in.

import { COUNT_FIELDS } from './fireClose';

// Families and persons affected, asked of a flood or landslide only
export const AFFECTED = [
  { key: 'families_affected', label: 'Families affected' },
  { key: 'persons_affected', label: 'Persons affected' },
];

// The flood and landslide log's own totals, as an imported record has them.
// A record resolved here has the injured and dead by sex instead.
export const COUNTS = [
  { key: 'injured', label: 'Injured' },
  { key: 'fatalities', label: 'Fatalities' },
  ...AFFECTED,
];
export const CAUSE_MAX = 200;

const WHOLE_FIELDS = [...COUNT_FIELDS, 'structures_affected', ...AFFECTED.map(({ key }) => key)];
const WHOLE = /^\d+$/;
const blank = (v) => v === null || v === undefined || String(v).trim() === '';
const pesos = (v) => Number(String(v).replace(/,/g, '').trim());
// As the server reads text: runs of spaces are one space
const squeeze = (v) => String(v || '').replace(/\s+/g, ' ').trim();

export function emptyEventFigures() {
  return {
    hazard_subcategory: '', cause: '', summary: '', damage_cost: '',
    ...Object.fromEntries(WHOLE_FIELDS.map((key) => [key, ''])),
  };
}

// The log's sub categories for this hazard type (its name), or [] for a type
// it has no list for, which is then not asked for one
export function subcategoriesFor(options, hazardType) {
  const lists = options?.subcategories || {};
  const name = Object.keys(lists).find((k) => k.toLowerCase() === String(hazardType || '').toLowerCase());
  return name ? lists[name] : [];
}

export function eventFiguresErrors(form, choices) {
  const e = {};
  if (choices.length && !choices.includes(form.hazard_subcategory)) e.hazard_subcategory = 'Choose the sub category.';
  if (squeeze(form.cause).length > CAUSE_MAX) e.cause = `Keep the cause under ${CAUSE_MAX} characters.`;
  WHOLE_FIELDS.forEach((key) => {
    if (!blank(form[key]) && !WHOLE.test(String(form[key]).trim())) e[key] = 'Enter a whole number, 0 or more.';
  });
  if (!blank(form.damage_cost)) {
    const amount = pesos(form.damage_cost);
    if (!Number.isFinite(amount) || amount < 0) e.damage_cost = 'Enter an amount in pesos, 0 or more.';
  }
  return e;
}

// What hazardsApi.update is given to resolve the zone
export function eventFiguresPayload(form) {
  const count = (v) => (blank(v) ? null : Number(String(v).trim()));
  return {
    status: 'Resolved',
    hazard_subcategory: form.hazard_subcategory,
    cause: squeeze(form.cause),
    ...Object.fromEntries(WHOLE_FIELDS.map((key) => [key, count(form[key])])),
    damage_cost: blank(form.damage_cost) ? null : pesos(form.damage_cost),
    summary: form.summary.trim(),
  };
}
