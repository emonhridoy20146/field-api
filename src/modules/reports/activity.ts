/**
 * 1.62.0 (FR-PRM-008, FR-REP-012): what each field staff member did in a day or month, in one answer for the admin
 * "staff stats" screens, plus the broken-promises report. Field figures are read from the owning modules at request
 * time (ADR-028); the ERP's view of the same money (`GET /performance`) is cached with `erpFetchedAt` and never added
 * to field money (CLAUDE.md §2.1): `collections` is what the phones recorded, `erpPosted` is what the ERP has.
 */
import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { addDays, businessDate, diffDays, endOfBusinessDay, isIsoDate, startOfBusinessDay } from '../../core/time/index.js';
import type { AuthUser } from '../../core/security/types.js';
import { getSetting } from '../settings/index.js';
import { branchCodesOf, getUserInScope, getUsers } from '../users/index.js';
import { getBranch } from '../branches/index.js';
import { getCustomerRefs, pinStatsBy, pinsBy } from '../customers/index.js';
import { postedSplitOf } from '../collections/index.js';
import { brokenPromiseReport, promiseActivityBy } from '../promises/index.js';
import { auditActionCounts, auditActionsOf } from '../audit/index.js';
import { noteCountsBy, notesBy } from '../notes/index.js';
import { erpClient, freshFetchTimeoutMs, type ErpPerformance } from '../erp-gateway/index.js';
import { reportRange } from './domain/period.js';
import { ReportErpCacheModel } from './models/report.model.js';
import { branchInScope, staffPerformance } from './trends.js';

const now = () => ctx().clock.now();
const today = () => businessDate(now());
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const day = z.string().max(10);
const MAX_BROKEN_DAYS = 366;
const CACHE_KEEP_MS = 40 * 86_400_000;

// ---------------- broken promises ----------------

export const brokenPromisesQuery = z
  .object({ branchId: z.string().max(64).optional(), from: day.optional(), to: day.optional(), groupBy: z.enum(['customer', 'staff']).default('customer') })
  .strict();

/** GET /reports/broken-promises: the last 30 days by default; promised dates, inclusive, at most 366 days. */
export async function brokenPromises(user: AuthUser, q: z.infer<typeof brokenPromisesQuery>) {
  const to = q.to ?? today();
  const from = q.from ?? addDays(to, -29);
  if (!isIsoDate(from)) throw bad('from', 'YYYY-MM-DD');
  if (!isIsoDate(to)) throw bad('to', 'YYYY-MM-DD');
  if (from > to || diffDays(from, to) > MAX_BROKEN_DAYS) throw bad('to', `on or after from, at most ${MAX_BROKEN_DAYS} days`);
  const branchId = branchInScope(user, q.branchId);
  return brokenPromiseReport(user, { from, to, groupBy: q.groupBy, ...(branchId ? { branchId } : {}) });
}

// ---------------- ERP performance (cached) ----------------

interface ErpView {
  value: ErpPerformance | null;
  erpFetchedAt: Date | null;
  stale: boolean;
}

