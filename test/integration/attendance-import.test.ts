import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, client, createTestApp, fixture, login, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { signWebhook } from '../../src/modules/erp-gateway/index.js';
import { clearSettingsCache, setSystem } from '../../src/modules/settings/index.js';
import { dispatchOutbox, OutboxModel } from '../../src/core/events/outbox.js';
import { ChangeModel } from '../../src/core/changefeed/index.js';
import { AuditLogModel } from '../../src/modules/audit/models/audit-log.model.js';

// 1.63.0 (FR-ATT-018): a correction an ERP user makes comes into FOS as an override with source `erp`.
const SECRET = 'test-webhook-secret-att-import-0000000000'; // fake, test only
let t: TestApp;
let s: Seeded;
let seq = 9000;
const SA = '01700000001';
const BM = '01700000002';
const FS2 = '01700000004';
const IMPORT = 'hr.import_corrections';
const web = async (phone: string) => client(t.app, (await login(t.app, phone, { client: 'web', deviceId: `web-${phone}` })).accessToken);
const pending = async () => OutboxModel.countDocuments({ type: IMPORT, status: { $in: ['pending', 'processing'] } });
const dayOf = async (date: string) => (await (await web(SA)).get(`/attendance/days/${s.fs2.id}/${date}/override`)).body;

async function webhook(body: Record<string, unknown>) {
  const raw = JSON.stringify({ id: String(++seq), type: 'attendance.changed', employeeId: 8, branchId: 3, ...body });
  const ts = String(Math.floor(t.clock.now().getTime() / 1000));
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/v1/erp/webhook',
    headers: { 'content-type': 'application/json', 'x-field-timestamp': ts, 'x-field-signature': signWebhook(SECRET, ts, raw), 'x-field-event-id': String(seq) },
    payload: raw,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

beforeAll(async () => {
  t = await createTestApp({ env: { ERP_WEBHOOK_SECRET: SECRET } }); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  await setSystem('erp.hrSync', true);
  clearSettingsCache();
  t.erp.hr.seedLaravel({ days: fixture('hr.attendance-days.corrections.ok.json') });
});
afterAll(async () => t.close());

describe('attendance.changed → hr.import_corrections (FR-ATT-018)', () => {
  it('an ERP user set leave on one day: override with source erp, audit, push with their name, change feed', async () => {
    expect(await webhook({ date: '2026-11-10', channel: 'erp' })).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await pending()).toBe(1);
    await dispatchOutbox();
    expect(await pending()).toBe(0);
    const d = await dayOf('2026-11-10');
    expect(d).toMatchObject({
      override: { status: 'leave', reason: 'family wedding', byName: 'HR Officer', source: 'erp', at: '2026-11-11T04:00:00.000Z' },
      items: [{ from: null, to: 'leave', reason: 'family wedding', byName: 'HR Officer', source: 'erp' }],
      erpCorrection: { status: 'leave', reason: 'family wedding', byName: 'HR Officer', at: '2026-11-11T04:00:00.000Z', firstIn: null, lastOut: null },
      erpSync: null,
    });
    expectConforms('GET', '/attendance/days/{userId}/{date}/override', 200, d);
    const a = await AuditLogModel.findOne({ action: 'attendance.override_imported', entityId: `${s.fs2.id}:2026-11-10` }).lean();
    expect(a).toMatchObject({ actorId: null, actorRole: 'system', actorName: 'ERP: HR Officer', reason: 'family wedding', after: { override: 'leave', source: 'erp' } });
    const n = (await (await as(t, FS2)).get('/notifications')).body.items.find((i: { type: string }) => i.type === 'attendance.overridden');
    expect(n).toMatchObject({ data: { businessDate: '2026-11-10', status: 'leave', source: 'erp' } });
    expect(n.body.en).toContain('HR Officer set your attendance of 2026-11-10');
    expect(n.body.en).toContain('in the ERP');
    expect(await ChangeModel.findOne({ entity: 'attendance_day', entityId: `${s.fs2.id}:2026-11-10` }).lean()).not.toBeNull();
    // the same event again: nothing new
    await webhook({ date: '2026-11-10', channel: 'erp' });
    await dispatchOutbox();
    expect((await dayOf('2026-11-10')).items).toHaveLength(1);
    expect(await AuditLogModel.countDocuments({ action: 'attendance.override_imported' })).toBe(1);
  });

  it('a change FOS made itself (channel field_api) is not read back', async () => {
    expect((await webhook({ date: '2026-11-11', channel: 'field_api' })).body.status).toBe('applied');
    expect(await pending()).toBe(0);
  });

  it('no date (older ERP, no channel): the month is read; field_api days skipped; old payloads import; times-only kept apart', async () => {
    expect((await webhook({})).body.status).toBe('applied');
    expect(await pending()).toBe(1);
    await dispatchOutbox();
    expect((await dayOf('2026-11-11')).override).toBeNull();
    expect(await dayOf('2026-11-12')).toMatchObject({
      override: { status: 'present', reason: 'machine was down', source: 'erp' },
      erpCorrection: { status: 'present', firstIn: '2026-11-12T03:58:00.000Z', lastOut: '2026-11-12T12:05:00.000Z' },
    });
    const times = await dayOf('2026-11-13');
    expect(times.override).toBeNull();
    expect(times.erpCorrection).toMatchObject({ status: null, reason: 'times fixed', firstIn: '2026-11-13T04:01:00.000Z', lastOut: '2026-11-13T13:00:00.000Z' });
    expect(await AuditLogModel.countDocuments({ action: 'attendance.override_imported' })).toBe(2);
  });

  it('newest change wins: a later FOS override stays; a later ERP correction replaces it', async () => {
    const sa = await web(SA);
    expect((await sa.put(`/attendance/days/${s.fs2.id}/2026-11-10/override`, { status: 'present', reason: 'was at a customer' })).status).toBe(200);
    await webhook({ date: '2026-11-10', channel: 'erp' });
    await dispatchOutbox();
    expect((await dayOf('2026-11-10')).override).toMatchObject({ status: 'present', source: 'fos' });
    t.clock.advance(60 * 60_000);
    const day = t.erp.hr.days.get('8:2026-11-10')!;
    t.erp.hr.days.set('8:2026-11-10', { ...day, correction: { ...day.correction!, status: 'absent', reason: 'did not come', at: '2026-11-15T10:30:00+06:00', channel: 'erp' } });
    await webhook({ date: '2026-11-10', channel: 'erp' });
    await dispatchOutbox();
    const d = await dayOf('2026-11-10');
    expect(d.override).toMatchObject({ status: 'absent', reason: 'did not come', source: 'erp' });
    expect(d.items.map((h: { to: string; source: string }) => `${h.to}:${h.source}`)).toEqual(['leave:erp', 'present:fos', 'absent:erp']);
  });

  it('ERP unreachable: the import is retried', async () => {
    t.erp.hr.unavailable = true;
    await webhook({ date: '2026-11-12', channel: 'erp' });
    const stats = await dispatchOutbox();
    expect(stats.retried).toBe(1);
    expect(await pending()).toBe(1);
    t.erp.hr.unavailable = false;
    t.clock.advance(60 * 60_000);
    await dispatchOutbox();
    expect(await pending()).toBe(0);
  });
});

