// In-memory model doubles for the real planner, inspection and transfer services.
// No credentials, database connection, fixture writes or HTTP server required.
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import Slot from '../../models/slotModel.js';
import SlotItem from '../../models/slotItemModel.js';
import SlotInspection from '../../models/slotInspectionModel.js';
import Product from '../../models/productModel.js';
import User from '../../models/userModel.js';
import OrderAllocation from '../../models/orderAllocationModel.js';
import StockReturn from '../../models/stockReturnModel.js';
import InventoryMovement from '../../models/inventoryMovementModel.js';
import { InventoryDay, MakeSpaceCheck, MakeSpaceJob } from '../../models/makeSpaceJobModel.js';
import { getMove, makeSpaceOverview, startMove, updateMove } from '../../utils/makeSpace.js';

const oid = () => new mongoose.Types.ObjectId();
const eq = (a, b) => String(a) === String(b);
const matches = (a, b) => b?.$in ? b.$in.some(x => eq(x, a)) : eq(a, b);
function query(value, populated = value) {
  const chain = {
    select: () => chain, session: () => chain, sort: () => chain, limit: () => chain,
    populate: () => { value = populated; return chain; },
    lean: () => Promise.resolve(value?.toObject ? value.toObject() : value), then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

export function fixture(t, { from = [5, 3], to = [16, 0] } = {}) {
  const enabled = process.env.MAKE_SPACE_ENABLED;
  process.env.MAKE_SPACE_ENABLED = 'true';
  t.after(() => { if (enabled === undefined) delete process.env.MAKE_SPACE_ENABLED; else process.env.MAKE_SPACE_ENABLED = enabled; });
  const worker = { _id: oid(), name: 'Worker', isWorker: true };
  const products = ['UltraViolet', 'White'].map(color => ({ _id: oid(), color, productType: 'Ribbon', cbm: 0.001,
    name: color + ' Grosgrain 1 inch A+', sku: 'RIB|GRO|1-IN|' + color.toUpperCase() + '|028|A+|100YD-ROLL', packingUnit: '100yd Roll' }));
  const slots = ['E1-AE1', 'C5-AE1'].map((label, i) => ({ _id: oid(), store: 'AE1', isActive: true, label,
    unit: label[0], position: Number(label[1]), cbm: i ? 0.025 : 0.012, occupiedCbm: (i ? to : from).reduce((n,q) => n+q,0)*0.001,
    async save() { return this; } }));
  const stock = [from, to].flatMap((quantities, i) => quantities.map((qty, k) => qty && new SlotItem({
    product: products[k]._id, slot: slots[i]._id, qty, cbm: qty * 0.001,
  })).filter(Boolean));
  const jobs = [], inspections = [], movements = [], reserved = [];
  const find = (list, filter) => list.filter(row => Object.entries(filter).every(([key, value]) =>
    key === 'fitFailures.0' ? row.fitFailures.length : matches(row[key], value)));
  const mock = (...args) => t.mock.method(...args);
  mock(mongoose, 'startSession', async () => ({ withTransaction: cb => cb(), async endSession() {} }));
  mock(User, 'findOneAndUpdate', () => query(worker));
  let daily;
  mock(InventoryDay, 'findById', () => query(daily));
  mock(InventoryDay, 'findOneAndUpdate', (_, update) => query(daily ??= update.$setOnInsert));
  mock(MakeSpaceCheck, 'findOne', () => query(null));
  for (const [model, list] of [[SlotInspection, inspections], [MakeSpaceJob, jobs]]) {
    mock(model, 'findOne', filter => query(find(list, filter)[0]));
    mock(model, 'exists', filter => query(Boolean(find(list, filter).length)));
    mock(model, 'find', filter => query(filter.closedAt ? list.filter(job => job.closedAt >= filter.closedAt.$gte && job.placements.length && matches(job.state,filter.state)) : find(list, filter)));
    mock(model.prototype, 'save', async function () {
      await this.validate();
      if (!list.includes(this)) list.push(this);
      return this;
    });
  }
  mock(OrderAllocation, 'distinct', () => query(reserved));
  mock(OrderAllocation, 'exists', () => query(reserved.length));
  mock(StockReturn, 'find', () => query([]));
  mock(Slot, 'find', filter => query(slots.filter(s => !filter._id || matches(s._id, filter._id))));
  mock(Slot, 'findById', key => query(slots.find(s => eq(s._id, key))));
  mock(Slot, 'updateOne', async filter => {
    const s = slots.find(s => eq(s._id, filter._id));
    return { matchedCount: s && ['makeSpaceJob','slotInspection'].every(field => matches(s[field] ?? null, filter[field])) ? 1 : 0 };
  });
  mock(Slot, 'updateMany', async (filter, update) => {
    for (const s of find(slots, filter)) {
      Object.assign(s, update.$set);
      for (const key of Object.keys(update.$unset || {})) delete s[key];
    }
  });
  mock(Product, 'updateMany', async () => ({}));
  mock(Product, 'find', filter => query(find(products, filter)));
  mock(SlotItem, 'find', filter => {
    const rows = find(stock, filter);
    return query(rows, rows.map(r => ({ ...r.toObject(), product: products.find(p => eq(p._id, r.product)) })));
  });
  mock(SlotItem.prototype, 'save', async function () {
    this.cbm = this.qty * 0.001;
    if (!stock.includes(this)) stock.push(this);
    return this;
  });
  mock(SlotItem.prototype, 'deleteOne', async function () { stock.splice(stock.indexOf(this), 1); });
  mock(InventoryMovement, 'create', async rows => { movements.push(...rows); return rows; });
  const suggested = async () => (await makeSpaceOverview(worker)).routes;
  const start = async (checkVersion) => {
    const route = (await suggested()).find(r => eq(r.source.id, slots[0]._id));
    return startMove(worker, { checkVersion, workflow: 'organize', requestId: randomUUID(), sourceId: route.source.id,
      destinationId: route.steps[0].destination.id, token: route.token });
  };
  const get = () => getMove(worker, jobs[0]._id);
  const act = (action, args = {}) => updateMove(worker, jobs[0]._id, { action, version: jobs[0].version, requestId: randomUUID(), ...args });
  const sheets = () => inspections.at(-1).shelves.map(s => ({ slotId: String(s.slotId),
    items: s.expected.map(i => ({ productId: String(i.productId), sku: i.sku, quantity: i.quantity, decision: 'match' })) }));
  const counts = () => slots.map(s => products.map(p => stock.find(r => eq(r.product,p._id) && eq(r.slot,s._id))?.qty || 0));
  return { worker, slots, products, jobs, inspections, movements, reserved, suggested, start, get, act, sheets, counts,
    destinationId: String(slots[1]._id) };
}
