import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { JobModel, JobScheduler } from '../../src/core/jobs/index.js';
import { OutboxModel, enqueue } from '../../src/core/events/outbox.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp(); // 10:00 Dhaka, 2026-11-15
  await seedBasics(t);
});
afterAll(async () => t.close());

type Job = { name: string; state: string; module: string; lastError: string | null };

describe('GET /system/jobs (D1, FR-SYS-001)', () => {
  it('401 without a token, 403 without settings.manage', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/system/jobs' })).statusCode).toBe(401);
    expect((await (await as(t, '01700000003')).get('/system/jobs')).status).toBe(403);
  });

  it('shows a stale scheduler before any tick, then each job state and the outbox per type', async () => {
    const admin = await as(t, '01700000001');
    const first = await admin.get('/system/jobs');
    expect(first.status).toBe(200);
    expectConforms('GET', '/system/jobs', 200, first.body);
    expect(first.body.scheduler).toMatchObject({ lastTickAt: null, stale: true, staleAfterMin: 20 });
    expect((first.body.jobs as Job[]).some((j) => j.module === 'microfinance')).toBe(false);
    expect((first.body.jobs as Job[]).length).toBeGreaterThan(5);

    // a tick of the shared scheduler with one job that fails and one that works
    let fail = true;
    const s = new JobScheduler([
      { name: 'test.ok', schedule: '* * * * *', handler: async () => {} },
      { name: 'test.bad', schedule: '* * * * *', handler: async () => { if (fail) throw new Error('boom'); } },
    ]);
    await s.tick();
    fail = false;
    await enqueue('test.kind', { a: 1 });
    const after = await admin.get('/system/jobs');
    expect(after.body.scheduler).toMatchObject({ lastTickAt: t.clock.now().toISOString(), stale: false });
    expect(after.body.outbox).toContainEqual(expect.objectContaining({ type: 'test.kind', pending: 1, failed: 0, paused: false }));

    // the real jobs: never run on this database, and late once their slot is 15 minutes old
    const real = after.body.jobs as Job[];
    expect(real.every((j) => ['never', 'late', 'ok'].includes(j.state))).toBe(true);
    expect(real.some((j) => j.state === 'late')).toBe(true); // e.g. the 5-minute jobs: none has run here

    // a job row that is held, and one whose slot failed three times
    const name = real[0]!.name;
    await JobModel.updateOne({ _id: name }, { $set: { lockedUntil: new Date(t.clock.now().getTime() + 60_000), lastRunKey: t.clock.now().toISOString().slice(0, 16), lastStartedAt: t.clock.now() } }, { upsert: true });
    const name2 = real[1]!.name;
    await JobModel.updateOne({ _id: name2 }, { $set: { lockedUntil: null, pending: true, attempts: 3, lastError: 'Error: down', lastRunKey: t.clock.now().toISOString().slice(0, 16), lastStartedAt: t.clock.now() } }, { upsert: true });
    const held = (await admin.get('/system/jobs')).body.jobs as Job[];
    expect(held.find((j) => j.name === name)!.state).toBe('running');
    expect(held.find((j) => j.name === name2)).toMatchObject({ state: 'failed', lastError: 'Error: down' });

    // 20 minutes without a tick: stale
    t.clock.advance(20 * 60_000);
    expect((await (await as(t, '01700000001')).get('/system/jobs')).body.scheduler.stale).toBe(true);
    await OutboxModel.deleteMany({ type: 'test.kind' });
  });
});
