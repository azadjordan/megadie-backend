import User from '../models/userModel.js';
import { samePackingCompletion } from './workerPickHistory.js';
import mongoose from 'mongoose';
import Order from '../models/orderModel.js';
import WorkerWork from '../models/workerWorkModel.js';
import { WorkerEvidence, WorkerEvidencePhoto } from '../models/workerEvidenceModel.js';
import { deliveryWorkerId } from './deliveryAssignmentState.js';
import { deliveryIsOut } from './deliveryMovementState.js';
import { ReservationError, transaction } from './orderReservations.js';
import { stockReturnLockReason } from './stockReturnState.js';
import { evidenceBucket, normalizeEvidencePhoto, readEvidencePhoto, removeEvidencePhoto, storeEvidencePhoto, workerEvidenceEnabled } from './workerEvidenceStorage.js';

const DAY = 86400000;
const MAX_PHOTOS = 4;
const validId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const validAttempt = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const validRevision = value => Number.isSafeInteger(value) && value >= 0;
const validStage = value => ['packed', 'delivered', 'pickup'].includes(value);
const fail = (message, status = 400) => { throw new ReservationError(message, status); };

export function completionEvidence(input, actor, stage) {
  if (actor.isAdmin) return null;
  if (input == null) {
    if (!workerEvidenceEnabled()) return null;
    fail('Reload the app to attach a photo or give a reason before confirming.');
  }
  if (!input || typeof input !== 'object' || !validAttempt(input.attemptId) || !['photos', 'unavailable'].includes(input.mode)) {
    fail('Take a photo or give a reason before confirming.');
  }
  const note = input.note ?? '';
  if (typeof note !== 'string' || note.trim().length > 500) fail('Keep the note within 500 characters.');
  const photos = input.photos ?? [];
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS || photos.some(photo => !validId(photo))
    || new Set(photos.map(photo => photo.toLowerCase())).size !== photos.length) fail('Choose up to four different photos.');
  if (input.mode === 'unavailable' && photos.length) fail('Check the photo selection.');
  if (input.mode === 'photos' && !photos.length) fail('Upload at least one photo before confirming.');
  const categories = input.categories ?? (stage === 'delivered' ? photos.map(() => 'delivery') : []);
  const allowed = stage === 'packed' ? ['products', 'carton', 'pickup_location'] : ['delivery'];
  if (!Array.isArray(categories) || categories.length !== photos.length || categories.some(c => !allowed.includes(c)))
    fail('Reload the app and choose a section for each photo.');
  if (categories.filter(c => c === 'pickup_location').length > 1) fail('Use one current pickup location photo.');
  const missing = {};
  if (stage === 'packed') {
    // Older clients may have one explicit reason covering all unavailable photos.
    const reasons = input.missing ?? (input.mode === 'unavailable' ? { products: note, carton: note } : {});
    if (!reasons || typeof reasons !== 'object' || Array.isArray(reasons) ||
      Object.keys(reasons).some(key => !['products','carton'].includes(key))) fail('Check the missing photo reasons.');
    for (const key of ['products', 'carton']) {
      const reason = reasons[key] ?? '';
      if (typeof reason !== 'string' || reason.trim().length > 500) fail('Keep each reason within 500 characters.');
      if (categories.includes(key)) {
        if (reason.trim()) fail('Choose a photo or a reason for each section.');
      } else {
        if (!reason.trim()) fail('Provide a ' + key + ' photo or a reason.');
        missing[key] = reason.trim();
      }
    }
  } else if (!photos.length && !note.trim()) fail('Enter a reason why you could not provide a photo.');
  return { attemptId: input.attemptId, mode: input.mode, note: note.trim(), categories, missing,
    photos: photos.map(photo => photo.toLowerCase()) };
}

const attemptFilter = ({ orderId, stage, actor, attemptId }) => ({ order: orderId, stage, actor: actor._id, attemptId });

export async function findCompletedEvidence({ orderId, stage, actor, proof, session }) {
  if (!proof) return null;
  const saved = await WorkerEvidence.findOne(attemptFilter({ orderId, stage, actor, attemptId: proof.attemptId })).session(session).lean();
  if (!saved) return null;
  if (saved.mode !== proof.mode || saved.note !== proof.note || saved.photos.map(String).join() !== proof.photos.join()
    || (saved.categories && saved.categories.join() !== proof.categories.join())
    || ['products','carton'].some(key => (saved.missing?.[key] || '') !== (proof.missing[key] || ''))) {
    fail('This confirmation was already recorded. Refresh the order before making another change.', 409);
  }
  if (!await WorkerWork.exists({ sourceKey: saved.packingSource || saved.sourceKey, active: true }).session(session)) {
    fail('This confirmation was recorded and later corrected. Refresh the order.', 409);
  }
  return saved;
}

