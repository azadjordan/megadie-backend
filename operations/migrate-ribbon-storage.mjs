// One-time AE1 cutover. Run with MONGO_URI set. Preview by default.
// --backup /private/new-dir, then --apply /private/new-dir. --rollback requires
// the untouched post-migration state. Never restore old counts over new activity.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { computeFillPercent } from '../utils/slotOccupancy.js';
import { ribbonCbm, standardShelfCbm } from '../utils/ribbonStorage.js';

const [mode = '--preview', dir] = process.argv.slice(2);
assert(['--preview', '--backup', '--apply', '--rollback'].includes(mode));
if (mode !== '--preview') assert(dir && isAbsolute(dir));
const client = new mongoose.mongo.MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
const db = client.db();
const local = 'megadie_volume_test';
assert(db.databaseName === 'production-db' ||
  (db.databaseName === local && process.env.MONGO_URI.startsWith('mongodb://127.0.0.1:')));
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const key = x => String(x._id);
const byId = docs => new Map(docs.map(x => [key(x), x]));
const legacy = { '1/2 inch': 0.0001, '3/4 inch': 0.000175, '1 inch': 0.0002 };
const fields = { products: ['cbm'], slotitems: ['cbm'], slots: ['cbm', 'occupiedCbm', 'fillPercent'] };
const pick = (doc, keys) => Object.fromEntries(keys.map(k => [k, doc[k]]));
const snapshot = data => Object.fromEntries(Object.entries(fields).map(([name, keys]) =>
  [name, data[name].map(d => pick(d, ['_id', ...keys]))]));
const unchanged = ({ products, slots, slotitems, orderallocations, categories }) => digest({
  products: products.map(({ cbm, inventoryRevision, ...p }) => p),
  slots: slots.map(({ cbm, occupiedCbm, fillPercent, inventoryRevision, ...s }) => s),
  rows: slotitems.map(({ cbm, ...r }) => r), orderallocations, categories,
});

async function read(session) {
  for (const [name, states] of [['makespacejobs', ['active', 'paused', 'issue']],
    ['slotinspections', ['checking', 'pending']], ['stockreturns', ['active']]]) {
    assert(!await db.collection(name).findOne({ state: { $in: states } }, { session, projection: { _id: 1 } }),
      'Wait for outstanding work in ' + name);
  }
  const data = {};
  for (const name of ['categories', ...Object.keys(fields), 'orderallocations']) {
    const projection = name === 'orderallocations' ?
      { product: 1, order: 1, slot: 1, status: 1, qty: 1, pickedQty: 1 } : undefined;
    data[name] = await db.collection(name).find({}, { session, projection, batchSize: 2000 }).sort({ _id: 1 }).toArray();
  }
  return data;
}

