import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

// Own file: the global rate limit (100/min) is shared per IP, so each samity test file keeps its request count low.
let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
type C = ReturnType<typeof client>;
let sa: C; // super admin: no samity limit
let fsR: C; // field staff limited to samity ONE
let branchA = '';
let s1 = '', s2 = '';
let m1 = '', m2 = '', m0 = '';
let loan1 = '', loan2 = '';
const login = (phone: string, password = PW, deviceId?: string) => t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
const idem = () => ({ 'idempotency-key': randomUUID() });
const member = (phone: string, over: Record<string, unknown> = {}) => ({
  branchId: branchA, name: { bn: 'সমিতি সদস্য' }, phone, fatherName: 'পিতা', loan: { openingReceivablePoisha: 600_000, takenOn: '2026-11-10', maturityDate: '2027-02-10' }, ...over,
});
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id).sort();

/** a staff account with its device approved and the first password changed */
const mk = async (phone: string, role: string, branchIds: string[], code: string, samityIds?: string[]) => {
  const r = await sa.post(MF('/users'), { name: { bn: code }, phone, role, branchIds, employeeCode: code, ...(samityIds ? { samityIds } : {}) });
  expect(r.status).toBe(201);
  const pw = r.body.temporaryPassword as string;
  const dev = `dev-${code}`;
  if ((await login(phone, pw, dev)).statusCode === 403) {
    const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === r.body.user.id);
    await sa.post(MF(`/devices/${pending.id}/approve`));
  }
  const l = (await login(phone, pw, dev)).json();
  await client(t.app, l.accessToken).post(MF('/auth/password/change'), { current: pw, next: 'Mf-Staff-Pass-9' });
  return { c: client(t.app, (await login(phone, 'Mf-Staff-Pass-9', dev)).json().accessToken), id: r.body.user.id as string };
};

const setup = async (flags: string[], withBm: boolean) => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA] = seeded.branches as [string, string];
  const first = client(t.app, (await login('01700000101')).json().accessToken);
  await first.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  for (const f of flags) await sa.put(MF(`/feature-flags/mf.module.${f}`), { enabled: true, reason: 'test' });
  s1 = (await sa.post(MF('/samities'), { branchId: branchA, code: 'ONE', name: { bn: 'প্রথম সমিতি' } })).body.id;
  s2 = (await sa.post(MF('/samities'), { branchId: branchA, code: 'TWO', name: { bn: 'দ্বিতীয় সমিতি' } })).body.id;
  const r = await mk('01700000302', 'mf_field_staff', [branchA], 'FSR', [s1]);
  fsR = r.c;
  return withBm ? (await mk('01700000304', 'mf_branch_manager', [branchA], 'BMR', [s1])).c : null;
};
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

let bmR: C; // branch manager limited to samity ONE
beforeAll(async () => {
  bmR = (await setup(['customers', 'collections', 'promises', 'visits', 'inbox'], true))!;
  const mkMember = async (phone: string, over: Record<string, unknown>) => (await sa.post(MF('/customers'), member(phone, over), idem())).body;
  const a = await mkMember('01700000601', { samityId: s1 });
  const b = await mkMember('01700000602', { samityId: s2 });
  const c = await mkMember('01700000603', {});
  [m1, m2, m0] = [a.id, b.id, c.id];
  [loan1, loan2] = [a.loans[0].id, b.loans[0].id];
});

const collect = (c: C, customerId: string, loanId: string) =>
  c.post(MF('/collections'), { clientId: randomUUID(), customerId, loanId, amountPoisha: 10_000, method: 'cash', receiptNo: `AA-GLC-SA-261115-${String(Math.floor(Math.random() * 9000) + 1000)}`, recordedAt: '2026-11-15T04:00:00Z', deviceTime: '2026-11-15T04:00:00Z' });

