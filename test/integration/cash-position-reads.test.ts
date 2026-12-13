import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { db } from '../../src/core/db/index.js';

let t: TestApp;
let s: Seeded;
let cust = '';
let n = 0;

beforeAll(async () => {
  t = await createTestApp();
  t.erp.allowSameDay = true;
  s = await seedBasics(t);
  await deltaSync();
  cust = (await getByErpId('100246'))!.id;
  await applyAssignments([{ customerId: cust, assigneeId: s.fs1.id }]);
  await setSystem('cash.limitPoisha', 10_000_000);
});
afterAll(async () => t.close());

describe('cash in hand reads only what is not handed in yet (C1)', () => {
  it('same totals as before, and the read skips the deposited history through the new index', async () => {
    const fs = await as(t, '01700000003');
    const collect = (amountPoisha: number) =>
      fs.post(
        '/collections',
        { clientId: randomUUID(), customerId: cust, amountPoisha, method: 'cash', receiptNo: `BRL01-FS014-261115-${String(++n).padStart(4, '0')}`, recordedAt: '2026-11-15T03:00:00Z', geo: { lat: 22.7, lng: 90.36, accuracyM: 10 } },
        { 'idempotency-key': randomUUID() },
      );
    for (let i = 0; i < 4; i++) expect((await collect(100_000)).status).toBe(201);
    const dep = await fs.post('/cash/deposits', { clientId: randomUUID(), amountPoisha: 400_000, destination: 'manager', depositedAt: '2026-11-15T09:00:00Z' }, { 'idempotency-key': randomUUID() });
    expect(dep.status).toBe(201);
    await collect(70_000);
    const me = (await fs.get('/cash/me')).body;
    expect(me).toMatchObject({ onHandPoisha: 70_000, todayCashPoisha: 470_000 });
    expect((await fs.get('/cash/me/collections')).body.items).toHaveLength(1);

    const plan = await db()
      .collection('collections')
      .find({ collectorId: s.fs1.id, method: 'cash', 'deposit.id': null })
      .sort({ recordedAt: 1, _id: 1 })
      .explain('executionStats');
    const stats = (plan as { executionStats: { totalDocsExamined: number } }).executionStats;
    expect(JSON.stringify(plan)).toContain('collectorId_1_deposit.id_1_method_1_recordedAt_1');
    expect(stats.totalDocsExamined).toBe(1); // the four deposited ones are not read
  });
});
