import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { MfInboxItem } from './models.js';
import { hasAllBranches } from './rbac.js';
import { isSamityRestricted } from './samity-scope.js';

/** FR-MF-208: the office "needs attention" inbox. Producers call `raise` (one open item per dedupeKey); people resolve or snooze. */
export async function raise(i: { type: string; severity?: 'info' | 'warning' | 'critical'; title: string; link?: string; branchId?: string; samityId?: string | null; dedupeKey: string }) {
  if (await MfInboxItem().exists({ dedupeKey: i.dedupeKey, status: { $in: ['open', 'snoozed'] } })) return null;
  return MfInboxItem().create({ type: i.type, severity: i.severity ?? 'warning', status: 'open', title: i.title, link: i.link, branchId: i.branchId, samityId: i.samityId ?? null, dedupeKey: i.dedupeKey, createdAt: ctx().clock.now() });
}

const dto = (n: Record<string, any>) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: String(n._id), type: n.type, severity: n.severity, status: n.status === 'snoozed' && n.snoozedUntil && n.snoozedUntil <= ctx().clock.now() ? 'open' : n.status,
  ...(n.title ? { title: n.title } : {}), ...(n.link ? { link: n.link } : {}), ...(n.branchId ? { branchId: n.branchId } : {}), createdAt: n.createdAt?.toISOString(),
});
/** Branch scope; a samity-limited user sees items about members of their samities and the staff tracking items (they name no member). */
const scope = (a: MfActor): Record<string, unknown> =>
  hasAllBranches(a.role) ? {} : { branchId: { $in: a.branchIds }, ...(isSamityRestricted(a) ? { $and: [{ $or: [{ samityId: { $in: a.samityIds } }, { type: /^mf\.tracking\./ }] }] } : {}) };

export const inboxScope = scope;

export async function list(a: MfActor, q: { status?: string; severity?: string; type?: string; branchId?: string; cursor?: string; limit?: string | number }) {
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const f: Record<string, unknown> = { ...scope(a) };
  if (q.branchId) f.branchId = q.branchId;
  for (const k of ['severity', 'type'] as const) if (q[k]) f[k] = q[k];
  const now = ctx().clock.now();
  const st = q.status ?? 'open';
  if (st === 'open') f.$or = [{ status: 'open' }, { status: 'snoozed', snoozedUntil: { $lte: now } }];
  else f.status = st;
  const rows = await MfInboxItem().find({ ...f, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: page.map(dto), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

async function mine(a: MfActor, id: string) {
  const n = await MfInboxItem().findOne({ _id: id, ...scope(a) });
  if (!n) throw new AppError('NOT_FOUND');
  return n;
}
export async function resolve(a: MfActor, id: string) {
  const n = await mine(a, id);
  if (n.status !== 'resolved') { n.status = 'resolved'; n.resolvedBy = a.id; n.resolvedAt = ctx().clock.now(); await n.save(); await recordAudit({ actorId: a.id, action: 'mf.inbox.resolved', entity: 'inbox', entityId: id }); }
  return dto(n.toObject());
}
export async function snooze(a: MfActor, id: string, until: string) {
  const at = new Date(until);
  if (Number.isNaN(at.getTime()) || at <= ctx().clock.now()) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'until', message: 'must be in the future' }] });
  const n = await mine(a, id);
  if (n.status === 'resolved') throw new AppError('BUSINESS_RULE', { reason: 'ALREADY_RESOLVED' });
  n.status = 'snoozed'; n.snoozedUntil = at; await n.save();
  return dto(n.toObject());
}

/** The producer's problem is gone: close its open item (no person needed). */
export async function resolveByKey(dedupeKey: string) {
  await MfInboxItem().updateMany({ dedupeKey, status: { $in: ['open', 'snoozed'] } }, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: ctx().clock.now() } });
}
