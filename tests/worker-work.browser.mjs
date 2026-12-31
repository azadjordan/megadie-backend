// All APIs are intercepted; no database or live API is accessed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.PACKING_TEST_ORIGIN || 'http://localhost:5173';
const orderId = '100000000000000000000001';

async function setVisibility(page, visibility) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }, visibility);
}

async function resumeAfter(page, minutes) {
  await setVisibility(page, 'hidden');
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + minutes * 60 * 1000);
  await setVisibility(page, 'visible');
}

test('worker active and recent work views', { timeout: 60000 }, async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  async function fixture(t, width = 320, { aged = false, daytime = false, readyToPack = false } = {}) {
    const context = await browser.newContext({ viewport: { width, height: 850 } }); t.after(() => context.close());
    const now = new Date(daytime ? '2026-11-20T08:00:00Z' : '2026-11-20T19:59:50Z').getTime();
    const expiresAt = aged ? '2026-11-20T20:00:00Z' : '2026-11-22T20:00:00Z';
    const midnight = '2026-11-20T20:00:00Z';
    const profile = { _id: '200000000000000000000001', name: 'Worker', email: 'worker@test.invalid', isWorker: true, isAdmin: false, approvalStatus: 'Approved' };
    const metadata = { sessionId: 'fixture-work-session', sessionExpiresAt: now + 1800000, sessionAbsoluteExpiresAt: now + 28800000, sessionServerTime: now };
    const card = { orderId, orderNumber: 'ORD-TEST-ABC123', ...(aged ? {} : { customerName: 'Grand Printing', label: 'Grand Printing — ABC123' }), cartonReference: 'ABC123', privacyRefreshAt: midnight, version: 10, expiresAt,
      totalItems: 1, totalUnits: 10, items: [{ sku: 'RIB-TEST', name: 'Ribbon', qty: 10, unit: '100yd Roll', allocations: [], alternatives: [] }],
      work: [{ type: 'delivered', completedAt: aged ? '2026-11-18T10:00:00Z' : '2026-11-20T10:00:00Z', active: true, expiresAt }],
    };
    const state = { offline: false, denied: false, todo: 0, waiting: 0, failWork: false, holdWork: null, writes: [], unexpected: [], card, packingTask: null, deliveryTask: null };
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith('/api/')) return url.origin === origin ? route.continue() : route.abort();
      const path = url.pathname.slice(4), method = request.method();
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
      const reply = (data, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(data) });
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (path === '/users/account/profile') return reply({ data: { ...profile, ...metadata } });
      if (path === '/users/session/activity') return reply({ data: metadata });
      if (path === '/site-settings/maintenance-notice') return reply({ data: { enabled: false } });
      if (method !== 'GET') { state.writes.push(path); return reply({ message: 'Forbidden' }, 403); }
      if (path === '/packing/orders') return reply({ groups: Object.fromEntries(['to_pack', 'ready_delivery', 'ready_handoff'].map(key => [key, { data: [], pagination: { page: 1, total: 0, hasNext: false } }])) });
      if (path === '/packing/deliveries') return reply({ data: [], pagination: { page: 1, total: 0, hasNext: false } });
      if (state.offline) return route.abort('failed');
      if (state.denied) return reply({ message: 'History expired or access changed.' }, 403);
      if (path === '/packing/my-work') {
        const { todo, waiting, failWork } = state;
        if (state.holdWork) await state.holdWork;
        if (failWork) return reply({ message: 'Could not load work.' }, 503);
        return reply({ makeSpaceAvailable: state.inventory, inventoryResume: state.resume, groups: Object.fromEntries(Object.entries({ todo, waiting }).map(([group, total]) => {
          const page = Math.min(Number(url.searchParams.get(group + 'Page')) || 1, Math.max(1, Math.ceil(total / 12)));
          const data = Array.from({ length: Math.min(12, Math.max(0, total - (page - 1) * 12)) }, (_, index) => ({
            group, kind: 'packing', orderId: readyToPack ? orderId : `${group}-${page}-${index}`, orderNumber: `ORD-${index}`, customerName: 'Assigned job',
            nextAction: readyToPack ? 'packed' : 'start_packing', workerEvidenceEnabled: readyToPack,
          }));
          return [group, { data, pagination: { total, page, hasNext: page * 12 < total } }];
        })) });
      }
      if (path === '/packing/make-space') return reply({ data: { workflow: 'organize', enabled: true, routes: [], check: {} } });
      if (path === '/packing/check-slots') return reply({ data: { options: [], pending: [] } });
      if (path === '/packing/make-space/history' || path === '/packing/check-slots/history') return reply({ data: [] });
      if (path === '/packing/returns/recent') return reply({ completedCount: 2, refreshAt: midnight, data: [], pagination: { page: 1, total: 0, pages: 1 } });
      if (path === '/packing/returns/' + orderId) return reply({ data: {
        state: 'completed', completedAt: aged ? '2026-11-18T10:00:00Z' : '2026-11-20T10:00:00Z', expiresAt,
      } });
      if (path === '/packing/recent-work') return reply({ data: [state.card], counts: { packed: 0, delivered: 1 }, pagination: { page: 1, total: 1, hasNext: false }, checkedAt: new Date(now), refreshAt: midnight, monthly: { month: '2026-11', delivered: 15 } });
      if (path === `/packing/orders/${orderId}` && state.packingTask) return reply({ data: state.packingTask });
      if (path === `/packing/deliveries/${orderId}` && state.deliveryTask) return reply({ data: state.deliveryTask });
      if (readyToPack && path === `/packing/orders/${orderId}`) return reply({ data: { ...card, canPack: true } });
      if (path === `/packing/orders/${orderId}` || path === `/packing/deliveries/${orderId}`) return reply({ data: { ...card, scope: 'recent-work', status: 'Delivered', deliveryState: 'delivered', delivery: null } });
      state.unexpected.push(path); return reply({ message: 'Unexpected API' }, 500);
    });
    const page = await context.newPage(); page.setDefaultTimeout(8000); page.on('pageerror', error => assert.fail(error.message));
    await page.clock.install({ time: new Date(now) });
    return { page, state };
  }

  for (const width of [320, 1440]) await t.test(`worker navigation stays mounted and aligned at ${width}px`, async t => {
    const { page, state } = await fixture(t, width, { daytime: true });
    state.inventory = true;
    state.todo = 12;
    await page.goto(origin + '/packing');
    const nav = page.getByRole('navigation', { name: 'My work sections' });
    const link = name => nav.getByRole('link', { name, exact: true });
    await link('Inventory').waitFor();
    const original = await nav.elementHandle();
    const positions = async () => Promise.all([nav, link('Orders'), link('Inventory'), nav.getByRole('link', { name: /^Recent / })]
      .map(item => item.boundingBox()));
    const initial = await positions();
    const center = box => box.x + box.width / 2;
    const [bar, orders, inventory, recent] = initial;
    assert.ok(Math.abs(center(orders) - center(await link('Active orders').boundingBox())) < 2);
    assert.ok(Math.abs(center(inventory) - center(recent)) < 2);
    const refresh = await nav.getByRole('button', { name: 'Refresh active orders' }).boundingBox();
    assert.ok(recent.x + recent.width <= refresh.x);
    for (const [tab, target] of [
      ['Inventory', 'No suitable moves right now.'], ['Check', 'Slot checks'],
      ['Recent inventory', 'No recorded moves or checks yet.'], ['Orders', 'Assigned job'],
      ['Recent orders', 'Packing and deliveries'], ['Inventory', 'No suitable moves right now.'],
    ]) {
      await link(tab).click();
      await page.getByText(target, { exact: true }).first().waitFor();
      assert.ok(await original.evaluate(el => el.isConnected), tab + ' remounted the navigation');
      assert.deepEqual(await positions(), initial, tab);
      if (tab === 'Inventory' || tab === 'Check' || tab === 'Recent inventory') {
        const layout = await nav.evaluate(el => el.nextElementSibling.getBoundingClientRect().toJSON());
        assert.equal(layout.x, bar.x);
        assert.equal(layout.width, bar.width);
        const first = center(await link('Organize').boundingBox());
        const middle = center(await link('Check').boundingBox());
        assert.ok(Math.abs((first + center(recent)) / 2 - middle) < 1);
      }
    }
    assert.deepEqual(state.unexpected, []);
  });

  for (const width of [320, 1440]) await t.test(`recorded slots remain readable through packing, delivery and history at ${width}px`, async t => {
    const { page, state } = await fixture(t, width, { daytime: true });
    const pickedFrom = [{ sku: 'RIB-TEST', slot: 'F3-AE1', qty: 4 }, { sku: 'RIB-TEST', slot: 'F6-AE1', qty: 6 }];
    const packedAt = '2026-11-20T07:30:00Z';
    const packed = { ...state.card, pickedFrom, packedAt, deliveredAt: null, status: 'Shipping', work: [{ type: 'packed', active: true, completedAt: packedAt }] };
    const checkSlots = async () => {
      const sources = page.getByRole('list', { name: 'Picked from RIB-TEST', exact: true });
      await sources.getByText('F3-AE1', { exact: true }).waitFor();
      await sources.getByText('F6-AE1', { exact: true }).waitFor();
      assert.match(await sources.getByRole('listitem').nth(0).innerText(), /4 × 100yd Roll/);
      assert.match(await sources.getByRole('listitem').nth(1).innerText(), /6 × 100yd Roll/);
      assert.equal(await page.getByRole('button', { name: /Correct count|Picked all|Reopen packing|Mark packed/ }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    };
    state.packingTask = { ...packed, scope: 'recent-work', delivery: null };
    await page.goto(`${origin}/packing/orders/${orderId}`);
    await checkSlots();
    state.packingTask = { ...packed, scope: 'packed-handoff' };
    state.deliveryTask = { ...packed, worker: { id: '200000000000000000000001', name: 'Worker', enabled: true }, delivery: { contactName: 'Recipient', address: 'Building 12', phoneNumber: '+971501234567' }, deliveryState: 'ready', canDepart: true, canDeliver: false, canAssign: false, canReturn: false, canCorrect: false };
    await page.reload();
    await checkSlots();
    await page.getByRole('link', { name: 'Continue to delivery', exact: true }).click();
    await page.getByText(/Order contents & picked slots/).click();
    await checkSlots();
    const delivered = { ...packed, scope: 'recent-work', status: 'Delivered', deliveredAt: '2026-11-20T08:00:00Z', deliveryState: 'delivered', delivery: null, work: [{ type: 'delivered', active: true, completedAt: '2026-11-20T08:00:00Z' }, ...packed.work] };
    state.deliveryTask = delivered;
    await page.reload();
    await page.getByText(/View items & picked slots/).click();
    await checkSlots();
    state.card = { ...packed, customerName: undefined, reviewStatus: 'awaiting-delivery' };
    await page.goto(origin + '/packing?tab=recent');
    await page.getByRole('button', { name: 'Packed orders', exact: true }).click();
    await page.getByText('Awaiting delivery', { exact: true }).waitFor();
    await page.getByText(/View items & picked slots/).click();
    await checkSlots();
    assert.equal(state.writes.length, 0);
    assert.deepEqual(state.unexpected, []);
  });

  await t.test('a held move takes precedence, waiting folds and a standalone inspection resumes directly', async t => {
    const { page, state } = await fixture(t, 320, { daytime: true });
    state.todo = 2;
    state.waiting = 1;
    state.resume = { move: { id: 'move1', phase: 'moving', state: 'active', source: 'F7-AE1', destination: 'E11-AE1' } };
    await page.goto(origin + '/packing');
    await page.getByText('F7 → E11').waitFor();
    assert.equal(await page.getByRole('link', { name: 'Resume move' }).getAttribute('href'), '/packing/make-space/move1');
    const waiting = page.getByRole('link', { name: 'View details' });
    assert.equal(await waiting.count(), 0);
    await page.getByText('Waiting (1)').click();
    await waiting.waitFor();
    assert.equal(await page.getByRole('link', { name: 'Orders', exact: true }).getAttribute('aria-current'), 'page');
    state.resume = { inspection: { id: 'check1', state: 'pending', label: 'B4-AE1' } };
    await page.getByRole('button', { name: 'Refresh active orders' }).click();
    assert.equal(await page.getByRole('link', { name: 'Resume check' }).getAttribute('href'), '/packing/check-slots/check1');
    assert.equal(await page.getByRole('link', { name: 'Resume move' }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(state.writes, []);
  });

  await t.test('the badge uses the full actionable count and live updates leave visible history open', async t => {
    const { page, state } = await fixture(t, 320, { daytime: true });
    state.todo = 13;
    state.waiting = 2;
    await page.goto(origin + '/packing?tab=recent&todoPage=2');
    const orders = page.getByRole('link', { name: 'Orders', exact: true });
    await orders.getByText('13', { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    state.todo = 3;
    await page.clock.fastForward(11 * 60 * 1000);
    await orders.getByText('3', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Recent orders', exact: true }).getAttribute('aria-current'), 'page');
    assert.deepEqual(state.writes, []);
  });

  await t.test('a short break keeps history open and a long break opens refreshed active work', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true });
    await page.goto(origin + '/packing?tab=recent');
    await page.getByRole('heading', { name: 'Grand Printing', exact: true }).waitFor();
    const orders = page.getByRole('link', { name: 'Orders', exact: true });
    state.todo = 1;
    await resumeAfter(page, 2);
    await orders.getByText('1', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Recent orders', exact: true }).getAttribute('aria-current'), 'page');

    state.todo = 2;
    await resumeAfter(page, 10);
    await page.waitForURL(origin + '/packing');
    await orders.getByText('2', { exact: true }).waitFor();
    const activeTab = page.getByRole('link', { name: 'Active orders', exact: true });
    assert.equal(await activeTab.getAttribute('aria-current'), 'page');
    assert.ok(await activeTab.evaluate(tab => tab === document.activeElement));
    assert.deepEqual(state.writes, []);
  });

  await t.test('a long break leaves history open when work is waiting or the refresh fails', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true });
    state.todo = 1;
    state.waiting = 2;
    await page.goto(origin + '/packing?tab=recent');
    const orders = page.getByRole('link', { name: 'Orders', exact: true });
    const recentTab = page.getByRole('link', { name: 'Recent orders', exact: true });
    await orders.getByText('1', { exact: true }).waitFor();
    state.failWork = true;
    await resumeAfter(page, 10);
    await orders.getByText('1', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await recentTab.getAttribute('aria-current'), 'page');

    state.failWork = false;
    state.todo = 0;
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/packing/my-work');
    await resumeAfter(page, 10);
    const response = await refreshed;
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).groups.todo.pagination.total, 0);
    await orders.getByText('1', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await recentTab.getAttribute('aria-current'), 'page');
    assert.equal(await orders.getAttribute('aria-describedby'), null);
  });

  await t.test('a worker who starts using history during the refresh keeps their place', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true });
    state.todo = 1;
    await page.goto(origin + '/packing?tab=recent');
    const orders = page.getByRole('link', { name: 'Orders', exact: true });
    await orders.getByText('1', { exact: true }).waitFor();
    let release;
    state.holdWork = new Promise(resolve => { release = resolve; });
    t.after(release);
    state.todo = 2;
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/packing/my-work');
    await resumeAfter(page, 10);
    await requested;
    await page.getByRole('button', { name: 'Yesterday', exact: true }).click();
    release();
    await orders.getByText('2', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Recent orders', exact: true }).getAttribute('aria-current'), 'page');
  });

  await t.test('resuming checks for work again if an earlier request was still pending', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true });
    state.todo = 1;
    await page.goto(origin + '/packing?tab=recent');
    const orders = page.getByRole('link', { name: 'Orders', exact: true });
    await orders.getByText('1', { exact: true }).waitFor();
    state.todo = 0;
    let release;
    state.holdWork = new Promise(resolve => { release = resolve; });
    t.after(release);
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/packing/my-work');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await requested;
    state.todo = 2;
    await resumeAfter(page, 10);
    state.holdWork = null;
    release();
    await page.waitForURL(origin + '/packing');
    await orders.getByText('2', { exact: true }).waitFor();
  });

  await t.test('returning after a long break keeps the packing proof draft open', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true, readyToPack: true });
    state.todo = 1;
    await page.goto(origin + '/packing');
    await page.getByRole('button', { name: 'Mark packed', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Mark packed', exact: true });
    const note = dialog.getByRole('textbox', { name: 'Note (optional)' });
    await note.fill('Two cartons staged for pickup.');
    await resumeAfter(page, 10);
    assert.equal(await note.inputValue(), 'Two cartons staged for pickup.');
    assert.ok(await dialog.isVisible());
    assert.deepEqual(state.writes, []);
  });

  await t.test('packing proof can select and replace gallery photos and take camera photos', async t => {
    const { page, state } = await fixture(t, 390, { daytime: true, readyToPack: true });
    state.todo = 1;
    await page.goto(origin + '/packing');
    await page.getByRole('button', { name: 'Mark packed', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Mark packed', exact: true });
    const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iR1sAAAAASUVORK5CYII=', 'base64');
    async function pick(button, capture, name) {
      const pending = page.waitForEvent('filechooser');
      const section = dialog.getByRole('group', { name: capture ? 'Packed & Labelled Carton' : 'Products and quantities' });
      await section.getByRole('button', { name: button, exact: true }).click();
      const chooser = await pending;
      assert.equal(await chooser.element().getAttribute('capture'), capture);
      await chooser.setFiles({ name, mimeType: 'image/png', buffer: picture });
    }
    await pick('Choose from gallery', null, 'gallery.png');
    await dialog.getByRole('img', { name: 'Selected photo 1' }).waitFor();
    await pick('Replace photo 1', null, 'replacement.png');
    assert.equal(await dialog.getByRole('img', { name: /^Selected photo/ }).count(), 1);
    await pick('Take photo', 'environment', 'camera.png');
    await dialog.getByRole('img', { name: 'Selected photo 2' }).waitFor();
    await pick('Retake photo 2', 'environment', 'camera-replacement.png');
    assert.equal(await dialog.getByRole('img', { name: /^Selected photo/ }).count(), 2);
    assert.deepEqual(state.writes, []);
  });

  await t.test('daily history and totals clear at Dubai midnight even if refresh fails', async t => {
    const { page, state } = await fixture(t);
    await page.goto(origin + '/packing?tab=recent');
    await page.getByRole('heading', { name: 'Grand Printing', exact: true }).waitFor();
    const returnCount = page.locator('[aria-label="Recent completed return count"]');
    await returnCount.getByText('2', { exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: 'Completed returns' }).getByRole('link').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '320px navigation must not overflow');
    await page.getByText('View items · 1 item · 10 units', { exact: true }).click();
    await page.getByText('10 × 100yd Roll', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Mark packed|Mark delivered|Assign delivery|Record payment/ }).count(), 0);
    state.offline = true; await page.clock.fastForward(11000);
    await page.getByText('A new day has started. Refresh to see the latest activity.', { exact: true }).waitFor();
    await returnCount.getByText('—', { exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Grand Printing', exact: true }).count(), 0);
    assert.equal(await page.locator('article').count(), 0);
    assert.deepEqual(state.unexpected, []); assert.deepEqual(state.writes, []);
  });
  await t.test('a completed return confirmation expires while offline without exposing task details', async t => {
    const { page, state } = await fixture(t, 390, { aged: true });
    await page.goto(origin + '/packing/returns/' + orderId);
    await page.getByRole('heading', { name: 'Return completed', exact: true }).waitFor();
    assert.equal(await page.getByRole('searchbox', { name: 'Find a SKU or slot' }).count(), 0);
    state.offline = true;
    await page.clock.fastForward(11000);
    await page.getByText('This return is no longer available to your account.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Return completed', exact: true }).count(), 0);
    assert.deepEqual(state.unexpected, []);
  });
  for (const path of [`/packing/orders/${orderId}`, `/packing/deliveries/${orderId}`]) await t.test('saved link expires without retaining the old card: ' + path, async t => {
    const { page, state } = await fixture(t, 390, { aged: true }); await page.goto(origin + path);
    await page.getByRole('heading', { name: 'Carton ABC123', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: /Get directions|Call recipient/ }).count(), 0);
    state.offline = true; await page.clock.fastForward(11000);
    await page.getByText('This order activity is outside your three-day history. Contact an admin if you need help.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Carton ABC123', exact: true }).count(), 0);
    assert.deepEqual(state.unexpected, []); assert.deepEqual(state.writes, []);
  });
  await t.test('today names disappear at midnight while the permitted carton summary remains', async t => {
    const { page, state } = await fixture(t, 390); await page.goto(origin + `/packing/deliveries/${orderId}`);
    await page.getByRole('heading', { name: 'Grand Printing', exact: true }).waitFor();
    state.offline = true; await page.clock.fastForward(11000);
    await page.getByRole('heading', { name: 'Carton ABC123', exact: true }).waitFor();
    assert.equal(await page.getByText('Grand Printing', { exact: true }).count(), 0);
    assert.equal(await page.getByText('View items · 1 item · 10 units', { exact: true }).count(), 1);
  });
  await t.test('monthly order total is independent of the selected day and offers no older order list', async t => {
    const { page } = await fixture(t); await page.goto(origin + '/packing?tab=recent');
    const total = page.locator('[aria-label="Monthly delivery total"]');
    await total.getByText('15', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Yesterday', exact: true }).click();
    await total.getByText('15', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Day before yesterday', exact: true }).click();
    await total.getByText('15', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Last 7 days|This month/ }).count(), 0);
  });
  await t.test('recent order filters visibly highlight exactly the selected period', async t => {
    const { page } = await fixture(t, 390, { daytime: true });
    await page.goto(origin + '/packing?tab=recent');
    const history = page.getByRole('region', { name: 'Packing and deliveries', exact: true });
    const labels = ['Today', 'Yesterday', 'Day before yesterday', 'Packed orders'];
    for (const label of labels) {
      const button = history.getByRole('button', { name: label, exact: true });
      if (label === 'Today') await button.waitFor();
      else await button.click();
      await page.waitForFunction((selected) => {
        const buttons = [...document.querySelectorAll('section[aria-label="Packing and deliveries"] button[aria-pressed]')];
        const active = buttons.find(button => button.textContent === selected);
        const inactive = buttons.filter(button => button !== active);
        return active?.getAttribute('aria-pressed') === 'true' &&
          inactive.length === 3 &&
          inactive.every(button => button.getAttribute('aria-pressed') === 'false' &&
            getComputedStyle(button).backgroundColor !== getComputedStyle(active).backgroundColor);
      }, label);
      assert.equal(await history.getByRole('button', { pressed: true }).count(), 1);
    }
  });
  await t.test('permission errors remove a previously displayed history card', async t => {
    const { page, state } = await fixture(t); await page.goto(origin + '/packing?tab=recent');
    await page.getByRole('heading', { name: 'Grand Printing', exact: true }).waitFor();
    state.denied = true; await page.getByRole('button', { name: 'Refresh packing and delivery history', exact: true }).click();
    await page.getByText('This history is no longer available to this account.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Grand Printing', exact: true }).count(), 0);
    assert.deepEqual(state.unexpected, []);
  });
});
