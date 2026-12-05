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


const rec = (over: Record<string, unknown> = {}) => ({
  clientId: randomUUID(), customerId: cust, loanId: loan, amountPoisha: 50_000, method: 'cash', receiptNo: `AA-GLC-FSA-261115-${String(Math.floor(Math.random() * 9000) + 1000)}`,
  recordedAt: '2026-11-15T04:00:00Z', deviceTime: '2026-11-15T04:00:00Z', ...over,
});
let cust = '';
let loan = '';
const loanOut = async () => (await sa.get(MF(`/loans/${loan}`))).body.outstandingPoisha as number;

describe('MF-4: collections', () => {
  it('setup: a customer with one weekly loan', async () => {
    const r = await sa.post(MF('/customers'), body(), idem());
    expect(r.status).toBe(201);
    cust = r.body.id;
    loan = r.body.loans[0].id;
    expect(await loanOut()).toBe(1_500_000);
  });

  it('records ৳500: outstanding drops once; the same clientId replays; a different payload is IDEMPOTENCY_MISMATCH', async () => {
    const b = rec();
    const r1 = await fsA.post(MF('/collections'), b);
    expect(r1.status).toBe(201);
    expect(r1.body.status).toBe('received');
    expect(r1.body.counted).toBe(true);
    expect(r1.body.outstandingAfterPoisha).toBe(1_450_000);
    const r2 = await fsA.post(MF('/collections'), b);
    expect(r2.status).toBe(200);
    expect(r2.body.id).toBe(r1.body.id);
    expect(await loanOut()).toBe(1_450_000);
    const r3 = await fsA.post(MF('/collections'), { ...b, amountPoisha: 60_000 });
    expect(r3.status).toBe(409);
    expect(r3.body.code).toBe('IDEMPOTENCY_MISMATCH');
    expect(await loanOut()).toBe(1_450_000);
  });

  it('validates: non-cash needs a transaction reference; unknown method; zero amount', async () => {
    expect((await fsA.post(MF('/collections'), rec({ method: 'bkash' }))).status).toBe(400);
    expect((await fsA.post(MF('/collections'), rec({ method: 'barter' }))).status).toBe(400);
    expect((await fsA.post(MF('/collections'), rec({ amountPoisha: 0 }))).status).toBe(400);
    expect((await fsA.post(MF('/collections'), rec({ method: 'bkash', transactionRef: 'TX123' }))).status).toBe(201);
  });

  it('flags a repeat the same day, a large amount and a duplicate transaction reference; overpay is accepted and flagged', async () => {
    const dup = await fsA.post(MF('/collections'), rec({ method: 'nagad', transactionRef: 'TX123' }));
    expect(dup.body.flags).toContain('same_day_repeat');
    const again = await fsA.post(MF('/collections'), rec({ method: 'bkash', transactionRef: 'TX123' }));
    expect(again.body.flags).toContain('duplicate_txn_ref');
    const big = await fsA.post(MF('/collections'), rec({ amountPoisha: 6_000_000 }));
    expect(big.body.flags).toEqual(expect.arrayContaining(['large_amount', 'overpaid']));
    expect(big.body.outstandingAfterPoisha).toBeLessThan(0);
  });

  it('void restores the outstanding exactly; a staff member cannot void (window off); a manager can', async () => {
    const before = await loanOut();
    const c = (await fsA.post(MF('/collections'), rec({ amountPoisha: 10_000 }))).body;
    expect(await loanOut()).toBe(before - 10_000);
    expect((await fsA.post(MF(`/collections/${c.id}/void`), { reason: 'wrong amount' })).status).toBe(403);
    const v = await bm.post(MF(`/collections/${c.id}/void`), { reason: 'wrong amount' });
    expect(v.status).toBe(200);
    expect(v.body.status).toBe('voided');
    expect(await loanOut()).toBe(before);
    expect((await bm.post(MF(`/collections/${c.id}/void`), { reason: 'again again' })).status).toBe(422);
  });

  it('a collection for a closed loan is a conflict (never dropped), visible to the manager, and resolves to another loan', async () => {
    const c2 = (await sa.post(MF('/customers'), body({ phone: '01700000021', nid: '1990123456780', guarantor: { name: 'ক', phone: '01700000022', address: 'x' } }), idem())).body;
    const l2 = c2.loans[0].id;
    expect((await sa.post(MF(`/loans/${l2}/close`), { reason: 'closed by office' })).status).toBe(200);
    const r = await fsA.post(MF('/collections'), rec({ customerId: c2.id, loanId: l2, amountPoisha: 20_000 }));
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('conflict');
    expect(r.body.conflictCode).toBe('LOAN_CLOSED');
    expect(r.body.counted).toBe(false);
    const conflicts = (await bm.get(MF('/collections/conflicts'))).body.items as { id: string }[];
    expect(conflicts.some((x) => x.id === r.body.id)).toBe(true);
    expect((await fsA.get(MF('/collections/conflicts'))).status).toBe(403);
    // reopen so the customer has an active loan to receive it
    expect((await sa.post(MF(`/loans/${l2}/reopen`), { reason: 'reopened by office' })).status).toBe(200);
    const res = await bm.post(MF(`/collections/${r.body.id}/resolve`), { action: 'apply_to_loan', loanId: l2, note: 'applied after reopening' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('resolved_applied');
    expect(res.body.counted).toBe(true);
    expect((await sa.get(MF(`/loans/${l2}`))).body.outstandingPoisha).toBe(1_480_000);
  });

  it('sync push: the same record through the dispatcher is applied then replayed; unknown customer scope becomes a conflict', async () => {
    const b = rec({ amountPoisha: 5_000 });
    const mut = { mutationId: b.clientId, entity: 'collection', op: 'create', payload: b, clientTime: '2026-11-15T04:00:00Z' };
    const p1 = await fsA.post(MF('/sync/push'), { mutations: [mut] });
    expect(p1.body.results[0].status).toBe('applied');
    expect(p1.body.results[0].data.receiptNo).toBe(b.receiptNo);
    const p2 = await fsA.post(MF('/sync/push'), { mutations: [mut] });
    expect(p2.body.results[0].status).toBe('replayed');
    const gone = rec({ customerId: '000000000000000000000000' });
    const p3 = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: gone.clientId, entity: 'collection', op: 'create', payload: gone, clientTime: '2026-11-15T04:00:00Z' }] });
    expect(p3.body.results[0].status).toBe('conflict');
    expect(p3.body.results[0].code).toBe('NOT_IN_SCOPE_AT_RECORD_TIME');
  });

  it('receipt numbers: blocks are unique per staff and day; a taken receipt number is refused and the loan is untouched', async () => {
    const a = await fsA.post(MF('/receipt-blocks'), { deviceId: 'dev-FSA', businessDate: '2026-11-15', size: 20 });
    const b = await fsA.post(MF('/receipt-blocks'), { deviceId: 'dev-FSA', businessDate: '2026-11-15', size: 20 });
    expect(a.body.prefix).toMatch(/^AA-.+-FSA-261115$/);
    expect(b.body.fromSeq).toBe(a.body.toSeq + 1);
    const before = await loanOut();
    const first = rec({ amountPoisha: 1_000 });
    expect((await fsA.post(MF('/collections'), first)).status).toBe(201);
    const clash = await fsA.post(MF('/collections'), rec({ amountPoisha: 1_000, receiptNo: first.receiptNo }));
    expect(clash.status).toBe(422);
    expect(await loanOut()).toBe(before - 1_000);
  });

  it('lists with totals by method; the receipt endpoint carries the org and loan; the integrity check finds no mismatch', async () => {
    const list = await bm.get(MF('/collections?limit=50'));
    expect(list.status).toBe(200);
    expect(list.body.totals.countedPoisha).toBeGreaterThan(0);
    expect(Object.keys(list.body.totals.byMethod)).toContain('cash');
    const one = list.body.items[0];
    const rc = await bm.get(MF(`/collections/${one.id}/receipt`));
    expect(rc.body.org.nameBn).toContain('আশার আলো');
    const { integrityCheck } = await import('../../src/modules/microfinance/collections.js');
    const out = await integrityCheck();
    expect(out.mismatches).toEqual([]);
  });

  it('with mf.module.collections off, the routes answer 403 FEATURE_DISABLED', async () => {
    await sa.put(MF('/feature-flags/mf.module.collections'), { enabled: false, reason: 'test' });
    const r = await fsA.get(MF('/collections'));
    expect(r.status).toBe(403);
    expect(r.body.details.flag).toBe('mf.module.collections');
    await sa.put(MF('/feature-flags/mf.module.collections'), { enabled: true, reason: 'test' });
  });
});

