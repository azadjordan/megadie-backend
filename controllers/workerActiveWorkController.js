import asyncHandler from '../middleware/asyncHandler.js';
import { ReservationError } from '../utils/orderReservations.js';
import { listActiveWorkerWork } from '../utils/workerActiveWork.js';
import { makeSpaceAvailable } from '../utils/makeSpace.js';

export const list = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const result = await listActiveWorkerWork(req.user, req.query);
    if (req.user.isWorker && await makeSpaceAvailable(req.user._id)) result.makeSpaceAvailable = true;
    res.json(result);
  }
  catch (error) {
    if (!(error instanceof ReservationError)) throw error;
    res.status(error.statusCode).json({ message: error.message });
  }
});
