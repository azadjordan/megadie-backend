const exists = field => ({ $ne: [{ $ifNull: [field, null] }, null] });
const absent = field => ({ $not: [exists(field)] });

// Match the legacy delivery assignment fallback. Explicit null means no driver.
const hasDriver = { $or: [
  exists('$deliveryWorker'),
  { $and: [
    { $eq: [{ $type: '$deliveryWorker' }, 'missing'] },
    exists('$packingWorker'), exists('$packingSentAt'),
    { $eq: ['$preparationMode', 'prepare_deliver'] },
  ] },
] };

const awaitingDeparture = { $or: [
  absent('$deliveryMovement.departedAt'), exists('$deliveryMovement.slotsReturnedAt'),
] };

const ready = { $and: [
  { $eq: ['$status', 'Shipping'] }, { $eq: ['$allocationStatus', 'Allocated'] },
  exists('$packingSentAt'), exists('$packedAt'), absent('$stockFinalizedAt'),
  awaitingDeparture, { $not: [hasDriver] },
] };

const planned = { $eq: ['$pickupPlan', 'courier'] };
const booked = { $and: [
  exists('$courierBooking.bookedAt'),
  { $or: [
    absent('$deliveryMovement.departedAt'),
    { $gt: ['$courierBooking.bookedAt', '$deliveryMovement.departedAt'] },
  ] },
] };

export const canKeepCourierBookingExpression = { $and: [ready, planned, booked] };

// A returned carton uses the existing redelivery flow. A carton that was
// reshelved and packed again can start a new courier pickup.
export const courierPickupStateExpression = { $switch: { branches: [
  { case: { $and: [booked, awaitingDeparture, { $ne: ['$status', 'Delivered'] }] }, then: {
    $cond: [{ $and: [canKeepCourierBookingExpression, absent('$courierBooking.reviewRequiredAt')] }, 'booked', 'review_booking'],
  } },
  { case: { $and: [ready, planned] }, then: 'needs_pickup' },
  { case: { $and: [ready, absent('$pickupPlan')] }, then: 'review_plan' },
], default: '' } };

export const pickupWorkStates = ['needs_pickup', 'review_plan', 'review_booking'];
export const pickupPlans = ['courier', 'company', 'collection'];
