import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { ChangeModel, feedBounds, recordChange } from '../../src/core/changefeed/index.js';

let t: TestApp;
let s: Seeded;

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('change feed without a caller transaction', () => {
  it('a pull during a feed write never moves the cursor past the entry being written', async () => {
    const fs = await as(t, '01700000003');
    await recordChange({ entity: 'collection', entityId: 'a'.repeat(24), userIds: [s.fs1.id] });
    const start = (await feedBounds()).head;
    const first = await fs.get(`/sync/pull?cursor=s_${start}`);
    expect(first.status).toBe(200);

    // Hold the insert of the next entry open, as a slow database round trip would.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const inserting = new Promise<void>((r) => (reached = r));
    const real = ChangeModel.insertMany.bind(ChangeModel);
    const spy = vi.spyOn(ChangeModel, 'insertMany').mockImplementationOnce((async (...args: unknown[]) => {
      reached();
      await gate;
      return (real as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as never);
    const writing = recordChange({ entity: 'collection', entityId: 'b'.repeat(24), userIds: [s.fs1.id] });
    await inserting;

    // The seq is taken but the row is not there yet: the head a reader sees must not include it.
    expect((await feedBounds()).head).toBe(start);
    const during = await fs.get(`/sync/pull?cursor=s_${start}`);
    expect(during.status).toBe(200);
    expect(during.body.changes).toHaveLength(0);
    expect(during.body.nextCursor).toBe(`s_${start}`);

    release();
    await writing;
    spy.mockRestore();
    const after = await fs.get(`/sync/pull?cursor=${during.body.nextCursor}`);
    expect(after.body.changes.map((c: { id: string }) => c.id)).toEqual(['b'.repeat(24)]);
    expect(after.body.nextCursor).toBe(`s_${start + 1}`);
  });

  it('entries written without a session keep consecutive seqs under concurrency', async () => {
    const before = (await feedBounds()).head;
    await Promise.all(Array.from({ length: 12 }, (_, i) => recordChange({ entity: 'note', entityId: `n${i}`, userIds: [s.fs1.id] })));
    const rows = await ChangeModel.find({ seq: { $gt: before } }).sort({ seq: 1 }).lean();
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 12 }, (_, i) => before + 1 + i));
    expect((await feedBounds()).head).toBe(before + 12);
  });
});
