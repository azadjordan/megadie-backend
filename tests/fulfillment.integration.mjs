import courierRoutes from '../routes/courierRoutes.js';
import Courier from '../models/courierModel.js';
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
  const couriers = {};
  for (const name of ['Courier A','Courier B','Courier C','Test']) {
    couriers[name] = (await Courier.create({ name, createdBy: admin._id, updatedBy: admin._id })).id;
  }
  const worker = await makeUser("Worker", { isWorker: true });
  const other = await makeUser("Other", { isWorker: true });
  const customer = await makeUser("Client");
  const app = express();
  if (process.env.FULFILLMENT_FRONTEND) app.use(cors({origin:process.env.FULFILLMENT_FRONTEND, credentials:true}));
  app.use('/api/site-settings', siteSettingsRoutes);
  app.use(express.json(), cookieParser());
  app.use('/api/couriers', courierRoutes);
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
    expectedRevision:(await get(f)).sheet.version, action:'book', courierId: couriers[courierName] } });
  const external = name => ({method:'courier', courierId:couriers[name] || null});
  const pickupAction = async (f, action) => api(url(f)+'/courier-pickup', {method:'PUT',
    body:{expectedRevision:(await get(f)).sheet.version, action}});
  const inQueue = async (f, work) => {
    const result = await api('/orders?limit=100&work='+work);
    expectOK(result);
    return result.body.data.some(row => row._id === f.order.id);
  };
  await Courier.updateOne({_id:couriers['Courier A']}, {phoneNumber:'+971501111222',whatsappNumber:'+971502222111',notes:'provider-private'});
  await t.test('optional courier choice, worker privacy and early booking without premature pickup or dispatch', async () => {
    const f = await fixture();
    expectOK(await change(f,{packer:worker.id,plan:external()}));
    const before = await get(f);
    assert.equal(before.plan.courier,'');
    assert.equal(before.pickup.state,'can_book');
    expectOK(await change(f,{plan:external('Courier A')}));
    const assigned = await get(f);
    assert.equal(assigned.plan.provider.name,'Courier A');
    assert.equal(assigned.pickup.booking,undefined);
    assert.equal((await change(f,{plan:external('Courier B'),expectedRevision:before.sheet.version})).status,409);
    assert.equal((await change(f,{plan:{...team,courierId:couriers.Test}})).status,400);
    const pack = await view(f,worker);
    assert.match(pack.handoff,/Courier A/);
    const work = await api('/packing/my-work',{actor:worker});
    expectOK(work);
    assert.match(JSON.stringify(work.body),/Courier A/);
    assert.doesNotMatch(JSON.stringify([pack,work.body]),/971501111222|971502222111|provider-private/);
    assert.doesNotMatch(JSON.stringify((await api(url(f),{actor:customer})).body),/deliveryCourier|Courier A|971502222111/);
    assert.equal(await inQueue(f,'courierPickup'),false);
    expectOK(await book(f,'Courier A'));
    assert.equal((await get(f)).pickup.state,'booked');
    assert.equal((await change(f,{plan:external('Courier B')})).status,409);
    assert.equal((await change(f,{plan:external()})).status,409);
    assert.equal((await move(f,admin,'departed')).status,409);
    assert.equal((await move(f,admin,'delivered',{note:'Attempt before packing'})).status,409);
    assert.equal((await OrderAllocation.findById(f.allocationId)).pickedQty || 0,0);
    assert.equal(await inQueue(f,'toDeliver'),false);
    expectOK(await change(f,{packer:other.id}));
    assert.match((await view(f,other)).handoff,/Courier A/);
    expectOK(await action(f,'pick',{allocationId:f.allocationId,pickedQty:10},other));
    expectOK(await action(f,'packed',{},other));
    const ready = await get(f);
    assert.equal(ready.plan.action,'handoff');
    assert.equal(ready.pickup.state,'booked');
    assert.equal(await inQueue(f,'toDeliver'),true);
    assert.equal(await inQueue(f,'courierPickup'),false);
    assert.equal((await Order.findById(f.order.id).select('+courierPickupAlert')).courierPickupAlert,undefined);
    expectOK(await action(f,'reopen',{},admin));
    assert.equal((await get(f)).pickup.state,'review_booking');
    expectOK(await action(f,'packed',{},other));
    assert.equal((await get(f)).pickup.state,'review_booking');
    expectOK(await pickupAction(f,'keep'));
    expectOK(await move(f,admin,'departed'));
    expectOK(await move(f,admin,'returned'));
    const returned = await get(f);
    assert.equal(returned.plan.courier,'');
    assert.equal(returned.plan.method,'undecided');
  });
  await t.test('pausing assignment edits covers both booking paths and preserves existing assignments', async () => {
    const f = await fixture();
    expectOK(await change(f, { ...manual, plan: external('Courier A') }));
    const previous = process.env.FULFILLMENT_ENABLED;
    process.env.FULFILLMENT_ENABLED = 'paused';
    try {
      assert.equal((await book(f, 'Courier B')).status, 403);
      assert.equal((await move(f, admin, 'departed', { confirmedBooking: true, courierId: couriers['Courier B'] })).status, 403);
      assert.equal((await get(f)).plan.courier, couriers['Courier A']);
      expectOK(await book(f, 'Courier A'));
      expectOK(await move(f, admin, 'departed'));
    } finally { process.env.FULFILLMENT_ENABLED = previous; }
  });
  await t.test('recheck a booked pickup when quantities or the shared order total change', async () => {
    const f = await fixture();
    expectOK(await change(f, { packer: worker.id, plan: external('Courier A') }));
    expectOK(await book(f, 'Courier A'));
    const items = [{ key: 'line-0', qty: 6 }];
    const expectedRevision = (await get(f)).sheet.version;
    const removal = await api(url(f) + '/items-preview', { method: 'POST', body: { items: [], expectedRevision } });
    expectOK(removal);
    const cancellation = await api(url(f) + '/items', { method: 'PUT', body: {
      items: [], expectedRevision, token: removal.body.data.token, cancelOrder: true, confirmedPhysicalReturn: true,
    } });
    assert.equal(cancellation.status, 409, JSON.stringify(cancellation.body));
    assert.match(cancellation.body.message, /courier booking/);
    assert.equal((await OrderAllocation.findById(f.allocationId)).qty, 10);
    const preview = await api(url(f) + '/items-preview', { method: 'POST', body: { items, expectedRevision } });
    expectOK(preview);
    expectOK(await api(url(f) + '/items', { method: 'PUT', body: { items, expectedRevision, token: preview.body.data.token } }));
    assert.equal((await get(f)).pickup.state, 'review_booking');
    assert.match((await view(f, worker)).handoff, /Ask an admin/);
    expectOK(await pickupAction(f, 'keep'));
    const edit = body => api(url(f), { method: 'PUT', body });
    expectOK(await edit({ adminToAdminNote: 'Private', deliveryCharge: 0 }));
    assert.equal((await get(f)).pickup.state, 'booked');
    expectOK(await edit({ extraFee: 5 }));
    assert.equal((await get(f)).pickup.state, 'review_booking');
    assert.equal((await get(f)).plan.canCopy, true);
    expectOK(await pickupAction(f, 'keep'));
    expectOK(await action(f, 'pick', { allocationId: f.allocationId, pickedQty: 6 }));
    expectOK(await action(f, 'packed'));
    expectOK(await edit({ deliveryCharge: 10 }));
    assert.equal((await get(f)).plan.action, 'review_booking');
    assert.equal((await move(f, admin, 'departed')).status, 409);
    expectOK(await pickupAction(f, 'keep'));
    expectOK(await move(f, admin, 'departed'));
  });
  await t.test('early manual pickup requires review on destination change and records cancellation before a switch',async()=>{
    const f=await fixture();
    expectOK(await change(f,{packer:'manual',plan:external('Courier A')}));
    expectOK(await book(f,'Courier A'));
    expectOK(await change(f,{details:{address:'New destination'},deliveryRevision:(await get(f)).sheet.deliveryRevision}));
    assert.equal((await get(f)).pickup.state,'review_booking');
    expectOK(await change(f,{plan:external('Courier B'),cancelledBooking:true}));
    assert.equal((await get(f)).pickup.state,'can_book');
    const history=(await Order.findById(f.order.id).select('+deliveryHistory')).deliveryHistory;
    assert.equal(history.at(-2).action,'courier_booking_cleared');
    assert.equal(String(history.at(-1).previousCourier),couriers['Courier A']);
    assert.equal(history.at(-1).handler,'Courier B');
    expectOK(await change(f,{plan:external()}));
    assert.equal((await get(f)).plan.provider,null);
    expectOK(await change(f,{plan:external('Courier C')}));
    expectOK(await change(f,{plan:{method:'collection'}}));
    assert.equal((await get(f)).plan.courier,'');
    expectOK(await change(f,{plan:external('Courier C')}));
    expectOK(await api(url(f)+'/cancel',{method:'POST',body:{}}));
    assert.equal((await Order.findById(f.order.id)).deliveryCourier,undefined);
  });
  await t.test('deactivated providers are flagged and cannot accept a new booking or handoff',async()=>{
    const f=await fixture();
    expectOK(await change(f,{packer:'manual',plan:external('Courier A')}));
    await Courier.updateOne({_id:couriers['Courier A']},{isActive:false});
    try {
      assert.equal((await get(f)).plan.unavailable,true);
      assert.equal(await inQueue(f,'deliveryAttention'),true);
      assert.equal((await book(f,'Courier A')).status,409);
      assert.equal((await change(f,{plan:external('Courier A')})).status,409);
    } finally { await Courier.updateOne({_id:couriers['Courier A']},{isActive:true}); }
    expectOK(await book(f,'Courier A'));
    expectOK(await change(f,{manual:'ready',confirmedSources:true}));
    await Courier.updateOne({_id:couriers['Courier A']},{isActive:false});
    try {
      assert.equal((await get(f)).plan.action,'review_booking');
      assert.equal(await inQueue(f,'toDeliver'),false);
      assert.equal((await move(f,admin,'departed')).status,409);
      expectOK(await pickupAction(f,'clear'));
    } finally { await Courier.updateOne({_id:couriers['Courier A']},{isActive:true}); }
  });
  await t.test('immediate courier handoff rolls back for inactive records and snapshots the selected company', async () => {
    const f = await fixture();
    const courierId = couriers.Test;
    const body = { ...manual, plan:{method:'courier'}, handoff:true, confirmedBooking:true, courierId };
    assert.equal((await change(f,{...body,plan:external('Courier B')})).status,409);
    await Courier.updateOne({_id:courierId}, {isActive:false});
    assert.equal((await change(f,body)).status,409);
    assert.equal((await get(f)).plan.manual,false);
    await Courier.updateOne({_id:courierId}, {isActive:true});
    expectOK(await change(f,body));
    const order = await Order.findById(f.order.id).select('+deliveryHistory');
    assert.equal(String(order.deliveryMovement.courier),courierId);
    assert.deepEqual(order.deliveryHistory.slice(-2).map(e=>[e.action,String(e.courier),e.handler]),
      [['courier_booked',courierId,'Test'],['departed',courierId,'Test']]);
  });
  await t.test('booked identity survives a rename and cannot be switched during handoff', async () => {
    const f = await fixture();
    expectOK(await change(f,{...manual,plan:{method:'courier'}}));
    expectOK(await book(f,'Test'));
    const courier = await Courier.findById(couriers.Test);
    courier.name = 'New name';
    await courier.save();
    assert.equal((await move(f,admin,'departed',{courierId:couriers['Courier A']})).status,409);
    expectOK(await move(f,admin,'departed'));
    expectOK(await move(f,admin,'returned'));
    const saved = await Order.findById(f.order.id).select('+deliveryHistory');
    assert.equal(saved.deliveryMovement.handler,'Test');
    assert.equal(String(saved.deliveryHistory.at(-1).courier),courier.id);
    courier.name = 'Test';
    await courier.save();
  });
  await t.test('existing directory bookings without an assignment keep their courier during manual preparation', async () => {
    const f = await fixture();
    expectOK(await change(f,{packer:'manual',plan:external()}));
    expectOK(await book(f,'Courier A'));
    await Order.updateOne({_id:f.order.id},{$unset:{deliveryCourier:1}});
    const current = await get(f);
    assert.equal(current.plan.courier,couriers['Courier A']);
    assert.equal((await change(f,{plan:external('Courier B')})).status,409);
    expectOK(await change(f,{manual:'ready',confirmedSources:true,handoff:true,confirmedBooking:true}));
    assert.equal(String((await Order.findById(f.order.id)).deliveryMovement.courier),couriers['Courier A']);
  });
  await t.test('workers see a hold for inactive older bookings without a separate assignment', async () => {
    const f = await fixture();
    expectOK(await change(f, { packer: worker.id, plan: external() }));
    expectOK(await book(f, 'Courier A'));
    await Order.updateOne({_id: f.order.id}, { $unset: { deliveryCourier: 1 } });
    await Courier.updateOne({_id: couriers['Courier A']}, { isActive: false });
    try {
      assert.match((await view(f, worker)).handoff, /Ask an admin/);
      assert.equal((await get(f)).plan.action, 'review_booking');
    } finally { await Courier.updateOne({_id: couriers['Courier A']}, { isActive: true }); }
    assert.match((await view(f, worker)).handoff, /Courier A/);
  });
  await t.test('a name-only booking can still be handed off and received', async () => {
    const f = await fixture();
    expectOK(await change(f,{...manual,plan:{method:'courier'}}));
    await Order.updateOne({_id:f.order.id},{$set:{courierBooking:{courierName:'Old provider',bookedAt:new Date(),bookedBy:admin._id}}});
    expectOK(await move(f,admin,'departed'));
    expectOK(await move(f,admin,'delivered'));
    const saved = await Order.findById(f.order.id);
    assert.equal(saved.deliveredBy,'Old provider');
    assert.equal(saved.deliveryMovement.courier,undefined);
  });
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
    const routeLocal = route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) return route.continue({ url: 'http://localhost:' + server.address().port + url.pathname + url.search });
      if (url.origin !== frontend) return route.abort();
      return route.continue();
    };
    await context.route('**/*', routeLocal);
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
      const early = await fixture();
      await page.goto(frontend+'/admin/orders?pickup='+early.order.id);
      await press('Arrange fulfillment');
      await dialog.getByLabel('Packing',{exact:true}).selectOption(worker.id);
      await dialog.getByRole('radio',{name:'External courier'}).check();
      const dropdown = dialog.getByLabel('Courier',{exact:true});
      assert.equal(await dropdown.inputValue(),'');
      await dropdown.selectOption(couriers['Courier A']);
      await press('Save fulfillment');
      await dialog.waitFor({state:'hidden'});
      await page.goto(frontend+'/admin/orders?search='+early.order.orderNumber);
      const row = page.getByRole('article',{name:'Order '+early.order.orderNumber,exact:true});
      await row.getByText('Courier assigned',{exact:true}).waitFor();
      assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
      await row.getByText('Courier A',{exact:true}).waitFor();
      assert.equal(await row.getByRole('button', {name:'Copy message',exact:true}).count(), 0);
      await row.getByRole('button', { name: /^More actions for / }).click();
      await page.getByRole('menuitem', {name:'Share with courier',exact:true}).click();
      const copy = dialog.getByRole('button', {name:'Copy message',exact:true});
      await dialog.getByText('+971502222111', {exact:true}).waitFor();
      await dialog.getByText(/once the worker finishes packing/).waitFor();
      await page.evaluate(() => navigator.clipboard.writeText('unchanged'));
      await Courier.updateOne({_id:couriers['Courier A']}, {whatsappNumber:'+971502222112'});
      await copy.click();
      await page.getByText('Delivery changed. Review the current order first.').waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'unchanged');
      await dialog.getByText('+971502222112', {exact:true}).waitFor();
      await page.evaluate(() => {
        window.open = () => ({ location: { replace: href => { window.chat = href; } }, close() {} });
      });
      await press('Open WhatsApp with message');
      await page.waitForFunction(() => window.chat);
      const chat = new URL(await page.evaluate(() => window.chat));
      assert.equal(chat.origin + chat.pathname, 'https://wa.me/971502222112');
      assert.match(chat.searchParams.get('text'), /Order destination/);
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
      await copy.click();
      await page.waitForFunction(async()=> (await navigator.clipboard.readText()).includes('Order destination'));
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()), chat.searchParams.get('text'));
      await press('Close');
      assert.equal((await get(early)).pickup.state,'can_book');
      await row.getByRole('button',{name:'Delivery options',exact:true}).click();
      await press('Arrange pickup');
      await dialog.getByText('Courier A',{exact:true}).waitFor();
      assert.equal(await dialog.getByRole('button',{name:'Confirm booking and handoff'}).count(),0);
      await press('Confirm pickup booked');
      await press('Manage booking');
      await dialog.getByText('Pickup booked · Packing pending').waitFor();
      assert.equal((await get(early)).pickup.state,'booked');
      await press('Close');
      await row.getByText('Pickup booked',{exact:true}).waitFor();
      const packer = await browser.newPage({ viewport: { width: 320, height: 680 }, serviceWorkers: 'block' });
      await packer.route('**/*', routeLocal);
      packer.setDefaultTimeout(6000);
      await packer.goto(frontend + '/packing/orders/' + early.order.id);
      await packer.getByLabel('Email', { exact: true }).fill(worker.email);
      await packer.getByLabel('Password', { exact: true }).fill('test-password');
      await packer.getByRole('button', { name: 'Sign in', exact: true }).click();
      await packer.getByText('Keep ready for pickup by Courier A', { exact: true }).first().waitFor();
      assert.doesNotMatch(await packer.locator('body').innerText(), /971501111222|971502222112|provider-private/);
      assert.ok(await packer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await packer.close();
      const immediate = await fixture();
      await page.goto(frontend + '/admin/orders?pickup=' + immediate.order.id);
      await press('Arrange fulfillment');
      await dialog.getByLabel('Packing',{exact:true}).selectOption('manual');
      await dialog.getByRole('radio',{name:'External courier'}).check();
      await press('Review items and mark ready');
      await dialog.getByLabel(/I prepared/).check();
      await dialog.getByLabel('Record handoff now').check();
      await dialog.getByLabel('Search couriers').fill('Courier A');
      await press('Select Courier A');
      await press('Change courier');
      assert.equal(await dialog.getByLabel('Search couriers').inputValue(), '');
      await dialog.getByRole('button', {name:'Select Courier B', exact:true}).waitFor();
      await press('Select Courier A');
      await dialog.getByLabel(/selected person or confirmed courier/).check();
      await press('Confirm preparation and handoff');
      await dialog.waitFor({state:'hidden'});
      assert.equal(String((await Order.findById(immediate.order.id)).deliveryMovement.courier),couriers['Courier A']);
      const ready=await fixture();
      expectOK(await change(ready,{...manual,plan:{method:'courier'}}));
      await page.goto(frontend+'/admin/orders?pickup='+ready.order.id);
      await press('Share with courier');
      await press('Copy message');
      await page.waitForFunction(async()=> (await navigator.clipboard.readText()).includes('Order destination'));
      assert.doesNotMatch(await page.evaluate(()=>navigator.clipboard.readText()),/internal-|ring bell/);
      await press('Back');
      await press('Add courier');
      const editor = page.getByRole('dialog', {name:'Add courier'});
      await editor.waitFor();
      await page.keyboard.press('Escape');
      await editor.waitFor({state:'hidden'});
      await press('Add courier');
      await editor.getByLabel('Courier name').fill('At Door');
      await editor.getByRole('button',{name:'Save courier'}).click();
      await dialog.getByText('At Door',{exact:true}).waitFor();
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
