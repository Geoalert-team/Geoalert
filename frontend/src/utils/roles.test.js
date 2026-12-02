import { BFP_HAZARDS, handlesHazard, isBfp, isBfpHazard } from './roles';

const bfp = { role: { name: 'BFP_Personnel' } };
const drrmo = { role: 'DRRMO_Officer' };
const barangay = { role: { name: 'Barangay_Personnel' } };

test('the BFP handles fires and floods', () => {
  expect(BFP_HAZARDS).toEqual(['Fire', 'Flood']);
  expect(isBfpHazard(' flood ')).toBe(true);
  expect(isBfpHazard('Landslide')).toBe(false);
  expect(isBfpHazard(undefined)).toBe(false);
});

test('BFP decides fires and floods, DRRMO only assists on those and decides the rest', () => {
  expect(['Fire', 'Flood', 'Landslide'].map((t) => handlesHazard(bfp, t))).toEqual([true, true, false]);
  expect(['Fire', 'Flood', 'Landslide'].map((t) => handlesHazard(drrmo, t))).toEqual([false, false, true]);
  expect(handlesHazard(barangay, 'Fire')).toBe(false);
  expect(handlesHazard(null, 'Fire')).toBe(false);
  expect([isBfp(bfp), isBfp(drrmo)]).toEqual([true, false]);
});
