import { reservationId as id } from './orderReservationPlan.js';
import { deliveryWorkerId } from './deliveryAssignmentState.js';
import { deliveryIsOut } from './deliveryMovementState.js';
import { deliveryLocationReason, getDeliveryMissingFields } from './orderDelivery.js';

// Enable only after deploying compatible readers. Pausing edits leaves existing trips accessible.
export const fulfillmentEnabled = () => ['true', 'paused'].includes(process.env.FULFILLMENT_ENABLED);
export const editingPaused = () => process.env.FULFILLMENT_ENABLED === 'paused';
export const activeBooking = order => Boolean(order.courierBooking?.bookedAt &&
  (!order.deliveryMovement?.departedAt || order.courierBooking.bookedAt > order.deliveryMovement.departedAt));
export const ownerEligible = person => person?.isAdmin && person.canDeliverAsOwner;
export const manualReady = order => Boolean(order.manualPreparationAt && !order.packingSentAt && order.packedAt);
export const prepared = order => Boolean(order.packedAt && (order.packingSentAt || manualReady(order)));
export function disputedDriver(order) {
  if (!fulfillmentEnabled()) return false;
  if (deliveryIsOut(order)) return order.deliveryMovement.method !== 'company' ||
    Boolean(order.deliveryMovement.owner || (order.deliveryMovement.worker && id(order.deliveryMovement.worker) !== deliveryWorkerId(order)));
  return Boolean(deliveryPlan(order).conflict || activeBooking(order));
}
export const driverDestination = (order, details) => details && ({ ...details, notes: order.driverInstructions || '' });

export function deliveryPlan(order) {
  const worker = deliveryWorkerId(order);
  const owner = id(order.deliveryOwner);
  const person = worker || owner;
  const method = order.pickupPlan || (person ? 'company' : 'undecided');
  // A booking made before planned couriers were introduced can already carry an ID.
  const courier = id(order.deliveryCourier) || (method === 'courier' && activeBooking(order) ? id(order.courierBooking.courier) : '');
  const conflict = Boolean(worker && owner || person && method !== 'company' || courier && method !== 'courier');
  return { worker, owner, person, courier, method, conflict };
}

export function releaseProblem(order, person, { bookNow = false } = {}) {
  const plan = deliveryPlan(order);
  const booking = activeBooking(order);
  if (booking && (order.courierBooking.reviewRequiredAt || plan.method !== 'courier' || plan.person ||
      (plan.courier && plan.courier !== id(order.courierBooking.courier))))
    return 'Review the existing courier booking first.';
  if (plan.conflict) return 'Review conflicting delivery assignments.';
  if (!prepared(order)) return 'Confirm packing before handoff.';
  if (order.allocationStatus !== 'Allocated') return 'Review the reservations.';
  if (plan.method === 'company') {
    if (!plan.person || id(person) !== plan.person || !(plan.owner ? ownerEligible(person) : person?.isWorker))
      return 'Choose an available delivery person.';
    if (plan.worker) return deliveryLocationReason(order.deliveryDetails);
  } else if (plan.method === 'courier') {
    if (getDeliveryMissingFields(order.deliveryDetails).length) return 'Complete the courier destination first.';
    if (!booking && !bookNow) return 'Book the courier before handoff.';
  } else if (plan.method !== 'collection') return 'Choose a delivery method.';
  return '';
}

