import { ctx } from '../context/index.js';
import { OutboxModel } from '../events/outbox.js';
import { latestSlot } from './cron.js';
import { DEFAULT_CATCH_UP_MIN, JobModel, MAX_SLOT_ATTEMPTS, SchedulerTickModel, type JobDef } from './index.js';

/** D1: a scheduler tick older than this means /api/cron is not being called (it should come every few minutes). */
export const TICK_STALE_MIN = 20;
/** D1: a due slot not started this long after its time is late. */
const LATE_AFTER_MIN = 15;

/**
 * D2 (1.89.0): when the shared scheduler last did anything: its last tick, else (a database from before 1.88.0) the
 * last start of any job. Null on a database where nothing ever ran.
 */
export async function lastSchedulerActivity(): Promise<Date | null> {
  const tick = (await SchedulerTickModel.findById('scheduler').lean()) as { lastTickAt?: Date } | null;
  if (tick?.lastTickAt) return tick.lastTickAt;
  const job = (await JobModel.findOne({ lastStartedAt: { $ne: null } }).sort({ lastStartedAt: -1 }).select({ lastStartedAt: 1 }).lean()) as { lastStartedAt?: Date } | null;
  return job?.lastStartedAt ?? null;
}

export type JobState = 'ok' | 'running' | 'late' | 'failed' | 'never';

const minuteKey = (d: Date) => d.toISOString().slice(0, 16);
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);

/**
 * D1 (1.88.0): what the scheduler and the outbox are doing, read-only. `jobs` are the given definitions with their
 * lease rows; `outboxTypes` keeps only the outbox types that pass `includeType`.
 */
export async function schedulerHealth(defs: (JobDef & { module: string })[], includeType: (type: string) => boolean = () => true) {
  const now = ctx().clock.now();
  const tick = (await SchedulerTickModel.findById('scheduler').lean()) as { lastTickAt?: Date } | null;
  const rows = new Map(((await JobModel.find({ _id: { $in: defs.map((d) => d.name) } }).lean()) as unknown as Record<string, unknown>[]).map((r) => [r._id as string, r]));
  const jobs = defs.map((d) => {
    const r = rows.get(d.name);
    const lockedUntil = r?.lockedUntil as Date | null | undefined;
    const running = !!lockedUntil && lockedUntil > now;
    const slot = latestSlot(d.schedule, now, d.catchUpMin ?? DEFAULT_CATCH_UP_MIN);
    const lastKey = (r?.lastRunKey as string | null | undefined) ?? null;
    const notStarted = !!slot && (lastKey === null || lastKey < minuteKey(slot)) && now.getTime() - slot.getTime() >= LATE_AFTER_MIN * 60_000;
    const gaveUp = !!r?.pending && !running && ((r.attempts as number | undefined) ?? 0) >= MAX_SLOT_ATTEMPTS;
    const state: JobState = running ? 'running' : gaveUp || (!!r?.pending && !!r.lastError && !notStarted) ? 'failed' : notStarted ? 'late' : !r?.lastStartedAt ? 'never' : 'ok';
    return {
      name: d.name,
      module: d.module,
      schedule: d.schedule,
      state,
      lastSlotAt: lastKey ? `${lastKey}:00.000Z` : null,
      lastStartedAt: iso(r?.lastStartedAt),
      lastFinishedAt: iso(r?.lastFinishedAt),
      lastError: (r?.lastError as string | null | undefined) ?? null,
      runs: (r?.runs as number | undefined) ?? 0,
    };
  });
  const agg = (await OutboxModel.aggregate([
    { $match: { status: { $in: ['pending', 'processing', 'failed'] } } },
    {
      $group: {
        _id: '$type',
        pending: { $sum: { $cond: [{ $in: ['$status', ['pending', 'processing']] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        oldestDueAt: { $min: { $cond: [{ $in: ['$status', ['pending', 'processing']] }, '$nextAttemptAt', null] } },
        paused: { $max: { $cond: [{ $and: [{ $in: ['$status', ['pending', 'processing']] }, { $eq: ['$paused', true] }] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ])) as { _id: string; pending: number; failed: number; oldestDueAt: Date | null; paused: number }[];
  const lastTickAt = tick?.lastTickAt ?? null;
  return {
    serverTime: now.toISOString(),
    scheduler: {
      lastTickAt: iso(lastTickAt),
      stale: !lastTickAt || now.getTime() - lastTickAt.getTime() >= TICK_STALE_MIN * 60_000,
      staleAfterMin: TICK_STALE_MIN,
    },
    jobs,
    outbox: agg.filter((a) => includeType(a._id)).map((a) => ({ type: a._id, pending: a.pending, failed: a.failed, oldestDueAt: iso(a.oldestDueAt), paused: a.paused === 1 })),
  };
}
