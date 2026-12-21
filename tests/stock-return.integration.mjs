import test from 'node:test';
import assert from 'node:assert/strict';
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
import StockReturn from '../models/stockReturnModel.js';
import User from '../models/userModel.js';
import orderRoutes from '../routes/orderRoutes.js';
import packingRoutes from '../routes/packingRoutes.js';
import slotRoutes from '../routes/slotRoutes.js';
import slotItemRoutes from '../routes/slotItemRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import { dispatchStockReturnNotifications } from '../utils/stockReturnNotifications.js';
import { testSessionCookies } from './helpers/sessionCookie.mjs';
import { workWindow, workerWorkExpiresAt } from '../utils/workerWorkWindow.js';

const uri = process.env.STOCK_RETURN_TEST_URI;
const frontend = process.env.STOCK_RETURN_TEST_ORIGIN;
const origin = frontend || 'http://localhost:5173';
const id = value => String(value._id || value);

test('authorized stock returns preserve quantities, custody, and history', { skip: !uri, timeout: 90000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_stock_return_test(?:\?|$)/);
  assert.match(origin, /^http:\/\/localhost:\d+$/);
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'isolated-stock-return-tests';
  await mongoose.connect(uri, { autoIndex: false });
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(cors({ origin, credentials: true }), express.json(), cookieParser());
  app.use('/api/orders', orderRoutes);
  app.use('/api/packing', packingRoutes);
  app.use('/api/slots', slotRoutes);
  app.use('/api/slot-items', slotItemRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use(errorHandler);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await OrderAllocation.createIndexes();
  await StockReturn.createIndexes();
  await SlotItem.createIndexes();
  const makeUser = (name, flags = {}) => User.create({
    name, email: name + '@test.invalid', phoneNumber: name, password: 'test-password', approvalStatus: 'Approved', ...flags,
  });
  const admin = await makeUser('Admin', { isAdmin: true });
  const worker = await makeUser('Returns', { isWorker: true });
  const packer = await makeUser('Packer', { isWorker: true });
  const customer = await makeUser('Client');
  const cookie = testSessionCookies();
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  let nextSlot = 0;

  async function request(path, { body, actor = admin, method = body ? 'POST' : 'GET', status = 200, raw = false } = {}) {
    const result = await fetch(base + path, { method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: await cookie(actor) } });
    const data = await result.json();
    assert.equal(result.status, status, JSON.stringify(data));
    return raw ? data : data.data ?? data;
  }

  const slot = capacity => {
    const index = nextSlot++;
    return Slot.create({ store: 'AE1', unit: String.fromCharCode(65 + Math.floor(index / 16)), position: index % 16 + 1, cbm: capacity });
  };
  async function fixture({ picked = [5, 2], dispatched = false, manual = false, packed = false } = {}) {
    const product = new mongoose.Types.ObjectId();
    await Product.collection.insertOne({ _id: product, name: 'Ribbon', sku: 'RIB-' + nextSlot, packingUnit: 'roll', cbm: 1 });
    const first = await slot(32), second = await slot(30), alternate = await slot(4);
    for (const [source, qty] of [[first, 18], [second, 10]]) {
      await SlotItem.create({ product, slot: source._id, qty });
      await Slot.updateOne({ _id: source._id }, { $set: { occupiedCbm: qty } });
    }
    const order = await Order.create({ user: customer._id, status: 'Shipping', allocationStatus: 'Allocated',
      orderItems: [{ product, sku: 'RIB', qty: 20, unitPrice: 1 }],
      ...(manual ? {} : { packingWorker: packer._id, packingSentAt: new Date() }),
      ...(packed ? { packedAt: new Date(), packedBy: packer._id } : {}),
      ...(dispatched ? { deliveryMovement: { departedAt: new Date(), method: 'company', handler: packer.name }, deliveryWorker: packer._id } : {}),
    });
    const a = await OrderAllocation.create({ order: order._id, product, slot: first._id, qty: 13, pickedQty: picked[0], by: admin._id });
    const b = await OrderAllocation.create({ order: order._id, product, slot: second._id, qty: 7, pickedQty: picked[1], by: admin._id });
    return { order, product, first, second, alternate, a, b, path: '/orders/' + id(order) + '/stock-return' };
  }

  const start = async (f, entries = {}, status = 200) => {
    const preview = await request(f.path);
    return request(f.path, { status, body: { version: preview.version, assignee: id(worker), confirmedCustody: true, ...entries } });
  };

  await t.test('stages, alternate placement, confirmed loss and release are reconciled exactly once', async () => {
    const f = await fixture();
    const otherOrder = await Order.create({ user: customer._id, status: 'Shipping',
      orderItems: [{ product: f.product, sku: 'RIB', qty: 3, unitPrice: 1 }] });
    await OrderAllocation.create({ order: otherOrder._id, product: f.product, slot: f.first._id, qty: 3 });
    let task = await start(f);
    const path = '/packing/returns/' + task.id;
    const change = async (action, fields = {}, actor = worker, status = 200) => {
      const result = await request(path, { actor, status, body: { version: task.version, action, ...fields } });
      if (status === 200) task = result;
      return result;
    };
    await request(path, { actor: packer, status: 404 });
    await StockReturn.collection.updateOne({ _id: new mongoose.Types.ObjectId(task.id) }, { $set: { createdAt: new Date(Date.now() - 10 * 86400000) } });
    assert.equal((await request(path, { actor: worker })).state, 'active');
    await request('/orders/' + id(f.order), { actor: worker, status: 403 });
    assert.equal((await request('/orders?work=returns'))[0]._id, id(f.order));
    assert.ok(!(await request('/orders?work=preparation')).some(order => order._id === id(f.order)));
    assert.equal((await request('/packing/my-work', { actor: worker })).groups.todo.data[0].returnId, task.id);
    await request('/orders/' + id(f.order) + '/cancel', { body: {}, status: 409 });
    await request('/orders/' + id(f.order), { method: 'DELETE', status: 409 });
    await request('/orders/' + id(f.order) + '/allocations/' + id(f.a), { method: 'DELETE', status: 409 });
    await request('/orders/' + id(f.order) + '/movement', { body: { action: 'departed', expectedRevision: 1, confirmedReady: true }, status: 409 });
    await change('finish', { confirmedRelease: true }, worker, 409);
    await change('quantity', { allocation: id(f.a), slotId: id(f.first), quantity: 2 });
    const stale = task.version;
    await change('issue', { allocation: id(f.a), slotId: id(f.first), quantity: 3, kind: 'full', confirmedStaged: true });
    await request(path, { actor: worker, status: 409,
      body: { version: stale, action: 'quantity', allocation: id(f.a), slotId: id(f.first), quantity: 4 } });
    const alerts = [];
    const send = async message => { alerts.push(message); return true; };
    await dispatchStockReturnNotifications({ send });
    await dispatchStockReturnNotifications({ send });
    assert.equal(alerts.length, 1);
    await change('resolve', { allocation: id(f.a), resolution: 'alternate', targetSlot: id(f.alternate), confirmedSpace: true, note: 'Verified space.' }, worker, 403);
    await change('resolve', { allocation: id(f.a), resolution: 'alternate', targetSlot: id(f.alternate), confirmedSpace: true, note: 'Verified space.' }, admin);
    assert.equal((await Slot.findById(f.alternate)).returnCapacityCbm, 3);
    await request('/slots/' + id(f.alternate), { method: 'PUT', status: 409, body: { isActive: false } });
    await request('/slot-items/correct-count', { body: { productId: id(f.product), slotId: id(f.alternate), actualQty: 3 }, status: 409 });
    await change('quantity', { allocation: id(f.a), slotId: id(f.alternate), quantity: 3 });
    await change('issue', { allocation: id(f.b), slotId: id(f.second), quantity: 2, kind: 'missing' });
    await change('resolve', { allocation: id(f.b), resolution: 'lost', note: 'Counted carton and returns area.' }, admin);
    assert.equal(await OrderAllocation.countDocuments({ order: f.order._id }), 2);
    assert.equal((await SlotItem.findOne({ slot: f.first._id })).qty, 18);
    await SlotItem.updateOne({ slot: f.first._id, product: f.product }, { $set: { qty: 12 } });
    await change('finish', { confirmedRelease: true }, worker, 409);
    assert.equal((await Slot.findById(f.alternate)).returnCapacityCbm, 3);
    assert.equal(await InventoryMovement.countDocuments({ order: f.order._id }), 0);
    await SlotItem.updateOne({ slot: f.first._id, product: f.product }, { $set: { qty: 18 } });
    const finish = () => request(path, { actor: worker, body: { version: task.version, action: 'finish', confirmedRelease: true } });
    const [completed, retry] = await Promise.all([finish(), finish()]);
    assert.equal(completed.state, 'completed');
    assert.equal(retry.completedAt, completed.completedAt);
    assert.deepEqual(retry, completed);
    assert.equal(completed.expiresAt, workerWorkExpiresAt(completed.completedAt).toISOString());
    assert.deepEqual(completed.lines, []);
    assert.deepEqual(completed.releaseUnits, []);
    for (const key of ['orderId', 'orderNumber', 'carton', 'assignedTo', 'authorizedBy', 'activity', 'completedBy']) {
      assert.equal(Object.hasOwn(completed, key), false, key);
    }
    assert.equal(await OrderAllocation.countDocuments({ order: f.order._id }), 0);
    assert.equal(await OrderAllocation.countDocuments({ order: otherOrder._id, qty: 3 }), 1);
    for (const [source, qty] of [[f.first, 15], [f.second, 8], [f.alternate, 3]]) {
      assert.equal((await SlotItem.findOne({ slot: source._id, product: f.product })).qty, qty);
      assert.equal((await Slot.findById(source)).occupiedCbm, qty);
    }
    assert.equal((await Slot.findById(f.alternate)).returnCapacityCbm, 0);
    assert.deepEqual((await InventoryMovement.find({ order: f.order._id }).distinct('type')).sort(), ['ADJUST_OUT', 'MOVE', 'RELEASE']);
    assert.equal(await InventoryMovement.countDocuments({ order: f.order._id }), 4);
    await dispatchStockReturnNotifications({ send });
    assert.match(alerts.at(-1), /Stock released/);
    const preview = await request('/orders/' + id(f.order) + '/delete-preview');
    assert.equal(preview.stock.requiresPhysicalReturn, false);
    await request('/orders/' + id(f.order), { method: 'DELETE', body: { expectedRevision: preview.order.version } });
    assert.deepEqual(await request(path, { actor: worker }), completed);
    assert.equal((await request(path)).lines[0].alternates[0].label, f.alternate.label);
    await request(path, { actor: packer, status: 404 });
    const recent = await request('/packing/returns/recent?all=1&page=99', { actor: worker, raw: true });
    assert.equal(recent.completedCount, 1);
    assert.deepEqual(recent.data, []);
    assert.equal(recent.refreshAt, workerWorkExpiresAt(workWindow('last3').start).toISOString());
    const cutoff = workWindow('last3').start;
    await StockReturn.collection.updateOne({ _id: new mongoose.Types.ObjectId(task.id) }, { $set: { completedAt: cutoff } });
    assert.equal((await request(path, { actor: worker })).state, 'completed');
    await StockReturn.collection.updateOne({ _id: new mongoose.Types.ObjectId(task.id) }, { $set: { completedAt: new Date(+cutoff - 1) } });
    await request(path, { actor: worker, status: 404 });
    await request(path, { actor: worker, status: 404, body: { version: task.version, action: 'finish', confirmedRelease: true } });
    assert.equal((await request('/packing/returns/recent', { actor: worker, raw: true })).completedCount, 0);
    assert.equal((await request(path)).lines[0].alternates[0].label, f.alternate.label);
    assert.equal((await request('/packing/returns/recent?all=1'))[0].id, task.id);
  });

  await t.test('discrepancy intake, reassignment, and manually verified picks', async () => {
    const f = await fixture({ dispatched: true });
    await start(f, {}, 409);
    const task = await start(f, { receivedWithDiscrepancy: true, confirmedNoneInTransit: true, custodyNote: 'Carton at store. Two items require a count.' });
    const path = '/packing/returns/' + task.id;
    assert.equal((await Order.findById(f.order._id)).deliveryMovement.returnedAt, undefined);
    const handover = await request(path, { body: { action: 'reassign', version: task.version,
      assignee: id(packer), confirmedHandover: true } });
    await request(path, { actor: worker, status: 404 });
    assert.equal(handover.assignedTo, packer.name);
    const other = await fixture({ manual: true, picked: [0, 0] });
    await start(other, {}, 400);
    const recorded = await start(other, { manualCounts: { [id(other.a)]: 3, [id(other.b)]: 0 } });
    assert.equal(recorded.lines[0].quantity, 3);
    assert.equal((await OrderAllocation.findById(other.a._id)).pickedQty, 3);
  });

  await t.test('a complete carton can be assigned without entering individual quantities', async () => {
    const recorded = await fixture({ picked: [13, 7], packed: true });
    const recordedPreview = await request(recorded.path);
    assert.equal(recordedPreview.manual, false);
    assert.equal(recordedPreview.needsCustody, false);
    await start(recorded, { confirmedCustody: false, useReservedQuantities: true }, 409);
    const returnFromPicks = await start(recorded, { confirmedCustody: false });
    assert.deepEqual(returnFromPicks.lines.map(line => line.quantity), [13, 7]);

    const manual = await fixture({ picked: [0, 0], manual: true });
    await OrderAllocation.updateOne({ _id: manual.b._id }, { $set: { qty: 6 } });
    assert.equal((await request(manual.path)).canUseReserved, false);
    await start(manual, { confirmedCustody: false, useReservedQuantities: true }, 409);
    assert.equal((await OrderAllocation.findById(manual.a._id)).pickedQty, 0);
    await OrderAllocation.updateOne({ _id: manual.b._id }, { $set: { qty: 7 } });
    assert.equal((await request(manual.path)).canUseReserved, true);

    const returnFromReservations = await start(manual, { confirmedCustody: false, useReservedQuantities: true });
    assert.deepEqual(returnFromReservations.lines.map(line => line.quantity), [13, 7]);
    assert.deepEqual(returnFromReservations.lines.map(line => line.slotLabel), [manual.first.label, manual.second.label]);
    assert.equal(await OrderAllocation.countDocuments({ order: manual.order._id }), 2);
    assert.equal((await SlotItem.findOne({ slot: manual.first._id, product: manual.product })).qty, 18);
  });

  await t.test('admin can resume only after a completed return and a fresh reservation is required', async () => {
    const f = await fixture({ picked: [2, 0] });
    const task = await start(f, { assignee: 'self' });
    const path = '/packing/returns/' + task.id;
    await request(path, { status: 409, body: { action: 'resume', version: task.version, confirmedResume: true } });
    const saved = await request(path, { body: { action: 'quantity', version: task.version,
      allocation: id(f.a), slotId: id(f.first), quantity: 2 } });
    const complete = await request(path, { body: { action: 'finish', version: saved.version, confirmedRelease: true } });
    const resumed = await request(path, { body: { action: 'resume', version: complete.version, confirmedResume: true } });
    assert.equal(resumed.state, 'completed');
    const order = await Order.findById(f.order);
    assert.equal(order.stockReturn, undefined);
    assert.equal(order.packingSentAt, undefined);
    assert.equal(order.allocationStatus, 'Unallocated');
    await request('/orders/' + id(f.order) + '/allocations/reserve-all', { body: {} });
    assert.equal((await Order.findById(f.order)).allocationStatus, 'Allocated');
  });

  await t.test('a large checklist releases all source reservations without changing same-slot stock', async () => {
    const source = await slot(300);
    const products = Array.from({ length: 48 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(), name: 'Ribbon ' + index, sku: 'LARGE-' + index, packingUnit: 'roll', cbm: 1,
    }));
    await Product.collection.insertMany(products);
    await SlotItem.insertMany(products.map(product => ({ product: product._id, slot: source._id, qty: 5, cbm: 5 })));
    const order = await Order.create({ user: customer._id, status: 'Shipping', allocationStatus: 'Allocated',
      packingWorker: worker._id, packingSentAt: new Date(),
      orderItems: products.map(product => ({ product: product._id, sku: product.sku, qty: 4, unitPrice: 1 })),
    });
    await OrderAllocation.insertMany(products.map(product => ({
      order: order._id, product: product._id, slot: source._id, qty: 4, pickedQty: 2,
    })));
    let task = await start({ path: '/orders/' + id(order) + '/stock-return' });
    const path = '/packing/returns/' + task.id;
    for (const line of task.lines) {
      task = await request(path, { actor: worker, body: { version: task.version, action: 'quantity',
        allocation: line.allocation, slotId: id(source), quantity: 2 } });
    }
    assert.equal(task.summary.checked, products.length);
    task = await request(path, { actor: worker, body: { version: task.version, action: 'finish', confirmedRelease: true } });
    assert.equal(task.state, 'completed');
    assert.equal(await OrderAllocation.countDocuments({ order: order._id }), 0);
    assert.equal(await SlotItem.countDocuments({ slot: source._id, qty: 5 }), products.length);
    assert.equal(await InventoryMovement.countDocuments({ order: order._id, type: 'RELEASE' }), products.length);
  });

  await t.test('mobile admin assignment through worker completion and history', { skip: !frontend }, async t => {
    const f = await fixture({ picked: [0, 0], manual: true });
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    async function pageFor(actor, path) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/api/')) return route.continue({ url: 'http://localhost:' + server.address().port + url.pathname + url.search });
        return url.origin === origin ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(origin + path);
      await page.getByLabel('Email', { exact: true }).fill(actor.email);
      await page.getByLabel('Password', { exact: true }).fill('test-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      return page;
    }
    const owner = await pageFor(admin, '/admin/orders/' + id(f.order) + '?tab=stock');
    await owner.getByRole('button', { name: 'Start return to slots', exact: true }).click();
    const assign = owner.getByRole('dialog', { name: 'Assign return', exact: true });
    await assign.getByLabel('Return assigned to').selectOption(id(worker));
    assert.equal(await assign.getByRole('spinbutton').count(), 0);
    assert.equal(await assign.getByRole('checkbox', { name: /Picking has stopped/ }).count(), 0);
    await assign.getByRole('button', { name: 'Only some items were picked' }).click();
    assert.equal(await assign.getByRole('spinbutton').count(), 2);
    assert.ok(await assign.getByRole('button', { name: 'Assign return', exact: true }).isDisabled());
    await assign.getByRole('button', { name: 'Use all reserved quantities' }).click();
    await assign.getByRole('button', { name: 'Assign return', exact: true }).click();
    await owner.waitForURL('**/admin/returns/*');
    const employee = await pageFor(worker, '/packing');
    const card = employee.getByRole('article').filter({ hasText: f.order.orderNumber.split('-').at(-1) });
    await card.getByRole('link', { name: 'Start return' }).click();
    const firstSlot = employee.getByRole('region', { name: f.first.label, exact: true });
    await firstSlot.getByRole('button', { name: 'Mark returned', exact: true }).click();
    await firstSlot.getByRole('button', { name: 'Undo', exact: true }).click();
    await firstSlot.getByRole('button', { name: 'Mark returned', exact: true }).click();
    await employee.getByRole('region', { name: f.second.label, exact: true }).getByRole('button', { name: 'Mark returned', exact: true }).click();
    await employee.getByRole('button', { name: 'Finish return', exact: true }).click();
    await employee.getByRole('button', { name: 'Finish & release', exact: true }).click();
    await employee.getByRole('heading', { name: 'Return completed', exact: true }).waitFor();
    assert.equal(await employee.getByRole('region', { name: f.first.label, exact: true }).count(), 0);
    assert.equal(await employee.getByRole('searchbox', { name: 'Find a SKU or slot' }).count(), 0);
    const returnUrl = employee.url();
    await employee.getByRole('link', { name: 'Back to recent orders' }).click();
    const history = employee.getByRole('region', { name: 'Completed returns' });
    await history.locator('[aria-label="Recent completed return count"]').waitFor();
    await employee.waitForFunction(() => /^\d+$/.test(document.querySelector('[aria-label="Recent completed return count"]')?.textContent || ''));
    assert.equal(await history.getByRole('link').count(), 0);
    await employee.goto(returnUrl);
    await employee.getByRole('heading', { name: 'Return completed', exact: true }).waitFor();
    assert.equal(await employee.getByText(f.order.orderNumber, { exact: false }).count(), 0);
    const taskId = returnUrl.split('/').at(-1);
    await StockReturn.collection.updateOne({ _id: new mongoose.Types.ObjectId(taskId) },
      { $set: { completedAt: new Date(+workWindow('last3').start - 1) } });
    await employee.reload();
    await employee.getByText('This return is no longer available to your account.', { exact: true }).waitFor();
    assert.equal(await OrderAllocation.countDocuments({ order: f.order._id }), 0);
  });
});
