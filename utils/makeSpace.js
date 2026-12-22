import mongoose from 'mongoose';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import Product from '../models/productModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import User from '../models/userModel.js';
import { MakeSpaceJob, MakeSpaceCheck } from '../models/makeSpaceJobModel.js';
import SlotInspection from '../models/slotInspectionModel.js';
import { transaction } from './orderReservations.js';
import { lockSlotWrites, ReservationError } from './slotWriteGuard.js';
import { availableShelf, fillCeiling, findMoveRoutes, planMoveSuggestions, readMoveShelves, shelfFilter, tokenFor, validateReviewedMove, warehouse } from './makeSpacePlanner.js';
import { cbmEpsilon, transferSlotStock } from './transferSlotStock.js';
import { logInventoryMovement } from './inventoryMovement.js';
import { applySlotOccupancyDelta } from './slotOccupancy.js';

const liveStates = ['active', 'paused'];
const terminalStates = ['freed', 'closed'];
const windowStart = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayKey = (date = new Date()) => windowStart.format(date);
const startOfDay = (day = dayKey()) => new Date(day + 'T00:00:00+04:00');
const dayEnd = day => new Date(startOfDay(day).getTime() + 86400000);
const id = value => String(value?._id ?? value ?? '');
export const makeSpaceEnabled = () => process.env.MAKE_SPACE_ENABLED === 'true';
export async function makeSpaceAvailable(worker) {
  if (makeSpaceEnabled()) return true;
  return Boolean(await MakeSpaceJob.exists({ warehouse, ...(worker ? { worker } : {}) }));
}
const fail = (message, status) => { throw new ReservationError(message, status); };

function requireId(value) {
  if (!mongoose.isObjectIdOrHexString(value)) fail('Choose a valid shelf or move.', 400);
  return id(value);
}

function requireKey(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{16,64}$/i.test(value)) fail('Reload the move and try again.', 400);
  return value;
}

async function lockStaff(actor, session, admin = false) {
  const role = admin ? { isAdmin: true } : { isWorker: true };
  const current = await User.findOneAndUpdate({ _id: actor._id, ...role },
    { $inc: { staffRevision: 1 } }, { new: true, session, timestamps: false }).select('name isAdmin isWorker');
  if (!current) fail('Your warehouse access changed. Sign in again.', 403);
  return current;
}

function view(job) {
  const data = job.toObject ? job.toObject() : job;
  return {
    id: id(data), warehouse: data.warehouse, workerName: data.workerName, source: data.source, state: data.state,
    version: data.version, steps: data.steps, originalSteps: data.originalSteps, placements: data.placements,
    closedAt: data.closedAt, closedReason: data.closedReason, issue: data.issue, resolutions: data.resolutions,
    updatedAt: data.updatedAt, lastAttempt: data.attempts?.at(-1)?.key,
  };
}

async function readJob(actor, key, session = null) {
  const job = await MakeSpaceJob.findOne({ _id: requireId(key), warehouse, ...(actor.isAdmin ? {} : { worker: actor._id }) })
    .select('+attempts').session(session);
  if (!job) fail('This move is unavailable to your account.', 404);
  return job;
}

async function previousFailedKeys(session = null) {
  const jobs = await MakeSpaceJob.find({ warehouse, 'fitFailures.0': { $exists: true } })
    .select('fitFailures').sort({ updatedAt: -1 }).limit(200).session(session).lean();
  return jobs.flatMap(job => job.fitFailures.map(failure => failure.key));
}

export async function makeSpaceOverview(actor) {
  const enabled = actor.isWorker && makeSpaceEnabled();
  const day = dayKey();
  const [active, check] = await Promise.all([
    MakeSpaceJob.findOne({ warehouse, worker: actor._id, state: { $in: liveStates } }).sort({ updatedAt: -1 }).lean(),
    MakeSpaceCheck.findOne({ warehouse, worker: actor._id, day }).select('checkedAt suggestions skipped').lean(),
  ]);
  const issue = active ? null : await MakeSpaceJob.findOne({ warehouse, worker: actor._id, state: 'issue' }).sort({ updatedAt: -1 }).lean();
  const suggestions = enabled ? await readSuggestions(check?.skipped) : { level: null, routes: [], dismissedAll: false };
  return {
    enabled, active: active || issue ? view(active || issue) : null, day,
    check: check?.checkedAt ? { checkedAt: check.checkedAt, suggestions: check.suggestions } : null,
    ...suggestions,
  };
}

