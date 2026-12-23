import OrderAllocation from '../models/orderAllocationModel.js';
import Product from '../models/productModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import { logInventoryMovements } from './inventoryMovement.js';
import { lockStock, ReservationError } from './orderReservations.js';
import { isReserved, reservationId as id } from './orderReservationPlan.js';
import { applySlotOccupancyDelta } from './slotOccupancy.js';
import { returnLineRemaining } from './stockReturnState.js';
import { lockSlotWrites } from './slotWriteGuard.js';

const reserved = { $or: [{ status: 'Reserved' }, { status: { $exists: false } }] };
const adjustmentKinds = new Set(['lost', 'damaged']);
const amount = (value) => Number(value) || 0;
const epsilon = 1e-8;
const reject = (message) => { throw new ReservationError(message); };
const stockKey = ({ product, slot }) => id(product) + ':' + id(slot);

export async function holdReturnSpace(slotId, product, quantity, session) {
  const source = await Product.findById(product).select('cbm').session(session).lean();
  const volume = amount(source?.cbm) * quantity;
  if (!(volume > 0)) reject('This product needs a recorded size before assigning an alternate slot.');
  await lockSlotWrites([slotId], session);
  const slot = await Slot.findOneAndUpdate({
    _id: slotId, isActive: { $ne: false },
    $expr: { $lte: [{ $add: [{ $ifNull: ['$occupiedCbm', 0] }, { $ifNull: ['$returnCapacityCbm', 0] }, volume] }, { $add: ['$cbm', epsilon] }] },
  }, { $inc: { returnCapacityCbm: volume } }, { new: true, session });
  if (!slot) reject('Choose an active slot with enough recorded space for these items.');
  return { label: slot.label, volume };
}

export async function releaseReturnSpace(slotId, volume, session) {
  if (!volume) return;
  const slot = await Slot.findById(slotId).session(session);
  if (!slot || amount(slot.returnCapacityCbm) + epsilon < volume) reject('The destination’s space hold changed. Review the return before continuing.');
  slot.returnCapacityCbm = Math.max(0, slot.returnCapacityCbm - volume);
  await slot.save({ session });
}

export async function confirmReturnSlot(slotId, label, session) {
  await lockSlotWrites([slotId], session);
  const slot = await Slot.findOne({ _id: slotId, isActive: { $ne: false }, label }).session(session).lean();
  if (!slot) reject('This slot is no longer available under its recorded label. Report the issue before placing items there.');
  return slot;
}

function assertAvailableSlot(slot, label) {
  if (!slot || slot.isActive === false || slot.label !== label) {
    reject('This slot is no longer available under its recorded label. Review the placement before finishing.');
  }
}

