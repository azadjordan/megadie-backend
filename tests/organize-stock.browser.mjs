// Every API is mocked. This walkthrough never changes production inventory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

import { fixture } from './helpers/organizeStockFixture.mjs';
import { getMove, makeSpaceOverview, startMove, updateMove } from '../utils/makeSpace.js';

const origin = process.env.PACKING_TEST_ORIGIN || 'http://localhost:5173';

for (const width of [320, 1280, 360, 390, 412]) test('Organize Stock from suggestion through verification at ' + width, { timeout: 30000 }, async t => {
  const inventory = fixture(t, width === 320 ? {} : { from: [0, 3] });
  if ([360, 390, 412].includes(width)) inventory.slots[0].trustedCountAt = new Date(Date.now() - 86400000);
  if (width === 390) inventory.slots[1].trustedCountAt = new Date();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width, height: 844 } });
  t.after(() => context.close());
  const now = Date.now();
  const profile = { _id: '200000000000000000000001', name: 'Worker', email: 'worker@test.invalid',
    isWorker: true, isAdmin: false, approvalStatus: 'Approved' };
  const metadata = { sessionId: 'fixture-check-session', sessionExpiresAt: now + 1800000,
    sessionAbsoluteExpiresAt: now + 28800000, sessionServerTime: now };
  const empty = { data: [], pagination: { page: 1, total: 0, hasNext: false } };

  let lostPlacement = false;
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
    if (path === '/packing/my-work') return reply({ groups: { todo: { ...empty, pagination: { ...empty.pagination, total: 1 } }, waiting: empty }, makeSpaceAvailable: true });
    if (path === '/packing/make-space') return reply({ data: { ...await makeSpaceOverview(inventory.worker), check: {} } });
    if (path === '/packing/make-space/history') return reply({ data: [] });
    if (path.startsWith('/packing/make-space/jobs')) {
      const body = request.postDataJSON();
      const id = path.split('/').at(-1);
      try {
        if (lostPlacement && method === 'GET') return route.abort('failed');
        if (method === 'GET') return reply({ data: await getMove(inventory.worker, id) });
        // A rejected count must not clear the worker's edited quantities.
        if (width === 320 && body.action === 'save_slot' && !writes.includes('rejected')) {
          writes.push('rejected');
          return reply({ message: 'Review the counted stock again.' }, 409);
        }
        writes.push(body.action || 'start');
        const saved = id === 'jobs' ? await startMove(inventory.worker, body) : await updateMove(inventory.worker, id, body);
        if (width === 320 && body.action === 'place') {
          lostPlacement = true;
          return route.abort('failed');
        }
        return reply({ data: saved });
      } catch (error) {
        unexpected.push(error.message);
        return reply({ message: error.message }, 409);
      }
    }
    unexpected.push(method + ' ' + path);
    return reply({ message: 'Unexpected request' },404);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', err => unexpected.push(err.message));
  const click = name => page.getByRole('button',{ name, exact:true }).click();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  try {
    await page.goto(origin + '/packing/make-space');
    await click('Review move');
    assert.equal(await page.getByRole('progressbar').count(), 0);
    const preview = page.getByRole('dialog');
    assert.match(await preview.innerText(), /Grosgrain/);
    assert.doesNotMatch(await preview.innerText(), /RIB[|]/);
    await click('Check slots');
    await page.locator('header [role=status]').filter({ hasText: 'Orders (1)' }).waitFor();
    assert.equal(await page.locator('main').getByText(/Orders \(1\)|before switching/).count(), 0);
    if ([360, 390, 412].includes(width)) {
      await page.getByText(/E1 checked yesterday/).waitFor();
      await fits();
      if (width === 390) {
        await page.getByText(/C5 checked today/).waitFor();
        assert.equal(await page.getByLabel(/Actual quantity for/).count(), 0);
        assert.equal(inventory.inspections.length, 0);
        await click('Next');
        await page.getByText('Move now', {exact:true}).waitFor();
      } else {
        await page.getByRole('heading', { name: 'Check C5' }).waitFor();
        if (width === 360) {
          await click('Check again');
          await page.getByRole('heading', { name: 'Check E1' }).waitFor();
          await click('Pause check');
          await click('Pause inspection');
          await click('Close task');
          const dialog = page.getByRole('dialog', { name: 'Close move?' });
          await dialog.getByText('Completed slot checks and corrections will remain saved.').waitFor();
          assert.equal(await dialog.getByRole('checkbox').count(), 1);
          const close = dialog.getByRole('button', {name:'Close move',exact:true});
          assert.ok(await close.isDisabled());
          await dialog.getByRole('checkbox', {name:'All products are still in their original slots.'}).check();
          assert.ok(await close.isEnabled());
          await click('Cancel');
          await click('Close task');
          assert.ok(await close.isDisabled());
        } else {
          const qty = page.getByLabel(/Actual quantity for/).first();
          await qty.fill('15');
          await qty.press('Enter');
          await page.getByRole('button',{name:/Confirm 15 for/}).click();
          await click('Save C5');
          await page.getByRole('heading', { name: 'Check E1' }).waitFor();
          await page.getByText(/C5 count saved/).waitFor();
        }
      }
      await fits();
      assert.deepEqual(unexpected, []);
      return;
    }
    await page.getByRole('heading', { name: 'Check E1' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /another slot/i }).count(), 0);
    await fits();
    const field = page.getByLabel(/Actual quantity for/);
    const enter = async (i, n) => {
      await field.nth(i).fill(String(n));
      await field.nth(i).press('Enter');
    };
    const title = page.getByRole('heading', { name: 'Check E1', exact: true });
    assert.equal(await title.count(), 1);
    assert.ok((await title.boundingBox()).y < (await page.getByRole('list', { name: 'Move steps' }).boundingBox()).y);
    const add = await page.getByRole('button', {name:'Add product', exact:true}).boundingBox();
    const unknown = await page.getByRole('button', {name:"Can't identify", exact:true}).boundingBox();
    assert.equal(add.y, unknown.y);
    assert.ok(Math.abs(add.width - unknown.width) < 1);
    assert.equal(await page.getByText('Enter 0 if missing.').count(), 0);
    await page.locator('main').getByText(/^RIB[|]/).first().waitFor();
    await fits();
    assert.equal(await field.first().inputValue(), '');
    assert.ok(await page.getByRole('button',{name:'Save E1',exact:true}).isDisabled());
    if (width === 320) {
      await field.first().fill('4');
      await page.getByText('Are you sure?').waitFor();
      await page.getByRole('button',{name:/Confirm 4 for/}).click();
      await enter(1,3);
      await click('Save E1');
      await page.getByText('Review the counted stock again.').waitFor();
      assert.equal(await field.first().inputValue(), '4');
    } else await enter(0,3);
    const active = page.locator('ol[aria-label="Move steps"] [aria-current="step"]');
    await click('Save E1');
    await page.getByRole('button', { name: 'Next', exact: true }).waitFor();
    assert.match(await active.innerText(), /E1/);
    assert.equal(await title.count(), 1);
    await click('Next');
    await page.getByRole('heading', { name: 'Check C5' }).waitFor();
    assert.match(await active.innerText(), /C5/);
    await field.first().fill('16');
    await page.getByText('Checked', { exact: true }).waitFor();
    assert.ok(await field.first().evaluate(el => el === document.activeElement));
    await click('Save C5');
    await page.getByText('C5 checked').waitFor();
    assert.match(await active.innerText(), /C5/);
    await fits();
    if (process.env.ORGANIZE_SHOTS) await page.screenshot({path:'/tmp/organize-preview-' + width + '.png', fullPage:true});
    await click('Next');
    await page.getByText('Move now', {exact:true}).waitFor();
    await fits();
    assert.match(await active.innerText(), /Move/);
    if (width === 1280) {
      await page.reload();
      await page.getByText('Where are the rolls?').waitFor();
      await click('Still in E1 or carrying them');
    }
    await click('Placed in C5');
    if (width === 320) {
      await page.getByText(/Checking your last save/).waitFor();
      lostPlacement = false;
      await page.reload();
      assert.equal(inventory.movements.filter(m => m.type === 'MOVE').length, 1);
    }
    await click('Finish');
    await page.getByRole('link',{name:'Done'}).waitFor();
    assert.deepEqual(inventory.counts(),width===320 ? [[0,3],[20,0]] : [[0,0],[16,3]]);
    assert.deepEqual(writes,['start', ...(width === 320 ? ['rejected'] : []), 'save_slot','save_slot','begin','place','finish']);
    assert.deepEqual(unexpected,[]);
  } catch (error) {
    console.error(unexpected, writes, (await page.locator('body').innerText()).slice(0,1200));
    throw error;
  }
});