async function saveCheck(actor, day, suggested) {
  return MakeSpaceCheck.findOneAndUpdate({ warehouse, worker: actor._id, day },
    { $set: { checkedAt: new Date(), suggestions: suggested, workerName: actor.name } },
    { upsert: true, new: true }).select('checkedAt suggestions').lean();
}

async function readSuggestions(skipped = []) {
  const [shelves, failedKeys] = await Promise.all([readMoveShelves(), previousFailedKeys()]);
  return planMoveSuggestions(shelves, { failedKeys, skipped: skipped.map(id) });
}

export async function checkMoves(actor) {
  if (!actor.isWorker || !makeSpaceEnabled()) fail('New Make space moves are currently paused.', 403);
  const day = dayKey();
  const previous = await MakeSpaceCheck.findOne({ warehouse, worker: actor._id, day }).select('checkedAt suggestions skipped').lean();
  const suggestions = await readSuggestions(previous?.skipped);
  const check = previous?.checkedAt
    ? { checkedAt: previous.checkedAt, suggestions: previous.suggestions }
    : await saveCheck(actor, day, suggestions.routes.length > 0);
  return { ...suggestions, check };
}

export async function setSourceSkipped(actor, sourceId, skipped, requestDay) {
  if (!actor.isWorker || !makeSpaceEnabled()) fail('New Make space moves are currently paused.', 403);
  requireId(sourceId);
  const day = dayKey();
  const filter = { warehouse, worker: actor._id, day };
  if (skipped) {
    if (!await Slot.exists({ ...shelfFilter, _id: sourceId })) fail('That shelf is unavailable.', 404);
    await MakeSpaceCheck.updateOne(filter, { $addToSet: { skipped: sourceId } }, { upsert: true });
  } else if (requestDay === day) {
    await MakeSpaceCheck.updateOne(filter, { $pull: { skipped: sourceId } });
  }
  return { day };
}

function sourceReason(slot) {
  if (!slot || !slot.items.length) return 'This shelf has no stock to move.';
  if (slot.blocked) return 'Stock or space in this slot is held for an order or return.';
  if (slot.makeSpaceJob) return 'This shelf is already part of another move.';
  if (slot.slotInspection) return 'This shelf is being checked.';
  if (slot.invalid) return 'An admin needs to check the recorded stock or volume for this shelf.';
  return 'No occupied destination can fit all the remaining stock.';
}