export async function postStockReturn(task, actor, session) {
  if (task.lines.some(line => line.issue || returnLineRemaining(line) !== 0 ||
    line.alternates.some(destination => destination.returned !== destination.quantity))) {
    reject('Account for every item and resolve all reported issues before finishing.');
  }

  const rows = await OrderAllocation.find({ order: task.order }).session(session).lean();
  if (rows.some(row => row.status === 'Deducted') || rows.filter(isReserved).length !== task.reservations.length) {
    reject('The order’s reservations changed. Review stock before finishing.');
  }
  const byAllocation = new Map(rows.filter(isReserved).map(row => [id(row), row]));
  for (const saved of task.reservations) {
    const current = byAllocation.get(id(saved.allocation));
    if (!current || id(current.product) !== id(saved.product) || id(current.slot) !== id(saved.slot) ||
      current.qty !== saved.quantity || (current.pickedQty || 0) !== saved.picked) {
      reject('The order’s reservations changed. Review stock before finishing.');
    }
  }

  // The originating ledger still includes picked stock. Only alternate placement
  // and a disposition that removes sellable stock change SlotItem quantities.
  const changes = new Map();
  const movements = [];
  const placements = new Set(task.lines.flatMap(line => [
    ...(line.returned ? [id(line.slot)] : []), ...line.alternates.map(destination => id(destination.slot)),
  ]));
  await lockSlotWrites([...task.reservations.map(row => row.slot), ...placements], session);
  const slots = new Map((await Slot.find({ _id: { $in: [...placements] } }).session(session).lean()).map(slot => [id(slot), slot]));
  const heldSpace = new Map();
  const change = (product, slot, delta) => {
    const key = stockKey({ product, slot });
    const current = changes.get(key) || { product, slot, delta: 0 };
    current.delta += delta;
    changes.set(key, current);
  };
  for (const line of task.lines) {
    if (line.returned) assertAvailableSlot(slots.get(id(line.slot)), line.slotLabel);
    for (const destination of line.alternates) {
      const slotId = id(destination.slot);
      const slot = slots.get(slotId);
      assertAvailableSlot(slot, destination.label);
      if (amount(slot.occupiedCbm) + amount(slot.returnCapacityCbm) > slot.cbm + epsilon) {
        reject('An alternate slot no longer has enough space. Review its placement before finishing.');
      }
      heldSpace.set(slotId, (heldSpace.get(slotId) || 0) + destination.reservedCbm);
      change(line.product, line.slot, -destination.returned);
      change(line.product, destination.slot, destination.returned);
      movements.push({ type: 'MOVE', product: line.product, fromSlot: line.slot,
        toSlot: destination.slot, qty: destination.returned, allocation: line.allocation, actor: actor._id });
    }
    for (const resolution of line.resolutions.filter(entry => adjustmentKinds.has(entry.kind))) {
      change(line.product, line.slot, -resolution.quantity);
      movements.push({ type: 'ADJUST_OUT', product: line.product, slot: line.slot, qty: resolution.quantity,
        allocation: line.allocation, actor: resolution.actor, note: resolution.note, meta: { disposition: resolution.kind } });
    }
  }

  const pairs = new Map();
  for (const row of [...task.reservations, ...changes.values()]) {
    pairs.set(stockKey(row), { product: row.product, slot: row.slot });
  }
  const stockFilter = { $or: [...pairs.values()] };
  await lockStock(stockFilter, session);
  const stocks = new Map((await SlotItem.find(stockFilter).session(session)).map(row => [stockKey(row), row]));
  const totals = new Map((await OrderAllocation.aggregate([
    { $match: { $and: [reserved, stockFilter] } },
    { $group: { _id: { product: '$product', slot: '$slot' }, qty: { $sum: '$qty' },
      others: { $sum: { $cond: [{ $ne: ['$order', task.order] }, '$qty', 0] } } } },
  ]).session(session)).map(row => [stockKey(row._id), row]));

  for (const saved of task.reservations) {
    const key = stockKey(saved), stock = stocks.get(key);
    if (!stock || stock.qty < (totals.get(key)?.qty || 0)) {
      reject('A source slot no longer covers its reservations. Review stock before finishing.');
    }
  }
  for (const [slot, volume] of heldSpace) await releaseReturnSpace(slot, volume, session);
  const occupancy = new Map();
  for (const [key, { product, slot, delta }] of changes) {
    if (!delta) continue;
    const saved = stocks.get(key);
    const nextQty = amount(saved?.qty) + delta;
    if (nextQty < (totals.get(key)?.others || 0) || nextQty < 0) {
      reject('This return would leave another order’s stock uncovered. Review the source slot.');
    }
    const previousCbm = amount(saved?.cbm);
    let nextCbm = 0;
    if (nextQty > 0) {
      const item = saved || new SlotItem({ product, slot });
      item.qty = nextQty;
      await item.save({ session });
      nextCbm = item.cbm;
    } else if (saved) await saved.deleteOne({ session });
    occupancy.set(id(slot), (occupancy.get(id(slot)) || 0) + nextCbm - previousCbm);
  }
  for (const [slot, delta] of occupancy) {
    if (delta > 0) {
      const current = await Slot.findById(slot).session(session).lean();
      if (!current || amount(current.occupiedCbm) + amount(current.returnCapacityCbm) + delta > current.cbm + epsilon) {
        reject('An alternate slot no longer has room for this return. Review the destination.');
      }
    }
    await applySlotOccupancyDelta(slot, delta, session);
  }
  for (const saved of task.reservations) {
    movements.push({ type: 'RELEASE', product: saved.product, slot: saved.slot,
      allocation: saved.allocation, qty: saved.quantity, actor: actor._id });
  }
  await logInventoryMovements(movements.map(movement => ({
    ...movement, order: task.order, meta: { ...movement.meta, stockReturn: task._id },
  })), session);
  await OrderAllocation.deleteMany({ order: task.order, ...reserved }).session(session);
}
