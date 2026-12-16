import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { isOid, type LeanDoc } from '../../core/db/index.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import type { RequestMeta } from '../../core/http/router.js';
import type { I18n } from '../../core/module/types.js';
import { branchQuery, type AuthUser } from '../../core/security/types.js';
import { businessDate, dhakaParts, endOfBusinessDay, isIsoDate, startOfBusinessDay } from '../../core/time/index.js';
import { TICK_STALE_MIN, lastSchedulerActivity } from '../../core/jobs/health.js';
import * as audit from '../audit/index.js';
import { effectivePermissions } from '../rbac/index.js';
import { branchCodesOf, getUsers } from '../users/index.js';
import { humanizeCode } from '../../core/module/catalog.js';
import { InboxItemModel } from './models/inbox.model.js';

type Lean = LeanDoc;
const now = () => ctx().clock.now();
const RANK = { low: 0, medium: 1, high: 2, critical: 3 } as const;
export type Severity = keyof typeof RANK;

/**
 * 1.62.0 (FR-INB-004): who and what an item is about, so admins read "Karim · BRL01 — Rahim (C-1042), ৳ 2,000 due
 * 2026-11-20, 3rd break" without opening it. Stored when raised (ids and numbers); staff name and branch code are
 * read fresh when listed.
 */
export interface InboxContext {
  customer?: { id: string; name?: I18n; code?: string };
  staff?: { id: string; name?: I18n; branchCode?: string | null };
  /** 2026-12-16: promise.broken — who recorded the promise (staff = who follows it up). */
  maker?: { id: string; name?: I18n; branchCode?: string | null };
  amountPoisha?: number;
  date?: string;
  breakCount?: number;
  promiseId?: string;
  /** 1.65.0 (FR-CUS-025): the address text a customer.address_request item asks for (absent for a removal). */
  text?: string;
}

/** The manifest label of a type, or the code made readable (an item type no module declares any more). */
export function typeLabelOf(type: string): I18n {
  for (const m of ctx().manifests) for (const t of m.inboxTypes ?? []) if (t.type === type && t.label) return t.label;
  const h = humanizeCode(type);
  return { bn: h, en: h };
}

type StaffInfo = { name: I18n; branchCode: string | null };

/** Items stored before 1.62.0 have no context: an item about a user is about that staff member. */
function contextOf(i: Lean, staff: Map<string, StaffInfo>): InboxContext {
  const c: InboxContext = { ...((i.context as InboxContext | null) ?? {}) };
  if (!c.staff && i.entity === 'user' && isOid(i.entityId)) c.staff = { id: i.entityId };
  if (c.staff) {
    const s = staff.get(c.staff.id);
    c.staff = { id: c.staff.id, name: s?.name ?? c.staff.name ?? { bn: '', en: '' }, branchCode: s?.branchCode ?? c.staff.branchCode ?? null };
  }
  if (c.maker) {
    const s = staff.get(c.maker.id);
    c.maker = { id: c.maker.id, name: s?.name ?? c.maker.name ?? { bn: '', en: '' }, branchCode: s?.branchCode ?? c.maker.branchCode ?? null };
  }
  return c;
}

const staffIdOf = (i: Lean): string | null => (i.context as InboxContext | null)?.staff?.id ?? (i.entity === 'user' ? (i.entityId as string) : null);

async function staffOf(rows: Lean[]): Promise<Map<string, StaffInfo>> {
  const ids = [...new Set(rows.flatMap((i) => [staffIdOf(i), (i.context as InboxContext | null)?.maker?.id ?? null]).filter((x): x is string => !!x && isOid(x)))];
  if (!ids.length) return new Map();
  const [users, codes] = await Promise.all([getUsers(ids), branchCodesOf(ids)]);
  return new Map(ids.flatMap((id) => { const u = users.get(id); return u ? [[id, { name: u.name, branchCode: codes.get(id) ?? null }] as const] : []; }));
}

async function views(rows: Lean[]) {
  const staff = await staffOf(rows);
  return rows.map((i) => view(i, staff));
}

const view = (i: Lean, staff: Map<string, StaffInfo> = new Map()) => ({
  id: i._id.toHexString(),
  type: i.type,
  typeLabel: typeLabelOf(i.type as string),
  context: contextOf(i, staff),
  severity: i.severity,
  branchId: i.branchId ?? '',
  entity: i.entity,
  entityId: i.entityId,
  summary: i.summary,
  status: i.status,
  createdAt: (i.createdAt as Date).toISOString(),
  ...(i.link ? { link: i.link } : {}),
  ...(i.snoozedUntil ? { snoozedUntil: (i.snoozedUntil as Date).toISOString() } : {}),
  ...(i.resolvedAt ? { resolvedAt: (i.resolvedAt as Date).toISOString(), resolvedBy: i.resolvedBy } : {}),
});

