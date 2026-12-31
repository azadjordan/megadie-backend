import { movementTarget, makeSpaceOverview } from '../utils/makeSpace.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers/organizeStockFixture.mjs';
import { organizePair, planOrganization } from '../utils/organizeStockPlanner.js';
import { updateInspection } from '../utils/slotInspection.js';
import { recentCount } from '../utils/slotWriteGuard.js';

test('verified slot counts expire exactly seven days after the physical count', () => {
  const counted = new Date('2026-12-28T12:30:00+04:00');
  const expires = Date.parse('2027-01-04T12:30:00+04:00');
  assert.equal(recentCount(counted, expires - 1), true);
  assert.equal(recentCount(counted, expires), false);
  assert.equal(recentCount(counted, expires + 1), false);
  assert.equal(recentCount(counted, +counted - 1), false);
  assert.equal(recentCount(undefined, expires - 1), false);
});

const slot = (label, contents, overrides = {}) => ({
  _id: label, label, store: 'AE1', unit: label[0], position: +label.slice(1), cbm: 50,
  occupied: Object.values(contents).reduce((a,b) => a+b,0),
  items: Object.entries(contents).map(([sku, quantity]) => ({ productId: sku, quantity, sku, color: sku.split('-')[0], unitCbm: 1 })),
  ...overrides,
});
const pair = (a,b) => organizePair([a,b], a.label, b.label);

test('controlled mixing frees a slot, preserves exact SKUs, and respects picking and volume limits', () => {
  const a = slot('L1', { White: 18 });
  const b = slot('L2', { Hunter: 26 });
  assert.equal(pair(a,b).frees, true);
  assert.equal(pair(a,b).grouped, 0);
  assert.equal(pair(a,slot('A1',{ White: 32 })), null);
  assert.equal(pair(a,slot('A1',{ White: 27 })).grouped, 1);
  assert.equal(pair(a,slot('A1',{ 'White-B+': 2 })), null);
  assert.equal(pair(a,slot('A1',{ Black: 33 })), null);
  assert.equal(pair(a,slot('A1',{ Red: 3, Green: 3, Blue: 4, Yellow: 1 })), null);
  for (const change of [{ unit: 'FLOOR' }, { store: 'AE2' }, { invalid: true }, { blocked: true },
    { makeSpaceJob: 'other' }, { slotInspection: 'check' }, { isActive: false }]) assert.equal(pair(a,{...b,...change}), null);
  const routes = planOrganization([a,b]).routes;
  assert.equal(routes.length,1);
  assert.equal(planOrganization([a,b], { failedKeys: [routes[0].steps[0].fitKey] }).routes.length,0);
  assert.equal(planOrganization([a,b], { skipped: ['L1'] }).dismissedAll,true);
});

test('whole-line matches simplify a shelf, and easy grouping can beat a burdensome mixed move', () => {
  const a = slot('D4', { KeyLime:1, NeonOrange:1, White:20 });
  const b = slot('D8', { KeyLime:18, NeonOrange:24 });
  assert.equal(pair(a,b).grouped,2);
  assert.equal(pair(a,b).frees,false);
  assert.equal(pair(a,b).added,0);
  const small = pair(slot('E1',{ Black:5, Green:20 }),slot('E2',{ Black:30 }));
  const large = pair(slot('E1',{ White:37 }),slot('R1',{ Green:2,Blue:6 }));
  assert.ok(small.score > large.score);
  assert.equal(pair(slot('E1',{ Green:1 }),slot('E2',{ Green:1, Red:1, Black:1, Blue:1, Pink:1 })).grouped,1);
});

test('inspection, transfer, repeat requests and final verification retain unrelated stock', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  assert.ok(id);
  assert.ok(f.slots.every(s => s.slotInspection && !s.makeSpaceJob));
  assert.equal((await f.get()).check.shelves[0].label, 'C5-AE1');
  await assert.rejects(f.act('place',{destinationId:f.destinationId}), /Finish checking/);
  await assert.rejects(updateInspection(f.worker, f.inspections[0]._id, { version:0, requestId:randomUUID(),action:'cancel' }), /Organize Stock/);
  const sheets = f.sheets();
  Object.assign(sheets[1].items[0], { quantity: 4, decision: 'confirmed' });
  const ready = await f.act('complete',{ sheets });
  assert.equal(ready.phase,'ready');
  assert.equal(ready.steps[0].items[0].quantity,4);
  assert.ok(f.slots.every(s => !s.slotInspection && s.makeSpaceJob));
  await assert.rejects(f.act('place',{ destinationId:f.destinationId }), /Review/);
  await f.act('begin',{verified:true});
  const payload = { destinationId:f.destinationId, version:2, requestId:randomUUID() };
  assert.equal((await f.act('place',payload)).phase,'verify');
  await f.act('place',payload);
  assert.deepEqual(f.counts(),[[0,3],[20,0]]);
  assert.deepEqual(f.movements.map(m=>m.type),['ADJUST_OUT','MOVE']);
  assert.ok(f.slots.every(s => s.makeSpaceJob));
  const saved = await f.act('finish',{verified:true});
  assert.equal(saved.closedReason,'grouped');
  assert.equal(saved.grouped,1);
  assert.equal((await makeSpaceOverview(f.worker)).progress.completed, 1);
  assert.ok(f.slots.every(s => !s.slotInspection && !s.makeSpaceJob));
});