export async function saveCompletionEvidence({ order, stage, actor, sourceKey, completedAt, expectedRevision, proof, session }) {
  if (!proof) return;
  const expiresAt = new Date(+completedAt + 90 * DAY);
  const [saved] = await WorkerEvidence.create([{
    ...attemptFilter({ orderId: order._id, stage, actor, attemptId: proof.attemptId }),
    sourceKey, actorName: actor.name, mode: proof.mode, note: proof.note, photos: proof.photos, categories: proof.categories,
    missing: proof.missing, packingSource: proof.packingSource, completedAt, expiresAt,
  }], { session });
  if (!proof.photos.length) return;
  const linked = await WorkerEvidencePhoto.updateMany({
    _id: { $in: proof.photos }, ...attemptFilter({ orderId: order._id, stage, actor, attemptId: proof.attemptId }),
    revision: expectedRevision, ready: true, evidence: null, expiresAt: { $gt: completedAt }, cleanupLeaseUntil: null,
  }, { $set: { evidence: saved._id, expiresAt } }, { session });
  if (linked.modifiedCount !== proof.photos.length) fail('A photo is no longer available. Reattach it and try again.', 409);
}

export async function stageEvidencePhoto({ orderId, stage, actor, attemptId, revision, photoRevision, bytes }) {
  if (!workerEvidenceEnabled()) fail('Photo uploads are unavailable. You can enter a reason instead.', 503);
  if (actor.isAdmin || !actor.isWorker) fail('This upload is available to the assigned worker.', 403);
  if (!validId(orderId) || !validStage(stage) || !validAttempt(attemptId) || !validRevision(revision)) fail('Invalid photo upload.');
  const order = await Order.findById(orderId).select('status stockFinalizedAt stockReturn packingWorker packingSentAt packedAt preparationMode deliveryWorker deliveryMovement +reservationRevision +pickupPhotoRevision').lean();
  const attempt = { orderId, stage, actor, attemptId };
  const assigned = stage === 'packed' || stage === 'pickup'
    ? order?.packingSentAt && String(order.packingWorker) === String(actor._id)
    : order && deliveryWorkerId(order) === String(actor._id);
  if (!assigned) fail('This task is no longer assigned to you.', 403);
  if (stage === 'pickup') {
    const saved = await WorkerEvidence.findOne(attemptFilter(attempt)).select('photos').lean();
    if (saved) return String(saved.photos[0]);
    if (!validRevision(photoRevision) || (order.pickupPhotoRevision || 0) !== photoRevision)
      fail('The pickup photo changed. Refresh Packed orders.', 409);
  }
  const validState = stage === 'pickup' ? Boolean(order.packedAt && !deliveryIsOut(order)) : stage === 'packed' ? !order.packedAt && !deliveryIsOut(order)
    : deliveryIsOut(order) && order.deliveryMovement?.method === 'company';
  if (!validState || order.status !== 'Shipping' || order.stockFinalizedAt || stockReturnLockReason(order)
    || (order.reservationRevision || 0) !== revision) fail('This order changed. Review the latest task before uploading.', 409);
  let jpeg;
  try { jpeg = await normalizeEvidencePhoto(bytes); }
  catch { fail('Choose a readable photo of up to 12 MB.', 422); }
  const photo = await WorkerEvidencePhoto.create({
    ...attemptFilter({ orderId, stage, actor, attemptId }), revision, expiresAt: new Date(Date.now() + DAY),
  });
  try { await storeEvidencePhoto(photo._id, jpeg); }
  catch { fail('Could not upload this photo. Please try again.', 503); }
  await WorkerEvidencePhoto.updateOne({ _id: photo._id }, { $set: { ready: true } });
  if (stage === 'pickup') return attachPickupPhoto(attempt, photo._id, revision, photoRevision);
  return String(photo._id);
}

