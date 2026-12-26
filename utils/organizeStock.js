import { beginMoveCheck, changeMoveCheck, saveMoveSlot } from './slotInspection.js';
import { organizePair } from './organizeStockPlanner.js';
import { readMoveShelves, tokenFor, availableShelf } from './makeSpacePlanner.js';
import { ReservationError } from './slotWriteGuard.js';

const id = value => String(value?._id ?? value);
const fail = message => { throw new ReservationError(message, 409); };

export function pairIds(job) {
  return [id(job.source.id), id(job.originalSteps[0].destination.id)];
}

export async function currentPair(job, session, failedKeys = []) {
  const [from, to] = pairIds(job);
  const shelves = await readMoveShelves(session, { organize: true, slotIds: [from, to], jobId: id(job) });
  const source = shelves.find(s => id(s) === from);
  const target = shelves.find(s => id(s) === to);
  const route = organizePair(shelves, from, to, { failedKeys, jobId: id(job) });
  return { route, shelves, source, target };
}

export function rememberPair(job, pair) {
  job.sourceBefore = pair.source.items;
  job.destinationBefore = pair.target.items;
  job.steps = pair.route.steps;
  job.planToken = pair.route.token;
}

// A discrepancy can change quantities. Never silently substitute a new SKU,
// rename a shelf, or switch a consolidation into a mixed placement.
function sameTask(job, pair) {
  if (!pair.route || pair.source.label !== job.source.label || pair.target.label !== job.steps[0].destination.label) return false;
  const identities = rows => rows.map(item => [id(item.productId), item.sku]).sort(([a], [b]) => a.localeCompare(b));
  const wasPresent = (rows, item) => rows.some(row => id(row.productId) === id(item.productId));
  return tokenFor(identities(job.steps[0].items)) === tokenFor(identities(pair.route.steps[0].items)) &&
    pair.route.steps[0].items.every(item => !wasPresent(job.destinationBefore, item) || wasPresent(pair.target.items, item));
}

export async function recheckPair(job, session, failedKeys, claimRoute) {
  const pair = await currentPair(job, session, failedKeys);
  if (!sameTask(job, pair)) return false;
  rememberPair(job, pair);
  await beginMoveCheck(job, session, true);
  if (job.phase === 'ready') await claimRoute(job, pair.route, pair.shelves, session);
  job.state = 'active';
  return true;
}

export async function processCheck(job, body, session, { claimRoute, closeJob, previousFailedKeys }) {
  if (job.staged && body.action === 'save_slot') {
    const projected = await saveMoveSlot(job, body, session);
    if (job.destinationResult === 'pending') return;
    const failedKeys = await previousFailedKeys(session);
    const pair = await currentPair(job, session, failedKeys);
    if (!job.destinationResult) {
      // Only ignore the exact inspection holds verified by saveMoveSlot.
      for (const slot of pair.shelves) {
        if (id(slot.slotInspection) !== id(job.inspection)) fail('Slot protection changed.');
        slot.slotInspection = undefined;
      }
      if (projected) {
        const occupied = projected.reduce((n, item) => n + item.quantity * item.unitCbm, 0);
        Object.assign(pair.source, { items: projected, occupied, occupiedCbm: occupied,
          invalid: projected.some(item => item.invalid) });
      }
      pair.route = organizePair(pair.shelves, ...pairIds(job), { failedKeys });
      if (sameTask(job, pair)) return;
      if (projected) {
        job.reconcileOnly = true;
        return;
      }
      await changeMoveCheck(job, { action: 'close' }, session);
      return closeJob(job, session, 'checked_only');
    }
    if (job.reconcileOnly || !sameTask(job, pair)) return closeJob(job, session, 'checked_only');
    rememberPair(job, pair);
    await claimRoute(job, pair.route, pair.shelves, session);
    job.phase = 'ready';
    return;
  }
  const state = await changeMoveCheck(job, body, session);
  if (state === 'checking') return;
  if (['destination_only', 'does_not_fit'].includes(body.action)) {
    job.fitFailures.push({ key: job.steps[0].fitKey, at: new Date() });
  }
  if (state === 'pending') return closeJob(job, session, 'follow_up');
  if (body.action === 'pause') {
    job.state = 'paused';
    return;
  }
  if (body.action !== 'complete') return closeJob(job, session, 'no_stock_moved');
  // saveCounts released the inspection holds inside this same transaction.
  // An unsuitable pair is an ordinary result, so valid counts still commit.
  const pair = await currentPair(job, session, await previousFailedKeys(session));
  if (!sameTask(job, pair)) return closeJob(job, session, 'checked_only');
  rememberPair(job, pair);
  await claimRoute(job, pair.route, pair.shelves, session);
  job.phase = 'ready';
}

export async function verifyPlan(job, session) {
  const pair = await currentPair(job, session);
  if (!pair.route || pair.route.token !== job.planToken || pair.shelves.some(slot => id(slot.makeSpaceJob) !== id(job))) {
    fail('The protected shelves changed. Leave the stock in place and check the saved move.');
  }
  return pair;
}

function counts(rows) {
  return new Map(rows.map(item => [id(item.productId), item.quantity]));
}

function matches(slot, expected) {
  const current = counts(slot.items);
  return current.size === expected.size && [...expected].every(([key, qty]) => current.get(key) === qty);
}

// Compare both full shelves against the verified baseline and actual receipt.
// A partial placement may reduce some locations and leave others unchanged.
export async function verifiedResult(job, session) {
  const { source, target } = await currentPair(job, session);
  if (!source || !target || source.label !== job.source.label || target.label !== job.originalSteps[0].destination.label ||
    [source, target].some(slot => !availableShelf(slot, id(job)) || id(slot.makeSpaceJob) !== id(job))) {
    fail('A protected slot changed. Review this placement before releasing stock.');
  }
  const left = counts(job.sourceBefore);
  const right = counts(job.destinationBefore);
  let grouped = 0;
  for (const item of job.placements[0].items) {
    const key = id(item.productId);
    const remaining = left.get(key) - item.quantity;
    if (remaining === 0) {
      left.delete(key);
      if (right.has(key)) grouped++;
    } else left.set(key, remaining);
    right.set(key, (right.get(key) || 0) + item.quantity);
  }
  if (!matches(source, left) || !matches(target, right)) fail('Recorded quantities changed. Reconcile this move before continuing.');
  return { grouped, freed: left.size === 0 };
}
