import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import * as audit from '../../src/modules/audit/index.js';
import { verifyChain } from '../../src/modules/audit/service.js';
import { AuditLogModel } from '../../src/modules/audit/models/audit-log.model.js';
import { getSetting } from '../../src/modules/settings/index.js';
import { getUser } from '../../src/modules/users/index.js';

// CLAUDE.md §3: an audited change and its audit entry commit together, and the audit chain never breaks.
let t: TestApp;
let s: Seeded;
const SA = '01700000001';

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('audit chain', () => {
  it('stays whole when many entries are written at once without a caller transaction', async () => {
    const before = await AuditLogModel.countDocuments();
    await Promise.all(Array.from({ length: 12 }, (_, i) => audit.record({ actor: null, action: 'test.parallel', entity: 'test', entityId: `e${i}` })));
    expect(await AuditLogModel.countDocuments()).toBe(before + 12);
    const seqs = (await AuditLogModel.find().sort({ seq: 1 }).select('seq').lean()).map((r) => r.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(await verifyChain()).toMatchObject({ ok: true, brokenAt: null });
  });

  it('an entry whose row cannot be written leaves the chain head where it was', async () => {
    const good = await verifyChain();
    const spy = vi.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('disk full') as never);
    await expect(audit.record({ actor: null, action: 'test.lost', entity: 'test', entityId: 'x' })).rejects.toThrow('disk full');
    spy.mockRestore();
    await audit.record({ actor: null, action: 'test.next', entity: 'test', entityId: 'y' });
    expect(await verifyChain()).toMatchObject({ ok: true, checked: good.checked + 1 });
  });
});

describe('a change and its audit entry are one write', () => {
  it('settings: one bad key saves nothing; a good request saves every key with its entry', async () => {
    const sa = await as(t, SA);
    const was = await getSetting<number>('collections.geofenceM');
    const bad = await sa.patch('/settings', { changes: { 'collections.geofenceM': 450, 'app.minVersion': 5 }, reason: 'one of these is wrong' });
    expect(bad.status).toBe(400);
    expect(await getSetting<number>('collections.geofenceM')).toBe(was);
    expect(await AuditLogModel.countDocuments({ action: 'settings.changed', entityId: 'collections.geofenceM', reason: 'one of these is wrong' })).toBe(0);
    const ok = await sa.patch('/settings', { changes: { 'collections.geofenceM': 450, 'erp.staleAfterMin': 20 }, reason: 'both fine' });
    expect(ok.status).toBe(200);
    expect(await getSetting<number>('collections.geofenceM')).toBe(450);
    expect(await AuditLogModel.countDocuments({ action: 'settings.changed', reason: 'both fine' })).toBe(2);
  });

  it('users: when the audit entry cannot be written, the deactivation is not saved either', async () => {
    const sa = await as(t, SA);
    const spy = vi.spyOn(AuditLogModel, 'create').mockRejectedValue(new Error('audit down') as never);
    const r = await sa.post(`/users/${s.fs2.id}/deactivate`, { reason: 'Left the company' });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect((await getUser(s.fs2.id))!.active).toBe(true);
    const ok = await sa.post(`/users/${s.fs2.id}/deactivate`, { reason: 'Left the company' });
    expect(ok.status).toBe(200);
    expect((await getUser(s.fs2.id))!.active).toBe(false);
    expect(await AuditLogModel.countDocuments({ action: 'user.deactivated', entityId: s.fs2.id })).toBe(1);
    expect((await verifyChain()).ok).toBe(true);
  });
});

describe('more changes that commit with their audit entry (devices, calendar, shifts, sign-out)', () => {
  const down = () => vi.spyOn(AuditLogModel, 'create').mockRejectedValue(new Error('audit down') as never);

  it('holiday and shift: nothing is saved when the entry cannot be written', async () => {
    const sa = await as(t, SA);
    const spy = down();
    const h = await sa.post('/calendar/holidays', { date: '2026-12-16', name: { bn: 'বিজয় দিবস', en: 'Victory Day' } });
    const sh = await sa.post('/shifts', { name: 'Night test', start: '20:00', end: '23:00' });
    spy.mockRestore();
    expect([h.status, sh.status]).toEqual([500, 500]);
    expect((await sa.get('/calendar/holidays?year=2026')).body.some((x: { date: string }) => x.date === '2026-12-16')).toBe(false);
    expect((await sa.get('/shifts')).body.some((x: { name: string }) => x.name === 'Night test')).toBe(false);
    const ok = await sa.post('/calendar/holidays', { date: '2026-12-16', name: { bn: 'বিজয় দিবস', en: 'Victory Day' } });
    expect(ok.status).toBe(201);
    expect(await AuditLogModel.countDocuments({ action: 'holiday.created', entityId: ok.body.id })).toBe(1);
  });

  it('device removal: the phone stays bound when the entry cannot be written', async () => {
    const fs = await as(t, '01700000003'); // binds this phone
    const sa = await as(t, SA);
    const dev = ((await sa.get(`/devices?userId=${s.fs1.id}`)).body as { id: string; userId: string; status: string }[]).find((d) => d.userId === s.fs1.id && d.status === 'active')!;
    const spy = down();
    const r = await sa.post(`/devices/${dev.id}/unbind`, { reason: 'Phone lost' });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect((await fs.get('/auth/me')).status).toBe(200); // still signed in
    const ok = await sa.post(`/devices/${dev.id}/unbind`, { reason: 'Phone lost' });
    expect(ok.status).toBe(200);
    expect(await AuditLogModel.countDocuments({ action: 'device.unbound', reason: 'Phone lost' })).toBe(1);
    expect((await fs.get('/auth/me')).status).toBe(401);
  });

  it('sign-out: the session stays live when the entry cannot be written', async () => {
    const sa = await as(t, SA);
    const spy = down();
    const r = await sa.post('/auth/logout', {});
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect((await sa.get('/auth/me')).status).toBe(200);
    expect((await sa.post('/auth/logout', {})).status).toBe(204);
    expect((await sa.get('/auth/me')).status).toBe(401);
    expect((await verifyChain()).ok).toBe(true);
  });
});
