import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';

let t: TestApp;
let s: Seeded;
let cust = '';

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await deltaSync();
  cust = (await getByErpId('100246'))!.id;
  await applyAssignments([{ customerId: cust, assigneeId: s.fs1.id }]);
  await setSystem('cash.limitPoisha', 1_000_000);
});
afterAll(async () => t.close());

describe('two deposits of one person at the same moment (FR-CASH-003)', () => {
  it('cannot both spend the same cash in hand: one is saved, the other is 409 and its retry is checked afresh', async () => {
    const fs = await as(t, '01700000003');
    const c = await fs.post(
      '/collections',
      { clientId: randomUUID(), customerId: cust, amountPoisha: 150_000, method: 'cash', receiptNo: 'BRL01-FS014-261115-0001', recordedAt: '2026-11-15T03:00:00Z', geo: { lat: 22.7, lng: 90.36, accuracyM: 10 } },
      { 'idempotency-key': randomUUID() },
    );
    expect(c.status).toBe(201);
    // two part payments (they take no collection whole), sent together; together they are more than in hand
    const bodies = [0, 1].map(() => ({ clientId: randomUUID(), amountPoisha: 100_000, destination: 'manager', depositedAt: '2026-11-15T09:00:00Z' }));
    const keys = [randomUUID(), randomUUID()];
    const res = await Promise.all(bodies.map((b, i) => fs.post('/cash/deposits', b, { 'idempotency-key': keys[i]! })));
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = res.findIndex((r) => r.status === 409);
    expect(res[lost]!.body.details.reason).toBe('STATUS_CHANGED');
    expect((await fs.get('/cash/me')).body.onHandPoisha).toBe(50_000);
    // the phone sends the lost one again (same key): now it is measured against what is left
    const again = await fs.post('/cash/deposits', bodies[lost]!, { 'idempotency-key': keys[lost]! });
    expect(again.body.details.rule).toBe('DEPOSIT_EXCEEDS_ON_HAND');
    // one after the other still works
    const rest = await fs.post('/cash/deposits', { clientId: randomUUID(), amountPoisha: 50_000, destination: 'manager', depositedAt: '2026-11-15T09:05:00Z' }, { 'idempotency-key': randomUUID() });
    expect(rest.status).toBe(201);
    expect((await fs.get('/cash/me')).body.onHandPoisha).toBe(0);
  });
});
