import mongoose from 'mongoose';

const phone = {
  type: String, default: '',
  match: [/^$|^\+[1-9]\d{7,14}$/, 'Enter a UAE phone number or include the international code.'],
};
const courierSchema = new mongoose.Schema({
  name: { type: String, required: true, maxlength: 120 },
  nameKey: { type: String, required: true, unique: true, select: false },
  contactName: { type: String, trim: true, maxlength: 120, default: '' },
  phoneNumber: phone,
  whatsappNumber: phone,
  notes: { type: String, trim: true, maxlength: 2000, default: '' },
  isActive: { type: Boolean, default: true, required: true },
  usageRevision: { type: Number, select: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true, optimisticConcurrency: true, versionKey: 'version' });

function normalizePhone(value) {
  const number = value.replace(/[\s().-]/g, '').replace(/^00/, '+');
  if (/^0[1-9]\d{7,8}$/.test(number)) return '+971' + number.slice(1);
  if (/^971[1-9]\d{7,8}$/.test(number)) return '+' + number;
  return number || value.trim();
}

courierSchema.pre('validate', function () {
  this.name = this.name?.trim().replace(/\s+/g, ' ');
  this.nameKey = this.name?.normalize('NFKC').toLowerCase();
  for (const key of ['phoneNumber', 'whatsappNumber']) {
    if (this[key]) this[key] = normalizePhone(this[key]);
  }
});

export default mongoose.model('Courier', courierSchema);
