import mongoose from 'mongoose';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import Product from '../models/productModel.js';
import User from '../models/userModel.js';
import SlotInspection from '../models/slotInspectionModel.js';
import { MakeSpaceJob } from '../models/makeSpaceJobModel.js';
import { transaction } from './orderReservations.js';
import { recentCount, invalidateCounts, lockSlotWrites, ReservationError, slotHeld } from './slotWriteGuard.js';
import { readBlockedShelfIds, shelfFilter, tokenFor, warehouse } from './makeSpacePlanner.js';
import { setSlotOccupancy } from './slotOccupancy.js';
import { logInventoryMovement } from './inventoryMovement.js';

const target = 8;
const openStates = ['checking', 'pending'];
const productFields = 'name sku size packingUnit images cbm color productType';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit' });
const id = value => String(value?._id ?? value ?? '');
const fail = (message, status = 409) => { throw new ReservationError(message, status); };
const validCount = value => Number.isSafeInteger(value) && value >= 0;

function workerOnly(actor) {
  if (!actor?.isWorker) fail('Worker access required.', 403);
}

function requireId(value) {
  if (!mongoose.isObjectIdOrHexString(value)) fail('Choose a valid slot or product.', 400);
  return id(value);
}

function requireKey(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{16,64}$/i.test(value)) fail('Reload the inspection and try again.', 400);
  return value;
}

function productItem(product, quantity) {
  return { productId: id(product), name: product.name, sku: product.sku, size: product.size,
    unit: product.packingUnit, image: product.images?.[0], quantity };
}

function view(inspection) {
  const data = inspection.toObject ? inspection.toObject() : inspection;
  return {
    id: id(data), workerName: data.workerName, version: data.version, state: data.state,
    shelves: data.shelves, identificationSlots: data.identificationSlots,
    completedAt: data.completedAt, lastAttempt: data.attempts?.at(-1)?.key,
  };
}

async function lockWorker(actor, session) {
  workerOnly(actor);
  const worker = await User.findOneAndUpdate({ _id: actor._id, isWorker: true },
    { $inc: { staffRevision: 1 } }, { new: true, session, timestamps: false }).select('name isWorker');
  if (!worker) fail('Sign in again. Your warehouse access changed.', 403);
  return worker;
}

