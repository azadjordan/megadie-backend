import { createHash } from 'node:crypto';
import { MakeSpaceJob } from '../models/makeSpaceJobModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import OrderAllocation from '../models/orderAllocationModel.js';
import { activeReturnShelfIds } from './slotWriteGuard.js';
import { cbmEpsilon } from './transferSlotStock.js';
import { reservationId as id } from './orderReservationPlan.js';

export const warehouse = 'AE1';
export const fillCeiling = 1.1;
export const shelfFilter = { store: warehouse, unit: { $ne: 'FLOOR' }, isActive: { $ne: false } };
const stockBlocked = { $or: [{ status: 'Reserved' }, { status: null }] };
const maxSuggestedUnits = 20;
const maxSuggestedGap = 4;
const suggestionLimit = 4;

export function tokenFor(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function readBlockedShelfIds(ids, session = null) {
  const reserved = await OrderAllocation.distinct('slot', { slot: { $in: ids }, ...stockBlocked }).session(session);
  const blocked = await activeReturnShelfIds(session);
  for (const slot of reserved) blocked.add(id(slot));
  return blocked;
}

export async function readMoveShelves(session = null, { organize = false, slotIds, jobId } = {}) {
  const slots = await Slot.find(slotIds ? { ...shelfFilter, _id: { $in: slotIds } } : shelfFilter).sort({ unit: 1, position: 1 }).session(session).lean();
  const ids = slots.map(slot => slot._id);
  const rows = await SlotItem.find({ slot: { $in: ids } }).populate('product', 'name sku size packingUnit cbm productType' + (organize ? ' images color' : ''))
    .sort({ product: 1 }).session(session).lean();
  const blocked = await readBlockedShelfIds(ids, session);
  if (organize) {
    // A placement can be reported even after its original holds were released.
    const issues = await MakeSpaceJob.find({ warehouse, state: 'issue' })
      .select('source.id placements.destination.id originalSteps.destination.id').session(session).lean();
    for (const job of issues) {
      if (jobId && id(job) === jobId) continue;
      blocked.add(id(job.source.id));
      for (const stop of [...job.placements, ...job.originalSteps]) blocked.add(id(stop.destination.id));
    }
  }
  const bySlot = new Map();
  for (const row of rows) {
    const key = id(row.slot);
    if (!bySlot.has(key)) bySlot.set(key, []);
    bySlot.get(key).push(row);
  }
  return slots.map(slot => {
    const stock = bySlot.get(id(slot)) || [];
    const occupied = stock.reduce((sum, row) => sum + row.cbm, 0);
    const occupiedCbm = slot.occupiedCbm ?? 0;
    const invalid = !Number.isFinite(slot.cbm) || slot.cbm <= 0 || !Number.isFinite(occupied) ||
      !Number.isFinite(occupiedCbm) || occupiedCbm < 0 || Math.abs(occupied - occupiedCbm) > cbmEpsilon ||
      stock.some(row => !Number.isSafeInteger(row.qty) || row.qty < 0 || !Number.isFinite(row.cbm) || row.cbm < 0 ||
        (row.qty === 0 ? row.cbm !== 0 : row.product?.productType !== 'Ribbon' ||
          !Number.isFinite(row.product.cbm) || row.product.cbm <= 0 || !row.product.packingUnit ||
          Math.abs(row.cbm - row.qty * row.product.cbm) > cbmEpsilon));
    const items = stock.filter(row => row.qty > 0).map(row => ({
      ...(organize ? { image: row.product?.images?.[0], color: row.product?.color } : {}),
      productId: id(row.product), name: row.product?.name, sku: row.product?.sku,
      size: row.product?.size, unit: row.product?.packingUnit, unitCbm: row.product?.cbm, quantity: row.qty,
    }));
    const rowVolumes = new Map(stock.map(row => [id(row.product), row.cbm]));
    return { ...slot, items, occupied, occupiedCbm, rowVolumes, blocked: blocked.has(id(slot)) || slot.returnCapacityCbm > 0, invalid };
  });
}

const volume = items => items.reduce((sum, item) => sum + item.quantity * item.unitCbm, 0);
const location = slot => ({ id: id(slot), label: slot.label });
const hasSku = (slot, item) => slot.items.some(other => other.productId === item.productId);
const free = slot => slot.cbm * fillCeiling - slot.occupied;
export const availableShelf = (slot, jobId) => !slot.invalid && !slot.blocked && !slot.slotInspection && (!slot.makeSpaceJob || id(slot.makeSpaceJob) === jobId);

function destinationDelta(slot, allocation) {
  const quantities = new Map(slot.items.map(item => [item.productId, item.quantity]));
  return allocation.reduce((delta, item) => {
    const previousQuantity = quantities.get(item.productId) ?? 0;
    const previousCbm = slot.rowVolumes?.get(item.productId) ?? previousQuantity * item.unitCbm;
    return delta + ((previousQuantity + item.quantity) * item.unitCbm - previousCbm);
  }, 0);
}

function buildRoute(source, destinations, allocations, failedKeys) {
  // Placement updates the stored shelf total by the change to each exact row.
  const projected = destinations.map((slot, index) =>
    Math.max(slot.occupied, slot.occupiedCbm ?? slot.occupied) + destinationDelta(slot, allocations[index]));
  if (destinations.some((slot, index) => projected[index] > slot.cbm * fillCeiling + cbmEpsilon)) return null;
  const steps = destinations.map((slot, index) => ({
    destination: location(slot), items: allocations[index],
    projectedFill: Math.round(100 * projected[index] / slot.cbm),
    fitKey: tokenFor([id(source), id(slot), slot.cbm, slot.items, allocations[index]]),
  }));
  if (steps.some(step => failedKeys.has(step.fitKey))) return null;
  const newSkus = destinations.reduce((sum, slot, index) => sum + allocations[index].filter(item => !hasSku(slot, item)).length, 0);
  const distance = destinations.reduce((sum, slot) => sum + Math.abs(slot.position - source.position), 0);
  const token = tokenFor([location(source), source.cbm, source.items, steps]);
  return {
    source: location(source), units: source.items.reduce((sum, item) => sum + item.quantity, 0), newSkus, distance, token,
    steps: steps.map((step, index) => ({ ...step, needsFitCheck: projected[index] > destinations[index].cbm })),
  };
}

function split(items, first, second, buildRoute) {
  const pieces = [];
  let route = null;
  function divide(index, left, right) {
    if (index === items.length) {
      if (!pieces.some(piece => piece > 0) || !pieces.some((piece, itemIndex) => piece < items[itemIndex].quantity)) return false;
      const allocations = [
        items.map((item, itemIndex) => ({ ...item, quantity: pieces[itemIndex] })).filter(item => item.quantity > 0),
        items.map((item, itemIndex) => ({ ...item, quantity: item.quantity - pieces[itemIndex] })).filter(item => item.quantity > 0),
      ];
      route = buildRoute([first, second], allocations);
      return Boolean(route);
    }
    const item = items[index];
    const min = Math.max(0, item.quantity - Math.floor((right + cbmEpsilon) / item.unitCbm));
    const max = Math.min(item.quantity, Math.floor((left + cbmEpsilon) / item.unitCbm));
    for (let count = max; count >= min; count--) {
      pieces[index] = count;
      if (divide(index + 1, left - count * item.unitCbm, right - (item.quantity - count) * item.unitCbm)) return true;
    }
    return false;
  }
  return divide(0, free(first), free(second)) ? route : null;
}

function groupByUnit(rows, unitFor) {
  const groups = new Map();
  for (const row of rows) {
    const unit = unitFor(row);
    if (!groups.has(unit)) groups.set(unit, []);
    groups.get(unit).push(row);
  }
  return groups;
}

export function findMoveRoutes(shelves, { sourceId, automatic = false, stops, reviewedToken, jobId, pastDestinations = [], failedKeys = [], skipped = [] } = {}) {
  const routes = [];
  const occupied = shelves.filter(slot => availableShelf(slot, jobId) && slot.items.length > 0);
  const byUnit = groupByUnit(occupied, slot => slot.unit);
  const sources = sourceId ? occupied.filter(slot => id(slot) === sourceId) : occupied;
  const allowedTargetCount = targets => new Set([...pastDestinations, ...targets.map(id)]).size <= 2;
  const disallowed = new Set(failedKeys);
  const ignored = new Set(skipped);

  for (const source of sources) {
    if (ignored.has(id(source))) continue;
    const units = source.items.reduce((sum, item) => sum + item.quantity, 0);
    if (automatic && units > maxSuggestedUnits) continue;
    const targets = byUnit.get(source.unit).filter(slot => slot !== source && free(slot) > cbmEpsilon &&
      (!automatic || Math.abs(slot.position - source.position) <= maxSuggestedGap));
    const options = [];
    function offer(destinations, allocations) {
      if (!allowedTargetCount(destinations)) return null;
      return buildRoute(source, destinations, allocations, disallowed);
    }

    const sourceVolume = volume(source.items);
    if (stops !== 2) {
      for (const target of targets) {
        if (sourceVolume > free(target) + cbmEpsilon) continue;
        const candidate = offer([target], [source.items]);
        if (!candidate) continue;
        if (reviewedToken) {
          if (candidate.token === reviewedToken) return [candidate];
        } else options.push(candidate);
      }
    }
    if (stops !== 1 && !options.length && units <= maxSuggestedUnits) {
      for (let index = 0; index < targets.length; index++) {
        const first = targets[index];
        for (const second of targets.slice(index + 1)) {
          if (!allowedTargetCount([first, second]) || sourceVolume > free(first) + free(second) + cbmEpsilon) continue;
          const candidate = split(source.items, first, second, offer);
          if (!candidate) continue;
          if (reviewedToken) {
            if (candidate.token === reviewedToken) return [candidate];
          } else options.push(candidate);
        }
      }
    }
    if (options.length) routes.push(options.sort(rank)[0]);
  }
  return routes.sort(rank);
}

export function validateReviewedMove(shelves, { sourceId, steps, reviewedToken, failedKeys = [] }) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 2) return null;
  const byId = new Map(shelves.map(slot => [id(slot), slot]));
  const source = byId.get(sourceId);
  if (!source || !availableShelf(source) || !source.items.length) return null;
  const units = source.items.reduce((sum, item) => sum + item.quantity, 0);
  if (steps.length === 2 && units > maxSuggestedUnits) return null;

  const left = new Map(source.items.map(item => [item.productId, item.quantity]));
  const used = new Set([sourceId]);
  const destinations = [];
  const allocations = [];
  for (const step of steps) {
    const destination = byId.get(step?.destinationId);
    if (!destination || used.has(id(destination)) || destination.unit !== source.unit ||
      !availableShelf(destination) || !destination.items.length || free(destination) <= cbmEpsilon ||
      !Array.isArray(step.items) || !step.items.length) return null;
    const counts = new Map();
    for (const item of step.items) {
      const remaining = left.get(item?.productId);
      if (!remaining || counts.has(item.productId) || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        item.quantity > remaining) return null;
      counts.set(item.productId, item.quantity);
      left.set(item.productId, remaining - item.quantity);
    }
    const allocation = source.items.filter(item => counts.has(item.productId))
      .map(item => ({ ...item, quantity: counts.get(item.productId) }));
    if (volume(allocation) > free(destination) + cbmEpsilon) return null;
    destinations.push(destination);
    allocations.push(allocation);
    used.add(id(destination));
  }
  if ([...left.values()].some(Boolean)) return null;
  const route = buildRoute(source, destinations, allocations, new Set(failedKeys));
  return route?.token === reviewedToken ? route : null;
}

