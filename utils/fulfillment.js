import mongoose from 'mongoose';
import Courier from '../models/courierModel.js';
import { activeCourier } from './courierIdentity.js';
import Order from '../models/orderModel.js';
import User from '../models/userModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import { reservationId as id, isReserved } from './orderReservationPlan.js';
import { transaction, ReservationError, lockStock } from './orderReservations.js';
import { lockSlotWrites } from './slotWriteGuard.js';
import { packingSummary, packingUnassignLockReason } from './packingState.js';
import { activeBooking, adminPlan, deliveryPlan, editingPaused, fulfillmentEnabled, manualReady } from './fulfillmentState.js';
import { deliveryHoldsGoods, deliveryIsOut } from './deliveryMovementState.js';
import { syncCourierPickupAlert, readCourierPickup } from './courierPickup.js';
import { getCustomerDeliveryDefaults, validateDeliveryDetails, validateLocationChange } from './orderDelivery.js';
import { saveCustomerLocation } from './customerLocation.js';
import { getPackingView } from './orderPacking.js';
import { movementReadyReason, updateOrderMovement } from './orderMovement.js';
import { resolvePackingHelp } from './packingHelpState.js';

const fail = (message, status = 409) => { throw new ReservationError(message, status); };
export const staffFields = 'name isWorker isAdmin canDeliverAsOwner';
export async function fulfillmentStaff() {
  if (!fulfillmentEnabled()) return [];
  return User.find({ $or: [{ isWorker: true }, { isAdmin: true, canDeliverAsOwner: true }] })
    .select(staffFields).sort({ name: 1, _id: 1 }).lean();
}

// Shared admin-only projection. One query for the whole orders page, including inactive assignments.
export async function fulfillmentCouriers() {
  if (!fulfillmentEnabled()) return [];
  return Courier.find().select('name phoneNumber whatsappNumber isActive').sort({ nameKey: 1 }).lean();
}

export async function readFulfillment(orderId, actor) {
  if (!fulfillmentEnabled() || !actor.isAdmin) fail('Unavailable', 403);
  const [sheet, order, staff, pickup, couriers] = await Promise.all([
    getPackingView(orderId, actor), Order.findById(orderId).select('+reservationRevision').lean(),
    fulfillmentStaff(), readCourierPickup(orderId), fulfillmentCouriers(),
  ]);
  if (!order || sheet.version !== pickup?.version || sheet.version !== (order.reservationRevision || 0))
    fail('Order changed. Refresh the assignment.');
  const plan = adminPlan(order, staff, pickup, couriers);
  return { sheet, staff, couriers: couriers.filter(c => c.isActive), pickup, plan, out: deliveryIsOut(order), driverInstructions: order.driverInstructions || '',
    blocked: Boolean(order.stockReturn?.task || order.stockFinalizedAt || order.status !== 'Shipping') };
}

async function staffMember(value, role, session) {
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) fail('Select a team member.', 400);
  const query = role === 'owner' ? { isAdmin: true, canDeliverAsOwner: true } : { isWorker: true };
  const result = await User.findOneAndUpdate({ _id: value, ...query }, { $inc: { staffRevision: 1 } }, { new: true, session });
  if (!result) fail('This person is unavailable. Review the assignment.');
  return result;
}

async function checkReservations(order, session, reassigning = false) {
  const rows = await OrderAllocation.find({ order: order._id }).populate('slot','label store isActive').session(session).lean();
  if (order.allocationStatus !== 'Allocated') fail('Reserve all items first.');
  await lockSlotWrites(rows.filter(isReserved).map(row => id(row.slot)), session);
  await lockStock({ product: { $in: order.orderItems.map(i => i.product) } }, session);
  // A new packer must be able to resolve existing shortage reports. Keep
  // every report and pick intact. Only a completed carton requires no issues.
  const toCheck = reassigning ? rows.map(r => ({ ...r, pickProblem: false })) : rows;
  const reason = await movementReadyReason(order, toCheck, session, null, true);
  if (reason) fail(reason);
  return rows.filter(isReserved);
}

