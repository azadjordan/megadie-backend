import { organizationLimit } from './ribbonStorage.js';
import { organizePair, pairFitKey, planOrganization } from './organizeStockPlanner.js';
import { inspectionProgress, beginMoveCheck, changeMoveCheck } from './slotInspection.js';
import { currentPair, pairIds, processCheck, recheckPair, rememberPair, verifiedResult, verifyPlan } from './organizeStock.js';
import mongoose from 'mongoose';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import Product from '../models/productModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import User from '../models/userModel.js';
import { InventoryDay, MakeSpaceJob, MakeSpaceCheck } from '../models/makeSpaceJobModel.js';
import SlotInspection from '../models/slotInspectionModel.js';
import { transaction } from './orderReservations.js';
import { recentCount, invalidateCounts, lockSlotWrites, ReservationError } from './slotWriteGuard.js';
import { availableShelf, fillCeiling, findMoveRoutes, readBlockedShelfIds, readMoveShelves, shelfFilter, tokenFor, warehouse } from './makeSpacePlanner.js';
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
    sourceCountAt: data.sourceCountAt, destinationCountAt: data.destinationCountAt,
    staged: data.staged, sourceResult: data.sourceResult, destinationResult: data.destinationResult,
    reconcileOnly: data.reconcileOnly, phase: data.phase, inspection: data.inspection,
    ...(data.phase && data.state === 'active' ? { sourceBefore: data.sourceBefore, destinationBefore: data.destinationBefore } : {}),
    grouped: data.grouped, partial: data.partial, version: data.version, steps: data.steps, originalSteps: data.originalSteps, placements: data.placements,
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

const reserve = { low: 15, comfortable: 20 };
export function movementTarget(empty, total) {
  if (!total) return 0;
  return empty * 100 < total * reserve.low ? 2 : empty * 100 < total * reserve.comfortable ? 1 : 0;
}

async function dailyProgress(shelves, day, jobs) {
  const key = { _id: warehouse + ':' + day };
  let snapshot = await InventoryDay.findById(key._id).lean();
  if (!snapshot) {
    const total = shelves.length;
    const empty = shelves.filter(slot => !slot.items.length && availableShelf(slot)).length;
    const target = movementTarget(empty, total);
    if (!total) return { target, completed: 0 };
    snapshot = await InventoryDay.findOneAndUpdate(key,
      { $setOnInsert: { warehouse, day, total, empty, target } }, { upsert: true, new: true }).lean();
  }
  const start = startOfDay(day), end = dayEnd(day);
  const completed = jobs.filter(job => job.closedAt >= start && job.closedAt < end &&
    (job.state === 'freed' || (job.state === 'closed' && job.grouped > 0 &&
      ['grouped', 'partial', 'admin_reconciled'].includes(job.closedReason)))).length;
  return { target: snapshot.target, completed };
}

async function recentJobs() {
  return MakeSpaceJob.find({ warehouse, state: { $in: terminalStates },
    closedAt: { $gte: new Date(Date.now() - 7 * 86400000) }, 'placements.0': { $exists: true } })
    .select('closedAt state closedReason grouped placements.destination.id placements.items.productId').lean();
}

export async function makeSpaceOverview(actor, includeProgress = true) {
  const enabled = actor.isWorker && makeSpaceEnabled();
  const day = dayKey();
  const [active, check] = await Promise.all([
    MakeSpaceJob.findOne({ warehouse, worker: actor._id, state: { $in: liveStates } }).sort({ updatedAt: -1 }).lean(),
    MakeSpaceCheck.findOne({ warehouse, worker: actor._id, day }).select('checkedAt suggestions skipped').lean(),
  ]);
  const issue = active ? null : await MakeSpaceJob.findOne({ warehouse, worker: actor._id, state: 'issue' }).sort({ updatedAt: -1 }).lean();
  const [shelves, jobs] = enabled ? await Promise.all([readMoveShelves(null, { organize: true }), recentJobs()]) : [];
  const [inspections, progress, suggestions] = await Promise.all([
    enabled && includeProgress ? inspectionProgress(shelves, day) : null,
    enabled && includeProgress ? dailyProgress(shelves, day, jobs) : null,
    enabled && !active ? readSuggestions(check?.skipped, shelves, jobs) : { level: null, routes: [], dismissedAll: false },
  ]);
  return {
    workflow: 'organize', enabled, active: active || issue ? view(active || issue) : null, day,
    check: check?.checkedAt ? { checkedAt: check.checkedAt, suggestions: check.suggestions } : null,
    ...(includeProgress ? { progress, inspections } : {}), ...suggestions,
  };
}