function rank(left, right) {
  return left.steps.length - right.steps.length || left.units - right.units || left.newSkus - right.newSkus ||
    left.distance - right.distance || left.source.label.localeCompare(right.source.label);
}

const routeSlots = route => [route.source.id, ...route.steps.map(step => step.destination.id)];

function simulateSingleStop(shelves, route) {
  const [step] = route.steps;
  return shelves.map(slot => {
    if (id(slot) === route.source.id) return { ...slot, items: [], occupied: 0, occupiedCbm: 0, rowVolumes: new Map() };
    if (id(slot) !== step.destination.id) return slot;
    const items = new Map(slot.items.map(item => [item.productId, item]));
    const rowVolumes = new Map(slot.rowVolumes);
    const delta = destinationDelta(slot, step.items);
    for (const item of step.items) {
      const quantity = (items.get(item.productId)?.quantity ?? 0) + item.quantity;
      items.set(item.productId, { ...item, quantity });
      rowVolumes.set(item.productId, quantity * item.unitCbm);
    }
    return {
      ...slot,
      occupied: slot.occupied + delta,
      occupiedCbm: (slot.occupiedCbm ?? slot.occupied) + delta,
      rowVolumes,
      items: [...items.values()].sort((left, right) => left.productId.localeCompare(right.productId)),
    };
  });
}

