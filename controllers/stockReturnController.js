import mongoose from 'mongoose';
import asyncHandler from '../middleware/asyncHandler.js';
import { ReservationError } from '../utils/orderReservations.js';
import {
  changeStockReturn, listRecentReturns, previewStockReturn, readStockReturn, returnSlotChoices, startStockReturn,
} from '../utils/stockReturn.js';

const handle = work => asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.params.id && !mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid return reference.' });
  try { res.json(await work(req)); }
  catch (error) {
    if (error instanceof ReservationError) return res.status(error.statusCode).json({ message: error.message });
    throw error;
  }
});

export const preview = handle(async req => ({ data: await previewStockReturn(req.params.id) }));
export const start = handle(async req => ({ data: await startStockReturn(req.params.id, req.user, req.body || {}) }));
export const read = handle(async req => ({ data: await readStockReturn(req.params.id, req.user) }));
export const change = handle(async req => ({ data: await changeStockReturn(req.params.id, req.user, req.body || {}) }));
export const slots = handle(async () => ({ data: await returnSlotChoices() }));
export const recent = handle(req => listRecentReturns(req.user, /^[1-9]\d{0,4}$/.test(req.query.page || '') ? Number(req.query.page) : 1, req.user.isAdmin && req.query.all === '1'));
