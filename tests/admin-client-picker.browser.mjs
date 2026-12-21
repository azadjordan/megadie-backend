// All API requests are intercepted. No live customer, invoice, or payment data is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const origin = process.env.CLIENT_PICKER_TEST_ORIGIN || 'http://localhost:5173';
const id = number => number.toString(16).padStart(24, '0');
const client = (number, name, email, extra = {}) => ({
  _id: id(number), name, email, phoneNumber: `050000${number}`, isAdmin: false, approvalStatus: 'Approved', ...extra,
});
const alpha = client(201, 'Top Star Trading', 'accounts@topstar.test.invalid');
const beta = client(202, 'Top Star Trading', 'purchases@topstar.test.invalid');
const late = client(203, 'Zeta Ribbon Company', 'zeta@test.invalid');
const pending = client(204, 'Pending Client', 'pending@test.invalid', { approvalStatus: 'Pending' });
const staff = client(205, 'Staff Admin', 'staff@test.invalid', { isAdmin: true });
const worker = client(206, 'Staff Worker', 'worker@test.invalid', { isWorker: true });
const legacy = client(207, 'Legacy Account', 'legacy@test.invalid', { approvalStatus: undefined });
const users = [...Array.from({ length: 126 }, (_, index) => client(index + 1, `Bulk Company ${String(index + 1).padStart(3, '0')}`, `bulk${index + 1}@test.invalid`)), alpha, beta, late, pending, staff, worker, legacy];
const quoteId = id(301);

function pagination(page, limit, total) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return { page, limit, total, totalPages, hasPrev: page > 1, hasNext: page < totalPages };
}

async function openPicker(page, pickerId) {
  const trigger = page.locator(`#${pickerId}`);
  await trigger.click();
  const search = page.getByRole('combobox', { name: 'Search clients', exact: true });
  await search.waitFor();
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  return search;
}

async function choose(page, pickerId, text, account) {
  const search = await openPicker(page, pickerId);
  await search.fill(text);
  await page.getByRole('option', { name: `${account.name} ${account.email}`, exact: true }).click();
  await search.waitFor({ state: 'hidden' });
  await page.locator(`#${pickerId}`).getByText(account.email, { exact: false }).waitFor();
}