function rankWiderMoves(shelves, routes, options) {
  const unitsByShelf = new Map(shelves.map(slot => [id(slot), slot.unit]));
  const shelfUnits = groupByUnit(shelves, slot => slot.unit);
  const routeGroups = groupByUnit(routes, route => unitsByShelf.get(route.source.id));
  const lostOptions = new Map();
  for (const [unit, candidates] of routeGroups) {
    const slotCounts = new Map();
    for (const route of candidates) {
      for (const slot of routeSlots(route)) slotCounts.set(slot, (slotCounts.get(slot) ?? 0) + 1);
    }
    for (const route of candidates) {
      if (!routeSlots(route).some(slot => slotCounts.get(slot) > 1)) continue;
      const nextShelves = simulateSingleStop(shelfUnits.get(unit), route);
      const remaining = new Set(findMoveRoutes(nextShelves, { ...options, stops: 1 }).map(next => next.source.id));
      const lost = candidates.filter(other => other !== route && !remaining.has(other.source.id)).length;
      lostOptions.set(route.token, lost);
    }
  }
  return routes.sort((left, right) => (lostOptions.get(left.token) ?? 0) - (lostOptions.get(right.token) ?? 0) || rank(left, right));
}

const searchLevels = [
  { level: 1, automatic: true, stops: 1 },
  { level: 2, stops: 1 },
  { level: 3, stops: 2 },
];

export function planMoveSuggestions(shelves, { failedKeys = [], skipped = [] } = {}) {
  const dismissed = new Set(skipped);
  let hasHiddenRoutes = false;
  for (const { level, ...policy } of searchLevels) {
    const candidates = findMoveRoutes(shelves, { ...policy, failedKeys });
    const visible = candidates.filter(route => !dismissed.has(route.source.id));
    hasHiddenRoutes ||= visible.length < candidates.length;
    if (!visible.length) continue;

    const ranked = level === 2 ? rankWiderMoves(shelves, visible, { failedKeys, skipped }) : visible;
    const claimed = new Set();
    const routes = [];
    for (const route of ranked) {
      const slots = routeSlots(route);
      if (slots.some(slot => claimed.has(slot))) continue;
      routes.push(route);
      for (const slot of slots) claimed.add(slot);
      if (routes.length === suggestionLimit) break;
    }
    return { level, routes, dismissedAll: false };
  }
  return { level: null, routes: [], dismissedAll: hasHiddenRoutes };
}
