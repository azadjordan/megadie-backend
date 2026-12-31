import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { chromium } from 'playwright';
import InventoryMovement from '../models/inventoryMovementModel.js';
import Order from '../models/orderModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import Product from '../models/productModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import User from '../models/userModel.js';
import { MakeSpaceJob, MakeSpaceCheck } from '../models/makeSpaceJobModel.js';
import { organizePair } from '../utils/organizeStockPlanner.js';
import { findMoveRoutes, planMoveSuggestions, readMoveShelves, validateReviewedMove } from '../utils/makeSpacePlanner.js';
import packingRoutes from '../routes/packingRoutes.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';
import orderRoutes from '../routes/orderRoutes.js';
import productRoutes from '../routes/productRoutes.js';
import slotRoutes from '../routes/slotRoutes.js';
import slotItemRoutes from '../routes/slotItemRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import { testSessionCookies } from './helpers/sessionCookie.mjs';

const uri = process.env.MAKE_SPACE_TEST_URI;
const frontend = process.env.MAKE_SPACE_TEST_FRONTEND;
const browserPort = process.env.MAKE_SPACE_TEST_FRONTEND_PORT || '5174';
const browserOrigin = 'http://127.0.0.1:' + browserPort;
const id = value => String(value?._id ?? value);
const base = '/packing/make-space';
const reviewedSteps = route => route.steps.map(step => ({
  destinationId: step.destination.id,
  items: step.items.map(({ productId, quantity }) => ({ productId, quantity })),
}));

function testShelf(unit, position, quantity, { unitCbm = 0.001, cbm = 0.01 } = {}) {
  const label = unit + position + '-AE1';
  return { _id: label, label, unit, position, cbm, occupied: quantity * unitCbm,
    items: [{ productId: 'ribbon-' + unit, sku: 'RIB-' + unit, unit: '100yd Roll', unitCbm, quantity }] };
}

test('Make space refills four nearby cards, then searches wider, then splits', () => {
  const nearby = ['A', 'B', 'C', 'D', 'E'].flatMap(unit => [testShelf(unit, 1, 4), testShelf(unit, 2, 6)]);
  const wider = [testShelf('F', 1, 4), testShelf('F', 8, 6)];
  const split = [1, 2, 3].map(position => testShelf('G', position, 7));
  const plan = planMoveSuggestions([...nearby, ...wider, ...split]);
  assert.equal(plan.level, 1);
  assert.deepEqual(plan.routes.map(route => route.source.id), ['A1-AE1', 'B1-AE1', 'C1-AE1', 'D1-AE1']);
  const refill = planMoveSuggestions([...nearby.filter(slot => slot.unit !== 'A'), ...wider, ...split]);
  assert.equal(refill.level, 1);
  assert.deepEqual(refill.routes.map(route => route.source.id), ['B1-AE1', 'C1-AE1', 'D1-AE1', 'E1-AE1']);
  assert.equal(planMoveSuggestions([...wider, ...split]).level, 2);
  assert.equal(planMoveSuggestions(split).level, 3);
  assert.deepEqual(planMoveSuggestions([]), { level: null, routes: [], dismissedAll: false });
  assert.deepEqual(planMoveSuggestions(wider, { skipped: wider.map(id) }), { level: null, routes: [], dismissedAll: true });
});

test('wider recommendations preserve competing destinations and split searches try alternate quantities', () => {
  const d5 = testShelf('D', 5, 40, { unitCbm: 0.0001 });
  const d10 = testShelf('D', 10, 42, { unitCbm: 0.0001 });
  d5.items[0].productId = 'ribbon-D5';
  d10.items[0].productId = 'ribbon-D10';
  const d6 = testShelf('D', 6, 18, { cbm: 0.0203 });
  const d13 = testShelf('D', 13, 17, { cbm: 0.0192 });
  const { level, routes } = planMoveSuggestions([d5, d6, d10, d13]);
  assert.equal(level, 2);
  assert.equal(routes[0].source.id, id(d10));
  assert.equal(routes[0].steps[0].destination.id, id(d6));
  const arranged = [{ ...d6, occupied: d6.occupied + d10.occupied, items: [...d6.items, ...d10.items] }, d5, d13];
  assert.equal(planMoveSuggestions(arranged).routes[0].steps[0].destination.id, id(d13));

  const shelves = [testShelf('H', 1, 4), testShelf('H', 2, 8), testShelf('H', 3, 8)];
  const [first] = planMoveSuggestions(shelves).routes;
  assert.deepEqual(first.steps.map(step => step.items[0].quantity), [3, 1]);
  const alternate = planMoveSuggestions(shelves, { failedKeys: [first.steps[0].fitKey] });
  assert.equal(alternate.level, 3);
  assert.deepEqual(alternate.routes[0].steps.map(step => step.items[0].quantity), [2, 2]);
  const reviewed = alternate.routes[0];
  const options = { sourceId: reviewed.source.id, reviewedToken: reviewed.token, steps: reviewedSteps(reviewed) };
  // An older failed fit can age out of history while the worker is reviewing the alternate.
  assert.equal(planMoveSuggestions(shelves).routes[0].token, first.token);
  assert.equal(validateReviewedMove(shelves, options)?.token, reviewed.token);
  const wrongSteps = reviewedSteps(reviewed);
  wrongSteps[0].items[0].quantity -= 1;
  assert.equal(validateReviewedMove(shelves, { ...options, steps: wrongSteps }), null);
});

test('capacity checks account for the persisted shelf total and prompt for fit before rounding', () => {
  const source = testShelf('I', 1, 1, { unitCbm: 0.003000005 });
  const destination = { ...testShelf('I', 2, 1, { unitCbm: 0.008 }), occupiedCbm: 0.008000009 };
  destination.items[0].productId = 'other-ribbon';
  assert.deepEqual(findMoveRoutes([source, destination], { sourceId: id(source) }), []);

  const nearFull = testShelf('I', 1, 1, { unitCbm: 0.00203 });
  const [route] = findMoveRoutes([nearFull, destination], { sourceId: id(nearFull) });
  assert.equal(route.steps[0].projectedFill, 100);
  assert.equal(route.steps[0].needsFitCheck, true);
});

