import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { IdempotencyModel, STALE_PENDING_MS, payloadHash, withIdempotency } from '../../src/core/idempotency/index.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';

let t: TestApp;
let s: Seeded;

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
  await deltaSync();
});
afterAll(async () => t.close());

describe('idempotency record left pending by a request that died', () => {
  it('is refused while it may still run, taken over once stale, and replays after that', async () => {
    const key = randomUUID();
    const hash = payloadHash({ a: 1 });
    await IdempotencyModel.create({ _id: `test:${key}`, scope: 'test', payloadHash: hash, createdAt: t.clock.now() });
    let runs = 0;
    const fn = async () => ({ statusCode: 201, body: { n: ++runs }, entityId: 'e1' });

    await expect(withIdempotency('test', key, hash, fn)).rejects.toMatchObject({ code: 'INVALID_STATE', details: { reason: 'REQUEST_IN_PROGRESS' } });
    t.clock.advance(STALE_PENDING_MS - 1000);
    await expect(withIdempotency('test', key, hash, fn)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(runs).toBe(0);

    t.clock.advance(1000);
    // Two retries at once: one takes the record over and runs; the other is told it is in progress or, if it looked
    // after the first had finished, gets the stored answer. Never a second run.
    const both = await Promise.allSettled([withIdempotency('test', key, hash, fn), withIdempotency('test', key, hash, fn)]);
    expect(runs).toBe(1);
    const ok = both.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<{ replayed: boolean; body: unknown }>).value);
    expect(ok.filter((v) => !v.replayed)).toHaveLength(1);
    for (const v of ok) expect(v.body).toEqual({ n: 1 });
    for (const r of both) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'INVALID_STATE', details: { reason: 'REQUEST_IN_PROGRESS' } });
    const again = await withIdempotency('test', key, hash, fn);
    expect(again).toMatchObject({ replayed: true, body: { n: 1 } });
    // A different payload under the same key is still a mismatch, stale or not.
    await expect(withIdempotency('test', key, payloadHash({ a: 2 }), fn)).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH' });
  });

  it('a deposit saved by a run that never stored its answer is answered on retry, not failed or doubled', async () => {
    const fs = await as(t, '01700000003');
    const customerId = (await getByErpId('100246'))!.id;
    const col = await fs.post(
      '/collections',
      { clientId: randomUUID(), customerId, amountPoisha: 120000, method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: 'BRL01-FS014-261115-0901', geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } },
      { 'idempotency-key': randomUUID() },
    );
    expect(col.status).toBe(201);
    const key = randomUUID();
    const body = { clientId: randomUUID(), amountPoisha: 120000, destination: 'branch_cashier', depositedAt: '2026-11-15T12:00:00Z' };
    const first = await fs.post('/cash/deposits', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);

    // The function was stopped after the deposit was saved: its record is still pending.
    await IdempotencyModel.updateOne({ _id: `deposit:${s.fs1.id}:${key}` }, { $set: { state: 'pending' }, $unset: { response: 1, statusCode: 1, entityId: 1 } });
    const busy = await fs.post('/cash/deposits', body, { 'idempotency-key': key });
    expect(busy.status).toBe(409);
    t.clock.advance(STALE_PENDING_MS);
    const retry = await (await as(t, '01700000003')).post('/cash/deposits', body, { 'idempotency-key': key });
    expect(retry.status).toBeLessThan(300);
    expect(retry.body.id).toBe(first.body.id);
    const list = await (await as(t, '01700000003')).get('/cash/deposits');
    expect(list.body.items.filter((d: { clientId: string }) => d.clientId === body.clientId)).toHaveLength(1);
    // The same clientId with another amount is not the same deposit.
    const other = await (await as(t, '01700000003')).post('/cash/deposits', { ...body, amountPoisha: 1 }, { 'idempotency-key': randomUUID() });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('IDEMPOTENCY_MISMATCH');
  });
});
