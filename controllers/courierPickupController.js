import mongoose from 'mongoose';
import asyncHandler from '../middleware/asyncHandler.js';
import { updateCourierPickup } from '../utils/courierPickup.js';
import { ReservationError } from '../utils/orderReservations.js';

export const saveCourierPickup = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid order id.' });
  res.set('Cache-Control', 'no-store');
  try {
    const data = await updateCourierPickup({ ...req.body, orderId: req.params.id, actor: req.user });
    res.json({ success: true, data });
  } catch (error) {
    if (error instanceof ReservationError) return res.status(error.statusCode).json({ message: error.message });
    throw error;
  }
});
