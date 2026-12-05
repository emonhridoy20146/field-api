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
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});



describe('MF-7: dashboard and reports', () => {
  it('setup, then collections change the numbers once', async () => {
    const c = await sa.post(MF('/customers'), body(), idem());
    expect(c.status).toBe(201);
    const cust = c.body.id as string;
    const loan = c.body.loans[0].id as string;
    const before = (await bm.get(MF('/reports/portfolio'))).body;
    expect(before.totals.outstandingPoisha).toBe(1_500_000);
    const r = await fsA.post(MF('/collections'), { clientId: randomUUID(), customerId: cust, loanId: loan, amountPoisha: 50_000, method: 'cash', receiptNo: 'AA-GLC-FSA-261115-1001', recordedAt: '2026-11-15T04:00:00Z', deviceTime: '2026-11-15T04:00:00Z' });
    expect(r.status).toBe(201);
    const after = (await bm.get(MF('/reports/portfolio'))).body;
    expect(after.totals.outstandingPoisha).toBe(1_450_000);
    expect(after.branches[0].outstandingPoisha).toBe(1_450_000);
    const day = (await bm.get(MF('/reports/collections?from=2026-11-15&to=2026-11-15'))).body;
    expect(day.totals).toEqual({ count: 1, totalPoisha: 50_000 });
    const meth = (await bm.get(MF('/reports/collections?from=2026-11-15&to=2026-11-15&groupBy=method'))).body;
    expect(meth.items).toEqual([{ key: 'cash', count: 1, totalPoisha: 50_000 }]);
    const ov = (await bm.get(MF('/dashboard/overview'))).body;
    expect(ov.portfolio.outstandingPoisha).toBe(1_450_000);
    expect(ov.collections.todayPoisha).toBe(50_000);
  });
  it('collection sheet, staff performance and promises report add up to the same receipt', async () => {
    const sheet = (await bm.get(MF('/reports/collection-sheet?date=2026-11-15&userId=' + (await fsA.get(MF('/auth/me'))).body.id))).body;
    expect(sheet.totals).toEqual({ count: 1, totalPoisha: 50_000 });
    expect(sheet.rows[0].receiptNo).toBe('AA-GLC-FSA-261115-1001');
    const perf = (await bm.get(MF('/reports/staff-performance?month=2026-11'))).body;
    expect(perf.totals).toEqual({ receipts: 1, collectedPoisha: 50_000 });
    expect(perf.rows[0].collectedPoisha).toBe(50_000);
    const pr = (await bm.get(MF('/reports/promises?month=2026-11'))).body;
    expect(pr.totals.count).toBe(0);
    expect((await bm.get(MF('/reports/promises?month=nope'))).status).toBe(400);
  });
  it('search finds the customer and the receipt in scope, needs 2 characters, and hides parts without the view key', async () => {
    const s = (await bm.get(MF('/search?q=' + encodeURIComponent('রহিমা')))).body;
    expect(s.customers.length).toBe(1);
    const rc = (await bm.get(MF('/search?q=AA-GLC-FSA-261115-1001'))).body;
    expect(rc.receipts).toHaveLength(1);
    expect(rc.receipts[0].amountPoisha).toBe(50_000);
    expect((await bm.get(MF('/search?q=a'))).status).toBe(400);
    expect((await fsA.get(MF('/search?q=AA-GLC-FSA-261115-1001'))).body.staff).toEqual([]);
  });
  it('ageing adds up to the portfolio; my month shows my own receipts', async () => {
    const pf = (await bm.get(MF('/reports/portfolio'))).body;
    const rows = pf.ageing as { loans: number; outstandingPoisha: number }[];
    expect(rows.reduce((x, r) => x + r.outstandingPoisha, 0)).toBe(pf.totals.outstandingPoisha);
    expect(rows.reduce((x, r) => x + r.loans, 0)).toBe(pf.totals.loans);
    const me = (await fsA.get(MF('/reports/me?month=2026-11'))).body;
    expect(me.totals).toEqual({ receipts: 1, collectedPoisha: 50_000, visits: 0, promises: 0, promisesKept: 0, presentDays: 0, lateDays: 0 });
    expect((await fsA.get(MF('/reports/me?month=bad'))).status).toBe(400);
  });
  it('rejects a bad range or group, and field staff have no report key', async () => {
    expect((await bm.get(MF('/reports/collections?from=2026-11-16&to=2026-11-15'))).status).toBe(400);
    expect((await bm.get(MF('/reports/collections?groupBy=zzz'))).status).toBe(400);
    expect((await fsA.get(MF('/reports/portfolio'))).status).toBe(403);
  });
});
