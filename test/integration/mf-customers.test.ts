import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging, verifyMfChain } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let bm: ReturnType<typeof client>;
let fsA: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;
let branchA = '';
let branchB = '';
const login = async (phone: string, password = PW, deviceId?: string) => {
  const r = await t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
  return r;
};
const relogin = async () => {
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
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
  viewer = await mk('01700000302', 'mf_viewer', [branchA, branchB], 'VW2');
  bm = await mk('01700000303', 'mf_branch_manager', [branchA], 'BMA');
  await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

describe('MF-2 acceptance 1: customer with first loan, number, duplicates', () => {
  let custId = '';
  it('creates a customer with all owner fields; the loan number is GLC-26-00001', async () => {
    const r = await sa.post(MF('/customers'), body(), idem());
    expect(r.status).toBe(201);
    custId = r.body.id;
    expect(r.body.code).toMatch(/^GLC-\d{6}$/);
    expect(r.body.loans).toHaveLength(1);
    expect(r.body.loans[0].loanNo).toBe('GLC-26-00001');
    expect(r.body.loans[0].outstandingPoisha).toBe(1_500_000);
    expect(r.body.phone).toBe('+8801700000011');
    expect(r.body.payState).toBe('onTrack');
    expect(r.body.nid).toBeNull(); // not shown on create without a view (audited separately)
  });
  it('the same Idempotency-Key replays; a different body with the same key is refused', async () => {
    const k = idem();
    const a = await sa.post(MF('/customers'), body({ nid: '1990123456780', phone: '01700000021', guarantor: { name: 'ক', phone: '01700000022', address: 'x' } }), k);
    const b = await sa.post(MF('/customers'), body({ nid: '1990123456780', phone: '01700000021', guarantor: { name: 'ক', phone: '01700000022', address: 'x' } }), k);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.id).toBe(a.body.id);
    const c = await sa.post(MF('/customers'), body({ nid: '1990123456781' }), k);
    expect(c.body.code).toBe('IDEMPOTENCY_MISMATCH');
  });
  it('a second customer with the same NID is 409 NID_DUPLICATE', async () => {
    const r = await sa.post(MF('/customers'), body({ phone: '01700000031', guarantor: { name: 'ক', phone: '01700000032', address: 'x' } }), idem());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NID_DUPLICATE');
    expect(r.body.details.existing.id).toBe(custId);
  });
  it('the same mobile on another customer is a warning, not a block', async () => {
    const r = await sa.post(MF('/customers'), body({ nid: '1990123456790', guarantor: { name: 'ক', phone: '01700000042', address: 'x' } }), idem());
    expect(r.status).toBe(201);
    expect(r.body.warnings[0].code).toBe('PHONE_IN_USE');
  });
  it('guarantor mobile equal to the customer mobile is a validation error; a bad NID is too', async () => {
    expect((await sa.post(MF('/customers'), body({ nid: '1990123456791', guarantor: { name: 'ক', phone: '01700000011', address: 'x' } }), idem())).status).toBe(400);
    expect((await sa.post(MF('/customers'), body({ nid: '12345' }), idem())).status).toBe(400);
    expect((await sa.post(MF('/customers'), body({ nid: '1990123456792', loan: { openingReceivablePoisha: 0, takenOn: '2026-08-01', maturityDate: '2027-07-31' } }), idem())).status).toBe(400);
  });
  it('duplicates-check answers before saving', async () => {
    const r = await sa.post(MF('/customers/duplicates-check'), { nid: '১৯৯০১২৩৪৫৬৭৮৯', phone: '01700000011' });
    expect(r.body.nidTaken).toBe(true);
    expect(r.body.phoneMatches.length).toBeGreaterThan(0);
  });
});

