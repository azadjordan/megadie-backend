import Product from '../models/productModel.js';
import Slot from '../models/slotModel.js';
import SlotItem from '../models/slotItemModel.js';
import { computeFillPercent } from './slotOccupancy.js';
import { activeReturnShelfIds, ReservationError } from './slotWriteGuard.js';

// Used only inside a transaction. Updating the slot revision fences concurrent stock writes.
export async function rebuildSlotVolumes(filter, session, { skipHeld = false } = {}) {
  const slots = await Slot.find(filter).select('cbm makeSpaceJob slotInspection returnCapacityCbm +inventoryRevision').session(session).lean();
  if (!slots.length) return { updated: 0, skipped: 0 };
  const held = await activeReturnShelfIds(session);
  const free = slots.filter(slot => !slot.makeSpaceJob && !slot.slotInspection &&
    !slot.returnCapacityCbm && !held.has(String(slot._id)));
  if (!skipHeld && free.length !== slots.length) throw new ReservationError('Finish the active check, move or return before changing the volume.');
  const rows = await SlotItem.find({ slot: { $in: free.map(slot => slot._id) } }).select('slot product qty cbm').session(session).lean();
  const products = await Product.find({ _id: { $in: rows.map(row => row.product) } }).select('cbm').session(session).lean();
  const units = new Map(products.map(product => [String(product._id), product.cbm]));
  const totals = new Map();
  const repairs = [];
  for (const row of rows) {
    const unit = units.get(String(row.product));
    const cbm = unit * row.qty;
    if (!Number.isFinite(unit) || unit < 0 || !Number.isSafeInteger(row.qty) || row.qty < 0 || !Number.isFinite(cbm))
      throw new ReservationError('Invalid product or quantity. Review the shelf before rebuilding.');
    const key = String(row.slot);
    totals.set(key, (totals.get(key) || 0) + cbm);
    if (row.cbm !== cbm) repairs.push({ updateOne: {
      filter: { _id: row._id, qty: row.qty, slot: row.slot, product: row.product },
      update: { $set: { cbm } },
    } });
  }
  const updates = free.map(slot => {
    const occupiedCbm = totals.get(String(slot._id)) || 0;
    return { updateOne: {
      filter: { _id: slot._id, makeSpaceJob: null, slotInspection: null, inventoryRevision: slot.inventoryRevision ?? null },
      update: { $set: { occupiedCbm, fillPercent: computeFillPercent(slot.cbm, occupiedCbm) }, $inc: { inventoryRevision: 1 } },
    } };
  });
  for (const [model, writes] of [[Slot, updates], [SlotItem, repairs]]) {
    if (writes.length && (await model.bulkWrite(writes, { session, timestamps: false })).matchedCount !== writes.length)
      throw new ReservationError('Stock changed. Refresh and retry.');
  }
  return { updated: updates.length, skipped: slots.length - updates.length };
}
