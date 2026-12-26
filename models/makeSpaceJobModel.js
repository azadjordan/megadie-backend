import mongoose from 'mongoose';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;
const embedded = { _id: false };
const location = new Schema({ id: objectId, label: String }, embedded);
const item = new Schema({
  productId: objectId, name: String, sku: String, size: String, image: String, unit: String, unitCbm: Number, quantity: Number,
}, embedded);
const stop = new Schema({ destination: location, items: [item], fitKey: String }, embedded);
const attempt = new Schema({ key: String, action: String, signature: String }, embedded);
const placement = new Schema({ destination: location, items: [item], at: Date, actor: objectId, attemptId: String }, embedded);
const issue = new Schema({ kind: String, note: String, at: Date, previousState: String, placementIndex: Number }, embedded);

const jobSchema = new Schema({
  warehouse: { type: String, required: true },
  worker: { type: objectId, ref: 'User', required: true },
  workerName: String,
  // No phase on legacy Make Space jobs. Keep their original recovery workflow.
  phase: { type: String, enum: ['checking', 'ready', 'moving', 'verify', 'done'] },
  staged: Boolean,
  sourceInspection: objectId,
  sourceCountAt: Date,
  destinationCountAt: Date,
  sourceResult: String,
  destinationResult: String,
  reconcileOnly: Boolean,
  inspection: { type: objectId, ref: 'SlotInspection' },
  sourceBefore: { type: [item], default: undefined },
  destinationBefore: { type: [item], default: undefined },
  grouped: Number,
  partial: Boolean,
  source: location,
  startKey: String,
  startToken: String,
  version: { type: Number, default: 0 },
  state: { type: String, enum: ['active', 'paused', 'issue', 'closed', 'freed'], default: 'active' },
  claimedSlots: [objectId],
  steps: [stop],
  originalSteps: [stop],
  placements: [placement],
  attempts: { type: [attempt], select: false },
  issue,
  resolutions: [new Schema({ kind: String, note: String, at: Date, actor: objectId,
    productId: objectId, quantity: Number, correctsAttempt: String, from: location, to: location }, embedded)],
  fitFailures: [new Schema({ key: String, at: Date }, embedded)],
  planToken: String,
  closedAt: Date,
  closedReason: String,
}, { timestamps: true });
jobSchema.index({ warehouse: 1, closedAt: -1 });
jobSchema.index({ worker: 1, startKey: 1 }, { unique: true });
jobSchema.index({ worker: 1, state: 1, updatedAt: -1 });
jobSchema.index({ warehouse: 1, state: 1, updatedAt: -1 });

const checkSchema = new Schema({
  worker: { type: objectId, ref: 'User', required: true },
  workerName: String,
  warehouse: String,
  day: String,
  checkedAt: Date,
  suggestions: Boolean,
  skipped: [objectId],
});
checkSchema.index({ worker: 1, warehouse: 1, day: 1 }, { unique: true });
checkSchema.index({ warehouse: 1, day: 1 });

export const MakeSpaceJob = mongoose.model('MakeSpaceJob', jobSchema);
export const MakeSpaceCheck = mongoose.model('MakeSpaceCheck', checkSchema);

// The built-in unique _id makes concurrent first visits share a single target.
export const InventoryDay = mongoose.model('InventoryDay', new Schema({
  _id: String, warehouse: String, day: String, total: Number, empty: Number, target: Number,
}));
