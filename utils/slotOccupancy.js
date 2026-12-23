import Slot from "../models/slotModel.js";
import { ReservationError } from './slotWriteGuard.js';

export function checkManualCapacity(slot, projected, confirmation) {
  if (slot.unit === 'FLOOR' || !(slot.cbm > 0) || projected <= slot.cbm + 1e-8) return;
  const token = [slot._id, slot.cbm, slot.occupiedCbm, projected].join('/');
  if (confirmation === token) return;
  const percent = Math.ceil(1000 * projected / slot.cbm) / 10;
  const error = new ReservationError(`${slot.label} would be ${percent}% full. Have you checked that everything physically fits?`);
  error.capacityWarning = token;
  throw error;
}

export const computeFillPercent = (capacityCbm, occupiedCbm) => {
  const capacity = Number(capacityCbm) || 0;
  const occupied = Number(occupiedCbm) || 0;
  if (capacity <= 0) return 0;
  const percent = (occupied / capacity) * 100;
  return Math.abs(percent - 100) < 1e-9 ? 100 : Math.max(0, percent);
};

export const applySlotOccupancyDelta = async (
  slotId,
  deltaCbm,
  session = null,
  manual = null
) => {
  const delta = Number(deltaCbm) || 0;
  if (!delta) return null;

  const slotQuery = Slot.findById(slotId).select("cbm occupiedCbm fillPercent returnCapacityCbm unit label");
  if (session) {
    slotQuery.session(session);
  }
  const slot = await slotQuery;
  if (!slot) {
    throw new Error("Slot not found.");
  }

  const current = Number(slot.occupiedCbm) || 0;
  const next = Math.max(0, current + delta);
  if (delta > 0 && slot.returnCapacityCbm > 0 && next + slot.returnCapacityCbm > slot.cbm + 1e-8) {
    throw new ReservationError("Space in this slot is held for a return. Choose another slot.");
  }
  if (manual && delta > 0) checkManualCapacity(slot, next, manual.confirmCapacity);
  slot.occupiedCbm = next;
  slot.fillPercent = computeFillPercent(slot.cbm, next);
  await slot.save({ session });
  return slot;
};

export const setSlotOccupancy = async (slotId, occupiedCbm, session = null) => {
  const slotQuery = Slot.findById(slotId).select("cbm occupiedCbm fillPercent");
  if (session) {
    slotQuery.session(session);
  }
  const slot = await slotQuery;
  if (!slot) {
    throw new Error("Slot not found.");
  }

  const next = Math.max(0, Number(occupiedCbm) || 0);
  slot.occupiedCbm = next;
  slot.fillPercent = computeFillPercent(slot.cbm, next);
  await slot.save({ session });
  return slot;
};
