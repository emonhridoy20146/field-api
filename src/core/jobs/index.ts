import { Schema, model } from 'mongoose';
import { ctx } from '../context/index.js';
import { latestSlot } from './cron.js';

export interface JobRunOptions {
  /** Time this run may take (ms). Set when a serverless cron call runs the job (ADR-034); a long job stops early. */
  budgetMs?: number;
}

export interface JobDef {
  name: string;
  schedule: string; // cron, Asia/Dhaka
  handler: (opts?: JobRunOptions) => Promise<void>;
  /**
   * 1.45.0: how late (minutes) a missed slot is still run. On Vercel jobs only run when /api/cron is called (every
   * 1–5 minutes, sometimes late), so a slot passed between two calls must still run once. Default 360 (6 h); a job
   * that must not run late (e.g. a snapshot before midnight) sets a small value.
   */
  catchUpMin?: number;
  /** Runs after the other due jobs of a cron call, so a long job cannot starve the quick ones (1.45.0). */
  heavy?: boolean;
}

export const DEFAULT_CATCH_UP_MIN = 360;

const jobSchema = new Schema(
  {
    _id: { type: String },
    lastRunKey: { type: String, default: null },
    lockedUntil: { type: Date, default: null },
    lastStartedAt: Date,
    lastFinishedAt: Date,
    lastError: { type: String, default: null },
    runs: { type: Number, default: 0 },
    /** The claimed slot (`lastRunKey`) has not finished: its handler threw, or the process was stopped under it. */
    pending: { type: Boolean, default: false },
    /** Times the claimed slot was started. */
    attempts: { type: Number, default: 0 },
  },
  { collection: 'jobs', versionKey: false },
);
export const JobModel = model('Job', jobSchema);

/**
 * D1 (1.88.0): when the shared scheduler last ticked (a cron call or the worker's timer), so the office can see that
 * jobs are not being run at all. One document, `_id: 'scheduler'`.
 */
const tickSchema = new Schema({ _id: { type: String }, lastTickAt: Date, ticks: { type: Number, default: 0 } }, { collection: 'scheduler_ticks', versionKey: false });
export const SchedulerTickModel = model('SchedulerTick', tickSchema);

/** A slot whose run failed or was cut is started at most this many times. */
export const MAX_SLOT_ATTEMPTS = 3;

const minuteKey = (d: Date) => d.toISOString().slice(0, 16);

export interface TickOptions {
  /** performance.now()-style deadline: no job starts after it, and each job gets the time left as its budget. */
  deadline?: number;
  now?: () => number;
  /** Keep this much of the time left for the outbox (ms); a job's budget is the time left minus this. */
  reserveMs?: number;
}

/**
 * Mongo-leased job runner (ADR-008). Each job runs at most once per schedule slot across workers.
 * 1.45.0: a slot is identified by its own minute (not the minute of the tick), and the latest slot within the job's
 * catch-up window runs if it has not run yet, so a tick that misses the exact minute (serverless cron called every
 * few minutes) still runs it once. ISO minute keys compare in time order, so an older slot never runs after a newer one.
 */
export class JobScheduler {
  private timer: NodeJS.Timeout | null = null;
  constructor(
    private readonly jobs: JobDef[],
    /** Lease store; Microfinance may pass a model on its own connection. Default: the shared `jobs` collection. */
    private readonly store: typeof JobModel = JobModel,
  ) {}

  /** Jobs whose latest slot is due at `at`, quick ones first, with that slot. */
  due(at: Date): { job: JobDef; slot: Date }[] {
    const out: { job: JobDef; slot: Date }[] = [];
    for (const job of this.jobs) {
      const slot = latestSlot(job.schedule, at, job.catchUpMin ?? DEFAULT_CATCH_UP_MIN);
      if (slot) out.push({ job, slot });
    }
    return out.sort((a, b) => Number(!!a.job.heavy) - Number(!!b.job.heavy));
  }

  async tick(at: Date = ctx().clock.now(), opts: TickOptions = {}): Promise<string[]> {
    const ran: string[] = [];
    // only the shared scheduler is reported (Microfinance may run its own store)
    if (this.store === JobModel) await SchedulerTickModel.updateOne({ _id: 'scheduler' }, { $set: { lastTickAt: at }, $inc: { ticks: 1 } }, { upsert: true });
    const now = opts.now ?? (() => performance.now());
    for (const { job, slot } of this.due(at)) {
      let budgetMs: number | undefined;
      if (opts.deadline !== undefined) {
        const left = opts.deadline - now() - (opts.reserveMs ?? 0);
        // Not started: its slot stays unclaimed and the next call runs it.
        if (left < 2_000) break;
        budgetMs = left;
      }
      if (await this.runIfFree(job, minuteKey(slot), budgetMs)) ran.push(job.name);
    }
    return ran;
  }

  /** Run a job now regardless of schedule (admin/test). */
  async runNow(name: string, opts: JobRunOptions = {}): Promise<void> {
    const job = this.jobs.find((j) => j.name === name);
    if (!job) throw new Error(`Unknown job ${name}`);
    await job.handler(opts);
  }

  /**
   * A slot is claimed before its handler runs, so two workers never run it together. A slot whose handler threw, or
   * whose process was stopped under it (a serverless function ends at 60 s; the lease then runs out), is started
   * again on a later tick while it is still the job's latest slot, at most MAX_SLOT_ATTEMPTS times. Before, such a
   * slot counted as run: a daily job that failed once (a database hiccup at 00:15) was skipped until the next day.
   */
  private async runIfFree(job: JobDef, key: string, budgetMs?: number): Promise<boolean> {
    const now = ctx().clock.now();
    await this.store.updateOne({ _id: job.name }, { $setOnInsert: { lastRunKey: null } }, { upsert: true });
    const free = { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] };
    const lease = { lockedUntil: new Date(now.getTime() + 15 * 60_000), lastStartedAt: now };
    const claimed =
      (await this.store.findOneAndUpdate(
        { _id: job.name, $and: [{ $or: [{ lastRunKey: null }, { lastRunKey: { $lt: key } }] }, free] },
        { $set: { lastRunKey: key, pending: true, attempts: 1, ...lease } },
      )) ??
      (await this.store.findOneAndUpdate(
        { _id: job.name, lastRunKey: key, pending: true, attempts: { $lt: MAX_SLOT_ATTEMPTS }, ...free },
        { $set: lease, $inc: { attempts: 1 } },
      ));
    if (!claimed) return false;
    try {
      await job.handler(budgetMs !== undefined ? { budgetMs } : {});
      await this.store.updateOne({ _id: job.name }, { $set: { lockedUntil: null, pending: false, lastFinishedAt: ctx().clock.now(), lastError: null }, $inc: { runs: 1 } });
    } catch (err) {
      ctx().logger.error({ err, job: job.name }, 'job failed');
      await this.store.updateOne({ _id: job.name }, { $set: { lockedUntil: null, lastError: String(err) } });
    }
    return true;
  }

  start(intervalMs = 20_000): void {
    this.timer = setInterval(() => void this.tick().catch((err) => ctx().logger.error({ err }, 'tick failed')), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