async function changePacker(order, body, admin, session) {
  if (order.packedAt || deliveryHoldsGoods(order)) fail('This carton is already packed.');
  const rows = await checkReservations(order, session, Boolean(order.packingSentAt && body.packer !== 'manual'));
  const previous = id(order.packingWorker);
  let action;
  if (body.packer === 'manual') {
    if (order.packingSentAt) {
      const reason = packingUnassignLockReason(order, rows);
      if (reason || body.stopped !== true) fail(reason || 'Confirm the worker stopped picking and goods are back.');
    }
    order.manualPreparationAt = new Date();
    order.packingWorker = order.packingSentAt = order.packingHandoverAt = undefined;
    order.assignedTo = '';
    resolvePackingHelp(order, rows);
    action = 'ASSIGNMENT_REMOVED';
  } else {
    if (!order.packingSentAt && rows.some(r => r.pickedQty)) fail('Resolve manual picks before assigning a worker.');
    const worker = await staffMember(body.packer, 'worker', session);
    if (previous && previous !== id(worker) && rows.some(r => r.pickedQty) && body.stopped !== true)
      fail('Confirm physical handover of the existing picks.');
    action = previous ? 'REASSIGNED' : 'SENT';
    if (previous) order.packingHandoverAt = new Date();
    order.packingWorker = worker._id;
    order.assignedTo = worker.name;
    order.manualPreparationAt = undefined;
    order.packingSentAt ||= new Date();
  }
  order.packingActivity.push({ action, actor: admin._id, actorName: admin.name, note: order.assignedTo || 'Manual preparation' });
  order.packingSummary = packingSummary(order, rows);
}

async function manualStep(order, body, admin, session, event) {
  if (!order.manualPreparationAt || order.packingSentAt || deliveryHoldsGoods(order)) fail('Review preparation first.');
  if (body.manual === 'reopen' && manualReady(order) && body.confirmedSources === true) {
    order.packedAt = order.packedBy = undefined;
    event('manual_reopened');
    return;
  }
  if (body.manual !== 'ready' || order.packedAt || body.confirmedSources !== true) fail('Check each actual source before confirming.');
  const rows = await checkReservations(order, session);
  const sources = rows.map(row => ({ sku: order.orderItems.find(i => id(i.product) === id(row.product)).sku,
    slot: row.slot.label, qty: row.qty }));
  if (rows.some(r => r.pickProblem || r.slot.store !== 'AE1' || !r.slot.label)) fail('Review the original source slots.');
  await OrderAllocation.updateMany({ _id: { $in: rows.map(r => r._id) } },
    [{ $set: { pickedQty: '$qty', pickedAt: new Date(), pickedBy: admin._id, pickProblem: false } }], { session });
  order.packedAt = new Date();
  order.packedBy = admin._id;
  order.packingSummary = packingSummary(order, rows.map(row => ({ ...row, pickedQty: row.qty })));
  event('manual_ready', { sources });
}

