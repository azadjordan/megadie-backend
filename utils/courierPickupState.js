import { fulfillmentEnabled } from './fulfillmentState.js';
import { returnOnHoldExpression } from './stockReturnState.js';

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
  ...(fulfillmentEnabled() ? [exists('$deliveryMovement.returnedAt')] : []),
] };

const ready = { $and: [
  { $eq: ['$status', 'Shipping'] }, { $eq: ['$allocationStatus', 'Allocated'] },
  ...(fulfillmentEnabled() ? [{ $or: [exists('$packingSentAt'), exists('$manualPreparationAt')] }, absent('$deliveryOwner')] : [exists('$packingSentAt')]),
  exists('$packedAt'), absent('$stockFinalizedAt'),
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

// Optional booking during preparation never creates pickup work or an alert.
const early = fulfillmentEnabled() ? { $and: [
  { $eq: ['$status', 'Shipping'] }, planned, awaitingDeparture, absent('$packedAt'),
  absent('$stockFinalizedAt'), absent('$deliveryOwner'), { $not: [hasDriver] },
  { $not: [returnOnHoldExpression] },
] } : false;
const consistent = { $or: [absent('$deliveryCourier'), { $eq: ['$deliveryCourier', '$courierBooking.courier'] }] };
export const canKeepCourierBookingExpression = { $and: [planned, booked, consistent, { $or: [ready, early] }] };

// A returned carton uses the existing redelivery flow. A carton that was
// reshelved and packed again can start a new courier pickup.
export const courierPickupStateExpression = { $switch: { branches: [
  ...(fulfillmentEnabled() ? [
    { case: { $and: [booked, { $or: [{ $not: [awaitingDeparture] }, { $ne: ['$status','Shipping'] }, returnOnHoldExpression] }] }, then: 'review_booking' },
  ] : []),
  { case: returnOnHoldExpression, then: '' },
  { case: { $and: [booked, awaitingDeparture, { $ne: ['$status', 'Delivered'] }] }, then: {
    $cond: [{ $and: [canKeepCourierBookingExpression, absent('$courierBooking.reviewRequiredAt')] }, 'booked', 'review_booking'],
  } },
  { case: { $and: [ready, planned] }, then: 'needs_pickup' },
  ...(fulfillmentEnabled() ? [{ case: early, then: 'can_book' }] : []),
  ...(!fulfillmentEnabled() ? [{ case: { $and: [ready, absent('$pickupPlan')] }, then: 'review_plan' }] : []),
], default: '' } };

const shipping = { $eq: ['$status', 'Shipping'] };
const held = { $and: [exists('$deliveryMovement.departedAt'), absent('$deliveryMovement.slotsReturnedAt')] };
const readyForHandoff = { $and: [shipping, absent('$stockFinalizedAt'), { $eq: ['$allocationStatus', 'Allocated'] }] };

// Used by the admin order list, its delivery queue, and the order opened by
// either the admin or the Telegram link. Movement still validates live stock.
export const adminDeliveryActionExpression = { $switch: { branches: [
  { case: returnOnHoldExpression, then: 'details' },
  { case: { $eq: ['$courierPickupState', 'review_booking'] }, then: 'review_booking' },
  { case: { $in: ['$status', ['Delivered', 'Cancelled']] }, then: 'history' },
  { case: { $and: [shipping, absent('$stockFinalizedAt'), held, absent('$deliveryMovement.returnedAt')] }, then: 'receipt' },
  { case: { $eq: ['$courierPickupState', 'review_plan'] }, then: 'choose_method' },
  { case: { $eq: ['$courierPickupState', 'needs_pickup'] }, then: 'arrange_pickup' },
  ...(fulfillmentEnabled() ? [{ case: absent('$packedAt'), then: 'details' }] : []),
  { case: { $and: [readyForHandoff, { $or: [exists('$packedAt'), held] }] }, then: 'handoff' },
  { case: { $and: [readyForHandoff, absent('$packingSentAt')] }, then: 'manual_handoff' },
], default: 'details' } };

export const pickupWorkStates = ['needs_pickup', 'review_plan', 'review_booking'];
export const pickupPlans = ['courier', 'company', 'collection'];
