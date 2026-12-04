import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { registerMutation } from '../../src/modules/microfinance/sync.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let fs: ReturnType<typeof client>;
let fsRaw = '';
let branchA = '';
let branchB = '';
let applied = 0;
const login = (phone: string, password = PW, deviceId?: string, h: Record<string, string> = {}) => t.app.inject({ method: 'POST', url: MF('/auth/login'), headers: h, payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
const idem = () => ({ 'idempotency-key': randomUUID() });
const cust = (branchId: string, n: number) => ({
  branchId, name: { bn: `গ্রাহক ${n}` }, fatherName: 'পিতা', motherName: 'মাতা', phone: `0170000${String(1000 + n)}`, address: { line: 'x' }, nid: `19901234${String(10000 + n)}`,
  guarantor: { name: 'জামিন', phone: `0180000${String(1000 + n)}`, address: 'x' }, loan: { openingReceivablePoisha: 100_000, takenOn: '2026-08-01', maturityDate: '2027-07-31' },
});

beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const s = await seedMfStaging(PW);
  [branchA, branchB] = s.branches as [string, string];
  const first = await login('01700000101');
  const c0 = client(t.app, first.json().accessToken);
  await c0.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
  const u = await sa.post(MF('/users'), { name: { bn: 'কর্মী' }, phone: '01700000401', role: 'mf_field_staff', branchIds: [branchA], employeeCode: 'FSY' });
  const dev = 'dev-sync';
  await login('01700000401', u.body.temporaryPassword, dev);
  const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === u.body.user.id);
  await sa.post(MF(`/devices/${pending.id}/approve`));
  const tok = (await login('01700000401', u.body.temporaryPassword, dev)).json().accessToken;
  await client(t.app, tok).post(MF('/auth/password/change'), { current: u.body.temporaryPassword, next: 'Mf-Staff-Pass-9' });
  fsRaw = (await login('01700000401', 'Mf-Staff-Pass-9', dev)).json().accessToken;
  fs = client(t.app, fsRaw, { 'x-client': 'ashar-alo/0.1.0 (android 11; Redmi 9A)' });
  for (let i = 1; i <= 3; i++) await sa.post(MF('/customers'), cust(branchA, i), idem());
  await sa.post(MF('/customers'), cust(branchB, 4), idem());
  registerMutation('test_echo', { apply: async (_a, m) => { applied++; return { entityId: String(m.payload.id), data: { echoed: m.payload.id } }; } });
  registerMutation('test_conflict', { apply: async () => ({ entityId: 'x', conflict: { code: 'LOAN_CLOSED' } }) });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

describe('bootstrap (FR-MF-180)', () => {
  it('pages through the staged snapshot of the user\'s scope only, and reports where the feed starts', async () => {
    const seen: { entity: string; id: string }[] = [];
    let cursor: string | undefined;
    let feedSeq = 0;
    for (let i = 0; i < 20; i++) {
      const r = await fs.get(MF(`/sync/bootstrap${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`));
      expect(r.status).toBe(200);
      seen.push(...r.body.items);
      feedSeq = Math.max(feedSeq, r.body.feedSeq);
      if (r.body.done) break;
      cursor = r.body.nextCursor;
    }
    const by = (e: string) => seen.filter((x) => x.entity === e).length;
    expect(by('customer')).toBe(3); // branch B's customer is not in scope
    expect(by('loan')).toBe(3);
    expect(by('branch')).toBe(1);
    expect(by('staff')).toBeGreaterThanOrEqual(1);
    expect(feedSeq).toBeGreaterThan(0);
    const custItem = (await fs.get(MF('/sync/bootstrap?cursor=customer%3A'))).body.items[0];
    expect(custItem.data.nid).toBeNull(); // field staff never get the full NID in the feed
    expect(custItem.data.nidLast4).toBeTruthy();
  });
});

describe('pull (FR-MF-180)', () => {
  it('returns new changes after the cursor, with me, settings and flags, and nothing out of scope', async () => {
    const first = await fs.get(MF('/sync/pull?cursor=0&limit=500'));
    expect(first.status).toBe(200);
    expect(first.body.me.role).toBe('mf_field_staff');
    expect(first.body.settings['mf.collections.methods']).toBeTruthy();
    expect(first.body.flags['mf.module.customers']).toBe(true);
    expect(first.body.changes.every((c: { entity: string; op: string; data?: { branch?: { id: string } } }) => c.entity !== 'customer' || c.op === 'delete' || c.data?.branch?.id === branchA)).toBe(true);
    const head = first.body.nextCursor;
    // a change in the user's branch arrives; one in branch B does not carry data for this user
    const made = await sa.post(MF('/customers'), cust(branchA, 5), idem());
    await sa.post(MF('/customers'), cust(branchB, 6), idem());
    const next = await fs.get(MF(`/sync/pull?cursor=${head}`));
    const ids = next.body.changes.filter((c: { entity: string; op: string }) => c.entity === 'customer' && c.op === 'upsert').map((c: { id: string }) => c.id);
    expect(ids).toContain(made.body.id);
    expect(next.body.changes.filter((c: { entity: string; op: string }) => c.entity === 'customer' && c.op === 'upsert')).toHaveLength(1);
    expect(next.body.hasMore).toBe(false);
  });
  it('a transfer out of the branch arrives as a delete (scope removal)', async () => {
    const cursor = (await fs.get(MF('/sync/pull?cursor=0&limit=500'))).body.nextCursor;
    const c = (await sa.get(MF('/customers?q=গ্রাহক 1'))).body.items[0];
    await sa.post(MF(`/customers/${c.id}/transfer`), { toBranchId: branchB, reason: 'moved house' });
    const r = await fs.get(MF(`/sync/pull?cursor=${cursor}`));
    expect(r.body.changes.some((x: { entity: string; op: string; id: string }) => x.entity === 'customer' && x.op === 'delete' && x.id === c.id)).toBe(true);
    expect((await fs.get(MF(`/customers/${c.id}`))).status).toBe(404);
  });
  it('paging: limit 1 gives hasMore and a cursor that continues', async () => {
    const a = await fs.get(MF('/sync/pull?cursor=0&limit=1'));
    expect(a.body.hasMore).toBe(true);
    const b = await fs.get(MF(`/sync/pull?cursor=${a.body.nextCursor}&limit=1`));
    expect(b.body.changes[0].seq).toBeGreaterThan(a.body.changes[0].seq);
  });
});

describe('push (FR-MF-181)', () => {
  const m = (over: Record<string, unknown> = {}) => ({ mutationId: randomUUID(), entity: 'test_echo', op: 'create', payload: { id: 'e1' }, clientTime: '2026-12-04T05:00:00Z', ...over });
  it('applies once; the same mutationId and payload replays; a different payload is rejected, never dropped', async () => {
    const one = m();
    const a = await fs.post(MF('/sync/push'), { mutations: [one] });
    expect(a.body.results[0]).toMatchObject({ status: 'applied', entityId: 'e1', data: { echoed: 'e1' } });
    const before = applied;
    const b = await fs.post(MF('/sync/push'), { mutations: [one] });
    expect(b.body.results[0].status).toBe('replayed');
    expect(applied).toBe(before);
    const c = await fs.post(MF('/sync/push'), { mutations: [{ ...one, payload: { id: 'other' } }] });
    expect(c.body.results[0]).toMatchObject({ status: 'rejected', code: 'IDEMPOTENCY_MISMATCH' });
  });
  it('conflicts are stored results, unknown entities are rejected with a code, and 51 mutations are refused', async () => {
    const r = await fs.post(MF('/sync/push'), { mutations: [m({ entity: 'test_conflict' }), m({ entity: 'no_such_thing' })] });
    expect(r.body.results[0]).toMatchObject({ status: 'conflict', code: 'LOAN_CLOSED' });
    expect(r.body.results[1]).toMatchObject({ status: 'rejected', code: 'UNKNOWN_ENTITY' });
    expect((await fs.post(MF('/sync/push'), { mutations: Array.from({ length: 51 }, () => m()) })).status).toBe(400);
  });
  it('records the phone\'s pending count on its device row', async () => {
    await fs.post(MF('/sync/push'), { deviceState: { pending: 7 }, mutations: [] });
    const dev = (await sa.get(MF('/devices'))).body.items.find((d: { appVersion?: string }) => d.appVersion === '0.1.0');
    expect(dev).toBeTruthy();
  });
});

describe('version gate (FR-MF-017)', () => {
  it('an app older than mf.app.minVersion gets 426 UPGRADE_REQUIRED on sync', async () => {
    await sa.patch(MF('/settings'), { values: { 'mf.app.minVersion': '0.2.0' }, reason: 'gate test' });
    const old = await fs.get(MF('/sync/pull?cursor=0'));
    expect(old.status).toBe(426);
    expect(old.body.details.minVersion).toBe('0.2.0');
    const ok = await client(t.app, fsRaw, { 'x-client': 'ashar-alo/0.2.0 (android 11; Redmi 9A)' }).get(MF('/sync/pull?cursor=0'));
    expect(ok.status).toBe(200);
  });
});
