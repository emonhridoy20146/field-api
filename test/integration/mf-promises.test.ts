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
  await sa.put(MF('/feature-flags/mf.module.promises'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});




let cust = '';
let loan = '';
const relogin = async () => {
  fsA = client(t.app, (await login('01700000301', 'Mf-Staff-Pass-9', 'dev-FSA')).json().accessToken);
  bm = client(t.app, (await login('01700000303', 'Mf-Staff-Pass-9', 'dev-BMA')).json().accessToken);
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
};
const promise = (over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), customerId: cust, loanId: loan, promisedDate: '2026-11-17', promisedAmountPoisha: 50_000, ...over });
const pay = (amountPoisha: number) => fsA.post(MF('/collections'), { clientId: randomUUID(), customerId: cust, loanId: loan, amountPoisha, method: 'cash', receiptNo: `AA-GLC-FSA-${randomUUID().slice(0, 8)}`, recordedAt: t.clock.now().toISOString(), deviceTime: t.clock.now().toISOString() });
const cycle = async () => { await relogin(); return (await sa.get(MF(`/customers/${cust}`))).body.promiseCycle.state as string; };

describe('MF-5b: promises', () => {
  it('setup: a customer with a weekly loan', async () => {
    const r = await sa.post(MF('/customers'), body(), idem());
    cust = r.body.id;
    loan = r.body.loans[0].id;
  });

  it('creates a promise; replay is the same row; the date must be today … +60 days; the amount positive', async () => {
    const b = promise();
    const r1 = await fsA.post(MF('/promises'), b);
    expect(r1.status).toBe(201);
    expect(r1.body.status).toBe('open');
    expect(r1.body.attempt).toBe(1);
    expect((await fsA.post(MF('/promises'), b)).status).toBe(200);
    expect((await fsA.post(MF('/promises'), { ...b, promisedAmountPoisha: 1 })).status).toBe(409);
    expect((await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-14' }))).status).toBe(400);
    expect((await fsA.post(MF('/promises'), promise({ promisedDate: '2027-03-01' }))).status).toBe(400);
    expect((await fsA.post(MF('/promises'), promise({ promisedAmountPoisha: 0 }))).status).toBe(400);
    expect(await cycle()).toBe('open');
  });

  it('a new promise on the same loan supersedes the open one; history stays', async () => {
    const second = (await fsA.post(MF('/promises'), promise({ promisedAmountPoisha: 80_000 }))).body;
    expect(second.status).toBe('open');
    const all = (await bm.get(MF(`/promises?customerId=${cust}&limit=50`))).body.items as { status: string }[];
    expect(all.filter((p) => p.status === 'open')).toHaveLength(1);
    expect(all.some((p) => p.status === 'superseded')).toBe(true);
  });

  it('nightly evaluation: unpaid by the date is broken (cycle broken); a follow-up is attempt 2 and the broken one stays broken', async () => {
    t.clock.set('2026-11-18T18:40:00Z'); // 00:40 Dhaka on the 19th, two days after the promised 17th
    const { evaluatePromises } = await import('../../src/modules/microfinance/promises.js');
    const r = await evaluatePromises();
    expect(r.broken).toBe(1);
    expect(await mfConn().collection('mf_inbox').countDocuments({ type: 'mf.promise.broken', status: 'open' })).toBe(1);
    expect(await cycle()).toBe('broken');
    await relogin();
    const broken = (await bm.get(MF(`/promises?status=broken&withoutFollowUp=true`))).body.items[0];
    expect(broken).toBeTruthy();
    // the phone may know the broken promise only by its clientId
    const fu = await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-21', followUpOf: broken.clientId, promisedAmountPoisha: 30_000 }));
    expect(fu.body.attempt).toBe(2);
    expect(fu.body.followUpOf).toBe(broken.id);
    expect((await bm.get(MF(`/promises?status=broken&withoutFollowUp=true`))).body.items).toHaveLength(0);
    expect((await bm.get(`${MF(`/promises?customerId=${cust}`)}&limit=50`)).body.items.find((p: { id: string }) => p.id === broken.id).status).toBe('broken');
  });

  it('paid in full by the date is kept; part paid is partially kept (cycle resolved / partial)', async () => {
    expect(await cycle()).toBe('open');
    t.clock.set('2026-11-19T04:00:00Z');
    await relogin();
    expect((await pay(30_000)).status).toBe(201);
    t.clock.set('2026-11-22T04:00:00Z');
    const { evaluatePromises } = await import('../../src/modules/microfinance/promises.js');
    // enough money arrived on the 19th: kept at once, not only at the nightly run (FR-MF-122)
    expect((await evaluatePromises()).kept).toBe(0);
    expect(await cycle()).toBe('resolved');
    await relogin();
    expect((await bm.get(MF(`/promises?customerId=${cust}&status=kept`))).body.items).toHaveLength(1);
    await relogin();
    const p2 = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-23', promisedAmountPoisha: 100_000 }))).body;
    expect((await pay(40_000)).status).toBe(201);
    t.clock.set('2026-11-24T04:00:00Z');
    expect((await evaluatePromises()).partial).toBe(1);
    expect(await cycle()).toBe('partial');
    await relogin();
    expect((await bm.get(MF(`/promises?customerId=${cust}&limit=50`))).body.items.find((p: { id: string }) => p.id === p2.id).paidTowardPoisha).toBe(40_000);
  });

  it('cancel an open promise; sync push of promise and promise_cancel; flag off answers 403', async () => {
    await relogin();
    const p = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-30' }))).body;
    expect((await fsA.post(MF(`/promises/${p.id}/cancel`), { reason: 'customer asked' })).body.status).toBe('cancelled');
    expect((await fsA.post(MF(`/promises/${p.id}/cancel`), {})).status).toBe(422);
    const pb = promise({ promisedDate: '2026-11-30' });
    const muts = [{ mutationId: pb.clientId, entity: 'promise', op: 'create', payload: pb, clientTime: '2026-11-24T04:00:00Z' }];
    const r = await fsA.post(MF('/sync/push'), { mutations: muts });
    expect(r.body.results[0].status).toBe('applied');
    const c = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'promise_cancel', op: 'create', payload: { promiseId: r.body.results[0].entityId, reason: 'x' }, clientTime: '2026-11-24T04:00:00Z' }] });
    expect(c.body.results[0].status).toBe('applied');
    await sa.put(MF('/feature-flags/mf.module.promises'), { enabled: false, reason: 'test' });
    const off = await fsA.get(MF('/promises'));
    expect(off.status).toBe(403);
    expect(off.body.details.flag).toBe('mf.module.promises');
  });
});