export async function saveFulfillment(orderId, actor, body) {
  if (!fulfillmentEnabled() || editingPaused() || !actor.isAdmin) fail('Assignment editing is unavailable.', 403);
  const revision = body.expectedRevision;
  if (!Number.isSafeInteger(revision) || revision < 0) fail('Reload before saving.', 400);
  return transaction(async session => {
    const admin = await User.findOneAndUpdate({ _id: actor._id, isAdmin: true }, { $inc: { staffRevision: 1 } }, { new: true, session });
    if (!admin) fail('Admin access required.', 403);
    const filter = revision ? { reservationRevision: revision } : { $or: [{ reservationRevision: 0 }, { reservationRevision: { $exists: false } }] };
    const order = await Order.findOneAndUpdate({ _id: orderId, ...filter }, { $inc: { reservationRevision: 1 } }, { new: true, session })
      .select('+reservationRevision +packingActivity +packingHelp +deliveryHistory +courierBooking +courierPickupAlert');
    if (!order || order.status !== 'Shipping' || order.stockFinalizedAt || order.stockReturn?.task) fail('Order changed. Reload before saving.');
    if (body.details !== undefined && (!body.details || typeof body.details !== 'object' || Array.isArray(body.details)))
      fail('Review the delivery details.', 400);
    const event = (action, fields = {}) => order.deliveryHistory.push({ action, actor: admin._id, actorName: admin.name, ...fields });
    const previous = deliveryPlan(order);
    const out = deliveryIsOut(order);
    if (out && (!body.plan || body.plan.method !== 'company' || body.confirmedHandover !== true ||
      order.deliveryMovement.method !== 'company' || body.packer || body.manual || body.details || body.driverInstructions !== undefined))
      fail('Only a confirmed team handover is allowed during delivery.');
    if (order.deliveryWorker === undefined) order.deliveryWorker = previous.worker || null;
    if (body.handoff !== undefined && (typeof body.handoff !== 'boolean' || (body.handoff && body.manual !== 'ready')))
      fail('Only confirm handoff with a verified manual preparation.', 400);
    if (body.packer === undefined && !body.plan && !body.manual && !body.details && body.driverInstructions === undefined)
      fail('No fulfillment changes to save.', 400);
    if (body.packer !== undefined) await changePacker(order, body, admin, session);
    if (body.plan) {
      const { method, worker, owner } = body.plan;
      if (!['company','courier','collection','undecided'].includes(method) ||
        Number(Boolean(worker)) + Number(Boolean(owner)) !== Number(method === 'company')) fail('Choose one delivery arrangement.', 400);
      if (method !== 'courier' && body.plan.courierId != null) fail('Select a courier only for external delivery.', 400);
      const courierId = method === 'courier' && body.plan.courierId === undefined
        ? previous.courier || null : body.plan.courierId;
      const switching = method !== 'courier' || id(courierId) !== previous.courier;
      if (activeBooking(order) && switching) {
        if (body.cancelledBooking !== true || out) fail('Confirm cancellation with the courier before switching.');
        event('courier_booking_cleared', { method: 'courier', courier: order.courierBooking.courier, handler: order.courierBooking.courierName });
        order.courierBooking = undefined;
      }
      const provider = method === 'courier' && courierId != null ? await activeCourier(courierId, session) : null;
      order.deliveryCourier = provider?.courier;
      const person = method === 'company' ? await staffMember(owner || worker, owner ? 'owner' : 'worker', session) : null;
      if (method !== previous.method || previous.person !== id(person)) order.pickupLocationPhoto = null;
      order.pickupPlan = method;
      order.deliveryOwner = owner ? person._id : undefined;
      order.deliveryWorker = worker ? person._id : null;
      if (previous.person !== id(person) || !worker) order.driverInstructions = undefined;
      if (out && worker && !order.deliveryDetails?.address?.trim() && !order.deliveryDetails?.googleMapsUrl?.trim())
        fail('Add an address or map before handing over to a worker.');
      if (out && previous.person === id(person)) fail('Choose a different person for the handover.');
      if (out) Object.assign(order.deliveryMovement, { owner: order.deliveryOwner, worker: order.deliveryWorker || undefined, handler: person.name });
      event('planned', { previousPlan: previous.method, plan: method, previousWorker: previous.worker || undefined,
        previousOwner: previous.owner || undefined, worker: worker || undefined, owner: owner || undefined,
        previousCourier: previous.courier || undefined, courier: provider?.courier,
        handler: person?.name || provider?.handler || method, note: out ? 'Physical transfer confirmed' : 'Delivery plan saved' });
    }
    if (body.details || body.driverInstructions !== undefined || order.deliveryDetails == null) {
      if ((body.details || body.driverInstructions !== undefined) && body.deliveryRevision !== (order.deliveryRevision || 0)) fail('Delivery details changed.');
      const baseline = order.deliveryDetails == null ? getCustomerDeliveryDefaults(await User.findById(order.user).session(session).lean()) : order.deliveryDetails.toObject();
      let details;
      try {
        details = validateDeliveryDetails({ ...baseline, ...body.details });
        validateLocationChange(baseline, details, body.confirmedMapLocation);
      } catch (error) { fail(error.message, 400); }
      if (body.saveCustomerLocation === true) {
        if (!body.details || !body.expectedCustomerLocation || (!details.address && !details.googleMapsUrl)) fail('Review the client location first.');
        await saveCustomerLocation({ customerId: order.user, details, expectedCustomerLocation: body.expectedCustomerLocation, confirmedMapLocation: body.confirmedMapLocation, session });
      }
      if (body.driverInstructions !== undefined) {
        if (typeof body.driverInstructions !== 'string' || body.driverInstructions.length > 1000 || !order.deliveryWorker) fail('Check the driver instructions.', 400);
        order.driverInstructions = body.driverInstructions.trim();
      }
      if (body.details && activeBooking(order)) order.courierBooking.reviewRequiredAt = new Date();
      order.deliveryDetails = details;
      event('destination', { note: 'Delivery details reviewed' });
    }
    if (body.manual) await manualStep(order, body, admin, session, event);
    order.deliveryRevision = (order.deliveryRevision || 0) + 1;
    order.preparationMode = order.packingSentAt ? (id(order.deliveryWorker) === id(order.packingWorker) ? 'prepare_deliver' : 'prepare_only') : '';
    await order.save({ session });
    await syncCourierPickupAlert(orderId, session, { reopened: body.manual === 'reopen' });
    if (body.handoff === true && body.manual === 'ready') {
      const assigned = id(order.deliveryCourier);
      if (assigned && body.courierId !== undefined && body.courierId !== assigned)
        fail('Confirm handoff to the selected courier.');
      const courierId = body.courierId ?? (assigned || undefined);
      await updateOrderMovement({ orderId, actor: admin, existingSession: session,
        body: { expectedRevision: order.reservationRevision, action: order.pickupPlan === 'collection' ? 'collected' : 'departed',
          confirmedReceived: body.confirmedReceived, confirmedReady: true, courierId, confirmedBooking: body.confirmedBooking } });
    }
    return { orderId };
  });
}
