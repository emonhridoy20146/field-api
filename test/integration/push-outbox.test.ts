import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { MemoryPushSender, notify, setPushSender } from '../../src/modules/notifications/index.js';
import { OutboxModel, dispatchOutbox } from '../../src/core/events/outbox.js';
import { db } from '../../src/core/db/index.js';

let t: TestApp;
let s: Seeded;
const push = new MemoryPushSender();
const T1 = 'fcm-token-for-tests-push-outbox-00001';
const T2 = 'fcm-token-for-tests-push-outbox-00002';
const msg = { type: 'promise.due', title: { bn: 'ক', en: 'a' }, body: { bn: 'খ', en: 'b' } };
const queued = () => OutboxModel.countDocuments({ type: 'notifications.push', status: 'pending' });

beforeAll(async () => {
  t = await createTestApp(); // 10:00 Dhaka
  s = await seedBasics(t);
  setPushSender(push);
  expect((await (await as(t, '01700000003')).post('/devices/push-token', { deviceId: 'dev-01700000003', fcmToken: T1 })).status).toBe(204);
  expect((await (await as(t, '01700000004')).post('/devices/push-token', { deviceId: 'dev-01700000004', fcmToken: T2 })).status).toBe(204);
});
afterAll(async () => t.close());

describe('push through the outbox (C4, FR-NOT-001)', () => {
  it('a push that could not be delivered is sent again from the outbox, once', async () => {
    push.sent = [];
    push.unreachable.add(T1);
    await notify({ userIds: [s.fs1.id], ...msg });
    expect(push.sent.flatMap((x) => x.tokens)).toEqual([]);
    expect(await queued()).toBe(1);
    push.unreachable.clear();
    t.clock.advance(31_000);
    await dispatchOutbox();
    expect(push.sent.flatMap((x) => x.tokens)).toEqual([T1]);
    expect(await queued()).toBe(0);
    expect(await db().collection('notifications').countDocuments({ userId: s.fs1.id, pushed: true })).toBe(1);
  });

  it('a retry older than 2 hours is dropped (the item is in the app list anyway)', async () => {
    push.sent = [];
    push.unreachable.add(T1);
    await notify({ userIds: [s.fs1.id], ...msg });
    push.unreachable.clear();
    t.clock.advance(2 * 3600_000 + 60_000);
    await dispatchOutbox();
    expect(push.sent.flatMap((x) => x.tokens)).toEqual([]);
    expect(await queued()).toBe(0);
    t.clock.set('2026-11-15T04:00:00Z');
  });

  it('a long list is stored at once and pushed from the outbox, not inside the request', async () => {
    push.sent = [];
    const others = Array.from({ length: 30 }, () => new Types.ObjectId().toHexString());
    expect(await notify({ userIds: [s.fs1.id, s.fs2.id, ...others], ...msg })).toBe(32);
    expect(push.sent).toHaveLength(0);
    expect(await db().collection('notifications').countDocuments({ userId: s.fs2.id })).toBe(1);
    await dispatchOutbox();
    expect(push.sent.flatMap((x) => x.tokens).sort()).toEqual([T1, T2]);
    await dispatchOutbox();
    expect(push.sent).toHaveLength(1);
  });
});

describe('broadcast clientId (1.87.0, FR-NOT-005)', () => {
  it('the same broadcast sent again is the same broadcast; nobody is notified twice', async () => {
    const bm = await as(t, '01700000002');
    const clientId = randomUUID();
    const body = { title: { bn: 'সভা' }, body: { bn: 'কাল' }, clientId };
    const a = await bm.post('/broadcasts', body);
    expect(a.status).toBe(201);
    const b = await bm.post('/broadcasts', body);
    expect(b.status).toBe(201);
    expectConforms('POST', '/broadcasts', 201, b.body);
    expect(b.body.id).toBe(a.body.id);
    expect(await db().collection('broadcasts').countDocuments({ clientId })).toBe(1);
    expect(await db().collection('notifications').countDocuments({ userId: s.fs1.id, 'data.broadcastId': a.body.id })).toBe(1);
    expect((await bm.post('/broadcasts', { ...body, clientId: 'short' })).status).toBe(400);
    // two at once: still one
    const c2 = randomUUID();
    const both = await Promise.all([bm.post('/broadcasts', { ...body, clientId: c2 }), bm.post('/broadcasts', { ...body, clientId: c2 })]);
    expect(both[0]!.body.id).toBe(both[1]!.body.id);
  });
});
