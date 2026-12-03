import { BFP_HAZARDS, handlesHazard, isBfp, isBfpHazard } from './roles';

const bfp = { role: { name: 'BFP_Personnel' } };
const drrmo = { role: 'DRRMO_Officer' };
const barangay = { role: { name: 'Barangay_Personnel' } };

test('the BFP handles fires only', () => {
  expect(BFP_HAZARDS).toEqual(['Fire']);
  expect(isBfpHazard(' fire ')).toBe(true);
  expect(isBfpHazard('Flood')).toBe(false);
  expect(isBfpHazard('Landslide')).toBe(false);
  expect(isBfpHazard(undefined)).toBe(false);
});

test('BFP decides fires, DRRMO floods and landslides', () => {
  expect(['Fire', 'Flood', 'Landslide'].map((t) => handlesHazard(bfp, t))).toEqual([true, false, false]);
  expect(['Fire', 'Flood', 'Landslide'].map((t) => handlesHazard(drrmo, t))).toEqual([false, true, true]);
  expect(handlesHazard(barangay, 'Fire')).toBe(false);
  expect(handlesHazard(null, 'Fire')).toBe(false);
  expect([isBfp(bfp), isBfp(drrmo)]).toEqual([true, false]);
});
