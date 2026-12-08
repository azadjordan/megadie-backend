import { randomUUID } from 'node:crypto';
import Order from '../models/orderModel.js';
import StockReturn from '../models/stockReturnModel.js';
import sendTelegramAlert from './sendTelegramAlert.js';

export async function dispatchStockReturnNotifications({
  send = message => sendTelegramAlert(message, { plainText: true, strict: true }), now = new Date(), limit = 10,
} = {}) {
  for (let index = 0; index < limit; index++) {
    const claim = randomUUID();
    const task = await StockReturn.findOneAndUpdate({
      'alert.sentAt': null, 'alert.nextAttemptAt': { $lte: now },
      $or: [{ 'alert.leaseUntil': null }, { 'alert.leaseUntil': { $lte: now } }],
    }, {
      $set: { 'alert.claim': claim, 'alert.leaseUntil': new Date(now.getTime() + 60000) },
      $inc: { 'alert.attempts': 1 },
    }, { new: true, timestamps: false, sort: { 'alert.nextAttemptAt': 1 } }).select('order orderNumber alert').lean();
    if (!task) return;
    const claimed = { _id: task._id, 'alert.claim': claim };
    const unset = { 'alert.claim': '', 'alert.leaseUntil': '' };
    if (!await Order.exists({ _id: task.order, status: 'Shipping', 'stockReturn.task': task._id })) {
      await StockReturn.updateOne(claimed, { $unset: { alert: '' } }, { timestamps: false });
      continue;
    }
    if (!await StockReturn.exists(claimed)) continue;
    try {
      const url = new URL('/admin/returns/' + task._id, process.env.FRONTEND_URL || 'https://www.megadie.com');
      const message = task.alert.kind === 'completed' ? 'Stock released. Review the order for closure.' : 'A return to slots needs your attention.';
      if (await send(`Order ${task.orderNumber} · ${message}\n${url.href}`) !== true) throw new Error('Telegram did not accept the return alert.');
      await StockReturn.updateOne(claimed, { $set: { 'alert.sentAt': now }, $unset: unset }, { timestamps: false });
    } catch {
      const delay = Math.min(3600000, 30000 * 2 ** Math.min(7, task.alert.attempts - 1));
      await StockReturn.updateOne(claimed, { $set: { 'alert.nextAttemptAt': new Date(now.getTime() + delay) }, $unset: unset }, { timestamps: false });
    }
  }
}

export function startStockReturnNotifications() {
  let running = false;
  const dispatch = async () => {
    if (running) return;
    running = true;
    try { await dispatchStockReturnNotifications(); }
    catch { console.error('Could not process pending stock return alerts.'); }
    finally { running = false; }
  };
  setInterval(dispatch, 15000).unref();
  void dispatch();
}