export function severityOf(type: string, fallback: Severity = 'medium'): Severity {
  for (const m of ctx().manifests) for (const t of m.inboxTypes ?? []) if (t.type === type) return t.severity;
  return fallback;
}

export interface RaiseInput {
  key: string;
  type: string;
  branchId: string | null;
  entity: string;
  entityId: string;
  summary: I18n;
  link?: string;
  delayMs?: number;
  /** Also for every holder of this permission in any branch (ADR-054). */
  permission?: string;
  /** 1.62.0 (FR-INB-004). */
  context?: InboxContext;
}

/** Create the item once per key; a resolved item with the same key is reopened (the problem came back). */
export async function raise(input: RaiseInput): Promise<void> {
  const at = now();
  const severity = severityOf(input.type);
  await InboxItemModel.updateOne(
    { key: input.key },
    {
      $set: { type: input.type, severity, severityRank: RANK[severity], branchId: input.branchId, permission: input.permission ?? null, entity: input.entity, entityId: input.entityId, summary: input.summary, context: input.context ?? null, link: input.link ?? null, status: 'open', snoozedUntil: null, resolvedBy: null, resolvedAt: null, resolveReason: null },
      $setOnInsert: { createdAt: at, visibleFrom: new Date(at.getTime() + (input.delayMs ?? 0)) },
    },
    { upsert: true },
  );
}

/** The underlying problem went away by itself (e.g. conflict resolved, deposit verified). */
export async function autoResolve(key: string): Promise<void> {
  await InboxItemModel.updateOne({ key, status: { $ne: 'resolved' } }, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now() } });
}

/**
 * Which items a user sees: their branches (super admin all), plus items addressed to a permission they hold in any
 * branch (ADR-054: map places are shared by every branch, so their requests go to every `place.manage` holder).
 */
async function visibleTo(user: AuthUser, branchId?: string): Promise<Record<string, unknown>> {
  const byBranch = branchQuery(user, branchId);
  const perms = [...(await effectivePermissions(user))];
  if (!perms.length || branchId) return byBranch;
  return { $or: [byBranch, { permission: { $in: perms } }] };
}

/** D2 (1.89.0): the item about scheduled jobs not running; one for the whole system. */
export const SCHEDULER_STALE_TYPE = 'system.scheduler_stale';
const SCHEDULER_STALE_KEY = 'system.scheduler_stale';
/** At most one check per process this often (performance.now() milliseconds): inbox reads are polled. */
const SCHEDULER_CHECK_EVERY_MS = 60_000;
let schedulerCheckedAt = -Infinity;

