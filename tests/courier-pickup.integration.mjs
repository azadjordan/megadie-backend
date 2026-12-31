import courierRoutes from '../routes/courierRoutes.js';
import Courier from '../models/courierModel.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { chromium } from 'playwright';
import Order from '../models/orderModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import Product from '../models/productModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import User from '../models/userModel.js';
import orderRoutes from '../routes/orderRoutes.js';
import packingRoutes from '../routes/packingRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import { dispatchCourierPickupNotifications } from '../utils/courierPickupNotifications.js';
import { testSessionCookies } from './helpers/sessionCookie.mjs';

const uri = process.env.COURIER_PICKUP_TEST_URI;
const frontend = process.env.COURIER_PICKUP_TEST_ORIGIN;
test('courier pickup work, booking and alerts follow the admin handoff', { skip: !uri, timeout: 60000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_courier_pickup_test(?:\?|$)/);
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'isolated-pickup-tests';
  await mongoose.connect(uri, { autoIndex: false });
  await mongoose.connection.dropDatabase();
  const app = express();
  if (frontend) {
    assert.match(frontend, /^http:\/\/localhost:\d+$/);
    app.use(cors({ origin: frontend, credentials: true }));
  }
  app.use(express.json(), cookieParser());
  app.use('/api/couriers', courierRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/packing', packingRoutes);
  app.use(errorHandler);
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const makeUser = (name, flags = {}) => User.create({ name, email: name + '@test.invalid', phoneNumber: name, password: 'test-password', approvalStatus: 'Approved', ...flags });
  const admin = await makeUser('Admin', { isAdmin: true });
  const couriers = {};
  for (const name of ['Courier A','Courier B','Courier C','Test']) {
    couriers[name] = (await Courier.create({ name, createdBy: admin._id, updatedBy: admin._id })).id;
  }
  const otherAdmin = await makeUser('Owner', { isAdmin: true });
  const worker = await makeUser('Packer', { isWorker: true });
  const driver = await makeUser('Driver', { isWorker: true });
  const customer = await makeUser('Client');
  const product = new mongoose.Types.ObjectId();
  await Product.collection.insertOne({ _id: product, name: 'Ribbon', sku: 'RIB', cbm: 1 });
  const slot = await Slot.create({ store: 'AE1', unit: 'A', position: 1, cbm: 1000 });
  await SlotItem.collection.insertOne({ product, slot: slot._id, qty: 1000, cbm: 1000 });
  const cookie = testSessionCookies();
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path, { body, actor = admin, method = body ? 'POST' : 'GET', status = 200 } = {}) {
    const response = await fetch(base + path, {
      method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173', Cookie: await cookie(actor) },
    });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload.data;
  }
  async function create({ plan, mode = 'prepare_only' } = {}) {
    const order = await Order.create({ user: customer._id, status: 'Shipping', allocationStatus: 'Allocated', orderItems: [{ product, sku: 'RIB', qty: 2, unitPrice: 10 }] });
    const allocation = await OrderAllocation.create({ order: order._id, product, slot: slot._id, qty: 2, by: admin._id });
    const id = String(order._id);
    const task = await request('/packing/orders/' + id);
    const published = await request('/packing/orders/' + id + '/send', { body: { workerId: String(worker._id), preparationMode: mode, pickupPlan: plan, deliveryDetails: { address: 'Store', contactName: 'Recipient', phoneNumber: '+971501234567' }, expectedRevision: task.version, expectedDeliveryRevision: task.deliveryRevision } });
    const picked = await request('/packing/orders/' + id + '/pick', { actor: worker, body: { allocationId: String(allocation._id), pickedQty: 2, expectedRevision: published.version } });
    return { id, number: order.orderNumber, version: picked.version };
  }
  const pack = ({ id, version }) => request('/packing/orders/' + id + '/packed', { actor: worker, body: { expectedRevision: version } });
  const read = async id => (await request('/orders/' + id)).courierPickup;
  const save = async (id, body, options = {}) => request('/orders/' + id + '/courier-pickup', { method: 'PUT', body: { expectedRevision: (await read(id)).version, ...body }, ...options });
  const courierQueue = () => request('/orders?work=courierPickup');
  const messages = [];
  const send = async message => { messages.push(message); return true; };

  const order = await create({ plan: 'courier' });
  const company = await create({ plan: 'company' });
  const combined = await create({ mode: 'prepare_deliver' });
  const legacy = await create();
  const fallback = await create();
  await Order.collection.updateOne({ _id: new mongoose.Types.ObjectId(fallback.id) }, {
    $set: { preparationMode: 'prepare_deliver' }, $unset: { deliveryWorker: '' },
  });

  assert.deepEqual(await courierQueue(), []);
  for (const fixture of [order, company, combined, legacy, fallback]) await pack(fixture);
  assert.deepEqual((await courierQueue()).map(row => [row._id, row.courierPickupState]), [[order.id, 'needs_pickup'], [legacy.id, 'review_plan']]);
  assert.equal((await request('/orders/work-summary')).courierPickup, 2);
  assert.ok((await request('/orders?work=toInvoice')).some(row => row._id === order.id));
  const deliveryWork = await request('/orders?work=toDeliver');
  assert.ok(deliveryWork.some(row => row._id === company.id && row.deliveryAction === 'handoff'));
  assert.ok(!deliveryWork.some(row => [order.id, legacy.id].includes(row._id)));
  assert.equal((await read(order.id)).nextAction, 'arrange_pickup');
  assert.equal((await read(legacy.id)).nextAction, 'choose_method');

  const retryAt = new Date();
  await dispatchCourierPickupNotifications({ now: retryAt, send: async () => false });
  await dispatchCourierPickupNotifications({ now: retryAt, send });
  assert.deepEqual(messages, []);
  await Promise.all([
    dispatchCourierPickupNotifications({ now: new Date(retryAt.getTime() + 30001), send }),
    dispatchCourierPickupNotifications({ now: new Date(retryAt.getTime() + 30001), send }),
  ]);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes(order.number));
  assert.ok(messages[0].endsWith('/admin/orders?pickup=' + order.id));

  const beforeBooking = await read(order.id);
  await save(order.id, { action:'book', courierName:'Forged' }, {status:400});
  await save(order.id, { action:'book', courierId:new mongoose.Types.ObjectId().toString() }, {status:409});
  const book = { action: 'book', courierId: couriers['Courier A'], courierName: 'Forged', expectedRevision: beforeBooking.version };
  await save(order.id, book, { actor: worker, status: 403 });
  const booked = await save(order.id, book);
  assert.equal(booked.state, 'booked');
  assert.equal(booked.booking.courier, couriers['Courier A']);
  assert.equal(booked.booking.courierName,'Courier A');
  assert.equal(booked.nextAction, 'handoff');
  assert.ok((await request('/orders?work=toDeliver')).some(row => row._id === order.id));
  assert.equal(booked.booking.bookedByName, 'Admin');
  await save(order.id, book, { actor: otherAdmin, status: 409 });
  assert.equal((await request('/orders/' + order.id, { actor: customer })).courierPickup, undefined);
  assert.deepEqual((await courierQueue()).map(row => row._id), [legacy.id]);
  assert.ok((await request('/orders/' + order.id + '/delete-preview')).warnings.some(warning => warning.includes('Courier A')));

  await request('/packing/orders/' + order.id + '/reopen', { body: { expectedRevision: (await read(order.id)).version } });
  assert.equal((await read(order.id)).state, 'review_booking');
  assert.equal((await read(order.id)).canKeepBooking, false);
  await pack({ id: order.id, version: (await read(order.id)).version });
  assert.equal((await read(order.id)).state, 'review_booking');
  assert.equal((await save(order.id, { action: 'keep' })).state, 'booked');

  const assignDriver = async workerId => request('/packing/deliveries/' + order.id + '/assignment', { body: { workerId, expectedRevision: (await read(order.id)).version } });
  await assignDriver(String(driver._id));
  assert.equal((await read(order.id)).state, 'review_booking');
  await save(order.id, { action: 'clear' });
  assert.equal((await read(order.id)).state, '');
  await assignDriver(null);
  assert.equal((await read(order.id)).state, 'needs_pickup');
  await dispatchCourierPickupNotifications({ send });
  assert.equal(messages.length, 2);

  await request('/orders/' + order.id + '/movement', { body: {
    action: 'departed', method: 'courier', courierId: couriers['Courier B'], confirmedReady: true, expectedRevision: (await read(order.id)).version,
  } });
  assert.equal((await read(order.id)).state, '');
  await dispatchCourierPickupNotifications({ send });
  assert.equal(messages.length, 2);

  await save(legacy.id, { action: 'plan', plan: 'courier' });
  assert.equal((await read(legacy.id)).state, 'needs_pickup');
  await request('/packing/orders/' + legacy.id + '/reopen', { body: { expectedRevision: (await read(legacy.id)).version } });
  assert.equal((await read(legacy.id)).state, '');
  await dispatchCourierPickupNotifications({ send });
  assert.equal(messages.length, 2);
  await pack({ id: legacy.id, version: (await read(legacy.id)).version });
  await dispatchCourierPickupNotifications({ send });
  assert.equal(messages.length, 3);

  const noMethod = await create();
  await pack(noMethod);

  await t.test('the shared Delivery dialog takes an admin from an alert through booking, handoff and receipt', { skip: !frontend }, async t => {
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) return route.continue({ url: 'http://localhost:' + server.address().port + url.pathname + url.search });
      return url.origin === frontend ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(frontend + '/admin/orders?work=courierPickup&pickup=' + legacy.id);
    await page.getByLabel('Email', { exact: true }).fill(admin.email);
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Delivery', exact: true });
    await dialog.getByRole('heading', { name: 'Needs courier pickup' }).waitFor();
    await dialog.getByRole('button', { name: 'Share with courier', exact: true }).click();
    const preview = page.getByRole('dialog', { name: 'Share with courier', exact: true });
    await preview.getByRole('button', { name: 'Copy message', exact: true }).click();
    await page.getByText('Courier message copied.', { exact: true }).waitFor();
    await preview.getByRole('button', { name: 'Back', exact: true }).click();
    assert.equal((await read(legacy.id)).state, 'needs_pickup');
    await dialog.getByRole('button', {name:'Select Courier B'}).click();
    await dialog.getByRole('button', { name: 'Confirm pickup booked', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Confirm handoff' }).waitFor();
    await dialog.getByText('Booked with Courier B').waitFor();
    assert.equal((await request('/orders/' + legacy.id + '/movement')).isOut, false);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Courier pickup 1', exact: true }).waitFor();

    const unplanned = page.getByRole('article', { name: 'Order ' + noMethod.number, exact: true });
    await unplanned.getByRole('button', { name: 'Choose delivery method', exact: true }).click();
    await dialog.getByRole('radio', { name: 'Company delivery', exact: true }).check();
    await dialog.getByRole('button', { name: 'Save delivery method', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Confirm handoff' }).waitFor();
    assert.equal((await read(noMethod.id)).plan, 'company');
    assert.equal(await page.getByRole('dialog').count(), 1);
    assert.equal(new URL(page.url()).pathname, '/admin/orders');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Courier pickup 0', exact: true }).waitFor();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: /^All orders/ }).click();
    const bookedRow = page.getByRole('row').filter({ hasText: legacy.number });
    await bookedRow.getByText('Awaiting courier pickup', { exact: true }).waitFor();
    await bookedRow.getByText('Courier B', { exact: true }).waitFor();
    await bookedRow.getByRole('button', { name: 'Confirm handoff', exact: true }).click();
    await dialog.getByRole('button', { name: 'Mark out for delivery', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Confirm receipt', exact: true }).waitFor();
    const departed = await request('/orders/' + legacy.id + '/movement');
    assert.equal(departed.isOut, true);
    assert.equal(departed.movement.handler, 'Courier B');
    assert.equal(departed.movement.courier, couriers['Courier B']);
    await dialog.getByRole('button', { name: 'Confirm receipt', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Delivery history', exact: true }).waitFor();
    assert.equal((await request('/orders/' + legacy.id)).status, 'Delivered');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();

    await page.goto(frontend + '/admin/orders/' + legacy.id);
    await page.getByRole('button', { name: 'Delivery history', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Delivery history', exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/admin/orders/' + legacy.id);
    assert.deepEqual(errors, []);
  });
});