async function checkWorkerAvailable(worker, session, exceptId) {
  if (await SlotInspection.exists({ warehouse, worker: worker._id, state: 'checking',
    ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).session(session)) {
    fail('Finish or pause your current inspection first.');
  }
  if (await MakeSpaceJob.exists({ warehouse, worker: worker._id, state: 'active' }).session(session)) {
    fail('Finish or pause your current Organize Stock task first.');
  }
}

async function readInspection(actor, key, session = null) {
  workerOnly(actor);
  const inspection = await SlotInspection.findOne({ _id: requireId(key), warehouse, worker: actor._id })
    .select('+attempts').session(session);
  if (!inspection) fail('This inspection is unavailable.', 404);
  return inspection;
}

async function shelfEligibility(ids, inspectionId, session) {
  const slots = await Slot.find({ ...shelfFilter, _id: { $in: ids } }).session(session).lean();
  if (slots.length !== new Set(ids.map(id)).size) fail('A shelf is no longer available.');
  const blocked = await readBlockedShelfIds(ids, session);
  for (const slot of slots) {
    if (blocked.has(id(slot)) || slot.returnCapacityCbm > 0) fail(slot.label + ' is in use for an order or return. Try again later.');
    if (slot.makeSpaceJob || (slot.slotInspection && id(slot.slotInspection) !== id(inspectionId))) {
      fail(slot.label + ' is already being checked or reorganized.');
    }
  }
  return slots;
}

async function snapshot(slot, session) {
  const rows = await SlotItem.find({ slot: slot._id }).populate('product', productFields)
    .sort({ product: 1 }).session(session).lean();
  if (rows.some(row => !validCount(row.qty) || (row.qty > 0 && !row.product?._id))) {
    fail(slot.label + ' contains an invalid stock record. The product must be identified before checking it.');
  }
  return { slotId: slot._id, label: slot.label,
    expected: rows.filter(row => row.qty > 0).map(row => productItem(row.product, row.qty)) };
}

async function claimShelves(inspection, ids, session) {
  await lockSlotWrites(ids, session, null, inspection._id);
  const slots = await shelfEligibility(ids, inspection._id, session);
  const rows = [];
  for (const slotId of ids) {
    rows.push(await snapshot(slots.find(slot => id(slot) === id(slotId)), session));
  }
  const products = [...new Set(rows.flatMap(shelf => shelf.expected.map(item => item.productId)))];
  await Product.updateMany({ _id: { $in: products } }, { $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
  await Slot.updateMany({ _id: { $in: ids } }, { $set: { slotInspection: inspection._id } }, { session, timestamps: false });
  inspection.heldSlots = [...new Set([...inspection.heldSlots.map(id), ...ids.map(id)])];
  return rows;
}

async function releaseShelves(inspection, keepIds, session) {
  const keep = new Set(keepIds.map(id));
  const release = inspection.heldSlots.filter(slotId => !keep.has(id(slotId)));
  await Slot.updateMany({ _id: { $in: release }, slotInspection: inspection._id },
    { $unset: { slotInspection: '' }, $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
  inspection.heldSlots = inspection.heldSlots.filter(slotId => keep.has(id(slotId)));
}

export async function startInspection(actor, body) {
  const slotId = requireId(body.slotId);
  const key = requireKey(body.requestId);
  return transaction(async session => {
    const worker = await lockWorker(actor, session);
    const existing = await SlotInspection.findOne({ worker: worker._id, startKey: key }).session(session);
    if (existing) {
      if (id(existing.startSlot || existing.shelves[0]?.slotId) !== slotId) fail('This request belongs to another inspection.');
      return view(existing);
    }
    await checkWorkerAvailable(worker, session);
    const inspection = new SlotInspection({ manualCounts: true, warehouse, worker: worker._id, workerName: worker.name, startKey: key, startSlot: slotId });
    inspection.shelves = await claimShelves(inspection, [slotId], session);
    await inspection.save({ session });
    return view(inspection);
  });
}

export async function getInspection(actor, key) {
  return view(await readInspection(actor, key));
}

// An omitted product is never treated as zero. Every recorded SKU must be
// represented explicitly, and newly found products must have a real catalog ID.
export function validateCountRows(expected, rows, { draft = false, manual = false } = {}) {
  if (!Array.isArray(rows)) fail('Enter the quantities you actually counted.', 400);
  const actual = new Map();
  for (const item of rows) {
    if (!item || !mongoose.isObjectIdOrHexString(item.productId) || !validCount(item.quantity) ||
        typeof item.sku !== 'string' || !item.sku || actual.has(id(item.productId))) {
      fail('Enter one valid whole number for each product.', 400);
    }
    actual.set(id(item.productId), item);
  }
  for (const item of expected) {
    if (draft && !actual.has(id(item.productId))) continue;
    if (!actual.has(id(item.productId))) fail('Enter zero for a missing product instead of omitting it.', 400);
    if (actual.get(id(item.productId)).sku !== item.sku) fail('A product changed. Review the current product details.');
  }
  if (manual) {
    const recorded = new Map(expected.map(row => [id(row.productId), row.quantity]));
    for (const [key, item] of actual) {
      if (!recorded.has(key) && item.quantity === 0) fail('Enter a positive count for the product you found.', 400);
      const required = item.quantity === recorded.get(key) ? 'match' : 'confirmed';
      if (item.decision !== required && (!draft || item.decision)) {
        if (draft && item.decision === 'different' && required === 'confirmed') continue;
        fail('Enter every count and confirm each difference. Refresh if your screen has changed.', 400);
      }
    }
  }
  return actual;
}

function countSheets(inspection, sheets, draft = false) {
  if (!Array.isArray(sheets) || sheets.length !== inspection.shelves.length) fail('Check all included slots before saving.', 400);
  const bySlot = new Map(sheets.map(sheet => [id(sheet?.slotId), sheet?.items]));
  if (bySlot.size !== inspection.shelves.length) fail('Check each slot only once.', 400);
  return inspection.shelves.map(shelf => ({ shelf, counts: validateCountRows(shelf.expected, bySlot.get(id(shelf.slotId)), { draft, manual: inspection.manualCounts }) }));
}

function snapshotCounts(items) {
  return items.map(item => [id(item.productId), item.sku, item.quantity]).sort((a, b) => a[0].localeCompare(b[0]));
}

async function actualProducts(sheets, session) {
  const ids = [...new Set(sheets.flatMap(({ counts }) => [...counts.keys()]))];
  await Product.updateMany({ _id: { $in: ids } }, { $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
  const products = await Product.find({ _id: { $in: ids } }).select(productFields).session(session).lean();
  const byId = new Map(products.map(product => [id(product), product]));
  for (const { counts } of sheets) {
    for (const [key, item] of counts) {
      const product = byId.get(key);
      if (!product || product.sku !== item.sku || !Number.isFinite(product.cbm) || product.cbm < 0 ||
          !Number.isFinite(product.cbm * item.quantity)) {
        fail('A product changed or is unavailable. Search for it again before saving.');
      }
    }
  }
  return byId;
}

async function saveCounts(inspection, worker, body, session) {
  const sheets = countSheets(inspection, body.sheets);
  const ids = inspection.shelves.map(shelf => shelf.slotId);
  await lockSlotWrites(ids, session, null, inspection._id);
  const slots = await shelfEligibility(ids, inspection._id, session);
  if (slots.some(slot => id(slot.slotInspection) !== id(inspection))) fail('The inspection no longer holds every slot. Reopen the check.');
  for (const { shelf } of sheets) {
    const current = await snapshot(slots.find(slot => id(slot) === id(shelf.slotId)), session);
    if (current.label !== shelf.label || tokenFor(snapshotCounts(current.expected)) !== tokenFor(snapshotCounts(shelf.expected))) {
      fail(shelf.label + ' changed. Pause and reopen the inspection to review the latest contents.');
    }
  }
  const products = await actualProducts(sheets, session);
  for (const { shelf, counts } of sheets) {
    const rows = await SlotItem.find({ slot: shelf.slotId }).session(session);
    const existing = new Map(rows.map(row => [id(row.product), row]));
    let occupied = 0;
    let correctionCount = 0;
    const actual = [];
    for (const [productId, item] of counts) {
      const product = products.get(productId);
      const previous = existing.get(productId);
      const previousQty = previous?.qty || 0;
      const quantity = item.quantity;
      const volume = quantity * product.cbm;
      if (quantity > 0) {
        const row = previous || new SlotItem({ slot: shelf.slotId, product: productId });
        if (quantity !== previousQty || row.cbm !== volume) {
          row.qty = quantity;
          await row.save({ session });
        }
        actual.push(productItem(product, quantity));
        occupied += volume;
      } else if (previous) await previous.deleteOne({ session });
      if (quantity !== previousQty) {
        correctionCount += 1;
        await logInventoryMovement({
          type: quantity > previousQty ? 'ADJUST_IN' : 'ADJUST_OUT',
          product: productId, slot: shelf.slotId, qty: Math.abs(quantity - previousQty),
          unitCbm: product.cbm, actor: worker._id, note: 'Physical slot inspection',
          meta: { correction: true, ...(inspection.organizeJob ? { makeSpaceJob: inspection.organizeJob } : {}), slotInspection: inspection._id, attemptId: body.requestId, previousQty, actualQty: quantity },
        }, session);
      }
    }
    for (const [productId, row] of existing) {
      if (!counts.has(productId) && row.qty === 0) await row.deleteOne({ session });
    }
    if (!Number.isFinite(occupied)) fail('The counted inventory volume is too large.', 400);
    const savedSlot = await setSlotOccupancy(shelf.slotId, occupied, session);
    shelf.overCapacity = occupied > savedSlot.cbm + 1e-8;
    shelf.actual = actual;
    shelf.correctionCount = correctionCount;
  }
  inspection.state = 'completed';
  inspection.completedAt = new Date();
  // Only a committed physical count establishes trust. Never renew it on a transfer.
  if (inspection.manualCounts) {
    for (const shelf of inspection.shelves) {
      await Slot.updateMany({ _id: { $in: [shelf.slotId] }, slotInspection: inspection._id },
        { $set: { trustedCountAt: shelf.observedAt || inspection.completedAt } }, { session, timestamps: false });
    }
  } else await invalidateCounts(ids, session);
  inspection.identificationSlots = [];
  await releaseShelves(inspection, [], session);
}

async function saveDrafts(inspection, input, session) {
  const marked = new Set();
  if (Array.isArray(input)) {
    const sheets = countSheets(inspection, input, true);
    const productIds = [...new Set(sheets.flatMap(({ counts }) => [...counts.keys()]))];
    const products = new Map((await Product.find({ _id: { $in: productIds } }).select(productFields).session(session).lean())
      .map(product => [id(product), product]));
    for (const { shelf, counts } of sheets) {
      const expected = new Map(shelf.expected.map(item => [id(item.productId), item.quantity]));
      if ([...counts].some(([key, item]) => item.quantity !== (expected.get(key) || 0))) marked.add(id(shelf.slotId));
      const draft = [];
      for (const [key, item] of counts) {
        const product = products.get(key);
        if (product?.sku === item.sku) draft.push({ ...productItem(product, item.quantity),
          ...(inspection.manualCounts && item.decision ? { decision: item.decision } : {}) });
        else {
          marked.add(id(shelf.slotId));
          const recorded = shelf.expected.find(row => id(row.productId) === key);
          if (recorded) draft.push({ ...recorded.toObject(), quantity: item.quantity });
        }
      }
      shelf.draft = draft;
    }
  }
  return marked;
}

async function pauseInspection(inspection, body, session) {
  const unidentified = Array.isArray(body.identificationSlots) ? body.identificationSlots.map(requireId) : [];
  const shelves = new Set(inspection.shelves.map(shelf => id(shelf.slotId)));
  if (unidentified.some(slotId => !shelves.has(slotId))) fail('Choose a slot in this inspection.', 400);
  const marked = await saveDrafts(inspection, body.sheets, session);
  for (const slotId of unidentified) marked.add(slotId);
  // Previously identified discrepancies stay protected until a completed check.
  for (const slotId of inspection.identificationSlots) marked.add(id(slotId));
  inspection.identificationSlots = [...marked];
  inspection.state = 'pending';
  await releaseShelves(inspection, [...marked], session);
  if (marked.size) {
    await invalidateCounts([...marked], session);
    inspection.shelves = inspection.shelves.filter(shelf => marked.has(id(shelf.slotId)));
  }
}

async function linkShelf(inspection, body, session) {
  const slotId = requireId(body.slotId);
  if (inspection.shelves.some(shelf => id(shelf.slotId) === slotId)) fail('That slot is already included.');
  const marked = await saveDrafts(inspection, body.sheets, session);
  inspection.identificationSlots = [...new Set([...inspection.identificationSlots.map(id), ...marked])];
  const [shelf] = await claimShelves(inspection, [slotId], session);
  inspection.shelves.push(shelf);
}

// Run inside the move transaction. Only the owning job can release these
// holds or hand them off to a placement. Older jobs check the destination first.
export async function beginMoveCheck(job, session, reuse = false) {
  const ids = [job.steps[0].destination.id, job.source.id];
  if (job.staged) {
    ids.reverse();
    job.sourceInspection = job.sourceResult = job.destinationResult = undefined;
    job.reconcileOnly = false;
    job.sourceCountAt = job.destinationCountAt = job.inspection = undefined;
    if (reuse) {
      const slots = await Slot.find({ _id: { $in: ids } }).select('+trustedCountAt').session(session).lean();
      const [from, to] = ids.map(key => slots.find(s => id(s) === id(key))?.trustedCountAt);
      if (recentCount(from)) {
        job.sourceCountAt = from;
        job.sourceResult = 'recent';
      }
      if (recentCount(to)) job.destinationCountAt = to;
      if (job.sourceCountAt && job.destinationCountAt) {
        job.destinationResult = 'recent';
        job.phase = 'ready';
        return;
      }
    } else if (job.phase === 'moving') {
      // Stock may already be in hand. Before moving, a voluntary recount
      // only overrides reuse for this attempt, leaving the original clock intact.
      await invalidateCounts(ids, session);
    }
  }
  const inspection = new SlotInspection({ manualCounts: true, warehouse, worker: job.worker, workerName: job.workerName,
    organizeJob: job._id, startKey: 'organize-' + job._id + '-' + job.version, startSlot: ids[0] });
  inspection.shelves = await claimShelves(inspection, ids, session);
  await inspection.save({ session });
  job.phase = 'checking';
  job.inspection = inspection._id;
}

export async function changeMoveCheck(job, body, session) {
  const inspection = await SlotInspection.findOne({ _id: job.inspection, worker: job.worker,
    organizeJob: job._id, state: 'checking' }).session(session);
  if (!inspection) fail('This check changed. Reload the current move.');
  if (job.staged) {
    await verifyHeldPair(job, inspection, session);
    if (body.action === 'recheck' && job.sourceResult === 'recent' && !inspection.identificationSlots.length) {
      job.sourceResult = job.sourceCountAt = undefined;
      return 'checking';
    }
    if (!['pause', 'close', 'add_slot'].includes(body.action)) fail('Save the current slot before continuing.');
    const input = stagedSheets(job, inspection, body.sheets, true);
    if (body.action === 'add_slot') {
      if (inspection.heldSlots.some(slot => id(slot) === body.slotId)) fail('That slot is already protected.');
      await linkShelf(inspection, { ...body, sheets: input }, session);
      inspection.identificationSlots = inspection.shelves.map(s => s.slotId);
    } else {
      const marked = await saveDrafts(inspection, input, session);
      if (marked.size || body.identificationSlots?.length) {
        inspection.identificationSlots = inspection.shelves.map(s => s.slotId);
      }
    }
    // The drafts are already stored. Preserve every linked shelf together.
    body = { action: 'pause' };
  }
  if (body.action === 'add_slot') {
    await linkShelf(inspection, body, session);
  } else if (body.action === 'complete' || body.action === 'destination_only') {
    if (body.action === 'destination_only') {
      if (inspection.shelves.length !== 2 || inspection.identificationSlots.length) fail('Finish the linked check before stopping.');
      if (inspection.manualCounts && (!Array.isArray(body.sheets?.[0]?.items) ||
          body.sheets[0].items.some(row => row?.decision !== 'match'))) {
        fail('Check both slots when the destination count differs.', 400);
      }
      inspection.shelves = [inspection.shelves[0]];
    }
    await saveCounts(inspection, { _id: job.worker }, body, session);
  } else if (['pause', 'close', 'does_not_fit'].includes(body.action)) {
    await pauseInspection(inspection, body, session);
    if (!inspection.identificationSlots.length) inspection.state = 'cancelled';
    // Follow-up counts continue through ordinary Check Slots, even if a new
    // movement is no longer possible. Preserve their link in movement history.
    if (inspection.state === 'pending') inspection.organizeJob = undefined;
  } else fail('Finish checking the slots before moving stock.');
  inspection.version += 1;
  await inspection.save({ session });
  return inspection.state;
}

export async function updateInspection(actor, key, body) {
  const requestId = requireKey(body.requestId);
  if (!validCount(body.version)) fail('Reload the inspection before saving.', 400);
  return transaction(async session => {
    const worker = await lockWorker(actor, session);
    const inspection = await readInspection(actor, key, session);
    const signature = tokenFor(body);
    const prior = inspection.attempts.find(attempt => attempt.key === requestId);
    if (prior) {
      if (prior.signature !== signature) fail('This request already saved different progress.');
      return view(inspection);
    }
    if (inspection.organizeJob && inspection.state === 'checking') fail('Continue this check in Organize Stock.');
    if (inspection.version !== body.version) fail('Inspection progress changed. Reload before continuing.');
    if (body.action === 'resume' && inspection.state === 'pending') {
      await checkWorkerAvailable(worker, session, inspection._id);
      const previous = new Map(inspection.shelves.map(shelf => [id(shelf.slotId), shelf]));
      const current = await claimShelves(inspection, inspection.shelves.map(shelf => shelf.slotId), session);
      inspection.shelves = current.map(shelf => {
        const old = previous.get(id(shelf.slotId));
        if (shelf.label === old.label && tokenFor(snapshotCounts(shelf.expected)) === tokenFor(snapshotCounts(old.expected))) {
          // A resumed check must be counted again, even if the slot looks unchanged.
          shelf.draft = old.draft.map(row => ({ ...row.toObject(), decision: undefined }));
        }
        return shelf;
      });
      inspection.state = 'checking';
    } else if (body.action === 'add_slot' && inspection.state === 'checking') {
      await linkShelf(inspection, body, session);
    } else if (body.action === 'complete' && inspection.state === 'checking') {
      await saveCounts(inspection, worker, body, session);
    } else if (body.action === 'pause' && inspection.state === 'checking') {
      await pauseInspection(inspection, body, session);
    } else if (body.action === 'cancel' && openStates.includes(inspection.state) && !inspection.identificationSlots.length) {
      inspection.state = 'cancelled';
      await releaseShelves(inspection, [], session);
    } else fail('Choose an available inspection action.', 400);
    inspection.version += 1;
    inspection.attempts.push({ key: requestId, signature });
    await inspection.save({ session });
    return view(inspection);
  });
}

function completedRows(inspections) {
  return inspections.flatMap(inspection => inspection.shelves.map(shelf => ({
    slotId: id(shelf.slotId), label: shelf.label, checkedAt: inspection.completedAt,
    workerName: inspection.workerName, correctionCount: shelf.correctionCount || 0,
  })));
}

function inspectionsForDay(day) {
  const start = new Date(day + 'T00:00:00+04:00');
  return SlotInspection.find({ warehouse, state: 'completed',
    completedAt: { $gte: start, $lt: new Date(+start + 86400000) } }).select('shelves.slotId').lean();
}

export async function inspectionProgress(shelves, day) {
  return { target, completed: countInspected(await inspectionsForDay(day), shelves) };
}

function countInspected(completed, shelves) {
  const valid = new Set(shelves.map(slot => id(slot)));
  return new Set(completedRows(completed).map(row => row.slotId).filter(key => valid.has(key))).size;
}

async function warehouseSummary(includeProgress = true) {
  const today = dayFormat.format(new Date());
  const [slots, latest, checkedToday, open, stockCounts] = await Promise.all([
    Slot.find(shelfFilter).sort({ unit: 1, position: 1 }).lean(),
    SlotInspection.aggregate([
      { $match: { warehouse, state: 'completed' } },
      { $project: { completedAt: 1, workerName: 1, 'shelves.slotId': 1, 'shelves.correctionCount': 1 } },
      { $unwind: '$shelves' },
      { $sort: { completedAt: -1, _id: -1 } },
      { $group: { _id: '$shelves.slotId', checkedAt: { $first: '$completedAt' },
        workerName: { $first: '$workerName' }, correctionCount: { $first: '$shelves.correctionCount' } } },
    ]),
    includeProgress ? inspectionsForDay(today) : [],
    SlotInspection.find({ warehouse, state: { $in: openStates } })
      .select('worker workerName state organizeJob shelves.slotId shelves.label identificationSlots').lean(),
    SlotItem.aggregate([{ $match: { qty: { $gt: 0 } } }, { $group: { _id: '$slot', products: { $sum: 1 } } }]),
  ]);
  const blocked = await readBlockedShelfIds(slots.map(slot => slot._id));
  const lastBySlot = new Map(latest.map(row => [id(row), row]));
  const productCounts = new Map(stockCounts.map(row => [id(row), row.products]));
  const pending = new Map(open.flatMap(job => job.shelves.map(shelf => [id(shelf.slotId), job])));
  const todayCount = countInspected(checkedToday, slots);
  const rows = slots.map(slot => {
    const last = lastBySlot.get(id(slot));
    const task = pending.get(id(slot));
    const unavailable = blocked.has(id(slot)) || slot.returnCapacityCbm > 0 || slotHeld(slot) || Boolean(task);
    return { id: id(slot), label: slot.label, checkedAt: last?.checkedAt || null,
      workerName: last?.workerName || null, correctionCount: last?.correctionCount || 0,
      products: productCounts.get(id(slot)) || 0, available: !unavailable,
      pending: task ? { state: task.state, workerName: task.workerName, needsIdentification: task.identificationSlots.some(key => id(key) === id(slot)) } : null };
  });
  return { todayCount, target, rows, open };
}

export async function inspectionOverview(actor, includeProgress = true) {
  workerOnly(actor);
  const summary = await warehouseSummary(includeProgress);
  const own = summary.open.filter(job => id(job.worker) === id(actor));
  const active = own.find(job => job.state === 'checking');
  // Workers only receive the last inspection date and availability of a shelf,
  // with their own unfinished tasks; detailed history is reserved for admins.
  const options = summary.rows.map(({ id, label, checkedAt, products, available }) => ({ id, label, checkedAt, products, available }))
    .sort((left, right) => Number(new Date(left.checkedAt || 0)) - Number(new Date(right.checkedAt || 0)) ||
      left.label.localeCompare(right.label, undefined, { numeric: true }));
  return { ...(includeProgress ? { target, todayCount: summary.todayCount } : {}), options,
    active: active ? { id: id(active), organizeJob: active.organizeJob, shelves: active.shelves } : null,
    pending: own.filter(job => job.state === 'pending').map(job => ({
      id: id(job), shelves: job.shelves, needsIdentification: job.identificationSlots.length > 0,
    })) };
}

// Workers can review their own completed checks without the admin count sheets.
export async function workerInspectionHistory(actor) {
  workerOnly(actor);
  const rows = await SlotInspection.find({ warehouse, worker: actor._id, state: 'completed' })
    .sort({ completedAt: -1, _id: -1 }).limit(20)
    .select('completedAt organizeJob shelves.label shelves.correctionCount').lean();
  return rows.map(row => ({
    id: id(row), completedAt: row.completedAt, duringMove: Boolean(row.organizeJob),
    labels: row.shelves.map(shelf => shelf.label),
    corrections: row.shelves.reduce((sum, shelf) => sum + (shelf.correctionCount || 0), 0),
  }));
}

export async function searchInspectionProducts(actor, key, rawTerm) {
  const inspection = await readInspection(actor, key);
  if (inspection.state !== 'checking') fail('Open the inspection before searching.');
  const term = typeof rawTerm === 'string' ? rawTerm.trim().slice(0, 100) : '';
  if (!term) return [];
  const matches = term.split(/\s+/).map(word => {
    const pattern = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    return { $or: [{ name: pattern }, { sku: pattern }, { color: pattern }, { catalogCode: pattern }] };
  });
  const products = await Product.find({ $and: matches }).select(productFields).sort({ name: 1 }).limit(20).lean();
  return products.map(product => productItem(product, 0));
}

export async function adminInspectionOverview() {
  const summary = await warehouseSummary();
  return { todayCount: summary.todayCount, target, rows: summary.rows,
    pendingCount: summary.rows.filter(row => row.pending?.state === 'pending').length,
    neverChecked: summary.rows.filter(row => !row.checkedAt).length };
}

export async function adminInspectionHistory(slotId, page) {
  requireId(slotId);
  const filter = { warehouse, 'shelves.slotId': slotId, state: 'completed' };
  const pageNumber = Math.max(1, Math.min(10000, Number.parseInt(page, 10) || 1));
  const [inspections, total] = await Promise.all([
    SlotInspection.find(filter).sort({ completedAt: -1 }).skip((pageNumber - 1) * 20).limit(20).lean(),
    SlotInspection.countDocuments(filter),
  ]);
  return { rows: inspections.map(inspection => ({
    id: id(inspection), workerName: inspection.workerName, completedAt: inspection.completedAt,
    ...inspection.shelves.find(shelf => id(shelf.slotId) === slotId),
  })), page: pageNumber, hasNext: pageNumber * 20 < total };
}

// The active sheet can be just the destination, but both shelves must still be ours.
async function verifyHeldPair(job, inspection, session) {
  const ids = [job.source.id, job.originalSteps[0].destination.id];
  if (inspection.heldSlots.length !== 2 || !ids.every(key => inspection.heldSlots.some(v => id(v) === id(key)))) {
    fail('Both slots must remain protected.');
  }
  await lockSlotWrites(ids, session, null, inspection._id);
  const slots = await shelfEligibility(ids, inspection._id, session);
  for (const slot of slots) {
    if (id(slot.slotInspection) !== id(inspection)) fail('The slot protection changed. Reopen the move.');
    const source = id(slot) === id(job.source.id);
    const saved = inspection.shelves.find(s => id(s.slotId) === id(slot));
    const expected = saved?.expected ?? (source && job.sourceInspection ? job.sourceBefore : null);
    const current = await snapshot(slot, session);
    if (!expected || slot.label !== (source ? job.source.label : job.originalSteps[0].destination.label) ||
        tokenFor(snapshotCounts(current.expected)) !== tokenFor(snapshotCounts(expected))) {
      fail('The saved slot contents changed. Review this move before continuing.');
    }
  }
}

function stagedSheets(job, inspection, input, optional = false) {
  if (optional && input === undefined) return;
  const slot = job.sourceResult ? job.originalSteps[0].destination : job.source;
  if (!Array.isArray(input) || input.length !== 1 || input[0]?.slotId !== id(slot.id)) {
    fail('Save only the current slot.', 400);
  }
  if (inspection.shelves.length === 1) return input;
  const [source, destination] = inspection.shelves;
  return job.sourceResult
    ? [{ slotId: source.slotId, items: source.draft }, input[0]]
    : [input[0], { slotId: destination.slotId, items: destination.draft }];
}

export async function saveMoveSlot(job, body, session) {
  const inspection = await SlotInspection.findOne({ _id: job.inspection, worker: job.worker,
    organizeJob: job._id, state: 'checking' }).session(session);
  if (!inspection) fail('Reload the current inspection.');
  await verifyHeldPair(job, inspection, session);
  const sheets = stagedSheets(job, inspection, body.sheets);
  const worker = { _id: job.worker };
  const items = body.sheets[0].items;
  if (!Array.isArray(items)) fail('Enter the counted products.', 400);
  const corrected = items.some(row => row?.decision === 'confirmed');
  if (job.sourceResult === 'recent') {
    const destination = inspection.shelves[1];
    validateCountRows(destination.expected, items, { manual: true });
    if (corrected || !recentCount(job.sourceCountAt)) {
      if (corrected) await invalidateCounts(inspection.heldSlots, session);
      // Keep the destination observation private until we can reconcile both.
      destination.observedAt = new Date();
      await saveDrafts(inspection, sheets, session);
      inspection.identificationSlots = inspection.heldSlots.slice();
      inspection.version++;
      await inspection.save({ session });
      job.sourceCountAt = job.sourceResult = undefined;
      job.destinationResult = 'pending';
      return;
    }
    inspection.shelves = [destination];
    await saveCounts(inspection, worker, body, session);
    job.destinationResult = 'checked';
    inspection.version++;
    await inspection.save({ session });
    return;
  }
  if (job.destinationResult === 'pending') {
    await saveCounts(inspection, worker, { ...body, sheets }, session);
    job.sourceResult = corrected ? 'corrected' : 'checked';
    job.destinationResult = inspection.shelves[1].correctionCount ? 'corrected' : 'checked';
    inspection.version++;
    await inspection.save({ session });
    return;
  }
  if (job.sourceResult) {
    await saveCounts(inspection, worker, { ...body, sheets }, session);
    job.destinationResult = corrected ? 'corrected' : 'checked';
    if (job.sourceResult === 'pending') job.sourceResult = 'corrected';
    inspection.version++;
    await inspection.save({ session });
    return;
  }

  const [source, destination] = inspection.shelves;
  const counts = validateCountRows(source.expected, sheets[0].items, { manual: true });
  const other = new Set(destination.expected.map(row => id(row.productId)));
  const before = new Map(source.expected.map(row => [id(row.productId), row.quantity]));
  const linked = [...counts].some(([key, row]) => row.decision === 'confirmed' &&
    (other.has(key) || row.quantity > (before.get(key) || 0)));
  if (corrected) await invalidateCounts(inspection.heldSlots, session);
  if (corrected || !recentCount(job.destinationCountAt)) job.destinationCountAt = undefined;
  job.sourceInspection = inspection._id;
  if (linked) {
    // A roll found here might still be recorded in the other slot. Persist
    // the observation, but never publish a one-sided increase to availability.
    source.observedAt = new Date();
    const products = await actualProducts([{ counts }], session);
    await saveDrafts(inspection, sheets, session);
    inspection.identificationSlots = inspection.heldSlots.slice();
    inspection.version++;
    await inspection.save({ session });
    job.sourceResult = 'pending';
    return [...counts].filter(([, row]) => row.quantity).map(([productId, row]) => {
      const product = products.get(productId);
      return { ...productItem(product, row.quantity), productId, color: product.color, unitCbm: product.cbm,
        invalid: product.productType !== 'Ribbon' || !product.packingUnit };
    });
  }

  // Commit the source and transfer both holds within this same transaction.
  inspection.shelves = [source];
  await saveCounts(inspection, worker, body, session);
  inspection.version++;
  await inspection.save({ session });
  job.sourceResult = corrected ? 'corrected' : 'checked';
  if (job.destinationCountAt) {
    job.destinationResult = 'recent';
    return;
  }
  const next = new SlotInspection({ manualCounts: true, warehouse, worker: job.worker, workerName: job.workerName,
    organizeJob: job._id, startKey: 'destination-' + job._id + '-' + job.version, startSlot: destination.slotId });
  const [baseline, target] = await claimShelves(next, [source.slotId, destination.slotId], session);
  next.shelves = [target];
  await next.save({ session });
  job.inspection = next._id;
  job.sourceBefore = baseline.expected;
}
