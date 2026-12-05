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





let cust = '';
let cust2 = '';
const pin = (lat: number, lng: number, over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), method: 'gps', lat, lng, mock: false, accuracyM: 8, ...over });

describe('MF-5c: pin proposals and contact attempts', () => {
  it('setup: two customers without a pin', async () => {
    cust = (await sa.post(MF('/customers'), body(), idem())).body.id;
    cust2 = (await sa.post(MF('/customers'), body({ phone: '01700000031', nid: '1990123456781', guarantor: { name: 'খ', phone: '01700000032', address: 'x' } }), idem())).body.id;
  });

  it('a customer with no pin takes the staff pin at once (when_missing); replay is the same proposal', async () => {
    const b = pin(22.7, 90.35);
    const r = await fsA.post(MF(`/customers/${cust}/pin-proposals`), b);
    expect(r.status).toBe(201);
    expect([r.body.applied, r.body.direct, r.body.proposal.status]).toEqual([true, false, 'approved']);
    expect((await sa.get(MF(`/customers/${cust}`))).body.location.point).toEqual({ lat: 22.7, lng: 90.35 });
    const r2 = await fsA.post(MF(`/customers/${cust}/pin-proposals`), b);
    expect(r2.status).toBe(200);
    expect(r2.body.proposal.id).toBe(r.body.proposal.id);
    expect((await fsA.post(MF(`/customers/${cust}/pin-proposals`), { ...b, lat: 22.9 })).status).toBe(409);
  });

  it('rejects a mock location and a GPS fix worse than the accuracy limit', async () => {
    expect((await fsA.post(MF(`/customers/${cust2}/pin-proposals`), pin(22.7, 90.35, { mock: true }))).status).toBe(400);
    expect((await fsA.post(MF(`/customers/${cust2}/pin-proposals`), pin(22.7, 90.35, { accuracyM: 80 }))).status).toBe(400);
  });

  it('a move of an existing pin waits for an approver; the approver decides; a newer proposal supersedes the older', async () => {
    const first = (await fsA.post(MF(`/customers/${cust}/pin-proposals`), pin(22.71, 90.36))).body;
    expect([first.applied, first.proposal.status]).toEqual([false, 'pending']);
    expect(first.proposal.distanceM).toBeGreaterThan(100);
    expect((await sa.get(MF(`/customers/${cust}`))).body.location.point).toEqual({ lat: 22.7, lng: 90.35 });
    const second = (await fsA.post(MF(`/customers/${cust}/pin-proposals`), pin(22.72, 90.37))).body;
    const queue = (await bm.get(MF('/pin-proposals?status=pending'))).body.items as { id: string }[];
    expect(queue.map((x) => x.id)).toEqual([second.proposal.id]);
    // the queue names the member and carries the chip counts (1.73.0)
    const q = (await bm.get(MF('/pin-proposals?status=pending'))).body;
    expect(q.items[0].customer.name.bn).toBeTruthy();
    expect(q.items[0].branch.code).toBeTruthy();
    expect(q.counts.pending).toBe(1);
    expect(q.counts.superseded).toBeGreaterThanOrEqual(1);
    expect((await fsA.get(MF('/pin-proposals?status=pending'))).status).toBe(403);
    expect((await bm.post(MF(`/pin-proposals/${second.proposal.id}/decision`), { decision: 'reject' })).status).toBe(400);
    const ok = await bm.post(MF(`/pin-proposals/${second.proposal.id}/decision`), { decision: 'approve' });
    expect(ok.body.status).toBe('approved');
    expect((await sa.get(MF(`/customers/${cust}`))).body.location.point).toEqual({ lat: 22.72, lng: 90.37 });
    expect((await bm.post(MF(`/pin-proposals/${second.proposal.id}/decision`), { decision: 'approve' })).status).toBe(422);
    const mine = (await fsA.get(MF('/pin-proposals/mine'))).body.items as { status: string }[];
    expect(mine.map((x) => x.status)).toEqual(expect.arrayContaining(['approved', 'superseded']));
  });

  it('an approver sets the pin directly', async () => {
    const r = await bm.post(MF(`/customers/${cust}/pin-proposals`), pin(22.8, 90.4));
    expect([r.body.applied, r.body.direct]).toEqual([true, true]);
  });

  it('the pin reaches the phones: the customer is on the change feed after a pin is set', async () => {
    const before = (await bm.get(MF('/sync/pull?cursor=0&limit=500'))).body.nextCursor;
    const r = await bm.post(MF(`/customers/${cust}/pin-proposals`), pin(22.81, 90.41));
    expect(r.body.applied).toBe(true);
    const feed = await bm.get(MF(`/sync/pull?cursor=${before ?? 0}&limit=500`));
    expect(feed.body.changes.some((c: { entity: string; id: string }) => c.entity === 'customer' && c.id === cust)).toBe(true);
  });

  it('sync push: a pin proposal and a contact attempt (the number is never sent or stored)', async () => {
    const pb = pin(22.5, 90.2);
    const ca = randomUUID();
    const muts = [
      { mutationId: pb.clientId, entity: 'pin_proposal', op: 'create', payload: { ...pb, customerId: cust2 }, clientTime: '2026-11-15T04:00:00Z' },
      { mutationId: ca, entity: 'contact_attempt', op: 'create', payload: { customerId: cust, channel: 'call', outcome: 'connected', target: 'customer', phoneIndex: 0, at: '2026-11-15T04:05:00Z' }, clientTime: '2026-11-15T04:05:00Z' },
    ];
    const res = await fsA.post(MF('/sync/push'), { mutations: muts });
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied']);
    const again = await fsA.post(MF('/sync/push'), { mutations: muts });
    expect(again.body.results.map((r: { status: string }) => r.status)).toEqual(['replayed', 'replayed']);
    const bad = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'contact_attempt', op: 'create', payload: { customerId: cust, channel: 'carrier-pigeon', at: '2026-11-15T04:05:00Z' }, clientTime: '2026-11-15T04:05:00Z' }] });
    expect(bad.body.results[0].status).toBe('rejected');
  });
});