const hhmm = (d: Date) => {
  const p = dhakaParts(d);
  return `${businessDate(d)} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};

/**
 * D2 (1.89.0): nothing runs the jobs when /api/cron is not called, so nothing scheduled can report it. Reading the
 * inbox checks it instead: no scheduler activity for TICK_STALE_MIN minutes opens one item for holders of
 * settings.manage; activity again resolves it. Failing here never fails the inbox read.
 */
async function checkScheduler(): Promise<void> {
  const t = performance.now();
  if (t - schedulerCheckedAt < SCHEDULER_CHECK_EVERY_MS) return;
  schedulerCheckedAt = t;
  try {
    const last = await lastSchedulerActivity();
    if (!last) return;
    const at = now();
    if (at.getTime() - last.getTime() < TICK_STALE_MIN * 60_000) return void (await autoResolve(SCHEDULER_STALE_KEY));
    const open = (await InboxItemModel.findOne({ key: SCHEDULER_STALE_KEY, status: { $ne: 'resolved' } }).select({ _id: 1 }).lean()) as Lean | null;
    if (open) return;
    const when = hhmm(last);
    await raise({
      key: SCHEDULER_STALE_KEY,
      type: SCHEDULER_STALE_TYPE,
      branchId: null,
      permission: 'settings.manage',
      entity: 'system',
      entityId: 'scheduler',
      summary: {
        bn: `নির্ধারিত কাজ চলছে না: শেষ চলেছে ${when} (ঢাকা)। ক্রন (GitHub schedule) চালু আছে কিনা দেখুন।`,
        en: `Scheduled jobs are not running: last ran ${when} (Dhaka). Check that the cron (GitHub schedule) is on.`,
      },
      link: '/system/jobs',
    });
  } catch (err) {
    ctx().logger.warn({ err }, 'scheduler check failed');
  }
}

/** Tests: run the next check now. */
export function resetSchedulerCheck(): void {
  schedulerCheckedAt = -Infinity;
}

async function wakeSnoozed(): Promise<void> {
  await checkScheduler();
  await InboxItemModel.updateMany({ status: 'snoozed', snoozedUntil: { $lte: now() } }, { $set: { status: 'open', snoozedUntil: null } });
}

const day = z.string().refine(isIsoDate, 'YYYY-MM-DD');
export const listQuery = z
  .object({
    branchId: z.string().max(64).optional(),
    status: z.enum(['open', 'snoozed', 'resolved']).default('open'),
    type: z.string().max(60).optional(),
    // 1.84.0: one severity or several, comma separated (`high,critical`).
    severity: z
      .string()
      .max(40)
      .refine((v) => v.split(',').every((x) => x in RANK), { message: 'low, medium, high or critical' })
      .optional(),
    from: day.optional(),
    to: day.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from after to', path: ['to'] });

/** 1.45.0: inclusive Asia/Dhaka business dates on when the item was raised. */
function raisedBetween(from?: string, to?: string): Record<string, unknown> {
  if (!from && !to) return {};
  return { createdAt: { ...(from ? { $gte: startOfBusinessDay(from) } : {}), ...(to ? { $lte: endOfBusinessDay(to) } : {}) } };
}

export async function list(user: AuthUser, q: z.infer<typeof listQuery>) {
  await wakeSnoozed();
  // Items without a branch (system-wide) are for super admins only, which branchQuery already implies.
  // `counts` follow the same dates as the items (contract 1.45.0).
  const scope = { ...(await visibleTo(user, q.branchId)), visibleFrom: { $lte: now() }, ...raisedBetween(q.from, q.to) };
  const cur = decodeCursor<{ r: number; id: string }>(q.cursor);
  const f: Record<string, unknown> = { ...scope, status: q.status, ...(q.type ? { type: q.type } : {}), ...(q.severity ? { severity: { $in: q.severity.split(',') } } : {}) };
  if (cur) f.$and = [{ $or: [{ severityRank: { $lt: cur.r } }, { severityRank: cur.r, _id: { $lt: cur.id } }] }];
  const rows = (await InboxItemModel.find(f).sort({ severityRank: -1, _id: -1 }).limit(q.limit + 1).lean()) as Lean[];
  const items = rows.slice(0, q.limit);
  const last = items[items.length - 1];
  const grouped = await InboxItemModel.aggregate<{ _id: string; n: number }>([{ $match: { ...scope, status: 'open' } }, { $group: { _id: '$type', n: { $sum: 1 } } }]);
  return { items: await views(items), counts: Object.fromEntries(grouped.map((g) => [g._id, g.n])), nextCursor: rows.length > q.limit && last ? encodeCursor({ r: last.severityRank, id: last._id.toHexString() }) : null };
}

async function load(user: AuthUser, id: string): Promise<Lean> {
  const i = isOid(id) ? ((await InboxItemModel.findOne({ _id: id, ...(await visibleTo(user)) }).lean()) as Lean | null) : null;
  if (!i) throw notFound('inbox_item');
  return i;
}

export async function resolve(user: AuthUser, id: string, reason: string | null, meta: RequestMeta) {
  const i = await load(user, id);
  if (i.status === 'resolved') return (await views([i]))[0]!;
  await InboxItemModel.updateOne({ _id: i._id }, { $set: { status: 'resolved', resolvedBy: user.id, resolvedAt: now(), resolveReason: reason, snoozedUntil: null } });
  await audit.record({ actor: user, action: 'inbox.resolved', entity: 'inbox_item', entityId: id, branchId: i.branchId, after: { type: i.type, key: i.key }, reason, meta });
  return (await views([(await InboxItemModel.findById(i._id).lean()) as Lean]))[0]!;
}

export async function snooze(user: AuthUser, id: string, until: Date) {
  const i = await load(user, id);
  if (i.status === 'resolved') throw new AppError('INVALID_STATE', { reason: 'ALREADY_RESOLVED' });
  const max = new Date(now().getTime() + 30 * 86_400_000);
  if (until <= now() || until > max) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'until', message: 'must be in the future, at most 30 days' }] });
  await InboxItemModel.updateOne({ _id: i._id }, { $set: { status: 'snoozed', snoozedUntil: until } });
  return (await views([(await InboxItemModel.findById(i._id).lean()) as Lean]))[0]!;
}

/** Open, visible item counts per type for a branch filter (dashboard "exceptions"). */
export async function openCounts(user: AuthUser, branchId?: string): Promise<Record<string, number>> {
  await wakeSnoozed();
  const grouped = await InboxItemModel.aggregate<{ _id: string; n: number }>([{ $match: { ...(await visibleTo(user, branchId)), status: 'open', visibleFrom: { $lte: now() } } }, { $group: { _id: '$type', n: { $sum: 1 } } }]);
  return Object.fromEntries(grouped.map((g) => [g._id, g.n]));
}
