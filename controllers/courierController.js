import mongoose from 'mongoose';
import Courier from '../models/courierModel.js';
import asyncHandler from '../middleware/asyncHandler.js';

const fields = ['name', 'contactName', 'phoneNumber', 'whatsappNumber', 'notes'];
const view = ({ _id, name, contactName, phoneNumber, whatsappNumber, notes, isActive, version }) =>
  ({ _id, name, contactName, phoneNumber, whatsappNumber, notes, isActive, version });

export const listCouriers = asyncHandler(async (req, res) => {
  const couriers = await Courier.find().sort({ nameKey: 1 }).lean();
  res.json(couriers.map(view));
});

export const saveCourier = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const body = req.body;
  const allowed = id ? [...fields, 'isActive', 'version'] : fields;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key)) ||
      fields.some(key => Object.hasOwn(body, key) && typeof body[key] !== 'string') ||
      (Object.hasOwn(body, 'isActive') && typeof body.isActive !== 'boolean') ||
      !Object.keys(body).some(key => key !== 'version')) {
    return res.status(400).json({ message: 'Check the courier fields.' });
  }
  if (id && (!mongoose.isObjectIdOrHexString(id) || !Number.isSafeInteger(body.version))) {
    return res.status(400).json({ message: 'Provide a valid courier ID and version.' });
  }
  const courier = id ? await Courier.findById(id) : new Courier({ createdBy: req.user._id });
  if (!courier) return res.status(404).json({ message: 'Courier not found.' });
  const stale = () => res.status(409).json({ message: 'This courier changed. Reopen the latest record before saving.' });
  if (id && courier.version !== body.version) return stale();
  for (const field of [...fields, 'isActive']) {
    if (Object.hasOwn(body, field)) courier[field] = body[field];
  }
  courier.updatedBy = req.user._id;
  if (!courier.name?.trim()) return res.status(400).json({ message: 'Enter a courier name.' });
  try {
    await courier.save();
    res.status(id ? 200 : 201).json(view(courier));
  } catch (error) {
    if (error.name === 'VersionError' || error.name === 'DocumentNotFoundError') return stale();
    if (error.code === 11000) return res.status(409).json({ message: 'This name is already saved. Check inactive couriers or use a distinct name.' });
    if (error.name === 'ValidationError') return res.status(400).json({ message: Object.values(error.errors)[0].message });
    throw error;
  }
});
