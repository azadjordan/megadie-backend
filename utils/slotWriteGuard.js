import Slot from '../models/slotModel.js';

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