describe('A27: collections list embeds the customer and filters by q', () => {
  it('each item carries customer {id,name,code} and collector name; totals keep byMethod and byCollector', async () => {
    const c = (await fsA.post(MF('/collections'), rec({ amountPoisha: 11_100, receiptNo: 'AA-GLC-FSA-261115-7777' }))).body;
    const list = (await bm.get(MF('/collections?limit=100'))).body;
    const row = list.items.find((x: { id: string }) => x.id === c.id);
    expect(row.customer).toMatchObject({ id: cust, name: { bn: 'রহিমা বেগম' } });
    expect(typeof row.customer.code).toBe('string');
    expect(row.customer.code).not.toBe('');
    expect(row.collector).toMatchObject({ id: row.collectorId ?? row.collector.id, name: { bn: 'FSA' } });
    expect(list.totals.byMethod.cash).toBeGreaterThan(0);
    expect(Object.keys(list.totals.byCollector).length).toBeGreaterThan(0);
  });
  it('q matches customer name, member code and receipt number, case-insensitively; regex characters are literal', async () => {
    const code = ((await bm.get(MF('/collections?limit=1'))).body.items[0].customer.code as string);
    const ids = async (qs: string, who = bm) => ((await who.get(MF(`/collections?q=${encodeURIComponent(qs)}&limit=100`))).body.items as { receiptNo: string }[]).map((x) => x.receiptNo);
    expect(await ids('রহিমা')).toContain('AA-GLC-FSA-261115-7777');
    expect(await ids(code.toLowerCase())).toContain('AA-GLC-FSA-261115-7777');
    expect(await ids('aa-glc-fsa-261115-7777')).toEqual(['AA-GLC-FSA-261115-7777']);
    expect(await ids('7777')).toEqual(['AA-GLC-FSA-261115-7777']);
    expect(await ids('.*')).toEqual([]);
    expect(await ids('(')).toEqual([]);
    expect(await ids('zzzz-no-such')).toEqual([]);
    expect(await ids('রহিমা', fsA)).toContain('AA-GLC-FSA-261115-7777');
    const totals = (await bm.get(MF('/collections?q=7777'))).body.totals;
    expect(totals.countedPoisha).toBe(11_100);
  });
});
