import test from 'node:test';
import assert from 'node:assert/strict';
import { ribbonCbm, cartonCbm, standardShelfCbm as capacity, rollsPerCarton } from '../utils/ribbonStorage.js';
import { organizePair } from '../utils/organizeStockPlanner.js';
import { computeFillPercent, checkManualCapacity } from '../utils/slotOccupancy.js';

const roll = (size, key = 'satin', packingUnit = '100yd Roll') =>
  ribbonCbm({ size, packingUnit }, { productType: 'Ribbon', key });
const shelf = (label, counts) => {
  const items = Object.entries(counts).map(([size, quantity]) => ({
    quantity, productId: size, sku: size, unitCbm: roll(size), color: size,
  }));
  return { _id: label, label, store: 'AE1', unit: label[0], position: 1, cbm: capacity,
    occupied: items.reduce((n, i) => n + i.quantity * i.unitCbm, 0), items };
};
const pair = (from, to) => organizePair([shelf('A1', from), shelf('B1', to)], 'A1', 'B1');

test('actual cartons, supported profiles and whole-roll boundaries', () => {
  assert.ok(Math.abs(cartonCbm - 39.5 * 20.7 * 20.2 / 1e6) < 1e-15);
  for (const [size, limit] of Object.entries({ '1 inch':70, '3/4 inch':86, '1/2 inch':113 })) {
    assert.equal(roll(size), roll(size, 'grosgrain'));
    assert.equal(computeFillPercent(capacity, roll(size) * rollsPerCarton[size] * 6), 100);
    assert.equal(pair({ [size]:1 }, { [size]:limit - 1 }).steps[0].projectedFill, 90);
    assert.equal(pair({ [size]:1 }, { [size]:limit }), null);
  }
  assert.equal(roll('1 inch', 'satin', '150yd Bundle'), null);
  assert.equal(roll('1 inch', 'other'), null);
  assert.equal(roll('2 inch'), null);
});

test('mixed placements compare the unrounded total before formatting', () => {
  const to = { '1 inch':26, '3/4 inch':16, '1/2 inch':42 };
  assert.ok(pair({ '1 inch':5 }, to));
  assert.equal(pair({ '1 inch':6 }, to), null);
  assert.equal(pair({ '1 inch':28 }, { '3/4 inch':52 }), null);
});

test('a manual overfill confirmation is specific to the reviewed shelf and volume', () => {
  const slot = { _id: 'A', label:'A1', cbm:capacity, occupiedCbm:0 };
  checkManualCapacity(slot, capacity + 1e-16);
  let token;
  assert.throws(() => checkManualCapacity(slot, 0.11), e => {
    token = e.capacityWarning;
    return Boolean(token && e.statusCode === 409);
  });
  checkManualCapacity(slot, 0.11, token);
  assert.throws(() => checkManualCapacity(slot, 0.12, token));
  checkManualCapacity({ ...slot, unit:'FLOOR' }, 1);
});