test('warehouse moves use guarded slots and durable placement results', { skip: !uri, timeout: 90000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_make_space_test(?:\?|$)/);
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'isolated-make-space-test';
  process.env.MAKE_SPACE_ENABLED = 'true';
  await mongoose.connect(uri, { autoIndex: false });
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(cors({ origin: ['http://localhost:5173', browserOrigin], credentials: true }), cookieParser(), express.json());
  for (const [name, routes] of Object.entries({
    packing: packingRoutes, inventory: inventoryRoutes, orders: orderRoutes,
    products: productRoutes, slots: slotRoutes, 'slot-items': slotItemRoutes, users: userRoutes, 'site-settings': siteSettingsRoutes,
  })) app.use('/api/' + name, routes);
  app.use(errorHandler);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  for (const model of [Slot, SlotItem, OrderAllocation, MakeSpaceJob, MakeSpaceCheck]) await model.createIndexes();
  async function user(name, flags) {
    return User.create({ name, email: name.toLowerCase() + '@test.invalid', password: 'password-test-only', phoneNumber: name,
      approvalStatus: 'Approved', ...flags });
  }
  const admin = await user('Owner', { isAdmin: true });
  const worker = await user('Worker', { isWorker: true });
  const other = await user('Other', { isWorker: true });
  const customer = await user('Customer', {});
  const cookie = testSessionCookies();
  const origin = 'http://localhost:5173';

  async function call(route, { actor = worker, body, method = body ? 'POST' : 'GET', status = 200 } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api' + route, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: await cookie(actor) },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    if (status != null) assert.equal(response.status, status, JSON.stringify(result));
    if (route === '/packing/my-work') return result;
    return status == null ? { status: response.status, data: result.data } : result.data;
  }

  async function seed(unit, counts, positions, sku = 'RIB-' + unit) {
    const product = (await Product.collection.insertOne({ productType: 'Ribbon', cbm: 0.001, name: 'Test Ribbon ' + unit,
      sku, packingUnit: '100yd Roll' })).insertedId;
    const slots = [];
    for (const [index, qty] of counts.entries()) {
      const slot = await Slot.create({ store: 'AE1', unit, position: positions?.[index] ?? index + 1, cbm: 0.01, occupiedCbm: qty * 0.001 });
      if (qty) await SlotItem.create({ product, slot: slot._id, qty });
      slots.push(slot);
    }
    return { product, slots };
  }
  async function newOrder(product, qty) {
    return Order.create({ user: customer._id, status: 'Shipping', orderItems: [{ product, qty, sku: 'TEST-RIB', unitPrice: 1 }] });
  }
  const review = async slot => findMoveRoutes(await readMoveShelves(), { sourceId: id(slot) })[0] ?? null;
  // Seed existing jobs directly to exercise legacy two-stop and recovery paths.
  // Old requests must never be able to start a new unchecked move.
  async function legacyJob(route, actor = worker) {
    const claimedSlots = [route.source.id, ...route.steps.map(step => step.destination.id)];
    const job = await MakeSpaceJob.create({ warehouse: 'AE1', worker: actor._id, workerName: actor.name,
      startKey: randomUUID(), source: route.source, originalSteps: route.steps, steps: route.steps, claimedSlots });
    await Slot.updateMany({ _id: { $in: claimedSlots } }, { $set: { makeSpaceJob: job._id } });
    return call(base + '/jobs/' + job.id, { actor });
  }
  const start = (route, requestId = randomUUID(), options) => call(base + '/jobs', {
    body: { workflow: 'organize', sourceId: route.source.id, token: route.token, requestId,
      destinationId: route.steps[0].destination.id }, ...options,
  });
  const proposal = async (from, to) => organizePair(await readMoveShelves(null, { organize: true }), id(from), id(to));
  async function checked(job, actor = worker) {
    const { check } = await call(base + '/jobs/' + job.id, { actor });
    const sheets = check.shelves.map(s => ({ slotId: s.slotId, items: s.expected.map(row => ({ ...row, decision: 'match' })) }));
    const ready = await action(job, 'complete', { sheets }, { actor });
    assert.equal(ready.phase, 'ready');
    return action(ready, 'begin', { verified: true }, { actor });
  }
  const action = (job, action, details, options) => call(base + '/jobs/' + job.id, {
    body: { action, version: job.version, requestId: randomUUID(), ...details }, ...options,
  });
  const get = job => call(base + '/jobs/' + job.id);
  const dashboard = () => call('/inventory/make-space', { actor: admin });

  await t.test('starting a move across multiple cursor batches protects stock through the final shelf check', async t => {
    // Make the inventory query fetch a second MongoDB batch when the worker starts.
    const emptyShelves = await Slot.insertMany(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].flatMap(unit =>
      Array.from({ length: 12 }, (_, index) => ({ store: 'AE1', unit, position: index + 4, cbm: 0.01 })),
    ));
    t.after(() => Slot.deleteMany({ _id: { $in: emptyShelves.map(shelf => shelf._id) } }));

    const { product, slots: [source, destination, spare] } = await seed('A', [3, 4, 0]);
    const alternative = await Slot.create({ store: 'AE1', unit: 'B', position: 16, cbm: 0.01, occupiedCbm: 0.004 });
    await SlotItem.create({ product, slot: alternative._id, qty: 4 });
    const [overview, list] = await Promise.all([call(base), call(base + '/check', { body: {} })]);
    assert.equal(overview.enabled, true);
    assert.deepEqual(overview.progress, { target: 0, completed: 0 });
    assert.deepEqual(overview.inspections, { target: 8, completed: 0 });
    assert.deepEqual(overview.routes.map(row => row.source.id), [id(source)], 'the default overview includes the shortlist without overlapping moves');
    assert.equal(overview.routes[0].grouped, 1);
    assert.ok(list.check.checkedAt);
    assert.deepEqual(list.routes.map(row => row.source.id), [id(source)]);
    const { day } = await call(base + '/shelves/' + source._id + '/skip', { body: {} });
    const visibleRoutes = (options) => call(base, options).then(data => data.routes.map(row => row.source.id));
    assert.deepEqual(await visibleRoutes(), [id(destination)]);
    assert.deepEqual(await visibleRoutes({ actor: other }), [id(source)]);
    await call(base + '/shelves/' + source._id + '/skip?day=2000-01-01', { method: 'DELETE' });
    assert.deepEqual(await visibleRoutes(), [id(destination)]);
    await call(base + '/shelves/' + source._id + '/skip?day=' + day, { method: 'DELETE' });
    assert.deepEqual(await visibleRoutes(), [id(source)]);
    const emptyIds = [spare._id, ...emptyShelves.map(s => s._id)];
    await Slot.updateMany({ _id: { $in: emptyIds } }, { $set: { isActive: false } });
    assert.equal((await call(base, { actor: other })).progress.target, overview.progress.target);
    await Slot.updateMany({ _id: { $in: emptyIds } }, { $set: { isActive: true } });
    const route = overview.routes[0];
    assert.equal(id(route.steps[0].destination.id), id(destination));
    const key = randomUUID();
    await call(base + '/jobs', { status: 409, body: { sourceId: route.source.id, requestId: key, token: route.token } });
    let job = await start(route, key);
    assert.equal((await start(route, key)).id, job.id);
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 2);
    job = await checked(job);
    await call(base + '/jobs/' + job.id, { actor: other, status: 404 });
    await call('/inventory/make-space', { status: 403 });
    const order = await newOrder(product, 2);
    await call('/orders/' + order._id + '/allocations', { actor: admin, status: 409, body: { productId: id(product), slotId: id(source), qty: 2 } });
    await call('/orders/' + order._id + '/allocations/reserve-all', { actor: admin, body: {} });
    assert.equal(id((await OrderAllocation.findOne({ order: order._id })).slot), id(alternative));
    await call('/slot-items/adjust', { actor: admin, status: 409, body: { productId: id(product), slotId: id(destination), deltaQty: 1 } });
    await call('/products/' + product, { actor: admin, method: 'PUT', status: 409, body: { cbm: 0.002 } });
    const before = await dashboard();
    assert.equal(before.checks.length, 1);
    const requestId = randomUUID();
    const body = { version: job.version, requestId, action: 'place', destinationId: id(destination) };
    const placed = await call(base + '/jobs/' + job.id, { body });
    const retried = await call(base + '/jobs/' + job.id, { body });
    assert.equal(retried.version, placed.version);
    assert.equal(retried.lastAttempt, requestId);
    assert.equal(placed.steps.length, 0);
    assert.equal(await InventoryMovement.countDocuments({ 'meta.makeSpaceJob': new mongoose.Types.ObjectId(job.id) }), 1);
    assert.equal((await dashboard()).emptyNow, before.emptyNow);
    assert.equal(id((await Slot.findById(source)).makeSpaceJob), job.id);
    await call('/slots/' + source._id, { actor: admin, method: 'DELETE', status: 409 });
    await Slot.updateOne({ _id: source._id }, { $set: { occupiedCbm: 1e-12, fillPercent: 1e-8 } });
    const freed = await action(placed, 'finish', { verified: true });
    assert.equal(freed.state, 'freed');
    const shared = await call(base, { actor: other });
    assert.deepEqual(shared.progress, { target: 0, completed: 1 });
    assert.deepEqual(shared.inspections, { target: 8, completed: 2 });
    assert.equal((await Slot.findById(source)).occupiedCbm, 0);
    assert.equal((await dashboard()).emptyNow, before.emptyNow + 1);
    assert.equal((await SlotItem.findOne({ slot: destination._id, product })).qty, 7);
    assert.equal((await Slot.findById(destination)).occupiedCbm, 0.007);
    assert.equal((await call(base + '/history')).at(0).id, job.id);
  });

  await t.test('a reviewed destination survives a ranking change, but not changes to its own holds', async () => {
    const { slots: [source, closer, destination] } = await seed('Q', [3, 4, 4]);
    await Slot.updateOne({ _id: closer._id }, { $set: { returnCapacityCbm: 0.001 } });
    const reviewed = await proposal(source, destination);
    assert.equal(reviewed.steps[0].destination.id, id(destination));
    await Slot.updateOne({ _id: closer._id }, { $set: { returnCapacityCbm: 0 } });
    assert.equal((await review(source)).steps[0].destination.id, id(closer));
    await Slot.updateOne({ _id: destination._id }, { $set: { returnCapacityCbm: 0.001 } });
    await start(reviewed, randomUUID(), { status: 409 });
    assert.equal((await Slot.findById(source._id)).makeSpaceJob, undefined);
    await Slot.updateOne({ _id: destination._id }, { $set: { returnCapacityCbm: 0 } });
    const job = await start(reviewed);
    assert.equal(job.steps[0].destination.id, id(destination));
    await action(job, 'close', { verified: true });
  });

  await t.test('a two-stop route can pause, then leave a newly empty destination available for cartons', async () => {
    const { slots: [source] } = await seed('C', [8, 5, 6]);
    const route = await review(source);
    assert.equal(route.steps.length, 2);
    let job = await legacyJob(route);
    job = await action(job, 'place', { destinationId: route.steps[0].destination.id });
    job = await action(job, 'pause', { verified: true });
    assert.equal(job.state, 'paused');
    const nextSlot = route.steps[1].destination.id;
    const nextRow = await SlotItem.findOne({ slot: nextSlot });
    await call('/slot-items/clear', { actor: admin, body: { slotId: nextSlot, slotItemIds: [id(nextRow)] } });
    const current = await get(job);
    if (current.resume.route) assert.ok(current.resume.route.steps.every(step => id(step.destination.id) !== nextSlot));
    else assert.match(current.resume.reason, /No occupied destination/);
    job = await action(current, 'close', { verified: true });
    assert.equal(job.state, 'closed');
    assert.equal(job.placements.length, 1);
    assert.equal(await SlotItem.countDocuments({ slot: nextSlot, qty: { $gt: 0 } }), 0);
  });

  await t.test('a second worker cannot claim the same slot and an admin can finish recovery with starts disabled', async () => {
    const { slots: [source, destination] } = await seed('D', [3, 4]);
    const route = await proposal(source, destination);
    const results = await Promise.all([start(route, randomUUID(), { status: null }),
      start(route, randomUUID(), { actor: other, status: null })]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    let job = results.find(result => result.status === 200).data;
    const assignee = job.workerName === other.name ? other : worker;
    job = await checked(job, assignee);
    job = await action(job, 'report', { kind: 'uncertain', note: 'Phone disconnected after this batch was put on the shelf.' }, { actor: assignee });
    assert.equal(job.state, 'issue');
    assert.equal((await dashboard()).issues[0].id, job.id);
    process.env.MAKE_SPACE_ENABLED = 'false';
    await call(base + '/check', { body: {}, status: 403 });
    assert.equal((await dashboard()).enabled, false);
    job = await action(job, 'resolve', { outcome: 'record_placement', destinationId: id(job.steps[0].destination.id),
      quantities: job.steps[0].items.map(item => ({ productId: id(item.productId), quantity: item.quantity })),
      verified: true, recordedStockMatches: true, note: 'Physically checked the destination and verified the full batch.' }, { actor: admin });
    assert.equal(job.state, 'freed');
    assert.equal(job.resolutions.length, 1);
    assert.equal(job.grouped, 1);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 0);
    process.env.MAKE_SPACE_ENABLED = 'true';
  });

  await t.test('positive stock with zero CBM cannot be moved or silently discarded', async () => {
    const { slots: [source, destination] } = await seed('E', [2, 4]);
    const item = await SlotItem.findOne({ slot: source._id });
    await SlotItem.collection.updateOne({ _id: item._id }, { $set: { cbm: 0 } });
    assert.equal(await review(source), null);
    await call('/slot-items/move', { actor: admin, status: 409, body: { fromSlotId: id(source), toSlotId: id(destination), slotItemIds: [id(item)] } });
    assert.equal((await SlotItem.findById(item._id)).qty, 2);
  });

  await t.test('a closed receipt can be corrected after checking newer order activity', async () => {
    const { product, slots: [source, firstShelf, secondShelf] } = await seed('G', [2, 4, 4]);
    const route = await review(source);
    const recorded = route.steps[0].destination;
    const actual = [firstShelf, secondShelf].find(slot => id(slot) !== recorded.id);
    let job = await legacyJob(route);
    job = await action(job, 'place', { destinationId: recorded.id });
    const originalAttempt = job.lastAttempt;
    job = await action(job, 'finish', { verified: true });
    job = await action(job, 'report', { kind: 'placement_wrong', placementIndex: 0, note: 'Found the moved rolls in a different shelf.' });
    const order = await newOrder(product, 1);
    const allocation = await call('/orders/' + order._id + '/allocations', {
      actor: admin, body: { productId: id(product), slotId: recorded.id, qty: 1 },
    });
    const correction = { outcome: 'correct_location', slotLabel: actual.label, productId: id(product), quantity: 2,
      verified: true, recordedStockMatches: true, note: 'Checked the recorded and actual shelves and confirmed where the two rolls are.' };
    await action(job, 'resolve', correction, { actor: admin, status: 409 });
    await call('/orders/' + order._id + '/allocations/' + allocation.id, { actor: admin, method: 'DELETE' });
    const resolved = await action(job, 'resolve', correction, { actor: admin });
    assert.equal(resolved.state, 'freed');
    assert.equal(resolved.placements.length, 1);
    assert.equal((await SlotItem.findOne({ slot: recorded.id, product })).qty, 4);
    assert.equal((await SlotItem.findOne({ slot: actual._id, product })).qty, 6);
    assert.equal(await InventoryMovement.countDocuments({ 'meta.makeSpaceJob': new mongoose.Types.ObjectId(job.id),
      'meta.correctsAttempt': originalAttempt }), 1);
  });

  await t.test('an admin can record a verified shelf count without dropping the hold first', async () => {
    const { product, slots: [source] } = await seed('H', [3, 4]);
    let job = await legacyJob(await review(source));
    job = await action(job, 'report', { kind: 'stock_differs', note: 'Two rolls on the source shelf.' });
    const slotItemBefore = await SlotItem.findOne({ slot: source._id, product });
    assert.equal(slotItemBefore.qty, 3);
    await call('/slot-items/correct-count', { actor: admin, status: 409, body: { slotId: id(source), productId: id(product), actualQty: 2 } });
    job = await action(job, 'resolve', { outcome: 'correct_count', slotLabel: source.label, productId: id(product), quantity: 2,
      verified: true, recordedStockMatches: true, note: 'Recounted the source shelf in person.' }, { actor: admin });
    assert.equal(job.state, 'closed');
    assert.equal((await SlotItem.findById(slotItemBefore._id)).qty, 2);
    assert.equal((await Slot.findById(source)).occupiedCbm, 0.002);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 0);
  });

  await t.test('partial placement saves what fit and replans the remainder from the verified source', async () => {
    const { product, slots: [source] } = await seed('J', [8, 5, 6]);
    let job = await legacyJob(await review(source));
    const stop = job.steps[0];
    const actual = stop.items[0].quantity - 1;
    assert.ok(actual > 0);
    job = await action(job, 'place', { destinationId: stop.destination.id, verified: true, quantities: [{ productId: id(product), quantity: actual }] });
    assert.equal(job.state, 'paused');
    assert.equal(job.placements[0].items[0].quantity, actual);
    assert.equal((await SlotItem.findOne({ slot: source._id, product })).qty, 8 - actual);
    const saved = await get(job);
    assert.ok(saved.resume.route);
    job = await action(saved, 'resume', { token: saved.resume.route.token });
    assert.equal(job.state, 'active');
    for (const next of job.steps) job = await action(job, 'place', { destinationId: next.destination.id });
    assert.equal((await action(job, 'finish', { verified: true })).state, 'freed');
    assert.equal(await SlotItem.countDocuments({ slot: source._id, qty: { $gt: 0 } }), 0);
  });

  await t.test('the admin transfer updates occupancy from the rows it actually saves', async () => {
    const { product, slots: [source, destination] } = await seed('I', [4, 1]);
    const item = await SlotItem.findOne({ slot: source._id });
    await Product.updateOne({ _id: product }, { $set: { cbm: 0.002 } });
    await call('/slot-items/move', { actor: admin, body: { fromSlotId: id(source), toSlotId: id(destination),
      moves: [{ slotItemId: id(item), qty: 2 }] } });
    assert.equal((await Slot.findById(source)).occupiedCbm, 0.004);
    assert.equal((await Slot.findById(destination)).occupiedCbm, 0.006);
  });

  await t.test('admin cannot release an unreconciled second stop and can post its actual partial placement', async () => {
    const { product, slots: [source] } = await seed('K', [8, 5, 6]);
    let job = await legacyJob(await review(source));
    const [first, second] = job.steps;
    const [pending] = second.items;
    assert.equal(pending.quantity, 2);
    job = await action(job, 'place', { destinationId: first.destination.id });
    const note = 'One of the two rolls reached the destination. One remains on the source shelf.';
    job = await action(job, 'report', { kind: 'uncertain', note });
    const adminResolution = { verified: true, note };
    await action(job, 'resolve', { ...adminResolution, outcome: 'close' }, { actor: admin, status: 400 });
    await action(job, 'resolve', { ...adminResolution, outcome: 'correct_count', recordedStockMatches: true,
      slotLabel: source.label, productId: id(product), quantity: 1 }, { actor: admin, status: 409 });
    await action(job, 'resolve', { ...adminResolution, outcome: 'record_placement', recordedStockMatches: true,
      destinationId: second.destination.id }, { actor: admin, status: 400 });
    const order = await newOrder(product, 2);
    const reserve = (qty, status) => call('/orders/' + order._id + '/allocations', { actor: admin, status,
      body: { productId: id(product), slotId: id(source), qty } });
    await reserve(2, 409);
    assert.equal((await get(job)).state, 'issue');
    assert.equal(id((await Slot.findById(source)).makeSpaceJob), job.id);
    const before = await SlotItem.findOne({ slot: second.destination.id, product });
    job = await action(job, 'resolve', { ...adminResolution, outcome: 'record_placement', recordedStockMatches: true,
      destinationId: second.destination.id, quantities: [{ productId: id(product), quantity: 1 }] }, { actor: admin });
    assert.equal(job.state, 'paused');
    assert.equal(job.placements[1].items[0].quantity, 1);
    assert.equal((await SlotItem.findOne({ slot: source._id, product })).qty, 1);
    assert.equal((await SlotItem.findById(before._id)).qty, before.qty + 1);
    await reserve(2, 400);
    await reserve(1, 200);
    job = await action(job, 'resolve', { ...adminResolution, outcome: 'close', recordedStockMatches: true }, { actor: admin });
    assert.equal(job.state, 'closed');
  });

  await t.test('a discrepancy survives a pause and continues through Check Slots without holding the other shelf', async () => {
    const { product, slots: [source, target] } = await seed('N', [2, 4], [10, 11]);
    const job = await start(await proposal(source, target));
    const path = '/packing/check-slots';
    const checkPath = path + '/' + job.inspection;
    const summary = await call(path);
    assert.equal(summary.active.organizeJob, job.id);
    const { check } = await get(job);
    const sheets = check.shelves.map(s => ({ slotId: s.slotId, items: s.expected.map(row => ({ ...row, decision: 'match' })) }));
    await call(checkPath, { status: 409, body: { version: 0, requestId: randomUUID(), action: 'complete', sheets } });
    Object.assign(sheets[1].items[0], { quantity: 1, decision: 'confirmed' });
    const paused = await action(job, 'pause', { sheets, identificationSlots: [id(source)] });
    assert.equal(paused.closedReason, 'follow_up');
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 1);
    assert.equal((await Slot.findById(target)).slotInspection, undefined);
    const pending = await call(checkPath);
    assert.equal(pending.state, 'pending');
    assert.equal(pending.shelves[0].draft[0].quantity, 1);
    const resumed = await call(checkPath, { body: { version: pending.version, requestId: randomUUID(), action: 'resume' } });
    await call(checkPath, { body: { version: resumed.version, requestId: randomUUID(), action: 'complete', sheets: [sheets[1]] } });
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 0);
    assert.equal((await SlotItem.findOne({ slot: source._id, product })).qty, 1);
    assert.equal((await call(path)).todayCount, summary.todayCount + 1);
  });

  await t.test('recheck replaces both holds atomically and corrections still commit when the move stops fitting', async () => {
    const { product, slots: [source, target] } = await seed('O', [3, 4], [10, 11]);
    const job = await checked(await start(await proposal(source, target)));
    const next = await action(job, 'recheck', { verified: true });
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 0);
    assert.equal(await Slot.countDocuments({ slotInspection: next.inspection }), 2);
    const { check } = await get(job);
    const sheets = check.shelves.map(s => ({ slotId: s.slotId, items: s.expected.map(row => ({ ...row, decision: 'match' })) }));
    Object.assign(sheets[0].items[0], { quantity: 8, decision: 'confirmed' });
    const body = { action: 'complete', requestId: randomUUID(), version: next.version, sheets };
    const result = await call(base + '/jobs/' + job.id, { body });
    assert.equal(result.closedReason, 'checked_only');
    assert.equal((await call(base + '/jobs/' + job.id, { body })).version, result.version);
    assert.equal(await Slot.countDocuments({ slotInspection: next.inspection }), 0);
    assert.equal((await SlotItem.findOne({ slot: target._id, product })).qty, 8);
    assert.equal((await SlotItem.findOne({ slot: source._id, product })).qty, 3);
    const logs = await InventoryMovement.find({ 'meta.makeSpaceJob': new mongoose.Types.ObjectId(job.id) });
    assert.deepEqual(logs.map(row => row.type), ['ADJUST_IN']);
  });

  await t.test('one receipt cannot correct more rolls than were actually placed', async () => {
    const { product, slots: [source, destination, actual] } = await seed('M', [2, 4, 0]);
    let job = await checked(await start(await proposal(source, destination)));
    job = await action(job, 'place', { destinationId: id(destination) });
    job = await action(job, 'finish', { verified: true });
    const report = { kind: 'placement_wrong', placementIndex: 0, note: 'Moved to a different shelf' };
    job = await action(job, 'report', report);
    const correction = { outcome: 'correct_location', slotLabel: actual.label, productId: id(product), quantity: 1,
      verified: true, recordedStockMatches: true, note: 'Verified the actual location.' };
    job = await action(job, 'resolve', correction, { actor: admin });
    job = await action(job, 'report', report);
    await action(job, 'resolve', { ...correction, quantity: 2 }, { actor: admin, status: 400 });
    await action(job, 'resolve', correction, { actor: admin });
    assert.equal((await SlotItem.findOne({ slot: destination._id, product })).qty, 4);
    assert.equal((await SlotItem.findOne({ slot: actual._id, product })).qty, 2);
  });

  await t.test('a failed ledger write rolls back a mixed transfer and both shelves stay protected until undo', async t => {
    const { product, slots: [source, destination] } = await seed('B', [2, 4]);
    await Product.collection.updateOne({ _id: product }, { $set: { color: 'White' } });
    const otherRibbon = (await Product.collection.insertOne({ productType: 'Ribbon', color: 'Hunter',
      name: 'Hunter ribbon', sku: 'Hunter-B', cbm: 0.001, packingUnit: '100yd Roll' })).insertedId;
    await SlotItem.create({ product: otherRibbon, slot: source._id, qty: 1 });
    await Slot.updateOne({ _id: source._id }, { $set: { occupiedCbm: 0.003 } });
    const route = await proposal(source, destination);
    assert.equal(route.added, 1);
    assert.equal(route.grouped, 1);
    let job = await checked(await start(route));
    const place = { destinationId: id(destination) };
    const log = InventoryMovement.create.bind(InventoryMovement);
    let writes = 0;
    const fault = t.mock.method(InventoryMovement, 'create', async (...args) => {
      if (++writes === 2) throw new Error('Simulated ledger failure');
      return log(...args);
    });
    await action(job, 'place', place, { status: 500 });
    fault.mock.restore();
    const stock = async slot => (await SlotItem.find({ slot: slot._id }).sort({ product: 1 })).map(row => row.qty);
    assert.deepEqual(await stock(source), [2, 1]);
    assert.deepEqual(await stock(destination), [4]);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 2);
    assert.equal((await get(job)).phase, 'moving');
    assert.equal(await InventoryMovement.countDocuments({ 'meta.makeSpaceJob': new mongoose.Types.ObjectId(job.id) }), 0);
    job = await action(job, 'place', place);
    assert.deepEqual(await stock(destination), [6, 1]);
    assert.deepEqual(await stock(source), []);
    job = await action(job, 'restore', { verified: true });
    assert.equal(job.closedReason, 'restored');
    assert.deepEqual(await stock(source), [2, 1]);
    assert.deepEqual(await stock(destination), [4]);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 0);
  });

  async function stagedJob(position) {
    const { slots: [source, target] } = await seed('B', [2, 4], [position, position + 1], 'STAGED-' + position);
    const route = await proposal(source, target);
    const job = await call(base + '/jobs', { body: { workflow: 'organize', checkVersion: 2,
      sourceId: id(source), destinationId: id(target), token: route.token, requestId: randomUUID() } });
    const sheet = (slot, quantity, match) => ({ sheets: [{ slotId: id(slot), items: [
      { productId: route.steps[0].items[0].productId, sku: 'STAGED-' + position, quantity, decision: match ? 'match' : 'confirmed' },
    ] }] });
    return { job, source, target, sheet };
  }

  await t.test('staged checks defer linked quantities, reject stale actions and place the revised amount once', async () => {
    const { job, source, target, sheet } = await stagedJob(4);
    const summary = (await call('/packing/my-work')).inventoryResume;
    assert.equal(summary.move.id, job.id);
    assert.equal(summary.move.phase, 'checking');
    assert.equal(summary.inspection, null);
    assert.equal((await call('/packing/my-work', { actor: other })).inventoryResume, undefined);
    assert.equal((await call('/packing/my-work', { actor: admin })).inventoryResume, undefined);
    const input = { ...sheet(source, 3), requestId: randomUUID() };
    await action(job, 'save_slot', sheet(target, 4, true), { status: 400 });
    await action(job, 'complete', input, { status: 409 });
    const saved = await action(job, 'save_slot', input);
    assert.equal(saved.sourceResult, 'pending');
    assert.equal((await action(job, 'save_slot', input)).version, saved.version);
    await action(job, 'save_slot', sheet(source, 2, true), { status: 409 });
    assert.equal((await SlotItem.findOne({ slot: source._id })).qty, 2);
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 2);
    await action(saved, 'begin', {}, { status: 409 });
    const ready = await action(saved, 'save_slot', sheet(target, 3));
    assert.equal(ready.steps[0].items[0].quantity, 3);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 2);
    const moving = await action(ready, 'begin');
    const receipt = await action(moving, 'place', { destinationId: id(target) });
    const done = await action(receipt, 'finish');
    assert.equal(done.state, 'freed');
    assert.equal((await SlotItem.findOne({ slot: target._id })).qty, 6);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: job.id }), 0);
  });

  await t.test('missing shared source requires reconciliation and cannot revive the move', async () => {
    const { job, source, target, sheet } = await stagedJob(6);
    const saved = await action(job, 'save_slot', sheet(source, 0));
    assert.equal(saved.reconcileOnly, true);
    const ended = await action(saved, 'save_slot', sheet(target, 6));
    assert.equal(ended.closedReason, 'checked_only');
    assert.equal(ended.placements.length, 0);
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 0);
  });

  await t.test('independent source survives a destination retry and changed capacity', async () => {
    const { job, source, target, sheet } = await stagedJob(8);
    const saved = await action(job, 'save_slot', sheet(source, 2, true));
    assert.notEqual(saved.inspection, job.inspection);
    assert.equal(await Slot.countDocuments({ slotInspection: saved.inspection }), 2);
    await action(saved, 'save_slot', sheet(source, 2, true), { status: 400 });
    const ended = await action(saved, 'save_slot', sheet(target, 10));
    assert.equal(ended.closedReason, 'checked_only');
    assert.equal((await SlotItem.findOne({ slot: target._id })).qty, 10);
    assert.equal(await Slot.countDocuments({ slotInspection: saved.inspection }), 0);
  });

  await t.test('pausing a linked discrepancy preserves both counts and holds until reconciliation', async () => {
    const { job, source, target, sheet } = await stagedJob(10);
    const saved = await action(job, 'save_slot', sheet(source, 3));
    const paused = await action(saved, 'pause', sheet(target, 3));
    assert.equal(paused.closedReason, 'follow_up');
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 2);
    const path = '/packing/check-slots/' + job.inspection;
    const reminder = (await call('/packing/my-work')).inventoryResume;
    assert.equal(reminder.move, null);
    assert.equal(reminder.inspection.id, job.inspection);
    assert.equal(reminder.inspection.state, 'pending');
    const pending = await call(path);
    assert.equal(pending.state, 'pending');
    assert.deepEqual(pending.shelves.map(s => s.draft[0].quantity), [3, 3]);
    const resumed = await call(path, { body: { version: pending.version, requestId: randomUUID(), action: 'resume' } });
    assert.ok(resumed.shelves.every(s => !s.draft[0].decision));
    await call(path, { body: { version: resumed.version, requestId: randomUUID(), action: 'complete',
      sheets: [...sheet(source, 3).sheets, ...sheet(target, 3).sheets] } });
    assert.equal(await Slot.countDocuments({ slotInspection: job.inspection }), 0);
  });

  await t.test('destination save rejects a lost source hold and a partial placement still requires verification', async () => {
    const { job, source, target, sheet } = await stagedJob(12);
    const saved = await action(job, 'save_slot', sheet(source, 2, true));
    await Slot.updateOne({ _id: source._id }, { $unset: { slotInspection: '' } });
    await action(saved, 'save_slot', sheet(target, 3), { status: 409 });
    assert.equal((await SlotItem.findOne({ slot: target._id })).qty, 4);
    await Slot.updateOne({ _id: source._id }, { $set: { slotInspection: saved.inspection } });
    const ready = await action(saved, 'save_slot', sheet(target, 4, true));
    const moving = await action(ready, 'begin');
    const receipt = await action(moving, 'place', { destinationId: id(target), verified: true,
      quantities: [{ productId: moving.steps[0].items[0].productId, quantity: 1 }] });
    await action(receipt, 'finish', {}, { status: 400 });
    const done = await action(receipt, 'finish', { verified: true });
    assert.equal(done.closedReason, 'partial');
    assert.equal((await SlotItem.findOne({ slot: source._id })).qty, 1);
    assert.equal((await SlotItem.findOne({ slot: target._id })).qty, 5);
  });

  await t.test('reuse recent manual counts independently, without renewing the clock or inventing inspections', async () => {
    const { slots: [source, target] } = await seed('B', [2, 4], [14, 15], 'REUSE');
    const route = await proposal(source, target);
    const open = () => call(base + '/jobs', { body: { workflow: 'organize', checkVersion: 2,
      sourceId: id(source), destinationId: id(target), token: route.token, requestId: randomUUID() } });
    const sheet = (slot, quantity, match = true) => ({ sheets: [{ slotId: id(slot), items: [
      { productId: route.steps[0].items[0].productId, sku: 'REUSE', quantity, decision: match ? 'match' : 'confirmed' },
    ] }] });
    const close = job => action(job, 'close', { verified: true });
    const stamp = (slot, hours) => Slot.updateOne({ _id: slot._id }, { $set: { trustedCountAt: new Date(Date.now() - hours * 3600000) } });
    const first = await action(await open(), 'save_slot', sheet(source, 2));
    await close(await action(first, 'save_slot', sheet(target, 4)));
    const historyPath = '/packing/check-slots/history';
    const checks = await call(historyPath);
    assert.deepEqual(checks.slice(0, 2).map(row => row.labels), [[target.label], [source.label]]);
    assert.deepEqual(Object.keys(checks[0]).sort(), ['completedAt', 'corrections', 'duringMove', 'id', 'labels']);
    assert.equal(checks[0].duringMove, true);
    assert.equal((await call(historyPath, { actor: other })).some(row => row.id === checks[0].id), false);
    await call(historyPath, { actor: admin, status: 403 });
    await stamp(source, 6 * 24);
    const both = await open();
    assert.equal(both.phase, 'ready');
    assert.equal(both.inspection, undefined);
    assert.equal(await Slot.countDocuments({ makeSpaceJob: both.id }), 2);
    const resumed = await action(await action(both, 'pause', { verified: true }), 'resume');
    assert.equal(resumed.phase, 'ready');
    assert.deepEqual(await call(historyPath), checks);
    await stamp(target, 7 * 24 + 1);
    const one = await action(resumed, 'begin');
    assert.equal(one.sourceResult, 'recent');
    assert.equal(one.phase, 'checking');
    const voluntary = await action(one, 'recheck');
    assert.equal(voluntary.sourceResult, undefined);
    const reopened = await action(await action(voluntary, 'pause'), 'resume');
    assert.equal(reopened.sourceResult, 'recent');
    assert.equal(reopened.sourceCountAt, both.sourceCountAt);
    assert.deepEqual(await call(historyPath), checks);
    const saved = await action(reopened, 'save_slot', sheet(target, 4));
    assert.equal(saved.phase, 'ready');
    assert.equal(saved.sourceCountAt, both.sourceCountAt);
    assert.equal((await get(saved)).check.count, 1);
    await close(saved);
    await stamp(source, 7 * 24);
    const onlyTarget = await open();
    assert.equal(onlyTarget.sourceResult, undefined);
    const ready = await action(onlyTarget, 'save_slot', sheet(source, 2));
    assert.equal(ready.destinationResult, 'recent');
    assert.equal((await get(ready)).check.count, 1);
    const recount = await action(ready, 'recheck', { verified: true });
    assert.equal(recount.phase, 'checking');
    assert.equal(recount.sourceResult, undefined);
    await action(recount, 'close');
    const retained = await open();
    assert.equal(retained.phase, 'ready');
    assert.equal(retained.destinationCountAt, ready.destinationCountAt);
    const inHand = await action(await action(retained, 'begin'), 'recheck', { verified: true });
    await action(inHand, 'close');
    const trustedSlots = () => Slot.countDocuments({ _id: { $in: [source._id, target._id] }, trustedCountAt: { $exists: true } });
    assert.equal(await trustedSlots(), 0);
    await stamp(source, 24);
    const pending = await action(await open(), 'save_slot', sheet(target, 5, false));
    assert.equal(pending.destinationResult, 'pending');
    assert.equal(await trustedSlots(), 0);
    assert.equal((await SlotItem.findOne({ slot: target._id })).qty, 4);
    const revised = await action(pending, 'save_slot', sheet(source, 1, false));
    assert.equal(revised.phase, 'ready');
    assert.equal(revised.steps[0].items[0].quantity, 1);
    await close(revised);
    const fresh = await call(base + '/jobs', { body: { workflow: 'organize', checkVersion: 2,
      sourceId: id(source), destinationId: id(target), token: (await proposal(source, target)).token, requestId: randomUUID() } });
    const moving = await action(fresh, 'begin');
    const receipt = await action(moving, 'place', { destinationId: id(target) });
    await action(receipt, 'finish');
    assert.equal(+(await Slot.findById(target._id).select('+trustedCountAt')).trustedCountAt, Date.parse(fresh.destinationCountAt));
  });

  await t.test('phone retry and admin partial placement recovery through Movements', { skip: !frontend }, async browserTest => {
    const browserWorker = await user('Phone', { isWorker: true });
    await Slot.updateMany({}, { $set: { isActive: false } });
    const { slots: [source, destination] } = await seed('F', [2, 4]);
    const apiOrigin = 'http://127.0.0.1:' + server.address().port;
    const vite = spawn(process.execPath, [resolve(frontend, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', browserPort, '--strictPort'], {
      cwd: frontend, env: { ...process.env, VITE_API_BASE_URL: apiOrigin + '/api' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    browserTest.after(() => vite.kill());
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('The local frontend did not start.')), 10000);
      vite.stdout.on('data', data => {
        if (data.toString().includes('127.0.0.1:' + browserPort)) {
          clearTimeout(timeout);
          resolve();
        }
      });
      vite.once('exit', code => { clearTimeout(timeout); reject(new Error('The local frontend exited with ' + code)); });
    });
    const browser = await chromium.launch({ headless: true, channel: process.env.MAKE_SPACE_TEST_BROWSER_CHANNEL || undefined });
    browserTest.after(() => browser.close());
    async function open(actor) {
      const context = await browser.newContext({ viewport: { width: 390, height: 780 } });
      const value = (await cookie(actor)).slice('jwt='.length);
      await context.addCookies([{ name: 'jwt', value, url: apiOrigin }]);
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      return { context, page };
    }
    const { context, page } = await open(browserWorker);
    let lost = false;
    let lostJob = '';
    let recovery = false;
    await context.route('**/api/packing/make-space/jobs/*', async route => {
      const request = route.request();
      if (request.method() === 'POST' && request.postDataJSON().action === 'place' && !lost) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        lost = true;
        lostJob = (await response.json()).data.id;
        await route.abort('failed');
      } else if (request.method() === 'GET' && lost && !recovery) await route.abort('failed');
      else await route.continue();
    });
    await page.goto(browserOrigin + '/packing');
    const makeSpaceTab = page.getByRole('link', { name: 'Organize', exact: true });
    const checkTab = page.getByRole('link', { name: 'Check', exact: true });
    const activeTab = page.getByRole('link', { name: 'Active orders', exact: true });
    const recentTab = page.getByRole('link', { name: 'Recent orders', exact: true });
    assert.equal(await activeTab.getAttribute('aria-current'), 'page');
    assert.equal(await page.getByRole('link', { name: 'Go to inventory' }).getAttribute('href'), '/packing/make-space');
    await page.getByRole('link', { name: 'Inventory', exact: true }).click();
    assert.equal(await makeSpaceTab.getAttribute('aria-current'), 'page');
    const nav = page.getByRole('navigation', { name: 'My work sections' });
    assert.deepEqual(await nav.getByRole('link').allTextContents(), ['Orders', 'Inventory', 'Organize', 'Check', 'Recent']);
    const inventoryRecent = nav.getByRole('link', { name: 'Recent inventory' });
    await inventoryRecent.click();
    await page.getByText('No recorded moves or checks yet.').waitFor();
    await checkTab.click();
    await page.getByRole('heading', { name: 'Slot checks' }).waitFor();
    assert.equal(await checkTab.getAttribute('aria-current'), 'page');
    await makeSpaceTab.click();
    const suggestion = page.locator('article').filter({ has: page.getByRole('heading', { name: 'F1 → F2', exact: true }) });
    await suggestion.getByLabel('More options for ' + source.label).click();
    await suggestion.getByRole('button', { name: 'Hide for today', exact: true }).click();
    await suggestion.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await suggestion.waitFor();
    assert.equal(await makeSpaceTab.getByText('Optional today').count(), 0);
    assert.equal(await makeSpaceTab.locator('[aria-hidden="true"]').count(), 0);
    assert.ok(await page.getByRole('region', { name: 'Suggested moves' }).locator('article').count());
    await page.getByRole('link', { name: 'Orders', exact: true }).click();
    await recentTab.click();
    await page.getByRole('heading', { name: 'Packing and deliveries', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Move history', exact: true }).count(), 0);
    await page.getByRole('link', { name: 'Inventory', exact: true }).click();
    assert.equal(await makeSpaceTab.getAttribute('aria-current'), 'page');
    await suggestion.getByRole('button', { name: 'Review move' }).click();
    async function enterCounts(tab, values) {
      await tab.getByRole('button', { name: 'Check slots', exact: true }).click();
      for (const count of [...values].reverse()) {
        const field = tab.getByLabel(/Actual quantity for/);
        await field.fill(String(count));
        await field.press('Enter');
        await tab.getByRole('button', { name: /^Save [A-Z]\d+$/ }).click();
        await tab.getByRole('button', { name: 'Next', exact: true }).click();
      }
    }
    await enterCounts(page, [4, 2]);
    for (const name of ['Placed in ' + destination.label.replace(/-AE1$/, '')]) {
      await page.getByRole('button', { name, exact: true }).click();
    }
    await page.getByText(/Checking your last save/).waitFor();
    recovery = true;
    await page.reload();
    const finish = page.getByRole('button', { name: 'Finish', exact: true });
    await finish.click();
    await page.getByRole('heading', { name: 'Slot freed', exact: true }).waitFor();
    assert.equal(await InventoryMovement.countDocuments({ 'meta.makeSpaceJob': new mongoose.Types.ObjectId(lostJob) }), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.MAKE_SPACE_TEST_SCREENSHOT) await page.screenshot({ path: process.env.MAKE_SPACE_TEST_SCREENSHOT, fullPage: true });
    await page.getByRole('link', { name: 'Back to Organize Stock', exact: true }).click();
    assert.equal(await makeSpaceTab.getAttribute('aria-current'), 'page');
    assert.equal(await page.getByRole('region', { name: 'Move history' }).count(), 0);
    await inventoryRecent.click();
    const history = page.getByRole('region', { name: 'Recent inventory' });
    const moveLink = history.getByRole('link', { name: /F1 → F2.*Slot freed/ });
    await moveLink.waitFor();
    assert.equal(await inventoryRecent.getAttribute('aria-current'), 'page');
    await history.getByText('Checked during move').nth(1).waitFor();
    assert.equal(await history.getByRole('listitem').count(), 3);
    assert.equal(await page.getByRole('region', { name: 'Suggested moves' }).count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await history.getByRole('button', { name: 'Checks', exact: true }).click();
    await moveLink.waitFor({ state: 'hidden' });
    assert.equal(await history.getByRole('listitem').count(), 2);
    await history.getByRole('button', { name: 'Moves', exact: true }).click();
    await moveLink.click();
    await page.getByRole('link', { name: 'Back to recent inventory' }).click();
    await moveLink.waitFor();
    assert.equal(await history.getByRole('button', { name: 'Moves' }).getAttribute('aria-pressed'), 'true');
    await moveLink.click();
    await page.getByRole('link', { name: 'Done', exact: true }).click();
    await moveLink.waitFor();
    const { page: adminPage } = await open(admin);
    await adminPage.goto(browserOrigin + '/admin/inventory/movements');
    await adminPage.getByRole('button', { name: 'Organize Stock', exact: true }).click();
    const completed = adminPage.getByRole('listitem').filter({ hasText: source.label }).filter({ hasText: 'Slot freed' });
    await completed.getByRole('button', { name: 'View move', exact: true }).click();
    const details = adminPage.getByRole('dialog', { name: 'Move · ' + source.label });
    await details.getByText('Saved in ' + destination.label).waitFor();
    await details.getByText('Slot inspection · completed').click();
    assert.equal(await details.getByText('Physically counted').count(), 2);
    await adminPage.getByRole('dialog', { name: 'Move · ' + source.label }).getByRole('button', { name: 'Close', exact: true }).click();

    const { product: partialProduct, slots: [partialSource, partialDestination] } = await seed('P', [3, 4]);
    const { insertedId: secondProduct } = await Product.collection.insertOne({
      productType: 'Ribbon', cbm: 0.001, name: 'Second ribbon', sku: 'RIB-P2', packingUnit: '100yd Roll',
    });
    await Slot.updateOne({ _id: partialSource._id }, { $set: { occupiedCbm: 0.004 } });
    await SlotItem.create({ product: secondProduct, slot: partialSource._id, qty: 1 });
    const partialJob = await legacyJob(await review(partialSource), browserWorker);
    await page.goto(browserOrigin + base + '/' + partialJob.id);
    await page.getByRole('button', { name: 'Report a problem', exact: true }).click();
    await page.getByLabel('What happened?').selectOption('partial');
    const partial = page.getByRole('dialog', { name: 'Report a problem', exact: true });
    const savePartial = partial.getByRole('button', { name: 'Save actual placement', exact: true });
    const verified = partial.getByRole('checkbox', { name: 'I put the unplaced stock back in the source.' });
    await partial.getByRole('spinbutton', { name: 'Actual placed quantity for RIB-P', exact: true }).fill('1');
    await verified.check();
    assert.equal(await savePartial.isDisabled(), true);
    await partial.getByRole('spinbutton', { name: 'Actual placed quantity for RIB-P2', exact: true }).fill('0');
    assert.equal(await verified.isChecked(), false);
    await verified.check();
    await savePartial.click();
    await page.getByRole('heading', { name: 'Review the route before resuming' }).waitFor();
    assert.equal((await SlotItem.findOne({ slot: partialDestination._id, product: partialProduct })).qty, 5);
    assert.equal((await SlotItem.findOne({ slot: partialSource._id, product: secondProduct })).qty, 1);
    await page.getByRole('link', { name: 'Back to Organize Stock', exact: true }).click();
    await page.getByRole('link', { name: 'Orders', exact: true }).click();
    await page.getByText('Move paused', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Resume move', exact: true }).click();
    await page.getByRole('button', { name: 'Resume move', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm placed in ' + partialDestination.label, exact: true }).click();
    await page.getByRole('button', { name: 'Confirm ' + partialSource.label + ' is empty', exact: true }).click();
    await page.getByText(partialSource.label + ' is free for incoming stock', { exact: true }).waitFor();

    const { product, slots: [recoverySource] } = await seed('L', [8, 5, 6]);
    const recoveryJob = await legacyJob(await review(recoverySource), browserWorker);
    const recoveryJobId = recoveryJob.id;
    await page.goto(browserOrigin + base + '/' + recoveryJobId);
    const [first, second] = recoveryJob.steps;
    await page.getByRole('button', { name: 'Confirm placed in ' + first.destination.label, exact: true }).click();
    await page.getByRole('button', { name: 'Confirm placed in ' + second.destination.label, exact: true }).waitFor();
    await page.getByRole('button', { name: 'Report a problem', exact: true }).click();
    await page.getByLabel('What happened?').selectOption('uncertain');
    await page.getByLabel('What did you find?').fill('One roll reached the second shelf. One is still at the source.');
    await page.getByRole('button', { name: 'Send for review', exact: true }).click();
    await page.getByText('An admin is reviewing this move', { exact: true }).waitFor();

    await adminPage.reload();
    const row = adminPage.getByRole('listitem').filter({ hasText: recoverySource.label });
    await row.getByRole('button', { name: 'Review issue', exact: true }).click();
    const dialog = adminPage.getByRole('dialog', { name: 'Move · ' + recoverySource.label });
    const outcome = dialog.getByLabel('Outcome');
    const save = dialog.getByRole('button', { name: 'Save resolution', exact: true });
    await outcome.selectOption('close');
    await dialog.getByLabel('What did you verify?').fill('Verified one roll in each shelf.');
    const matches = dialog.getByRole('checkbox', { name: 'I confirmed that all stock is in its recorded locations and the quantities match.', exact: true });
    assert.equal(await matches.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    await matches.check();
    await outcome.selectOption('record_placement');
    const counts = dialog.getByRole('spinbutton', { name: 'Actual placed quantity for RIB-L', exact: true });
    const placementCheck = dialog.getByRole('checkbox', { name: /I verified the quantities in/ });
    assert.equal(await placementCheck.isChecked(), false);
    await placementCheck.check();
    assert.equal(await save.isDisabled(), true);
    await counts.fill('1');
    assert.equal(await placementCheck.isChecked(), false);
    await placementCheck.check();
    await save.click();
    await dialog.getByText('Saved in ' + second.destination.label, { exact: true }).waitFor();
    const receipt = await call(base + '/jobs/' + recoveryJobId, { actor: admin });
    assert.equal(receipt.state, 'paused');
    assert.equal(receipt.placements[1].items[0].quantity, 1);
    assert.equal((await SlotItem.findOne({ slot: recoverySource._id, product })).qty, 1);

    await Slot.updateMany({}, { $set: { isActive: false } });
    await seed('N', [2, 7]);
    const { slots: [, widerDestination] } = await seed('O', [3, 6], [1, 8]);
    await seed('R', [7, 7, 7]);
    const stagedWorker = await user('Staged', { isWorker: true });
    const { page: stagedPage } = await open(stagedWorker);
    await stagedPage.goto(browserOrigin + '/packing/make-space');
    const suggestions = stagedPage.getByRole('region', { name: 'Suggested moves' });
    const heading = suggestions.locator('article h3');
    await heading.waitFor();
    const firstRoute = await heading.innerText();
    const alternate = suggestions.getByRole('button', { name: 'Choose another' });
    await alternate.click();
    assert.notEqual(await heading.innerText(), firstRoute);
    for (let i = 0; i < 4 && await heading.innerText() !== firstRoute; i++) await alternate.click();
    assert.equal(await heading.innerText(), firstRoute);
    for (const [sourceLabel, target] of [['N1-AE1', 'N2-AE1'], ['O1-AE1', 'O8-AE1']]) {
      const title = sourceLabel.replace(/-AE1$/, '') + ' → ' + target.replace(/-AE1$/, '');
      const card = stagedPage.locator('article').filter({ has: stagedPage.getByRole('heading', { name: title, exact: true }) });
      await card.getByRole('button', { name: 'Review move' }).click();
      if (sourceLabel === 'O1-AE1') {
        await Slot.updateOne({ _id: widerDestination._id }, { $set: { returnCapacityCbm: 0.001 } });
        await stagedPage.getByRole('button', { name: 'Check slots', exact: true }).click();
        const reviewDialog = stagedPage.getByRole('dialog', { name: title });
        await reviewDialog.getByText(/This move changed/).waitFor();
        assert.equal(await reviewDialog.getByRole('button', { name: 'Check slots' }).isDisabled(), true);
        await Slot.updateOne({ _id: widerDestination._id }, { $set: { returnCapacityCbm: 0 } });
        await reviewDialog.getByRole('button', { name: 'Refresh suggestions' }).click();
        await card.getByRole('button', { name: 'Review move' }).click();
      }
      await enterCounts(stagedPage, sourceLabel === 'N1-AE1' ? [7, 2] : [6, 3]);
      for (const name of ['Placed in ' + target.replace(/-AE1$/, ''), 'Finish']) {
        await stagedPage.getByRole('button', { name, exact: true }).click();
      }
      await stagedPage.getByRole('heading', { name: 'Slot freed', exact: true }).waitFor();
      await stagedPage.getByRole('link', { name: 'Back to Organize Stock', exact: true }).click();
    }
    await stagedPage.getByText('No suitable moves right now.', { exact: true }).waitFor();
    await stagedPage.getByRole('link', { name: 'Check slots', exact: true }).click();
    await stagedPage.getByRole('heading', { name: 'Slot checks' }).waitFor();
  });
});
