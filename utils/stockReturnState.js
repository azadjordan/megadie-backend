export function stockReturnLockReason(order, { closing = false } = {}) {
  if (!order?.stockReturn?.task || order.status === 'Cancelled') return '';
  if (order.stockReturn.releasedAt) return closing ? '' : 'Stock was released. Close the order or resume fulfillment from its return record.';
  return 'A return to slots is in progress. Open the return task before changing this order.';
}

export function returnLineRemaining(line) {
  return line.quantity - line.returned - line.alternates.reduce((sum, destination) => sum + destination.returned, 0) -
    line.resolutions.reduce((sum, resolution) => sum + resolution.quantity, 0);
}

export const returnSummary = task => ({
  checked: task.lines.filter(line => !line.issue && returnLineRemaining(line) === 0).length,
  total: task.lines.length,
  issues: task.lines.filter(line => line.issue).length,
});

export const returnOnHoldExpression = { $ne: [{ $ifNull: ['$stockReturn.task', null] }, null] };
