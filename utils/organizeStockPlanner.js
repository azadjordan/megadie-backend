import { organizationLimit } from './ribbonStorage.js';
import { availableShelf, tokenFor, warehouse } from './makeSpacePlanner.js';
import { cbmEpsilon } from './transferSlotStock.js';

const id = slot => String(slot._id);
const location = slot => ({ id: id(slot), label: slot.label });
const volume = row => row.quantity * row.unitCbm;
const color = row => row.color?.toLowerCase().replace(/[^a-z0-9]/g, '');
const compare = (a, b) => b.score - a.score || a.units - b.units ||
  a.source.label.localeCompare(b.source.label) || a.steps[0].destination.label.localeCompare(b.steps[0].destination.label);

function eligible(slot, jobId) {
  return slot && slot.store === warehouse && slot.unit !== 'FLOOR' && slot.isActive !== false &&
    availableShelf(slot, jobId) && Number.isFinite(slot.cbm) && slot.cbm > 0 && slot.items.length &&
    Math.max(slot.occupied, slot.occupiedCbm ?? 0) <= slot.cbm + cbmEpsilon &&
    slot.items.every(item => item.productId && item.sku && item.quantity > 0 && item.unitCbm > 0);
}

// Fingerprint physical facts, independent of photos, holds and query order.
function snapshot(slot) {
  return [location(slot), slot.cbm, slot.items.map(i => [i.productId, i.sku, i.quantity, i.unitCbm, i.unit, i.color])
    .sort(([a], [b]) => a.localeCompare(b))];
}

export function pairFitKey(source, target, from = snapshot(source), to = snapshot(target)) {
  return tokenFor(id(source) < id(target) ? [from, to] : [to, from]);
}

function evaluate(source, target, failed, recent) {
  const used = Math.max(target.occupied, target.occupiedCbm ?? 0);
  const room = organizationLimit(target.cbm) - used;
  if (room <= 0) return null;
  const existing = new Set(target.items.map(row => row.productId));
  const matches = row => existing.has(row.productId);
  const additions = source.items.filter(row => !matches(row));
  const after = target.items.length + additions.length;
  const fits = source.items.reduce((n, row) => n + volume(row), 0) <= room + cbmEpsilon;
  // Using a new location is only worthwhile when it empties the source.
  // Avoid lookalikes across the two sets, including same-color grade variants.
  const canMix = fits && after <= 4 && additions.every(row => color(row) &&
    target.items.every(other => color(other) && color(other) !== color(row)));
  let items = source.items;
  if (!fits || (additions.length && !canMix)) {
    let left = room;
    items = source.items.filter(matches).sort((a, b) => volume(a) - volume(b) ||
      a.quantity - b.quantity || a.productId.localeCompare(b.productId)).filter(row => {
      if (volume(row) > left + cbmEpsilon) return false;
      left -= volume(row);
      return true;
    });
  }
  if (!items.length) return null;
  const frees = items.length === source.items.length;
  const grouped = items.filter(matches).length;
  const added = items.length - grouped;
  const varieties = target.items.length + added;
  const units = items.reduce((n, i) => n + i.quantity, 0);
  const same = source.unit === target.unit;
  const lines = source.items.length + target.items.length;
  const distance = same ? Math.abs(source.position - target.position) : null;
  const projectedFill = Math.round(100 * (used + items.reduce((n, i) => n + volume(i), 0)) / target.cbm);
  // Both benefits matter. Extra varieties, handling, checks and walking cost
  // points, so a short consolidation can beat a long, difficult shelf clearing.
  // Lower priority only. A recently consolidated line can still be worth moving.
  const repeated = recent && items.some(item => recent.has(id(source) + ':' + item.productId));
  const score = (frees ? 56 : 0) + grouped * 40 - added * 12 - (repeated ? 28 : 0) - Math.max(0, varieties - 2) * 7 -
    lines - Math.min(30, units * 0.7) - (same ? Math.min(distance, 10) : 9) -
    (units === 1 && !frees ? 14 : 0);
  const from = snapshot(source);
  const to = snapshot(target);
  const fitKey = pairFitKey(source, target, from, to);
  if (failed.has(fitKey)) return null;
  const token = tokenFor(['organize', from, to, items.map(row => row.productId)]);
  return { source: location(source), steps: [{ destination: location(target), items, projectedFill, fitKey }],
    units, frees, grouped, added, lines, score, token, varieties };
}

export function organizePair(shelves, sourceId, destinationId, { failedKeys = [], jobId } = {}) {
  const source = shelves.find(slot => id(slot) === sourceId);
  const target = shelves.find(slot => id(slot) === destinationId);
  return source !== target && eligible(source, jobId) && eligible(target, jobId)
    ? evaluate(source, target, new Set(failedKeys)) : null;
}

export function planOrganization(shelves, { failedKeys = [], skipped = [], recent } = {}) {
  // Only rank suggestions here. A change elsewhere in the warehouse must
  // never change the token or eligibility of a move already being checked.
  const standard = shelves.filter(s => s.store === warehouse && s.unit !== 'FLOOR' && s.isActive !== false);
  const empty = standard.filter(s => !s.items.length && availableShelf(s) &&
    Number.isFinite(s.cbm) && s.cbm > 0).length;
  const cleanupWeight = standard.length && empty * 100 >= standard.length * 35 ? 25 : 18;
  const occupied = standard.filter(slot => eligible(slot));
  const failed = new Set(failedKeys);
  const hidden = new Set(skipped);
  const candidates = [];
  let dismissed = false;
  for (const source of occupied) {
    for (const target of occupied) {
      if (source === target) continue;
      const route = evaluate(source, target, failed, recent);
      if (!route) continue;
      // Reward exact consolidations only while the source exceeds six SKUs.
      // Six is a scoring reference, never a limit on stored products.
      const relief = Math.min(route.grouped, Math.max(0, source.items.length - 6));
      route.score += cleanupWeight * relief;
      if (hidden.has(id(source)) || hidden.has(id(target))) dismissed = true;
      else candidates.push(route);
    }
  }
  candidates.sort(compare);
  const taken = new Set();
  const routes = [];
  const available = route => !taken.has(route.source.id) && !taken.has(route.steps[0].destination.id);
  for (const route of candidates) {
    if (!available(route)) continue;
    taken.add(route.source.id);
    taken.add(route.steps[0].destination.id);
    routes.push(route);
    if (routes.length === 3) break;
  }
  const easy = candidates.filter(available).sort((a, b) => a.lines - b.lines || compare(a, b))[0];
  if (easy) routes.push(easy);
  return { routes, dismissedAll: dismissed && !routes.length };
}
