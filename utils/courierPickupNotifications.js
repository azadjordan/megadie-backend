import crypto from 'node:crypto';
import Order from '../models/orderModel.js';
import { courierPickupStateExpression } from './courierPickupState.js';
import sendTelegramAlert from './sendTelegramAlert.js';

const actionable = { $expr: { $eq: [courierPickupStateExpression, 'needs_pickup'] } };
const alertPath = 'courierPickupAlert';
const retryDelays = [30000, 120000, 600000, 1800000, 3600000];

export async function dispatchCourierPickupNotifications({
  send = message => sendTelegramAlert(message, { plainText: true, strict: true }),
  now: fixedNow, limit = 10,
} = {}) {
  for (let index = 0; index < limit; index++) {
    const now = fixedNow || new Date();
    const claim = crypto.randomUUID();
    const order = await Order.findOneAndUpdate({
      ...actionable, [alertPath + '.sentAt']: null, [alertPath + '.nextAttemptAt']: { $lte: now },
      $or: [{ [alertPath + '.leaseUntil']: null }, { [alertPath + '.leaseUntil']: { $lte: now } }],
    }, {
      $set: { [alertPath + '.claim']: claim, [alertPath + '.leaseUntil']: new Date(now.getTime() + 60000) },
      $inc: { [alertPath + '.attempts']: 1 },
    }, { new: true, timestamps: false, sort: { [alertPath + '.nextAttemptAt']: 1 } })
      .select('orderNumber +' + alertPath).lean();
    if (!order) break;
    const claimed = { _id: order._id, [alertPath + '.claim']: claim };
    const unset = { [alertPath + '.claim']: '', [alertPath + '.leaseUntil']: '' };
    const options = { timestamps: false };
    if (!await Order.exists({ ...claimed, ...actionable })) {
      await Order.updateOne(claimed, { $unset: unset }, options);
      continue;
    }
    try {
      const url = new URL('/admin/orders', process.env.FRONTEND_URL || 'https://www.megadie.com');
      url.searchParams.set('pickup', String(order._id));
      if (await send(`Order ${order.orderNumber} is packed. Arrange courier pickup.\n${url.href}`) !== true) {
        throw new Error('Telegram did not accept the message.');
      }
      await Order.updateOne(claimed, { $set: { [alertPath + '.sentAt']: now }, $unset: unset }, options);
    } catch {
      const delay = retryDelays[Math.min(order.courierPickupAlert.attempts - 1, retryDelays.length - 1)];
      await Order.updateOne(claimed, { $set: { [alertPath + '.nextAttemptAt']: new Date(now.getTime() + delay) }, $unset: unset }, options);
      console.error('Courier pickup alert queued for retry:', String(order._id));
    }
  }
}

export function startCourierPickupNotifications() {
  let running = false;
  const dispatch = async () => {
    if (running) return;
    running = true;
    try { await dispatchCourierPickupNotifications(); }
    catch { console.error('Could not process pending courier pickup alerts.'); }
    finally { running = false; }
  };
  setInterval(dispatch, 15000).unref();
  void dispatch();
}
