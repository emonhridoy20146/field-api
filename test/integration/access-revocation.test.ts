import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, handIn, login, PASSWORD, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { mongoose } from '../../src/core/db/index.js';
import { dispatchOutbox } from '../../src/core/events/outbox.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';

/**
 * FR-AUTH-011, ADR-082 (1.79.0): deactivating a user or removing a phone takes effect at the NEXT request of a token
 * issued before it, on every route class the staff app uses (sync push, collections, media, location, tracking token,
 * refresh), with a specific 401 the app acts on. Money recorded offline in the disabled span is held for a manager,
 * never dropped (ADR-018).
 */
let t: TestApp;
let s: Seeded;
let customerId = '';
let seq = 0;

const db = () => mongoose.connection.db!;
const audits = (action: string, entityId?: string) => db().collection('audit_logs').find({ action, ...(entityId ? { entityId } : {}) }).toArray();
const geo = { lat: 22.7105, lng: 90.3702, accuracyM: 8 };

const collection = (code: string, recordedAt: string, over: Record<string, unknown> = {}) => ({
  clientId: randomUUID(),
  idempotencyKey: randomUUID(),
  customerId,
  amountPoisha: 50000,
  method: 'cash',
  receiptNo: `BRL01-${code}-261115-${String(++seq).padStart(4, '0')}`,
  recordedAt,
  deviceTime: recordedAt,
  geo,
  ...over,
});
const push = (deviceId: string, payloads: Record<string, unknown>[]) => ({
  deviceId,
  mutations: payloads.map((p) => ({ mutationId: p.clientId as string, entity: 'collection', op: 'create', payload: p, createdAt: p.recordedAt as string })),
});
const points = (deviceId: string) => ({ deviceId, points: [{ t: new Date(t.clock.now().getTime() - 60_000).toISOString(), lat: 22.7105, lng: 90.3702, acc: 10 }] });

async function appSession(phone: string, deviceId: string) {
  const l = await login(t.app, phone, { deviceId });
  return { c: client(t.app, l.accessToken, { 'x-device-id': deviceId }), ...l };
}

/** Every route class a phone uses, with a token issued before the change; all must answer `code`. */
async function expectAllRefused(c: ReturnType<typeof client>, deviceId: string, code: string, mediaId: string) {
  const calls = [
    await c.post('/sync/push', push(deviceId, [collection('FS014', '2026-11-15T03:58:00Z')])),
    await c.post('/collections', collection('FS014', '2026-11-15T03:58:00Z'), { 'idempotency-key': randomUUID() }),
    await c.post('/media/upload-url', { kind: 'selfie', contentType: 'image/jpeg', sizeBytes: 40_000, sha256: 'd'.repeat(64), capturedAt: '2026-11-15T03:59:00Z' }),
    await c.post(`/media/${mediaId}/confirm`),
    await c.post('/location/points', points(deviceId)),
    await c.post('/location/tracking-token'),
    await c.get('/sync/pull'),
    await c.get('/auth/me'),
  ];
  for (const r of calls) {
    expect(r.status).toBe(401);
    expect(r.body.code).toBe(code);
  }
  expectConforms('POST', '/sync/push', 401, calls[0]!.body);
}

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z' });
  // Several collections on one invoice in a day (OD-27), as in collections.test.ts.
  t.erp.allowSameDay = true;
  s = await seedBasics(t);
  await deltaSync();
  customerId = (await getByErpId('100246'))!.id;
  await applyAssignments([{ customerId, assigneeId: s.fs1.id }]);
});
afterAll(async () => t.close());

