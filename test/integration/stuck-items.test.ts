import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { as, client, createTestApp, handIn, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { OutboxModel, enqueue } from '../../src/core/events/outbox.js';
import { db } from '../../src/core/db/index.js';

// D4 (1.91.0, FR-REP-014): GET /reports/stuck-items.
let t: TestApp;
let s: Seeded;
let cust = '';
const ids: Record<string, string> = {};
const geo = { lat: 22.7106, lng: 90.3703, accuracyM: 9 };
const SA = '01700000001';
const BM = '01700000002';
const FS1 = '01700000003';
let n = 0;
const collect = (c: Awaited<ReturnType<typeof as>>, amountPoisha: number) =>
  c.post('/collections', { clientId: randomUUID(), customerId: cust, amountPoisha, method: 'cash', recordedAt: '2026-11-15T03:30:00Z', receiptNo: `BRL01-FS014-261115-${String(++n).padStart(4, '0')}`, geo }, { 'idempotency-key': randomUUID() });
const col = () => db().collection('collections');
type Item = { kind: string; entityId: string; userId: string | null; branchId: string | null; summary: { en: string; bn: string }; amountPoisha: number | null; count: number | null; ageMin: number };

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  t.erp.allowSameDay = true;
  s = await seedBasics(t);
  await deltaSync();
  cust = (await getByErpId('100246'))!.id;
  await applyAssignments([{ customerId: cust, assigneeId: s.fs1.id }]);
  const fs = await as(t, FS1);
  // a deposited collection the ERP later removed (OD-41)
  ids.reversed = (await collect(fs, 10000)).body.id;
  await handIn(fs);
  await col().updateOne({ _id: new Types.ObjectId(ids.reversed) }, { $set: { 'erp.reversed': true, 'erp.reversedAt': '2026-11-15T04:00:00Z' } });
  // failed, conflict, and stuck in posting
  for (const [k, status, minsAgo] of [['failed', 'posting_failed', 60], ['conflict', 'conflict', 120], ['posting', 'posting', 30], ['postingFresh', 'posting', 5]] as const) {
    ids[k] = (await collect(fs, 20000)).body.id;
    await col().updateOne({ _id: new Types.ObjectId(ids[k]) }, { $set: { status, statusHistory: [{ status, at: new Date(t.clock.now().getTime() - minsAgo * 60_000) }] } });
  }
  // old cash still in hand (3 days)
  ids.old = (await collect(fs, 5000)).body.id;
  await col().updateOne({ _id: new Types.ObjectId(ids.old) }, { $set: { recordedAt: new Date('2026-11-12T04:00:00Z'), businessDate: '2026-11-12' } });
  // a failed background task, a stale phone, a stuck selfie, a handover not applied
  await enqueue('notifications.push', { ids: [] });
  await enqueue('mf.something', { a: 1 });
  await OutboxModel.updateMany({ type: { $in: ['notifications.push', 'mf.something'] } }, { $set: { status: 'failed' } });
  await db().collection('device_sync_state').insertOne({ deviceId: 'dev-stale-1', userId: s.fs1.id, branchId: s.branchA, pendingReported: 4, lastPullAt: new Date('2026-11-13T04:00:00Z'), lastPushAt: null });
  await db().collection('attendance_events').insertOne({ userId: s.fs1.id, branchId: s.branchA, type: 'work_in', at: new Date('2026-11-15T03:00:00Z'), businessDate: '2026-11-15', flags: ['selfie_upload_stuck'], selfieMediaId: null, selfieDeleted: null, replacedBy: null, selfiePendingSince: new Date('2026-11-15T03:00:00Z') });
  await db().collection('handovers').insertOne({ branchId: s.branchA, fromUserId: s.fs1.id, toUserId: s.fs2.id, areaIds: [], customerIds: [], reason: 'leave', effectiveDate: '2026-11-14', endDate: null, status: 'accepted', createdBy: s.bm.id, expiresAt: new Date('2026-11-20'), decidedAt: new Date('2026-11-13'), appliedAt: null });
});
afterAll(async () => t.close());

describe('GET /reports/stuck-items (D4)', () => {
  it('401, 403, 400, 404 out of scope', async () => {
    expect((await client(t.app).get('/reports/stuck-items')).status).toBe(401);
    expect((await (await as(t, FS1)).get('/reports/stuck-items')).status).toBe(403);
    const bm = await as(t, BM);
    expect((await bm.get('/reports/stuck-items?kind=nope')).status).toBe(400);
    expect((await bm.get('/reports/stuck-items?limit=500')).status).toBe(400);
    const out = await bm.get(`/reports/stuck-items?branchId=${s.branchB}`);
    expect(out.status).toBe(404);
    expectConforms('GET', '/reports/stuck-items', 404, out.body);
  });

  it('lists every kind in scope, oldest first; branch-less work only for users who see every branch', async () => {
    const bm = await as(t, BM);
    const r = await bm.get('/reports/stuck-items');
    expect(r.status).toBe(200);
    expectConforms('GET', '/reports/stuck-items', 200, r.body);
    const items = r.body.items as Item[];
    expect(r.body.counts).toMatchObject({ collection_posting_stuck: 1, collection_failed: 1, collection_conflict: 1, cash_not_deposited: 1, deposit_has_not_counted: 1, outbox_failed: 0, device_sync_stale: 1, selfie_upload_stuck: 1, handover_not_applied: 1 });
    expect(items.find((i) => i.kind === 'collection_posting_stuck')!.entityId).toBe(ids.posting); // the 5-minute one is not stuck yet
    expect(items.find((i) => i.kind === 'cash_not_deposited')).toMatchObject({ userId: s.fs1.id, amountPoisha: 5000, count: 1 });
    expect(items.find((i) => i.kind === 'deposit_has_not_counted')).toMatchObject({ amountPoisha: 10000, count: 1 });
    expect(items.find((i) => i.kind === 'device_sync_stale')).toMatchObject({ entityId: 'dev-stale-1', count: 4 });
    const since = items.map((i) => (i as unknown as { since: string }).since);
    expect([...since].sort()).toEqual(since);
    // no phone numbers in any summary
    expect(JSON.stringify(items.map((i) => i.summary))).not.toMatch(/017\d{8}/);

    const sa = await as(t, SA);
    const all = await sa.get('/reports/stuck-items?kind=outbox_failed');
    expect(all.body.items).toHaveLength(1); // microfinance types are left out
    expect(all.body.items[0]).toMatchObject({ kind: 'outbox_failed', entityId: 'notifications.push', branchId: null, count: 1 });
    expect((await sa.get(`/reports/stuck-items?kind=outbox_failed&branchId=${s.branchA}`)).body.items).toHaveLength(0);
  });

  it('pages with a cursor; counts cover the whole filter', async () => {
    const bm = await as(t, BM);
    const p1 = await bm.get('/reports/stuck-items?limit=3');
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.nextCursor).toEqual(expect.any(String));
    const p2 = await bm.get(`/reports/stuck-items?limit=3&cursor=${encodeURIComponent(p1.body.nextCursor)}`);
    expect(p2.body.items[0].entityId).not.toBe(p1.body.items[0].entityId);
    expect(p2.body.counts).toEqual(p1.body.counts);
    const only = await bm.get('/reports/stuck-items?kind=collection_failed');
    expect(only.body.items.map((i: Item) => i.entityId)).toEqual([ids.failed]);
  });
});