describe('MF-2 acceptance 2: scope and NID visibility', () => {
  let inB = '';
  let inA = '';
  beforeAll(async () => {
    inA = (await sa.get(MF('/customers?q=রহিমা'))).body.items[0].id;
    const r = await sa.post(MF('/customers'), body({ branchId: branchB, nid: '1990999999999', phone: '01700000051', guarantor: { name: 'ক', phone: '01700000052', address: 'x' } }), idem());
    inB = r.body.id;
    expect(r.body.loans[0].loanNo).toBe('DMK-26-00001');
  });
  it('a field staff of branch A gets 404 on a branch-B customer and never lists it', async () => {
    expect((await fsA.get(MF(`/customers/${inB}`))).status).toBe(404);
    const list = await fsA.get(MF('/customers'));
    expect(list.body.items.every((c: { branch: { id: string } }) => c.branch.id === branchA)).toBe(true);
    expect((await fsA.get(MF(`/customers/${inA}`))).status).toBe(200);
    expect((await fsA.get(MF(`/customers?branchId=${branchB}`))).body.items).toEqual([]);
    expect((await fsA.get(MF(`/loans?branchId=${branchB}`))).body.items).toEqual([]);
  });
  it('a viewer sees the last 4 of the NID only; the super admin sees all and that is audited once a day', async () => {
    const v = await viewer.get(MF(`/customers/${inA}`));
    expect(v.body.nid).toBeNull();
    expect(v.body.nidLast4).toBe('6789');
    const a = await sa.get(MF(`/customers/${inA}`));
    expect(a.body.nid).toBe('1990123456789');
    await sa.get(MF(`/customers/${inA}`));
    const audit = await sa.get(MF('/audit?action=mf.customer.nid_viewed'));
    expect(audit.body.items.filter((e: { entityId: string }) => e.entityId === inA)).toHaveLength(1);
    expect(JSON.stringify(audit.body)).not.toContain('1990123456789');
    // the audit page shows who did it and to whom by name, not by id
    const row = audit.body.items.find((e: { entityId: string }) => e.entityId === inA);
    expect(row.actor.name.bn).toBeTruthy();
    expect(row.entityName.bn).toContain('রহিমা');
  });
  it('search finds by father name, Bangla-digit mobile with spaces, loan number and NID last 4', async () => {
    for (const q of ['আব্দুল', '০১৭০০ ০০০০১১', 'GLC-26-00001', '6789']) {
      const r = await sa.get(MF(`/customers?q=${encodeURIComponent(q)}`));
      expect(r.body.items.map((c: { id: string }) => c.id), q).toContain(inA);
    }
  });
  it('a branch manager of A cannot transfer to B; a super admin can and it is in history', async () => {
    expect((await bm.post(MF(`/customers/${inA}/transfer`), { toBranchId: branchB, reason: 'wrong branch' })).status).toBe(403);
    const r = await sa.post(MF(`/customers/${inA}/transfer`), { toBranchId: branchB, reason: 'moved house' });
    expect(r.status).toBe(200);
    expect(r.body.branch.id).toBe(branchB);
    expect((await sa.get(MF(`/customers/${inA}/history`))).body.items[0].action).toBe('field.branchId');
    await sa.post(MF(`/customers/${inA}/transfer`), { toBranchId: branchA, reason: 'moved back' });
  });
});

