import { clearPlan, fulfillmentEnabled } from './fulfillmentState.js';
import mongoose from 'mongoose';
import Order from '../models/orderModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import Slot from '../models/slotModel.js';
import Payment from '../models/paymentModel.js';
import StockReturn from '../models/stockReturnModel.js';
import User from '../models/userModel.js';
import { deliveryIsOut } from './deliveryMovementState.js';
import { deliveryWorkerId } from './deliveryAssignmentState.js';
import { buildCartonLabel } from './orderDelivery.js';
import { isReserved, reservationId as id } from './orderReservationPlan.js';
import { lockStock, ReservationError, transaction } from './orderReservations.js';
import { syncCourierPickupAlert } from './courierPickup.js';
import { packingSummary } from './packingState.js';
import { voidWorkerWork } from './workerWork.js';
import { confirmReturnSlot, holdReturnSpace, postStockReturn, releaseReturnSpace } from './stockReturnInventory.js';
import { returnLineRemaining, returnSummary } from './stockReturnState.js';
import { workWindow, workerWorkExpiresAt } from './workerWorkWindow.js';

const reject = (message, status = 409) => { throw new ReservationError(message, status); };
const issueKinds = new Set(['full', 'missing', 'damaged']);
const reserved = { $or: [{ status: 'Reserved' }, { status: { $exists: false } }] };
const selection = '+reservationRevision +packingHelp +deliveryHistory +courierBooking';

function checkedText(value, max = 500) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.trim().length > max) reject('Review the note length before saving.', 400);
  return value.trim();
}

function checkVersion(version, saved) {
  if (!Number.isSafeInteger(version) || version < 0) reject('Load the latest return before saving.', 400);
  if (version !== saved) reject('The return changed. Check the latest quantities before saving.');
}

async function lockStaff(actor, session, adminOnly = false) {
  const allowed = adminOnly ? { isAdmin: true } : { $or: [{ isAdmin: true }, { isWorker: true }] };
  const user = await User.findOneAndUpdate({ _id: actor._id, ...allowed }, { $inc: { staffRevision: 1 } }, { new: true, session });
  if (!user) reject('Your access changed. Sign in again.', 403);
  return user;
}

async function getAssignee(value, actor, session) {
  if (value === 'self') return actor;
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) reject('Select an enabled worker.', 400);
  const worker = await User.findOneAndUpdate({ _id: value, isWorker: true }, { $inc: { staffRevision: 1 } }, { new: true, session });
  if (!worker) reject('Select an enabled worker.');
  return worker;
}

async function lockOrder(orderId, session) {
  const order = await Order.findOneAndUpdate({ _id: orderId }, { $inc: { reservationRevision: 1 } }, { new: true, session }).select(selection);
  if (!order) reject('Order not found.', 404);
  return order;
}

function originalLimit(line) {
  return line.quantity - line.alternates.reduce((total, next) => total + next.quantity, 0) -
    line.resolutions.reduce((total, next) => total + next.quantity, 0);
}

function slotLimit(line, slotId) {
  if (id(line.slot) === slotId) return originalLimit(line);
  return line.alternates.find(destination => id(destination.slot) === slotId)?.quantity || 0;
}

function todoLine(line) {
  const remainingIssue = slot => id(line.issue?.slot) === id(slot) ? line.issue.quantity : 0;
  return originalLimit(line) - line.returned - remainingIssue(line.slot) > 0 ||
    line.alternates.some(dst => dst.quantity - dst.returned - remainingIssue(dst.slot) > 0);
}

function record(task, actor, action, values = {}) {
  task.activity.push({ action, actor: actor._id, name: actor.name, at: new Date(), ...values });
}

function readAccess(task, actor, now = new Date()) {
  if (!task || (!actor.isAdmin && (!actor.isWorker || id(task.assignee) !== id(actor)))) reject('This return is unavailable to your account.', 404);
  if (!actor.isAdmin && task.state !== 'active') {
    const window = workWindow('last3', now);
    const completedAt = +new Date(task.completedAt);
    if (task.state !== 'completed' || !task.completedAt || !(completedAt >= +window.start && completedAt < +window.end)) {
      reject('This return is unavailable to your account.', 404);
    }
  }
}

