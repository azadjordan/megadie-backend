// Browser API interception prevents any production/database access or OS clipboard writes.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = process.env.DELIVERY_TEST_ORIGIN || "http://localhost:5173";
const details = { contactName: "Order Recipient", phoneNumber: "+123456", secondaryPhoneNumber: "", address: "Order-only address", googleMapsUrl: "https://maps.app.goo.gl/client", notes: "Receiving hours" };
const id = "100000000000000000000001";
const sessionAbsoluteExpiresAt = Date.now() + 28800000;
const sessionMetadata = () => ({ sessionId: "fixture-admin-session", sessionAbsoluteExpiresAt, sessionExpiresAt: Date.now() + 1800000, sessionServerTime: Date.now() });
const profile = { _id: "200000000000000000000001", name: "Admin", email: "admin@test.invalid", isAdmin: true, approvalStatus: "Approved" };

async function reviewMapIfNeeded(page) {
  const review = page.getByRole('checkbox', { name: 'The map pin is correct for this address.', exact: true });
  if (await review.isVisible()) await review.check();
}

async function openLegacyPreparation(page) {
  await page.getByRole("button", { name: "Assign packing", exact: true }).click();
  await page.getByRole("button", { name: "Copy packing message instead", exact: true }).click();
}

async function openCourierDetails(page) {
  await page.getByRole('button', { name: /^(Delivery|Delivery details|Delivery history|Confirm handoff|Confirm receipt)$/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Delivery', exact: true });
  await dialog.getByText('More delivery actions', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Courier message', exact: true }).click();
}

test("order delivery browser flow", { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  async function fixture(t, { legacy = false, mobile = false, status = "Shipping", locationOnly = false, assignedTo = "Ahmed", preparationMode = "prepare_deliver", packing = false, packed = false, out = false, returned = false } = {}) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1400, height: 1000 } });
    t.after(() => context.close());
    await context.addInitScript(() => {
      window.__copies = [];
      window.__copyFailure = false;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => {
        if (window.__copyFailure) throw new Error("Clipboard denied");
        window.__copies.push(text);
      } } });
      document.execCommand = () => false;
    });
    const state = { requests: [], unexpected: [], errors: [], conflict: false,
      order: { _id: id, orderNumber: "ORD-261102-023AD", status, assignedTo, preparationMode, createdAt: "2026-11-02T10:00:00Z", user: { _id: "client", name: "Alpha Beta Company", phoneNumber: "ACCOUNT-PHONE", address: "LIVE-PROFILE-ADDRESS" },
        orderItems: [{ product: "p1", sku: "SKU1", productName: "Grosgrain ribbon", qty: 4, unitPrice: 10 }], totalPrice: 40, allocationStatus: "Allocated", invoice: null,
        resolvedDelivery: { details: locationOnly ? { address: details.address, googleMapsUrl: details.googleMapsUrl } : { ...details }, savedToOrder: !legacy, revision: legacy ? 0 : 1, missingFields: locationOnly ? ["contactName", "phoneNumber"] : [] } },
    };
    if (packing || packed) state.order.packingSentAt = '2026-11-16T08:00:00Z';
    if (packed) state.order.packedAt = '2026-11-16T09:00:00Z';
    if (out || returned) state.order.deliveryMovement = { departedAt: '2026-11-16T10:00:00Z', ...(returned ? { returnedAt: '2026-11-16T11:00:00Z' } : {}) };
    state.customer = { ...state.order.user, email: "client@test.invalid", deliveryContactName: "", deliveryPhoneNumber: "" };
    const sheet = () => ({ orderId: id, orderNumber: state.order.orderNumber, status: state.order.status,
      preparationMode: state.order.preparationMode, customerName: state.order.user.name,
      customerLocation: { address: state.customer.address || "", googleMapsUrl: state.customer.deliveryGoogleMapsUrl || "" },
      preparationProblems: state.preparationProblems || [],
      generatedAt: "2026-11-02T10:00:00Z", label: "Alpha Beta Company — 023AD", assignedTo: state.order.assignedTo, delivery: { ...state.order.resolvedDelivery, missingFields: state.order.resolvedDelivery.missingFields.filter((key) => key === "addressOrLocation") },
      problems: [...(state.preparationProblems || [])], notices: [],
      picks: [{ slot: "A10-AE1", sku: "SKU1", name: "Grosgrain ribbon", qty: 1 }, { slot: "A2-AE1", sku: "SKU1", name: "Grosgrain ribbon", qty: 3 }],
      items: [{ productId: "p1", sku: "SKU1", name: "Grosgrain ribbon", orderedQty: 4, allocatedQty: 4 }],
    });
    const packingSheet = () => ({
        orderId: id, orderNumber: state.order.orderNumber, status: state.order.status, customerName: state.customer.name,
        label: "Alpha Beta Company — 023AD", customerId: "client", worker: state.packingWorker || null, sentAt: state.packingWorker ? "2026-11-18T08:00:00Z" : null, version: 0, deliveryRevision: state.order.resolvedDelivery.revision,
        deliveryDetails: state.order.resolvedDelivery.details || {}, customerLocation: { address: state.customer.address || "", googleMapsUrl: state.customer.deliveryGoogleMapsUrl || "" }, deliverySavedToOrder: state.order.resolvedDelivery.savedToOrder,
        preparationMode: state.order.preparationMode, items: [{ productId: "p1", sku: "SKU1", qty: 4, reservedQty: 4 }], problems: [],
    });
    await context.route("**/*", async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return url.origin === origin ? route.continue() : route.abort();
      const path = url.pathname.slice(4), method = request.method();
      const headers = { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,PUT,POST,OPTIONS" };
      const reply = (body, status = 200) => route.fulfill({ status, headers, contentType: "application/json", body: JSON.stringify(body) });
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
      state.requests.push({ path, method, body: ["PUT", "POST"].includes(method) ? request.postDataJSON() : undefined });
      if (path === "/users/account/profile" && method === "GET") return reply({ data: { ...(state.ownProfile || profile), ...sessionMetadata() } });
      if (path === '/users/account/profile' && method === 'PUT') {
        const body = request.postDataJSON();
        state.ownProfile = { ...state.ownProfile, ...body };
        return reply({ data: { ...state.ownProfile, ...sessionMetadata() } });
      }
      if (path === "/users/session/activity") return reply({ data: sessionMetadata() });
      if (path === "/site-settings/maintenance-notice") return reply({ data: { enabled: false } });
      if (path === "/users/client" && method === "GET") return reply({ data: state.customer });
      if (path === "/users/client" && method === "PUT") {
        const body = request.postDataJSON();
        if (Object.hasOwn(body, 'address') || Object.hasOwn(body, 'deliveryGoogleMapsUrl')) {
          const current = { address: state.customer.address || '', googleMapsUrl: state.customer.deliveryGoogleMapsUrl || '' };
          if (JSON.stringify(current) !== JSON.stringify(body.expectedCustomerLocation)) return reply({ message: 'Client default location changed. Reload and review before saving.' }, 409);
        }
        state.customer = { ...state.customer, ...body }; return reply({ data: state.customer });
      }
      if (path === "/user-prices/client" || path === "/price-rules") return reply({ data: [] });
      if (path === "/packing/workers") return reply({ data: state.workers || [] });
      if (path === '/orders/work-summary') return reply({ data: {} });
      if (path === '/orders' && method === 'GET') return reply({ data: [state.order], pagination: { page: 1, totalPages: 1, total: 1, limit: 20 } });
      if (path === '/packing/evidence/history' && method === 'GET') return reply({ data: { orderNumber: state.order.orderNumber, events: [] } });
      if (path === '/couriers' && method === 'GET') return reply([]);
      if (path === `/packing/orders/${id}`) return reply({ data: packingSheet() });
      if (path === `/packing/orders/${id}/send` && method === 'POST') {
        const body = request.postDataJSON();
        state.packingWorker = { id: body.workerId, name: 'Worker Ahmed', enabled: true };
        state.order.preparationMode = body.preparationMode;
        state.order.resolvedDelivery = { details: body.deliveryDetails, revision: body.expectedDeliveryRevision + 1, savedToOrder: true, missingFields: [] };
        if (body.saveCustomerLocation) Object.assign(state.customer, { address: body.deliveryDetails.address, deliveryGoogleMapsUrl: body.deliveryDetails.googleMapsUrl });
        return reply({ message: 'Order sent to worker.', data: packingSheet() });
      }
      if (path === `/orders/${id}` && method === "GET") return reply({ data: { ...state.order, customerLocation: { address: state.customer.address || "", googleMapsUrl: state.customer.deliveryGoogleMapsUrl || "" } } });
      if (path === `/orders/${id}/movement` && method === "GET") return reply({ data: { version: 0, history: [], blockers: {} } });
      if (path === `/orders/${id}/fulfillment-sheet` && method === "GET") {
        if (state.failNextSheet) { state.failNextSheet = false; return reply({ message: "Could not refresh preparation details." }, 500); }
        return reply({ data: sheet() });
      }
      if (path === `/orders/${id}/delivery-details` && method === "PUT") {
        if (state.conflict) {
          state.conflict = false;
          if (state.conflictAssignedTo !== undefined) state.order.assignedTo = state.conflictAssignedTo;
          state.order.resolvedDelivery = { ...state.order.resolvedDelivery, revision: 2, details: { ...details, contactName: "Other admin" } };
          return reply({ message: "Order changed. Reload and review before saving." }, 409);
        }
        const body = request.postDataJSON();
        if (body.saveCustomerLocation) {
          const current = { address: state.customer.address || "", googleMapsUrl: state.customer.deliveryGoogleMapsUrl || "" };
          if (JSON.stringify(current) !== JSON.stringify(body.expectedCustomerLocation)) return reply({ message: "Customer default location changed. Reload details and review before saving." }, 409);
          state.customer.address = body.deliveryDetails.address;
          state.customer.deliveryGoogleMapsUrl = body.deliveryDetails.googleMapsUrl;
        }
        if (Object.hasOwn(body, "preparationMode")) state.order.preparationMode = body.preparationMode;
        if (Object.hasOwn(body, "assignedTo")) {
          if (!body.assignedTo.trim()) return reply({ message: "Assigned To is required." }, 400);
          state.order.assignedTo = body.assignedTo.trim();
        }
        assert.equal(body.expectedRevision, state.order.resolvedDelivery.revision);
        state.order.resolvedDelivery = { details: body.deliveryDetails, savedToOrder: true, revision: body.expectedRevision + 1, missingFields: [] };
        if (state.failSheetAfterSave) { state.failSheetAfterSave = false; state.failNextSheet = true; }
        return reply({ data: { _id: id, customerId: "client", preparationMode: state.order.preparationMode, assignedTo: state.order.assignedTo, ...(body.saveCustomerLocation ? { customerLocation: { address: state.customer.address, googleMapsUrl: state.customer.deliveryGoogleMapsUrl } } : {}), resolvedDelivery: state.order.resolvedDelivery } });
      }
      state.unexpected.push(`${method} ${path}`);
      return reply({ message: "Unexpected test request" }, 500);
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => state.errors.push(error.message));
    t.after(() => { assert.deepEqual(state.errors, []); assert.deepEqual(state.unexpected, []); });
    await page.goto(origin + "/admin/orders");
    await page.getByText(state.order.orderNumber, { exact: true }).waitFor();
    return { page, state };
  }

  for (const stage of ['packing', 'packed']) await t.test(`orders list copies the latest courier message while ${stage}`, async t => {
    const { page, state } = await fixture(t, { packing: true, packed: stage === 'packed', mobile: stage === 'packing' });
    state.order.resolvedDelivery.details.address = 'Updated delivery address';
    state.order.resolvedDelivery.details.googleMapsUrl = '';
    await page.getByRole('button', { name: /^More actions for / }).click();
    assert.equal(await page.getByRole('menuitem', { name: 'Copy courier message', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Copy message', exact: true }).count(), 0);
    await page.getByRole('menuitem', { name: 'Share with courier', exact: true }).click();
    await page.getByRole('dialog', {name: 'Share with courier'}).getByRole('button', {name: 'Copy message'}).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    const message = await page.evaluate(() => window.__copies[0]);
    assert.match(message, /Updated delivery address/);
    assert.doesNotMatch(message, /Order-only address|LIVE-PROFILE-ADDRESS|Receiving hours/);
    assert.match(message, /within the client's operating hours/);
    assert.equal(await page.getByRole('dialog', { name: 'Delivery' }).count(), 0);
    assert.equal(state.requests.filter(request => request.path === '/orders/' + id && request.method === 'GET').length, 2);
    assert.equal(state.requests.filter(request => request.method === 'PUT').length, 0);
  });

  await t.test('orders list reviews incomplete courier details before copying', async t => {
    const { page, state } = await fixture(t, { legacy: true, locationOnly: true, packing: true });
    await page.getByRole('button', { name: /^More actions for / }).click();
    await page.getByRole('menuitem', { name: 'Share with courier', exact: true }).click();
    await page.getByRole('button', {name: 'Review delivery details', exact: true}).click();
    const dialog = page.getByRole('dialog', { name: 'Delivery' });
    const copy = dialog.getByRole('button', { name: 'Save & Copy', exact: true });
    await copy.waitFor();
    assert.equal(await copy.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    await dialog.getByLabel('Recipient name', { exact: true }).fill('New receiver');
    await dialog.getByLabel('Primary phone', { exact: true }).fill('+971509998888');
    await dialog.getByLabel('Internal delivery notes', { exact: true }).fill('Internal client comment');
    await dialog.getByLabel('Note 1', { exact: true }).fill('Call reception on arrival.');
    const preview = await dialog.getByLabel('Message preview').inputValue();
    assert.doesNotMatch(preview, /Internal client comment/);
    assert.match(preview, /Call reception on arrival/);
    await copy.click();
    await page.waitForFunction(() => window.__copies.length === 1);
    const message = await page.evaluate(() => window.__copies[0]);
    assert.match(message, /New receiver/);
    assert.match(message, /Call reception on arrival/);
    assert.doesNotMatch(message, /Internal client comment/);
    assert.equal(state.order.resolvedDelivery.savedToOrder, true);
    assert.equal(state.order.resolvedDelivery.details.notes, 'Internal client comment');
    assert.equal(state.requests.filter(request => request.method === 'PUT' && request.path.endsWith('/delivery-details')).length, 1);
  });

  await t.test('arrange pickup copies only courier instructions', async t => {
    const { page, state } = await fixture(t, { packed: true });
    state.order.courierPickup = { state: 'needs_pickup', plan: 'courier', nextAction: 'arrange_pickup', version: 1 };
    await page.reload();
    await page.getByRole('button', { name: 'Arrange pickup', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Delivery' });
    await dialog.getByRole('button', { name: 'Copy courier message', exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    const message = await page.evaluate(() => window.__copies[0]);
    assert.match(message, /Order Recipient/);
    assert.match(message, /within the client's operating hours/);
    assert.doesNotMatch(message, /Receiving hours/);
  });

  await t.test('courier dialog offers explicit default saving without changing assignments', async t => {
    const { page, state } = await fixture(t, { packed: true, mobile: true });
    await openCourierDetails(page);
    const dialog = page.getByRole('dialog');
    const checkbox = dialog.getByRole('checkbox', { name: /Also save this address and map for future orders/ });
    assert.equal(await checkbox.isChecked(), false);
    await dialog.getByRole('button', { name: 'Use client’s default', exact: true }).click();
    assert.equal(await dialog.getByLabel('Address', { exact: true }).inputValue(), 'LIVE-PROFILE-ADDRESS');
    assert.equal(state.requests.filter(r => r.method === 'PUT').length, 0);
    await dialog.getByLabel('Address', { exact: true }).fill('Usual warehouse');
    await dialog.getByLabel('Google Maps location', { exact: true }).fill('https://maps.app.goo.gl/usual-warehouse');
    await checkbox.check();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await dialog.screenshot({ path: '/tmp/megadie-courier-location-mobile.png' });
    await dialog.getByRole('button', { name: 'Save details', exact: true }).click();
    await page.getByText('Order details and customer default location saved.', { exact: true }).waitFor();
    const write = state.requests.find(r => r.method === 'PUT');
    assert.equal(write.body.saveCustomerLocation, true);
    assert.deepEqual(write.body.expectedCustomerLocation, { address: 'LIVE-PROFILE-ADDRESS', googleMapsUrl: '' });
    assert.equal(Object.hasOwn(write.body, 'assignedTo'), false);
    assert.equal(Object.hasOwn(write.body, 'preparationMode'), false);
    assert.equal(state.customer.address, 'Usual warehouse');
    assert.equal(state.customer.phoneNumber, 'ACCOUNT-PHONE');
    assert.equal(await checkbox.isChecked(), false);
  });
  await t.test('changing an address requires reviewing, replacing, or clearing its existing map', async t => {
    const { page, state } = await fixture(t);
    await openCourierDetails(page);
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Address', { exact: true }).fill('Different building');
    const save = dialog.getByRole('button', { name: 'Save for this order', exact: true });
    assert.equal(await save.isDisabled(), true);
    assert.equal(await dialog.getByRole('link', { name: 'Check map pin' }).getAttribute('href'), details.googleMapsUrl);
    await dialog.getByRole('checkbox', { name: 'The map pin is correct for this address.', exact: true }).check();
    assert.equal(await save.isEnabled(), true);
    await dialog.getByLabel('Address', { exact: true }).fill('Another building');
    assert.equal(await save.isDisabled(), true);
    await dialog.getByRole('button', { name: 'Clear map link', exact: true }).click();
    assert.equal(await save.isEnabled(), true);
    await save.click();
    await page.getByText('Delivery details saved for this order.', { exact: true }).waitFor();
    assert.equal(state.order.resolvedDelivery.details.googleMapsUrl, '');
    assert.equal(state.customer.address, 'LIVE-PROFILE-ADDRESS');
  });
  await t.test('worker assignment shows the same visible location controls and sends the original default', async t => {
    const { page, state } = await fixture(t);
    state.workers = [{ _id: 'worker', name: 'Worker Ahmed' }];
    await page.getByRole('button', { name: 'Assign packing', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const checkbox = dialog.getByRole('checkbox', { name: /Also save this address and map for future orders/ });
    await checkbox.waitFor();
    assert.equal(await checkbox.isVisible(), true);
    assert.equal(await checkbox.isChecked(), false);
    await dialog.getByRole('button', { name: 'Use client’s default', exact: true }).click();
    await dialog.getByLabel('Address', { exact: true }).fill('Usual packing destination');
    await checkbox.check();
    await dialog.screenshot({ path: '/tmp/megadie-worker-location.png' });
    const refreshedWorkers = page.waitForResponse(response => new URL(response.url()).pathname === '/api/packing/workers');
    await dialog.getByRole('button', { name: 'Assign packing', exact: true }).click();
    await refreshedWorkers;
    await dialog.getByText('Assigned to Worker Ahmed', { exact: true }).waitFor();
    const write = state.requests.find(r => r.path.endsWith('/send'));
    assert.equal(write.body.saveCustomerLocation, true);
    assert.deepEqual(write.body.expectedCustomerLocation, { address: 'LIVE-PROFILE-ADDRESS', googleMapsUrl: '' });
    assert.equal(state.customer.address, 'Usual packing destination');
  });
  await t.test('editing an unrelated client field omits the location and does not overwrite newer defaults', async t => {
    const { page, state } = await fixture(t);
    await page.goto(origin + '/admin/users/client/edit');
    await page.getByRole('button', { name: 'Update Info', exact: true }).waitFor();
    await page.locator('input[type="text"]').first().fill('Renamed company');
    state.customer.address = 'Updated elsewhere';
    await page.getByRole('button', { name: 'Update Info', exact: true }).click();
    await page.getByText('User info updated.', { exact: true }).waitFor();
    const write = state.requests.find(r => r.path === '/users/client' && r.method === 'PUT');
    assert.deepEqual(write.body, { name: 'Renamed company' });
    assert.equal(state.customer.address, 'Updated elsewhere');
    assert.equal(await page.getByLabel('Address', { exact: true }).inputValue(), 'Updated elsewhere');
  });
  await t.test('client cache refresh preserves a draft and stale location saves require an explicit reload', async t => {
    const { page, state } = await fixture(t);
    await page.goto(origin + '/admin/users/client/edit');
    await page.getByRole('button', { name: 'Update Info', exact: true }).waitFor();
    await page.locator('input[type="text"]').first().fill('Draft company name');
    await page.getByLabel('Address', { exact: true }).fill('My draft location');
    state.customer = { ...state.customer, address: 'Newer saved location', updatedAt: '2026-11-18T12:00:00Z' };
    await page.getByRole('button', { name: 'Approval', exact: true }).click();
    await page.getByLabel('Internal note', { exact: true }).fill('Call before the next order');
    await page.getByRole('button', { name: 'Save Note', exact: true }).click();
    await page.getByText('Internal note updated.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'User Info', exact: true }).click();
    await page.getByText('Client details changed elsewhere. Your draft has been kept.', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Address', { exact: true }).inputValue(), 'My draft location');
    assert.equal(await page.locator('input[type="text"]').first().inputValue(), 'Draft company name');
    await page.getByRole('button', { name: 'Update Info', exact: true }).click();
    await page.getByText('Client default location changed. Reload and review before saving.', { exact: true }).first().waitFor();
    assert.equal(await page.getByLabel('Address', { exact: true }).inputValue(), 'My draft location');
    assert.equal(state.customer.address, 'Newer saved location');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Reload client details', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#location-address')?.value === 'Newer saved location');
    assert.equal(await page.locator('input[type="text"]').first().inputValue(), 'Alpha Beta Company');
  });
  await t.test('the profile form shows the saved map and requires review before keeping it with another address', async t => {
    const { page, state } = await fixture(t);
    state.ownProfile = { ...profile, address: 'Profile warehouse', deliveryGoogleMapsUrl: 'https://maps.app.goo.gl/profile' };
    await page.goto(origin + '/account/profile');
    await page.getByRole('button', { name: 'Edit Profile', exact: true }).click();
    assert.equal(await page.getByLabel('Google Maps location', { exact: true }).inputValue(), state.ownProfile.deliveryGoogleMapsUrl);
    await page.getByLabel('Address', { exact: true }).fill('Profile warehouse annex');
    const save = page.getByRole('button', { name: 'Save changes', exact: true });
    assert.equal(await save.isDisabled(), true);
    await page.getByRole('checkbox', { name: 'The map pin is correct for this address.', exact: true }).check();
    assert.equal(await save.isEnabled(), true);
    await save.click();
    await page.getByText('Saved', { exact: true }).waitFor();
    const write = state.requests.find(r => r.path === '/users/account/profile' && r.method === 'PUT');
    assert.deepEqual(write.body.expectedCustomerLocation, { address: 'Profile warehouse', googleMapsUrl: 'https://maps.app.goo.gl/profile' });
    assert.equal(write.body.confirmedMapLocation, true);
    assert.equal(write.body.address, 'Profile warehouse annex');
    assert.equal(Object.hasOwn(write.body, 'name'), false);
    assert.equal(state.order.resolvedDelivery.details.address, details.address);
  });
  await t.test("every opening reviews fresh details with one fetch and no automatic copying", async (t) => {
    const { page, state } = await fixture(t);
    assert.equal(state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length, 0);
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    const preview = await page.getByLabel("Message preview").inputValue();
    assert.ok(preview.startsWith("*PREPARE & DELIVER*\n_Client:_ *Alpha Beta Company*\n_Order:_ ORD-261102-023AD\n_Carton Tag:_ *Alpha Beta Company — 023AD*\n_Assigned To:_ *Ahmed*\n*1 item — 4 units*"));
    assert.match(preview, /\*01\)\* SKU1\n   ↳ A2-AE1: \*3 units\*\n   ↳ A10-AE1: \*1 unit\*/);
    assert.ok(preview.includes("☐ *01)* SKU1 — *4*\n*Total: 1 item — 4 units*"));
    assert.doesNotMatch(preview, /LIVE-PROFILE|ACCOUNT-PHONE|PICKUP|Order total|Grosgrain ribbon|Order Recipient|Contact:|Phone:|Notes:|Receiving hours/);
    assert.equal(await page.getByLabel("Message preview").getAttribute("readonly"), "");
    assert.equal(await page.getByLabel("Recipient name", { exact: true }).count(), 0);
    assert.equal(await page.getByLabel("Primary phone", { exact: true }).count(), 0);
    assert.equal(await page.getByLabel("Internal delivery notes", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "View order and reservations" }).getAttribute("href"), `/admin/orders/${id}`);
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    state.order.resolvedDelivery.details.address = "NEW-ADDRESS";
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.evaluate(() => window.__copies.length), 1);
    assert.match(await page.getByLabel("Message preview").inputValue(), /NEW-ADDRESS/);
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 2);
    assert.match(await page.evaluate(() => window.__copies[1]), /NEW-ADDRESS/);
    assert.equal(state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length, 2);
    assert.equal(state.requests.filter((r) => r.method !== "GET" && r.path !== "/users/session/activity").length, 0);
  });
  await t.test("legacy destination is reviewed and saved to the order, then the updated sheet copies", async (t) => {
    const { page, state } = await fixture(t, { legacy: true });
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    const close = page.getByRole("button", { name: "Close prepare order" });
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Save & Copy");
    await page.keyboard.press("Tab");
    assert.equal(await close.evaluate((node) => node === document.activeElement), true);
    await page.getByLabel("Address", { exact: true }).fill("New order destination");
    await reviewMapIfNeeded(page);
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.match(await page.evaluate(() => window.__copies[0]), /New order destination/);
    const writes = state.requests.filter((r) => r.method !== "GET" && r.path !== "/users/session/activity");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, `/orders/${id}/delivery-details`);
    assert.equal(writes[0].body.expectedRevision, 0);
    assert.equal(state.order.user.address, "LIVE-PROFILE-ADDRESS");
  });
  await t.test("staff copying accepts location-only details for current and legacy orders", async (t) => {
    for (const legacy of [false, true]) {
      const { page, state } = await fixture(t, { locationOnly: true, legacy });
      await openLegacyPreparation(page);
      await page.getByRole("dialog").waitFor();
      const copy = page.getByRole("dialog").getByRole("button", { name: legacy ? "Save & Copy" : "Copy", exact: true });
      assert.equal(await copy.isEnabled(), true);
      await copy.click();
      await page.waitForFunction(() => window.__copies.length === 1);
      const text = await page.evaluate(() => window.__copies[0]);
      assert.match(text, /_Address:_ Order-only address/);
      assert.doesNotMatch(text, /Contact:|Phone:|Notes:|Grosgrain ribbon|Order Recipient/);
      assert.match(text, /_Assigned To:_ \*Ahmed\*/);
      assert.equal(state.requests.filter((r) => r.method === "PUT").length, legacy ? 1 : 0);
    }
  });
  await t.test("assignment is mandatory, saves on request, reopens and cannot be cleared", async (t) => {
    const { page, state } = await fixture(t, { assignedTo: "" });
    const open = async () => {
      await openLegacyPreparation(page);
      await page.getByRole("dialog").waitFor();
    };
    await open();
    const assignee = page.getByLabel("Assigned To", { exact: true });
    assert.equal(await assignee.getAttribute("required"), "");
    assert.equal(await assignee.getAttribute("aria-invalid"), "true");
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Copy preparation draft", exact: true }).isDisabled(), true);
    await assignee.fill("   ");
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).isDisabled(), true);
    await page.getByLabel("Assigned To").fill("Unsaved name");
    await page.getByRole("button", { name: "Close prepare order", exact: true }).click();
    await open();
    assert.equal(await page.getByLabel("Assigned To").inputValue(), "");
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 0);
    const readsBefore = state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length;
    await page.getByLabel("Assigned To").fill("  Ahmed  ");
    assert.match(await page.getByLabel("Message preview").inputValue(), /_Carton Tag:_ \*Alpha Beta Company — 023AD\*\n_Assigned To:_ \*Ahmed\*/);
    assert.match(await page.getByLabel("Message preview").inputValue(), /^\*PREPARE & DELIVER\*/);
    assert.equal(state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length, readsBefore);
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.order.assignedTo, "Ahmed");
    assert.match(await page.evaluate(() => window.__copies[0]), /_Assigned To:_ \*Ahmed\*/);
    const write = state.requests.find((r) => r.method === "PUT");
    assert.equal(write.body.assignedTo, "Ahmed");
    assert.equal(write.body.deliveryDetails.contactName, "Order Recipient");
    assert.equal(write.body.deliveryDetails.phoneNumber, "+123456");
    assert.equal(write.body.deliveryDetails.notes, "Receiving hours");
    await open();
    assert.equal(await page.getByLabel("Assigned To").inputValue(), "Ahmed");
    for (const blank of ["", "   "]) {
      await page.getByLabel("Assigned To").fill(blank);
      assert.equal(await page.getByRole("button", { name: "Save & Copy", exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole("button", { name: "Save for this order", exact: true }).isDisabled(), true);
    }
    assert.equal(state.order.assignedTo, "Ahmed");
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    await page.getByLabel("Assigned To").fill("Samir");
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 2);
    assert.equal(state.order.assignedTo, "Samir");
    assert.match(await page.evaluate(() => window.__copies[1]), /_Assigned To:_ \*Samir\*/);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 2);
    assert.equal(state.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/users/")).length, 0);
  });
  await t.test("draft copying requires and saves an assignee before copying", async (t) => {
    const { page, state } = await fixture(t, { assignedTo: "" });
    state.preparationProblems = ["Reservations need review before picking."];
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByRole("button", { name: "Copy preparation draft", exact: true }).isDisabled(), true);
    await page.getByLabel("Assigned To").fill("Ahmed");
    await page.getByRole("button", { name: "Save & Copy Draft", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.order.assignedTo, "Ahmed");
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    const text = await page.evaluate(() => window.__copies[0]);
    assert.match(text, /^\*PREPARATION DRAFT — HOLD\*/);
    assert.match(text, /_Assigned To:_ \*Ahmed\*/);
    assert.match(text, /Reservations need review/);
  });
  await t.test("a conflicting assignment preserves entered text and reloads the winning assignee", async (t) => {
    const { page, state } = await fixture(t, { assignedTo: "Existing worker" });
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Assigned To").fill("My edited worker");
    state.conflict = true;
    state.conflictAssignedTo = "Other worker";
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByText("Order changed. Reload and review before saving.").first().waitFor();
    assert.equal(await page.getByLabel("Assigned To").inputValue(), "My edited worker");
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Reload details" }).click();
    await page.waitForFunction(() => document.querySelector("#order-assigned-to")?.value === "Other worker");
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.match(await page.evaluate(() => window.__copies[0]), /_Assigned To:_ \*Other worker\*/);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
  });
  await t.test("Courier edits are order-only and conflicting saves keep entered text", async (t) => {
    const { page, state } = await fixture(t);
    await openCourierDetails(page);
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Recipient name").fill("My unsaved contact");
    state.conflict = true;
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByText("Order changed. Reload and review before saving.").first().waitFor();
    assert.equal(await page.getByLabel("Recipient name").inputValue(), "My unsaved contact");
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Reload details" }).click();
    await page.waitForFunction(() => document.querySelector("#courier-contact-name")?.value === "Other admin");
    await page.getByRole("dialog").getByRole("button", { name: "Copy courier message", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    const text = await page.evaluate(() => window.__copies[0]);
    assert.match(text, /Other admin/);
    assert.match(text, /_PICKUP_/);
    assert.equal(state.requests.filter((r) => r.path.startsWith("/users/") && r.method === "PUT").length, 0);
  });
  await t.test("incomplete order destination can be saved without filling blanks from the profile", async (t) => {
    const { page, state } = await fixture(t);
    await openCourierDetails(page);
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Google Maps location").fill("");
    await page.getByLabel("Address", { exact: true }).fill("");
    await reviewMapIfNeeded(page);
    await page.getByRole("button", { name: "Save for this order", exact: true }).click();
    await page.getByText("Delivery details saved for this order.").first().waitFor();
    assert.equal(state.order.resolvedDelivery.details.address, "");
    assert.equal(state.order.user.address, "LIVE-PROFILE-ADDRESS");
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy courier message", exact: true }).isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
  });
  await t.test("existing customer editor saves optional contact defaults separately from account identity", async (t) => {
    const { page, state } = await fixture(t);
    await page.goto(origin + "/admin/users/client/edit");
    await page.getByLabel("Delivery contact name (optional)", { exact: true }).fill("Default reception");
    await page.getByLabel("Delivery phone (optional)", { exact: true }).fill("DEFAULT-RECIPIENT-PHONE");
    await page.getByRole("button", { name: /Save.*info|Update.*info|Save changes/i }).first().click();
    await page.waitForFunction(() => document.body.textContent.includes("User info updated."));
    assert.equal(state.customer.deliveryContactName, "Default reception");
    assert.equal(state.customer.deliveryPhoneNumber, "DEFAULT-RECIPIENT-PHONE");
    assert.equal(state.customer.phoneNumber, "ACCOUNT-PHONE");
  });
  await t.test("clipboard retry keeps the saved assignee without another write or refresh", async (t) => {
    const { page, state } = await fixture(t, { mobile: true, assignedTo: "Samir" });
    await page.evaluate(() => { window.__copyFailure = true; });
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    await page.screenshot({ path: "/tmp/megadie-prepare-deliver-mobile-top.png", fullPage: true });
    assert.match(await page.getByLabel("Message preview").inputValue(), /^\*PREPARE & DELIVER\*\n_Client:_ \*Alpha Beta Company\*\n_Order:_ ORD-261102-023AD\n_Carton Tag:_ \*Alpha Beta Company — 023AD\*\n/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByLabel("Assigned To").fill("Ahmed");
    await page.getByRole("dialog").getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    assert.equal(state.order.assignedTo, "Ahmed");
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    // Dismiss the temporary clipboard-error toast before checking modal/navigation stacking.
    await page.locator(".Toastify__close-button").first().click();
    await page.locator(".Toastify__toast").waitFor({ state: "detached" });
    const close = page.getByRole("button", { name: "Close prepare order" });
    await page.screenshot({ path: "/tmp/megadie-delivery-mobile.png", fullPage: true });
    const hit = await close.evaluate((node) => { const r = node.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const overlay = node.closest("[role=dialog]").parentElement; return { topmost: node.contains(hit), rect: r.toJSON(), hit: hit?.outerHTML.slice(0, 220), overlayZ: getComputedStyle(overlay).zIndex, parent: overlay.parentElement.tagName }; });
    assert.equal(hit.topmost, true, JSON.stringify(hit));
    await page.evaluate(() => { window.__copyFailure = false; });
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length, 2);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    assert.match(await page.evaluate(() => window.__copies[0]), /_Assigned To:_ \*Ahmed\*/);
  });
  await t.test("closed orders cannot initiate staff copying", async (t) => {
    for (const status of ["Delivered", "Cancelled"]) {
      const { page, state } = await fixture(t, { status });
      assert.equal(await page.getByRole("button", { name: "Assign packing", exact: true }).count(), 0);
      assert.equal(state.requests.filter((r) => r.path.endsWith("fulfillment-sheet")).length, 0);
    }
  });
  await t.test("task must be chosen, preparation-only needs no location, and switching preserves the destination", async (t) => {
    const { page, state } = await fixture(t, { preparationMode: "" });
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByLabel("Address", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).isDisabled(), true);
    await page.getByRole("radio", { name: "Prepare & Deliver", exact: true }).check();
    await page.getByLabel("Address", { exact: true }).fill("");
    await reviewMapIfNeeded(page);
    await page.getByLabel("Google Maps location").fill("");
    assert.equal(await page.getByRole("button", { name: "Save & Copy", exact: true }).isDisabled(), true);
    await page.getByLabel("Address", { exact: true }).fill("Do not share this destination");
    await reviewMapIfNeeded(page);
    await page.getByRole("radio", { name: "Prepare Only", exact: true }).check();
    assert.equal(await page.getByLabel("Address", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("checkbox", { name: /Also save this address and map for future orders/ }).count(), 0);
    let preview = await page.getByLabel("Message preview").inputValue();
    assert.match(preview, /^\*PREPARE ONLY\*/);
    await page.screenshot({ path: "/tmp/megadie-prepare-only-desktop.png", fullPage: true });
    assert.doesNotMatch(preview, /DELIVER|Address|Map|Do not share|maps.app/);
    await page.getByRole("radio", { name: "Prepare & Deliver", exact: true }).check();
    assert.equal(await page.getByLabel("Address", { exact: true }).inputValue(), "Do not share this destination");
    await page.getByLabel("Address", { exact: true }).fill("");
    await reviewMapIfNeeded(page);
    await page.getByRole("radio", { name: "Prepare Only", exact: true }).check();
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.order.preparationMode, "prepare_only");
    // Packing-only saves leave hidden delivery edits out of the request.
    assert.equal(state.order.resolvedDelivery.details.address, details.address);
    assert.doesNotMatch(await page.evaluate(() => window.__copies[0]), /DELIVER|Address|Map|maps.app/);
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByRole("radio", { name: "Prepare Only", exact: true }).isChecked(), true);
    assert.equal(await page.getByLabel("Address", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).isEnabled(), true);
  });
  await t.test("customer default can fill an older order and is updated only with explicit opt-in", async (t) => {
    const { page, state } = await fixture(t);
    state.customer.deliveryGoogleMapsUrl = "https://maps.app.goo.gl/default";
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    const checkbox = page.getByRole("checkbox", { name: /Also save this address and map for future orders/ });
    assert.equal(await checkbox.isChecked(), false);
    await page.getByRole("button", { name: "Use client’s default", exact: true }).click();
    assert.equal(await page.getByLabel("Address", { exact: true }).inputValue(), "LIVE-PROFILE-ADDRESS");
    assert.equal(await page.getByLabel("Google Maps location").inputValue(), "https://maps.app.goo.gl/default");
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 0);
    await page.getByLabel("Address", { exact: true }).fill("New usual address");
    await reviewMapIfNeeded(page);
    await checkbox.check();
    await reviewMapIfNeeded(page);
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    const write = state.requests.find((r) => r.method === "PUT");
    assert.equal(write.body.saveCustomerLocation, true);
    assert.deepEqual(write.body.expectedCustomerLocation, { address: "LIVE-PROFILE-ADDRESS", googleMapsUrl: "https://maps.app.goo.gl/default" });
    assert.equal(state.customer.address, "New usual address");
    assert.equal(write.body.deliveryDetails.contactName, "Order Recipient");
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    assert.equal(await checkbox.isChecked(), false);
    await page.getByLabel("Address", { exact: true }).fill("One-off delivery");
    await reviewMapIfNeeded(page);
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 2);
    assert.equal(state.customer.address, "New usual address");
    assert.equal(state.order.resolvedDelivery.details.address, "One-off delivery");
  });
  await t.test("changed customer defaults preserve the form on conflict and reload fresh values", async (t) => {
    const { page, state } = await fixture(t);
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Address", { exact: true }).fill("My new default");
    await reviewMapIfNeeded(page);
    await page.getByRole("checkbox", { name: /Also save this address and map for future orders/ }).check();
    await reviewMapIfNeeded(page);
    state.customer.address = "Other admin's default";
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByText("Customer default location changed. Reload details and review before saving.").first().waitFor();
    assert.equal(await page.getByLabel("Address", { exact: true }).inputValue(), "My new default");
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Reload details" }).click();
    await page.waitForFunction(() => document.querySelector("#courier-address")?.value === "Order-only address");
    await page.getByRole("button", { name: "Use client’s default", exact: true }).click();
    assert.equal(await page.getByLabel("Address", { exact: true }).inputValue(), "Other admin's default");
  });

  await t.test("default opt-in alone enables saving and clipboard retry does not repeat the customer update", async (t) => {
    const { page, state } = await fixture(t);
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    const checkbox = page.getByRole("checkbox", { name: /Also save this address and map for future orders/ });
    await checkbox.check();
    await reviewMapIfNeeded(page);
    await page.evaluate(() => { window.__copyFailure = true; });
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).waitFor();
    assert.equal(await checkbox.isChecked(), false);
    assert.equal(state.customer.address, details.address);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    await page.evaluate(() => { window.__copyFailure = false; });
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
  });
  await t.test("failed refresh after saving a default requires review without repeating the customer save", async (t) => {
    const { page, state } = await fixture(t);
    await openLegacyPreparation(page);
    await page.getByRole("dialog").waitFor();
    await page.getByRole("checkbox", { name: /Also save this address and map for future orders/ }).check();
    state.failSheetAfterSave = true;
    await page.getByRole("button", { name: "Save & Copy", exact: true }).click();
    await page.getByText("Could not refresh the sheet. Reload details before copying final instructions.").first().waitFor();
    assert.equal(await page.evaluate(() => window.__copies.length), 0);
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).isDisabled(), true);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
    await page.getByRole("button", { name: "Reload details" }).click();
    const copy = page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true });
    await copy.click();
    await page.waitForFunction(() => window.__copies.length === 1);
    assert.equal(state.requests.filter((r) => r.method === "PUT").length, 1);
  });

  for (const stage of ['packed', 'out', 'returned']) await t.test(`order-only delivery details can be saved while ${stage}`, async t => {
    const { page, state } = await fixture(t, { mobile: stage === 'out', packed: true, out: stage === 'out', returned: stage === 'returned' });
    await openCourierDetails(page);
    const dialog = page.getByRole('dialog');
    assert.equal(await dialog.getByLabel('Address', { exact: true }).isEditable(), true);
    const defaults = dialog.getByRole('link', { name: 'Edit client defaults', exact: true });
    assert.equal(await defaults.getAttribute('href'), '/admin/users/client/edit'); assert.equal(await defaults.getAttribute('target'), '_blank');
    assert.equal(await dialog.getByText('Pass the updated details to whoever is delivering.', { exact: true }).count(), stage === 'out' ? 1 : 0);
    const savedPacking = state.order.packedAt;
    await dialog.getByLabel('Recipient name', { exact: true }).fill('Updated receiver');
    await dialog.getByLabel('Primary phone', { exact: true }).fill('+971509998888');
    await dialog.getByLabel('Address', { exact: true }).fill('One-off address - ' + stage);
    await dialog.getByLabel('Google Maps location', { exact: true }).fill('https://maps.app.goo.gl/new-destination');
    await dialog.getByLabel('Internal delivery notes', { exact: true }).fill('Call on arrival');
    await dialog.getByRole('button', { name: 'Save for this order', exact: true }).click();
    await page.waitForFunction(address => document.querySelector('textarea[aria-label="Message preview"]')?.value.includes(address), 'One-off address - ' + stage);
    await page.waitForFunction(() => ![...document.querySelectorAll('button')].some(button => button.textContent === 'Save for this order'));
    assert.equal(state.order.resolvedDelivery.details.address, 'One-off address - ' + stage);
    assert.equal(state.order.packedAt, savedPacking);
    const write = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/delivery-details'));
    assert.equal(write.body.assignedTo, undefined); assert.equal(write.body.preparationMode, undefined); assert.equal(write.body.saveCustomerLocation, undefined);
    assert.equal(state.requests.filter(request => request.method === 'PUT' && request.path.startsWith('/users/')).length, 0);
    if (stage === 'out') await page.screenshot({ path: '../output/delivery-details-active-mobile.png', fullPage: true });
  });
  for (const status of ['Delivered', 'Cancelled']) await t.test(`${status} delivery details explain their read-only state`, async t => {
    const { page, state } = await fixture(t, { status });
    await openCourierDetails(page);
    const dialog = page.getByRole('dialog');
    await dialog.getByText(`This order is ${status.toLowerCase()}. Its recorded delivery details are read-only.`, { exact: true }).waitFor();
    for (const label of ['Recipient name', 'Primary phone', 'Address', 'Google Maps location', 'Internal delivery notes']) assert.equal(await dialog.getByLabel(label, { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole('button', { name: 'Save for this order', exact: true }).count(), 0);
    assert.equal(state.requests.filter(request => request.method === 'PUT').length, 0);
  });

});
