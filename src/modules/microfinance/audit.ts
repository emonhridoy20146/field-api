import { createHash } from 'node:crypto';
import { ctx } from '../../core/context/index.js';
import { canonicalJson } from '../../core/idempotency/index.js';
import { MfAuditRow, MfBranch, MfCounter, MfCustomer, MfLoan, MfSamity, MfUser } from './models.js';
import { SharedPlace } from './shared-places.js';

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

/**
 * What the admin audit page shows instead of raw ids: who did it (name, role, code) and the name of what it was done to
 * (member, loan, user, branch, place). Looked up in one batch per entity kind; an unknown id simply has no name.
 */
export async function describeAudit(rows: { actorId?: string | null; entity?: string | null; entityId?: string | null }[]) {
  const ids = (k: string) => [...new Set(rows.filter((r) => r.entity === k && r.entityId).map((r) => String(r.entityId)))];
  const actorIds = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x && x !== 'system'))];
  const [users, customers, loans, branches, places, samities] = await Promise.all([
    MfUser().find({ _id: { $in: [...new Set([...actorIds, ...ids('user')])] } }, { name: 1, role: 1, employeeCode: 1 }).lean(),
    MfCustomer().find({ _id: { $in: ids('customer') } }, { name: 1, code: 1, memberNo: 1 }).lean(),
    MfLoan().find({ _id: { $in: ids('loan') } }, { loanNo: 1 }).lean(),
    MfBranch().find({ _id: { $in: ids('branch') } }, { name: 1, code: 1 }).lean(),
    SharedPlace().find({ _id: { $in: ids('place') } }, { name: 1 }).lean(),
    MfSamity().find({ _id: { $in: ids('samity') } }, { name: 1, code: 1 }).lean(),
  ]);
  const by = <T extends { _id: unknown }>(l: T[]) => new Map(l.map((x) => [String(x._id), x]));
  const U = by(users), C = by(customers), L = by(loans), B = by(branches), P = by(places), S = by(samities);
  const actor = (id?: string | null) => {
    if (!id) return undefined;
    if (id === 'system') return { id, name: { bn: 'সিস্টেম', en: 'System' }, role: 'system' };
    const u = U.get(id) as { name?: { bn?: string; en?: string }; role?: string; employeeCode?: string } | undefined;
    return u ? { id, name: u.name ?? {}, role: u.role, employeeCode: u.employeeCode } : { id };
  };
  const entityName = (kind?: string | null, id?: string | null): { bn?: string; en?: string } | undefined => {
    if (!kind || !id) return undefined;
    if (kind === 'customer') { const c = C.get(id) as { name?: { bn?: string; en?: string }; code?: string } | undefined; return c ? { bn: `${c.name?.bn ?? ''}${c.code ? ` · ${c.code}` : ''}`, en: `${c.name?.en || c.name?.bn || ''}${c.code ? ` · ${c.code}` : ''}` } : undefined; }
    if (kind === 'loan') { const l = L.get(id) as { loanNo?: string } | undefined; return l?.loanNo ? { bn: l.loanNo, en: l.loanNo } : undefined; }
    if (kind === 'user') { const u = U.get(id) as { name?: { bn?: string; en?: string }; employeeCode?: string } | undefined; return u ? { bn: `${u.name?.bn ?? ''}${u.employeeCode ? ` · ${u.employeeCode}` : ''}`, en: `${u.name?.en || u.name?.bn || ''}${u.employeeCode ? ` · ${u.employeeCode}` : ''}` } : undefined; }
    if (kind === 'branch') { const b = B.get(id) as { name?: { bn?: string; en?: string }; code?: string } | undefined; return b ? { bn: b.name?.bn || b.code, en: b.name?.en || b.name?.bn || b.code } : undefined; }
    if (kind === 'samity') { const s = S.get(id) as { name?: { bn?: string; en?: string }; code?: string } | undefined; return s ? { bn: `${s.name?.bn ?? ''}${s.code ? ` · ${s.code}` : ''}`, en: `${s.name?.en || s.name?.bn || ''}${s.code ? ` · ${s.code}` : ''}` } : undefined; }
    if (kind === 'place') { const p = P.get(id) as { name?: string } | undefined; return p?.name ? { bn: p.name, en: p.name } : undefined; }
    return undefined;
  };
  return { actor, entityName };
}
