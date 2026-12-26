import mongoose from 'mongoose';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;
const item = new Schema({
  productId: objectId,
  name: String,
  sku: String,
  size: String,
  unit: String,
  image: String,
  quantity: Number,
  decision: String,
}, { _id: false });
const shelf = new Schema({
  slotId: { type: objectId, ref: 'Slot', required: true },
  label: String,
  expected: [item],
  actual: [item],
  draft: [item],
  observedAt: Date,
  correctionCount: Number,
  overCapacity: Boolean,
}, { _id: false });
const schema = new Schema({
  warehouse: { type: String, required: true },
  worker: { type: objectId, ref: 'User', required: true },
  workerName: String,
  organizeJob: { type: objectId, ref: 'MakeSpaceJob' },
  startKey: String,
  manualCounts: Boolean,
  startSlot: objectId,
  version: { type: Number, default: 0 },
  state: { type: String, enum: ['checking', 'pending', 'completed', 'cancelled'], default: 'checking' },
  shelves: [shelf],
  heldSlots: [objectId],
  identificationSlots: [objectId],
  completedAt: Date,
  attempts: { type: [new Schema({ key: String, signature: String }, { _id: false })], select: false },
}, { timestamps: true });

schema.index({ worker: 1, startKey: 1 }, { unique: true });
schema.index({ worker: 1, state: 1 });
schema.index({ warehouse: 1, state: 1, completedAt: -1 });
schema.index({ 'shelves.slotId': 1, completedAt: -1 });

export default mongoose.model('SlotInspection', schema);