describe('MF-2 acceptance 3: schedule, due today, matured unpaid across the Dhaka midnight', () => {
  it('lines, arrears and due-today follow the Dhaka business day', async () => {
    const cust = (await sa.get(MF('/customers?q=GLC-26-00001'))).body.items[0];
    const loanId = (await sa.get(MF(`/customers/${cust.id}`))).body.loans[0].id;
    t.clock.set('2026-12-17T05:00:00Z'); // 11:00 Dhaka, the first due date
    await relogin();
    let l = (await sa.get(MF(`/loans/${loanId}`))).body;
    expect(l.dueToday).toBe(true);
    expect(l.lines[0].status).toBe('due');
    t.clock.set('2026-12-17T17:59:00Z'); // 23:59 Dhaka still the 17th
    await relogin();
    expect((await sa.get(MF(`/loans/${loanId}`))).body.missedCount).toBe(0);
    t.clock.set('2026-12-17T18:00:00Z'); // Dhaka midnight → the 18th
    await relogin();
    l = (await sa.get(MF(`/loans/${loanId}`))).body;
    expect(l).toMatchObject({ dueToday: false, missedCount: 1, arrearsPoisha: 50_000, daysOverdue: 1 });
    const sched = (await sa.get(MF(`/loans/${loanId}/schedule`))).body;
    expect(sched.arrearsPoisha).toBe(50_000);
  });
  it('a loan past maturity with a balance is "matured unpaid" in the list, the filter and the detail', async () => {
    t.clock.set('2027-08-01T05:00:00Z');
    await relogin();
    const cust = (await sa.get(MF('/customers?q=GLC-26-00001'))).body.items[0];
    const detail = (await sa.get(MF(`/customers/${cust.id}`))).body;
    expect(detail.loans[0].maturedUnpaid).toBe(true);
    // the list cache refreshes on writes; an adjustment forces it, as every money write does
    await sa.post(MF(`/loans/${detail.loans[0].id}/adjustments`), { amountPoisha: 100, kind: 'charge', reason: 'refresh cache for the test' }, idem());
    const list = await sa.get(MF('/customers?maturedUnpaid=true'));
    expect(list.body.items.map((c: { id: string }) => c.id)).toContain(cust.id);
    expect(list.body.items.find((c: { id: string }) => c.id === cust.id).payState).toBe('bad');
    t.clock.set('2026-11-15T04:00:00Z');
    await relogin();
  });
});

describe('MF-2 acceptance 4: adjustments', () => {
  it('an adjustment of −৳500 with a reason changes the outstanding at once and is on the loan and in the audit', async () => {
    const c = (await sa.post(MF('/customers'), body({ nid: '1990111111111', phone: '01700000061', guarantor: { name: 'ক', phone: '01700000062', address: 'x' } }), idem())).body;
    const loan = c.loans[0];
    expect((await sa.post(MF(`/loans/${loan.id}/adjustments`), { amountPoisha: -50_000, kind: 'waiver', reason: 'short' }, idem())).status).toBe(400);
    const r = await sa.post(MF(`/loans/${loan.id}/adjustments`), { amountPoisha: -50_000, kind: 'waiver', reason: 'owner waived five hundred' }, idem());
    expect(r.status).toBe(200);
    expect(r.body.outstandingPoisha).toBe(1_450_000);
    const detail = (await sa.get(MF(`/loans/${loan.id}`))).body;
    expect(detail.adjustments).toHaveLength(1);
    expect(detail.adjustments[0]).toMatchObject({ amountPoisha: -50_000, kind: 'waiver' });
    const cust = (await sa.get(MF(`/customers/${c.id}`))).body;
    expect(cust.totals.outstandingPoisha).toBe(1_450_000);
    expect((await sa.get(MF('/audit?action=mf.loan.adjusted'))).body.items.length).toBeGreaterThan(0);
    // staff and branch managers do not hold mf.loan.adjust by default
    expect((await fsA.post(MF(`/loans/${loan.id}/adjustments`), { amountPoisha: 100, kind: 'charge', reason: 'not allowed here' }, idem())).status).toBe(403);
  });
});

