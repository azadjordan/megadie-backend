import Slot from '../models/slotModel.js';

export class ReservationError extends Error {
  constructor(message, statusCode = 409, issues) {
    super(message);
    this.statusCode = statusCode;
    this.issues = issues;
  }
}

export async function lockSlotWrites(slotIds, session, jobId) {
  const ids = [...new Set(slotIds.filter(Boolean).map(String))].sort();
  for (const id of ids) {
    const availability = jobId ? { $in: [null, jobId] } : null;
    const updated = await Slot.updateOne({ _id: id, makeSpaceJob: availability },
      { $inc: { inventoryRevision: 1 } }, { session, timestamps: false });
    if (!updated.matchedCount) {
      const slot = await Slot.findById(id).select('label').session(session).lean();
      if (!slot) throw new ReservationError('This slot no longer exists.', 404);
      throw new ReservationError(`${slot.label} is being reorganized. Choose another slot or review the move in Movements.`);
    }
  }
}