async function saveCheck(actor, day, suggested) {
  return MakeSpaceCheck.findOneAndUpdate({ warehouse, worker: actor._id, day },
    { $set: { checkedAt: new Date(), suggestions: suggested, workerName: actor.name } },
    { upsert: true, new: true }).select('checkedAt suggestions').lean();
}

async function readSuggestions(skipped = [], shelves, jobs) {
  const [stock, history, failedKeys] = await Promise.all([
    shelves ?? readMoveShelves(null, { organize: true }), jobs ?? recentJobs(), previousFailedKeys(),
  ]);
  const recent = new Set();
  for (const job of history) {
    if (job.closedReason === 'restored') continue;
    for (const placement of job.placements) {
      for (const item of placement.items) recent.add(id(placement.destination.id) + ':' + id(item.productId));
    }
  }
  return planOrganization(stock, { failedKeys, skipped: skipped.map(id), recent });
}

export async function checkMoves(actor) {
  if (!actor.isWorker || !makeSpaceEnabled()) fail('New Organize Stock tasks are currently paused.', 403);
  const day = dayKey();
  const previous = await MakeSpaceCheck.findOne({ warehouse, worker: actor._id, day }).select('checkedAt suggestions skipped').lean();
  const suggestions = await readSuggestions(previous?.skipped);
  const check = previous?.checkedAt
    ? { checkedAt: previous.checkedAt, suggestions: previous.suggestions }
    : await saveCheck(actor, day, suggestions.routes.length > 0);
  return { ...suggestions, check };
}

