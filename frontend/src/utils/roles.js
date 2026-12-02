// Who processes which hazard. The BFP decides fire and flood reports and
// closes or withdraws those hazards; on those two the DRRMO only assists (it
// sees them and gives the second approval on an Extreme alert). DRRMO
// officers and admins process every other type, such as landslides. Anyone
// on staff may file a report of any type. The same rule is in
// backend/utils/permissions.py, which is what actually decides: this only
// keeps buttons off screens where they would fail.

export const BFP_HAZARDS = ['Fire', 'Flood'];

const OFFICERS = ['DRRMO_Officer', 'System_Admin'];

export function roleOf(user) {
  return user?.role?.name || user?.role || null;
}

export function isBfp(user) {
  return roleOf(user) === 'BFP_Personnel';
}

/** Whether a fire, flood or other hazard type name is one the BFP handles. */
export function isBfpHazard(type) {
  const key = (type || '').trim().toLowerCase();
  return BFP_HAZARDS.some((t) => t.toLowerCase() === key);
}

/** Whether this account decides a report, or closes a hazard, of this type. */
export function handlesHazard(user, type) {
  const role = roleOf(user);
  if (role === 'BFP_Personnel') return isBfpHazard(type);
  return OFFICERS.includes(role) && !isBfpHazard(type);
}
