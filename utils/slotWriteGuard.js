import StockReturn from '../models/stockReturnModel.js';
import Slot from '../models/slotModel.js';

export function invalidateCounts(ids, session) {
  return Slot.updateMany({ _id: { $in: ids }, trustedCountAt: { $exists: true } },
    { $unset: { trustedCountAt: 1 } }, { session, timestamps: false });
}

const countValidityMs = 7 * 24 * 60 * 60 * 1000;

export function recentCount(at, now = Date.now()) {
  return at instanceof Date && +at <= now && now - at < countValidityMs;
}

export class ReservationError extends Error {
  constructor(message, statusCode = 409, issues) {
    super(message);
    this.statusCode = statusCode;
    this.issues = issues;
  }
}

export const slotHeld = slot => Boolean(slot?.makeSpaceJob || slot?.slotInspection);

export async function lockSlotWrites(slotIds, session, jobId, inspectionId) {
  const ids = [...new Set(slotIds.filter(Boolean).map(String))].sort();
  for (const id of ids) {
    const availability = jobId ? { $in: [null, jobId] } : null;
    const inspectionAvailability = inspectionId ? { $in: [null, inspectionId] } : null;
    const updated = await Slot.updateOne({ _id: id, makeSpaceJob: availability, slotInspection: inspectionAvailability },
      { $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
    if (!updated.matchedCount) {
      const slot = await Slot.findById(id).select('label').session(session).lean();
      if (!slot) throw new ReservationError('This slot no longer exists.', 404);
      throw new ReservationError(`${slot.label} is being checked or reorganized. Choose another slot or wait until the inventory work is saved.`);
    }
  }
}

export async function activeReturnShelfIds(session) {
  const activeReturns = await StockReturn.find({ state: 'active' })
    .select('reservations.slot lines.slot lines.alternates.slot lines.issue.slot').session(session).lean();
  const blocked = new Set();
  for (const task of activeReturns) {
    for (const row of task.reservations || []) blocked.add(String(row.slot));
    for (const line of task.lines || []) {
      blocked.add(String(line.slot));
      if (line.issue?.slot) blocked.add(String(line.issue.slot));
      for (const alternate of line.alternates || []) blocked.add(String(alternate.slot));
    }
  }
  return blocked;
}
