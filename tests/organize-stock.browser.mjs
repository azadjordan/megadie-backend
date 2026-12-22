// Every API is mocked. This walkthrough never changes production inventory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

import { fixture } from './helpers/organizeStockFixture.mjs';
import { getMove, makeSpaceOverview, startMove, updateMove } from '../utils/makeSpace.js';

const origin = process.env.PACKING_TEST_ORIGIN || 'http://localhost:5173';

for (const width of [320, 1280]) test('Organize Stock from suggestion through verification at ' + width, { timeout: 30000 }, async t => {
  const inventory = fixture(t, width === 320 ? {} : { from: [0, 3] });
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
    if (path === '/packing/my-work') return reply({ groups: { todo: empty, waiting: empty }, makeSpaceAvailable: true });
    if (path === '/packing/make-space') return reply({ data: { ...await makeSpaceOverview(inventory.worker), check: {} } });
    if (path === '/packing/make-space/history') return reply({ data: [] });
    if (path.startsWith('/packing/make-space/jobs')) {
      const body = request.postDataJSON();
      const id = path.split('/').at(-1);
      try {
        if (lostPlacement && method === 'GET') return route.abort('failed');
        if (method === 'GET') return reply({ data: await getMove(inventory.worker, id) });
        // A rejected count must not clear the worker's edited quantities.
        if (width === 320 && body.action === 'complete' && !writes.includes('rejected')) {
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
    await page.getByRole('link',{name:'Check Slots',exact:true}).getByText('0 / 8 checked').waitFor();
    await page.getByRole('link',{name:'Organize Stock',exact:true}).getByText('0 / 2 moves').waitFor();
    await page.getByRole('progressbar', { name: 'Daily movements' }).waitFor();
    await click('Review move');
    await click('Check slots');
    await page.getByText('Destination · 1 of 2').waitFor();
    await fits();
    await click('Contents match');
    await page.getByText('Source · 2 of 2').waitFor();
    if (width === 320) {
      await click('Correct contents');
      await page.getByRole('spinbutton',{name:/UltraViolet/}).fill('4');
      await click('Confirm contents');
      await click('Save corrections');
      await page.getByText('Review the counted stock again.').waitFor();
      await click('Review corrections');
      await page.getByText('5 → 4').waitFor();
      await click('Save corrections');
    } else await click('Contents match');
    await page.getByText('After moving').waitFor();
    await fits();
    if (process.env.ORGANIZE_SHOTS) await page.screenshot({path:'/tmp/organize-preview-' + width + '.png', fullPage:true});
    await click('Start move');
    await click('Placed in C5-AE1');
    if (width === 320) {
      await page.getByText(/Checking your last save/).waitFor();
      lostPlacement = false;
      await page.reload();
      assert.equal(inventory.movements.filter(m => m.type === 'MOVE').length, 1);
    }
    await click(width === 320 ? 'Remaining stock matches' : 'Confirm E1-AE1 is empty');
    await page.getByRole('link',{name:'Done'}).waitFor();
    assert.deepEqual(inventory.counts(),width===320 ? [[0,3],[20,0]] : [[0,0],[16,3]]);
    assert.deepEqual(writes,['start', ...(width === 320 ? ['rejected'] : []), 'complete','begin','place','finish']);
    assert.deepEqual(unexpected,[]);
  } catch (error) {
    console.error(unexpected, writes, (await page.locator('body').innerText()).slice(0,1200));
    throw error;
  }
});