export async function setSourceSkipped(actor, sourceId, skipped, requestDay) {
  if (!actor.isWorker || !makeSpaceEnabled()) fail('New Organize Stock tasks are currently paused.', 403);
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
      if (existing.startToken !== body.token || id(existing.source.id) !== sourceId ||
        (existing.phase && (body.workflow !== 'organize' || id(existing.originalSteps[0].destination.id) !== body.destinationId))) fail('This start request was used for a different move.');
      return view(existing);
    }
    if (!makeSpaceEnabled()) fail('New Organize Stock tasks are currently paused.', 403);
    if (await SlotInspection.exists({ warehouse, worker: current._id, state: 'checking' }).session(session)) {
      fail('Finish or pause your current slot inspection before starting a move.');
    }
    if (await MakeSpaceJob.exists({ warehouse, worker: current._id, state: { $in: liveStates } }).session(session)) {
      fail('Resume or close your current move before starting another.');
    }
    if (body.workflow !== 'organize') fail('Reload Organize Stock to check both shelves before starting.');
    const destinationId = requireId(body.destinationId);
    const check = await MakeSpaceCheck.findOne({ warehouse, worker: current._id, day: dayKey() })
      .select('skipped').session(session).lean();
    if (check?.skipped.some(key => [sourceId, destinationId].includes(id(key)))) fail('This move was hidden for today.');
    const shelves = await readMoveShelves(session, { organize: true, slotIds: [sourceId, destinationId] });
    const route = organizePair(shelves, sourceId, destinationId, { failedKeys: await previousFailedKeys(session) });
    if (!route || route.token !== reviewedToken) fail('This move changed. Refresh and review the current suggestion.');
    const job = new MakeSpaceJob({ warehouse, worker: current._id, workerName: current.name,
      staged: body.checkVersion === 2, source: route.source, startKey: key, startToken: route.token, originalSteps: route.steps });
    rememberPair(job, { route, source: shelves.find(s => id(s) === sourceId), target: shelves.find(s => id(s) === destinationId) });
    await beginMoveCheck(job, session, true);
    if (job.phase === 'ready') await claimRoute(job, route, shelves, session);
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
  if (job.phase && job.inspection) {
    const check = await SlotInspection.findOne({ _id: job.inspection, worker: job.worker }).select('shelves state version').lean();
    if (actor.isAdmin && check && job.sourceInspection && id(job.sourceInspection) !== id(job.inspection)) {
      const source = await SlotInspection.findById(job.sourceInspection).select('shelves').lean();
      if (source) {
        const saved = source.shelves.filter(s => !check.shelves.some(row => id(row.slotId) === id(s.slotId)));
        check.shelves.unshift(...saved.map(s => ({ ...s, completedSeparately: true })));
      }
    }
    const detail = actor.isAdmin || (job.state === 'active' && job.phase === 'checking');
    return { ...view(job), check: check && (detail ? { id: id(check), ...check } :
      { state: check.state, count: check.shelves.length }) };
  }
  const next = !job.phase && job.state === 'paused' && job.steps.length ? await resumePlan(job) : null;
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
  if (job.phase) job.phase = 'done';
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
  if (job.phase) {
    if (job.phase !== 'moving' || job.placements.length) fail('Review the checked shelves before placing stock.');
    await verifyPlan(job, session);
  }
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
    maximumCbm: job.phase ? organizationLimit(destination.cbm) : destination.cbm * fillCeiling, meta: { makeSpaceJob: job._id, attemptId: body.requestId } });
  job.placements.push({ destination: step.destination, items: placed, at: new Date(), actor: actor._id, attemptId: body.requestId });
  if (job.phase) {
    if (!complete) await invalidateCounts(pairIds(job), session);
    job.partial = !complete;
    job.phase = 'verify';
    if (job.staged) await verifiedResult(job, session);
    if (!complete) {
      job.fitFailures.push({ key: step.fitKey, at: new Date() });
      // Suppress the failed pair at its actual post-transfer counts too.
      const { source: from, target: to } = await currentPair(job, session);
      if (from && to) job.fitFailures.push({ key: pairFitKey(from, to), at: new Date() });
    }
    job.steps = [];
    return;
  }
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
  if (!(job.staged && !job.partial && body.action === 'finish')) verified(body);
  if (job.steps.length || !job.placements.length) fail('Save all placements before confirming the source shelf.');
  if (job.phase) {
    if (job.phase !== 'verify') fail('Confirm the placement first.');
    await verifyClaims(job, pairIds(job), session);
    const result = await verifiedResult(job, session);
    job.grouped = result.grouped;
    if (result.freed) {
      await Slot.updateOne({ _id: job.source.id, makeSpaceJob: job._id },
        { $set: { occupiedCbm: 0, fillPercent: 0 } }, { session });
    }
    return closeJob(job, session, result.freed ? 'freed' : job.partial ? 'partial' : 'grouped');
  }
  const slots = await verifyClaims(job, [job.source.id], session);
  const source = slots.get(id(job.source.id));
  if (Math.abs(source.occupiedCbm ?? 0) > cbmEpsilon || await SlotItem.exists({ slot: source._id, qty: { $gt: 0 } }).session(session)) {
    fail('Stock is still recorded in the source. Report the difference for review.');
  }
  await Slot.updateOne({ _id: source._id, makeSpaceJob: job._id }, { $set: { occupiedCbm: 0, fillPercent: 0 } }, { session });
  await closeJob(job, session, 'freed');
}