describe('customer life cycle, loans and the flag', () => {
  it('edit needs a reason for name/NID, keeps history, honours If-Match', async () => {
    const c = (await sa.get(MF('/customers?q=GLC-26-00001'))).body.items[0];
    const cur = await sa.get(MF(`/customers/${c.id}`));
    expect((await sa.patch(MF(`/customers/${c.id}`), { fatherName: 'আব্দুল রহিম' })).status).toBe(400);
    const ok = await sa.patch(MF(`/customers/${c.id}`), { fatherName: 'আব্দুল রহিম', reason: 'spelling corrected' }, { 'if-match': `W/"${cur.body.version}"` });
    expect(ok.status).toBe(200);
    expect((await sa.patch(MF(`/customers/${c.id}`), { note: 'x' }, { 'if-match': `W/"${cur.body.version}"` })).status).toBe(412);
    expect((await sa.get(MF(`/customers/${c.id}/history`))).body.items.map((h: { action: string }) => h.action)).toContain('field.fatherName');
    expect((await sa.get(MF(`/customers/${c.id}/timeline`))).body.items.length).toBeGreaterThan(1);
  });
  it('close refuses while a loan is active, accepts entered_by_mistake (cancels loans), reopen works', async () => {
    const c = (await sa.post(MF('/customers'), body({ nid: '1990222222222', phone: '01700000071', guarantor: { name: 'ক', phone: '01700000072', address: 'x' } }), idem())).body;
    expect((await sa.post(MF(`/customers/${c.id}/close`), { reason: 'left the area', code: 'left_area' })).body.code).toBe('BUSINESS_RULE');
    const closed = await sa.post(MF(`/customers/${c.id}/close`), { reason: 'entered twice by mistake', code: 'entered_by_mistake' });
    expect(closed.body.status).toBe('closed');
    expect(closed.body.loans[0].status).toBe('cancelled');
    expect((await sa.post(MF(`/customers/${c.id}/reopen`), { reason: 'it was a real member' })).body.status).toBe('inactive');
  });
  it('more active loans than the setting allows is 422 ACTIVE_LOAN_LIMIT; status changes follow the rules', async () => {
    const c = (await sa.get(MF('/customers?q=GLC-26-00001'))).body.items[0];
    const two = await sa.post(MF('/loans'), { customerId: c.id, openingReceivablePoisha: 100_000, takenOn: '2026-11-01', maturityDate: '2027-02-01' }, idem());
    expect(two.status).toBe(422);
    expect(two.body.code).toBe('ACTIVE_LOAN_LIMIT');
    const loanId = (await sa.get(MF(`/customers/${c.id}`))).body.loans[0].id;
    expect((await sa.post(MF(`/loans/${loanId}/write-off`), { reason: 'uncollectable' })).body.status).toBe('written_off');
    expect((await sa.post(MF(`/loans/${loanId}/write-off`), { reason: 'again' })).body.code).toBe('LOAN_NOT_ACTIVE');
    expect((await sa.post(MF(`/loans/${loanId}/reopen`), { reason: 'recovered later' })).body.status).toBe('active');
  });
  it('assignee, phones, pin and the offset list with totals', async () => {
    const c = (await sa.get(MF('/customers?q=GLC-26-00001'))).body.items[0];
    const staff = (await sa.get(MF('/users?role=mf_field_staff'))).body.items[0];
    expect((await sa.put(MF(`/customers/${c.id}/assignee`), { assigneeId: staff.id })).status).toBe(200);
    const ph = await sa.post(MF(`/customers/${c.id}/phones`), { numbers: [{ number: '০১৭০০০০০৭৭০', label: 'spouse', of: 'customer' }] });
    expect(ph.status, JSON.stringify(ph.body)).toBe(200);
    expect(ph.body.phones.length).toBe(2);
    expect((await sa.delete(MF(`/customers/${c.id}/phones/01700000770`))).body.phones.length).toBe(1);
    expect((await sa.post(MF(`/customers/${c.id}/location`), { lat: 22.15, lng: 90.41 })).body.location).toEqual({ lat: 22.15, lng: 90.41 });
    expect((await sa.get(MF('/customers/map'))).body.pins.length).toBeGreaterThan(0);
    expect((await sa.get(MF('/customers?noLocation=true'))).body.items.every((x: { location: { status: string } }) => x.location.status === 'missing')).toBe(true);
    const page = await sa.get(MF('/customers?limit=2&includeTotal=true&sort=-outstandingPoisha'));
    expect(page.body.items).toHaveLength(2);
    expect(page.body.total).toBeGreaterThan(2);
    expect(page.body.nextCursor).toBe('2');
    expect((await sa.delete(MF(`/customers/${c.id}/location?reason=pin%20was%20wrong`))).body.location).toBeNull();
  });
  it('with mf.module.customers off, the routes answer 403 FEATURE_DISABLED with the flag name', async () => {
    await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: false, reason: 'test' });
    const r = await sa.get(MF('/customers'));
    expect(r.status).toBe(403);
    expect(r.body.details.flag).toBe('mf.module.customers');
    await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
  });
  it('the MF audit chain is intact', async () => {
    expect(await verifyMfChain()).toBeNull();
  });
});
