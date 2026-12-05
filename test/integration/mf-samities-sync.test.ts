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
let fsRId = '';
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
  fsRId = r.id;
  return withBm ? (await mk('01700000304', 'mf_branch_manager', [branchA], 'BMR', [s1])).c : null;
};
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

beforeAll(async () => {
  await setup(['customers'], false);
  const mkMember = async (phone: string, over: Record<string, unknown>) => (await sa.post(MF('/customers'), member(phone, over), idem())).body;
  const a = await mkMember('01700000601', { samityId: s1 });
  const b = await mkMember('01700000602', { samityId: s2 });
  const c = await mkMember('01700000603', {});
  [m1, m2, m0] = [a.id, b.id, c.id];
  [loan1, loan2] = [a.loans[0].id, b.loans[0].id];
});

describe('sync', () => {
  const pull = async (c: C, cursor: string) => (await c.get(MF(`/sync/pull?cursor=${cursor}&limit=500`))).body as { changes: { entity: string; op: string; id: string; data?: { id: string } }[]; nextCursor: string };
  const drain = async (c: C) => {
    const out: { stage: string; items: { id: string }[] }[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 30; i++) {
      const r = (await c.get(MF(`/sync/bootstrap${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`))).body;
      out.push({ stage: r.stage, items: r.items });
      if (r.done) break;
      cursor = r.nextCursor;
    }
    return out;
  };
  it('bootstrap carries the samity entity and only the limited user\'s members, loans and samities', async () => {
    const stages = await drain(fsR);
    const of = (s: string) => stages.filter((x) => x.stage === s).flatMap((x) => x.items.map((i) => i.id));
    expect(of('samity')).toEqual([s1]);
    expect(of('customer')).toContain(m1);
    expect(of('customer')).not.toContain(m2);
    expect(of('customer')).not.toContain(m0);
    expect(of('loan')).toContain(loan1);
    expect(of('loan')).not.toContain(loan2);
    const sam = stages.find((x) => x.stage === 'samity')!.items[0] as unknown as { data: Record<string, unknown> };
    expect(sam.data).toMatchObject({ id: s1, branchId: branchA, code: 'ONE', active: true });
    const cust = stages.find((x) => x.stage === 'customer')!.items.find((i) => i.id === m1) as unknown as { data: { samityId: string; samity: { code: string } } };
    expect(cust.data.samityId).toBe(s1);
    expect(cust.data.samity.code).toBe('ONE');
  });
  it('pull: a member that moves in comes as an upsert, one that moves out as a delete', async () => {
    const start = (await pull(fsR, '0')).nextCursor;
    await sa.patch(MF(`/customers/${m2}`), { samityId: s1 });
    let r = await pull(fsR, start);
    expect(r.changes.some((c) => c.entity === 'customer' && c.id === m2 && c.op === 'upsert')).toBe(true);
    expect(r.changes.some((c) => c.entity === 'loan' && c.id === loan2 && c.op === 'upsert')).toBe(true);
    await sa.patch(MF(`/customers/${m2}`), { samityId: s2 });
    r = await pull(fsR, r.nextCursor);
    expect(r.changes.some((c) => c.entity === 'customer' && c.id === m2 && c.op === 'delete')).toBe(true);
    expect(r.changes.some((c) => c.entity === 'customer' && c.id === m2 && c.op === 'upsert')).toBe(false);
  });
  it('pull: changing the user\'s samityIds sends the newly allowed members and deletes the others', async () => {
    const start = (await pull(fsR, '0')).nextCursor;
    await sa.patch(MF(`/users/${fsRId}`), { samityIds: [s1, s2] });
    let r = await pull(fsR, start);
    expect(r.changes.some((c) => c.entity === 'customer' && c.id === m2 && c.op === 'upsert' && c.data)).toBe(true);
    expect(r.changes.some((c) => c.entity === 'samity' && c.id === s2 && c.op === 'upsert')).toBe(true);
    expect(ids(await fsR.get(MF('/customers')))).toContain(m2);
    await sa.patch(MF(`/users/${fsRId}`), { samityIds: [s1] });
    r = await pull(fsR, r.nextCursor);
    expect(r.changes.some((c) => c.entity === 'customer' && c.id === m2 && c.op === 'delete')).toBe(true);
    expect(r.changes.some((c) => c.entity === 'samity' && c.id === s2 && c.op === 'delete')).toBe(true);
    expect(ids(await fsR.get(MF('/customers')))).not.toContain(m2);
    // a samity change by an editor reaches the limited phone as a samity upsert
    const c0 = r.nextCursor;
    await sa.patch(MF(`/samities/${s1}`), { name: { bn: 'প্রথম (সংশোধিত)' } });
    const r2 = await pull(fsR, c0);
    expect(r2.changes.find((c) => c.entity === 'samity' && c.id === s1)?.op).toBe('upsert');
  });
});
