import asyncHandler from '../middleware/asyncHandler.js';
import { ReservationError } from '../utils/orderReservations.js';
import { evidenceAttemptStatus, getEvidencePhoto, getOrderEvidence, stageEvidencePhoto } from '../utils/workerEvidence.js';

const handle = work => asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { await work(req, res); }
  catch (error) {
    if (!(error instanceof ReservationError)) throw error;
    res.status(error.statusCode).json({ message: error.message });
  }
});

export const uploadEvidence = handle(async (req, res) => {
  const { orderId, stage, attemptId } = req.params;
  const revision = typeof req.query.revision === 'string' && /^\d+$/.test(req.query.revision) ? Number(req.query.revision) : -1;
  const photoRevision = typeof req.query.photoRevision === 'string' && /^\d+$/.test(req.query.photoRevision) ? Number(req.query.photoRevision) : -1;
  const photoId = await stageEvidencePhoto({ orderId, stage, attemptId, revision, photoRevision, actor: req.user, bytes: req.body });
  res.status(201).json({ data: { photoId } });
});

export const readEvidenceAttempt = handle(async (req, res) => {
  const status = await evidenceAttemptStatus({ ...req.params, actor: req.user });
  res.json({ data: { status } });
});

export const readOrderEvidence = handle(async (req, res) => {
  res.json({ data: await getOrderEvidence(req.query) });
});

export const readWorkerPhoto = handle(async (req, res) => {
  const photo = await getEvidencePhoto(req.params.photoId, req.query.pickupFor);
  res.set('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(photo);
});
