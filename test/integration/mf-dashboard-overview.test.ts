import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { snapshotPortfolio } from '../../src/modules/microfinance/reports.js';
import { MfPortfolioSnapshot } from '../../src/modules/microfinance/models.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let bm: ReturnType<typeof client>;
let fsA: ReturnType<typeof client>;
let branchA = '';
let branchB = '';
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
  [branchA, branchB] = seeded.branches as [string, string];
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
  await sa.put(MF('/feature-flags/mf.module.attendance'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});



describe('FR-MF-209: dashboard numbers', () => {
  let cust = '';
  let loan = '';
  it('overview: due today, rate, pay states, permission-gated pending', async () => {
    const c = await sa.post(MF('/customers'), body({ loan: { openingReceivablePoisha: 1_500_000, takenOn: '2026-08-01', maturityDate: '2027-07-31', plan: { instalmentAmountPoisha: 50_000, frequency: 'weekly', firstDueDate: '2026-11-15' } } }), idem());
    expect(c.status).toBe(201);
    cust = c.body.id as string; loan = c.body.loans[0].id as string;
    const ov = (await bm.get(MF('/dashboard/overview'))).body;
    expect(ov.portfolio.loans).toBe(1);
    expect(ov.dueToday).toEqual({ count: 1, amountPoisha: 50_000 });
    expect(ov.collectionRate.today).toEqual({ collectedPoisha: 0, expectedPoisha: 50_000, ratePct: 0 });
    expect(Object.values(ov.payStates as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
    expect(Object.keys(ov.payStates).sort()).toEqual(['bad', 'dueToday', 'missedMany', 'missedOne', 'onTrack', 'paidOff']);
    expect(ov.promises).toMatchObject({ brokenCount: 0, dueToday: 0, keptToday: 0, brokenOpen: 0 });
    expect(ov.pending).toBeTypeOf('object');
    const r = await fsA.post(MF('/collections'), { clientId: randomUUID(), customerId: cust, loanId: loan, amountPoisha: 50_000, method: 'cash', receiptNo: 'AA-GLC-FSA-261115-2001', recordedAt: '2026-11-15T04:00:00Z', deviceTime: '2026-11-15T04:00:00Z' });
    expect(r.status).toBe(201);
    const after = (await bm.get(MF('/dashboard/overview'))).body;
    expect(after.collectionRate.today.ratePct).toBe(100);
    expect(after.collectionRate.monthToDate).toEqual({ collectedPoisha: 50_000, expectedPoisha: 50_000, ratePct: 100 });
  });
  it('overview: a branch outside the scope is 404, the other branch is empty, super admin sees every optional section', async () => {
    expect((await bm.get(MF(`/dashboard/overview?branchId=${branchB}`))).status).toBe(404);
    const b = (await sa.get(MF(`/dashboard/overview?branchId=${branchB}`))).body;
    expect(b.dueToday).toEqual({ count: 0, amountPoisha: 0 });
    expect(b.collectionRate.today.ratePct).toBeNull();
    expect(Object.values(b.payStates as Record<string, number>).reduce((x, y) => x + y, 0)).toBe(0);
    const all = (await sa.get(MF('/dashboard/overview'))).body;
    expect(all.attendance).toMatchObject({ present: 0, late: 0, absent: 0, leave: 0, onBreak: 0 });
    expect(all.attendance.notStarted).toBeGreaterThanOrEqual(1);
    expect(Object.keys(all.pending).sort()).toEqual(['conflicts', 'inbox', 'leave', 'pins']);
    expect(all.trackingIssues).toBeTypeOf('number');
  });
  it('attendance days carries a summary that counts not-started staff while items omit them', async () => {
    const d = (await sa.get(MF('/attendance/days?date=2026-11-15'))).body;
    expect(d.items.every((i: { status: string }) => i.status !== 'not_started')).toBe(true);
    expect(d.summary.notStarted).toBeGreaterThanOrEqual(1);
    expect(Object.keys(d.summary).sort()).toEqual(['absent', 'late', 'leave', 'notStarted', 'onBreak', 'present']);
  });
  it('collections report: groupBy=branch and expectedPoisha per day', async () => {
    const br = (await bm.get(MF('/reports/collections?from=2026-11-15&to=2026-11-15&groupBy=branch'))).body;
    expect(br.items).toHaveLength(1);
    expect(br.items[0]).toMatchObject({ key: branchA, count: 1, totalPoisha: 50_000 });
    expect(br.items[0].name).toBeTruthy();
    expect(br.items[0].code).toBeTruthy();
    const day = (await bm.get(MF('/reports/collections?from=2026-11-14&to=2026-11-22'))).body;
    const byDate = Object.fromEntries(day.items.map((i: { key: string }) => [i.key, i]));
    expect(byDate['2026-11-15']).toMatchObject({ count: 1, totalPoisha: 50_000, expectedPoisha: 50_000 });
    expect(byDate['2026-11-22']).toMatchObject({ count: 0, totalPoisha: 0, expectedPoisha: 50_000 });
    expect(byDate['2026-11-14']).toBeUndefined();
  });
  it('portfolio branches carry arrears and active loans', async () => {
    const pf = (await bm.get(MF('/reports/portfolio'))).body;
    expect(pf.branches[0]).toMatchObject({ branchId: branchA, activeLoans: 1, arrearsPoisha: 0, outstandingPoisha: 1_450_000 });
  });
  it('portfolio trend: stored snapshot days, live today, idempotent snapshot job, scope', async () => {
    await MfPortfolioSnapshot().create({ branchId: branchA, date: '2026-11-14', outstandingPoisha: 1_500_000, arrearsPoisha: 10, activeLoans: 1, membersInArrears: 1 });
    await MfPortfolioSnapshot().create({ branchId: branchB, date: '2026-11-14', outstandingPoisha: 7, arrearsPoisha: 0, activeLoans: 2, membersInArrears: 0 });
    const own = (await bm.get(MF('/reports/portfolio-trend?from=2026-11-13&to=2026-11-15'))).body.items;
    expect(own).toEqual([
      { date: '2026-11-14', outstandingPoisha: 1_500_000, arrearsPoisha: 10, activeLoans: 1, membersInArrears: 1 },
      { date: '2026-11-15', outstandingPoisha: 1_450_000, arrearsPoisha: 0, activeLoans: 1, membersInArrears: 0 },
    ]);
    const all = (await sa.get(MF('/reports/portfolio-trend?from=2026-11-14&to=2026-11-14'))).body.items;
    expect(all[0]).toMatchObject({ outstandingPoisha: 1_500_007, activeLoans: 3 });
    expect((await bm.get(MF(`/reports/portfolio-trend?branchId=${branchB}`))).status).toBe(404);
    expect((await bm.get(MF('/reports/portfolio-trend?from=2026-11-16&to=2026-11-15'))).status).toBe(400);
    expect((await fsA.get(MF('/reports/portfolio-trend'))).status).toBe(403);
    await snapshotPortfolio(); await snapshotPortfolio();
    const rows = await MfPortfolioSnapshot().find({ branchId: branchA, date: '2026-11-15' }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outstandingPoisha: 1_450_000, activeLoans: 1 });
  });
});

describe('portfolio snapshot run late (after Dhaka midnight)', () => {
  it('is stored under the day that closed, not the new one', async () => {
    t.clock.set('2026-11-15T18:20:00Z'); // 00:20 Dhaka on the 16th
    await snapshotPortfolio();
    expect(await MfPortfolioSnapshot().countDocuments({ date: '2026-11-16' })).toBe(0);
    expect((await MfPortfolioSnapshot().findOne({ branchId: branchA, date: '2026-11-15' }).lean())!.takenAt!.toISOString()).toBe('2026-11-15T18:20:00.000Z');
  });
});
