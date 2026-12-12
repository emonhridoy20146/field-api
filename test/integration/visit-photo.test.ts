import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';

// Contract 1.83.0: photos are linked to a visit after their upload finished (sync `visit_photo`); the item app
// builds before 1.83.0 send (`visit`, op update, only clientId + photoMediaIds) used to be refused every time.
let t: TestApp;
let customerId = '';
const FS = '01700000003';
const geo = { lat: 22.7106, lng: 90.3703, accuracyM: 9 };
const mut = (entity: string, payload: Record<string, unknown>, op = 'create') => ({ mutationId: randomUUID(), entity, op, payload });
const push = async (phone: string, ...mutations: ReturnType<typeof mut>[]) => {
  const c = await as(t, phone);
  const r = await c.post('/sync/push', { deviceId: `dev-${phone}`, mutations });
  expect(r.status).toBe(200);
  expectConforms('POST', '/sync/push', 200, r.body);
  return r.body.results as { result: string; entityId?: string; error?: { code: string } }[];
};
const photo = async (phone: string, seed: string) => {
  const c = await as(t, phone);
  const r = await c.post('/media/upload-url', { kind: 'visit_photo', contentType: 'image/jpeg', sizeBytes: 120_000, sha256: createHash('sha256').update(seed).digest('hex') });
  expect(r.status).toBe(201);
  return r.body.mediaId as string;
};
const photosOf = async (id: string) => ((await (await as(t, '01700000002')).get('/visits?limit=50')).body.items.find((v: { id: string }) => v.id === id).photoMediaIds as string[]);

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  customerId = (await getByErpId('100245'))!.id;
});
afterAll(async () => t.close());

describe('visit photos through sync', () => {
  const visitClientId = randomUUID();
  let visitId = '';
  let p1 = '';
  let p2 = '';

  it('`visit_photo` links the photos, skips ones already linked, and a replay changes nothing', async () => {
    const [v] = await push(FS, mut('visit', { clientId: visitClientId, customerId, checkInAt: '2026-11-15T03:30:00Z', outcome: 'not_home', geo }));
    expect(v!.result).toBe('applied');
    visitId = v!.entityId!;
    p1 = await photo(FS, 'p1');
    p2 = await photo(FS, 'p2');
    const link = mut('visit_photo', { visitClientId, photoMediaIds: [p1] });
    expect((await push(FS, link))[0]).toMatchObject({ result: 'applied', entityId: visitId });
    expect((await push(FS, link))[0]!.result).toBe('replayed');
    expect((await push(FS, mut('visit_photo', { visitClientId, photoMediaIds: [p1, p2] })))[0]!.result).toBe('applied');
    expect(await photosOf(visitId)).toEqual([p1, p2]);
  });

  it('the item older app builds send (`visit`, op update, clientId + photoMediaIds) links the photo too', async () => {
    const p3 = await photo(FS, 'p3');
    const [r] = await push(FS, mut('visit', { clientId: visitClientId, photoMediaIds: [p3] }, 'update'));
    expect(r).toMatchObject({ result: 'applied', entityId: visitId });
    expect(await photosOf(visitId)).toEqual([p1, p2, p3]);
  });

  it("refuses someone else's photo, a sixth photo, an unknown visit and another person's visit", async () => {
    const foreign = await photo('01700000004', 'p-other');
    const bad = await push(FS, mut('visit_photo', { visitClientId, photoMediaIds: [foreign] }));
    expect(bad[0]).toMatchObject({ result: 'rejected', error: { code: 'VALIDATION_FAILED' } });
    const more = [await photo(FS, 'p4'), await photo(FS, 'p5'), await photo(FS, 'p6')];
    expect((await push(FS, mut('visit_photo', { visitClientId, photoMediaIds: more })))[0]).toMatchObject({ result: 'rejected', error: { code: 'VALIDATION_FAILED' } });
    expect((await push(FS, mut('visit_photo', { visitClientId: randomUUID(), photoMediaIds: [p1] })))[0]).toMatchObject({ result: 'rejected', error: { code: 'NOT_FOUND' } });
    // the visit is fs1's; fs2 cannot attach to it
    expect((await push('01700000004', mut('visit_photo', { visitClientId, photoMediaIds: [foreign] })))[0]).toMatchObject({ result: 'rejected', error: { code: 'NOT_FOUND' } });
    expect((await push(FS, mut('visit_photo', { visitClientId, photoMediaIds: [] })))[0]).toMatchObject({ result: 'rejected', error: { code: 'VALIDATION_FAILED' } });
    expect(await photosOf(visitId)).toHaveLength(3);
  });
});

describe('sync push answers with the cash position (1.83.0)', () => {
  it('cash in hand after the batch, the same object a pull gives', async () => {
    const c = await as(t, FS);
    const r = await c.post('/sync/push', {
      deviceId: `dev-${FS}`,
      mutations: [mut('collection', { clientId: randomUUID(), customerId, amountPoisha: 120_000, method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: 'BRL01-FS014-261115-0601', geo })],
    });
    expect(r.status).toBe(200);
    expectConforms('POST', '/sync/push', 200, r.body);
    expect(r.body.results[0].result).toBe('applied');
    expect(r.body.cash).toMatchObject({ onHandPoisha: 120_000, todayCashPoisha: 120_000 });
    const pull = await c.get('/sync/pull?cursor=s_0');
    expect(r.body.cash).toEqual(pull.body.cash);
    // someone who may not record a deposit gets none
    const viewer = await (await as(t, '01700000006')).post('/sync/push', { deviceId: 'dev-01700000006', mutations: [] });
    expect(viewer.body.cash).toBeUndefined();
  });
});
