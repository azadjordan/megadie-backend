import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;
const stage = { type: String, enum: ['packed', 'delivered', 'pickup'], required: true };

const evidenceSchema = new mongoose.Schema({
  order: { type: ObjectId, required: true },
  actor: { type: ObjectId, required: true },
  actorName: { type: String, required: true },
  stage,
  attemptId: { type: String, required: true },
  sourceKey: { type: String, required: true, unique: true },
  mode: { type: String, enum: ['photos', 'unavailable'], required: true },
  note: { type: String, maxlength: 500 },
  photos: [{ type: ObjectId }],
  // Ordered with photos. Legacy records have no categories.
  categories: { type: [String], default: undefined },
  missing: { products: String, carton: String },
  packingSource: String,
  completedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});
evidenceSchema.index({ actor: 1, order: 1, stage: 1, attemptId: 1 }, { unique: true });

const photoSchema = new mongoose.Schema({
  order: { type: ObjectId, required: true },
  actor: { type: ObjectId, required: true },
  stage,
  attemptId: { type: String, required: true },
  revision: { type: Number, required: true },
  ready: { type: Boolean, default: false },
  evidence: { type: ObjectId },
  expiresAt: { type: Date, required: true },
  cleanupLeaseUntil: { type: Date },
});
photoSchema.index({ expiresAt: 1 });

export const WorkerEvidence = mongoose.model('WorkerEvidence', evidenceSchema);
export const WorkerEvidencePhoto = mongoose.model('WorkerEvidencePhoto', photoSchema);