export function packingInstruction(order, actor) {
  if (!fulfillmentEnabled()) return '';
  const plan = deliveryPlan(order);
  if (deliveryIsOut(order)) return 'Out for delivery';
  if (plan.conflict || (activeBooking(order) && (plan.method !== 'courier' || order.courierBooking.reviewRequiredAt)))
    return 'Keep in store · Ask an admin';
  if (order.deliveryMovement?.returnedAt && !order.deliveryMovement.slotsReturnedAt && plan.method === 'undecided')
    return 'Keep in store · Await redelivery';
  if (plan.method === 'courier') {
    const booking = activeBooking(order) ? order.courierBooking : null;
    if (order.deliveryCourier?.isActive === false || booking?.courier?.isActive === false ||
        (booking && plan.courier && plan.courier !== id(booking.courier))) return 'Keep in store · Ask an admin';
    const name = booking?.courierName || order.deliveryCourier?.name;
    return name ? 'Keep ready for pickup by ' + name : 'Keep ready for courier pickup';
  }
  if (plan.method === 'collection') return 'Keep ready for customer collection';
  const person = order.deliveryOwner || order.deliveryWorker || (plan.worker && order.packingWorker);
  if (plan.person && (!person?.name || !(plan.owner ? ownerEligible(person) : person.isWorker))) return 'Keep in store · Ask an admin';
  if (!plan.person)
    return 'Delivery to be confirmed · Keep in store';
  return plan.worker === id(actor) ? 'You will deliver this order' : person.name + ' will collect this carton';
}

export function adminPlan(order, staff, pickup, couriers = []) {
  if (!fulfillmentEnabled()) return undefined;
  const data = { ...order, courierBooking: pickup?.booking ?? order.courierBooking };
  const plan = deliveryPlan(data);
  const driver = staff.find(p => id(p) === plan.person);
  const out = deliveryIsOut(order);
  const returned = order.deliveryMovement?.returnedAt && !order.deliveryMovement?.slotsReturnedAt;
  const booked = activeBooking(data);
  const providerId = booked ? id(data.courierBooking.courier) : plan.courier;
  const provider = couriers.find(c => id(c) === providerId);
  const unavailable = Boolean(order.status === 'Shipping' && !out && providerId && !provider?.isActive);
  const problem = unavailable ? 'Courier unavailable. Review the courier before pickup.' : releaseProblem(data, driver);
  const ready = prepared(order);
  let action = 'fulfillment';
  let label = plan.conflict ? 'Review delivery' : plan.method === 'courier' ? 'Courier pickup' :
    plan.method === 'collection' ? 'Customer collection' : plan.person && driver ? driver.name : 'Delivery undecided';
  if (order.stockReturn?.task) action = 'details';
  else if (['Delivered','Cancelled'].includes(order.status)) action = 'history';
  else if (out) action = 'receipt';
  else if (pickup?.state === 'review_booking' || (booked && unavailable)) action = 'review_booking';
  else if (order.status !== 'Shipping') action = 'details';
  else if (ready && !plan.conflict && pickup?.state === 'needs_pickup') action = 'arrange_pickup';
  else if (!problem) action = plan.method === 'collection' ? 'collection' : 'handoff';
  else if (!order.packedAt && order.manualPreparationAt && order.allocationStatus === 'Allocated') action = 'manual_ready';
  if (out) label = 'Out with ' + (order.deliveryMovement.handler || driver?.name || 'delivery team');
  if (returned && !plan.conflict && plan.method === 'undecided') label = 'Arrange redelivery';
  return { ...plan, label, action, ready, unavailable,
    provider: provider || null, courierName: booked ? data.courierBooking.courierName : provider?.name || '',
    returned: Boolean(returned), manual: Boolean(order.manualPreparationAt),
    driver: driver?.name, paused: editingPaused(), issue: !out && (ready || plan.conflict || unavailable) ? problem : '',
    canCopy: order.status === 'Shipping' && !out && !order.stockReturn?.task && !order.stockFinalizedAt &&
      !plan.conflict && !unavailable && plan.method === 'courier' &&
      (pickup?.state !== 'review_booking' || pickup.canKeepBooking === true) };
}

export function clearPlan(order) {
  order.pickupLocationPhoto = null;
  order.deliveryWorker = null;
  order.deliveryOwner = undefined;
  order.deliveryCourier = undefined;
  order.pickupPlan = 'undecided';
  order.preparationMode = order.packingSentAt ? 'prepare_only' : '';
  order.driverInstructions = undefined;
  order.courierBooking = undefined;
  order.courierPickupAlert = undefined;
}
