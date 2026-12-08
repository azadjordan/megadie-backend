import mongoose from 'mongoose';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;

const lineSchema = new Schema({
  allocation: { type: objectId, required: true },
  product: { type: objectId, required: true },
  sku: String,
  name: String,
  unit: String,
  slot: { type: objectId, required: true },
  slotLabel: String,
  quantity: { type: Number, required: true },
  returned: { type: Number, default: 0 },
  previousReturned: { type: Number, default: 0 },
  alternates: { type: [new Schema({
    slot: objectId, label: String, quantity: Number, returned: Number, previousReturned: Number, reservedCbm: Number,
  }, { _id: false })], default: [] },
  issue: {
    type: new Schema({ kind: String, slot: objectId, quantity: Number, note: String, at: Date }, { _id: false }),
    default: undefined,
  },
  resolutions: { type: [new Schema({
    kind: String, quantity: Number, note: String, actor: objectId, actorName: String, at: Date,
  }, { _id: false })], default: [] },
}, { _id: false });

const alertSchema = new Schema({
  kind: String, nextAttemptAt: Date, sentAt: Date, attempts: Number, claim: String, leaseUntil: Date,
}, { _id: false });

const schema = new Schema({
  order: { type: objectId, required: true, index: true },
  orderNumber: { type: String, required: true },
  carton: String,
  assignee: { type: objectId, required: true },
  assigneeName: String,
  approvedBy: { type: objectId, required: true },
  approvedByName: String,
  stagingArea: String,
  custodyNote: String,
  state: { type: String, enum: ['active', 'completed', 'withdrawn'], default: 'active' },
  version: { type: Number, default: 0 },
  reservations: { type: [new Schema({
    allocation: objectId, product: objectId, slot: objectId, quantity: Number, picked: Number, unit: String,
  }, { _id: false })], required: true },
  lines: { type: [lineSchema], required: true },
  activity: { type: [new Schema({
    action: String, actor: objectId, name: String, at: Date, allocation: objectId,
    slot: objectId, previous: Number, quantity: Number, note: String,
  }, { _id: false })], default: [] },
  completedAt: Date,
  completedBy: objectId,
  completedByName: String,
  alert: { type: alertSchema, default: undefined },
}, { timestamps: true });

schema.index({ assignee: 1, state: 1, completedAt: -1 });
schema.index({ order: 1, state: 1 }, { unique: true, partialFilterExpression: { state: 'active' } });
schema.index({ 'alert.nextAttemptAt': 1 }, { sparse: true });

export default mongoose.model('StockReturn', schema);
