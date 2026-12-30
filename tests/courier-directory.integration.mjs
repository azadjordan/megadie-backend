import cors from 'cors';
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import { chromium } from 'playwright';
import Courier from '../models/courierModel.js';
import User from '../models/userModel.js';
import courierRoutes from '../routes/courierRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import { testSessionCookies } from './helpers/sessionCookie.mjs';

const port = process.env.COURIER_DIRECTORY_PORT;
const frontend = process.env.COURIER_DIRECTORY_FRONTEND;
test('admin courier directory', { skip: !port, timeout: 60000 }, async t => {
  assert.match(port, /^\d{1,5}$/);
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'local-directory-test';
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/megadie_directory_test_' + process.pid);
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await Courier.init();
  const account = (name, flags) => User.create({ name, email: name + '@test.invalid',
    phoneNumber: name, password: 'test-password', approvalStatus: 'Approved', ...flags });
  const admin = await account('Admin', { isAdmin: true });
  const owner = await account('Owner', { isAdmin: true });
  const worker = await account('Worker', { isWorker: true });
  const app = express();
  if (frontend) app.use(cors({ origin: frontend, credentials: true }));
  app.use(express.json(), cookieParser());
  app.use('/api/couriers', courierRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use(errorHandler);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const cookie = testSessionCookies();
  async function request(status, body, id, actor = admin, origin = 'http://localhost:5173') {
    const response = await fetch(base + '/api/couriers' + (id ? '/' + id : ''), {
      method: id ? 'PATCH' : body ? 'POST' : 'GET',
      headers: { Cookie: await cookie(actor), 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (Array.isArray(status)) {
      assert.ok(status.includes(response.status), JSON.stringify(data));
      return response.status;
    }
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  await request(403, undefined, null, worker);
  await request(403, { name: 'Private' }, null, worker);
  await request(403, { name: 'Other' }, null, admin, 'https://other.invalid');
  await request(400, { name: ' ' });
  await request(400, { name: 'Carrier', phoneNumber: 'invalid' });
  await request(400, { name: 'Carrier', createdBy: worker.id });
  const row = await request(201, { name: ' City  Express ', phoneNumber: '050 123 4567' });
  await request(403, { version: 0, isActive: false }, row._id, admin, 'https://other.invalid');
  assert.equal(row.name, 'City Express');
  assert.equal(row.phoneNumber, '+971501234567');
  assert.equal(row.isActive, true);
  assert.equal(row.version, 0);
  await request(409, { name: 'city express' });
  await request(400, { isActive: false }, row._id);
  const updated = await request(200, { version: 0, isActive: false }, row._id);
  await request(409, { version: 0, notes: 'stale' }, row._id);
  await request(409, { name: row.name });
  assert.deepEqual(await request(200), [updated]);
  assert.equal(updated.isActive, false);
  const minimal = await request(201, { name: 'Local courier' });
  assert.equal(minimal.phoneNumber, '');
  const edits = await Promise.all([admin, owner].map(actor =>
    request([200, 409], { version: 0, contactName: actor.name }, minimal._id, actor)));
  assert.deepEqual(edits.sort(), [200, 409]);
  await request(200, { version: 1, isActive: false }, minimal._id);

  await t.test('mobile and desktop directory', { skip: !frontend }, async t => {
    assert.match(frontend, /^http:\/\/localhost:\d+$/);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 375, height: 800 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) return route.continue({ url: base.replace('127.0.0.1', 'localhost') + url.pathname + url.search });
      return url.origin === frontend ? route.continue() : route.abort();
    });
    const button = name => page.getByRole('button', { name, exact: true }).click();
    await page.goto(frontend + '/admin/couriers');
    await page.getByLabel('Email', { exact: true }).fill(admin.email);
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await button('Sign in');
    await button('Add courier');
    await page.getByLabel('Courier name').fill('Rapid Delivery');
    await page.getByLabel('Contact person').fill('Ahmed');
    await page.getByLabel('Phone', { exact: true }).fill('050 765 4321');
    await button('Save courier');
    await page.getByText('Rapid Delivery', { exact: true }).waitFor();
    const search = page.getByLabel('Search couriers');
    await search.fill('unmatched');
    await page.getByText('No matching couriers.').waitFor();
    await search.fill('050 765');
    assert.equal(await page.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'), 'https://wa.me/971507654321');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button('Edit');
    await page.getByLabel('WhatsApp', { exact: true }).fill('+971 55 123 4567');
    await button('Save courier');
    await page.locator('a[href="https://wa.me/971551234567"]').waitFor();
    await page.setViewportSize({ width: 1280, height: 820 });
    page.once('dialog', d => d.accept());
    await button('Deactivate');
    await page.getByText('No matching couriers.').waitFor();
    await page.getByLabel('Courier status').selectOption('inactive');
    await button('Reactivate');
    await page.getByText('No matching couriers.').waitFor();
    await page.getByLabel('Courier status').selectOption('active');
    await page.getByText('Rapid Delivery', { exact: true }).waitFor();
  });
});
