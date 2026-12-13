import { Schema, model } from 'mongoose';
import { ctx } from '../context/index.js';

/**
 * C3: where a long nightly job got to, so the next cron call continues instead of starting again. A serverless call
 * has about 40 s for its jobs and is stopped at 60 s; a job over every field staff member could need more than that,
 * and started from the beginning each time (at most three times) it might never finish. One document per job.
 */
const progressSchema = new Schema(
  { _id: { type: String }, key: { type: String, required: true }, cursor: { type: String, default: null }, done: { type: Boolean, default: false }, updatedAt: Date },
  { collection: 'job_progress', versionKey: false },
);
export const JobProgressModel = model('JobProgress', progressSchema);

/** Time kept back from a job's budget for the steps after the loop and the last write (ms). */
const RESERVE_MS = 3_000;

export type ResumableResult = 'already_done' | 'finished' | 'paused';

/**
 * Runs `fn` for each item (in `id` order) not handled yet for `key` (e.g. the business date), saving the last id after
 * each. Stops when `budgetMs` (if given) is nearly used: 'paused', the next call continues. 'finished' when every item
 * is handled: the caller does its closing steps (they must be safe to run twice) and then calls `markDone`. A new
 * `key` starts again from the first item.
 */
export async function forEachResumable<T extends { id: string }>(job: string, key: string, items: T[], fn: (item: T) => Promise<void>, opts: { budgetMs?: number } = {}): Promise<ResumableResult> {
  const p = (await JobProgressModel.findById(job).lean()) as { key?: string; cursor?: string | null; done?: boolean } | null;
  const same = p?.key === key;
  if (same && p?.done) return 'already_done';
  const cursor = same ? (p?.cursor ?? null) : null;
  if (!same) await JobProgressModel.updateOne({ _id: job }, { $set: { key, cursor: null, done: false, updatedAt: ctx().clock.now() } }, { upsert: true });
  const deadline = opts.budgetMs !== undefined ? performance.now() + opts.budgetMs - RESERVE_MS : Infinity;
  const todo = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).filter((i) => cursor === null || i.id > cursor);
  for (const item of todo) {
    if (performance.now() >= deadline) return 'paused';
    await fn(item);
    await JobProgressModel.updateOne({ _id: job, key }, { $set: { cursor: item.id, updatedAt: ctx().clock.now() } });
  }
  return 'finished';
}

export async function markDone(job: string, key: string): Promise<void> {
  await JobProgressModel.updateOne({ _id: job, key }, { $set: { done: true, updatedAt: ctx().clock.now() } });
}
