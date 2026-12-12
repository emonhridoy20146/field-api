import { createHash } from 'node:crypto';
import { Schema, model } from 'mongoose';
import { AppError } from '../errors/index.js';
import { isDuplicateKey } from '../db/index.js';
import { ctx } from '../context/index.js';

/** Canonical JSON (sorted keys) so field order never changes the hash. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
}

/** sha256 of the selected fields (all if omitted). Informational fields such as `note` are excluded by callers. */
export function payloadHash(payload: Record<string, unknown>, fields?: string[]): string {
  const picked = fields ? Object.fromEntries(fields.map((f) => [f, payload[f]])) : payload;
  return `sha256:${createHash('sha256').update(canonicalJson(picked)).digest('hex')}`;
}

const recordSchema = new Schema(
  {
    _id: { type: String },
    scope: { type: String, required: true },
    payloadHash: { type: String, required: true },
    state: { type: String, enum: ['pending', 'done'], default: 'pending' },
    statusCode: Number,
    response: Schema.Types.Mixed,
    entityId: String,
    createdAt: { type: Date, required: true },
  },
  { collection: 'idempotency_records', versionKey: false },
);
export const IdempotencyModel = model('IdempotencyRecord', recordSchema);

export interface IdempotentResult<T> {
  statusCode: number;
  body: T;
  replayed: boolean;
}

/**
 * A `pending` record this old belongs to a request that died (a serverless function is stopped at 60 s): nobody will
 * ever finish it, so the next retry takes it over instead of being told REQUEST_IN_PROGRESS for ever.
 */
export const STALE_PENDING_MS = 120_000;

/**
 * Generic idempotency wrapper for client mutations (deposits, resolutions).
 * Same key + same hash → stored response; same key + different hash → 409 IDEMPOTENCY_MISMATCH.
 *
 * A request that was killed between creating its record and finishing it left the record `pending`; every retry of
 * that deposit or sync item then answered INVALID_STATE REQUEST_IN_PROGRESS and the phone's queue never emptied. A
 * retry now takes over a `pending` record older than STALE_PENDING_MS (one retry wins the claim) and runs `fn` again.
 * `fn` must therefore be safe to run after an earlier run that may have finished its work (it already had to be: a
 * failed write of the `done` state deletes the record and the retry runs `fn` again).
 */
export async function withIdempotency<T>(
  scope: string,
  key: string,
  hash: string,
  fn: () => Promise<{ statusCode: number; body: T; entityId?: string }>,
  /** Record store; Microfinance passes its own (`mf_idempotency_records`, own connection). Default: Howlader's. */
  store: typeof IdempotencyModel = IdempotencyModel,
): Promise<IdempotentResult<T>> {
  const id = `${scope}:${key}`;
  const now = ctx().clock.now();
  try {
    await store.create({ _id: id, scope, payloadHash: hash, createdAt: now });
  } catch (e) {
    if (!isDuplicateKey(e)) throw e;
    const existing = await store.findById(id).lean();
    if (!existing) throw e;
    if (existing.payloadHash !== hash) throw new AppError('IDEMPOTENCY_MISMATCH', { idempotencyKey: key });
    if (existing.state === 'done') return { statusCode: 200, body: existing.response as T, replayed: true };
    // Takeover is Howlader's only; another store (Microfinance) keeps its behaviour.
    const stale = store === IdempotencyModel && now.getTime() - (existing.createdAt as Date).getTime() >= STALE_PENDING_MS;
    const claimed = stale && (await store.updateOne({ _id: id, state: 'pending', createdAt: existing.createdAt }, { $set: { createdAt: now } })).modifiedCount === 1;
    if (!claimed) throw new AppError('INVALID_STATE', { reason: 'REQUEST_IN_PROGRESS' });
  }
  try {
    const res = await fn();
    await store.updateOne(
      { _id: id },
      { $set: { state: 'done', statusCode: res.statusCode, response: res.body, entityId: res.entityId } },
    );
    return { ...res, replayed: false };
  } catch (err) {
    await store.deleteOne({ _id: id, state: 'pending' });
    throw err;
  }
}