describe('GET /attendance/overrides (FR-ATT-018)', () => {
  const q = 'from=2026-11-01&to=2026-11-30';
  it('401, 403, 400, out-of-scope 404', async () => {
    expect((await client(t.app).get(`/attendance/overrides?${q}`)).status).toBe(401);
    const fs = await (await as(t, FS2)).get(`/attendance/overrides?${q}`);
    expect(fs.status).toBe(403);
    expectConforms('GET', '/attendance/overrides', 403, fs.body);
    const bm = await web(BM);
    const bad = await bm.get('/attendance/overrides?from=2026-11-01&to=2027-03-01');
    expect(bad.status).toBe(400);
    expectConforms('GET', '/attendance/overrides', 400, bad.body);
    expect((await bm.get('/attendance/overrides?from=2026-11-01')).status).toBe(400);
    const out = await bm.get(`/attendance/overrides?${q}&branchId=${s.branchB}`);
    expect(out.status).toBe(404);
    expectConforms('GET', '/attendance/overrides', 404, out.body);
    expect((await bm.get(`/attendance/overrides?${q}&userId=${s.fsB.id}`)).status).toBe(404);
  });

  it('every change, newest first, with who, the source and the override in force; filters; ETag', async () => {
    const bm = await web(BM);
    const r = await bm.get(`/attendance/overrides?${q}&branchId=${s.branchA}`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/attendance/overrides', 200, r.body);
    expect(r.body.items.map((i: { businessDate: string; to: string; source: string }) => `${i.businessDate}:${i.to}:${i.source}`)).toEqual([
      '2026-11-10:absent:erp',
      '2026-11-10:present:fos',
      '2026-11-12:present:erp',
      '2026-11-10:leave:erp',
    ]);
    expect(r.body.items[0]).toMatchObject({ user: { id: s.fs2.id, employeeCode: 'FS015', branchCode: 'BRL01' }, byName: 'HR Officer', current: { status: 'absent', source: 'erp' } });
    const erp = await bm.get(`/attendance/overrides?${q}&userId=${s.fs2.id}&source=fos`);
    expect(erp.body.items).toHaveLength(1);
    const etag = r.headers.etag as string;
    expect(etag).toBeTruthy();
    expect((await bm.get(`/attendance/overrides?${q}&branchId=${s.branchA}`, { 'if-none-match': etag })).status).toBe(304);
  });
});
