import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { ChangeModel, feedBounds } from '../../src/core/changefeed/index.js';
import { db } from '../../src/core/db/index.js';

// A promise whose first request died after the insert: the retry (same clientId) finishes the job.
let t: TestApp;
let customerId = '';

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  customerId = (await getByErpId('100245'))!.id;
});
afterAll(async () => t.close());

describe('promise create retried after a request that died', () => {
  it('supersedes the older open promise, writes the feed entry, and changes nothing on a normal replay', async () => {
    const fs = await as(t, '01700000003');
    const first = { clientId: randomUUID(), customerId, promisedDate: '2026-11-17', promisedAmountPoisha: 100_000 };
    const a = await fs.post('/promises', first);
    expect(a.status).toBe(201);
    t.clock.advance(60_000);
    const body = { clientId: randomUUID(), customerId, promisedDate: '2026-11-20', promisedAmountPoisha: 150_000 };
    const b = await fs.post('/promises', body);
    expect(b.status).toBe(201);

    // Put things back to where a request killed right after the insert would have left them.
    const promises = db().collection('promises');
    await promises.updateOne({ customerId, promisedDate: '2026-11-17' }, { $set: { status: 'open', closedAt: null, closeReason: null } });
    expect(await promises.countDocuments({ customerId, status: 'open' })).toBe(2);
    const head = (await feedBounds()).head;

    const retry = await fs.post('/promises', body);
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(b.body.id);
    expect(retry.body.status).toBe('open');
    const open = await promises.find({ customerId, status: 'open' }).toArray();
    expect(open.map((p) => p.promisedDate)).toEqual(['2026-11-20']);
    expect((await promises.findOne({ customerId, promisedDate: '2026-11-17' }))?.status).toBe('superseded');
    const fed = await ChangeModel.find({ entity: 'promise', seq: { $gt: head } }).lean();
    expect(new Set(fed.map((f) => f.entityId))).toEqual(new Set([a.body.id, b.body.id]));

    // a plain replay later: still one open promise, the newer one
    expect((await fs.post('/promises', body)).status).toBe(200);
    expect(await promises.countDocuments({ customerId, status: 'open' })).toBe(1);
    // and a late retry of the OLD promise never closes the newer one
    const old = await fs.post('/promises', first);
    expect(old.status).toBe(200);
    expect(old.body.status).toBe('superseded');
    expect((await promises.findOne({ customerId, promisedDate: '2026-11-20' }))?.status).toBe('open');
  });
});
