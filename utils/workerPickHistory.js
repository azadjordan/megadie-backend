import OrderAllocation from '../models/orderAllocationModel.js';
import Order from '../models/orderModel.js';
import WorkerWork from '../models/workerWorkModel.js';
import { reservationId as id } from './orderReservationPlan.js';

function totals(items) {
  const quantities = new Map();
  for (const item of items || []) quantities.set(item.sku, (quantities.get(item.sku) || 0) + item.qty);
  return quantities;
}

export function samePickedContents(left, right) {
  const a = totals(left), b = totals(right);
  return a.size === b.size && [...a].every(([sku, qty]) => b.get(sku) === qty);
}

export function samePackingCompletion(left, right) {
  return Boolean(left && right && Math.abs(+new Date(left) - +new Date(right)) < 1000);
}

// Each entry is a recorded pick from a product and slot, not a live reservation.
// A complete set must add up to the order's quantities before it can be shown.
export function buildPickedSources(order, rows) {
  const skuByProduct = new Map(order.orderItems.map(item => [id(item.product), item.sku]));
  const sources = new Map();
  for (const row of rows) {
    if (row.status === 'Cancelled' || !row.pickedQty) continue;
    const sku = skuByProduct.get(id(row.product));
    if (!sku || !Number.isSafeInteger(row.pickedQty) || row.pickedQty < 1) return [];
    const slot = row.slot?.label || 'Unknown slot';
    const key = JSON.stringify([sku, slot]);
    const previous = sources.get(key);
    sources.set(key, { sku, slot, qty: (previous?.qty || 0) + row.pickedQty });
  }
  const entries = [...sources.values()];
  return samePickedContents(order.orderItems, entries) ? entries : [];
}

export async function readPickedSources(order, session = null) {
  const rows = await OrderAllocation.find({ order: order._id, status: { $ne: 'Cancelled' }, pickedQty: { $gt: 0 } })
    .select('product slot pickedQty status').populate('slot', 'label')
    .sort({ createdAt: 1, _id: 1 }).session(session).lean();
  // Outside a packing transaction, a reopen or reshelving could change the
  // allocations between the order read and this lookup.
  if (!session) {
    const revision = order.reservationRevision || 0;
    const sameOrder = await Order.exists({
      _id: order._id, packedAt: order.packedAt,
      ...(revision === 0 ? { $or: [{ reservationRevision: 0 }, { reservationRevision: { $exists: false } }] } : { reservationRevision: revision }),
    });
    if (!sameOrder) return [];
  }
  return buildPickedSources(order, rows);
}

// Use the original packing receipt rather than a later delivery assignment.
// For older orders without a snapshot, only the current, verified packing
// completion may be reconstructed from its preserved allocations.
export async function recordedPackingSources(order, actor, session = null, receipt) {
  if (!order.packingSentAt || !order.packedAt) return undefined;
  const packed = receipt === undefined
    ? await WorkerWork.findOne({ order: order._id, type: 'packed', active: true }).session(session).lean()
    : receipt;
  if (packed) {
    if (!actor.isAdmin && id(packed.worker) !== id(actor)) return undefined;
    if (!samePackingCompletion(packed.completedAt, order.packedAt) || !samePickedContents(packed.items, order.orderItems)) return [];
    return Array.isArray(packed.pickedFrom) ? packed.pickedFrom : readPickedSources(order, session);
  }
  if (!actor.isAdmin && (id(order.packingWorker) !== id(actor) || id(order.packedBy) !== id(actor))) return undefined;
  return readPickedSources(order, session);
}