async function claimRoute(job, route, shelves, session) {
  const slotIds = [route.source.id, ...route.steps.map(step => step.destination.id)];
  await lockSlotWrites(slotIds, session, job._id);
  const productIds = new Set(shelves.filter(slot => slotIds.includes(id(slot))).flatMap(slot => slot.items.map(item => item.productId)));
  await Product.updateMany({ _id: { $in: [...productIds] } }, { $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
  await Slot.updateMany({ _id: { $in: slotIds } }, { $set: { makeSpaceJob: job._id } }, { session, timestamps: false });
  job.claimedSlots = slotIds;
  job.steps = route.steps;
  job.planToken = route.token;
}

export async function startMove(actor, body) {
  const sourceId = requireId(body.sourceId);
  const key = requireKey(body.requestId);
  const reviewedToken = body.token;
  if (typeof reviewedToken !== 'string' || !/^[a-f0-9]{64}$/.test(reviewedToken)) fail('Review the current move before starting.', 400);
  return transaction(async session => {
    const current = await lockStaff(actor, session);
    const existing = await MakeSpaceJob.findOne({ worker: current._id, startKey: key }).session(session);
    if (existing) {
      if (existing.startToken !== body.token || id(existing.source.id) !== sourceId) fail('This start request was used for a different move.');
      return view(existing);
    }
    if (!makeSpaceEnabled()) fail('New Make space moves are currently paused.', 403);
    if (await SlotInspection.exists({ warehouse, worker: current._id, state: 'checking' }).session(session)) {
      fail('Finish or pause your current slot inspection before starting a move.');
    }
    if (await MakeSpaceJob.exists({ warehouse, worker: current._id, state: { $in: liveStates } }).session(session)) {
      fail('Resume or close your current move before starting another.');
    }
    const shelves = await readMoveShelves(session);
    const failedKeys = await previousFailedKeys(session);
    const check = await MakeSpaceCheck.findOne({ warehouse, worker: current._id, day: dayKey() })
      .select('skipped').session(session).lean();
    const skipped = (check?.skipped ?? []).map(id);
    if (skipped.includes(sourceId)) fail('This source was hidden for today. Undo the hide to review it again.');
    const options = { sourceId, reviewedToken, failedKeys };
    const route = body.steps === undefined ? findMoveRoutes(shelves, options)[0] : validateReviewedMove(shelves, { ...options, steps: body.steps });
    if (!route) fail('This move changed. Refresh suggestions and review the current route.');
    const job = new MakeSpaceJob({ warehouse, worker: current._id, workerName: current.name,
      source: route.source, startKey: key, startToken: route.token, originalSteps: route.steps });
    await claimRoute(job, route, shelves, session);
    await job.save({ session });
    return view(job);
  });
}

async function resumePlan(job, session = null, shelves = null) {
  const snapshot = shelves || await readMoveShelves(session);
  const [route] = findMoveRoutes(snapshot, { sourceId: id(job.source.id), jobId: id(job), failedKeys: await previousFailedKeys(session),
    pastDestinations: job.placements.map(row => id(row.destination.id)) });
  return { route: route || null, reason: route ? '' : sourceReason(snapshot.find(slot => id(slot) === id(job.source.id))) };
}

export async function getMove(actor, key) {
  const job = await readJob(actor, key);
  const next = job.state === 'paused' && job.steps.length ? await resumePlan(job) : null;
  return { ...view(job), resume: next };
}

async function releaseSlots(job, session, keepSource = false) {
  const keep = keepSource ? id(job.source.id) : '';
  await Slot.updateMany({ _id: { $in: job.claimedSlots.filter(slot => id(slot) !== keep) }, makeSpaceJob: job._id },
    { $unset: { makeSpaceJob: '' }, $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
  job.claimedSlots = keep ? [keep] : [];
}

async function verifyClaims(job, expected, session) {
  const matches = await Slot.find({ _id: { $in: expected }, makeSpaceJob: job._id }).session(session);
  if (matches.length !== new Set(expected.map(id)).size) fail('The protection for this move changed. Ask an admin to verify the shelf.');
  await lockSlotWrites(expected, session, job._id);
  return new Map(matches.map(slot => [id(slot), slot]));
}

function verified(body) {
  if (body.verified !== true) fail('Confirm the stock is physically where the app shows it.', 400);
}

async function closeJob(job, session, result) {
  await releaseSlots(job, session);
  job.state = result === 'freed' ? 'freed' : 'closed';
  job.closedAt = new Date();
  job.closedReason = result;
}

function enteredQuantities(step, partial) {
  const allowed = new Map(step.items.map(item => [id(item.productId), item.quantity]));
  if (partial === undefined) return allowed;
  if (!Array.isArray(partial) || partial.length !== allowed.size) fail('Enter the placement quantity for each item in this stop.', 400);
  const quantities = new Map();
  for (const row of partial) {
    if (!row || !allowed.has(row.productId) || quantities.has(row.productId) || !Number.isSafeInteger(row.quantity) ||
        row.quantity < 0 || row.quantity > allowed.get(row.productId)) fail('A quantity exceeds what this move authorizes.', 400);
    quantities.set(row.productId, row.quantity);
  }
  if (![...quantities.values()].some(Boolean)) fail('Use Doesn’t fit when nothing was placed.', 400);
  return quantities;
}

async function placeStock(job, actor, body, session) {
  const step = job.steps[0];
  if (!step || id(step.destination.id) !== body.destinationId) fail('This stop changed. Check the latest move instructions.');
  if (body.quantities !== undefined) verified(body);
  const quantities = enteredQuantities(step, body.quantities);
  const placed = step.items.filter(item => quantities.get(id(item.productId)) > 0)
    .map(item => ({ ...item.toObject(), quantity: quantities.get(id(item.productId)) }));
  const complete = step.items.every(item => quantities.get(id(item.productId)) === item.quantity);
  const slots = await verifyClaims(job, [job.source.id, step.destination.id], session);
  const source = slots.get(id(job.source.id));
  const destination = slots.get(id(step.destination.id));
  if (source.label !== job.source.label || destination.label !== step.destination.label || !source.isActive || !destination.isActive ||
      source.store !== warehouse || destination.store !== warehouse) fail('A shelf changed. Ask an admin to verify the placement.');
  const reserved = await OrderAllocation.exists({ slot: { $in: [source._id, destination._id] }, $or: [{ status: 'Reserved' }, { status: null }] }).session(session);
  if (reserved || source.returnCapacityCbm > 0 || destination.returnCapacityCbm > 0) fail('An order or return now holds this stock. Ask an admin to verify the placement.');
  const items = await SlotItem.find({ slot: source._id, product: { $in: placed.map(item => item.productId) } }).session(session);
  const bySlotItem = new Map(items.map(item => [id(item), quantities.get(id(item.product))]));
  if (items.length !== placed.length || items.some(item => item.qty < bySlotItem.get(id(item)))) {
    fail('Source quantities changed. Ask an admin to verify the placement.');
  }
  const products = await Product.find({ _id: { $in: placed.map(item => item.productId) } }).select('cbm packingUnit').session(session).lean();
  if (placed.some(item => !products.some(product => id(product) === id(item.productId) && product.cbm === item.unitCbm && product.packingUnit === item.unit))) {
    fail('A product’s volume or packing unit changed. Ask an admin to verify the placement.');
  }
  await transferSlotStock({ source, destination, items, quantities: bySlotItem, actor: actor._id, session,
    maximumCbm: destination.cbm * fillCeiling, meta: { makeSpaceJob: job._id, attemptId: body.requestId } });
  job.placements.push({ destination: step.destination, items: placed, at: new Date(), actor: actor._id, attemptId: body.requestId });
  if (complete) {
    job.steps.shift();
    return;
  }
  job.fitFailures.push({ key: step.fitKey, at: new Date() });
  job.steps[0].items = step.items.filter(item => quantities.get(id(item.productId)) < item.quantity)
    .map(item => ({ ...item.toObject(), quantity: item.quantity - quantities.get(id(item.productId)) }));
  job.state = 'paused';
  await releaseSlots(job, session);
}

async function finishMove(job, body, session) {
  verified(body);
  if (job.steps.length || !job.placements.length) fail('Save all placements before confirming the source shelf.');
  const slots = await verifyClaims(job, [job.source.id], session);
  const source = slots.get(id(job.source.id));
  if (Math.abs(source.occupiedCbm ?? 0) > cbmEpsilon || await SlotItem.exists({ slot: source._id, qty: { $gt: 0 } }).session(session)) {
    fail('Stock is still recorded in the source. Report the difference for review.');
  }
  await Slot.updateOne({ _id: source._id, makeSpaceJob: job._id }, { $set: { occupiedCbm: 0, fillPercent: 0 } }, { session });
  await closeJob(job, session, 'freed');
}

async function changeActiveMove(job, worker, action, body, session) {
  if (action === 'report') {
    if (!['stock_differs', 'placement_wrong', 'uncertain'].includes(body.kind)) fail('Choose what happened.', 400);
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 600) : '';
    if (!note) fail('Describe what you found and where the stock is.', 400);
    const placementIndex = body.placementIndex;
    if (body.kind === 'placement_wrong' && (!Number.isSafeInteger(placementIndex) || !job.placements[placementIndex])) {
      fail('Choose the saved placement to report.', 400);
    }
    job.issue = { kind: body.kind, note, at: new Date(), previousState: job.state, placementIndex };
    job.state = 'issue';
    return;
  }
  if (!liveStates.includes(job.state)) fail('This move no longer accepts worker changes.');
  if (action === 'resume') {
    if (job.state !== 'paused') fail('This move is already active.');
    if (await SlotInspection.exists({ warehouse, worker: worker._id, state: 'checking' }).session(session)) {
      fail('Finish or pause your current slot inspection before resuming this move.');
    }
    if (await MakeSpaceJob.exists({ warehouse, worker: worker._id, _id: { $ne: job._id }, state: 'active' }).session(session)) {
      fail('Finish or pause your active move before resuming this one.');
    }
    if (job.steps.length) {
      const shelves = await readMoveShelves(session);
      const { route, reason } = await resumePlan(job, session, shelves);
      if (!route || route.token !== body.token) fail(reason || 'The route changed. Review the current route before lifting stock.');
      await claimRoute(job, route, shelves, session);
    } else await verifyClaims(job, [job.source.id], session);
    job.state = 'active';
  } else if (action === 'pause' || action === 'does_not_fit') {
    if (job.state !== 'active') fail('This move is already paused.');
    verified(body);
    if (action === 'does_not_fit') {
      if (!job.steps[0]) fail('The current step is the final shelf check.');
      job.fitFailures.push({ key: job.steps[0].fitKey, at: new Date() });
    }
    job.state = 'paused';
    await releaseSlots(job, session, !job.steps.length);
  } else if (action === 'close') {
    verified(body);
    if (!job.steps.length && job.placements.length) fail('Confirm the source shelf is empty or report a stock difference.');
    const hasStock = await SlotItem.exists({ slot: job.source.id, qty: { $gt: 0 } }).session(session);
    await closeJob(job, session, !hasStock ? 'source_changed' : job.placements.length ? 'slot_still_occupied' : 'no_stock_moved');
  } else if (action === 'place' && job.state === 'active') await placeStock(job, worker, body, session);
  else if (action === 'finish' && job.state === 'active') await finishMove(job, body, session);
  else fail('Choose an available action for this move.', 400);
}

async function resolveMove(job, actor, body, session) {
  verified(body);
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 600) : '';
  if (!note) fail('Describe what you physically verified before resolving the move.', 400);
  if (!['issue', 'active', 'paused'].includes(job.state)) fail('This move is already closed.');
  if (['record_placement', 'close', 'correct_location', 'correct_count'].includes(body.outcome) &&
    body.recordedStockMatches !== true) {
    fail('Confirm the remaining stock matches its recorded locations and quantities before releasing the move.', 400);
  }
  let correction;
  if (body.outcome === 'record_placement') {
    if (!Array.isArray(body.quantities)) fail('Enter how much of each SKU actually reached the destination.', 400);
    await placeStock(job, actor, body, session);
    job.state = 'paused';
    await releaseSlots(job, session, !job.steps.length);
  } else if (body.outcome === 'finish') {
    await finishMove(job, body, session);
  } else if (body.outcome === 'close') {
    const historical = terminalStates.includes(job.issue?.previousState);
    if (historical) job.state = job.issue.previousState;
    else await closeJob(job, session, 'admin_reconciled');
  } else if (body.outcome === 'correct_location' || body.outcome === 'correct_count') {
    if (job.state !== 'issue') fail('Open the reported stock issue before making a correction.');
    if (body.outcome === 'correct_count' && job.issue?.kind !== 'stock_differs') {
      fail('Use the placement recovery for stock that changed shelves. Count corrections are for verified stock differences.');
    }
    correction = await correctMoveStock(job, actor, body, note, session);
    if (job.issue?.previousState === 'freed' && id(correction.to?.id) !== id(job.source.id)) job.state = 'freed';
    else await closeJob(job, session, 'admin_reconciled');
  } else fail('Choose a resolution for the move.', 400);
  job.resolutions.push({ kind: body.outcome, note, actor: actor._id, at: new Date(), ...correction });
  job.issue = undefined;
}

async function correctMoveStock(job, actor, body, note, session) {
  const productId = requireId(body.productId);
  const recorded = job.originalSteps.some(step => step.items.some(item => id(item.productId) === productId)) ||
    job.placements.some(placement => placement.items.some(item => id(item.productId) === productId));
  if (!recorded) fail('Choose a SKU from this move.', 400);
  const slotLabel = typeof body.slotLabel === 'string' ? body.slotLabel.trim().toUpperCase().slice(0, 40) : '';
  const target = await Slot.findOne({ ...shelfFilter, label: slotLabel }).session(session);
  if (!target) fail('Enter the printed label of an active AE1 shelf.', 400);
  const location = slot => ({ id: slot._id, label: slot.label });
  const moveLocation = body.outcome === 'correct_location';
  const receipt = moveLocation ? job.placements[job.issue.placementIndex] : null;
  const touched = [job.source.id, ...job.originalSteps.map(step => step.destination.id), ...job.placements.map(step => step.destination.id)];
  if (moveLocation && (!receipt || !receipt.items.some(item => id(item.productId) === productId && item.quantity >= body.quantity) ||
    !Number.isSafeInteger(body.quantity) || body.quantity <= 0 || id(target) === id(receipt.destination.id))) {
    fail('Enter a positive quantity from this receipt and a different physical destination.', 400);
  }
  if (!moveLocation && (!touched.some(slot => id(slot) === id(target)) || !Number.isSafeInteger(body.quantity) || body.quantity < 0)) {
    fail('Enter the actual count at a shelf involved in this move.', 400);
  }
  const slots = [target._id, ...(receipt ? [receipt.destination.id] : [])];
  await lockSlotWrites(slots, session, job._id);
  const changeProduct = await Product.findOneAndUpdate({ _id: productId }, { $inc: { inventoryRevision: 1 } },
    { new: true, session, timestamps: false }).select('cbm');
  if (!changeProduct?.cbm || !Number.isFinite(changeProduct.cbm) || changeProduct.cbm <= 0) fail('Review the recorded SKU volume first.');
  if (await OrderAllocation.exists({ slot: { $in: slots }, product: productId, $or: [{ status: 'Reserved' }, { status: null }] }).session(session)) {
    fail('This stock has since been reserved or collected. Reconcile the affected order before correcting the location.');
  }
  if (await Slot.exists({ _id: { $in: slots }, returnCapacityCbm: { $gt: 0 } }).session(session)) {
    fail('This shelf has space held for a return. Resolve that return before correcting its stock.');
  }
  const meta = { makeSpaceJob: job._id, attemptId: body.requestId, correction: true, correctsAttempt: receipt?.attemptId };
  if (moveLocation) {
    const source = await Slot.findById(receipt.destination.id).session(session);
    if (source.store !== warehouse || source.label !== receipt.destination.label || !source.isActive) {
      fail('The recorded shelf changed. Verify the current stock locations before correcting this move.');
    }
    const row = await SlotItem.findOne({ slot: source._id, product: productId }).session(session);
    if (!row || row.qty < body.quantity) fail('The recorded shelf no longer has this quantity. Verify later stock movements first.');
    await transferSlotStock({ source, destination: target, items: [row], quantities: new Map([[id(row), body.quantity]]),
      actor: actor._id, session, meta });
    return { productId, quantity: body.quantity, from: location(source), to: location(target) };
  }
  const row = await SlotItem.findOne({ slot: target._id, product: productId }).session(session);
  const previous = row?.qty || 0;
  const oldVolume = row?.cbm || 0;
  const delta = body.quantity - previous;
  if (!delta) fail('This shelf already has the recorded count you entered.', 400);
  let nextVolume = 0;
  if (body.quantity > 0) {
    const stock = row || new SlotItem({ slot: target._id, product: productId });
    stock.qty = body.quantity;
    await stock.save({ session });
    nextVolume = stock.cbm;
    if (!Number.isFinite(nextVolume)) fail('The corrected volume exceeds the supported inventory range.', 400);
  } else await row.deleteOne({ session });
  await applySlotOccupancyDelta(target._id, nextVolume - oldVolume, session);
  await logInventoryMovement({ type: delta > 0 ? 'ADJUST_IN' : 'ADJUST_OUT', product: productId, slot: target._id,
    qty: Math.abs(delta), actor: actor._id, note, meta: { ...meta, previousQty: previous, actualQty: body.quantity } }, session);
  return { productId, quantity: body.quantity, to: location(target) };
}

export async function updateMove(actor, key, body) {
  const requestId = requireKey(body.requestId);
  if (!Number.isSafeInteger(body.version) || body.version < 0) fail('Reload the move before saving.', 400);
  const adminAction = body.action === 'resolve';
  return transaction(async session => {
    const current = await lockStaff(actor, session, adminAction);
    const job = await readJob(adminAction ? current : { _id: current._id }, key, session);
    const signature = tokenFor(body);
    const prior = job.attempts.find(attempt => attempt.key === requestId);
    if (prior) {
      if (prior.signature !== signature) fail('This request was already used to save different progress.');
      return view(job);
    }
    if (job.version !== body.version) fail('This move changed. Reload the latest saved progress.');
    if (adminAction) await resolveMove(job, current, body, session);
    else {
      if (job.state === 'issue') fail('An admin is reviewing this move.');
      await changeActiveMove(job, current, body.action, body, session);
    }
    job.attempts.push({ key: requestId, action: body.action, signature });
    job.version += 1;
    await job.save({ session });
    return view(job);
  });
}

export async function moveHistory(actor) {
  const rows = await MakeSpaceJob.find({ worker: actor._id, warehouse, 'placements.0': { $exists: true }, state: { $in: terminalStates } })
    .sort({ closedAt: -1 }).limit(20).lean();
  return rows.map(view);
}

export async function adminMoves(query) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(query.day || '') && Number.isFinite(+startOfDay(query.day)) ? query.day : dayKey();
  const result = terminalStates.includes(query.result) ? query.result : { $in: terminalStates };
  const filter = { warehouse, state: result, closedAt: { $gte: startOfDay(day), $lt: dayEnd(day) } };
  if (mongoose.isObjectIdOrHexString(query.worker)) filter.worker = query.worker;
  const term = typeof query.q === 'string' ? query.q.trim().slice(0, 60) : '';
  if (term) {
    const match = new RegExp(term.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i');
    filter.$or = [{ 'source.label': match }, { 'placements.destination.label': match }, { 'placements.items.sku': match }, { 'originalSteps.items.sku': match }];
  }
  const [open, issues, history, checks, workers, slotsFreedToday] = await Promise.all([
    MakeSpaceJob.find({ warehouse, state: { $in: liveStates } }).sort({ updatedAt: 1 }).limit(100).lean(),
    MakeSpaceJob.find({ warehouse, state: 'issue' }).sort({ updatedAt: 1 }).limit(100).lean(),
    MakeSpaceJob.find(filter).sort({ closedAt: -1 }).limit(100).lean(),
    MakeSpaceCheck.find({ warehouse, day: dayKey(), checkedAt: { $exists: true } }).select('worker workerName checkedAt suggestions').lean(),
    User.find({ isWorker: true }).select('name').sort({ name: 1 }).lean(),
    MakeSpaceJob.countDocuments({ warehouse, state: 'freed', closedAt: { $gte: startOfDay(), $lt: dayEnd(dayKey()) } }),
  ]);
  const empty = await Slot.aggregate([
    { $match: { ...shelfFilter, cbm: { $gt: 0 }, makeSpaceJob: null, slotInspection: null, returnCapacityCbm: { $in: [0, null] },
      $or: [{ occupiedCbm: null }, { occupiedCbm: { $gte: 0, $lte: cbmEpsilon } }] } },
    { $lookup: { from: SlotItem.collection.name, localField: '_id', foreignField: 'slot', as: 'stock' } },
    { $match: { stock: { $not: { $elemMatch: { qty: { $gt: 0 } } } } } }, { $count: 'slots' },
  ]);
  const staleAt = Date.now() - 30 * 60 * 1000;
  const unattended = open.filter(job => job.claimedSlots.length && +job.updatedAt < staleAt);
  const reported = [...issues.map(view), ...unattended.map(job => ({ ...view(job), issue: {
    kind: 'unattended', note: 'This move still holds shelf space. Verify the last placement before releasing it.',
  } }))];
  return { enabled: makeSpaceEnabled(), open: open.filter(job => !unattended.includes(job)).map(view), issues: reported, history: history.map(view), checks,
    workers, day, emptyNow: empty[0]?.slots || 0, slotsFreedToday };
}