// A later pickup photo is a separate attachment to the same packing receipt.
// It never changes that receipt, packing credit, or the original proof.
async function attachPickupPhoto(attempt, photoId, revision, photoRevision) {
  const { orderId, actor } = attempt;
  return transaction(async session => {
    const worker = await User.findOneAndUpdate({ _id: actor._id, isWorker: true, isAdmin: { $ne: true } },
      { $inc: { staffRevision: 1 } }, { new: true, session });
    if (!worker) fail('Your worker access changed.', 403);
    const saved = await WorkerEvidence.findOne(attemptFilter(attempt)).session(session).lean();
    if (saved) return String(saved.photos[0]);
    const order = await Order.findOneAndUpdate({
      _id: orderId, status: 'Shipping', stockFinalizedAt: null, 'stockReturn.task': null,
      packingSentAt: { $ne: null }, packingWorker: actor._id, packedAt: { $ne: null },
      // Check both revisions, but don't invalidate an admin's in-progress delivery arrangement.
      reservationRevision: revision || { $in: [0, null] },
      pickupPhotoRevision: photoRevision || { $in: [0, null] },
    }, { $set: { pickupLocationPhoto: photoId }, $inc: { pickupPhotoRevision: 1 } },
    { session, new: true, timestamps: false });
    if (!order || deliveryIsOut(order)) fail('Refresh Packed orders before adding a pickup photo.', 409);
    const receipt = await WorkerWork.findOne({ order: orderId, worker: actor._id, actor: actor._id,
      type: 'packed', active: true }).session(session).lean();
    if (!receipt || !samePackingCompletion(order.packedAt, receipt.completedAt))
      fail('This packing receipt is no longer current.', 409);
    await saveCompletionEvidence({ order, actor: worker, stage: 'pickup', expectedRevision: revision, session,
      sourceKey: 'pickup:' + photoId, completedAt: new Date(),
      proof: { packingSource: receipt.sourceKey, attemptId: attempt.attemptId, mode: 'photos', note: '',
        photos: [String(photoId)], categories: ['pickup_location'] } });
    return String(photoId);
  });
}

export async function evidenceAttemptStatus({ orderId, stage, attemptId, actor }) {
  if (!validId(orderId) || !validStage(stage) || !validAttempt(attemptId)) fail('Invalid confirmation attempt.');
  const saved = await WorkerEvidence.findOne(attemptFilter({ orderId, stage, actor, attemptId })).select('sourceKey packingSource').lean();
  if (!saved) return 'pending';
  return await WorkerWork.exists({ sourceKey: saved.packingSource || saved.sourceKey, active: true }) ? 'confirmed' : 'corrected';
}

function evidenceModeAt(proof, now) {
  return proof?.mode === 'photos' && +proof.expiresAt <= now ? 'expired' : proof?.mode;
}

export async function packingEvidenceModes(orderIds) {
  if (!orderIds.length) return new Map();
  const rows = await WorkerWork.aggregate([
    { $match: { order: { $in: orderIds }, type: 'packed', active: true, $expr: { $eq: ['$worker', '$actor'] } } },
    { $lookup: {
      from: WorkerEvidence.collection.name, localField: 'sourceKey', foreignField: 'sourceKey',
      pipeline: [{ $project: { _id: 0, mode: 1, expiresAt: 1, missing: 1 } }], as: 'proof',
    } },
    { $project: { _id: 0, order: 1, proof: { $first: '$proof' } } },
  ]);
  const now = Date.now();
  return new Map(rows.map(row => {
    const mode = evidenceModeAt(row.proof, now) || 'none';
    const partial = mode === 'photos' && (row.proof.missing?.products || row.proof.missing?.carton);
    return [String(row.order), partial ? 'partial' : mode];
  }));
}