describe('deactivated user (FR-AUTH-011, FR-USER-002)', () => {
  const DEV = 'fs1-phone';
  let session: Awaited<ReturnType<typeof appSession>>;
  let mediaId = '';
  let trackingToken = '';

  it('works before the deactivation', async () => {
    session = await appSession(s.fs1.phone, DEV);
    expect((await session.c.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T03:00:00Z', geo })).status).toBe(201);
    const ok = await session.c.post('/sync/push', push(DEV, [collection('FS014', '2026-11-15T03:30:00Z')]));
    expect(ok.status).toBe(200);
    expect(ok.body.results[0].result).toBe('applied');
    mediaId = (await session.c.post('/media/upload-url', { kind: 'selfie', contentType: 'image/jpeg', sizeBytes: 41_000, sha256: 'e'.repeat(64), capturedAt: '2026-11-15T03:59:00Z' })).body.mediaId;
    expect(mediaId).toBeTruthy();
    const tt = await session.c.post('/location/tracking-token');
    expect(tt.status).toBe(200);
    trackingToken = tt.body.token;
  });

  it('a token issued before the deactivation is refused on every route class with 401 ACCOUNT_DISABLED', async () => {
    const before = await db().collection('collections').countDocuments({ collectorId: s.fs1.id });
    const sa = await as(t, s.sa.phone);
    expect((await sa.post(`/users/${s.fs1.id}/deactivate`, { reason: 'left the company' })).status).toBe(200);
    expect(await audits('user.deactivated', s.fs1.id)).toHaveLength(1);

    await expectAllRefused(session.c, DEV, 'ACCOUNT_DISABLED', mediaId);
    // The native service's tracking token is dead too (it never refreshes; it keeps its points buffered).
    const trk = await client(t.app, undefined, { authorization: `Tracking ${trackingToken}` }).post('/location/points', points(DEV));
    expect(trk.status).toBe(401);
    expect(trk.body.details.reason).toBe('TRACKING_TOKEN_INVALID');
    // Nothing was written by the refused calls.
    expect(await db().collection('collections').countDocuments({ collectorId: s.fs1.id })).toBe(before);
  });

  it('refresh is refused with ACCOUNT_DISABLED and audited; the right password says ACCOUNT_DISABLED, a wrong one does not', async () => {
    const r = await client(t.app).post('/auth/refresh', { refreshToken: session.refreshToken });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('ACCOUNT_DISABLED');
    expectConforms('POST', '/auth/refresh', 401, r.body);
    expect((await audits('auth.access_denied')).some((a) => (a.after as { code: string }).code === 'ACCOUNT_DISABLED')).toBe(true);

    const right = await client(t.app, undefined, { 'x-device-id': DEV }).post('/auth/login', { phone: s.fs1.phone, password: PASSWORD, client: 'app' });
    expect(right.status).toBe(401);
    expect(right.body.code).toBe('ACCOUNT_DISABLED');
    const wrong = await client(t.app, undefined, { 'x-device-id': DEV }).post('/auth/login', { phone: s.fs1.phone, password: 'not-the-password', client: 'app' });
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('is checked per request, not only through revoked sessions: a live session of an inactive user is refused', async () => {
    const sa = await as(t, s.sa.phone);
    expect((await sa.post(`/users/${s.fs1.id}/activate`)).status).toBe(200);
    const live = await appSession(s.fs1.phone, DEV);
    expect((await live.c.get('/auth/me')).status).toBe(200);
    // Flip the flag behind the API's back (as if the revoke handler had not run yet).
    await db().collection('users').updateOne({ _id: new mongoose.Types.ObjectId(s.fs1.id) }, { $set: { active: false } });
    const r = await live.c.post('/sync/push', push(DEV, []));
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('ACCOUNT_DISABLED');
    await db().collection('users').updateOne({ _id: new mongoose.Types.ObjectId(s.fs1.id) }, { $set: { active: true } });
    // A re-enabled account with an old (revoked) session gets the plain 401: just log in again.
    expect((await session.c.get('/auth/me')).body.code).toBe('UNAUTHENTICATED');
  });
});

describe('money recorded offline around a deactivation (ADR-082, ADR-018)', () => {
  const DEV = 'fs1-phone';
  it('before the deactivation → accepted; in the disabled span → held as a conflict for a manager; nothing dropped', async () => {
    t.clock.set('2026-11-15T05:00:00Z');
    expect((await (await as(t, s.sa.phone)).post(`/users/${s.fs1.id}/deactivate`, { reason: 'suspended' })).status).toBe(200);
    t.clock.set('2026-11-15T07:00:00Z');
    expect((await (await as(t, s.sa.phone)).post(`/users/${s.fs1.id}/activate`)).status).toBe(200);

    const { c } = await appSession(s.fs1.phone, DEV);
    const before = collection('FS014', '2026-11-15T04:40:00Z');
    const during = collection('FS014', '2026-11-15T05:20:00Z');
    const r = await c.post('/sync/push', push(DEV, [before, during]));
    expect(r.status).toBe(200);
    expectConforms('POST', '/sync/push', 200, r.body);
    expect(r.body.results[0]).toMatchObject({ result: 'applied', status: 'received' });
    expect(r.body.results[1]).toMatchObject({ result: 'conflict', status: 'conflict', conflict: { code: 'RECORDED_WHILE_DISABLED', resolutionHint: 'manager_review' } });
    const heldId = r.body.results[1].entityId as string;
    // 1.100.0: when the office was alerted; the collection's own conflict says the same
    expect(r.body.results[1].conflict.notifiedAt).toBe(t.clock.now().toISOString());
    const held = await c.get(`/collections/${heldId}`);
    expect(held.body.conflict).toMatchObject({ code: 'RECORDED_WHILE_DISABLED', resolutionHint: 'manager_review', notifiedAt: held.body.conflict.raisedAt });
    expectConforms('GET', '/collections/{id}', 200, held.body);

    // A replay of the same push answers the same (idempotent), never a second row.
    const again = await c.post('/sync/push', push(DEV, [during]));
    expect(again.body.results[0].entityId).toBe(heldId);
    expect(await db().collection('collections').countDocuments({ clientId: during.clientId })).toBe(1);

    const bm = await as(t, s.bm.phone);
    const conflicts = await bm.get('/collections/conflicts');
    expect(conflicts.body.items.map((i: { id: string }) => i.id)).toContain(heldId);
    expect((await audits('collection.conflict', heldId))).toHaveLength(1);

    // Deposited while held: not sent to the ERP.
    await handIn(c);
    await dispatchOutbox();
    expect((await c.get(`/collections/${heldId}`)).body.status).toBe('conflict');

    // The manager accepts it: posted with the phone's own idempotency key (never a server one).
    const key = randomUUID();
    const ok = await bm.post(`/collections/${heldId}/resolve`, { action: 'retry_post', reason: 'cash counted with the collector' }, { 'idempotency-key': key });
    expect(ok.status).toBe(200);
    const replay = await bm.post(`/collections/${heldId}/resolve`, { action: 'retry_post', reason: 'cash counted with the collector' }, { 'idempotency-key': key });
    expect(replay.status).toBe(200);
    await dispatchOutbox();
    expect((await c.get(`/collections/${heldId}`)).body.status).toBe('resolved_posted'); // in the ERP (POSTED_STATUSES)
    const row = await db().collection('collections').findOne({ _id: new mongoose.Types.ObjectId(heldId) });
    expect(row!.erp.key).toBe(during.idempotencyKey);
  });
});

describe('removed phone (FR-AUTH-011, FR-AUTH-007)', () => {
  const DEV = 'fs2-phone';
  let session: Awaited<ReturnType<typeof appSession>>;
  let mediaId = '';
  let deviceRowId = '';

  it('a token issued before the removal is refused on every route class with 401 DEVICE_REVOKED', async () => {
    t.clock.set('2026-11-15T08:00:00Z');
    session = await appSession(s.fs2.phone, DEV);
    expect((await session.c.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T07:30:00Z', geo })).status).toBe(201);
    mediaId = (await session.c.post('/media/upload-url', { kind: 'selfie', contentType: 'image/jpeg', sizeBytes: 42_000, sha256: 'f'.repeat(64), capturedAt: '2026-11-15T07:59:00Z' })).body.mediaId;
    const bm = await as(t, s.bm.phone);
    deviceRowId = (await bm.get(`/devices?userId=${s.fs2.id}`)).body.find((d: { deviceId: string }) => d.deviceId === DEV).id;
    expect((await bm.post(`/devices/${deviceRowId}/unbind`, { reason: 'phone lost' })).status).toBe(200);

    await expectAllRefused(session.c, DEV, 'DEVICE_REVOKED', mediaId);
    const r = await client(t.app).post('/auth/refresh', { refreshToken: session.refreshToken });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('DEVICE_REVOKED');
    expect((await audits('auth.access_denied')).some((a) => (a.after as { code: string }).code === 'DEVICE_REVOKED')).toBe(true);
  });

  it('the removed phone does not bind itself again at the next password login; it waits for approval', async () => {
    const again = await client(t.app, undefined, { 'x-device-id': DEV, 'x-client': 'staff-app/1.0.0 (android 10; Redmi 9A)' }).post('/auth/login', { phone: s.fs2.phone, password: PASSWORD, client: 'app' });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('DEVICE_NOT_APPROVED');
  });

  it('after approval, money recorded on the phone while it was removed is held for a manager', async () => {
    t.clock.set('2026-11-15T09:00:00Z');
    const bm = await as(t, s.bm.phone);
    expect((await bm.post(`/devices/${deviceRowId}/approve`)).status).toBe(200);
    const { c } = await appSession(s.fs2.phone, DEV);
    const before = collection('FS015', '2026-11-15T07:50:00Z');
    const during = collection('FS015', '2026-11-15T08:30:00Z');
    const r = await c.post('/sync/push', push(DEV, [before, during]));
    expect(r.body.results[0]).toMatchObject({ result: 'applied', status: 'received' });
    expect(r.body.results[1]).toMatchObject({ result: 'conflict', conflict: { code: 'RECORDED_WHILE_DISABLED' } });
  });

  it('is checked per request: a phone unbound without its sessions being revoked is still refused', async () => {
    const live = await appSession(s.fs2.phone, DEV);
    await db().collection('devices').updateOne({ deviceId: DEV }, { $set: { status: 'unbound' } });
    const r = await live.c.post('/location/points', points(DEV));
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('DEVICE_REVOKED');
  });
});
