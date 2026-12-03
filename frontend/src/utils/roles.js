// Who does what with incident reports. Barangay personnel file reports of
// any type. The BFP files, decides and closes fire reports, and nothing else.
// DRRMO officers decide and close floods, landslides and every other type,
// and don't file reports; on a fire they follow it and give the second
// approval on an Extreme alert. Admins process what DRRMO officers do. The
// same rule is in backend/utils/permissions.py, which is what actually
// decides: this only keeps buttons off screens where they would fail.

export const BFP_HAZARDS = ['Fire'];

const OFFICERS = ['DRRMO_Officer', 'System_Admin'];

export function roleOf(user) {
  return user?.role?.name || user?.role || null;
}

export function isBfp(user) {
  return roleOf(user) === 'BFP_Personnel';
}

/** Whether a hazard type name is one the BFP handles (a fire). */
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