async function allocatedRows(orderId, session) {
  return OrderAllocation.find({ order: orderId }).populate('product', 'name sku packingUnit')
    .populate('slot', 'label store unit position isActive').sort({ _id: 1 }).session(session).lean();
}

function eligibility(order, rows) {
  if (order.status !== 'Shipping' || order.stockFinalizedAt || rows.some(row => row.status === 'Deducted')) {
    return 'Returns to slots are available for unfinished orders before stock finalization.';
  }
  if (!rows.some(isReserved)) return 'This order has no reservations to return.';
  if (rows.filter(isReserved).some(row => !row.product || !row.slot?.label ||
    !Number.isSafeInteger(row.qty) || row.qty < 1 || !Number.isSafeInteger(row.pickedQty ?? 0) ||
    (row.pickedQty || 0) < 0 || (row.pickedQty || 0) > row.qty)) {
    return 'Review the source slots and reservation quantities before starting a return.';
  }
  if (order.packingSentAt && !rows.some(row => isReserved(row) && row.pickedQty > 0)) {
    return 'There are no recorded picked items to return.';
  }
  return '';
}

function activeBooking(order) {
  return order.courierBooking?.bookedAt && (!order.deliveryMovement?.departedAt ||
    order.courierBooking.bookedAt > order.deliveryMovement.departedAt);
}

function sourceView(row) {
  return { allocation: id(row), sku: row.product?.sku, name: row.product?.name, unit: row.product?.packingUnit || 'units',
    slot: row.slot?.label, reserved: row.qty, picked: row.pickedQty || 0 };
}

function packingIntake(order, active) {
  const manual = !order.packingSentAt && !active.some(row => row.pickedQty > 0);
  const out = deliveryIsOut(order);
  const summary = packingSummary(order, active);
  const fullyReserved = summary.totalItems > 0 && !summary.needsHelp;
  const recordedComplete = !out && fullyReserved && summary.collectedItems === summary.totalItems &&
    Boolean(order.packedAt || (order.deliveryMovement?.returnedAt && !order.deliveryMovement?.slotsReturnedAt));
  return { manual, out, canUseReserved: manual && !out && fullyReserved, needsCustody: !recordedComplete };
}

export async function previewStockReturn(orderId) {
  const order = await Order.findById(orderId).select(selection).lean();
  if (!order) reject('Order not found.', 404);
  const rows = await allocatedRows(orderId);
  const active = rows.filter(isReserved);
  const task = order.stockReturn?.task ? id(order.stockReturn.task) : '';
  const booked = activeBooking(order);
  return {
    task, orderNumber: order.orderNumber, version: order.reservationRevision || 0,
    booking: booked ? order.courierBooking.courierName : '', worker: id(order.packingWorker) || deliveryWorkerId(order),
    reason: task ? '' : eligibility(order, rows),
    rows: active.map(sourceView),
    ...packingIntake(order, active),
  };
}

