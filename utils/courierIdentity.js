import mongoose from 'mongoose';
import Courier from '../models/courierModel.js';
import { ReservationError } from './orderReservations.js';
import { editingPaused, fulfillmentEnabled } from './fulfillmentState.js';

// Coordinate with concurrent directory edits without changing the admin edit version.
export async function activeCourier(courierId, session) {
  if (typeof courierId !== 'string' || !mongoose.isObjectIdOrHexString(courierId)) {
    throw new ReservationError('Select a saved courier.', 400);
  }
  const record = await Courier.findOneAndUpdate(
    { _id: courierId, isActive: true }, { $inc: { usageRevision: 1 } },
    { session, timestamps: false, new: true },
  ).select('name').lean();
  if (!record) throw new ReservationError('Courier unavailable. Check the directory and any existing booking before continuing.');
  return { courier: record._id, handler: record.name };
}

// Both a standalone booking and a combined booking and handoff can set the assignment.
export async function selectBookingCourier(order, courierId, session) {
  if (editingPaused() && String(order.deliveryCourier || '') !== courierId)
    throw new ReservationError('Courier assignment changes are paused.', 403);
  const previousCourier = order.deliveryCourier;
  const provider = await activeCourier(courierId, session);
  if (fulfillmentEnabled()) order.deliveryCourier = provider.courier;
  return { ...provider, previousCourier };
}

// Legacy bookings have only a name. Never infer an ID by matching that text.
export async function bookedCourier(booking, session) {
  if (booking.courier) await activeCourier(String(booking.courier), session);
  return { courier: booking.courier, handler: booking.courierName };
}
