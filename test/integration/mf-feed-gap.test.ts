import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../helpers/app.js';
import { recordMfChange } from '../../src/modules/microfinance/feed.js';
import { MfChange, MfCounter } from '../../src/modules/microfinance/models.js';

// The MF change feed: the seq counter and the row become visible together (as Howlader's, PR 125).
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
});
afterAll(async () => t.close());

const head = async () => ((await MfCounter().findById('sync_seq').lean()) as { value?: number } | null)?.value ?? 0;

describe('MF change feed', () => {
  it('a reader never sees a head seq whose row is not written yet', async () => {
    await recordMfChange({ entity: 'customer', entityId: 'c1', op: 'upsert', branchId: 'b1', fanoutBranchId: 'b1' });
    const start = await head();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inserting = new Promise<void>((r) => (reached = r));
    const model = MfChange();
    const real = model.insertMany.bind(model);
    const spy = vi.spyOn(model, 'insertMany').mockImplementationOnce((async (...args: unknown[]) => {
      reached();
      await gate;
      return (real as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as never);
    const writing = recordMfChange({ entity: 'customer', entityId: 'c2', op: 'upsert', branchId: 'b1', fanoutBranchId: 'b1' });
    await inserting;
    expect(await head()).toBe(start);
    release();
    await writing;
    spy.mockRestore();
    expect(await head()).toBe(start + 1);
    expect(await MfChange().countDocuments({ seq: start + 1, entityId: 'c2' })).toBe(1);
  });
});
