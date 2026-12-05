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



const geo = (lat: number, lng: number, mock = false) => ({ lat, lng, accuracyM: 8, mock, at: '2026-11-15T04:00:00Z' });
const visit = (over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), customerId: cust, outcome: 'paid', geo: geo(22.7, 90.35), ...over });
let cust = '';
const relogin = async () => {
  fsA = client(t.app, (await login('01700000301', 'Mf-Staff-Pass-9', 'dev-FSA')).json().accessToken);
  bm = client(t.app, (await login('01700000303', 'Mf-Staff-Pass-9', 'dev-BMA')).json().accessToken);
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
};

describe('MF-5a: visits and notes', () => {
  it('setup: a customer with a pin', async () => {
    const r = await sa.post(MF('/customers'), body(), idem());
    cust = r.body.id;
    expect((await sa.post(MF(`/customers/${cust}/location`), { lat: 22.7, lng: 90.35 })).status).toBe(200);
  });

  it('records a visit near the pin; a replay returns the same row; the same key with other content is IDEMPOTENCY_MISMATCH', async () => {
    const b = visit();
    const r1 = await fsA.post(MF('/visits'), b);
    expect(r1.status).toBe(201);
    expect(r1.body.flags).not.toContain('far_from_pin');
    expect(r1.body.distanceToPinM).toBeLessThan(5);
    const r2 = await fsA.post(MF('/visits'), b);
    expect(r2.status).toBe(200);
    expect(r2.body.id).toBe(r1.body.id);
    expect((await fsA.post(MF('/visits'), { ...b, outcome: 'refused' })).status).toBe(409);
  });

  it('flags far_from_pin, mock_location, no_location and a same-day repeat; none of them blocks', async () => {
    const far = await fsA.post(MF('/visits'), visit({ geo: geo(22.8, 90.45) }));
    expect(far.status).toBe(201);
    expect(far.body.flags).toEqual(expect.arrayContaining(['far_from_pin', 'same_day_repeat']));
    expect((await fsA.post(MF('/visits'), visit({ geo: geo(22.7, 90.35, true) }))).body.flags).toContain('mock_location');
    expect((await fsA.post(MF('/visits'), visit({ geo: undefined }))).body.flags).toContain('no_location');
  });

  it('rejects an outcome outside the setting list; an unknown or out-of-scope customer is 404', async () => {
    expect((await fsA.post(MF('/visits'), visit({ outcome: 'dancing' }))).status).toBe(400);
    expect((await fsA.post(MF('/visits'), visit({ customerId: '000000000000000000000000' }))).status).toBe(404);
  });

  it('check-out is idempotent and only for the visitor; the manager lists visits of the branch, the staff only own', async () => {
    const v = (await fsA.post(MF('/visits'), visit())).body;
    expect((await fsA.post(MF(`/visits/${v.id}/checkout`), {})).body.checkOutAt).toBeTruthy();
    expect((await bm.post(MF(`/visits/${v.id}/checkout`), {})).status).toBe(403);
    const mine = await fsA.get(MF('/visits?limit=50'));
    const all = await bm.get(MF(`/visits?customerId=${cust}&limit=50`));
    expect(mine.body.items.length).toBeGreaterThan(0);
    expect(all.body.items.length).toBeGreaterThanOrEqual(mine.body.items.length);
    // the office list names the member and the branch (1.73.0)
    expect(all.body.items[0].customer.name.bn).toBeTruthy();
    expect(all.body.items[0].customer.code).toBeTruthy();
    expect(all.body.items[0].branch.code).toBeTruthy();
    const sum = (await bm.get(MF('/visits/summary'))).body;
    expect(sum.total).toBeGreaterThan(0);
    expect(Object.values(sum.byOutcome as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(sum.total);
    expect(sum.farFromPin).toBeGreaterThan(0);
    expect((await bm.get(MF('/visits?flag=far_from_pin'))).body.items.every((x: { flags: string[] }) => x.flags.includes('far_from_pin'))).toBe(true);
  });

  it('notes: add, replay, edit by the author inside 15 minutes, never by another; edit window closes', async () => {
    const b = { clientId: randomUUID(), category: 'general', text: 'বাড়িতে ছিলেন' };
    const n1 = await fsA.post(MF(`/customers/${cust}/notes`), b);
    expect(n1.status).toBe(201);
    expect((await fsA.post(MF(`/customers/${cust}/notes`), b)).status).toBe(200);
    expect((await fsA.post(MF(`/customers/${cust}/notes`), { ...b, text: 'other' })).status).toBe(409);
    expect((await fsA.patch(MF(`/notes/${n1.body.id}`), { text: 'সংশোধিত' })).body.text).toBe('সংশোধিত');
    expect((await bm.patch(MF(`/notes/${n1.body.id}`), { text: 'x' })).status).toBe(403);
    t.clock.advance(16 * 60_000);
    await relogin();
    expect((await fsA.patch(MF(`/notes/${n1.body.id}`), { text: 'late' })).status).toBe(422);
    const list = await bm.get(MF(`/customers/${cust}/notes`));
    expect(list.body.items[0].text).toBe('সংশোধিত');
  });

  it('sync push: visit, visit_checkout and note go through the dispatcher and replay', async () => {
    const vb = visit();
    const muts = [
      { mutationId: vb.clientId, entity: 'visit', op: 'create', payload: vb, clientTime: '2026-11-15T04:00:00Z' },
      { mutationId: randomUUID(), entity: 'visit_checkout', op: 'create', payload: { visitClientId: vb.clientId, checkOutAt: '2026-11-15T04:10:00Z' }, clientTime: '2026-11-15T04:10:00Z' },
      { mutationId: randomUUID(), entity: 'note', op: 'create', payload: { customerId: cust, category: 'general', text: 'sync note' }, clientTime: '2026-11-15T04:11:00Z' },
    ];
    const p1 = await fsA.post(MF('/sync/push'), { mutations: muts });
    expect(p1.body.results.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied', 'applied']);
    const p2 = await fsA.post(MF('/sync/push'), { mutations: muts });
    expect(p2.body.results.map((r: { status: string }) => r.status)).toEqual(['replayed', 'replayed', 'replayed']);
  });

  it('with mf.module.visits off, the routes answer 403 FEATURE_DISABLED', async () => {
    await sa.put(MF('/feature-flags/mf.module.visits'), { enabled: false, reason: 'test' });
    const r = await fsA.get(MF('/visits'));
    expect(r.status).toBe(403);
    expect(r.body.details.flag).toBe('mf.module.visits');
    await sa.put(MF('/feature-flags/mf.module.visits'), { enabled: true, reason: 'test' });
  });
});
