import { bookedCourier, selectBookingCourier } from './courierIdentity.js';
import { fulfillmentEnabled } from './fulfillmentState.js';
import { getDeliveryMissingFields } from './orderDelivery.js';
import mongoose from 'mongoose';
import Order from '../models/orderModel.js';
import User from '../models/userModel.js';
import { adminDeliveryActionExpression, canKeepCourierBookingExpression, courierPickupStateExpression, pickupPlans } from './courierPickupState.js';
import { transaction, ReservationError } from './orderReservations.js';

export async function readCourierPickup(orderId, session = null) {
  const [pickup] = await Order.aggregate([
    { $match: { _id: new mongoose.Types.ObjectId(orderId) } },
    { $set: { courierPickupState: courierPickupStateExpression } },
    { $project: {
      _id: 0, state: '$courierPickupState', nextAction: adminDeliveryActionExpression, plan: '$pickupPlan',
      booking: '$courierBooking', canKeepBooking: canKeepCourierBookingExpression, version: { $ifNull: ['$reservationRevision', 0] },
    } },
  ]).session(session);
  return pickup;
}

// Keep one notification while the task is actionable. Closing and reopening
// the task creates a new notification, even after the previous alert was sent.
export async function syncCourierPickupAlert(orderId, session, { reopened = false } = {}) {
  const pickup = await readCourierPickup(orderId, session);
  const options = { session, timestamps: false };
  if ((pickup?.state === 'review_booking' || (reopened && pickup?.state === 'booked')) && !pickup.booking.reviewRequiredAt) {
    await Order.updateOne({ _id: orderId },
      { $set: { 'courierBooking.reviewRequiredAt': new Date() } }, options);
  }
  if (pickup?.state === 'needs_pickup') {
    await Order.updateOne({ _id: orderId, 'courierPickupAlert.readyAt': null },
      { $set: { courierPickupAlert: { readyAt: new Date(), nextAttemptAt: new Date() } } }, options);
  } else {
    await Order.updateOne({ _id: orderId, 'courierPickupAlert.readyAt': { $ne: null } },
      { $unset: { courierPickupAlert: '' } }, options);
  }
}

export async function updateCourierPickup({ orderId, actor, action, plan, courierId, expectedRevision }) {
  if (!actor?.isAdmin) throw new ReservationError('Only admins can manage courier pickup.', 403);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new ReservationError('Reload the pickup details before saving.', 400);
  if (!['plan', 'book', 'clear', 'keep'].includes(action)) throw new ReservationError('Choose a pickup action.', 400);
  if (action === 'plan' && !pickupPlans.includes(plan)) throw new ReservationError('Choose a delivery plan.', 400);
  return transaction(async session => {
    const admin = await User.findOneAndUpdate({ _id: actor._id, isAdmin: true }, { $inc: { staffRevision: 1 } }, { new: true, session });
    if (!admin) throw new ReservationError('Your admin access changed. Sign in again.', 403);
    const revision = expectedRevision === 0 ? { $or: [{ reservationRevision: 0 }, { reservationRevision: { $exists: false } }] } : { reservationRevision: expectedRevision };
    const order = await Order.findOneAndUpdate({ _id: orderId, ...revision }, { $inc: { reservationRevision: 1 } }, { new: true, session })
      .select('+deliveryHistory +courierBooking');
    if (!order) throw new ReservationError('Pickup details changed. Reload before saving.');
    if (order.stockReturn?.task) throw new ReservationError('This order is paused for a return.');
    const { state, canKeepBooking } = await readCourierPickup(orderId, session);
    if (fulfillmentEnabled() && action === 'plan') throw new ReservationError('Reload and use Edit fulfillment.');
    if (fulfillmentEnabled() && ['book', 'keep'].includes(action) && getDeliveryMissingFields(order.deliveryDetails).length)
      throw new ReservationError('Complete delivery details before booking.');
    if (action === 'plan') {
      if (order.status !== 'Shipping' || order.stockFinalizedAt || (order.deliveryMovement?.departedAt && !order.deliveryMovement?.slotsReturnedAt)) {
        throw new ReservationError('The pickup plan can be changed while the order is in preparation.');
      }
      if (order.pickupPlan !== plan) order.pickupLocationPhoto = null;
      order.pickupPlan = plan;
    } else if (action === 'book') {
      if (!['needs_pickup', 'can_book'].includes(state)) throw new ReservationError('This order is no longer waiting for a courier booking.');
      const { courier, handler: name, previousCourier } = await selectBookingCourier(order, courierId, session);
      order.courierBooking = { courier, courierName: name, bookedAt: new Date(), bookedBy: admin._id, bookedByName: admin.name };
      order.deliveryHistory.push({ action: 'courier_booked', method: 'courier', courier, previousCourier, handler: name, actor: admin._id, actorName: admin.name });
    } else if (action === 'keep') {
      if (state !== 'review_booking' || !canKeepBooking) throw new ReservationError('Review the packing and delivery plan before keeping this booking.');
      await bookedCourier(order.courierBooking, session);
      order.deliveryHistory.push({ action: 'courier_booking_confirmed', method: 'courier', courier: order.courierBooking.courier, handler: order.courierBooking.courierName, actor: admin._id, actorName: admin.name });
      order.courierBooking.reviewRequiredAt = undefined;
    } else {
      if (state !== 'booked' && state !== 'review_booking') throw new ReservationError('There is no active pickup booking to clear.');
      order.deliveryHistory.push({ action: 'courier_booking_cleared', method: 'courier', courier: order.courierBooking.courier, handler: order.courierBooking.courierName, actor: admin._id, actorName: admin.name });
      order.courierBooking = undefined;
    }
    await order.save({ session });
    await syncCourierPickupAlert(orderId, session);
    return readCourierPickup(orderId, session);
  });
}