export async function startStockReturn(orderId, actor, body) {
  return transaction(async session => {
    const admin = await lockStaff(actor, session, true);
    const order = await lockOrder(orderId, session);
    checkVersion(body.version, order.reservationRevision - 1);
    if (order.stockReturn?.task) reject('Open the existing return for this order.');
    const rows = await allocatedRows(orderId, session);
    const reason = eligibility(order, rows);
    if (reason) reject(reason);
    const active = rows.filter(isReserved);
    const { manual, out, canUseReserved, needsCustody } = packingIntake(order, active);
    const useReserved = body.useReservedQuantities === true;
    if (useReserved && !canUseReserved) reject('Use the recorded or partial picked quantities for this order.');
    if (!useReserved && needsCustody && body.confirmedCustody !== true) reject('Confirm picking has stopped and you know who has the goods.', 400);
    if (activeBooking(order)) reject('Cancel the courier pickup and clear its booking in Delivery before starting.');
    const custodyNote = checkedText(body.custodyNote);
    if (out && (body.receivedWithDiscrepancy !== true || body.confirmedNoneInTransit !== true || !custodyNote)) {
      reject('Confirm the complete return to store, or record the received discrepancy after verifying the shipment is off the road.');
    }
    if (body.receivedWithDiscrepancy && !out) reject('Reload to review the current delivery custody.');
    const worker = await getAssignee(body.assignee, admin, session);
    const stagingArea = checkedText(body.stagingArea, 100) || 'Returns area';
    const counts = body.manualCounts;
    if (manual && !useReserved && (!counts || typeof counts !== 'object' || Array.isArray(counts) || Object.keys(counts).length !== active.length)) {
      reject('Verify the picked quantity for each reservation before assigning manual returns.', 400);
    }
    const expectedCount = active.map(row => {
      if (useReserved) return row.qty;
      return manual ? counts[id(row)] : row.pickedQty || 0;
    });
    if (expectedCount.some((qty, index) => !Number.isSafeInteger(qty) || qty < 0 || qty > active[index].qty)) {
      reject('Picked quantity must be within each original reservation.', 400);
    }
    if (!expectedCount.some(qty => qty > 0)) reject('There are no picked items to return.');
    if (manual) await lockStock({ $or: active.map(row => ({ product: row.product._id, slot: row.slot._id })) }, session);
    const reservations = [], lines = [];
    const verifiedPicks = [];
    for (const [index, row] of active.entries()) {
      const allocation = row._id, picked = expectedCount[index], product = row.product._id, slot = row.slot._id;
      reservations.push({ allocation, product, slot, quantity: row.qty, picked, unit: row.product.packingUnit || 'units' });
      if (!picked) continue;
      if (manual) verifiedPicks.push({ updateOne: { filter: { _id: allocation },
        update: { $set: { pickedQty: picked, pickedBy: admin._id, pickedAt: new Date() } } } });
      lines.push({ allocation, product, slot, slotLabel: row.slot.label, sku: row.product.sku,
        name: row.product.name, unit: row.product.packingUnit || 'units', quantity: picked });
    }
    if (verifiedPicks.length) await OrderAllocation.bulkWrite(verifiedPicks, { session });
    const customer = await User.findById(order.user).select('name').session(session).lean();
    const task = new StockReturn({
      order: order._id, orderNumber: order.orderNumber, carton: buildCartonLabel(customer?.name, order.orderNumber, id(order)),
      assignee: worker._id, assigneeName: worker.name, approvedBy: admin._id, approvedByName: admin.name,
      stagingArea, custodyNote, reservations, lines,
    });
    record(task, admin, body.receivedWithDiscrepancy ? 'received_with_discrepancy' : 'authorized', {
      note: useReserved ? 'Admin confirmed the complete carton is in store and was packed from the reserved slots.' : custodyNote,
    });
    await task.save({ session });
    order.stockReturn = { task: task._id, ...returnSummary(task) };
    await order.save({ session });
    if (order.pickupPlan) await syncCourierPickupAlert(orderId, session);
    return taskView(task, admin);
  });
}

function taskView(task, actor, extra = {}) {
  const complete = task.state === 'completed';
  if (complete && !actor.isAdmin) {
    return {
      state: 'completed',
      completedAt: task.completedAt,
      expiresAt: workerWorkExpiresAt(task.completedAt),
      // Empty compatibility fields for older worker pages during rollout.
      lines: [], releaseUnits: [], summary: { checked: 0, total: 0, issues: 0 }, canWork: false,
    };
  }
  const releaseUnits = new Map();
  for (const row of task.reservations) releaseUnits.set(row.unit, (releaseUnits.get(row.unit) || 0) + row.quantity);
  return {
    id: id(task), orderId: id(task.order), orderNumber: task.orderNumber, carton: task.carton,
    state: task.state, version: task.version, stagingArea: task.stagingArea,
    assignedTo: task.assigneeName, assignee: id(task.assignee), authorizedBy: task.approvedByName,
    lines: task.lines.map(line => ({ ...line.toObject(), originalLimit: originalLimit(line), remaining: returnLineRemaining(line) })),
    releaseUnits: [...releaseUnits].map(([unit, quantity]) => ({ unit, quantity })),
    summary: returnSummary(task), canWork: task.lines.some(todoLine),
    ...(complete ? { completedAt: task.completedAt, completedBy: task.completedByName } : {}),
    ...(actor.isAdmin ? { activity: task.activity, custodyNote: task.custodyNote, canWithdraw: task.state === 'active' &&
      task.activity.every(event => ['authorized', 'reassigned'].includes(event.action)) } : {}),
    ...extra,
  };
}