test('corrected source now empty closes without inventing a transfer',async t => {
  const f = fixture(t);
  await f.start();
  const sheets = f.sheets();
  sheets[1].items.forEach(item => {item.quantity=0;item.decision='confirmed';});
  assert.equal((await f.act('complete',{sheets})).closedReason,'checked_only');
  assert.equal(f.movements.length,2);
  assert.ok(f.movements.every(m => m.type === 'ADJUST_OUT'));
  assert.ok(f.slots.every(s => !s.slotInspection && !s.makeSpaceJob));
});

test('pause releases clean shelves, resume rechecks, unresolved counts stay protected',async t => {
  const f = fixture(t);
  await f.start();
  await f.act('pause',{ sheets:f.sheets() });
  assert.ok(f.slots.every(s=>!s.slotInspection));
  await f.act('resume');
  assert.equal(f.inspections.length,2);
  const sheets=f.sheets();
  Object.assign(sheets[1].items[0], { quantity: 2, decision: 'different' });
  assert.equal((await f.act('pause',{sheets})).closedReason,'follow_up');
  assert.ok(f.slots[0].slotInspection && !f.slots[1].slotInspection);
  assert.equal(f.inspections.at(-1).state,'pending');
  assert.deepEqual(f.counts(),[[5,3],[16,0]]);
});

test('a partial transfer holds both slots through final verification and suppresses repeat suggestions',async t => {
  const f = fixture(t);
  await f.start();
  await f.act('complete',{sheets:f.sheets()});
  await f.act('begin',{verified:true});
  const partial = await f.act('place',{destinationId:f.destinationId,verified:true,
    quantities:[{productId:String(f.products[0]._id), quantity:2}]});
  assert.equal(partial.phase,'verify');
  assert.ok(f.slots.every(s => s.makeSpaceJob));
  assert.deepEqual(f.counts(),[[3,3],[18,0]]);
  const result = await f.act('finish',{verified:true});
  assert.equal(result.closedReason,'partial');
  assert.equal((await makeSpaceOverview(f.worker)).progress.completed, result.grouped ? 1 : 0);
  assert.equal(result.grouped,0);
  assert.deepEqual(await f.suggested(),[]);
});

test('a worker can reverse only a protected placement, once, with an audit trail',async t => {
  const f = fixture(t,{from:[0,3]});
  await f.start();
  await f.act('complete',{sheets:f.sheets()});
  await f.act('begin',{verified:true});
  await f.act('place',{destinationId:f.destinationId});
  const body={verified:true,version:3,requestId:randomUUID()};
  assert.equal((await f.act('restore',body)).closedReason,'restored');
  assert.equal((await makeSpaceOverview(f.worker)).progress.completed, 0);
  await f.act('restore',body);
  assert.deepEqual(f.counts(),[[0,3],[16,0]]);
  assert.equal(f.movements.length,2);
  assert.equal(f.movements[0].meta.attemptId, f.movements[1].meta.correctsAttempt);
  assert.ok(f.slots.every(s => !s.makeSpaceJob));
  await assert.rejects(f.act('restore',{verified:true}),/no longer accepts/);
});

test('reject changed plans and orders, support a destination-only check',async t => {
  const f = fixture(t);
  await f.start();
  const done = await f.act('destination_only',{sheets:[f.sheets()[0]]});
  assert.equal(done.closedReason,'no_stock_moved');
  assert.equal(f.inspections[0].shelves.length,1);
  assert.equal(f.inspections[0].state,'completed');
  assert.ok(f.slots.every(s=>!s.slotInspection && !s.makeSpaceJob));
  assert.deepEqual(await f.suggested(),[]);
});

test('a new hold or stale action cannot authorize a lift',async t => {
  const f=fixture(t);
  await f.start();
  await f.act('complete',{sheets:f.sheets()});
  await assert.rejects(f.act('begin',{version:0,verified:true}),/changed/);
  f.reserved.push(f.slots[0]._id);
  await assert.rejects(f.act('begin',{verified:true}),/shelves changed/);
  assert.equal(f.movements.length,0);
});

test('disappearing match never silently turns into a mixed placement',async t=>{
  const f=fixture(t,{from:[5,0],to:[15,2]});
  await f.start();
  const sheets=f.sheets();
  Object.assign(sheets[0].items[0], { quantity: 0, decision: 'confirmed' });
  const result=await f.act('complete',{sheets});
  assert.equal(result.closedReason,'checked_only');
  assert.deepEqual(f.counts(),[[5,0],[0,2]]);
});