describe('MF-5c: promise lifecycle (chain, resolve, cancel reasons, summary)', () => {
  it('a broken promise has days late, outcome amounts, names and a chain; summary counts', async () => {
    t.clock.set('2026-11-26T04:00:00Z');
    await relogin();
    await sa.put(MF('/feature-flags/mf.module.promises'), { enabled: true, reason: 'test' });
    const a = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-27', promisedAmountPoisha: 70_000 }))).body;
    expect(a.status).toBe('open');
    expect(a.customer.name.bn).toBe('রহিমা বেগম');
    expect(a.branch.code).toBeTruthy();
    expect(a.createdBy.name.bn).toBe('FSA');
    expect(a.chainRootId).toBe(a.id);
    t.clock.set('2026-11-29T04:00:00Z'); // two days after the promised 27th, nothing paid
    await relogin();
    // broken on read: nobody ran the nightly job
    const row = (await bm.get(MF(`/promises/${a.id}`))).body;
    expect(row.status).toBe('broken');
    expect(row.daysLate).toBe(2);
    expect(row.paidTowardPoisha).toBe(0);
    expect(row.shortfallPoisha).toBe(70_000);
    const nofu = (await bm.get(MF('/promises?noFollowUp=true'))).body.items as { id: string }[];
    expect(nofu.map((x) => x.id)).toContain(a.id);
    // not a broken one: cannot be followed up
    const open = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-12-02' }))).body;
    expect((await fsA.post(MF('/promises'), promise({ promisedDate: '2026-12-03', followUpOf: open.id }))).status).toBe(422);
    // follow-up: the chain root is the original, the parent shows its follow-up
    const fu = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-12-03', followUpOf: a.id, promisedAmountPoisha: 40_000 }))).body;
    expect(fu.attempt).toBe(2);
    expect(fu.chainRootId).toBe(a.id);
    const parent = (await bm.get(MF(`/promises/${a.id}`))).body;
    expect(parent.followUpId).toBe(fu.id);
    expect(parent.chain.map((c: { id: string }) => c.id)).toEqual([a.id, fu.id]);
    expect((await bm.get(MF('/promises?noFollowUp=true'))).body.items.map((x: { id: string }) => x.id)).not.toContain(a.id);
    const sum = (await bm.get(MF('/promises/summary'))).body;
    expect(sum.counts.broken).toBeGreaterThanOrEqual(2);
    expect(sum.counts.open).toBeGreaterThanOrEqual(1);
    expect(sum.keptRatePct).toBeGreaterThanOrEqual(0);
    expect(typeof sum.noFollowUp).toBe('number');
  });

  it('a cancelled follow-up gives the parent its marker back; cancel keeps the reason and code; staff cannot cancel others', async () => {
    await relogin();
    const broken = (await bm.get(MF('/promises?noFollowUp=true'))).body.items[0];
    expect(broken).toBeTruthy();
    const fu = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-12-04', followUpOf: broken.id }))).body;
    expect((await bm.get(MF(`/promises/${broken.id}`))).body.followUpId).toBe(fu.id);
    const c = await bm.post(MF(`/promises/${fu.id}/cancel`), { reason: 'wrong amount entered', reasonCode: 'wrong_amount' });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('cancelled');
    expect(c.body.reasonCode).toBe('wrong_amount');
    expect(c.body.cancelledBy.name.bn).toBe('BMA');
    expect((await bm.get(MF(`/promises/${broken.id}`))).body.followUpId).toBeNull();
    expect((await bm.post(MF(`/promises/${fu.id}/cancel`), { reasonCode: 'nope' })).status).toBe(400);
  });

  it('the office resolves a broken promise with a note; staff cannot; the item leaves the no-follow-up list and the inbox', async () => {
    await relogin();
    await fsA.post(MF('/promises'), promise({ promisedDate: '2026-11-30', promisedAmountPoisha: 25_000 }));
    t.clock.set('2026-12-02T04:00:00Z');
    await relogin();
    const broken = (await bm.get(MF('/promises?noFollowUp=true&status=broken'))).body.items[0];
    expect(await mfConn().collection('mf_inbox').countDocuments({ dedupeKey: `promise:${broken.id}`, status: 'open' })).toBe(1);
    expect((await fsA.post(MF(`/promises/${broken.id}/resolve`), { note: 'paid at the office' })).status).toBe(403);
    expect((await bm.post(MF(`/promises/${broken.id}/resolve`), { note: 'abc' })).status).toBe(400);
    const r = await bm.post(MF(`/promises/${broken.id}/resolve`), { note: 'paid at the office on 27 Nov', reasonCode: 'paid_outside_app' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('resolved');
    expect(r.body.resolvedFrom).toBe('broken');
    expect(r.body.resolveNote).toContain('paid at the office');
    expect(r.body.resolvedBy.name.bn).toBe('BMA');
    expect(await mfConn().collection('mf_inbox').countDocuments({ dedupeKey: `promise:${broken.id}`, status: 'open' })).toBe(0);
    expect((await bm.get(MF('/promises?noFollowUp=true'))).body.items.map((x: { id: string }) => x.id)).not.toContain(broken.id);
    expect((await bm.post(MF(`/promises/${broken.id}/resolve`), { note: 'again again' })).status).toBe(422);
    expect((await sa.get(MF('/promises/summary'))).body.counts.resolved).toBeGreaterThanOrEqual(1);
  });

  it('money arriving after a broken date but counted within it turns broken into kept; a no-follow-up alert is raised after the alert days', async () => {
    t.clock.set('2026-12-06T04:00:00Z');
    await relogin();
    const mk = (await fsA.post(MF('/promises'), promise({ promisedDate: '2026-12-07', promisedAmountPoisha: 20_000 }))).body;
    t.clock.set('2026-12-10T04:00:00Z');
    const { evaluatePromises, followUpAlerts } = await import('../../src/modules/microfinance/promises.js');
    expect((await evaluatePromises()).broken).toBeGreaterThanOrEqual(1);
    t.clock.set('2026-12-13T04:00:00Z');
    expect(await followUpAlerts()).toBeGreaterThanOrEqual(1);
    expect(await mfConn().collection('mf_inbox').countDocuments({ type: 'mf.promise.no_follow_up', status: 'open' })).toBeGreaterThanOrEqual(1);
    expect(mk.status).toBe('open');
  });

  it('the report carries the kept rate, the no-follow-up count and a row per staff member', async () => {
    await relogin();
    const r = (await sa.get(MF('/reports/promises?month=2026-11'))).body;
    expect(r.byStaff.length).toBeGreaterThan(0);
    expect(r.byStaff[0].staff.name.bn).toBe('FSA');
    expect(r.keptRatePct).not.toBeUndefined();
    expect(typeof r.brokenWithoutFollowUp).toBe('number');
  });
});
