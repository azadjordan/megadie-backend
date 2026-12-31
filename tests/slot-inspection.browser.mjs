// Every API is mocked. This walkthrough never changes production inventory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.PACKING_TEST_ORIGIN || 'http://localhost:5173';
const slotId = '100000000000000000000001';
const linkedSlotId = '100000000000000000000005';
const jobId = '100000000000000000000002';
const white = { productId: '100000000000000000000003', name: 'White Grosgrain 1 inch A+', sku: 'WHITE-A+', quantity: 30, unit: '100yd Roll' };
const red = { productId: '100000000000000000000004', name: 'Red Grosgrain 1 inch A+', sku: 'RED-A+', quantity: 0, unit: '100yd Roll' };

test('mobile Check Slots walks through a correction and an unexpected product', { timeout: 60000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const now = Date.now();
  const profile = { _id: '200000000000000000000001', name: 'Worker', email: 'worker@test.invalid',
    isWorker: true, isAdmin: false, approvalStatus: 'Approved' };
  const metadata = { sessionId: 'fixture-check-session', sessionExpiresAt: now + 1800000,
    sessionAbsoluteExpiresAt: now + 28800000, sessionServerTime: now };
  let assigned = false;
  const empty = { data: [], pagination: { page: 1, total: 0, hasNext: false } };
  let job = null;
  const writes = [];
  const unexpected = [];
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return url.origin === origin ? route.continue() : route.abort();
    const path = url.pathname.slice(4);
    const method = request.method();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    const reply = (data, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(data) });
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/users/account/profile') return reply({ data: { ...profile, ...metadata } });
    if (path === '/users/session/activity') return reply({ data: metadata });
    if (path === '/site-settings/maintenance-notice') return reply({ data: { enabled: false } });
    if (path === '/packing/my-work') return reply({ groups: { todo: assigned ? { ...empty, pagination: { ...empty.pagination, total: 1 } } : empty, waiting: empty }, makeSpaceAvailable: false });
    if (path === '/packing/check-slots/history') return reply({ data: job?.state === 'completed'
      ? [{ id: jobId, completedAt: new Date(now).toISOString(), labels: ['A1-AE1'], corrections: 2, duringMove: false }] : [] });
    if (path === '/packing/check-slots' && method === 'GET') return reply({ data: {
      target: 8, todayCount: job?.state === 'completed' ? 2 : 0,
      options: [{ id: slotId, label: 'A1-AE1', checkedAt: null, products: 1, available: !job || job.state === 'completed' },
        { id: linkedSlotId, label: 'A2-AE1', checkedAt: null, products: 1, available: !job || job.shelves.length === 1 }],
      active: job?.state === 'checking' ? job : null, pending: [],
    } });
    if (path === '/packing/check-slots' && method === 'POST') {
      job = { id: jobId, state: 'checking', version: 0, identificationSlots: [],
        shelves: [{ slotId, label: 'A1-AE1', expected: [white], actual: [], draft: [] }] };
      return reply({ data: job });
    }
    if (path === '/packing/check-slots/' + jobId + '/products') return reply({ data: [red] });
    if (path === '/packing/check-slots/' + jobId && method === 'GET') return reply({ data: job });
    if (path === '/packing/check-slots/' + jobId && method === 'POST') {
      const body = request.postDataJSON();
      writes.push(body);
      assert.equal(body.action, 'complete');
      job = { ...job, state: 'completed', version: 1, lastAttempt: body.requestId,
        shelves: [{ ...job.shelves[0], correctionCount: 2, actual: [{ ...white, quantity: 28 }, { ...red, quantity: 7 }] }] };
      return reply({ data: job });
    }
    unexpected.push(method + ' ' + path);
    return reply({ message: 'Unexpected request' }, 404);
  });
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(origin + '/packing');
  assert.equal(await page.getByRole('link', { name: 'Go to inventory' }).getAttribute('href'), '/packing/check-slots');
  await page.getByRole('link', { name: 'Inventory', exact: true }).click();
  assert.equal(await page.getByRole('link', { name: 'Check', exact: true }).getAttribute('aria-current'), 'page');
  assert.equal(await page.getByRole('link', { name: 'Organize', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Check slot', exact: true }).click();
  page.setDefaultTimeout(5000);
  const input = page.getByLabel(/Actual quantity for White/);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.getByText('30', { exact: true }).count(), 0);
  await input.fill('3');
  await page.clock.fastForward(200);
  assert.equal(await page.getByText('Are you sure?').count(), 0);
  await input.fill('30');
  await page.clock.fastForward(350);
  assert.equal(await page.getByText('Checked', { exact: true }).count(), 0);
  await page.clock.fastForward(160);
  await page.getByText('Checked', { exact: true }).waitFor();
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await input.fill('3');
  assert.equal(await page.getByText('Checked', { exact: true }).count(), 0);
  assigned = true;
  await page.clock.fastForward(31000);
  await page.locator('header [role=status]').filter({ hasText: 'Orders (1)' }).waitFor();
  assert.equal(await page.locator('main').getByText(/Orders \(1\)|before switching/).count(), 0);
  assert.equal(await input.inputValue(), '3');
  assert.equal(new URL(page.url()).pathname, '/packing/check-slots/' + jobId);
  await page.getByText('Are you sure?').waitFor();
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await input.fill('30');
  await input.press('Enter');
  await page.getByText('Checked', { exact: true }).waitFor();
  await input.fill('0');
  await input.press('Enter');
  await page.getByText('Are you sure?').waitFor();
  assert.ok(await next.isDisabled());
  await page.getByRole('button', { name: /Recount White/ }).click();
  assert.equal(await input.inputValue(), '');
  await input.fill('28');
  await input.press('Enter');
  await page.getByRole('button', { name: /Confirm 28 for/ }).click();
  await input.fill('29');
  assert.ok(await next.isDisabled());
  await input.fill('28');
  await input.press('Enter');
  await page.getByRole('button', { name: /Confirm 28 for/ }).click();
  await page.getByText(white.sku, {exact:true}).waitFor();
  assert.equal(await input.inputValue(), '28');
  await page.getByRole('button', { name: 'Add product', exact: true }).click();
  const productPicker = page.getByRole('dialog', { name: 'Add product' });
  await productPicker.getByRole('textbox', { name: 'Search for a product' }).fill('Red');
  await productPicker.getByRole('button', { name: /Red Grosgrain/ }).click();
  const added = page.getByLabel(/Actual quantity for Red/);
  await added.fill('7');
  await added.press('Enter');
  await page.getByRole('button', { name: /Confirm 7 for/ }).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.equal(await page.getByRole('button', { name: /another slot/i }).count(), 0);
  await next.click();
  await page.getByText('A1-AE1 checked successfully').waitFor();
  await page.getByRole('link', { name: 'Back to Check Slots' }).first().click();
  await page.getByRole('link', { name: 'Recent inventory' }).click();
  await page.getByText('Slot checked · 2 corrections').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Moves' }).count(), 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sheets.length, 1);
  assert.deepEqual(writes[0].sheets[0].items, [
    { productId: red.productId, sku: red.sku, quantity: 7, decision: 'confirmed' },
    { productId: white.productId, sku: white.sku, quantity: 28, decision: 'confirmed' },
  ]);
  assert.deepEqual(unexpected, []);
});