async function organizeAction(job, worker, action, body, session) {
  if (job.state === 'paused') {
    if (action === 'close') {
      verified(body);
      return closeJob(job, session, 'no_stock_moved');
    }
    if (action !== 'resume') fail('Resume the task before checking stock.');
    if (await SlotInspection.exists({ worker: worker._id, warehouse, state: 'checking' }).session(session)) {
      fail('Finish or pause your other inspection first.');
    }
    const resumed = await recheckPair(job, session, await previousFailedKeys(session), claimRoute);
    if (!resumed) fail('This pair is no longer available. Finish any pending checks or close the task.');
    return;
  }
  if (job.phase === 'checking') return processCheck(job, body, session, { claimRoute, closeJob, previousFailedKeys });
  if (action === 'recheck' && ['ready', 'moving'].includes(job.phase)) {
    verified(body);
    await verifyClaims(job, pairIds(job), session);
    await releaseSlots(job, session);
    await beginMoveCheck(job, session);
    return;
  }
  if (job.phase === 'ready' && action === 'begin') {
    if (!job.staged) verified(body);
    await verifyClaims(job, pairIds(job), session);
    const pair = await verifyPlan(job, session);
    if (job.sourceCountAt || job.destinationCountAt) {
      const slots = await Slot.find({ _id: { $in: pairIds(job) } }).select('+trustedCountAt').session(session).lean();
      const expired = [job.sourceCountAt, job.destinationCountAt].some((at, i) => at &&
        (!recentCount(at) || +slots.find(s => id(s) === pairIds(job)[i])?.trustedCountAt !== +at));
      if (expired) {
        await releaseSlots(job, session);
        await beginMoveCheck(job, session, true);
        if (job.phase === 'ready') await claimRoute(job, pair.route, pair.shelves, session);
        return;
      }
    }
    job.phase = 'moving';
    return;
  }
  if (job.phase === 'verify') {
    if (action === 'finish') return finishMove(job, body, session);
    if (action === 'restore') {
      // Only the original receipt may be undone, once, before either hold
      // is released. No free choice of product, quantity or destination.
      verified(body);
      const slots = await verifyClaims(job, pairIds(job), session);
      await verifiedResult(job, session);
      const [from, to] = pairIds(job);
      const receipt = job.placements[0];
      const quantities = new Map(receipt.items.map(item => [id(item.productId), item.quantity]));
      const rows = await SlotItem.find({ slot: to, product: { $in: [...quantities.keys()] } }).session(session);
      if (rows.length !== quantities.size) fail('Check the recorded placement first.');
      await transferSlotStock({ source: slots.get(to), destination: slots.get(from), actor: worker._id, items: rows,
        quantities: new Map(rows.map(row => [id(row), quantities.get(id(row.product))])), session,
        meta: { makeSpaceJob: job._id, attemptId: body.requestId, correction: true, correctsAttempt: receipt.attemptId } });
      for (const item of receipt.items) job.resolutions.push({ kind: 'restore', productId: item.productId,
        from: receipt.destination, to: job.source, quantity: item.quantity, at: new Date(), actor: worker._id,
        note: 'Worker confirmed the original shelf counts and returned the placement.' });
      return closeJob(job, session, 'restored');
    }
    fail('Verify the saved placement before leaving this task.');
  }
  if (job.phase === 'moving' && action === 'place') return placeStock(job, worker, body, session);
  if (['ready', 'moving'].includes(job.phase) && ['pause', 'does_not_fit', 'close'].includes(action)) {
    verified(body);
    if (action === 'pause') {
      job.state = 'paused';
      return releaseSlots(job, session);
    }
    if (action === 'does_not_fit') job.fitFailures.push({ key: job.steps[0].fitKey, at: new Date() });
    return closeJob(job, session, 'no_stock_moved');
  }
  fail('Review the current task before continuing.');
}

