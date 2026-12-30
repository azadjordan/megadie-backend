import { packingInstruction, disputedDriver, prepared, fulfillmentEnabled, releaseProblem, driverDestination } from './fulfillmentState.js';
import mongoose from 'mongoose';
import { workerEvidenceEnabled } from './workerEvidenceStorage.js';
import Order from '../models/orderModel.js';
import User from '../models/userModel.js';
import { transaction, ReservationError } from './orderReservations.js';
import { reservationId as id } from './orderReservationPlan.js';
import { buildCartonLabel, deliveryLocationReason, resolveOrderDelivery } from './orderDelivery.js';
import { deliveryIsOut } from './deliveryMovementState.js';
import { canReadDelivery, deliveryWorkerId, deliveryWorkerFilter, setDeliveryWorker } from './deliveryAssignmentState.js';
import { getOrderMovement } from './orderMovement.js';
import { syncCourierPickupAlert } from './courierPickup.js';
import { getWorkerWorkOrder } from './workerWork.js';
import { recordedPackingSources } from './workerPickHistory.js';
import { stockReturnLockReason } from './stockReturnState.js';

const reject = (message, code = 409) => { throw new ReservationError(message, code); };
const workerInfo = user => user ? { id: id(user), name: user.name, enabled: Boolean(user.isWorker) } : null;

async function load(orderId, actor, session = null) {
  const order = await Order.findById(orderId).select('+reservationRevision')
    .populate('user', 'name deliveryContactName deliveryPhoneNumber phoneNumber secondaryPhoneNumber address deliveryGoogleMapsUrl deliveryNotes')
    .withCourierHandoff().populate('packingWorker', 'name isWorker').populate('deliveryWorker', 'name isWorker').populate('deliveryOwner','name isAdmin canDeliverAsOwner').session(session).lean();
  if (!order || !canReadDelivery(order, actor)) reject('This delivery is no longer available to your account.', actor.isAdmin ? 404 : 403);
  return order;
}

export async function getDeliveryTask(orderId, actor) {
  // Check recent-work rights independently of today's assignment. Closed orders
  // and former assignments must never return a destination through saved links.
  const eligibility = actor.isAdmin ? null : await Order.findById(orderId).select('status packedAt deliveryMovement packingWorker packingSentAt preparationMode deliveryWorker +reservationRevision').lean();
  if (!actor.isAdmin && (!eligibility || eligibility.status !== 'Shipping' || !canReadDelivery(eligibility, actor))) {
    return getWorkerWorkOrder(orderId, actor, { version: eligibility?.reservationRevision || 0, status: eligibility?.status });
  }
  let order;
  try { order = await load(orderId, actor); }
  catch (error) {
    // Completion or reassignment can race the eligibility read. A former
    // packer may still read their own receipt, never the live delivery.
    if (!actor.isAdmin && error instanceof ReservationError && [403, 404].includes(error.statusCode)) return getWorkerWorkOrder(orderId, actor);
    throw error;
  }
  // Recheck the loaded snapshot in case completion raced the first read.
  if (!actor.isAdmin && order.status !== 'Shipping') return getWorkerWorkOrder(orderId, actor, { version: order.reservationRevision || 0, status: order.status });
  const task = await deliveryTaskView(order, actor);
  const pickedFrom = await recordedPackingSources(order, actor);
  return pickedFrom === undefined ? task : { ...task, pickedFrom };
}

// Share the same permissions/readiness with the batch-loaded active-work feed.
export async function deliveryTaskView(order, actor, readMovementReason = async () => (await getOrderMovement(id(order))).readyReason) {
  if (!canReadDelivery(order, actor)) reject('This delivery is no longer available to your account.', 403);
  const driverId = deliveryWorkerId(order);
  const driver = order.deliveryWorker === undefined && driverId ? order.packingWorker : order.deliveryWorker;
  const assigned = driverId === id(actor);
  const disputed = disputedDriver(order);
  const canSeeDestination = actor.isAdmin || (assigned && !disputed);
  const out = deliveryIsOut(order), active = order.status === 'Shipping' && !order.stockFinalizedAt;
  const canHandle = actor.isAdmin || (!disputed && assigned && (!out || order.deliveryMovement?.method === 'company'));
  const ready = fulfillmentEnabled() ? prepared(order) : Boolean(order.packedAt || (!order.packingSentAt && order.allocationStatus === 'Allocated'));
  const destination = resolveOrderDelivery(order).details;
  const details = actor.isAdmin ? destination : canSeeDestination ? driverDestination(order, destination) : null;
  let readyReason = '';
  if (active && out && assigned && !canHandle) readyReason = 'This delivery is being handled outside the worker delivery flow. Ask an admin for updates.';
  if (active && !out) {
    if (fulfillmentEnabled() && !ready && !disputed) readyReason = 'Waiting for packing.';
    else if (fulfillmentEnabled() && driverId) readyReason = releaseProblem(order, driver) || await readMovementReason();
    else if (!ready) readyReason = 'Waiting for packing.';
    else if (!driverId) readyReason = actor.isAdmin ? await readMovementReason() : 'Waiting for delivery assignment.';
    else if (!driver?.isWorker) readyReason = actor.isAdmin ? 'Delivery worker access is disabled. Assign another worker.' : 'Delivery worker access is disabled. Ask an admin to assign another worker.';
    else if (deliveryLocationReason(destination)) readyReason = deliveryLocationReason(destination);
    else readyReason = await readMovementReason();
  }
  return {
    orderId: id(order), orderNumber: order.orderNumber, createdAt: order.createdAt || null, customerName: order.user?.name || 'Unknown client',
    label: buildCartonLabel(order.user?.name, order.orderNumber, id(order)), version: order.reservationRevision || 0,
    status: order.status, packedAt: order.packedAt || null, deliveredAt: order.deliveredAt || null,
    deliveryState: order.status === 'Delivered' ? 'delivered' : order.status === 'Cancelled' ? 'cancelled' : out ? 'out' : order.deliveryMovement?.returnedAt && !order.deliveryMovement?.slotsReturnedAt ? 'returned' : ready ? 'ready' : 'waiting',
    worker: workerInfo(driver), delivery: details,
    ...(actor.isAdmin && fulfillmentEnabled() ? { handoff: packingInstruction(order,actor) } : {}),
    canAssign: Boolean(actor.isAdmin && active),
    // This endpoint handles assigned-worker delivery. Other admin methods are
    // selected in the order movement dialog, where no worker is required.
    canDepart: active && !out && !disputed && Boolean(driverId) && !readyReason && (actor.isAdmin || assigned),
    canDeliver: active && out && canHandle,
    workerEvidenceEnabled: !actor.isAdmin && workerEvidenceEnabled(),
    canReturn: active && out && canHandle,
    canCorrect: Boolean(actor.isAdmin && !order.stockFinalizedAt && (out || order.status === 'Delivered')),
    readyReason: disputed && !actor.isAdmin ? 'Ask an admin to review delivery.' : canSeeDestination || !driverId ? readyReason : '',
    manualPreparation: !order.packingSentAt,
    items: canSeeDestination ? order.orderItems.map(item => ({ sku: item.sku, name: item.productName || '', qty: item.qty })) : [],
  };
}

