import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

// Own file: the global rate limit (100/min) is shared per IP and mf-customers.test.ts already uses most of it.
let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let branchA = '';
const idem = () => ({ 'idempotency-key': randomUUID() });

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA] = seeded.branches as [string, string];
  const login = (phone: string, password: string, deviceId?: string) => t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
  const first = client(t.app, (await login('01700000101', PW)).json().accessToken);
  await first.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

describe('optional member fields and derived first instalment date', () => {
  const min = (phone: string, loan: Record<string, unknown> = {}) => ({
    branchId: branchA, name: { bn: 'ন্যূনতম সদস্য' }, phone,
    loan: { openingReceivablePoisha: 600_000, takenOn: '2026-11-10', maturityDate: '2027-02-10', ...loan },
  });
  it('creates a member from name, phone, branch and loan dates alone (no parents, address, NID or guarantor)', async () => {
    const r = await sa.post(MF('/customers'), min('01700000401', { bookLoanNo: 'BK-77' }), idem());
    expect(r.status).toBe(201);
    expect(r.body.fatherName).toBe('');
    expect(r.body.motherName).toBe('');
    expect(r.body.address.line).toBe('');
    expect(r.body.guarantor).toEqual({ name: '', phone: '', address: '' });
    expect(r.body.nid).toBeNull();
    expect(r.body.nidLast4).toBeNull();
    expect(r.body.loans[0].bookLoanNo).toBe('BK-77');
    expect(r.body.loans[0].plan).toBeUndefined();
    const g = await sa.get(MF(`/customers/${r.body.id}`));
    expect(g.body.loans[0].bookLoanNo).toBe('BK-77');
  });
  it('derives plan.firstDueDate: daily +1 day, weekly +7 days (or the next weeklyDay), monthly +1 month, clamped to maturity', async () => {
    const mk = async (phone: string, plan: Record<string, unknown>, loan: Record<string, unknown> = {}) => (await sa.post(MF('/customers'), min(phone, { plan: { instalmentAmountPoisha: 50_000, ...plan }, ...loan }), idem()));
    const d = await mk('01700000402', { frequency: 'daily' });
    expect(d.status).toBe(201);
    expect(d.body.loans[0].plan.firstDueDate).toBe('2026-11-11');
    const w = await mk('01700000403', { frequency: 'weekly' });
    expect(w.body.loans[0].plan.firstDueDate).toBe('2026-11-17');
    const wd = await mk('01700000404', { frequency: 'weekly', weeklyDay: 'fri' });
    expect(wd.status).toBe(201);
    expect(wd.body.loans[0].plan.firstDueDate).toBe('2026-11-13');
    const m = await mk('01700000405', { frequency: 'monthly' });
    expect(m.body.loans[0].plan.firstDueDate).toBe('2026-12-10');
    const clamped = await mk('01700000406', { frequency: 'monthly' }, { maturityDate: '2026-11-20' });
    expect(clamped.body.loans[0].plan.firstDueDate).toBe('2026-11-20');
    const sch = await sa.get(MF(`/loans/${d.body.loans[0].id}/schedule`));
    expect(sch.status).toBe(200);
    expect(sch.body.lines[0].dueDate).toBe('2026-11-11');
  });
  it('an explicit firstDueDate still gets the weekday check', async () => {
    const r = await sa.post(MF('/customers'), min('01700000407', { plan: { instalmentAmountPoisha: 50_000, frequency: 'weekly', weeklyDay: 'sat', firstDueDate: '2026-11-17' } }), idem());
    expect(r.status).toBe(400);
  });
  it('a given NID is still format- and duplicate-checked; the guarantor mobile only when given', async () => {
    const a = await sa.post(MF('/customers'), { ...min('01700000408'), nid: '1990555555555' }, idem());
    expect(a.status).toBe(201);
    expect((await sa.post(MF('/customers'), { ...min('01700000409'), nid: '1990555555555' }, idem())).body.code).toBe('NID_DUPLICATE');
    expect((await sa.post(MF('/customers'), { ...min('01700000410'), nid: '123' }, idem())).status).toBe(400);
    expect((await sa.post(MF('/customers'), { ...min('01700000411'), guarantor: { phone: '01700000411' } }, idem())).status).toBe(400);
    expect((await sa.post(MF('/customers'), { ...min('01700000412'), guarantor: { phone: '12' } }, idem())).status).toBe(400);
    const ok = await sa.post(MF('/customers'), { ...min('01700000413'), guarantor: { name: 'শুধু নাম' } }, idem());
    expect(ok.status).toBe(201);
    expect(ok.body.guarantor.name).toBe('শুধু নাম');
  });
  it('the setting mf.customers.nidRequired=true makes the NID mandatory again', async () => {
    await sa.patch(MF('/settings'), { values: { 'mf.customers.nidRequired': true }, reason: 'test' });
    try {
      const r = await sa.post(MF('/customers'), min('01700000414'), idem());
      expect(r.status).toBe(400);
    } finally {
      await sa.patch(MF('/settings'), { values: { 'mf.customers.nidRequired': false }, reason: 'test' });
    }
    expect((await sa.post(MF('/customers'), min('01700000414'), idem())).status).toBe(201);
  });
  it('edit accepts a partial or empty guarantor and address', async () => {
    const c = (await sa.post(MF('/customers'), min('01700000415'), idem())).body;
    const p = await sa.patch(MF(`/customers/${c.id}`), { guarantor: { name: 'নাম' }, address: { upazila: 'গলাচিপা' } }, { 'if-match': `W/"${c.version}"` });
    expect(p.status).toBe(200);
    expect(p.body.guarantor.name).toBe('নাম');
    expect(p.body.address.upazila).toBe('গলাচিপা');
    const p2 = await sa.patch(MF(`/customers/${c.id}`), { guarantor: {} });
    expect(p2.status).toBe(200);
    expect(p2.body.guarantor.name).toBe('');
  });
});
