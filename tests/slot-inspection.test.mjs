import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import SlotInspection from '../models/slotInspectionModel.js';
import Product from '../models/productModel.js';
import User from '../models/userModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import StockReturn from '../models/stockReturnModel.js';
import InventoryMovement from '../models/inventoryMovementModel.js';
import { MakeSpaceJob } from '../models/makeSpaceJobModel.js';
import { startInspection, updateInspection, validateCountRows } from '../utils/slotInspection.js';
import { buildOrderReservationPlan } from '../utils/orderReservationPlan.js';
import { findMoveRoutes } from '../utils/makeSpacePlanner.js';
import { lockSlotWrites } from '../utils/slotWriteGuard.js';

const oid = () => new mongoose.Types.ObjectId();
const productA = oid();
const productB = oid();
const item = (productId, sku, quantity) => ({ productId: String(productId), sku, quantity, decision: 'confirmed' });

test('inspection requires explicit counts, including a zero for missing stock', () => {
  const expected = [item(productA, 'WHITE', 30)];
  const actual = validateCountRows(expected, [item(productA, 'WHITE', 0), item(productB, 'RED', 7)]);
  assert.equal(actual.get(String(productA)).quantity, 0);
  assert.equal(actual.get(String(productB)).quantity, 7);
  assert.throws(() => validateCountRows(expected, [item(productB, 'RED', 7)]), /Enter zero/);
  assert.throws(() => validateCountRows(expected, [item(productA, 'WHITE', -1)]), /whole number/);
  assert.throws(() => validateCountRows(expected, [item(productA, 'WHITE', 1.5)]), /whole number/);
  assert.throws(() => validateCountRows(expected, [item(productA, 'OTHER', 30)]), /product changed/);
  assert.throws(() => validateCountRows(expected, [item(productA, 'WHITE', 1), item(productA, 'WHITE', 2)]), /one valid/);
});

test('inspection claims are excluded from both allocation and Make Space planning', () => {
  const source = { _id: 'A1', label: 'A1-AE1', store: 'AE1', unit: 'A', position: 1, cbm: 0.01, occupied: 0.002,
    items: [{ productId: 'ribbon', quantity: 2, unitCbm: 0.001 }], slotInspection: 'inspection' };
  const destination = { ...source, _id: 'A2', label: 'A2-AE1', position: 2, slotInspection: null };
  assert.equal(findMoveRoutes([source, destination]).length, 0);
  const order = { orderItems: [{ product: 'ribbon', qty: 3 }] };
  const result = buildOrderReservationPlan(order, [], [
    { product: 'ribbon', slot: source, qty: 10 }, { product: 'ribbon', slot: destination, qty: 2 },
  ], []);
  assert.equal(result.changes.length, 0);
  assert.equal(result.issues[0].availableQty, 2);
});

test('write guard checks both types of warehouse claims on the same slot write', async t => {
  const calls = [];
  t.mock.method(Slot, 'updateOne', async filter => { calls.push(filter); return { matchedCount: 1 }; });
  const key = oid();
  await lockSlotWrites([key], {});
  await lockSlotWrites([key], {}, null, productA);
  assert.equal(calls[0].makeSpaceJob, null);
  assert.equal(calls[0].slotInspection, null);
  assert.deepEqual(calls[1].slotInspection, { $in: [null, productA] });
  assert.equal(calls[1].makeSpaceJob, null);
});