function plan(data) {
  const categories = byId(data.categories);
  const products = byId(data.products);
  const slots = byId(data.slots);
  const units = new Map(), widths = {}, used = new Map();
  const before = snapshot(data);
  const after = snapshot(data);
  const labels = new Set();
  for (const slot of data.slots) {
    const floor = slot.unit === 'FLOOR';
    assert(slot.store === 'AE1' && slot.isActive !== false && !slot.slotInspection &&
      !slot.makeSpaceJob && !slot.returnCapacityCbm, 'Unexpected or held shelf ' + slot.label);
    assert(slot.label === slot.unit + slot.position + '-AE1');
    assert(floor ? slot.position === 1 && slot.cbm === 5 :
      /^[A-R]$/.test(slot.unit) && Number.isInteger(slot.position) && slot.position >= 1 && slot.position <= 16 &&
      [0.0101, standardShelfCbm].includes(slot.cbm), 'Unrecognized capacity ' + slot.label);
    labels.add(slot.label);
  }
  assert.equal(labels.size, 289);
  assert.equal(data.slots.length, 289);
  for (const [index, p] of data.products.entries()) {
    if (p.productType !== 'Ribbon' || p.packingUnit !== '100yd Roll') continue;
    const volume = ribbonCbm(p, categories.get(String(p.category)));
    assert(volume && [legacy[p.size], volume].includes(p.cbm), 'Unexpected profile ' + p.sku);
    widths[p.size] = (widths[p.size] || 0) + 1;
    units.set(key(p), volume);
    after.products[index].cbm = volume;
  }
  assert.deepEqual(widths, { '1/2 inch':396, '3/4 inch':394, '1 inch':405 });
  let rolls = 0, floorRolls = 0, rows = 0;
  for (const [index, row] of data.slotitems.entries()) {
    const slot = slots.get(String(row.slot)), product = products.get(String(row.product));
    assert(slot && product && Number.isSafeInteger(row.qty) && row.qty >= 0 &&
      Number.isFinite(product.cbm) && product.cbm >= 0 && Math.abs(row.cbm - product.cbm * row.qty) < 1e-8,
      'Invalid or stale row ' + key(row));
    if (units.has(key(product))) {
      after.slotitems[index].cbm = units.get(key(product)) * row.qty;
      rows++;
      rolls += row.qty;
      if (slot.unit === 'FLOOR') floorRolls += row.qty;
    }
    used.set(key(slot), (used.get(key(slot)) || 0) + after.slotitems[index].cbm);
  }
  const over = [];
  for (const [index, slot] of data.slots.entries()) {
    const next = after.slots[index];
    if (slot.unit !== 'FLOOR') next.cbm = standardShelfCbm;
    next.occupiedCbm = used.get(key(slot)) || 0;
    next.fillPercent = computeFillPercent(next.cbm, next.occupiedCbm);
    if (next.occupiedCbm > next.cbm + 1e-8) {
      assert(slot.label === 'P4-AE1' && Math.abs(next.occupiedCbm - 0.528) < 1e-8,
        'Unexpected overfill ' + slot.label);
      over.push(slot.label);
    }
  }
  return { before, after, summary: { widths, rows, rolls, floorRolls, over,
    allocations: data.orderallocations.length, invariant: unchanged(data) } };
}

function operations(current, target) {
  return Object.entries(fields).map(([name, keys]) => {
    const writes = [];
    for (const [index, doc] of current[name].entries()) {
      const planned = target[name][index];
      assert.equal(key(doc), key(planned));
      const changes = keys.filter(field => doc[field] !== planned[field]);
      if (!changes.length) continue;
      const update = { $set: pick(planned, changes) };
      if (name !== 'slotitems') update.$inc = { inventoryRevision: 1 };
      writes.push({ updateOne: { filter: doc, update } });
    }
    return [name, writes];
  });
}

async function run(session) {
  const data = await read(session);
  const { before, after, summary } = plan(data);
  const reverse = mode === '--rollback';
  const manifest = { db: db.databaseName, invariant: summary.invariant, before, after };
  if (mode === '--backup') {
    assert(Object.values(before).flat().every(d => Object.values(d).every(v => v != null)));
    mkdirSync(dir, { mode: 0o700 });
    for (const [name, docs] of Object.entries(data)) {
      const dump = Buffer.concat(docs.map(doc => mongoose.mongo.BSON.serialize(doc)));
      writeFileSync(join(dir, name + '.bson'), dump, { mode: 0o600, flag: 'wx' });
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
  }
  const write = reverse || mode === '--apply';
  const saved = write && JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const target = reverse ? saved.before : after;
  const commands = operations(before, target);
  const counts = Object.fromEntries(commands.map(([name, writes]) => [name, writes.length]));
  if (write) {
    assert.equal(saved.db, db.databaseName);
    assert.equal(saved.invariant, summary.invariant, 'Business data changed since backup');
    assert.equal(digest(saved.after), digest(after), 'Profile changed since backup');
    assert.equal(digest(reverse ? saved.after : saved.before), digest(before), 'Measurements changed since backup');
    for (const [name, writes] of commands) {
      if (!writes.length) continue;
      const result = await db.collection(name).bulkWrite(writes, { session });
      assert.equal(result.matchedCount, writes.length);
      assert.equal(result.modifiedCount, writes.length);
    }
    const check = await read(session);
    assert.equal(unchanged(check), summary.invariant);
    assert.equal(digest(snapshot(check)), digest(target));
  }
  return { mode, ...summary, counts };
}

try {
  await client.connect();
  const result = await client.withSession(session => session.withTransaction(() => run(session),
    { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, maxCommitTimeMS: 15000 }));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.name, error.message.replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[redacted]'));
  process.exitCode = 1;
} finally {
  await client.close();
}
