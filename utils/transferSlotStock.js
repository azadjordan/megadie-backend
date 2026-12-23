import Product from '../models/productModel.js';
import SlotItem from '../models/slotItemModel.js';
import { logInventoryMovement } from './inventoryMovement.js';
import { applySlotOccupancyDelta } from './slotOccupancy.js';
import { ReservationError } from './slotWriteGuard.js';

export const cbmEpsilon = 1e-8;

// Callers hold both slot records and enforce their own authorization and policy.
export async function transferSlotStock({ source, destination, items, quantities, actor, session, maximumCbm, manual, meta }) {
  const productIds = items.map(item => item.product);
  const products = await Product.find({ _id: { $in: productIds } }).select('cbm').session(session).lean();
  const unitVolumes = new Map(products.map(product => [String(product._id), product.cbm]));
  const targets = await SlotItem.find({ slot: destination._id, product: { $in: productIds } }).session(session);
  const byProduct = new Map(targets.map(item => [String(item.product), item]));
  const transfers = [];
  for (const item of items) {
    const quantity = quantities.get(String(item._id)) ?? item.qty;
    const target = byProduct.get(String(item.product));
    const unitCbm = unitVolumes.get(String(item.product));
    if (!Number.isSafeInteger(item.qty) || item.qty < 0 || !Number.isFinite(item.cbm) || item.cbm < 0 ||
        (item.qty > 0 && (!(item.cbm > 0) || !Number.isFinite(unitCbm) || unitCbm <= 0))) {
      throw new ReservationError('A stock row has an invalid count or volume. Review the inventory before moving it.');
    }
    if (target && (!Number.isSafeInteger(target.qty) || target.qty < 0 || !Number.isFinite(target.cbm) || target.cbm < 0 || (target.qty > 0 && !(target.cbm > 0)))) {
      throw new ReservationError('Destination stock has an invalid count or volume. Review the inventory before moving it.');
    }
    if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > item.qty) throw new ReservationError('The move quantity exceeds the stock in the source slot.', 400);
    if (quantity === 0) continue;
    if (!Number.isSafeInteger((target?.qty || 0) + quantity) || !Number.isFinite(((target?.qty || 0) + quantity) * unitCbm)) {
      throw new ReservationError('The resulting shelf count or volume is too large.', 400);
    }
    transfers.push({ item, quantity, target, unitCbm });
  }

  let sourceDelta = 0;
  let destinationDelta = 0;
  for (const { item, quantity, target, unitCbm } of transfers) {
    const sourceBefore = item.cbm;
    const targetBefore = target?.cbm || 0;
    let sourceAfter = 0;
    let targetAfter;
    if (!target && item.qty === quantity) {
      item.slot = destination._id;
      await item.save({ session });
      targetAfter = item.cbm;
    } else {
      const targetItem = target || new SlotItem({ slot: destination._id, product: item.product, qty: 0 });
      targetItem.qty += quantity;
      await targetItem.save({ session });
      targetAfter = targetItem.cbm;
      if (quantity === item.qty) await item.deleteOne({ session });
      else {
        item.qty -= quantity;
        await item.save({ session });
        sourceAfter = item.cbm;
      }
    }
    sourceDelta += sourceAfter - sourceBefore;
    destinationDelta += targetAfter - targetBefore;
    await logInventoryMovement({ type: 'MOVE', product: item.product, fromSlot: source._id, toSlot: destination._id,
      qty: quantity, unitCbm, cbm: quantity * unitCbm, actor, meta }, session);
  }
  if (maximumCbm !== undefined && destination.occupiedCbm + destinationDelta > maximumCbm + cbmEpsilon) {
    throw new ReservationError('This placement would exceed the estimated room in the destination.');
  }
  await applySlotOccupancyDelta(source._id, sourceDelta, session);
  await applySlotOccupancyDelta(destination._id, destinationDelta, session, manual);
  return transfers.length;
}
