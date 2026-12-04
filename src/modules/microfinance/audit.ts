import { createHash } from 'node:crypto';
import { ctx } from '../../core/context/index.js';
import { canonicalJson } from '../../core/idempotency/index.js';
import { MfAuditRow, MfCounter } from './models.js';

export interface AuditInput {
  actorId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  meta?: Record<string, unknown>;
}
const GENESIS = 'genesis';

export const chainHash = (prev: string, e: Record<string, unknown>) => createHash('sha256').update(`${prev}|${canonicalJson(e)}`).digest('hex');

/** Appends to the MF hash chain (`mf_audit_logs`, separate from Howlader's, NFR-MF-SEC). Never log secrets or personal data in before/after. */
export async function recordAudit(a: AuditInput): Promise<void> {
  const Rows = MfAuditRow();
  const c = await MfCounter().findOneAndUpdate({ _id: 'audit_seq' }, { $inc: { value: 1 } }, { upsert: true, new: true });
  const seq = c!.value;
  const last = (await Rows.findOne({ seq: seq - 1 }).lean()) as { hash?: string } | null;
  const prev = seq === 1 ? GENESIS : (last?.hash ?? GENESIS);
  const body = { seq, at: ctx().clock.now().toISOString(), actorId: a.actorId, action: a.action, entity: a.entity, entityId: a.entityId ?? null, before: a.before ?? null, after: a.after ?? null, meta: a.meta ?? {} };
  await Rows.create({ ...body, at: new Date(body.at), prevHash: prev, hash: chainHash(prev, body) });
}

/** Re-computes the chain; returns the first broken seq or null. */
export async function verifyMfChain(): Promise<number | null> {
  let prev = GENESIS;
  for await (const r of MfAuditRow().find({}).sort({ seq: 1 }).lean().cursor()) {
    const body = { seq: r.seq, at: (r.at as Date).toISOString(), actorId: r.actorId, action: r.action, entity: r.entity, entityId: r.entityId ?? null, before: r.before ?? null, after: r.after ?? null, meta: r.meta ?? {} };
    if (r.prevHash !== prev || r.hash !== chainHash(prev, body as Record<string, unknown>)) return r.seq as number;
    prev = r.hash as string;
  }
  return null;
}
