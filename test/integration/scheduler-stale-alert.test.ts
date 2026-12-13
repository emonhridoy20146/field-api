import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { JobScheduler } from '../../src/core/jobs/index.js';
import { resetSchedulerCheck } from '../../src/modules/inbox/service.js';

let t: TestApp;
type Item = { type: string; status: string; summary: { en: string } };
const stale = (items: Item[]) => items.filter((i) => i.type === 'system.scheduler_stale');

beforeAll(async () => {
  t = await createTestApp(); // 2026-11-15 10:00 Dhaka
  await seedBasics(t);
});
afterAll(async () => t.close());

describe('inbox alert when scheduled jobs stop running (D2, 1.89.0)', () => {
  it('nothing on a database where nothing ever ran; opens after 20 minutes without a tick; resolves when ticks come back', async () => {
    const sa = await as(t, '01700000001');
    resetSchedulerCheck();
    expect(stale((await sa.get('/inbox')).body.items)).toEqual([]);

    await new JobScheduler([]).tick(); // 10:00 Dhaka
    t.clock.advance(19 * 60_000);
    resetSchedulerCheck();
    expect(stale((await (await as(t, '01700000001')).get('/inbox')).body.items)).toEqual([]);

    t.clock.advance(60_000);
    resetSchedulerCheck();
    const r = await (await as(t, '01700000001')).get('/inbox');
    expectConforms('GET', '/inbox', 200, r.body);
    const items = stale(r.body.items);
    expect(items).toHaveLength(1);
    expect(items[0]!.summary.en).toContain('2026-11-15 10:00');
    expect(r.body.counts['system.scheduler_stale']).toBe(1);
    // read again: still one item
    resetSchedulerCheck();
    expect(stale((await (await as(t, '01700000001')).get('/inbox')).body.items)).toHaveLength(1);
    // a branch manager without settings.manage does not see it
    expect(stale((await (await as(t, '01700000002')).get('/inbox')).body.items)).toEqual([]);

    await new JobScheduler([]).tick();
    resetSchedulerCheck();
    expect(stale((await (await as(t, '01700000001')).get('/inbox')).body.items)).toEqual([]);
    expect(stale((await (await as(t, '01700000001')).get('/inbox?status=resolved')).body.items)).toHaveLength(1);
  });
});
