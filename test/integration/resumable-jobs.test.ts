import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { forEachResumable, markDone } from '../../src/core/jobs/progress.js';
import { finalizeNightly } from '../../src/modules/attendance/service.js';
import { summarizeNightly } from '../../src/modules/location/service.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { manifest as attendance } from '../../src/modules/attendance/manifest.js';
import { manifest as location } from '../../src/modules/location/manifest.js';

let t: TestApp;
let s: Seeded;
const absences: string[] = [];

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T08:00:00Z' }); // Sunday 14:00 Dhaka
  s = await seedBasics(t, { flagsOn: true });
  await setSystem('attendance.defaultShift', { start: '13:00', end: '22:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] });
  t.ctx.bus.on('attendance.absent', (p) => void absences.push(`${p.userId as string}:${p.businessDate as string}`));
});
afterAll(async () => t.close());

const items = ['c', 'a', 'd', 'b'].map((id) => ({ id }));

describe('resumable nightly jobs (C3)', () => {
  it('continue after a call that was stopped, never redo what was done, start again for a new key', async () => {
    const seen: string[] = [];
    // the call is stopped while handling "c" (the function is killed at 60 s): a and b are saved
    const stopped = forEachResumable('test.job', '2026-11-14', items, async (i) => {
      if (i.id === 'c') throw new Error('stopped');
      seen.push(i.id);
    });
    await expect(stopped).rejects.toThrow('stopped');
    expect(seen).toEqual(['a', 'b']);
    // no time left: nothing is started
    expect(await forEachResumable('test.job', '2026-11-14', items, async (i) => void seen.push(i.id), { budgetMs: 0 })).toBe('paused');
    expect(seen).toEqual(['a', 'b']);
    expect(await forEachResumable('test.job', '2026-11-14', items, async (i) => void seen.push(i.id), { budgetMs: 30_000 })).toBe('finished');
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    await markDone('test.job', '2026-11-14');
    expect(await forEachResumable('test.job', '2026-11-14', items, async (i) => void seen.push(i.id))).toBe('already_done');
    expect(await forEachResumable('test.job', '2026-11-15', items, async (i) => void seen.push(i.id))).toBe('finished');
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'a', 'b', 'c', 'd']);
  });

  it('the jobs run every 5 minutes in their night window and keep the old 6-hour reach', () => {
    expect(attendance.jobs!.find((j) => j.name === 'attendance.finalize')!.schedule).toBe('*/5 0-5 * * *');
    expect(location.jobs!.find((j) => j.name === 'location.summarize')!.schedule).toBe('*/5 1-6 * * *');
  });

  it('finalize: nothing before 00:15 Dhaka, then each no-show is told once, and later calls do nothing', async () => {
    // fs1 and fs2 never came on Sunday the 15th
    t.clock.set('2026-11-15T18:10:00Z'); // 00:10 Dhaka on the 16th
    expect(await finalizeNightly({ budgetMs: 30_000 })).toBe('too_early');
    expect(absences).toEqual([]);
    t.clock.set('2026-11-15T18:15:00Z');
    expect(await finalizeNightly({ budgetMs: 30_000 })).toBe('finished');
    expect(absences).toEqual(expect.arrayContaining([`${s.fs1.id}:2026-11-15`, `${s.fs2.id}:2026-11-15`]));
    expect(new Set(absences).size).toBe(absences.length);
    const told = absences.length;
    t.clock.set('2026-11-15T18:20:00Z');
    expect(await finalizeNightly({ budgetMs: 30_000 })).toBe('already_done');
    expect(absences).toHaveLength(told);
    expect((await (await as(t, '01700000002')).get(`/attendance/days?from=2026-11-15&to=2026-11-15&userId=${s.fs1.id}`)).body[0].status).toBe('absent');
  });

  it('summarize: a call with no time left pauses; the next one finishes the day once', async () => {
    t.clock.set('2026-11-15T19:00:00Z'); // 01:00 Dhaka on the 16th
    expect(await summarizeNightly({ budgetMs: 0 })).toBe('paused');
    expect(await summarizeNightly({ budgetMs: 30_000 })).toBe('finished');
    expect(await summarizeNightly({ budgetMs: 30_000 })).toBe('already_done');
  });
});
