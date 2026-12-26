import asyncHandler from '../middleware/asyncHandler.js';
import { ReservationError } from '../utils/orderReservations.js';
import { listActiveWorkerWork } from '../utils/workerActiveWork.js';
import { makeSpaceAvailable, workerInventoryResume } from '../utils/makeSpace.js';

export const list = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const result = await listActiveWorkerWork(req.user, req.query);
    if (req.user.isWorker) {
      const [available, resume] = await Promise.all([makeSpaceAvailable(req.user._id), workerInventoryResume(req.user._id)]);
      if (available) result.makeSpaceAvailable = true;
      if (resume) result.inventoryResume = resume;
    }
    res.json(result);
  }
  catch (error) {
    if (!(error instanceof ReservationError)) throw error;
    res.status(error.statusCode).json({ message: error.message });
  }
});
