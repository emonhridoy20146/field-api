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
  await sa.put(MF('/feature-flags/mf.module.inbox'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});



describe('MF-7: inbox', () => {
  it('a collection conflict raises one inbox item; resolve closes it; snooze hides it until the time', async () => {
    const c = (await sa.post(MF('/customers'), body(), idem())).body;
    const l = c.loans[0].id as string;
    expect((await sa.post(MF(`/loans/${l}/close`), { reason: 'closed by office' })).status).toBe(200);
    const r = await fsA.post(MF('/collections'), { clientId: randomUUID(), customerId: c.id, loanId: l, amountPoisha: 20_000, method: 'cash', receiptNo: 'AA-GLC-FSA-261115-2002', recordedAt: '2026-11-15T04:00:00Z', deviceTime: '2026-11-15T04:00:00Z' });
    expect(r.status).toBe(201);
    const open = (await bm.get(MF('/inbox'))).body.items as { id: string; type: string; status: string }[];
    expect(open).toHaveLength(1);
    expect(open[0]!.type).toBe('mf.collection.conflict');
    const id0 = open[0]!.id;
    const sn = await bm.post(MF(`/inbox/${id0}/snooze`), { until: '2026-11-16T04:00:00Z' });
    expect(sn.status).toBe(200);
    expect(sn.body.status).toBe('snoozed');
    expect((await bm.get(MF('/inbox'))).body.items).toHaveLength(0);
    expect((await bm.post(MF(`/inbox/${id0}/snooze`), { until: '2020-01-01T00:00:00Z' })).status).toBe(400);
    expect((await bm.post(MF(`/inbox/${id0}/resolve`), {})).body.status).toBe('resolved');
    expect((await bm.get(MF('/inbox?status=resolved'))).body.items).toHaveLength(1);
  });
  it('field staff have no inbox key', async () => {
    expect((await fsA.get(MF('/inbox'))).status).toBe(403);
  });
});