test('shared admin client search and accounting workflows', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  async function fixture(t, width = 1440) {
    const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 1000 } });
    t.after(() => context.close());
    await context.addInitScript(() => { window.open = () => ({}); });
    const state = {
      requests: [], errors: [], unexpected: [], searchFailures: 0, allocationFailures: 0,
      quote: { _id: quoteId, quoteNumber: 'REQ-TEST', status: 'Processing', user: alpha, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', requestedItems: [{ product: { _id: id(401), name: 'Ribbon roll', sku: 'TEST' }, productName: 'Ribbon roll', qty: 2, unitPrice: 21, availabilityStatus: 'SHORTAGE', availableNow: 1, shortage: 1 }], deliveryCharge: 15, extraFee: 0, totalPrice: 57 },
    };
    state.financeRows = [
      { customer: alpha, unpaidTotalMinor: 10000, overdueTotalMinor: 2500, oldestOverdueDate: "2026-11-25T00:00:00Z" },
      { customer: beta, unpaidTotalMinor: 5000, overdueTotalMinor: 5000, oldestOverdueDate: "2026-12-01T00:00:00Z" },
      { customer: late, unpaidTotalMinor: 7001, overdueTotalMinor: 0, oldestOverdueDate: null },
      { customer: staff, unpaidTotalMinor: 100, overdueTotalMinor: 0, oldestOverdueDate: null },
    ].map(row => ({ ...row, userId: row.customer._id, unpaidCount: 1, overdueCount: row.overdueTotalMinor > 0 ? 1 : 0 }));
    const absolute = Date.now() + 28800000;
    const metadata = () => ({ sessionId: 'client-picker-admin', sessionExpiresAt: Date.now() + 1800000, sessionAbsoluteExpiresAt: absolute, sessionServerTime: Date.now() });
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (!url.pathname.startsWith('/api/')) return url.origin === origin ? route.continue() : route.abort();
      const path = url.pathname.slice(4), method = req.method(), query = Object.fromEntries(url.searchParams);
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type,idempotency-key', 'access-control-allow-methods': 'GET,POST,PUT,OPTIONS' };
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const body = method === 'POST' || method === 'PUT' ? req.postDataJSON() : undefined;
      const reply = (data, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(data) });
      state.requests.push({ path, method, query, body, key: req.headers()['idempotency-key'] });
      if (path === '/users/account/profile') return reply({ data: { ...staff, ...metadata() } });
      if (path === '/users/session/activity') return reply({ data: metadata() });
      if (path === '/site-settings/maintenance-notice') return reply({ data: { enabled: false } });
      if (path === '/users') {
        const search = (query.search || '').toLowerCase();
        if (search === 'bulk company 001' && state.slowSearch) await delay(1400);
        if (search === 'zeta' && state.searchFailures > 0) {
          state.searchFailures--;
          return reply({ message: 'Temporary search failure' }, 503);
        }
        const rows = users.filter(user => (query.role !== 'user' || !user.isAdmin) &&
          (query.approvalStatus !== 'Approved' || !user.approvalStatus || user.approvalStatus === 'Approved') &&
          [user.name, user.email, user.phoneNumber].some(value => value.toLowerCase().includes(search)))
          .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
        const page = Number(query.page) || 1, limit = Number(query.limit) || 5;
        return reply({ data: rows.slice((page - 1) * limit, page * limit), pagination: pagination(page, limit, rows.length) });
      }
      if (/^\/users\/[a-f0-9]{24}$/.test(path)) {
        const user = users.find(row => row._id === path.split('/').at(-1));
        return user ? reply({ data: user }) : reply({ message: 'User not found' }, 404);
      }
      if ((path === '/invoices' || path === '/payments') && method === 'GET') {
        let rows = [];
        if (state.scopedRecords) {
          const customer = users.find(user => user._id === query.user);
          const prefix = query.user === beta._id ? 'BETA' : 'ALPHA';
          if (query.user === beta._id) await state.scopeGate;
          const outstandingFilter = query.unpaid === 'true';
          const invoice = { _id: id(prefix === 'BETA' ? 502 : 501), invoiceNumber: `${prefix}-CLIENT-INVOICE`, user: customer, status: 'Issued', source: 'Manual', paymentStatus: outstandingFilter ? 'PartiallyPaid' : 'Unpaid', amountMinor: 10000, balanceDueMinor: outstandingFilter ? 5005 : 10000, currency: 'AED', minorUnitFactor: 100 };
          rows = path === '/invoices' ? [invoice] : [{ _id: id(prefix === 'BETA' ? 602 : 601), user: customer, invoice, amountMinor: 100, paymentMethod: 'Cash', paymentDate: '2026-12-01' }];
        }
        return reply({ data: rows, pagination: pagination(Number(query.page) || 1, Number(query.limit) || 20, state.scopedRecords ? rows.length : 120) });
      }
      if (path === '/invoices/manual' && method === 'POST') {
        if (body.quoteId === quoteId) state.quote = { ...state.quote, manualInvoiceId: id(599), updatedAt: '2026-12-01T12:00:00Z' };
        return reply({ data: { _id: id(599), user: body.userId }, message: 'Manual invoice created.' }, 201);
      }
      if (path === '/invoices/summary') return reply({ unpaidTotalMinor: query.user === beta._id ? 5000 : 10000, unpaidCount: 1, overdueCount: 0, currency: 'AED', minorUnitFactor: 100 });
      if (path === '/invoices/outstanding-clients') {
        if (state.financeFailure) {
          state.financeFailure = false;
          return reply({ message: 'Temporary finance failure' }, 503);
        }
        const rows = state.financeRows;
        const summary = rows.reduce((total, row) => ({
          unpaidTotalMinor: total.unpaidTotalMinor + row.unpaidTotalMinor,
          overdueTotalMinor: total.overdueTotalMinor + row.overdueTotalMinor,
          unpaidCount: total.unpaidCount + row.unpaidCount,
          overdueCount: total.overdueCount + row.overdueCount,
        }), { unpaidTotalMinor: 0, overdueTotalMinor: 0, unpaidCount: 0, overdueCount: 0 });
        return reply({ ...summary, rows, clientCount: rows.filter(row => !row.customer.isAdmin).length,
          otherAccountCount: rows.filter(row => row.customer.isAdmin).length, currency: 'AED', minorUnitFactor: 100,
          asOf: '2026-12-21T08:00:00Z' });
      }
      if (path.startsWith('/invoices/soa/') || path.startsWith('/invoices/outstanding-balance/')) return route.fulfill({ status: 200, headers, contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF' });
      if (path.startsWith('/analytics/')) {
        const customer = users.find(user => user._id === query.customerId) || null;
        const prefix = customer?._id === beta._id ? 'BETA' : 'ALPHA';
        if (state.scopedRecords && query.customerId === beta._id && path !== '/analytics/overview') await state.scopeGate;
        return reply({ data: {
          scope: { customer }, range: { from: query.from, to: query.to }, metrics: {},
          customers: state.scopedRecords ? [{ customer, ordersCount: 1 }] : [],
          skus: state.scopedRecords ? [{ sku: `${prefix}-CLIENT-SKU` }] : [],
          charity: state.scopedRecords ? { breakdown: [{ key: prefix, label: `${prefix}-CLIENT-DONATION` }] } : {},
        } });
      }
      if (path === `/quotes/${quoteId}`) return reply({ data: state.quote });
      if (path === `/quotes/admin/${quoteId}/owner` && method === 'PUT') {
        state.quote = { ...state.quote, user: users.find(row => row._id === body.user), updatedAt: '2026-12-01T11:00:00Z' };
        return reply({ data: state.quote });
      }
      const payment = path.match(/^\/payments\/customer\/([a-f0-9]{24})\/(preview|allocate)$/);
      if (payment && method === 'POST') {
        const [, userId, action] = payment;
        const customer = users.find(row => row._id === userId);
        if (action === 'allocate') {
          if (state.allocationFailures > 0) {
            state.allocationFailures--;
            return reply({ message: 'Temporary allocation failure' }, 503);
          }
          if (state.applyFinancePayments) {
            const row = state.financeRows.find(row => row.userId === userId);
            if (row && Math.round(Number(body.amount) * 100) >= row.unpaidTotalMinor) {
              state.financeRows = state.financeRows.filter(row => row.userId !== userId);
            }
          }
          return reply({ message: 'Customer payment recorded.', data: { allocations: [] } }, 201);
        }
        if (userId === beta._id && Number(body?.amount) === 20) {
          await delay(700);
          return reply({ message: 'Preview temporarily unavailable' }, 503);
        }
        const total = userId === beta._id ? 5000 : 10000;
        const amountMinor = Math.round(Number(body?.amount || 0) * 100);
        return reply({ data: { customer, currency: 'AED', minorUnitFactor: 100, amountMinor, amountError: '', canAllocate: amountMinor > 0 && amountMinor <= total, unpaidTotalMinor: total, unpaidInvoiceCount: 1, appliedTotalMinor: amountMinor, balanceAfterPaymentMinor: total - amountMinor, allocations: [{ invoice: id(userId === beta._id ? 502 : 501), invoiceNumber: userId === beta._id ? 'BETA-INVOICE' : 'ALPHA-INVOICE', dueDate: '2026-12-01', balanceDueMinor: total, appliedMinor: amountMinor, balanceAfterMinor: total - amountMinor }] } });
      }
      state.unexpected.push(`${method} ${path}`);
      return reply({ message: 'Unexpected mocked API' }, 500);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => state.errors.push(error.message));
    t.after(() => { assert.deepEqual(state.unexpected, []); assert.deepEqual(state.errors, []); });
    return { page, state };
  }

  await t.test('billing and analytics hide previous client results until the new scope arrives', async t => {
    const { page, state } = await fixture(t);
    state.scopedRecords = true;
    let release;
    function holdScope() {
      state.scopeGate = new Promise(resolve => { release = resolve; });
    }
    t.after(() => release?.());
    for (const [path, pickerId] of [['invoices', 'invoices-user'], ['payments', 'payments-user']]) {
      holdScope();
      await page.goto(`${origin}/admin/${path}?user=${alpha._id}`);
      const oldRow = page.locator('table').getByText('ALPHA-CLIENT-INVOICE', { exact: true });
      await oldRow.waitFor();
      await choose(page, pickerId, 'purchases@topstar', beta);
      try {
        assert.equal(await oldRow.isVisible(), false, `${path} still displays the previous customer's record`);
      } finally { release(); }
      await page.locator('table').getByText('BETA-CLIENT-INVOICE', { exact: true }).waitFor();
    }
    holdScope();
    await page.goto(`${origin}/admin/analytics?customerId=${alpha._id}`);
    const oldMarkers = ['ALPHA-CLIENT-SKU', 'ALPHA-CLIENT-DONATION', alpha.email];
    for (const marker of oldMarkers) await page.locator('table').getByText(marker, { exact: true }).waitFor();
    await choose(page, 'analytics-customer', 'purchases@topstar', beta);
    await page.getByText(`Performance for ${beta.name} - ${beta.email} in this period.`, { exact: false }).waitFor();
    try {
      for (const marker of oldMarkers) assert.equal(await page.locator('table').getByText(marker, { exact: true }).isVisible(), false);
    } finally { release(); }
    await page.locator('table').getByText('BETA-CLIENT-SKU', { exact: true }).waitFor();
    await page.locator('table').getByText('BETA-CLIENT-DONATION', { exact: true }).waitFor();
    await page.locator('table').getByText(beta.email, { exact: true }).waitFor();
  });

  await t.test('invoice filter restores a saved client, supports keyboard, pagination, retries and current search responses', async t => {
    const { page, state } = await fixture(t);
    await page.goto(`${origin}/admin/invoices?page=3&limit=50&paymentStatus=Unpaid&user=${late._id}`);
    await page.locator('#invoices-user').getByText(late.name, { exact: false }).waitFor();
    assert.equal(state.requests.some(req => req.path === `/users/${late._id}`), true);
    assert.equal(state.requests.some(req => req.path === '/users'), false);
    const search = await openPicker(page, 'invoices-user');
    await page.getByRole('option', { name: /Bulk Company 001/ }).waitFor();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText('Page 2 of 6', { exact: true }).waitFor();
    await page.getByRole('option', { name: /Bulk Company 026/ }).waitFor();
    await search.fill('top star');
    await page.getByRole('option', { name: `${beta.name} ${beta.email}`, exact: true }).waitFor();
    await search.press('ArrowDown');
    await search.press('Enter');
    await search.waitFor({ state: 'hidden' });
    const query = new URL(page.url()).searchParams;
    assert.equal(query.get('user'), beta._id);
    assert.equal(query.get('page'), null);
    assert.equal(query.get('limit'), '50');
    assert.equal(query.get('paymentStatus'), 'Unpaid');
    await page.locator('#invoices-user').getByText(beta.email, { exact: false }).waitFor();
    await page.reload();
    await page.locator('#invoices-user').getByText(beta.email, { exact: false }).waitFor();

    await openPicker(page, 'invoices-user');
    state.slowSearch = true;
    await Promise.all([page.waitForRequest(req => req.url().includes('search=bulk+company+001')), search.fill('bulk company 001')]);
    await search.fill('top star');
    await page.getByRole('option', { name: `${alpha.name} ${alpha.email}`, exact: true }).waitFor();
    await delay(1600);
    assert.equal(await page.getByRole('option', { name: /Bulk Company 001/ }).count(), 0);
    assert.equal(await page.getByRole('listbox', { name: 'Matching clients' }).getByRole('option').count(), 2);
    state.searchFailures = 1;
    await search.fill('zeta');
    await page.getByText('Could not load clients.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByRole('option', { name: /Zeta Ribbon Company/ }).waitFor();
    await search.fill('no such customer');
    await page.getByText('No matching clients.', { exact: true }).waitFor();
    await search.fill(late.phoneNumber);
    await page.getByRole('option', { name: /Zeta Ribbon Company/ }).waitFor();
    await search.press('Escape');
    assert.match(await page.locator('#invoices-user').innerText(), /purchases@/);
    assert.equal(await page.locator('#invoices-user').evaluate(node => node === document.activeElement), true);
    await openPicker(page, 'invoices-user');
    await page.getByRole('button', { name: 'All users', exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.has('user'), false);
  });

  await t.test('manual invoices use an independent required client', async t => {
    const { page, state } = await fixture(t);
    await page.goto(`${origin}/admin/invoices?user=${alpha._id}`);
    await page.locator('#invoices-user').getByText(alpha.email, { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Create manual invoice', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create manual invoice' });
    assert.match(await dialog.locator('#create-manual-invoice-client').innerText(), /Select client/);
    await dialog.getByRole('button', { name: 'Create manual invoice', exact: true }).click();
    await dialog.getByText('Select a client.', { exact: true }).waitFor();
    await choose(page, 'create-manual-invoice-client', 'purchases@topstar', beta);
    await dialog.getByPlaceholder('Item 1').fill('Test ribbon');
    await dialog.locator('input[type=number][step="0.01"]').fill('21');
    await dialog.getByRole('button', { name: 'Create manual invoice', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const invoice = state.requests.find(req => req.path === '/invoices/manual');
    assert.equal(invoice.body.userId, beta._id);
    assert.equal(invoice.body.invoiceItems[0].unitPriceMinor, 2100);
    assert.equal(new URL(page.url()).searchParams.get('user'), alpha._id);
  });

  await t.test('mobile payment filters retain other filters and allow broader historical accounts', async t => {
    const { page, state } = await fixture(t, 390);
    await page.goto(`${origin}/admin/payments?page=3&method=Cash&user=${late._id}`);
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.locator('#payments-user').getByText(late.name, { exact: false }).waitFor();
    await choose(page, 'payments-user', 'pending client', pending);
    const query = new URL(page.url()).searchParams;
    assert.equal(query.get('user'), pending._id);
    assert.equal(query.get('method'), 'Cash');
    assert.equal(query.has('page'), false);
    assert.equal(state.requests.filter(req => req.path === '/users').at(-1).query.approvalStatus, undefined);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  await t.test('analytics preserves the period and searches non-admin accounts', async t => {
    const { page, state } = await fixture(t);
    await page.goto(`${origin}/admin/analytics?preset=custom&from=2026-11-01&to=2026-11-30&compare=none&customerId=${late._id}`);
    await page.locator('#analytics-customer').getByText(late.name, { exact: false }).waitFor();
    const search = await openPicker(page, 'analytics-customer');
    await search.fill('staff admin');
    await page.getByText('No matching clients.', { exact: true }).waitFor();
    await search.fill('pending client');
    await page.getByRole('option', { name: /Pending Client/ }).click();
    assert.equal(state.requests.filter(req => req.path === '/users').at(-1).query.role, 'user');
    const query = new URL(page.url()).searchParams;
    assert.equal(query.get('customerId'), pending._id);
    assert.equal(query.get('preset'), 'custom');
    assert.equal(query.get('from'), '2026-11-01');
    assert.equal(query.get('to'), '2026-11-30');
    assert.equal(query.get('compare'), 'none');
  });

  for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
    await t.test(`quote owner search results and pagination stay visible at ${viewport.width}px`, async t => {
      const { page, state } = await fixture(t, viewport.width);
      await page.setViewportSize(viewport);
      await page.goto(`${origin}/admin/requests/${quoteId}`);
      await page.getByRole('button', { name: 'Change owner', exact: true }).click();
      const search = await openPicker(page, 'request-owner');
      const menu = page.locator('#request-owner-popup');
      await menu.getByRole('option', { name: /Bulk Company 001/ }).waitFor();
      assert.equal(await menu.getByRole('option').count(), 25);

      await page.waitForFunction(() => {
        const popup = document.querySelector('#request-owner-popup');
        const card = popup.closest('section');
        const next = [...popup.querySelectorAll('button')].find(button => button.textContent === 'Next');
        const first = popup.querySelector('[role=option]');
        const bounds = popup.getBoundingClientRect();
        const footer = [...document.querySelectorAll('nav.fixed')].find(nav => nav.getClientRects().length);
        const bottom = footer ? footer.getBoundingClientRect().top : innerHeight;
        const reachable = element => {
          const rect = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        };
        return bounds.bottom <= card.getBoundingClientRect().bottom + 1
          && bounds.bottom <= bottom + 1 && bounds.top >= 0
          && reachable(first) && reachable(next);
      });

      await menu.getByRole('button', { name: 'Next', exact: true }).click();
      await menu.getByText('Page 2 of 6', { exact: true }).waitFor();
      await menu.getByRole('option', { name: /Bulk Company 026/ }).waitFor();
      await search.fill('purchases@topstar');
      await menu.getByRole('option', { name: `${beta.name} ${beta.email}`, exact: true }).click();
      await menu.waitFor({ state: 'hidden' });
      await page.locator('#request-owner').getByText(beta.email, { exact: false }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Update Owner', exact: true }).isEnabled(), true);
      assert.equal(state.requests.some(req => req.path.endsWith('/owner') && req.method === 'PUT'), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    });
  }

  await t.test('request owner draft is separate from saved invoice owner and requires confirmation', async t => {
    const { page, state } = await fixture(t);
    await page.goto(`${origin}/admin/requests/${quoteId}`);
    await page.getByRole('button', { name: 'Change owner', exact: true }).click();
    await choose(page, 'request-owner', 'purchases@topstar', beta);
    assert.equal(state.requests.some(req => req.path.endsWith('/owner') && req.method === 'PUT'), false);
    await page.getByRole('button', { name: 'Create Manual Invoice', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create manual invoice' });
    const lockedClient = dialog.locator('#create-manual-invoice-client');
    assert.equal(await lockedClient.isDisabled(), true);
    assert.match(await lockedClient.innerText(), /accounts@topstar/);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Update Owner', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Change owner', exact: true }).click();
    await choose(page, 'request-owner', 'purchases@topstar', beta);
    await page.getByRole('button', { name: 'Update Owner', exact: true }).click();
    await page.getByRole('button', { name: 'Change owner', exact: true }).waitFor();
    assert.equal(state.quote.user._id, beta._id);
    assert.equal(state.requests.filter(req => req.path.endsWith('/owner') && req.method === 'PUT').length, 1);
    // A later unsaved owner selection cannot change the quote invoice recipient.
    await page.getByRole('button', { name: 'Change owner', exact: true }).click();
    await choose(page, 'request-owner', 'accounts@topstar', alpha);
    await page.getByRole('button', { name: 'Create Manual Invoice', exact: true }).click();
    assert.match(await lockedClient.innerText(), /purchases@topstar/);
    await dialog.locator('input[type=number][step="0.01"]').fill('21');
    await dialog.getByRole('button', { name: 'Create manual invoice', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const invoice = state.requests.find(req => req.path === '/invoices/manual');
    assert.equal(invoice.body.quoteId, quoteId);
    assert.equal(invoice.body.userId, beta._id);
    await page.waitForFunction(() => document.querySelector('#request-owner')?.disabled || [...document.querySelectorAll('button')].some(button => button.textContent === 'Change owner' && button.disabled));
  });

  await t.test('client accounts allow historical accounts and keep payment eligibility and statements correct', async t => {
    const { page, state } = await fixture(t);
    await page.goto(origin + '/admin/finance/clients');
    await choose(page, 'finance-user-select', 'pending client', pending);
    await page.getByText('Customer payments require an approved client account.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Receive Payment', exact: true }).isDisabled(), true);
    await choose(page, 'finance-user-select', 'legacy account', legacy);
    assert.equal(new URL(page.url()).searchParams.get('user'), legacy._id);
    assert.equal(state.requests.filter(req => req.path === '/users').at(-1).query.approvalStatus, undefined);
    await Promise.all([page.waitForResponse(response => response.url().includes(`/invoices/soa/${legacy._id}`)), page.getByRole('button', { name: 'Generate SOA', exact: true }).click()]);
    await Promise.all([page.waitForResponse(response => response.url().includes(`/invoices/outstanding-balance/${legacy._id}`)), page.getByRole('button', { name: 'Outstanding Balance', exact: true }).click()]);
    await page.reload();
    await page.locator('#finance-user-select').getByText(legacy.email, { exact: false }).waitFor();
    await page.getByText('Unpaid balance', { exact: true }).locator('..').getByText(/0\.00/).waitFor();
    assert.match(await page.getByText('Unpaid balance', { exact: true }).locator('..').innerText(), /0\.00/);
    await openPicker(page, 'finance-user-select');
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.get('user'), null);
    await page.getByText('Select a client to review their balances, invoices, payments and statements.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Generate SOA', exact: true }).isDisabled(), true);
  });

  await t.test('outstanding balances can be filtered and reviewed without changing the business totals', async t => {
    const { page, state } = await fixture(t, 1024);
    await page.goto(origin + '/admin/finance');
    const list = page.getByRole('list', { name: 'Outstanding accounts' });
    const rows = list.getByRole('listitem');
    const alphaRow = list.getByRole('listitem').filter({ hasText: alpha.email });
    await alphaRow.waitFor();
    assert.equal(await rows.count(), 4);
    assert.match(await rows.first().innerText(), /accounts@topstar/);
    assert.match(await page.getByRole('heading', { name: 'Total outstanding', exact: true }).locator('..').innerText(), /221\.01/);
    await page.getByLabel('Sort by', { exact: true }).selectOption('overdue');
    assert.match(await rows.first().innerText(), /purchases@topstar/);
    await page.getByLabel('Sort by', { exact: true }).selectOption('oldest');
    assert.match(await rows.first().innerText(), /accounts@topstar/);
    await page.getByLabel('Balances', { exact: true }).selectOption('overdue');
    assert.equal(await rows.count(), 2);
    await page.getByLabel('Search clients', { exact: true }).fill(beta.email);
    assert.equal(await rows.count(), 1);
    assert.match(await page.getByRole('heading', { name: 'Total outstanding', exact: true }).locator('..').innerText(), /221\.01/);
    state.financeFailure = true;
    await page.getByRole('button', { name: 'Refresh balances', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Temporary finance failure' }).waitFor();
    assert.equal(await rows.count(), 1);
    await page.getByRole('button', { name: 'Refresh balances', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Temporary finance failure' }).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await list.getByRole('link', { name: `Review ${beta.name} ${beta.email}` }).click();
    await page.waitForURL(/\/admin\/finance\/clients\?user=/);
    await page.locator('#finance-user-select').getByText(beta.email, { exact: false }).waitFor();
    assert.equal(await list.count(), 0);
    const balance = page.getByText('Balance snapshot', { exact: true }).locator('../..');
    await balance.getByText(beta.email, { exact: false }).waitFor();
    await Promise.all([page.waitForResponse(response => response.url().includes(`/invoices/outstanding-balance/${beta._id}`)), page.getByRole('button', { name: 'Outstanding Balance', exact: true }).click()]);
    state.scopedRecords = true;
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/invoices' &&
        new URL(response.url()).searchParams.get('unpaid') === 'true'),
      page.getByRole('link', { name: 'View unpaid invoices', exact: true }).click(),
    ]);
    await page.waitForURL(/paymentStatus=outstanding/);
    const filteredRequest = state.requests.find(req => req.path === '/invoices' && req.query.unpaid === 'true');
    assert.equal(filteredRequest?.query.user, beta._id);
    assert.equal(filteredRequest?.query.status, 'Issued');
    await page.locator('table').getByText('50.05', { exact: true }).waitFor();
    const tabs = page.getByRole('navigation', { name: 'Finance navigation' });
    assert.equal(await tabs.getByRole('link', { name: 'Invoices', exact: true }).getAttribute('aria-current'), 'page');
    await tabs.getByRole('link', { name: 'Payments', exact: true }).click();
    await page.waitForURL(/\/admin\/payments\?user=/);
    await page.locator('#payments-user').getByText(beta.email, { exact: false }).waitFor();
    await page.getByText(`Client: ${beta.name} - ${beta.email}`, { exact: true }).waitFor();
    await tabs.getByRole('link', { name: 'Client Accounts', exact: true }).click();
    await page.locator('#finance-user-select').getByText(beta.email, { exact: false }).waitFor();
    await page.reload();
    await page.locator('#finance-user-select').getByText(beta.email, { exact: false }).waitFor();
    await tabs.getByRole('link', { name: 'Overview', exact: true }).click();
    await list.waitFor();
    assert.equal(new URL(page.url()).searchParams.get('user'), null);
    assert.match(await page.getByRole('heading', { name: 'Total outstanding', exact: true }).locator('..').innerText(), /221\.01/);
  });

  await t.test('a payment refreshes the outstanding list and keeps the selected client available on mobile', async t => {
    const { page, state } = await fixture(t, 390);
    state.applyFinancePayments = true;
    await page.goto(origin + '/admin/finance');
    const list = page.getByRole('list', { name: 'Outstanding accounts' });
    const alphaRow = list.getByRole('listitem').filter({ hasText: alpha.email });
    await alphaRow.getByRole('link', { name: `Review ${alpha.name} ${alpha.email}` }).click();
    await page.waitForURL(/\/admin\/finance\/clients\?user=/);
    await page.locator('#finance-user-select').getByText(alpha.email, { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Receive Payment', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Receive customer payment', exact: true });
    assert.match(await dialog.locator('#receive-payment-customer').innerText(), /accounts@topstar/);
    await dialog.getByPlaceholder('0.00').fill('100');
    await dialog.locator('select').nth(0).selectOption('Cash');
    await dialog.locator('select').nth(1).selectOption('Company Account');
    await dialog.getByRole('button', { name: 'Review Allocation', exact: true }).click();
    await dialog.getByRole('button', { name: 'Confirm & Record Payment', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('#finance-user-select').getByText(alpha.email, { exact: false }).waitFor();
    await page.getByText('Unpaid balance', { exact: true }).locator('..').getByText(/0\.00/).waitFor();
    assert.match(await page.getByText('Unpaid balance', { exact: true }).locator('..').innerText(), /0\.00/);
    await page.getByRole('navigation', { name: 'Finance navigation' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await list.waitFor();
    await alphaRow.waitFor({ state: 'detached' });
    assert.match(await page.getByRole('heading', { name: 'Total outstanding', exact: true }).locator('..').innerText(), /121\.01/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  await t.test('client pickers are usable inside mobile invoice, analytics and request screens', async t => {
    const { page } = await fixture(t, 390);
    await page.goto(origin + '/admin/invoices');
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await choose(page, 'invoices-user', 'accounts@topstar', alpha);
    await page.getByRole('button', { name: 'Create manual invoice', exact: true }).click();
    await choose(page, 'create-manual-invoice-client', 'zeta', late);
    await page.getByRole('dialog', { name: 'Create manual invoice' }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.goto(origin + '/admin/analytics');
    await choose(page, 'analytics-customer', 'zeta', late);
    await page.goto(`${origin}/admin/requests/${quoteId}`);
    await page.getByRole('button', { name: 'Change owner', exact: true }).click();
    await choose(page, 'request-owner', 'zeta', late);
    assert.equal(await page.getByRole('button', { name: 'Update Owner', exact: true }).isEnabled(), true);
  });

  await t.test('desktop payments and receiving payments use independent selections and reset on reopen', async t => {
    const { page } = await fixture(t);
    await page.goto(origin + '/admin/payments');
    await choose(page, 'payments-user', 'zeta', late);
    await page.goto(origin + '/admin/finance/clients');
    await choose(page, 'finance-user-select', 'accounts@topstar', alpha);
    await page.getByRole('button', { name: 'Receive Payment', exact: true }).click();
    await choose(page, 'receive-payment-customer', 'purchases@topstar', beta);
    const dialog = page.getByRole('dialog', { name: 'Receive customer payment', exact: true });
    await dialog.getByPlaceholder('0.00').fill('25');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Receive Payment', exact: true }).click();
    assert.match(await dialog.locator('#receive-payment-customer').innerText(), /accounts@topstar/);
    assert.equal(await dialog.getByPlaceholder('0.00').inputValue(), '');
  });

  await t.test('mobile payment allocation follows the new client and retries the same payment safely', async t => {
    const { page, state } = await fixture(t, 390);
    await page.goto(origin + '/admin/finance/clients');
    await choose(page, 'finance-user-select', 'accounts@topstar', alpha);
    await page.getByRole('button', { name: 'Receive Payment', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Receive customer payment', exact: true });
    assert.match(await dialog.locator('#receive-payment-customer').innerText(), /accounts@topstar/);
    await dialog.getByPlaceholder('0.00').fill('20');
    await dialog.locator('select').nth(0).selectOption('Cash');
    await dialog.locator('select').nth(1).selectOption('Company Account');
    const review = dialog.getByRole('button', { name: 'Review Allocation', exact: true });
    await dialog.getByText('ALPHA-INVOICE', { exact: true }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Review Allocation' && !button.disabled));
    await choose(page, 'receive-payment-customer', 'purchases@topstar', beta);
    assert.equal(await review.isDisabled(), true);
    assert.equal(await dialog.getByText('ALPHA-INVOICE', { exact: true }).count(), 0);
    await dialog.getByText('Preview temporarily unavailable', { exact: true }).waitFor();
    assert.equal(await review.isDisabled(), true);
    await dialog.getByPlaceholder('0.00').fill('25');
    await dialog.getByText('BETA-INVOICE', { exact: true }).waitFor();
    await review.click();
    await dialog.getByText(/purchases@topstar/).waitFor();
    state.allocationFailures = 1;
    await dialog.getByRole('button', { name: 'Confirm & Record Payment', exact: true }).click();
    await dialog.getByRole('button', { name: 'Retry recording', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const requests = state.requests.filter(req => req.path.endsWith('/allocate'));
    assert.equal(requests.length, 2);
    assert.equal(state.requests.filter(req => req.path === '/users').at(-1).query.approvalStatus, 'Approved');
    assert.equal(requests[0].path, `/payments/customer/${beta._id}/allocate`);
    assert.equal(requests[0].body.amount, 25);
    assert.ok(requests[0].key);
    assert.equal(requests[0].key, requests[1].key);
    assert.deepEqual(requests[0].body, requests[1].body);
    assert.match(await page.locator('#finance-user-select').innerText(), /accounts@topstar/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
