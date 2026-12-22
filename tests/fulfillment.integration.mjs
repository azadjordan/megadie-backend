import cors from 'cors';
import siteSettingsRoutes from '../routes/siteSettingsRoutes.js';
import { chromium } from 'playwright';
// Explicit disposable local replica set only. Never imports server.js or loads .env.
import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import express from "express";
import cookieParser from "cookie-parser";
import User from "../models/userModel.js";
import Order from "../models/orderModel.js";
import Product from "../models/productModel.js";
import Slot from "../models/slotModel.js";
import SlotItem from "../models/slotItemModel.js";
import OrderAllocation from "../models/orderAllocationModel.js";
import InventoryMovement from "../models/inventoryMovementModel.js";
import packingRoutes from "../routes/packingRoutes.js";
import orderRoutes from "../routes/orderRoutes.js";
import userRoutes from "../routes/userRoutes.js";
import productRoutes from "../routes/productRoutes.js";
import slotItemRoutes from "../routes/slotItemRoutes.js";
import slotRoutes from "../routes/slotRoutes.js";
import { errorHandler } from "../middleware/errorMiddleware.js";
import { testSessionCookies } from "./helpers/sessionCookie.mjs";

const uri = process.env.FULFILLMENT_TEST_URI;
test("end-to-end fulfillment guards and operator roles", { skip: !uri || process.env.FULFILLMENT_ENABLED !== 'true', timeout: 120000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_fulfillment_test(?:\?|$)/);
  process.env.JWT_SECRET = "local-packing-tests-only";
  process.env.NODE_ENV = "test";
  await mongoose.connect(uri, { autoIndex: false });
  await mongoose.connection.dropDatabase();
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await OrderAllocation.createIndexes();
  await InventoryMovement.createCollection();
  const makeUser = (name, values = {}) => User.create({ name, email: `${name}@test.invalid`, phoneNumber: name, password: "test-password", approvalStatus: "Approved", ...values });
  const admin = await makeUser("Admin", { isAdmin: true });
  const worker = await makeUser("Worker", { isWorker: true });
  const other = await makeUser("Other", { isWorker: true });
  const customer = await makeUser("Client");
  const app = express();
  if (process.env.FULFILLMENT_FRONTEND) app.use(cors({origin:process.env.FULFILLMENT_FRONTEND, credentials:true}));
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use(express.json(), cookieParser());
  app.use("/api/packing", packingRoutes); app.use("/api/orders", orderRoutes); app.use("/api/users", userRoutes);
  app.use("/api/products", productRoutes); app.use("/api/slot-items", slotItemRoutes); app.use("/api/slots", slotRoutes); app.use(errorHandler);
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cookieFor = testSessionCookies();
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function api(path, { actor = admin, method = "GET", body, cookie } = {}) {
    const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: "http://localhost:5173", Cookie: cookie || await cookieFor(actor) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const view = async (f, actor = admin) => (await api(`/packing/orders/${f.order._id}`, { actor })).body.data;
  async function action(f, name, body = {}, actor = worker) {
    const v = await view(f, actor);
    assert.ok(v, "Task must be readable before the test action");
    return api(`/packing/orders/${f.order._id}/${name}`, { actor, method: "POST", body: { expectedRevision: v.version, ...body } });
  }
  async function fixture({ targetQty = 10 } = {}) {
    const productId = new mongoose.Types.ObjectId();
    await Product.collection.insertOne({ _id: productId, name: "Ribbon", sku: `RIB-${productId}`, packingUnit: "100yd Roll", cbm: 1 });
    const slots = await Slot.create([1, 2, 3].map((position, index) => ({ store: "AE1", unit: ["A", "B", "C"][index], position, cbm: 1000, occupiedCbm: 100 })));
    await SlotItem.collection.insertMany(slots.map((slot, index) => ({ product: productId, slot: slot._id, qty: index ? targetQty : 20, cbm: index ? targetQty : 20 })));
    const order = await Order.create({ user: customer._id, status: "Shipping", orderItems: [{ product: productId, sku: `RIB-${productId}`, qty: 10, unitPrice: 12 }], allocationStatus: "Allocated", totalPrice: 120 });
    const allocation = await OrderAllocation.create({ order: order._id, product: productId, slot: slots[0]._id, qty: 10, by: admin._id });
    return { order, productId, slots, allocation, allocationId: String(allocation._id) };
  }
  const expectOK = result => assert.equal(result.status, 200, JSON.stringify(result.body));

  await User.updateOne({ _id: customer._id }, { $set: { address: 'Order destination', deliveryContactName: 'Recipient', deliveryPhoneNumber: '+971501234567' } });
  const task = async (f, actor = worker) => (await api(`/packing/deliveries/${f.order._id}`, { actor })).body.data;
  await User.updateOne({ _id: admin._id }, { $set: { canDeliverAsOwner: true } });
  await User.updateOne({ _id: customer._id }, { $set: { deliveryNotes: 'internal-123' } });
  const url = f => '/orders/' + f.order.id;
  const get = async f => {
    const result = await api(url(f) + '/fulfillment');
    expectOK(result);
    return result.body.data;
  };
  const change = async (f, body, actor = admin) => api(url(f) + '/fulfillment', { actor, method: 'PUT',
    body: { expectedRevision: (await get(f)).sheet.version, ...body } });
  const move = async (f, actor, event, values = {}) => api((actor.isAdmin ? url(f) : '/packing/deliveries/' + f.order.id) + '/movement',
    { actor, method: 'POST', body: { action: event, confirmedReady: true, confirmedReceived: true, confirmedReturn: true,
      expectedRevision: (await get(f)).sheet.version, ...values } });
  const team = { method:'company', worker: worker.id };
  const owner = { method:'company', owner: admin.id };
  const manual = { packer:'manual', manual:'ready', confirmedSources:true };
  const book = async (f, courierName) => api(url(f) + '/courier-pickup', { method:'PUT', body: {
    expectedRevision:(await get(f)).sheet.version, action:'book', courierName } });
  await t.test('manual readiness, owner handoff and stale assignment', async () => {
    const f = await fixture();
    expectOK(await change(f, { plan: team }));
    assert.equal((await task(f)).canDepart, false);
    assert.equal((await move(f, worker, 'departed')).status, 409);
    assert.equal((await change(f, { plan:owner, expectedRevision:0 })).status, 409);
    expectOK(await change(f, { ...manual, plan: owner }));
    assert.equal((await OrderAllocation.findById(f.allocationId)).pickedQty,10);
    assert.equal((await get(f)).plan.action,'handoff');
    expectOK(await move(f, admin, 'departed'));
    expectOK(await move(f, admin, 'delivered'));
    assert.equal((await Order.findById(f.order.id)).deliveredBy,admin.name);
  });
  await t.test('booking conflict, cancel, failed trip, redelivery and source preservation', async () => {
    const f = await fixture();
    expectOK(await change(f, { ...manual, plan:{method:'courier'} }));
    expectOK(await book(f,'Courier A'));
    assert.equal((await change(f,{plan:team})).status,409);
    expectOK(await change(f,{plan:team,cancelledBooking:true}));
    assert.equal((await task(f)).canDepart,true);
    expectOK(await move(f,worker,'departed'));
    expectOK(await move(f,admin,'returned'));
    assert.equal((await get(f)).plan.method,'undecided');
    expectOK(await change(f,{plan:{method:'courier'}}));
    expectOK(await book(f,'Courier B'));
    expectOK(await move(f,admin,'departed'));
    expectOK(await move(f,admin,'delivered'));
    assert.equal((await Order.findById(f.order.id)).deliveredBy,'Courier B');
    assert.equal((await OrderAllocation.findById(f.allocationId)).pickedQty,10);
  });
  await t.test('customer and staff privacy, change while picking, customer collection',async () => {
    const f=await fixture();
    await Order.updateOne({_id:f.order.id},{$set:{adminToAdminNote:'internal-456'}});
    expectOK(await change(f,{packer:worker.id, plan:team, driverInstructions:'ring bell',deliveryRevision:0}));
    for (const path of ['/users/account/profile','/orders/my',url(f)]) {
      const r = await api(path,{actor:customer}); expectOK(r);
      assert.doesNotMatch(JSON.stringify(r.body),/internal-|ring bell|driverInstructions/);
    }
    assert.equal((await task(f)).delivery.notes,'ring bell');
    expectOK(await action(f,'pick',{allocationId:f.allocationId,pickedQty:10}));
    expectOK(await change(f,{plan:{method:'collection'}}));
    const packed = await view(f,worker);
    assert.match(packed.handoff,/customer collection/);
    assert.equal(packed.delivery,null);
    assert.equal(packed.summary.pickedUnits,10);
    expectOK(await action(f,'packed'));
    assert.equal((await get(f)).plan.action,'collection');
    expectOK(await move(f,admin,'collected'));
  });
  await t.test('two admins, disabled driver and review queue', async () => {
    const f=await fixture();
    const v=(await get(f)).sheet.version;
    const edits=await Promise.all([team,owner].map(plan=>change(f,{plan,expectedRevision:v})));
    assert.deepEqual(edits.map(r=>r.status).sort(),[200,409]);
    expectOK(await change(f,{...manual,plan:{method:'company',worker:other.id}}));
    await User.updateOne({_id:other.id},{$set:{isWorker:false}});
    const list=await api('/orders?work=deliveryAttention');
    expectOK(list);
    assert.ok(list.body.data.some(o=>o._id===f.order.id && o.fulfillment.issue));
    assert.equal((await move(f,admin,'departed')).status,409);
    expectOK(await change(f,{plan:owner}));
    expectOK(await api('/orders/work-summary'));
  });

  await t.test('manual source confirmation and handoff roll back together, verified transfer preserves original trip', async () => {
    const f=await fixture();
    assert.equal((await change(f,{...manual, plan: {method:'courier'}, handoff:true})).status,409);
    assert.equal((await get(f)).plan.manual,false);
    assert.equal((await OrderAllocation.findById(f.allocationId)).pickedQty || 0,0);
    expectOK(await change(f,{...manual,plan:owner,handoff:true}));
    const before=await Order.findById(f.order.id);
    assert.ok(before.deliveryMovement.departedAt);
    assert.equal((await change(f,{plan:team})).status,409);
    expectOK(await change(f,{plan:team,confirmedHandover:true}));
    const after=await Order.findById(f.order.id);
    assert.deepEqual(after.deliveryMovement.departedAt,before.deliveryMovement.departedAt);
    assert.equal(String(after.deliveryMovement.worker),worker.id);
    assert.equal((await task(f)).canDeliver,true);
    expectOK(await move(f,admin,'delivered'));
    expectOK(await move(f,admin,'corrected',{confirmedCorrection:true,note:'Receipt entered too soon'}));
    assert.equal((await task(f)).canDeliver,true);
    expectOK(await move(f,worker,'returned'));
    assert.equal((await get(f)).plan.method,'undecided');
    expectOK(await api(url(f)));
  });
  await t.test('reopening holds booking, direct receipt requires a reason, histories survive correction',async()=>{
    const f=await fixture();
    expectOK(await change(f,{...manual,plan:{method:'courier'}}));
    expectOK(await book(f,'Courier C'));
    expectOK(await change(f,{manual:'reopen',confirmedSources:true}));
    assert.equal((await get(f)).pickup.state,'review_booking');
    expectOK(await change(f,{manual:'ready',confirmedSources:true}));
    assert.equal((await move(f,admin,'departed')).status,409);
    assert.equal((await move(f,admin,'delivered',{note:'Confirmed'})).status,409);
    expectOK(await api(url(f)+'/courier-pickup',{method:'PUT',body:{action:'keep',expectedRevision:(await get(f)).sheet.version}}));
    assert.equal((await move(f,admin,'delivered')).status,400);
    expectOK(await move(f,admin,'delivered',{note:'Confirmed by client'}));
    expectOK(await move(f,admin,'corrected',{confirmedCorrection:true,note:'Wrong order'}));
    const current=await get(f);
    assert.equal(current.plan.method,'undecided');
    assert.equal(current.sheet.summary.pickedUnits,10);
    const saved=await Order.findById(f.order.id).select('+deliveryHistory');
    assert.equal(saved.deliveryHistory.find(h=>h.action==='manual_ready').sources[0].qty,10);
    assert.ok(!saved.deliveryMovement);
  });
  await t.test('admin and packer see owner handoff and an old driver link loses its destination', async()=>{
    const f=await fixture();
    expectOK(await change(f,{packer:worker.id,plan:team}));
    expectOK(await action(f,'pick',{allocationId:f.allocationId,pickedQty:10}));
    expectOK(await change(f,{plan:owner}));
    const work=async()=> (await api('/packing/my-work',{actor:worker})).body.groups;
    const card=(await work()).todo.data.find(o=>o.orderId===f.order.id);
    assert.match(card.handoff,/Admin will collect/);
    assert.equal(card.delivery,undefined);
    const board=(await api('/packing/orders?view=board')).body.groups;
    assert.match(board.to_pack.data.find(row=>row.orderId===f.order.id).handoff,/Admin will collect/);
    assert.equal((await task(f)).delivery,null);
    expectOK(await action(f,'packed'));
    const completed=await work();
    assert.ok(![...completed.todo.data,...completed.waiting.data].some(row=>row.orderId===f.order.id));
    const receipt=await view(f,worker);
    assert.equal(receipt.scope,'recent-work');
    assert.match(receipt.handoff,/Admin will collect/);
    assert.equal(receipt.delivery,null);
    assert.equal((await api(url(f))).body.data.fulfillment.action,'handoff');
    expectOK(await move(f,admin,'departed'));
    assert.equal((await view(f,worker)).handoff,undefined);
  });
  await t.test('missing destination, courier booking review and competing responsibility',async()=>{
    const f=await fixture();
    expectOK(await change(f,{...manual,plan:team,details:{address:'',googleMapsUrl:''},deliveryRevision:0}));
    assert.equal((await task(f)).canDepart,false);
    assert.ok((await api('/orders?work=deliveryAttention')).body.data.some(row=>row._id===f.order.id));
    expectOK(await change(f,{plan:{method:'courier'}}));
    assert.equal((await book(f,'Test')).status,409);
    expectOK(await change(f,{details:{address:'Confirmed address'}, deliveryRevision:(await get(f)).sheet.deliveryRevision}));
    expectOK(await book(f,'Test'));
    await Order.updateOne({_id:f.order.id},{$set:{deliveryWorker:worker.id}});
    assert.equal((await task(f)).delivery,null);
    assert.equal((await move(f,worker,'departed')).status,409);
    assert.equal((await get(f)).plan.action,'review_booking');
    expectOK(await change(f,{plan:team,cancelledBooking:true}));
    expectOK(await move(f,worker,'departed'));
    await Order.updateOne({_id:f.order.id},{$set:{courierBooking:{courierName:'Another',bookedAt:new Date(),bookedBy:admin._id}}});
    const active=await get(f);
    assert.equal(active.plan.action,'receipt');
    assert.equal(active.pickup.state,'review_booking');
    expectOK(await move(f,admin,'delivered'));
    assert.equal((await get(f)).pickup.state,'review_booking');
    expectOK(await api(url(f)+'/courier-pickup',{method:'PUT',body:{action:'clear',expectedRevision:(await get(f)).sheet.version}}));
  });
  await t.test('delivery-only worker can return the carton without retaining access',async()=>{
    const f=await fixture();
    expectOK(await change(f,{...manual,plan:team}));
    expectOK(await move(f,worker,'departed'));
    expectOK(await move(f,worker,'returned'));
    assert.equal((await api('/packing/deliveries/'+f.order.id,{actor:worker})).status,403);
    assert.equal((await get(f)).plan.method,'undecided');
    expectOK(await api('/orders/work-summary'));
  });
  await t.test('profile updates cannot overwrite internal notes or owner eligibility',async()=>{
    const r=await api('/users/account/profile',{actor:customer,method:'PUT',body:{
      deliveryNotes:'client edit',canDeliverAsOwner:true,adminNote:'client edit'
    }});
    expectOK(r);
    const current=await User.findById(customer.id);
    assert.equal(current.deliveryNotes,'internal-123');
    assert.notEqual(current.adminNote,'client edit');
    assert.equal(Boolean(current.canDeliverAsOwner),false);
    assert.doesNotMatch(JSON.stringify(r.body),/internal-123|client edit/);
  });
  await t.test('legacy assignment, explicit null, revision fence and assignment-only financial invariants',async()=>{
    const f=await fixture();
    const invoice=new mongoose.Types.ObjectId(), quote=new mongoose.Types.ObjectId();
    await Order.updateOne({_id:f.order.id},{$set:{packingWorker:worker.id,packingSentAt:new Date(),preparationMode:'prepare_deliver',
      invoice,quote,deliveryCharge:4,extraFee:2,totalPrice:126},$unset:{deliveryWorker:1}});
    const before=await get(f);
    assert.equal(before.plan.worker,worker.id);
    expectOK(await action(f,'pick',{allocationId:f.allocationId,pickedQty:3}));
    assert.equal((await change(f,{expectedRevision:before.sheet.version,plan:owner})).status,409);
    const snapshot=async()=>({
      order:await Order.findById(f.order.id).select('orderItems invoice quote deliveryCharge extraFee totalPrice status allocationStatus packingWorker packingSentAt').lean(),
      allocation:await OrderAllocation.findById(f.allocationId).lean(),
      stock:await SlotItem.find({product:f.productId}).sort({_id:1}).lean(),
    });
    const previous=await snapshot();
    expectOK(await change(f,{plan:owner}));
    assert.deepEqual(await snapshot(),previous);
    assert.equal((await get(f)).plan.worker,'');
    const saved=await Order.findById(f.order.id).lean();
    assert.equal(saved.deliveryWorker,null);
    assert.equal((await api('/packing/deliveries/'+f.order.id+'/assignment',{method:'POST',body:{
      expectedRevision:(await get(f)).sheet.version,workerId:worker.id}})).status,409);
    assert.equal((await api(url(f)+'/fulfillment',{actor:worker})).status,403);
  });
  const frontend = process.env.FULFILLMENT_FRONTEND;
  await t.test('mobile and desktop admin arrangements and collection', { skip: !frontend }, async t => {
    assert.match(frontend, /^http:\/\/localhost:\d+$/);
    const f = await fixture();
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ permissions:['clipboard-read','clipboard-write'], viewport: { width: 390, height: 844 }, serviceWorkers:'block' });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) return route.continue({ url: 'http://localhost:' + server.address().port + url.pathname + url.search });
      if (url.origin !== frontend) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(frontend + '/admin/orders?pickup=' + f.order.id);
    try {
      await page.getByLabel('Email', { exact: true }).fill(admin.email);
      await page.getByLabel('Password', { exact: true }).fill('test-password');
      await page.getByRole('button', { name: 'Sign in', exact:true }).click();
      const dialog = page.getByRole('dialog');
      const press = name => dialog.getByRole('button', {name,exact:true}).click();
      await press('Arrange fulfillment');
      await dialog.getByLabel('Packing', {exact:true}).selectOption('manual');
      await dialog.getByRole('radio',{name:'Customer collection'}).check();
      await press('Review items and mark ready');
      for (const width of [320,390,1280]) {
        await page.setViewportSize({width,height:720});
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
      }
      await dialog.getByLabel(/I prepared/).check();
      await press('Mark ready');
      await dialog.waitFor({state:'hidden'});
      assert.equal((await get(f)).plan.action,'collection');
      await page.goto(frontend+'/admin/orders?pickup='+f.order.id);
      await press('Confirm collection');
      await dialog.getByRole('heading',{name:'Delivery history'}).waitFor();
      assert.equal((await Order.findById(f.order.id)).status,'Delivered');
      const picked=await fixture();
      await page.setViewportSize({width:320,height:660});
      await page.goto(frontend+'/admin/orders?pickup='+picked.order.id);
      await press('Arrange fulfillment');
      await dialog.getByLabel('Packing',{exact:true}).selectOption(worker.id);
      await dialog.getByRole('radio',{name:'Our team'}).check();
      await dialog.getByLabel('Who will deliver?',{exact:true}).selectOption('owner/'+admin.id);
      await press('Save fulfillment');
      await dialog.waitFor({state:'hidden'});
      const packedView=await view(picked,worker);
      assert.match(packedView.handoff,/Admin will collect/);
      assert.equal(packedView.delivery,null);
      expectOK(await action(picked,'pick',{allocationId:picked.allocationId,pickedQty:10}));
      expectOK(await action(picked,'packed'));
      await page.goto(frontend+'/admin/orders?pickup='+picked.order.id);
      await press('Mark out for delivery');
      await press('Confirm receipt');
      await dialog.getByRole('heading',{name:'Delivery history'}).waitFor();
      const ready=await fixture();
      expectOK(await change(ready,{...manual,plan:{method:'courier'}}));
      await page.goto(frontend+'/admin/orders?pickup='+ready.order.id);
      await press('Copy courier message');
      await page.waitForFunction(async()=> (await navigator.clipboard.readText()).includes('Order destination'));
      assert.doesNotMatch(await page.evaluate(()=>navigator.clipboard.readText()),/internal-|ring bell/);
      await dialog.getByLabel('Courier company').fill('At Door');
      page.once('dialog',d=>d.accept());
      await press('Confirm booking and handoff');
      await press('Confirm receipt');
      await dialog.getByRole('heading',{name:'Delivery history'}).waitFor();
      assert.equal((await Order.findById(ready.order.id)).deliveredBy,'At Door');
      assert.deepEqual(errors,[]);
    } catch(e) {
      console.error(page.url(),errors, (await page.locator('body').innerText()).slice(-1300));
      throw e;
    }
  });
});