export async function getOrderEvidence({ orderId, orderNumber }) {
  const number = typeof orderNumber === 'string' ? orderNumber.trim().toUpperCase() : '';
  if (orderId ? !validId(orderId) : !number || number.length > 60) fail('Enter a valid order reference.');
  const rows = await WorkerWork.find(orderId ? { order: orderId } : { orderNumber: number })
    .select('order orderNumber type worker actor completedAt active voidReason sourceKey')
    .populate('actor worker', 'name').sort({ completedAt: -1, _id: -1 }).lean();
  if (!rows.length) return { orderNumber: number, events: [], shareable: [] };
  const keys = rows.map(row => row.sourceKey);
  const evidence = await WorkerEvidence.find({ order: { $in: rows.map(row => row.order) },
    $or: [{ sourceKey: { $in: keys } }, { packingSource: { $in: keys } }] }).sort({ completedAt: -1 }).lean();
  const byEvent = new Map();
  const updatesBySource = new Map();
  const now = Date.now();
  for (const record of evidence) {
    if (!record.packingSource) {
      byEvent.set(record.sourceKey, record);
      continue;
    }
    const updates = updatesBySource.get(record.packingSource) || [];
    updates.push({ at: record.completedAt, actor: record.actorName,
      photoId: +record.expiresAt > now ? String(record.photos[0]) : null });
    updatesBySource.set(record.packingSource, updates);
  }
  const order = orderId && await Order.findById(orderId)
    .select('status deliveryMovement stockFinalizedAt stockReturn packedAt +pickupLocationPhoto').lean();
  const available = order?.status === 'Shipping' && !order.stockFinalizedAt && !stockReturnLockReason(order) && !deliveryIsOut(order);
  const shareable = [];
  const events = rows.map(row => {
    const proof = byEvent.get(row.sourceKey);
    const mode = evidenceModeAt(proof, now);
    const current = available && row.active && row.type === 'packed' && samePackingCompletion(order.packedAt, row.completedAt);
    const photos = proof && mode !== 'expired' ? proof.photos.map(String) : [];
    const categories = photos.length ? proof.categories : undefined;
    const updates = updatesBySource.get(row.sourceKey) || [];
    if (current) {
      photos.forEach((photoId, i) => {
        if (categories?.[i] === 'carton') shareable.push({ photoId, category: 'carton' });
      });
      const location = String(order.pickupLocationPhoto || '');
      if (location && (updates.some(update => update.photoId === location) ||
        photos.some((photoId, i) => photoId === location && categories?.[i] === 'pickup_location')))
        shareable.push({ photoId: location, category: 'pickup_location' });
    }
    return {
      id: String(row._id), stage: row.type, worker: row.worker?.name || proof?.actorName || '',
      actor: row.actor?.name || proof?.actorName || '', completedAt: row.completedAt, active: row.active, voidReason: row.voidReason,
      ...(updates.length ? { pickupUpdates: updates } : {}),
      evidence: !proof ? null : { mode, note: proof.note, photos,
        ...(categories ? { categories } : {}), ...(proof.missing && Object.keys(proof.missing).length ? { missing: proof.missing } : {}) },
    };
  });
  return { orderNumber: rows[0].orderNumber, events, shareable };
}

export async function getEvidencePhoto(photoId, pickupFor) {
  if (pickupFor !== undefined) {
    if (!validId(pickupFor)) fail('Choose an order.');
    const { shareable } = await getOrderEvidence({ orderId: pickupFor });
    if (!shareable?.some(item => item.photoId === photoId)) fail('Pickup photos changed. Refresh before sharing.', 409);
  }
  if (!validId(photoId)) fail('Photo unavailable.', 404);
  const photo = await WorkerEvidencePhoto.findOne({ _id: photoId, evidence: { $ne: null }, ready: true, expiresAt: { $gt: new Date() } }).select('_id').lean();
  if (!photo) fail('Photo unavailable or expired.', 404);
  try { return await readEvidencePhoto(photo._id); }
  catch (error) {
    if (error?.$metadata?.httpStatusCode === 404) fail('Photo unavailable or expired.', 404);
    fail('Could not load the photo. Try again.', 503);
  }
}

export async function cleanupWorkerEvidencePhotos(now = new Date()) {
  if (!evidenceBucket() || mongoose.connection.readyState !== 1) return;
  for (let index = 0; index < 50; index++) {
    const availableLease = { $or: [{ cleanupLeaseUntil: null }, { cleanupLeaseUntil: { $lte: now } }] };
    const lease = new Date(+now + 5 * 60000);
    const photo = await WorkerEvidencePhoto.findOneAndUpdate({ expiresAt: { $lte: now }, ...availableLease },
      { $set: { cleanupLeaseUntil: lease } }, { sort: { expiresAt: 1 }, new: true }).select('_id').lean();
    if (!photo) break;
    try {
      await removeEvidencePhoto(photo._id);
      await WorkerEvidencePhoto.deleteOne({ _id: photo._id, cleanupLeaseUntil: lease });
    } catch {
      console.error('Could not remove expired worker evidence photo:', String(photo._id));
    }
  }
}

export function startWorkerEvidenceCleanup() {
  if (!evidenceBucket()) return;
  let running = false;
  async function dispatch() {
    if (running) return;
    running = true;
    try { await cleanupWorkerEvidencePhotos(); }
    catch { console.error('Could not process worker evidence cleanup.'); }
    finally { running = false; }
  }
  setInterval(dispatch, 15 * 60000).unref();
  void dispatch();
}