test('admin inspection history shows the actual changes and verified contents', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const now = Date.now();
  const metadata = { sessionId: 'fixture-admin-checks', sessionExpiresAt: now + 1800000,
    sessionAbsoluteExpiresAt: now + 28800000, sessionServerTime: now };
  const checkedAt = new Date(now).toISOString();
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return url.origin === origin ? route.continue() : route.abort();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    const reply = data => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(data) });
    const path = url.pathname.slice(4);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/users/account/profile') return reply({ data: { _id: 'owner', name: 'Owner', email: 'owner@test.invalid',
      isAdmin: true, approvalStatus: 'Approved', ...metadata } });
    if (path === '/users/session/activity') return reply({ data: metadata });
    if (path === '/site-settings/maintenance-notice') return reply({ data: { enabled: false } });
    if (path === '/inventory/check-slots') return reply({ data: { todayCount: 1, pendingCount: 0, neverChecked: 1,
      rows: [{ id: slotId, label: 'A1-AE1', checkedAt, workerName: 'Worker', correctionCount: 2 },
        { id: linkedSlotId, label: 'A2-AE1', checkedAt: null }] } });
    if (path === '/inventory/check-slots/' + slotId) return reply({ data: { page: 1, hasNext: false,
      rows: [{ id: jobId, workerName: 'Worker', completedAt: checkedAt, expected: [white],
        actual: [{ ...white, quantity: 28 }, { ...red, quantity: 7 }] }] } });
    return route.fulfill({ status: 404, headers, body: 'Unexpected mocked API' });
  });
  const page = await context.newPage();
  await page.goto(origin + '/admin/inventory/check-slots');
  await page.getByRole('textbox', { name: 'Search slot' }).fill('A1');
  await page.getByRole('button', { name: 'View', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'A1-AE1 inspections' });
  await history.getByText('30 → 28').waitFor();
  await history.getByText('0 → 7').waitFor();
  await history.getByText('Verified contents').click();
  await history.getByText('28', { exact: true }).waitFor();
});