export async function readStockReturn(taskId, actor) {
  const task = await StockReturn.findById(taskId);
  readAccess(task, actor);
  let extra;
  if (actor.isAdmin) {
    const order = await Order.findById(task.order).select('status stockReturn invoice').lean();
    const billingReview = order?.invoice && await Payment.exists({ invoice: order.invoice, receipt: { $exists: true, $ne: null } });
    extra = { canResume: task.state === 'completed' && order?.status === 'Shipping' && id(order.stockReturn?.task) === id(task),
      orderExists: Boolean(order), billingReview: Boolean(billingReview), orderStatus: order?.status };
  }
  return taskView(task, actor, extra);
}

export async function listRecentReturns(actor, page = 1, all = false, now = new Date()) {
  if (!actor.isAdmin) {
    const window = workWindow('last3', now);
    const completedCount = await StockReturn.countDocuments({
      assignee: actor._id, state: 'completed', completedAt: { $gte: window.start, $lt: window.end },
    });
    return {
      completedCount, refreshAt: workerWorkExpiresAt(window.start),
      // Keep the existing list shape empty for older worker clients.
      data: [], pagination: { page: 1, pages: 1, total: 0 },
    };
  }
  const filter = { state: 'completed', ...(all && actor.isAdmin ? {} : { assignee: actor._id }) };
  const total = await StockReturn.countDocuments(filter);
  const limit = 12, pages = Math.max(1, Math.ceil(total / limit));
  page = Math.min(page, pages);
  const tasks = await StockReturn.find(filter).select('orderNumber carton assigneeName completedAt lines')
    .sort({ completedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean();
  return { data: tasks.map(task => ({ id: id(task), orderNumber: task.orderNumber, carton: task.carton,
    completedAt: task.completedAt, total: task.lines.length })), pagination: { page, pages, total } };
}

export async function activeReturnCards(actor) {
  const tasks = await StockReturn.find({ assignee: actor._id, state: 'active' }).sort({ createdAt: 1, _id: 1 }).lean();
  return tasks.map(task => {
    const progress = returnSummary(task), waiting = progress.issues > 0 && !task.lines.some(todoLine);
    return { kind: 'return', group: waiting ? 'waiting' : 'todo', returnId: id(task),
      orderId: id(task.order), orderNumber: task.orderNumber, label: task.carton, createdAt: task.createdAt, progress,
      started: task.version > 0 };
  });
}

async function markQuantity(task, line, actor, body, session) {
  const slotId = body.slotId;
  const original = id(line.slot) === slotId;
  const destination = original ? line : line.alternates.find(item => id(item.slot) === slotId);
  if (!destination) reject('Use a destination authorized for this return.', 400);
  const max = slotLimit(line, slotId) - (id(line.issue?.slot) === slotId ? line.issue.quantity : 0);
  if (!Number.isSafeInteger(body.quantity) || body.quantity < 0 || body.quantity > max) {
    reject('Enter a whole quantity within this return line and its authorized slot.', 400);
  }
  if (body.quantity > destination.returned) {
    await confirmReturnSlot(destination.slot, original ? line.slotLabel : destination.label, session);
  }
  const previous = destination.returned;
  destination.previousReturned = previous;
  destination.returned = body.quantity;
  record(task, actor, 'returned_quantity', { allocation: line.allocation, slot: slotId, previous, quantity: body.quantity });
}

function reportIssue(task, line, actor, body) {
  const { kind, slotId, quantity } = body;
  if (line.issue) reject('An admin is already reviewing an issue on this line.');
  const destination = id(line.slot) === slotId ? line : line.alternates.find(item => id(item.slot) === slotId);
  if (!destination || !issueKinds.has(kind) || !Number.isSafeInteger(quantity) ||
    quantity < 1 || quantity > slotLimit(line, slotId) - destination.returned) reject('Enter an outstanding quantity for the affected slot.', 400);
  if (kind !== 'missing' && body.confirmedStaged !== true) reject('Confirm these goods have been labelled and set aside.', 400);
  const note = checkedText(body.note);
  line.issue = { kind, slot: slotId, quantity, note, at: new Date() };
  record(task, actor, 'issue_' + kind, { allocation: line.allocation, slot: slotId, quantity, note });
}

async function resolveIssue(task, line, admin, body, session) {
  if (!line.issue) reject('There is no open issue on this line.');
  const { kind, slot, quantity } = line.issue;
  const resolution = body.resolution;
  const note = checkedText(body.note);
  if (!note) reject('Enter how you verified or resolved the issue.', 400);
  const allowed = ['continue', ...(kind === 'full' ? ['alternate'] :
    kind === 'missing' ? ['lost', 'never_picked'] : ['damaged'])];
  if (!allowed.includes(resolution)) reject('Choose a resolution for this issue.', 400);
  if (resolution !== 'continue' && id(slot) !== id(line.slot)) {
    const destination = line.alternates.find(entry => id(entry.slot) === id(slot));
    const released = destination.reservedCbm * quantity / destination.quantity;
    await releaseReturnSpace(slot, released, session);
    destination.reservedCbm -= released;
    destination.quantity -= quantity;
    if (!destination.quantity) line.alternates.splice(line.alternates.indexOf(destination), 1);
  }
  let moveTo;
  if (resolution === 'alternate') {
    moveTo = body.targetSlot;
    if (typeof moveTo !== 'string' || !mongoose.isValidObjectId(moveTo) || [id(slot), id(line.slot)].includes(moveTo) ||
      body.confirmedSpace !== true) reject('Choose a different slot and confirm it has physical space.', 400);
    const { label, volume } = await holdReturnSpace(moveTo, line.product, quantity, session);
    const existing = line.alternates.find(entry => id(entry.slot) === moveTo);
    if (existing) {
      existing.quantity += quantity;
      existing.reservedCbm += volume;
    } else line.alternates.push({ slot: moveTo, label, quantity, returned: 0, reservedCbm: volume });
  } else if (resolution !== 'continue') {
    line.resolutions.push({ kind: resolution, quantity, note, actor: admin._id, actorName: admin.name, at: new Date() });
  }
  line.issue = undefined;
  record(task, admin, 'resolved_' + resolution, { allocation: line.allocation, slot: moveTo || slot, quantity, note });
}

async function finishReturn(task, order, actor, session) {
  await postStockReturn(task, actor, session);
  task.state = 'completed';
  task.completedAt = new Date();
  task.completedBy = actor._id;
  task.completedByName = actor.name;
  task.alert = { kind: 'completed', nextAttemptAt: task.completedAt, attempts: 0 };
  if (order.deliveryMovement?.departedAt) order.deliveryMovement.slotsReturnedAt = task.completedAt;
  await voidWorkerWork(order, 'packed', 'reshelved', session);
  order.packedAt = undefined;
  order.packedBy = undefined;
  order.packingSummary = packingSummary(order, []);
  order.allocationStatus = 'Unallocated';
  order.allocatedAt = null;
  for (const help of order.packingHelp || []) if (!help.resolvedAt) help.resolvedAt = task.completedAt;
  order.stockReturn.releasedAt = task.completedAt;
  record(task, actor, 'finished');
}

async function resumeOrder(task, order, actor, session) {
  if (task.state !== 'completed') reject('Finish the return and release stock before resuming fulfillment.');
  order.stockReturn = undefined;
  order.packingSentAt = undefined;
  order.packingWorker = undefined;
  if (fulfillmentEnabled()) {
    clearPlan(order);
    order.manualPreparationAt = undefined;
    order.assignedTo = '';
    order.packingHandoverAt = undefined;
  }
  order.deliveryWorker = null;
  order.deliveryMovement = undefined;
  order.courierBooking = undefined;
  task.alert = undefined;
  record(task, actor, 'resumed');
  await order.save({ session });
}

export async function changeStockReturn(taskId, actor, body) {
  const { action } = body;
  const adminOnly = ['resolve', 'reconsider', 'reassign', 'withdraw', 'resume'].includes(action);
  return transaction(async session => {
    const current = await lockStaff(actor, session, adminOnly);
    const task = await StockReturn.findById(taskId).session(session);
    readAccess(task, current);
    if (action === 'finish' && task.state === 'completed') return taskView(task, current);
    if (['quantity', 'issue', 'finish'].includes(action) && id(task.assignee) !== id(current)) {
      reject('Take over the return assignment before recording physical work.', 403);
    }
    checkVersion(body.version, task.version);
    const order = await lockOrder(task.order, session);
    if (order.status !== 'Shipping' || order.stockFinalizedAt || id(order.stockReturn?.task) !== id(task)) reject('This order is no longer paused for this task.');
    if (action !== 'resume' && task.state !== 'active') reject('This return is already closed.');
    if (['quantity', 'issue', 'resolve', 'reconsider'].includes(action)) {
      const line = task.lines.find(row => id(row.allocation) === body.allocation);
      if (!line) reject('This line is not in the assigned return.', 400);
      if (action === 'quantity') await markQuantity(task, line, current, body, session);
      else if (action === 'issue') {
        const alreadyWaiting = returnSummary(task).issues > 0;
        reportIssue(task, line, current, body);
        if (!alreadyWaiting) task.alert = { kind: 'issue', nextAttemptAt: new Date(), attempts: 0 };
      } else if (action === 'resolve') {
        await resolveIssue(task, line, current, body, session);
        if (!returnSummary(task).issues && task.alert?.kind === 'issue') task.alert = undefined;
      } else {
        const note = checkedText(body.note);
        const index = body.resolutionIndex;
        if (!note || !Number.isSafeInteger(index) || !line.resolutions[index]) reject('Choose an approved adjustment and give the reason for reopening it.', 400);
        if (line.issue) reject('Resolve the current issue on this line before reopening an adjustment.');
        const [entry] = line.resolutions.splice(index, 1);
        record(task, current, 'reopened_' + entry.kind, { allocation: line.allocation, quantity: entry.quantity, note });
      }
    } else if (action === 'finish') {
      if (body.confirmedRelease !== true) reject('Confirm the listed stock release before finishing.', 400);
      await finishReturn(task, order, current, session);
    } else if (action === 'reassign') {
      if (body.confirmedHandover !== true) reject('Confirm the new assignee has the carton and knows what has already moved.', 400);
      const worker = await getAssignee(body.assignee, current, session);
      task.assignee = worker._id;
      task.assigneeName = worker.name;
      record(task, current, 'reassigned', { note: worker.name });
    } else if (action === 'withdraw') {
      if (body.confirmedUntouched !== true || task.activity.some(event => !['authorized', 'reassigned'].includes(event.action))) {
        reject('Only withdraw a return when the goods are untouched and no return progress is recorded.');
      }
      task.state = 'withdrawn';
      task.alert = undefined;
      order.stockReturn = undefined;
      record(task, current, 'withdrawn');
    } else if (action === 'resume') {
      if (body.confirmedResume !== true) reject('Confirm fulfillment will start from fresh reservations.', 400);
      await resumeOrder(task, order, current, session);
    } else reject('Choose an available return action.', 400);

    task.version += 1;
    await task.save({ session });
    if (order.stockReturn?.task) Object.assign(order.stockReturn, returnSummary(task));
    await order.save({ session });
    if (order.pickupPlan && ['finish', 'withdraw', 'resume'].includes(action)) await syncCourierPickupAlert(order._id, session);
    return taskView(task, current);
  });
}

export async function returnSlotChoices() {
  const slots = await Slot.find({ isActive: { $ne: false }, makeSpaceJob: null, slotInspection: null }).select('label store unit position cbm occupiedCbm returnCapacityCbm')
    .sort({ store: 1, unit: 1, position: 1 }).lean();
  return slots.map(slot => ({ id: id(slot), label: slot.label,
    freeCbm: Math.max(0, slot.cbm - (slot.occupiedCbm || 0) - (slot.returnCapacityCbm || 0)) }));
}