describe('a samity-limited user sees only their samity', () => {
  it('a limited manager must give a samity of their own when creating a member', async () => {
    expect((await bmR.post(MF('/customers'), member('01700000606'), idem())).status).toBe(400);
    expect((await bmR.post(MF('/customers'), member('01700000606', { samityId: s2 }), idem())).status).toBe(400);
    expect((await bmR.post(MF('/customers'), member('01700000606', { samityId: s1 }), idem())).status).toBe(201);
  });
  it('members: list, detail 404, writes 404', async () => {
    expect(ids(await fsR.get(MF('/customers')))).toContain(m1);
    expect(ids(await fsR.get(MF('/customers')))).not.toContain(m2);
    expect(ids(await fsR.get(MF('/customers')))).not.toContain(m0);
    expect((await fsR.get(MF(`/customers/${m2}`))).status).toBe(404);
    expect((await fsR.get(MF(`/customers/${m0}`))).status).toBe(404);
    expect((await fsR.get(MF(`/customers/${m1}`))).status).toBe(200);
    expect(ids(await fsR.get(MF(`/customers?samityId=${s2}`)))).toEqual([]);
    expect((await fsR.post(MF(`/customers/${m2}/notes`), { clientId: randomUUID(), category: 'general', text: 'x' })).status).toBe(404);
    expect((await fsR.post(MF('/visits'), { clientId: randomUUID(), customerId: m2 })).status).toBe(404);
    expect((await fsR.post(MF('/promises'), { clientId: randomUUID(), customerId: m2, promisedDate: '2026-11-20', promisedAmountPoisha: 10_000 })).status).toBe(404);
    expect((await fsR.post(MF(`/customers/${m1}/notes`), { clientId: randomUUID(), category: 'general', text: 'ঠিক আছে' })).status).toBe(201);
  });
  it('an unlimited user (super admin) sees all of them (including the member without a samity)', async () => {
    const all = ids(await sa.get(MF('/customers')));
    expect(all).toEqual(expect.arrayContaining([m1, m2, m0]));
    expect((await sa.get(MF(`/customers/${m2}`))).status).toBe(200);
  });
  it('loans and collections follow the member', async () => {
    expect((await collect(sa, m1, loan1)).status).toBe(201);
    const c2 = await collect(sa, m2, loan2);
    expect(c2.status).toBe(201);
    expect(c2.body.id).toBeTruthy();
    const loansR = (await bmR.get(MF('/loans'))).body.items.map((l: { id: string }) => l.id);
    expect(loansR).toContain(loan1);
    expect(loansR).not.toContain(loan2);
    expect((await bmR.get(MF(`/loans/${loan2}`))).status).toBe(404);
    expect((await bmR.get(MF(`/loans/${loan1}`))).status).toBe(200);
    expect((await sa.get(MF(`/loans/${loan2}`))).status).toBe(200);
    const colR = (await bmR.get(MF('/collections'))).body;
    expect(colR.items.every((c: { customer: { id: string } }) => c.customer.id === m1)).toBe(true);
    expect(colR.items.length).toBe(1);
    const colU = (await sa.get(MF('/collections'))).body;
    expect(colU.items.map((c: { customer: { id: string } }) => c.customer.id).sort()).toEqual([m1, m2].sort());
    expect((await bmR.get(MF(`/collections/${c2.body.id}`))).status).toBe(404);
    expect((await sa.get(MF(`/collections/${c2.body.id}`))).status).toBe(200);
    expect((await bmR.get(MF(`/collections?q=${encodeURIComponent('সমিতি')}`))).body.items.length).toBe(1);
  });
  it('promises, visits, reports and the dashboard follow the member', async () => {
    const mkPromise = (c: C, customerId: string, loanId: string) => c.post(MF('/promises'), { clientId: randomUUID(), customerId, loanId, promisedDate: '2026-11-20', promisedAmountPoisha: 10_000 });
    expect((await mkPromise(sa, m1, loan1)).status).toBe(201);
    expect((await mkPromise(sa, m2, loan2)).status).toBe(201);
    expect((await sa.post(MF('/visits'), { clientId: randomUUID(), customerId: m2 })).status).toBe(201);
    const prR = (await bmR.get(MF('/promises'))).body.items;
    expect(prR.length).toBe(1);
    expect((await sa.get(MF('/promises'))).body.items.length).toBe(2);
    expect((await bmR.get(MF('/visits'))).body.items.length).toBe(0);
    expect((await sa.get(MF('/visits'))).body.items.length).toBe(1);
    const pfR = (await bmR.get(MF('/reports/portfolio'))).body.totals;
    const pfU = (await sa.get(MF('/reports/portfolio'))).body.totals;
    expect(pfR.loans).toBe(2); // m1 and the member bmR created in ONE
    expect(pfU.loans).toBeGreaterThan(pfR.loans);
    const ovR = (await bmR.get(MF('/dashboard/overview'))).body;
    const ovU = (await sa.get(MF('/dashboard/overview'))).body;
    expect(ovR.portfolio.loans).toBe(pfR.loans);
    expect(ovU.portfolio.loans).toBe(pfU.loans);
    expect(ovR.payStates.onTrack + ovR.payStates.dueToday + ovR.payStates.missedOne + ovR.payStates.missedMany + ovR.payStates.bad + ovR.payStates.paidOff).toBe(2);
  });
  it('moving a member to another samity moves their scope, loans and collections with it; the audit shows the names', async () => {
    const mv = await sa.patch(MF(`/customers/${m2}`), { samityId: s1, reason: 'ঠিকানা বদল' });
    expect(mv.status).toBe(200);
    expect(mv.body.samity.code).toBe('ONE');
    expect(ids(await fsR.get(MF('/customers')))).toContain(m2);
    expect((await bmR.get(MF(`/loans/${loan2}`))).status).toBe(200);
    expect((await bmR.get(MF('/collections'))).body.items.length).toBe(2);
    expect((await bmR.get(MF('/promises'))).body.items.length).toBe(2);
    expect((await bmR.get(MF('/visits'))).body.items.length).toBe(1);
    const audit = (await sa.get(MF(`/audit?entity=customer&entityId=${m2}&action=mf.customer.updated`))).body.items[0];
    expect(audit.before.samity).toEqual({ code: 'TWO', name: { bn: 'দ্বিতীয় সমিতি' } });
    expect(audit.after.samity).toMatchObject({ code: 'ONE' });
    const back = await sa.patch(MF(`/customers/${m2}`), { samityId: s2 });
    expect(back.body.samity.code).toBe('TWO');
    expect((await bmR.get(MF(`/loans/${loan2}`))).status).toBe(404);
    expect((await fsR.get(MF(`/customers/${m2}`))).status).toBe(404);
    // a limited user cannot move a member out of their samities, nor set none
    expect((await bmR.patch(MF(`/customers/${m1}`), { samityId: s2 })).status).toBe(400);
    expect((await bmR.patch(MF(`/customers/${m1}`), { samityId: null })).status).toBe(400);
    expect((await sa.patch(MF(`/customers/${m1}`), { samityId: 'nope' })).status).toBe(400);
    const hist = (await sa.get(MF(`/customers/${m2}/history`))).body.items.map((h: { action: string }) => h.action);
    expect(hist).toContain('field.samityId');
  });
  it('inbox: a limited manager sees no more items than an unlimited one', async () => {
    const all = (await sa.get(MF('/inbox?status=open'))).body.items as unknown[];
    const mine = (await bmR.get(MF('/inbox?status=open'))).body.items as unknown[];
    expect(mine.length).toBeLessThanOrEqual(all.length);
  });
});