export async function listDeliveryTasks(actor, query = {}) {
  const filter = { status: 'Shipping', 'stockReturn.task': null, ...(actor.isAdmin ? {} : deliveryWorkerFilter(actor._id)) };
  const limit = 12;
  const total = await Order.countDocuments(filter);
  const page = Math.min(Math.max(1, Math.min(10000, parseInt(query.page, 10) || 1)), Math.max(1, Math.ceil(total / limit)));
  const orders = await Order.find(filter).select('_id').sort({ packedAt: -1, createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean();
  // Use the same readiness and permission rules on cards and details.
  const data = await Promise.all(orders.map(order => getDeliveryTask(id(order), actor).catch(error => {
    if (error instanceof ReservationError && [403, 404].includes(error.statusCode)) return null;
    throw error;
  })));
  return { data: data.filter(task => task && task.scope !== 'recent-work'), pagination: { page, total, hasNext: page * limit < total } };
}

export async function deliveryWorkerChoices(orderId, actor) {
  if (!actor?.isAdmin) reject('Only admins can manage delivery assignments.', 403);
  const order = await load(orderId, actor);
  if (stockReturnLockReason(order)) reject(stockReturnLockReason(order));
  if (order.status !== 'Shipping' || order.stockFinalizedAt) reject('Delivery assignments can be changed only on unfinished orders.');
  return User.find({ isWorker: true }).select('_id name').sort({ name: 1, _id: 1 }).lean();
}

export async function assignDeliveryWorker({ orderId, actor, workerId, expectedRevision, confirmedHandover }) {
  if (!actor?.isAdmin) reject('Only admins can manage delivery assignments.', 403);
  if (fulfillmentEnabled()) reject('Reload and use Edit fulfillment.');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) reject('Reload delivery details before assigning.', 400);
  if (workerId !== null && (typeof workerId !== 'string' || !mongoose.isValidObjectId(workerId))) reject('Choose an enabled worker account.', 400);
  await transaction(async session => {
    const current = await User.findOneAndUpdate({ _id: actor._id, isAdmin: true }, { $inc: { staffRevision: 1 } }, { new: true, session });
    if (!current) reject('Only admins can manage delivery assignments. Sign in again.', 403);
    const revision = expectedRevision === 0 ? { $or: [{ reservationRevision: 0 }, { reservationRevision: { $exists: false } }] } : { reservationRevision: expectedRevision };
    const order = await Order.findOneAndUpdate({ _id: orderId, ...revision }, { $inc: { reservationRevision: 1 } }, { new: true, session }).select('+deliveryHistory');
    if (!order) reject('The assignment changed. Reload delivery details before saving.');
    if (stockReturnLockReason(order)) reject(stockReturnLockReason(order));
    if (order.status !== 'Shipping' || order.stockFinalizedAt) reject('Delivery assignments can be changed only on unfinished orders.');
    const out = deliveryIsOut(order);
    if (out && (confirmedHandover !== true || !workerId)) reject('Confirm delivery responsibility has transferred to the selected worker.', 400);
    const worker = workerId ? await User.findOneAndUpdate({ _id: workerId, isWorker: true }, { $inc: { staffRevision: 1 } }, { new: true, session }) : null;
    if (workerId && !worker) reject('This worker account is no longer enabled.');
    setDeliveryWorker(order, worker, current);
    // Snapshot legacy defaults once delivery is explicitly assigned.
    if (order.deliveryDetails == null) {
      const customer = await User.findById(order.user).session(session).lean();
      order.deliveryDetails = resolveOrderDelivery({ ...order.toObject(), user: customer }).details;
      order.deliveryRevision = (order.deliveryRevision || 0) + 1;
    }
    if (out) { order.deliveryMovement.method = 'company'; order.deliveryMovement.worker = worker._id; order.deliveryMovement.handler = worker.name; }
    await order.save({ session });
    if (order.pickupPlan) await syncCourierPickupAlert(orderId, session);
  });
  // The acknowledgement refreshes admin views and the previous driver's access.
  return { orderId, message: 'Delivery assignment saved.' };
}