// Exercise the service against in-memory model doubles. No database connection
// is opened, and no real stock is created or changed.
function resultQuery(value, populated = value) {
  let result = value;
  const query = {
    select: () => query, session: () => query, sort: () => query,
    populate: () => { result = populated; return query; },
    lean: () => Promise.resolve(result),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return query;
}

test('one linked inspection applies actual counts once, logs corrections, and releases its claims', async t => {
  const worker = { _id: oid(), name: 'Worker', isWorker: true };
  const left = oid();
  const right = oid();
  const a = { _id: productA, name: 'White', sku: 'WHITE', packingUnit: '100yd Roll', cbm: 0.001 };
  const b = { _id: productB, name: 'Red', sku: 'RED', packingUnit: '100yd Roll', cbm: 0.002 };
  const products = new Map([[String(productA), a], [String(productB), b]]);
  const slots = [left, right].map((key, index) => ({ _id: key, label: 'A' + (index + 1) + '-AE1',
    store: 'AE1', unit: 'A', isActive: true, cbm: 0.1, occupiedCbm: index ? 0.002 : 0.008,
    async save() { return this; } }));
  const stock = [new SlotItem({ product: productA, slot: left, qty: 8, cbm: 0.008 }),
    new SlotItem({ product: productA, slot: right, qty: 2, cbm: 0.002 })];
  const movements = [];
  const jobs = [];
  const matched = (left, right) => String(left) === String(right);
  const inIds = (value, ids) => ids.some(key => matched(key, value));
  const session = { withTransaction: callback => callback(), async endSession() {} };
  t.mock.method(mongoose, 'startSession', async () => session);
  t.mock.method(User, 'findOneAndUpdate', () => resultQuery(worker));
  t.mock.method(SlotInspection, 'findOne', filter => resultQuery(jobs.find(job => filter._id
    ? matched(job._id, filter._id) : job.startKey === filter.startKey)));
  t.mock.method(SlotInspection, 'exists', () => resultQuery(null));
  t.mock.method(MakeSpaceJob, 'exists', () => resultQuery(null));
  t.mock.method(SlotInspection.prototype, 'save', async function () {
    if (!jobs.includes(this)) jobs.push(this);
    return this;
  });
  t.mock.method(OrderAllocation, 'distinct', () => resultQuery([]));
  t.mock.method(StockReturn, 'find', () => resultQuery([]));
  t.mock.method(Slot, 'find', filter => resultQuery(slots.filter(slot => inIds(slot._id, filter._id.$in))));
  t.mock.method(Slot, 'findById', key => resultQuery(slots.find(slot => matched(slot._id, key))));
  t.mock.method(Slot, 'updateOne', async filter => {
    const slot = slots.find(row => matched(row._id, filter._id));
    return { matchedCount: slot && !slot.makeSpaceJob && (!slot.slotInspection ||
      filter.slotInspection?.$in?.some(key => matched(key, slot.slotInspection))) ? 1 : 0 };
  });
  t.mock.method(Slot, 'updateMany', async (filter, update) => {
    for (const slot of slots.filter(row => inIds(row._id, filter._id.$in))) {
      if (update.$set?.slotInspection) slot.slotInspection = update.$set.slotInspection;
      if (update.$unset?.slotInspection === '' && matched(slot.slotInspection, filter.slotInspection)) delete slot.slotInspection;
    }
    return {};
  });
  t.mock.method(Product, 'updateMany', async () => ({}));
  t.mock.method(Product, 'find', filter => resultQuery([...products.values()].filter(product => inIds(product._id, filter._id.$in))));
  t.mock.method(SlotItem, 'find', filter => {
    const rows = stock.filter(row => matched(row.slot, filter.slot));
    return resultQuery(rows, rows.map(row => ({ qty: row.qty, product: products.get(String(row.product)) })));
  });
  t.mock.method(SlotItem.prototype, 'save', async function () {
    this.cbm = this.qty * products.get(String(this.product)).cbm;
    if (!stock.includes(this)) stock.push(this);
    return this;
  });
  t.mock.method(SlotItem.prototype, 'deleteOne', async function () {
    stock.splice(stock.indexOf(this), 1);
  });
  t.mock.method(InventoryMovement, 'create', async rows => { movements.push(...rows); return rows; });

  const initial = await startInspection(worker, { slotId: String(left), requestId: 'start-check-000001' });
  assert.equal(initial.state, 'checking');
  assert.equal(initial.shelves[0].expected[0].quantity, 8);
  const linked = await updateInspection(worker, initial.id, {
    action: 'add_slot', slotId: String(right), version: 0, requestId: 'link-check-0000001',
    sheets: [{ slotId: String(left), items: [item(productA, 'WHITE', 6)] }],
  });
  assert.equal(linked.shelves.length, 2);
  assert.equal(linked.shelves[0].draft[0].quantity, 6);
  assert.ok(slots.every(slot => matched(slot.slotInspection, initial.id)));
  const body = { action: 'complete', version: 1, requestId: 'complete-check-0001',
    sheets: [{ slotId: String(left), items: [item(productA, 'WHITE', 6)] },
      { slotId: String(right), items: [item(productA, 'WHITE', 4), item(productB, 'RED', 7)] }] };
  const completed = await updateInspection(worker, initial.id, body);
  assert.equal(completed.state, 'completed');
  assert.equal(stock.filter(row => matched(row.product, productA)).reduce((sum, row) => sum + row.qty, 0), 10);
  assert.equal(stock.find(row => matched(row.product, productB)).qty, 7);
  assert.equal(slots[0].occupiedCbm, 0.006);
  assert.ok(Math.abs(slots[1].occupiedCbm - 0.018) < 1e-10);
  assert.equal(movements.length, 3);
  assert.ok(slots.every(slot => !slot.slotInspection));
  const replay = await updateInspection(worker, initial.id, body);
  assert.equal(replay.state, 'completed');
  assert.equal(movements.length, 3);

  const next = await startInspection(worker, { slotId: String(left), requestId: 'start-check-000002' });
  const paused = await updateInspection(worker, next.id, {
    action: 'pause', version: 0, requestId: 'pause-check-000002', identificationSlots: [String(left)],
    sheets: [{ slotId: String(left), items: [item(productA, 'WHITE', 5)] }],
  });
  assert.equal(paused.state, 'pending');
  assert.equal(paused.shelves[0].draft[0].quantity, 5);
  assert.equal(stock.find(row => matched(row.slot, left)).qty, 6);
  assert.equal(movements.length, 3);
  assert.ok(matched(slots[0].slotInspection, next.id));
  const resumed = await updateInspection(worker, next.id, {
    action: 'resume', version: 1, requestId: 'resume-check-0002',
  });
  assert.equal(resumed.state, 'checking');
  assert.equal(resumed.shelves[0].draft[0].quantity, 5);
  assert.equal(resumed.shelves[0].draft[0].decision, undefined);
  await updateInspection(worker, next.id, {
    action: 'complete', version: 2, requestId: 'finish-check-00002',
    sheets: [{ slotId: String(left), items: [item(productA, 'WHITE', 5)] }],
  });
  assert.equal(stock.find(row => matched(row.slot, left)).qty, 5);
  assert.equal(movements.length, 4);
  assert.ok(!slots[0].slotInspection);
});

test('manual counting allows incomplete drafts but never posts a blank or unconfirmed difference', () => {
  const expected = [item(productA, 'WHITE', 30)];
  const validate = (rows, draft = false) => validateCountRows(expected, rows, { manual: true, draft });
  const match = { ...expected[0], decision: 'match' };
  const missing = { ...match, quantity: 0 };
  assert.equal(validate([], true).size, 0);
  assert.throws(() => validate([]), /Enter zero/);
  assert.throws(() => validate([{ ...match, decision: undefined }]), /confirm/);
  assert.throws(() => validate([missing]), /confirm/);
  assert.throws(() => validate([{ ...missing, decision: 'different' }]), /confirm/);
  assert.equal(validate([{ ...missing, decision: 'confirmed' }]).size, 1);
  assert.throws(() => validate([match, item(productB, 'RED', 0)]), /positive/);
  assert.equal(validate([match, item(productB, 'RED', 3)]).size, 2);
});
