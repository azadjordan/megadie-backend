import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import User from '../models/userModel.js';
import Order from '../models/orderModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import Product from '../models/productModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import WorkerWork from '../models/workerWorkModel.js';
import { WorkerEvidence, WorkerEvidencePhoto } from '../models/workerEvidenceModel.js';
import packingRoutes from '../routes/packingRoutes.js';
import orderRoutes from '../routes/orderRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { cleanupWorkerEvidencePhotos } from '../utils/workerEvidence.js';
import { dispatchCourierPickupNotifications } from '../utils/courierPickupNotifications.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import { testSessionCookies } from './helpers/sessionCookie.mjs';

const uri = process.env.WORKER_EVIDENCE_TEST_URI;
const browserOrigin = process.env.WORKER_EVIDENCE_TEST_FRONTEND;
test('photo evidence stays with the worker completion and expires independently', { skip: !uri, timeout: 90000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_worker_evidence_test(?:\?|$)/);
  if (browserOrigin) assert.equal(browserOrigin, 'http://localhost:5174');
  process.env.JWT_SECRET = 'isolated-evidence-test';
  process.env.NODE_ENV = 'production';
  process.env.WORKER_EVIDENCE_ENABLED = 'true';
  process.env.WORKER_EVIDENCE_BUCKET = 'isolated-worker-evidence-test';
  const objects = new Map();
  let storageFailure = false;
  t.mock.method(S3Client.prototype, 'send', async command => {
    assert.equal(command.input.Bucket, process.env.WORKER_EVIDENCE_BUCKET);
    const { Key } = command.input;
    if (storageFailure && command instanceof PutObjectCommand) throw new Error('Storage temporarily unavailable');
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.ContentType, 'image/jpeg');
      objects.set(Key, command.input.Body);
    } else if (command instanceof GetObjectCommand) {
      return { Body: { transformToByteArray: async () => objects.get(Key) } };
    } else if (command instanceof DeleteObjectCommand) objects.delete(Key);
    else assert.fail('Unexpected storage operation');
  });
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();
  await Promise.all([OrderAllocation, WorkerWork, WorkerEvidence, WorkerEvidencePhoto].map(model => model.createIndexes()));
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  const makeUser = (name, role = {}) => User.create({
    name, email: name + '@test.invalid', phoneNumber: name, password: 'test-password', approvalStatus: 'Approved', ...role,
  });
  const [admin, packer, driver, customer] = await Promise.all([
    makeUser('Owner', { isAdmin: true }), makeUser('Packer', { isWorker: true }),
    makeUser('Driver', { isWorker: true }), makeUser('Customer'),
  ]);
  const app = express();
  if (browserOrigin) app.use(cors({ origin: browserOrigin, credentials: true }));
  app.use(express.json(), cookieParser());
  app.use('/api/packing', packingRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(browserOrigin ? 59997 : 0, '127.0.0.1', () => resolve(listener));
    listener.on('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cookie = testSessionCookies();
  const api = async (path, { actor = admin, method = 'GET', body, raw } = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
      method, headers: { Cookie: await cookie(actor), Origin: 'http://localhost:5173',
        'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
    const json = response.headers.get('content-type')?.includes('application/json');
    return { status: response.status, data: json ? await response.json() : Buffer.from(await response.arrayBuffer()), headers: response.headers };
  };
  const ok = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.data)); return response.data.data; };
  const listRow = async order => ok(await api('/orders?search=' + encodeURIComponent(order.orderNumber))).find(row => row._id === order.id);
  const picture = await sharp({ create: { width: 32, height: 20, channels: 3, background: '#c79f60' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'Private camera data' } } }).png().toBuffer();
  const batchDate = new Date();
  let position = 0;
  const fixture = async ({ courier = false } = {}) => {
    const product = new mongoose.Types.ObjectId();
    await Product.collection.insertOne({ _id: product, sku: 'TEST-' + product, name: 'Test ribbon', cbm: 1 });
    const slot = await Slot.create({ store: 'AE1', unit: 'A', position: ++position, cbm: 1000 });
    await SlotItem.collection.insertOne({ product, slot: slot._id, qty: 20 });
    const order = await Order.create({
      user: customer._id, status: 'Shipping', orderItems: [{ product, qty: 3, sku: 'TEST-' + product, unitPrice: 10 }], totalPrice: 30,
      allocationStatus: 'Allocated', packingWorker: packer._id, packingSentAt: batchDate, preparationMode: 'prepare_only',
      deliveryWorker: courier ? null : driver._id, pickupPlan: courier ? 'courier' : 'company',
      deliveryDetails: { contactName: 'Test Customer', phoneNumber: '0500000000', address: 'Warehouse entrance test' },
    });
    await OrderAllocation.create({ order: order._id, product, slot: slot._id, by: admin._id, qty: 3, pickedQty: 3 });
    return order;
  };

  const courier = await fixture({ courier: true });
  assert.equal(ok(await api('/orders/' + courier.id)).hasWorkerWork, false);
  const unpackedRow = await listRow(courier);
  assert.equal(unpackedRow.hasWorkerWork, false);
  assert.equal(unpackedRow.packingEvidenceMode, undefined);
  const packPath = '/packing/orders/' + courier.id + '/packed';
  const packAttempt = randomUUID();
  const packProof = { attemptId: packAttempt, mode: 'unavailable', note: ' Camera would not open. ', photos: [] };
  assert.equal((await api(packPath, { actor: packer, method: 'POST', body: { expectedRevision: 0 } })).status, 400);
  assert.equal((await api(packPath, { actor: packer, method: 'POST', body: { expectedRevision: 0, evidence: { ...packProof, note: ' ' } } })).status, 400);
  assert.equal((await api(packPath, { actor: driver, method: 'POST', body: { expectedRevision: 0, evidence: packProof } })).status, 403);
  const packBody = { expectedRevision: 0, evidence: packProof };
  const firstAttempts = await Promise.all([1, 2].map(() => api(packPath, { actor: packer, method: 'POST', body: packBody })));
  for (const result of firstAttempts) ok(result);
  assert.equal(await WorkerWork.countDocuments({ order: courier._id }), 1);
  assert.equal(await WorkerEvidence.countDocuments({ order: courier._id }), 1);
  assert.equal(ok(await api('/packing/evidence/' + courier.id + '/packed/' + packAttempt, { actor: packer })).status, 'confirmed');
  assert.equal(ok(await api('/packing/evidence/' + courier.id + '/packed/' + packAttempt, { actor: driver })).status, 'pending');
  const sent = [];
  await dispatchCourierPickupNotifications({ send: async message => { sent.push(message); return true; } });
  await dispatchCourierPickupNotifications({ send: async message => { sent.push(message); return true; } });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Arrange courier pickup/);
  assert.equal(ok(await api('/packing/evidence/history?orderId=' + courier.id)).events[0].evidence.note, 'Camera would not open.');
  assert.equal((await api('/packing/evidence/history?orderId=' + courier.id, { actor: packer })).status, 403);
  assert.equal((await listRow(courier)).packingEvidenceMode, 'unavailable');

  const courierTaskPath = '/packing/orders/' + courier.id;
  const courierVersion = ok(await api(courierTaskPath)).version;
  const reopened = ok(await api(courierTaskPath + '/reopen', { method: 'POST', body: { expectedRevision: courierVersion } }));
  assert.equal((await listRow(courier)).packingEvidenceMode, undefined);
  process.env.WORKER_EVIDENCE_ENABLED = 'false';
  try {
    ok(await api(packPath, { actor: packer, method: 'POST', body: { expectedRevision: reopened.version } }));
  } finally {
    process.env.WORKER_EVIDENCE_ENABLED = 'true';
  }
  assert.equal((await listRow(courier)).packingEvidenceMode, 'none');

  const adminPacked = await fixture();
  ok(await api('/packing/orders/' + adminPacked.id + '/packed', { method: 'POST', body: { expectedRevision: 0 } }));
  const adminPackedRow = await listRow(adminPacked);
  assert.ok(adminPackedRow.packedAt);
  assert.equal(adminPackedRow.packingEvidenceMode, undefined);

  const order = await fixture();
  const packingAttempt = randomUUID();
  const uploadPath = '/packing/evidence/' + order.id + '/packed/' + packingAttempt + '?revision=0';
  const upload = (raw, actor = packer) => api(uploadPath, { actor, method: 'POST', raw });
  assert.equal((await upload(picture, driver)).status, 403);
  assert.equal((await upload(Buffer.from('invalid image'))).status, 422);
  storageFailure = true;
  assert.equal((await upload(picture)).status, 503);
  assert.equal((await Order.findById(order._id)).packedAt, undefined);
  storageFailure = false;
  const { photoId } = ok(await upload(picture), 201);
  assert.equal((await api('/packing/evidence/photos/' + photoId)).status, 404);
  const cartonId = ok(await upload(picture), 201).photoId;
  const packedBody = { expectedRevision: 0, evidence: { attemptId: packingAttempt, mode: 'photos', note: 'Two cartons.',
    photos: [photoId, cartonId], categories: ['products','carton'] } };
  for (const categories of [undefined, ['products'], ['products','delivery'], ['carton','carton']]) {
    const body = { ...packedBody, evidence: { ...packedBody.evidence, categories } };
    assert.equal((await api('/packing/orders/' + order.id + '/packed', { actor: packer, method: 'POST', body })).status, 400);
  }
  ok(await api('/packing/orders/' + order.id + '/packed', { actor: packer, method: 'POST', body: packedBody }));
  assert.equal(ok(await api('/orders/' + order.id)).hasWorkerWork, true);
  const listedOrder = await listRow(order);
  assert.equal(listedOrder.hasWorkerWork, true);
  assert.equal(listedOrder.packingEvidenceMode, 'photos');
  assert.ok(!JSON.stringify(listedOrder).includes('Two cartons.'));
  assert.ok(!JSON.stringify(listedOrder).includes(photoId));
  const download = await api('/packing/evidence/photos/' + photoId);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  const metadata = await sharp(download.data).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.exif, undefined);
  for (const actor of [packer, driver, customer]) assert.equal((await api('/packing/evidence/photos/' + photoId, { actor })).status, 403);
  const customerOrder = ok(await api('/orders/' + order.id, { actor: customer }));
  assert.equal(customerOrder.evidence, undefined);
  assert.equal(customerOrder.hasWorkerWork, undefined);
  const taskPath = '/packing/deliveries/' + order.id;
  const move = body => api(taskPath + '/movement', { actor: driver, method: 'POST', body });
  let task = ok(await api(taskPath, { actor: driver }));
  assert.equal(task.workerEvidenceEnabled, true);
  task = ok(await move({ action: 'departed', expectedRevision: task.version }));
  const receiptBody = { action: 'delivered', expectedRevision: task.version, confirmedReceived: true, evidence: {
    attemptId: randomUUID(), mode: 'unavailable', note: 'Reception prohibits photography.',
  } };
  assert.equal((await move({ ...receiptBody, confirmedReceived: false })).status, 400);
  ok(await move(receiptBody));
  ok(await move(receiptBody));
  let history = ok(await api('/packing/evidence/history?orderNumber=' + order.orderNumber.toLowerCase()));
  assert.deepEqual(history.events.map(event => [event.stage, event.worker, event.evidence.mode]), [
    ['delivered', driver.name, 'unavailable'], ['packed', packer.name, 'photos'],
  ]);
  assert.deepEqual(history.events[1].evidence.photos, [photoId, cartonId]);
  assert.deepEqual(history.events[1].evidence.categories, ['products', 'carton']);
  assert.deepEqual(history.shareable, []);

  let current = ok(await api('/orders/' + order.id + '/movement'));
  current = ok(await api('/orders/' + order.id + '/movement', { method: 'POST', body: {
    action: 'corrected', expectedRevision: current.version, note: 'Wrong confirmation', confirmedCorrection: true,
  } }));
  history = ok(await api('/packing/evidence/history?orderId=' + order.id));
  assert.equal(history.events[0].voidReason, 'delivery_corrected');
  assert.equal(history.events[0].evidence.note, 'Reception prohibits photography.');
  assert.equal(ok(await api('/packing/evidence/' + order.id + '/delivered/' + receiptBody.evidence.attemptId, { actor: driver })).status, 'corrected');

  const stored = await WorkerEvidencePhoto.findById(photoId);
  const packed = history.events[1];
  assert.equal(+stored.expiresAt - +new Date(packed.completedAt), 90 * 86400000);
  await WorkerEvidence.updateOne({ order: order._id, stage: 'packed' }, { $set: { expiresAt: new Date(0) } });
  await WorkerEvidencePhoto.updateMany({ _id: { $in: [photoId, cartonId] } }, { $set: { expiresAt: new Date(0) } });
  await cleanupWorkerEvidencePhotos();
  assert.equal(objects.size, 0);
  assert.equal((await api('/packing/evidence/photos/' + photoId)).status, 404);
  history = ok(await api('/packing/evidence/history?orderId=' + order.id));
  assert.deepEqual(history.events[1].evidence, { mode: 'expired', note: 'Two cartons.', photos: [] });
  assert.equal((await listRow(order)).packingEvidenceMode, 'expired');
  const report = ok(await api('/packing/recent-work?workerId=' + packer.id));
  assert.equal(report.find(card => card.orderId === order.id).work[0].evidenceMode, 'expired');
  await Order.deleteOne({ _id: order._id });
  assert.equal(ok(await api('/packing/evidence/history?orderNumber=' + order.orderNumber)).events.length, 2);

  await t.test('optional pickup is replaceable only by the current packer and never changes work credit', async () => {
    const f = await fixture({ courier: true });
    const attemptId = randomUUID();
    const base = '/packing/evidence/' + f.id;
    const uploadAt = async (attempt, state, actor = packer) => api(base + '/pickup/' + attempt + '?revision=' + state.revision + '&photoRevision=' + state.photoRevision, { actor, method: 'POST', raw: picture });
    const stagePhoto = async () => ok(await api(base + '/packed/' + attemptId + '?revision=0', {actor: packer, method: 'POST', raw: picture}), 201).photoId;
    const carton = await stagePhoto(), original = await stagePhoto();
    const pack = evidence => api('/packing/orders/' + f.id + '/packed', { actor: packer, method: 'POST', body: {expectedRevision: 0, evidence} });
    const proof = { attemptId, mode:'photos', photos:[carton,original], categories:['carton','pickup_location'] };
    assert.equal((await pack(proof)).status, 400);
    proof.missing = {products:'Carton already sealed'};
    ok(await pack(proof));
    const before = await Order.findById(f.id);
    const receipt = await WorkerWork.findOne({order:f.id}).lean();
    const history = async () => ok(await api('/packing/evidence/history?orderId=' + f.id));
    const card = async () => ok(await api('/packing/recent-work?period=packedReview',{actor:packer})).find(c=>c.orderId===f.id);
    const start = await history();
    assert.equal(start.events[0].evidence.missing.products,proof.missing.products);
    assert.equal((await listRow(f)).packingEvidenceMode, 'partial');
    assert.equal((await api(base + '/pickup/' + randomUUID() + '?revision=1&photoRevision=0', {
      actor: customer, method: 'POST', raw: picture,
    })).status, 403);
    assert.deepEqual(start.shareable.map(p=>p.photoId),[carton, original]);
    await WorkerEvidence.updateOne({ order: f.id, stage: 'packed' }, { $unset: { categories: 1 } });
    const legacy = await history();
    assert.deepEqual(legacy.shareable, []);
    assert.deepEqual(legacy.events[0].evidence.photos, [carton, original]);
    await WorkerEvidence.updateOne({ order: f.id, stage: 'packed' }, { $set: { categories: proof.categories } });
    const current = (await card()).pickupPhoto;
    assert.equal(current.exists,true);
    assert.equal((await uploadAt(randomUUID(), current, driver)).status,403);
    const key = randomUUID();
    const added = ok(await uploadAt(key, current),201).photoId;
    assert.equal(ok(await uploadAt(key, current),201).photoId,added);
    assert.equal((await uploadAt(randomUUID(), current)).status,409);
    const changed = await history();
    assert.deepEqual(changed.shareable.map(p=>p.photoId),[carton,added]);
    assert.equal(changed.events[0].pickupUpdates[0].photoId,added);
    const share = id => api('/packing/evidence/photos/'+id+'?pickupFor='+f.id);
    assert.equal((await share(original)).status,409);
    assert.equal((await share(added)).status,200);
    assert.equal((await share(photoId)).status,409);
    assert.deepEqual((await Order.findById(f.id)).packedAt,before.packedAt);
    assert.deepEqual(await WorkerWork.find({order:f.id}).lean(),[receipt]);
    const latest = (await card()).pickupPhoto;
    assert.equal(latest.revision, current.revision);
    assert.equal(latest.photoRevision, current.photoRevision + 1);
    const rev = latest.revision;
    ok(await api('/packing/orders/'+f.id+'/reopen',{method:'POST',body:{expectedRevision:rev}}));
    assert.deepEqual((await history()).shareable,[]);
    assert.equal((await Order.findById(f.id).select('+pickupLocationPhoto')).pickupLocationPhoto, null);
    assert.equal((await uploadAt(randomUUID(), latest)).status,409);
    assert.ok(!(await card()));
  });

  await t.test('worker and admin screens on a mobile viewport', { skip: !browserOrigin, timeout: 55000 }, async subtest => {
    const handoff = await fixture();
    const pickup = await fixture({ courier: true });
    const browser = await chromium.launch({ headless: true, channel: process.env.WORKER_EVIDENCE_BROWSER_CHANNEL });
    subtest.after(() => browser.close());
    async function open(actor) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      const isolated = 'http://localhost:' + server.address().port;
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        return url.origin === isolated || url.origin === browserOrigin ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(browserOrigin + '/login');
      await page.getByLabel('Email', { exact: true }).fill(actor.email);
      await page.getByLabel('Password', { exact: true }).fill('test-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(url => !url.pathname.endsWith('/login'));
      return page;
    }
    async function choosePhoto(page, dialog, button, capture, name) {
      const pendingPicker = page.waitForEvent('filechooser');
      await dialog.getByRole('button', { name: button, exact: true }).click();
      const picker = await pendingPicker;
      assert.equal(await picker.element().getAttribute('capture'), capture);
      await picker.setFiles({ name, mimeType: 'image/png', buffer: picture });
    }
    const packerPage = await open(packer);
    await packerPage.goto(browserOrigin + '/packing/orders/' + handoff.id);
    await packerPage.getByRole('button', { name: 'Mark packed', exact: true }).click();
    let dialog = packerPage.getByRole('dialog', { name: 'Mark packed' });
    const products = dialog.getByRole('group', { name: 'Products and quantities' });
    const carton = dialog.getByRole('group', { name: 'Packed & Labelled Carton' });
    await choosePhoto(packerPage, products, 'Choose from gallery', null, 'products.png');
    await dialog.getByRole('img', { name: 'Selected photo 1' }).waitFor();
    await choosePhoto(packerPage, dialog, 'Replace photo 1', null, 'replacement.png');
    assert.equal(await dialog.getByRole('img', { name: /^Selected photo/ }).count(), 1);
    await dialog.getByRole('button', { name: 'View selected photo 1' }).click();
    assert.equal(await dialog.getByRole('button', { name: 'Minimize selected photo 1' }).getAttribute('aria-expanded'), 'true');
    await dialog.getByRole('button', { name: 'Minimize selected photo 1' }).click();
    await choosePhoto(packerPage, carton, 'Take photo', 'environment', 'carton-2.png');
    for (let number = 3; number <= 4; number++) {
      await carton.locator('input[capture="environment"]').setInputFiles({ name: 'carton-' + number + '.png', mimeType: 'image/png', buffer: picture });
    }
    await packerPage.setViewportSize({ width: 390, height: 550 });
    const confirmPosition = await dialog.getByRole('button', { name: 'Confirm packed', exact: true }).boundingBox();
    assert.ok(confirmPosition.y + confirmPosition.height <= 550, 'Confirm stays visible with four photos on a short viewport');
    await packerPage.setViewportSize({ width: 320, height: 480 });
    await dialog.getByRole('textbox', { name: 'Note (optional)' }).fill('Cartons by the door.');
    storageFailure = true;
    await dialog.getByRole('button', { name: 'Confirm packed', exact: true }).click();
    await dialog.getByRole('button', { name: 'Retry and confirm packing' }).waitFor();
    await dialog.locator('form').evaluate(form => { form.parentElement.scrollTop = 0; });
    const reasonInstead = dialog.getByRole('button', { name: 'Enter a reason instead', exact: true });
    const fallbackPosition = await reasonInstead.boundingBox();
    assert.ok(fallbackPosition.y >= 0 && fallbackPosition.y + fallbackPosition.height <= 480);
    await reasonInstead.click();
    const reasonField = dialog.getByRole('textbox', { name: /Why couldn/ });
    assert.equal(await reasonField.inputValue(), '');
    assert.equal(await reasonField.evaluate(field => field === document.activeElement), true);
    await products.getByRole('checkbox', { name: 'Unable to provide a photo' }).click();
    assert.equal(await dialog.getByRole('textbox', { name: 'Note (optional)' }).inputValue(), 'Cartons by the door.');
    await packerPage.setViewportSize({ width: 390, height: 844 });
    await choosePhoto(packerPage, products, 'Choose from gallery', null, 'products.png');
    for (let number = 3; number >= 2; number--) await dialog.getByRole('button', { name: 'Remove photo ' + number }).click();
    await choosePhoto(packerPage, dialog.getByRole('group', { name: /Pickup location/ }), 'Choose from gallery', null, 'circled.png');
    storageFailure = false;
    await dialog.getByRole('button', { name: 'Confirm packed', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' }).catch(async error => {
      throw new Error(await dialog.innerText(), { cause: error });
    });
    assert.ok((await Order.findById(handoff._id)).packedAt);

    await packerPage.goto(browserOrigin + '/packing');
    const item = packerPage.getByRole('article').filter({ hasText: pickup.orderNumber.split('-').at(-1) });
    await item.getByRole('button', { name: 'Mark packed', exact: true }).click();
    dialog = packerPage.getByRole('dialog', { name: 'Mark packed' });
    await products.getByRole('checkbox').check();
    assert.equal(await dialog.getByText('Show the packed parcels and the order reference.').count(), 0);
    await dialog.getByRole('button', { name: 'Confirm packed', exact: true }).click();
    await dialog.getByText('Enter a short reason to confirm.').waitFor();
    await products.getByRole('textbox').fill('The camera would not open.');
    await carton.getByRole('checkbox').check();
    await carton.getByRole('textbox').fill('No camera.');
    const packedRequest = '**/api/packing/orders/' + pickup.id + '/packed';
    await packerPage.route(packedRequest, route => route.abort('failed'), { times: 1 });
    await packerPage.route('**/api/packing/evidence/' + pickup.id + '/packed/*', route => route.abort('failed'), { times: 1 });
    await dialog.getByRole('button', { name: 'Confirm packed', exact: true }).click();
    await dialog.getByRole('button', { name: 'Check confirmation', exact: true }).click();
    await dialog.getByRole('button', { name: 'Retry confirmation', exact: true }).waitFor();
    assert.equal(await WorkerEvidence.countDocuments({ order: pickup._id }), 0, 'Checking confirmation does not submit it');
    await packerPage.route(packedRequest, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await dialog.getByRole('button', { name: 'Retry confirmation', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await packerPage.getByText('Packed. Keep the cartons ready for pickup.', { exact: true }).waitFor();
    assert.ok((await Order.findById(pickup._id).select('+courierPickupAlert')).courierPickupAlert?.readyAt);
    assert.equal(await WorkerEvidence.countDocuments({ order: pickup._id }), 1);

    await packerPage.goto(browserOrigin + '/packing?tab=recent');
    await packerPage.getByRole('button', { name: 'Packed orders', exact: true }).click();
    await item.getByRole('button', { name: 'Add pickup photo' }).click();
    const later = packerPage.getByRole('dialog', { name: 'Add pickup photo' });
    await choosePhoto(packerPage, later, 'Choose from gallery', null, 'outside.png');
    await later.getByRole('button', { name: 'Save pickup photo' }).click();
    await item.getByRole('button', { name: 'Update pickup photo' }).waitFor();

    const adminPage = await open(admin);
    await adminPage.goto(browserOrigin + '/admin/orders/' + handoff.id);
    await adminPage.evaluate(() => {
      Object.defineProperty(navigator, 'canShare', { value: ({ files }) => files.length > 0 });
      Object.defineProperty(navigator, 'share', { value: async payload => {
        window.sent = { keys: Object.keys(payload), files: payload.files.map(f => [f.name, f.type]) };
      } });
    });
    await adminPage.getByRole('button', { name: 'Confirm handoff', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Pickup photos', exact: true }).click();
    const sharing = adminPage.getByRole('button', { name: 'Share selected photos' });
    await sharing.waitFor();
    assert.equal(await sharing.isDisabled(), true);
    await adminPage.getByRole('checkbox', { name: 'Packed & Labelled Carton 1' }).check();
    await adminPage.getByRole('checkbox', { name: 'Pickup location' }).check();
    await sharing.click();
    await adminPage.waitForFunction(() => window.sent);
    assert.deepEqual(await adminPage.evaluate(() => window.sent), {
      keys: ['files'], files: [['carton-1.jpg','image/jpeg'], ['pickup-location.jpg','image/jpeg']],
    });
    await adminPage.evaluate(() => { window.sent = null; });

    const driverPage = await open(driver);
    await driverPage.goto(browserOrigin + '/packing/deliveries/' + handoff.id);
    await driverPage.getByRole('button', { name: 'Mark out for delivery', exact: true }).click();
    await driverPage.getByRole('dialog').getByRole('button', { name: 'Mark out for delivery', exact: true }).click();
    await driverPage.getByRole('button', { name: 'Mark delivered', exact: true }).click();
    dialog = driverPage.getByRole('dialog', { name: 'Mark delivered' });
    await dialog.getByText('Confirm that the customer received the complete order.').waitFor();
    await choosePhoto(driverPage, dialog, 'Choose from gallery', null, 'handoff.png');
    await dialog.getByRole('img', { name: 'Selected photo 1' }).waitFor();
    await dialog.getByRole('button', { name: 'Remove photo 1', exact: true }).click();
    await dialog.getByRole('checkbox', { name: 'Unable to provide a photo' }).check();
    await dialog.getByRole('textbox', { name: /Why couldn/ }).fill('Reception prohibits photography.');
    await dialog.getByRole('button', { name: 'Confirm delivered', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await Order.findById(handoff._id)).status, 'Delivered');

    await sharing.click();
    await adminPage.getByText('No current carton or pickup location photos.').waitFor();
    assert.equal(await adminPage.evaluate(() => window.sent), null, 'Stale selections are blocked after delivery');
    const evidenceRequest = '**/api/packing/evidence/history?orderId=' + handoff.id;
    await adminPage.route(evidenceRequest, route => route.fulfill({
      status: 503, json: { message: 'Temporary history failure' },
    }), { times: 1 });
    await adminPage.goto(browserOrigin + '/admin/orders/' + handoff.id);
    await adminPage.getByRole('button', { name: 'Photos & notes', exact: true }).click();
    const evidence = adminPage.getByRole('dialog', { name: 'Photos & notes' });
    await evidence.getByText('Could not load the work history.').waitFor();
    await evidence.getByRole('button', { name: 'Retry history', exact: true }).click();
    await evidence.getByText('Cartons by the door.').waitFor();
    await evidence.getByText('Products and quantities').waitFor();
    await evidence.getByText('Packed & Labelled Carton', { exact: true }).waitFor();
    await evidence.getByText('Pickup location at packing').waitFor();
    await evidence.getByText('Reception prohibits photography.').waitFor();
    await evidence.getByRole('button', { name: 'View photo 1' }).click();
    assert.equal(await evidence.getByRole('button', { name: 'Minimize photo 1' }).getAttribute('aria-expanded'), 'true');
    await evidence.getByRole('button', { name: 'Close', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Delivery history', exact: true }).click();
    await adminPage.getByRole('dialog', { name: 'Delivery', exact: true }).getByRole('button', { name: 'Photos & notes', exact: true }).click();
    await evidence.getByText('Reception prohibits photography.').waitFor();
    await evidence.getByRole('button', { name: 'Back to delivery history' }).click();
    await adminPage.getByRole('dialog', { name: 'Delivery', exact: true }).getByRole('heading', { name: 'Delivery history' }).waitFor();

    const list = '/admin/orders?status=Delivered&search=' + encodeURIComponent(handoff.orderNumber);
    await adminPage.goto(browserOrigin + list);
    await adminPage.getByRole('group', { name: 'Preparation', exact: true }).getByText('Photo attached', { exact: true }).waitFor();
    const more = adminPage.getByRole('button', { name: `More actions for Customer · ${handoff.orderNumber}`, exact: true });
    await more.click();
    await adminPage.getByRole('menuitem', { name: 'Photos & notes', exact: true }).click();
    await evidence.getByText('Cartons by the door.').waitFor();
    await evidence.getByText('Reception prohibits photography.').waitFor();
    await evidence.getByRole('img', { name: 'Worker completion photo 1' }).waitFor();
    await adminPage.keyboard.press('Escape');
    await evidence.waitFor({ state: 'hidden' });
    assert.equal(adminPage.url(), browserOrigin + list);
    assert.equal(await more.evaluate(button => button === document.activeElement), true);

    await adminPage.setViewportSize({ width: 1440, height: 900 });
    await adminPage.goto(browserOrigin + '/admin/orders?search=' + encodeURIComponent(pickup.orderNumber));
    await adminPage.getByRole('table', { name: 'Admin orders' }).getByRole('group', { name: 'Preparation', exact: true })
      .getByText('No photo · reason recorded', { exact: true }).waitFor();

    await adminPage.evaluate(() => {
      Object.defineProperty(navigator, 'canShare', { value: ({ files }) => files.length > 0 });
      Object.defineProperty(navigator, 'share', { value: async ({ files }) => { window.shared = files.map(file => file.name); } });
    });
    await adminPage.getByRole('button', { name: /^More actions for / }).click();
    await adminPage.getByRole('menuitem', { name: 'Share with courier', exact: true }).click();
    const preview = adminPage.getByRole('dialog', { name: 'Share with courier' });
    await preview.getByText(/Warehouse entrance test/).waitFor();
    const location = preview.getByRole('checkbox', { name: 'Pickup location' });
    await location.waitFor();
    assert.equal(await location.isChecked(), true);
    await location.uncheck();
    const send = preview.getByRole('button', { name: 'Share selected photos' });
    assert.equal(await send.isDisabled(), true);
    await location.check();
    await send.click();
    await adminPage.waitForFunction(() => window.shared);
    assert.deepEqual(await adminPage.evaluate(() => window.shared), ['pickup-location.jpg']);
    await preview.getByRole('button', { name: 'Close' }).click();

    await adminPage.goto(browserOrigin + '/admin/orders/' + pickup.id);
    await adminPage.getByRole('button', { name: 'Arrange pickup', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Pickup photos', exact: true }).click();
    const download = adminPage.waitForEvent('download');
    await adminPage.getByRole('button', { name: 'Download Pickup location' }).click();
    assert.equal((await download).suggestedFilename(), 'pickup-location.jpg');

    await adminPage.goto(browserOrigin + '/admin/users/' + packer.id + '/edit');
    await adminPage.getByRole('button', { name: 'Work report', exact: true }).click();
    const expiredCard = adminPage.getByRole('article').filter({ hasText: order.orderNumber.split('-').at(-1) });
    await expiredCard.getByText('Photo expired').waitFor();
    await expiredCard.getByRole('button', { name: 'View photos & notes', exact: true }).click();
    await evidence.getByText('Photo expired').waitFor();
  });
});
