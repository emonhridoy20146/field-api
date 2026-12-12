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