async function changeActiveMove(job, worker, action, body, session) {
  if (job.phase && action === 'report' && job.state === 'paused') fail('Resume this task before reporting a new issue.');
  if (job.phase && (action !== 'report' || job.phase === 'checking') && liveStates.includes(job.state)) {
    return organizeAction(job, worker, action, body, session);
  }
  if (action === 'report') {
    if (job.phase && (job.closedReason === 'restored' || (job.phase === 'done' && !job.placements.length))) {
      fail('This task has no outstanding placement.');
    }
    if (!['stock_differs', 'placement_wrong', 'uncertain'].includes(body.kind)) fail('Choose what happened.', 400);
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 600) : '';
    if (!note) fail('Describe what you found and where the stock is.', 400);
    const placementIndex = body.placementIndex;
    if (body.kind === 'placement_wrong' && (!Number.isSafeInteger(placementIndex) || !job.placements[placementIndex])) {
      fail('Choose the saved placement to report.', 400);
    }
    job.issue = { kind: body.kind, note, at: new Date(), previousState: job.state, placementIndex };
    await invalidateCounts([job.source.id, ...job.originalSteps.map(s => s.destination.id),
      ...job.placements.map(p => p.destination.id)], session);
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
  if (job.phase === 'checking' && job.state !== 'paused') {
    if (body.outcome !== 'close') fail('No stock has moved. Close or finish the inspection first.');
    await changeMoveCheck(job, { action: 'close' }, session);
  }
  let correction;
  if (body.outcome === 'record_placement') {
    if (!Array.isArray(body.quantities)) fail('Enter how much of each SKU actually reached the destination.', 400);
    await placeStock(job, actor, body, session);
    if (job.phase) await finishMove(job, body, session);
    else {
      job.state = 'paused';
      await releaseSlots(job, session, !job.steps.length);
    }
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
    // Only withdraw consolidation credit for the product under correction.
    if (job.grouped) {
      const key = id(correction.productId);
      const original = job.sourceBefore.find(row => id(row.productId) === key);
      const wasGrouped = original && job.destinationBefore.some(row => id(row.productId) === key) &&
        job.placements[0].items.some(row => id(row.productId) === key && row.quantity === original.quantity);
      if (wasGrouped && !job.resolutions.some(row => id(row.productId) === key)) job.grouped--;
    }
    if (job.issue?.previousState === 'freed' && id(correction.to?.id) !== id(job.source.id)) job.state = 'freed';
    else {
      const previousClose = job.closedAt;
      await closeJob(job, session, 'admin_reconciled');
      if (previousClose) job.closedAt = previousClose;
    }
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
  if (moveLocation) {
    // New corrections reference their receipt. For legacy records with no
    // receipt key, conservatively count prior corrections from this shelf.
    const placed = receipt.items.find(item => id(item.productId) === productId).quantity;
    const corrected = job.resolutions.filter(row => row.kind === 'correct_location' && id(row.productId) === productId &&
      (row.correctsAttempt ? row.correctsAttempt === receipt.attemptId : id(row.from?.id) === id(receipt.destination.id)))
      .reduce((sum, row) => sum + row.quantity, 0);
    if (corrected + body.quantity > placed) {
      fail('Only ' + (placed - corrected) + ' units remain to correct on this placement.', 400);
    }
  }
  if (!moveLocation && (!touched.some(slot => id(slot) === id(target)) || !Number.isSafeInteger(body.quantity) || body.quantity < 0)) {
    fail('Enter the actual count at a shelf involved in this move.', 400);
  }
  const slots = [target._id, ...(receipt ? [receipt.destination.id] : [])];
  await lockSlotWrites(slots, session, job._id);
  const changeProduct = await Product.findOneAndUpdate({ _id: productId }, { $inc: { inventoryRevision: 1 } },
    { new: true, session, timestamps: false }).select('cbm');
  if (!changeProduct?.cbm || !Number.isFinite(changeProduct.cbm) || changeProduct.cbm <= 0) fail('Review the recorded SKU volume first.');
  const blocked = await readBlockedShelfIds(slots, session);
  if (slots.some(slot => blocked.has(id(slot))) ||
    await Slot.exists({ _id: { $in: slots }, returnCapacityCbm: { $gt: 0 } }).session(session)) {
    fail('A shelf is in use for an order or return. Resolve it before correcting this placement.');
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
    return { productId, quantity: body.quantity, correctsAttempt: receipt.attemptId, from: location(source), to: location(target) };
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
  const [stats] = await MakeSpaceJob.aggregate([
    { $match: { warehouse, state: { $in: terminalStates }, grouped: { $gt: 0 },
      closedAt: { $gte: startOfDay(), $lt: dayEnd(dayKey()) } } },
    { $group: { _id: null, grouped: { $sum: '$grouped' } } },
  ]);
  const staleAt = Date.now() - 30 * 60 * 1000;
  const unattended = open.filter(job => (job.claimedSlots.length || (job.phase === 'checking' && job.state === 'active')) && +job.updatedAt < staleAt);
  const reported = [...issues.map(view), ...unattended.map(job => ({ ...view(job), issue: {
    kind: 'unattended', note: 'This move still holds shelf space. Verify the last placement before releasing it.',
  } }))];
  return { enabled: makeSpaceEnabled(), open: open.filter(job => !unattended.includes(job)).map(view), issues: reported, history: history.map(view), checks,
    workers, day, groupedToday: stats?.grouped ?? 0, emptyNow: empty[0]?.slots || 0, slotsFreedToday };
}

// Dashboard links only. Never send shelf contents or compute suggestions here.
export async function workerInventoryResume(worker) {
  const [move, inspection] = await Promise.all([
    MakeSpaceJob.findOne({ warehouse, worker, state: { $in: liveStates } })
      .select('state phase source.label steps.destination.label originalSteps.destination.label').sort({ updatedAt: -1 }).lean(),
    SlotInspection.findOne({ warehouse, worker, organizeJob: null, state: { $in: ['checking', 'pending'] } })
      .select('state shelves.label').sort({ state: 1, updatedAt: -1 }).lean(),
  ]);
  if (!move && !inspection) return undefined;
  return {
    move: move && { id: id(move), state: move.state, phase: move.phase, source: move.source.label,
      destination: (move.phase ? move.originalSteps[0] : move.steps[0])?.destination.label },
    inspection: inspection && { id: id(inspection), state: inspection.state, label: inspection.shelves[0]?.label },
  };
}
