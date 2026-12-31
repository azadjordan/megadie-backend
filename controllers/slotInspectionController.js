import asyncHandler from '../middleware/asyncHandler.js';
import { ReservationError } from '../utils/slotWriteGuard.js';
import { inspectionOverview, startInspection, getInspection, updateInspection, searchInspectionProducts,
  adminInspectionOverview, adminInspectionHistory, workerInspectionHistory } from '../utils/slotInspection.js';

const handle = action => asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    res.json({ data: await action(req) });
  } catch (error) {
    if (!(error instanceof ReservationError)) throw error;
    res.status(error.statusCode).json({ message: error.message });
  }
});

export const overview = handle(req => inspectionOverview(req.user, req.query.progress !== '0'));
export const history = handle(req => workerInspectionHistory(req.user));
export const start = handle(req => startInspection(req.user, req.body || {}));
export const read = handle(req => getInspection(req.user, req.params.id));
export const update = handle(req => updateInspection(req.user, req.params.id, req.body || {}));
export const products = handle(req => searchInspectionProducts(req.user, req.params.id, req.query.q));
export const adminOverview = handle(() => adminInspectionOverview());
export const adminHistory = handle(req => adminInspectionHistory(req.params.id, req.query.page));