async function bounded<T>(work: Promise<T>): Promise<T> {
  const ms = await freshFetchTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`timeout after ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The ERP's sales and collections of [from, to] (one ERP branch or all): from the cache while younger than
 * `erp.hrCacheMin`, else asked again; when the ERP cannot be reached the last answer is shown as stale, and with none
 * the ERP part is simply missing (the field figures still answer).
 */
export async function erpPerformanceOf(from: string, to: string, erpBranchId: string | null): Promise<ErpView> {
  const api = erpClient().hr;
  if (!api) return { value: null, erpFetchedAt: null, stale: false };
  const key = `perf:${from}:${to}:${erpBranchId ?? 'all'}`;
  const hit = (await ReportErpCacheModel.findById(key).lean()) as { value: ErpPerformance; erpFetchedAt: Date } | null;
  const ttlMin = (await getSetting<number>('erp.hrCacheMin')) ?? 10;
  if (hit && now().getTime() - hit.erpFetchedAt.getTime() < ttlMin * 60_000) return { value: hit.value, erpFetchedAt: hit.erpFetchedAt, stale: false };
  try {
    const value = await bounded(api.getPerformance({ from, to, ...(erpBranchId ? { erpBranchId } : {}) }));
    if (!value) return { value: null, erpFetchedAt: null, stale: false };
    const at = now();
    await ReportErpCacheModel.updateOne({ _id: key }, { $set: { value, erpFetchedAt: at, expiresAt: new Date(at.getTime() + CACHE_KEEP_MS) } }, { upsert: true });
    return { value, erpFetchedAt: at, stale: false };
  } catch (e) {
    ctx().logger.warn({ err: e }, 'erp performance read failed');
    return hit ? { value: hit.value, erpFetchedAt: hit.erpFetchedAt, stale: true } : { value: null, erpFetchedAt: null, stale: true };
  }
}

type ErpMoney = { amountPoisha: number; fieldAppPoisha: number; officePoisha: number; salesPoisha: number; salesCount: number };

/** Per ERP employee, summed over the branches the ERP credits them in. */
function erpByEmployee(p: ErpPerformance | null): Map<string, ErpMoney> {
  const out = new Map<string, ErpMoney>();
  for (const b of p?.branches ?? [])
    for (const e of b.employees) {
      const x = out.get(e.erpEmployeeId) ?? { amountPoisha: 0, fieldAppPoisha: 0, officePoisha: 0, salesPoisha: 0, salesCount: 0 };
      x.amountPoisha += e.collections.amountPoisha;
      x.fieldAppPoisha += e.collections.fieldAppPoisha;
      x.officePoisha += e.collections.officePoisha;
      x.salesPoisha += e.sales.amountPoisha;
      x.salesCount += e.sales.count;
      out.set(e.erpEmployeeId, x);
    }
  return out;
}

// ---------------- staff activity ----------------

export const staffActivityQuery = z
  .object({ branchId: z.string().max(64).optional(), userId: z.string().max(64).optional(), period: z.enum(['day', 'month']), date: z.string().max(10) })
  .strict();

const EDIT_ACTIONS = { place: 'place.created', phoneAdded: 'customer.phone.added', phoneRemoved: 'customer.phone.removed', tagRequest: 'tag.requested' } as const;

function rangeOf(period: 'day' | 'month', date: string) {
  const r = reportRange(period === 'day' ? 'daily' : 'monthly', date, today());
  if (!r) throw bad('date', period === 'day' ? 'today or earlier (YYYY-MM-DD)' : 'this month or earlier (YYYY-MM)');
  return r;
}

/**
 * GET /reports/staff-activity: one row per field staff member in scope (or the one asked for). Visits, attendance and
 * distance as in /reports/staff-performance; promises made and how due ones ended; field collections split by whether
 * the ERP has them; the ERP's own figure (`erpPosted`); pins, places, customer edits and notes.
 */
export async function staffActivity(user: AuthUser, q: z.infer<typeof staffActivityQuery>) {
  const { from, to } = rangeOf(q.period, q.date);
  const branchId = branchInScope(user, q.branchId);
  const perf = await staffPerformance(user, { period: q.period === 'day' ? 'daily' : 'monthly', date: q.date, ...(branchId ? { branchId } : {}), ...(q.userId ? { userId: q.userId } : {}) });
  const ids = perf.map((p) => p.userId);
  const start = startOfBusinessDay(from);
  const end = endOfBusinessDay(to);
  const erpBranch = branchId ? ((await getBranch(branchId))?.erpBranchId ?? null) : null;
  const [users, codes, promises, pins, edits, notes, erp] = await Promise.all([
    getUsers(ids),
    branchCodesOf(ids),
    promiseActivityBy(ids, from, to),
    pinStatsBy(ids, start, end),
    auditActionCounts(ids, Object.values(EDIT_ACTIONS), start, end),
    noteCountsBy(ids, start, end),
    ids.length ? erpPerformanceOf(from, to, erpBranch) : Promise.resolve<ErpView>({ value: null, erpFetchedAt: null, stale: false }),
  ]);
  const erpMoney = erpByEmployee(erp.value);
  const repeatIds = [...promises.values()].flatMap((p) => p.repeat.slice(0, 5).map((r) => r.customerId));
  const refs = await getCustomerRefs(repeatIds);
  const items = [];
  for (const p of perf) {
    const u = users.get(p.userId);
    const split = await postedSplitOf(p.userId, from, to);
    const pa = promises.get(p.userId);
    const e = edits.get(p.userId) ?? {};
    const linked = !!u?.erpEmployeeId;
    const money = linked && erp.value ? (erpMoney.get(u!.erpEmployeeId!) ?? { amountPoisha: 0, fieldAppPoisha: 0, officePoisha: 0, salesPoisha: 0, salesCount: 0 }) : null;
    items.push({
      user: { id: p.userId, name: u?.name ?? { bn: p.name, en: p.name }, employeeCode: u?.employeeCode ?? '', branchCode: codes.get(p.userId) ?? null },
      visits: p.visits,
      uniqueCustomers: p.uniqueCustomers,
      coworkVisits: p.coWorkVisits,
      promises: { made: pa?.made ?? 0, kept: pa?.kept ?? 0, broken: pa?.broken ?? 0, partiallyKept: pa?.partiallyKept ?? 0 },
      repeatPromises: (pa?.repeat ?? []).slice(0, 5).map((r) => ({ customer: { id: r.customerId, name: refs.get(r.customerId)?.name ?? { bn: '', en: '' }, code: refs.get(r.customerId)?.code ?? '' }, count: r.count, broken: r.broken })),
      repeatCustomers: pa?.repeat.length ?? 0,
      collections: { count: p.collectionsCount, amountPoisha: split.postedPoisha + split.pendingPoisha, postedPoisha: split.postedPoisha, pendingInErpPoisha: split.pendingPoisha },
      erpLinked: linked,
      erpPosted: money,
      pins: pins.get(p.userId) ?? { proposed: 0, approved: 0, rejected: 0, pending: 0, autoApplied: 0, setDirectly: 0 },
      placesCreated: e[EDIT_ACTIONS.place] ?? 0,
      customerEdits: { phonesAdded: e[EDIT_ACTIONS.phoneAdded] ?? 0, phonesRemoved: e[EDIT_ACTIONS.phoneRemoved] ?? 0, tagRequests: e[EDIT_ACTIONS.tagRequest] ?? 0, notes: notes.get(p.userId) ?? 0 },
      distanceKm: p.distanceKm,
      presentDays: p.presentDays,
      lateDays: p.lateDays,
    });
  }
  return {
    period: q.period,
    date: q.date,
    from,
    to,
    branchId: branchId ?? null,
    erp: { available: !!erp.value, stale: erp.stale, erpFetchedAt: erp.erpFetchedAt ? erp.erpFetchedAt.toISOString() : null },
    items,
  };
}

export const ACTIVITY_KINDS = ['pins', 'places', 'phones', 'tag_requests', 'notes', 'repeat_promises'] as const;

export const staffActivityItemsQuery = z
  .object({
    userId: z.string().max(64),
    period: z.enum(['day', 'month']),
    date: z.string().max(10),
    kind: z.enum(ACTIVITY_KINDS),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();

const AUDIT_KIND: Partial<Record<(typeof ACTIVITY_KINDS)[number], string[]>> = {
  places: [EDIT_ACTIONS.place],
  phones: [EDIT_ACTIONS.phoneAdded, EDIT_ACTIONS.phoneRemoved],
  tag_requests: [EDIT_ACTIONS.tagRequest],
};

/**
 * GET /reports/staff-activity/items: the rows behind one counter of one person. Visits, collections and promises
 * have their own lists (GET /visits, /collections, /promises with userId/createdBy and dates).
 */
export async function staffActivityItems(user: AuthUser, q: z.infer<typeof staffActivityItemsQuery>) {
  const { from, to } = rangeOf(q.period, q.date);
  const u = await getUserInScope(user, q.userId).catch(() => null);
  if (!u) throw notFound('user');
  const start = startOfBusinessDay(from);
  const end = endOfBusinessDay(to);
  const page = { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) };
  const base = { kind: q.kind, userId: u.id, from, to };
  if (q.kind === 'pins') {
    const r = await pinsBy(u.id, start, end, page);
    return { ...base, items: r.items.map((i) => ({ id: i.id, at: i.at, status: i.status, customer: i.customer })), nextCursor: r.nextCursor };
  }
  if (q.kind === 'notes') {
    const r = await notesBy(u.id, start, end, page);
    const refs = await getCustomerRefs(r.items.map((n) => n.customerId));
    return {
      ...base,
      items: r.items.map((n) => ({ id: n.id, at: n.at, category: n.category, text: n.text, customer: { id: n.customerId, name: refs.get(n.customerId)?.name ?? { bn: '', en: '' }, code: refs.get(n.customerId)?.code ?? '' } })),
      nextCursor: r.nextCursor,
    };
  }
  if (q.kind === 'repeat_promises') {
    const repeat = (await promiseActivityBy([u.id], from, to)).get(u.id)?.repeat ?? [];
    const refs = await getCustomerRefs(repeat.map((r) => r.customerId));
    return {
      ...base,
      items: repeat.slice(0, q.limit).map((r) => ({ id: r.customerId, count: r.count, broken: r.broken, customer: { id: r.customerId, name: refs.get(r.customerId)?.name ?? { bn: '', en: '' }, code: refs.get(r.customerId)?.code ?? '' } })),
      nextCursor: null,
    };
  }
  const r = await auditActionsOf(u.id, AUDIT_KIND[q.kind]!, start, end, page);
  return { ...base, items: r.items.map((i) => ({ id: i.id, at: i.at, action: i.action, label: i.label, summary: i.summary, target: i.target })), nextCursor: r.nextCursor };
}
