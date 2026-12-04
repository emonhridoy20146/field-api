import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let bm: ReturnType<typeof client>;
let fsA: ReturnType<typeof client>;
let branchA = '';
const login = async (phone: string, password = PW, deviceId?: string) => {
  const r = await t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
  return r;
};
const idem = () => ({ 'idempotency-key': randomUUID() });
const body = (over: Record<string, unknown> = {}) => ({
  branchId: branchA, name: { bn: 'রহিমা বেগম' }, fatherName: 'আব্দুল করিম', motherName: 'জোবেদা খাতুন', phone: '01700000011',
  address: { line: 'চরকাজল, গলাচিপা', upazila: 'Galachipa', district: 'Patuakhali' }, nid: '1990123456789',
  guarantor: { name: 'মোঃ সেলিম', phone: '01700000012', address: 'চরকাজল' },
  loan: { openingReceivablePoisha: 1_500_000, takenOn: '2026-08-01', maturityDate: '2027-07-31', plan: { instalmentAmountPoisha: 50_000, frequency: 'weekly', firstDueDate: '2026-12-17' } },
  ...over,
});

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA] = seeded.branches as [string, string];
  const tok = async (phone: string, dev?: string) => client(t.app, (await login(phone, PW, dev)).json().accessToken);
  sa = await tok('01700000101');
  await sa.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  // new staff in branch A only, a manager in B, a viewer: created fresh so the first-login rule is out of the way
  const mk = async (phone: string, role: string, branchIds: string[], code: string) => {
    const r = await sa.post(MF('/users'), { name: { bn: code }, phone, role, branchIds, employeeCode: code });
    const pw = r.body.temporaryPassword as string;
    const dev = `dev-${code}`;
    const first = await login(phone, pw, dev);
    if (first.statusCode === 403) {
      const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === r.body.user.id);
      await sa.post(MF(`/devices/${pending.id}/approve`));
    }
    const l = (await login(phone, pw, dev)).json();
    const c = client(t.app, l.accessToken);
    await c.post(MF('/auth/password/change'), { current: pw, next: 'Mf-Staff-Pass-9' });
    return client(t.app, (await login(phone, 'Mf-Staff-Pass-9', dev)).json().accessToken);
  };
  fsA = await mk('01700000301', 'mf_field_staff', [branchA], 'FSA');
  bm = await mk('01700000303', 'mf_branch_manager', [branchA], 'BMA');
  await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
  await sa.put(MF('/feature-flags/mf.module.collections'), { enabled: true, reason: 'test' });
  await sa.put(MF('/feature-flags/mf.module.visits'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});




const geo = { lat: 22.7, lng: 90.35, accuracyM: 8, mock: false, at: '2026-11-15T04:00:00Z' };
let cust = '';
const up = (over: Record<string, unknown> = {}) => ({ kind: 'visit_photo', contentType: 'image/jpeg', sizeBytes: 150_000, sha256: 'a'.repeat(63) + randomUUID().replace(/-/g, '')[0]!.replace(/[^a-f0-9]/, 'b'), capturedAt: '2026-11-15T04:00:00Z', ...over });

describe('MF-5d: media and visit photos', () => {
  it('setup: a customer', async () => {
    cust = (await sa.post(MF('/customers'), body(), idem())).body.id;
  });

  it('upload-url validates kind, type, size and hash; the same file twice is the same media id', async () => {
    expect((await fsA.post(MF('/media/upload-url'), up({ kind: 'gallery_pick' }))).status).toBe(400);
    expect((await fsA.post(MF('/media/upload-url'), up({ contentType: 'video/mp4' }))).status).toBe(400);
    expect((await fsA.post(MF('/media/upload-url'), up({ sizeBytes: 5_000_000 }))).status).toBe(400);
    expect((await fsA.post(MF('/media/upload-url'), up({ sha256: 'xyz' }))).status).toBe(400);
    const b = up();
    const r1 = await fsA.post(MF('/media/upload-url'), b);
    expect(r1.status).toBe(200);
    expect(r1.body.mediaId).toMatch(/^[0-9a-f]{24}$/);
    expect(r1.body.url).toBeTruthy();
    expect((await fsA.post(MF('/media/upload-url'), b)).body.mediaId).toBe(r1.body.mediaId);
  });

  it('confirm before the bytes are there is refused; the signed URL is 404 until confirmed; another user cannot confirm', async () => {
    const m = (await fsA.post(MF('/media/upload-url'), up())).body.mediaId as string;
    expect((await fsA.post(MF(`/media/${m}/confirm`), {})).status).toBe(422);
    expect((await fsA.get(MF(`/media/${m}/url`))).status).toBe(404);
    expect((await bm.post(MF(`/media/${m}/confirm`), {})).status).toBe(404);
  });

  it('a visit gets its photos through an update mutation; a media id that is not yours is refused', async () => {
    const vid = randomUUID();
    const mine = (await fsA.post(MF('/media/upload-url'), up())).body.mediaId as string;
    const theirs = (await bm.post(MF('/media/upload-url'), up())).body.mediaId as string;
    const first = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: vid, entity: 'visit', op: 'create', payload: { clientId: vid, customerId: cust, outcome: 'paid', geo }, clientTime: '2026-11-15T04:00:00Z' }] });
    expect(first.body.results[0].status).toBe('applied');
    const link = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'visit', op: 'update', payload: { clientId: vid, photoMediaIds: [mine] }, clientTime: '2026-11-15T04:01:00Z' }] });
    expect(link.body.results[0].status).toBe('applied');
    const visit = (await fsA.get(MF(`/visits/${first.body.results[0].entityId}`))).body;
    expect(visit.photos).toEqual([{ mediaId: mine }]);
    const foreign = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'visit', op: 'update', payload: { clientId: vid, photoMediaIds: [theirs] }, clientTime: '2026-11-15T04:02:00Z' }] });
    expect(foreign.body.results[0].status).toBe('rejected');
  });
});
