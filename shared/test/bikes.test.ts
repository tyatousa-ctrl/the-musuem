import { describe, expect, it } from 'vitest';
import { BIKE, bikeSpeedStep, consolePos, dockSlots, initialFleet, nearestFreeSlot, slotsOf } from '../src/rules/bikes.js';
import { DOCKS, LOOP_CHECKPOINTS, LOOP_LENGTH } from '../src/park/index.js';

const ride = (kind: 'classic' | 'ebike', slope: number, secs: number, effort = 1) => {
  let v = 0;
  for (let t = 0; t < secs; t += 0.05) v = bikeSpeedStep(kind, v, effort, 0, slope, 0.05);
  return v;
};

describe('Citi Bike docks', () => {
  it('has the real stations around the park plus one at the Met', () => {
    expect(DOCKS.length).toBeGreaterThan(10);
    expect(DOCKS.some((d) => d.id === 'met')).toBe(true);
  });

  it('gives every dock one slot per capacity, a slot spacing apart', () => {
    for (const d of DOCKS) {
      const s = dockSlots(d);
      expect(s.length).toBe(Math.max(1, d.cap));
      if (s.length > 1) expect(Math.hypot(s[1].x - s[0].x, s[1].z - s[0].z)).toBeCloseTo(BIKE.slotSpacing, 5);
    }
  });

  it('starts part full, with e-bikes in the mix and room to return', () => {
    const fleet = initialFleet();
    expect(fleet.length).toBeGreaterThan(50);
    expect(fleet.some((b) => b.kind === 'ebike')).toBe(true);
    expect(fleet.some((b) => b.kind === 'classic')).toBe(true);
    for (const d of DOCKS) {
      const here = fleet.filter((b) => b.dockId === d.id);
      expect(here.length).toBeLessThanOrEqual(dockSlots(d).length);
      expect(new Set(here.map((b) => b.slot)).size).toBe(here.length); // one bike per slot
    }
  });

  it('puts the Met dock on the park-side sidewalk, facing the kerb', () => {
    const s = slotsOf('met');
    expect(s.length).toBeGreaterThan(0);
    for (const slot of s) {
      expect(slot.x).toBeGreaterThan(56);
      expect(slot.x).toBeLessThan(61);
      const [cx] = consolePos(slot);
      expect(cx).toBeGreaterThan(slot.x); // console is toward the street
    }
  });

  it('finds the nearest empty slot within reach only', () => {
    const s = slotsOf('met');
    const taken = (_: string, i: number) => i === 0;
    expect(nearestFreeSlot(s[0].x, s[0].z, taken)?.index).toBe(1);
    expect(nearestFreeSlot(s[0].x + 20, s[0].z, taken)).toBeNull();
  });
});

describe('riding', () => {
  it('a classic tops out near 15 mph on the flat; the e-bike goes faster', () => {
    const classic = ride('classic', 0, 40), ebike = ride('ebike', 0, 40);
    expect(classic).toBeGreaterThan(5);
    expect(classic).toBeLessThan(7.2);
    expect(ebike).toBeGreaterThan(classic);
  });

  it('hills slow you down, more on a classic', () => {
    expect(ride('classic', 0.06, 40)).toBeLessThan(ride('classic', 0, 40));
    expect(ride('ebike', 0.06, 40)).toBeGreaterThan(ride('classic', 0.06, 40));
  });

  it('coasting downhill speeds up, braking stops you', () => {
    expect(ride('classic', -0.06, 10, 0)).toBeGreaterThan(2);
    let v = 6;
    for (let t = 0; t < 3; t += 0.05) v = bikeSpeedStep('classic', v, 0, 1, 0, 0.05);
    expect(v).toBe(0);
  });
});

describe('the loop', () => {
  it('is about 6.1 miles with checkpoints all the way round', () => {
    expect(LOOP_LENGTH / 1609.34).toBeGreaterThan(5.8);
    expect(LOOP_LENGTH / 1609.34).toBeLessThan(6.6);
    expect(LOOP_CHECKPOINTS.length).toBeGreaterThan(20);
  });
});