test('recheck reclaims the pair for physical counts before placement', async t => {
  const f = fixture(t);
  await f.start();
  await f.act('complete',{sheets:f.sheets()});
  await f.act('begin',{verified:true});
  await assert.rejects(f.act('recheck'), /Confirm/);
  assert.equal((await f.act('recheck',{verified:true})).phase,'checking');
  assert.ok(f.slots.every(s => s.slotInspection && !s.makeSpaceJob));
  const sheets = f.sheets();
  Object.assign(sheets[1].items[0], { quantity: 4, decision: 'confirmed' });
  assert.equal((await f.act('complete',{sheets})).phase,'ready');
  assert.equal(f.movements.length,1);
  assert.ok(f.slots.every(s => !s.slotInspection && s.makeSpaceJob));
});

test('reserve thresholds and recent placement ranking', () => {
  assert.deepEqual([43,44,57,58].map(n => movementTarget(n,288)), [2,1,1,0]);
  assert.deepEqual([14,15,20].map(n => movementTarget(n,100)), [2,1,0]);
  assert.equal(movementTarget(0,0),0);
  const shelves = [slot('A1',{Blue:1}),slot('A2',{Blue:4})];
  assert.equal(planOrganization(shelves).routes[0].source.id,'A1');
  assert.equal(planOrganization(shelves,{recent:new Set(['A1:Blue'])}).routes[0].source.id,'A2');
});

test('manual checks reject bulk confirmation and destination-only corrections', async t => {
  const f = fixture(t);
  const overview = await makeSpaceOverview(f.worker, false);
  assert.equal('progress' in overview || 'inspections' in overview, false);
  assert.ok(overview.routes.length);
  await f.start();
  const sheets = f.sheets();
  delete sheets[0].items[0].decision;
  await assert.rejects(f.act('complete', { sheets }), /confirm/);
  Object.assign(sheets[0].items[0], { quantity: 18, decision: 'confirmed' });
  await assert.rejects(f.act('destination_only', { sheets: [sheets[0]] }), /both slots/);
  assert.equal(f.movements.length, 0);
  assert.deepEqual(f.counts(), [[5,3],[16,0]]);
});

test('independent missing source is corrected once and stops before destination', async t => {
  const f = fixture(t, { from: [0, 3] });
  await f.start(2);
  const [source] = f.sheets();
  Object.assign(source.items[0], { quantity: 0, decision: 'confirmed' });
  const done = await f.act('save_slot', { sheets: [source] });
  assert.equal(done.closedReason, 'checked_only');
  assert.equal(done.sourceResult, 'corrected');
  assert.deepEqual(f.counts(), [[0, 0], [16, 0]]);
  assert.deepEqual(f.movements.map(m => m.type), ['ADJUST_OUT']);
  assert.ok(f.slots.every(s => !s.slotInspection && !s.makeSpaceJob));
});

test('cleanup priority changes at 101 usable empties out of 288 without changing the accepted pair', () => {
  const source = slot('A1', { Blue: 1, A: 8, B: 8, C: 8, D: 8, E: 8, F: 8 });
  const target = slot('A2', { Blue: 4 });
  const original = pair(source, target);
  const empty = Array.from({ length: 101 }, (_, i) => slot('B' + i, {}));
  const held = Array.from({ length: 185 }, (_, i) => slot('C' + i, {}, { blocked: true }));
  const shelves = [source, target, ...empty, ...held, slot('F1', {}, { unit: 'FLOOR' }),
    slot('X1', {}, { isActive: false }), slot('Y1', {}, { store: 'AE2' })];
  const first = () => planOrganization(shelves).routes[0];
  assert.equal(first().score, original.score + 25);
  assert.equal(first().token, original.token);
  for (const change of [{ blocked: true }, { slotInspection: 'held' }, { makeSpaceJob: 'moving' },
    { invalid: true }, { cbm: 0 }]) {
    empty[0] = slot('B0', {}, change);
    shelves[2] = empty[0];
    assert.equal(first().score, original.score + 18);
    assert.equal(first().token, original.token);
  }
  assert.equal(planOrganization(shelves, { failedKeys: [original.steps[0].fitKey] }).routes.length, 0);
  assert.equal(planOrganization(shelves, { skipped: ['A1'] }).routes.length, 0);
});

test('cleanup bonus is capped by excess varieties and never rewards introducing new ones', () => {
  const source = slot('A1', { Blue: 1, Red: 1, A: 9, B: 9, C: 9, D: 9, E: 9 });
  const target = slot('A2', { Blue: 4, Red: 4 });
  const route = planOrganization([source, target]).routes[0];
  assert.equal(route.grouped, 2);
  assert.equal(route.score, pair(source, target).score + 18);
  const simple = [slot('D1', { White: 2 }), slot('D2', { Red: 5 })];
  assert.equal(planOrganization(simple).routes[0].score, pair(...simple).score);
});
