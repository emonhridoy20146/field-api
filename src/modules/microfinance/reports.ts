import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { addDays, businessDate, dhakaParts } from '../../core/time/index.js';
import type { MfActor } from './auth.js';
import { allDays, month as myAttendanceMonth, summarise } from './attendance.js';
import { scopeFilter as customerScope } from './customers.js';
import { MfBranch, MfCollection, MfCustomer, MfHoliday, MfInboxItem, MfLeave, MfLoan, MfPinProposal, MfPortfolioSnapshot, MfPromise, MfUser, MfVisit } from './models.js';
import { status as trackingStatus } from './location.js';
import { loanView } from './loan-view.js';
import { hasAllBranches, permissionSet } from './rbac.js';
import { isSamityRestricted, samityLimit } from './samity-scope.js';
import { inboxScope } from './inbox.js';

/** FR-MF-200…208. Branch scope only (reports are office numbers); money is poisha integers; everything is counted from the same rows the lists show. */
const branchScope = (actor: MfActor, branchId?: string): Record<string, unknown> => {
  if (branchId) {
    if (!hasAllBranches(actor.role) && !actor.branchIds.includes(branchId)) throw new AppError('NOT_FOUND');
    return { branchId, ...samityLimit(actor) };
  }
  return hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds }, ...samityLimit(actor) };
};
type Amt = { amountPoisha?: number; businessDate?: string; collectorId?: string; method?: string };
const sum = (rows: Amt[]) => rows.reduce((s, r) => s + (r.amountPoisha ?? 0), 0);

type LoanFacts = { branchId: string; customerId: string; outstandingPoisha: number; arrearsPoisha: number; lines: { dueDate: string; amountPoisha: number }[] };
/** Every active loan in scope with its derived numbers and instalment lines (one pass; the same derivation as the loan lists). */
async function activeLoanFacts(f: Record<string, unknown>): Promise<LoanFacts[]> {
  const loans = await MfLoan().find({ ...f, status: 'active' });
  const holidays = new Set((await MfHoliday().find({}).lean()).map((h) => h.date as string));
  const out: LoanFacts[] = [];
  for (const l of loans) {
    const v = await loanView(l, holidays);
    out.push({ branchId: String(l.branchId), customerId: String(l.customerId), outstandingPoisha: v.derived.outstandingPoisha, arrearsPoisha: v.derived.arrearsPoisha, lines: v.lines });
  }
  return out;
}
type Stat = { outstandingPoisha: number; arrearsPoisha: number; activeLoans: number; membersInArrears: number };
const statsByBranch = (facts: LoanFacts[]): Map<string, Stat> => {
  const by = new Map<string, Stat & { m: Set<string> }>();
  for (const l of facts) {
    const r = by.get(l.branchId) ?? { outstandingPoisha: 0, arrearsPoisha: 0, activeLoans: 0, membersInArrears: 0, m: new Set<string>() };
    r.outstandingPoisha += l.outstandingPoisha; r.arrearsPoisha += l.arrearsPoisha; r.activeLoans += 1;
    if (l.arrearsPoisha > 0) r.m.add(l.customerId);
    by.set(l.branchId, r);
  }
  for (const r of by.values()) r.membersInArrears = r.m.size;
  return by;
};
/** Instalment amount and count that fall due on each date of [from, to] (the schedule lines of the active loans in scope). */
function dueByDate(facts: LoanFacts[], from: string, to: string): Map<string, { count: number; amountPoisha: number }> {
  const m = new Map<string, { count: number; amountPoisha: number }>();
  for (const l of facts) for (const x of l.lines) {
    if (x.dueDate < from || x.dueDate > to) continue;
    const r = m.get(x.dueDate) ?? { count: 0, amountPoisha: 0 };
    r.count += 1; r.amountPoisha += x.amountPoisha;
    m.set(x.dueDate, r);
  }
  return m;
}
const dueSum = (m: Map<string, { count: number; amountPoisha: number }>) => [...m.values()].reduce((a, r) => ({ count: a.count + r.count, amountPoisha: a.amountPoisha + r.amountPoisha }), { count: 0, amountPoisha: 0 });
/** collected ÷ expected as a percentage with one decimal; null when nothing was due (never a division by zero). It can pass 100 when arrears are recovered. */
const rate = (collectedPoisha: number, expectedPoisha: number) => ({ collectedPoisha, expectedPoisha, ratePct: expectedPoisha > 0 ? Math.round((collectedPoisha / expectedPoisha) * 1000) / 10 : null });

/** Outstanding of every active loan in scope, by branch; the total equals the sum of the loans list for the same filter (FR-MF-201). With `arrears`, each branch also carries arrearsPoisha and activeLoans (FR-MF-209). */
export async function portfolio(actor: MfActor, q: { branchId?: string }, opts: { arrears?: boolean } = {}) {
  const f = { ...branchScope(actor, q.branchId), status: 'active' };
  const loans = await MfLoan().find(f, { branchId: 1, outstandingPoisha: 1, principalPoisha: 1 }).lean();
  const by = new Map<string, { loans: number; outstandingPoisha: number; principalPoisha: number }>();
  for (const l of loans) {
    const k = String(l.branchId);
    const r = by.get(k) ?? { loans: 0, outstandingPoisha: 0, principalPoisha: 0 };
    r.loans += 1; r.outstandingPoisha += l.outstandingPoisha ?? 0; r.principalPoisha += l.principalPoisha ?? 0;
    by.set(k, r);
  }
  const live = opts.arrears ? statsByBranch(await activeLoanFacts(branchScope(actor, q.branchId))) : null;
  const bs = await MfBranch().find({ _id: { $in: [...by.keys()] } }).lean();
  const branches = [...by.entries()].map(([id, v]) => ({ branchId: id, name: bs.find((b) => String(b._id) === id)?.name ?? null, ...v, ...(live ? { activeLoans: v.loans, arrearsPoisha: live.get(id)?.arrearsPoisha ?? 0 } : {}) }));
  return {
    totals: { loans: loans.length, outstandingPoisha: loans.reduce((s, l) => s + (l.outstandingPoisha ?? 0), 0), principalPoisha: loans.reduce((s, l) => s + (l.principalPoisha ?? 0), 0) },
    branches,
    rows: branches,
  };
}

/** FR-MF-209: one row per branch for today's business date; an upsert on (branchId, date), so a re-run overwrites the same row. */
export async function snapshotPortfolio(): Promise<number> {
  const now = ctx().clock.now();
  // Scheduled at 23:55: a run that starts after Dhaka midnight (late cron call, or the runner starting a failed or cut
  // run again) still belongs to the day that just closed, not to the new one.
  const today = businessDate(now);
  // (the slot's catch-up window is 6 hours, so before 06:00 Dhaka a run is the previous night's)
  const date = dhakaParts(now).hour < 6 ? addDays(today, -1) : today;
  const live = statsByBranch(await activeLoanFacts({}));
  const ids = new Set([...(await MfBranch().find({}, { _id: 1 }).lean()).map((b) => String(b._id)), ...live.keys()]);
  for (const branchId of ids) {
    const v = live.get(branchId) ?? { outstandingPoisha: 0, arrearsPoisha: 0, activeLoans: 0, membersInArrears: 0 };
    await MfPortfolioSnapshot().updateOne({ branchId, date }, { $set: { ...v, takenAt: now } }, { upsert: true });
  }
  return ids.size;
}

/** Portfolio numbers per day summed over the caller's branches (FR-MF-209): stored nightly snapshots, today's point computed live. */
export async function portfolioTrend(actor: MfActor, q: { from?: string; to?: string; branchId?: string }) {
  const today = businessDate(ctx().clock.now());
  const to = q.to ?? today;
  const from = q.from ?? new Date(new Date(`${to}T00:00:00Z`).getTime() - 29 * 86400_000).toISOString().slice(0, 10);
  const ok = /^\d{4}-\d{2}-\d{2}$/;
  if (!ok.test(from) || !ok.test(to)) throw new AppError('VALIDATION_FAILED', { details: { range: 'YYYY-MM-DD' } });
  if (from > to) throw new AppError('VALIDATION_FAILED', { details: { from: 'after to' } });
  if (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime() > 400 * 86400_000) throw new AppError('VALIDATION_FAILED', { details: { range: 'at most 400 days' } });
  const scope = branchScope(actor, q.branchId);
  // stored nightly numbers are per branch and cannot be split by samity: a samity-limited user gets today's live numbers only
  const rows = isSamityRestricted(actor) ? [] : await MfPortfolioSnapshot().find({ ...scope, date: { $gte: from, $lte: to } }, { date: 1, outstandingPoisha: 1, arrearsPoisha: 1, activeLoans: 1, membersInArrears: 1 }).lean();
  const by = new Map<string, Stat>();
  const add = (date: string, v: Partial<Stat>) => {
    const r = by.get(date) ?? { outstandingPoisha: 0, arrearsPoisha: 0, activeLoans: 0, membersInArrears: 0 };
    r.outstandingPoisha += v.outstandingPoisha ?? 0; r.arrearsPoisha += v.arrearsPoisha ?? 0; r.activeLoans += v.activeLoans ?? 0; r.membersInArrears += v.membersInArrears ?? 0;
    by.set(date, r);
  };
  for (const r of rows) add(r.date as string, r as Partial<Stat>);
  if (today >= from && today <= to) {
    by.delete(today);
    for (const v of statsByBranch(await activeLoanFacts(scope)).values()) add(today, v);
    if (!by.has(today)) add(today, {});
  }
  return { items: [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, ...v })) };
}

/** Counted collections of a date range, grouped by day, staff or method. */
export async function collectionsReport(actor: MfActor, q: { from?: string; to?: string; branchId?: string; groupBy?: string }) {
  const to = q.to ?? businessDate(ctx().clock.now());
  const from = q.from ?? to;
  if (from > to) throw new AppError('VALIDATION_FAILED', { details: { from: 'after to' } });
  const groupBy = q.groupBy ?? 'day';
  if (!['day', 'staff', 'method', 'branch'].includes(groupBy)) throw new AppError('VALIDATION_FAILED', { details: { groupBy: 'day | staff | method | branch' } });
  const rows = await MfCollection().find({ ...branchScope(actor, q.branchId), counted: true, businessDate: { $gte: from, $lte: to } }, { amountPoisha: 1, businessDate: 1, collectorId: 1, method: 1, branchId: 1 }).lean() as unknown as (Amt & { branchId?: string })[];
  const key = (r: Amt & { branchId?: string }) => (groupBy === 'day' ? r.businessDate : groupBy === 'staff' ? r.collectorId : groupBy === 'branch' ? r.branchId : r.method) ?? '';
  const g = new Map<string, { count: number; totalPoisha: number }>();
  for (const r of rows) { const k = key(r); const v = g.get(k) ?? { count: 0, totalPoisha: 0 }; v.count += 1; v.totalPoisha += r.amountPoisha ?? 0; g.set(k, v); }
  const names = groupBy === 'staff' ? new Map((await MfUser().find({ _id: { $in: [...g.keys()] } }).lean()).map((u) => [String(u._id), u.name])) : new Map();
  const branches = groupBy === 'branch' ? new Map((await MfBranch().find({ _id: { $in: [...g.keys()] } }).lean()).map((b) => [String(b._id), b])) : new Map();
  // day: `expectedPoisha` is the instalment amount that fell due that day (schedule lines of the active loans in scope); days with something due and nothing collected are listed with count 0
  let due: Map<string, { count: number; amountPoisha: number }> | null = null;
  if (groupBy === 'day') {
    due = dueByDate(await activeLoanFacts(branchScope(actor, q.branchId)), from, to);
    for (const d of due.keys()) if (!g.has(d)) g.set(d, { count: 0, totalPoisha: 0 });
  }
  const items = [...g.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({
    key: k,
    ...(groupBy === 'staff' ? { name: names.get(k) ?? null } : {}),
    ...(groupBy === 'branch' ? { name: branches.get(k)?.name ?? null, code: branches.get(k)?.code ?? null } : {}),
    ...v,
    ...(due ? { expectedPoisha: due.get(k)?.amountPoisha ?? 0 } : {}),
  }));
  return { from, to, groupBy, totals: { count: rows.length, totalPoisha: sum(rows) }, items, rows: items };
}

/** Today's numbers; each links to the list it is counted from (FR-MF-200). FR-MF-209 adds the sections for the dashboard; a section the caller has no permission for is omitted, never 0. */
export async function overview(actor: MfActor, q: { branchId?: string }) {
  const f = branchScope(actor, q.branchId);
  const today = businessDate(ctx().clock.now());
  const monthStart = `${today.slice(0, 7)}-01`;
  const perms = await permissionSet(actor);
  const [p, mtdRows, brokenPromises, facts] = await Promise.all([
    portfolio(actor, q),
    MfCollection().find({ ...f, counted: true, businessDate: { $gte: monthStart, $lte: today } }, { amountPoisha: 1, businessDate: 1 }).lean() as unknown as Promise<Amt[]>,
    MfPromise().countDocuments({ ...f, status: 'broken' }),
    activeLoanFacts(f),
  ]);
  const todayRows = mtdRows.filter((r) => r.businessDate === today);
  const [conflicts, pinsWaiting] = await Promise.all([MfCollection().countDocuments({ ...f, status: 'conflict' }), MfPinProposal().countDocuments({ ...f, status: 'pending' })]);
  const due = dueByDate(facts, monthStart, today);
  const dueToday = due.get(today) ?? { count: 0, amountPoisha: 0 };

  const pay = await MfCustomer().aggregate([{ $match: { $and: [await customerScope(actor), f] } }, { $group: { _id: '$payState', n: { $sum: 1 } } }]);
  const payStates: Record<string, number> = { bad: 0, missedMany: 0, missedOne: 0, dueToday: 0, onTrack: 0, paidOff: 0 };
  for (const r of pay) if (r._id in payStates) payStates[r._id as string] = r.n as number;

  const [dueTodayPromises, keptRecent] = await Promise.all([
    MfPromise().countDocuments({ ...f, status: 'open', promisedDate: today }),
    MfPromise().find({ ...f, status: 'kept', closedAt: { $gte: new Date(ctx().clock.now().getTime() - 48 * 3600_000) } }, { closedAt: 1 }).lean(),
  ]);
  const keptToday = keptRecent.filter((r) => r.closedAt && businessDate(r.closedAt as Date) === today).length;

  const out: Record<string, unknown> = {
    date: today,
    collections: { todayPoisha: sum(todayRows), count: todayRows.length, link: `/mf/collections?from=${today}&to=${today}` },
    portfolio: { outstandingPoisha: p.totals.outstandingPoisha, loans: p.totals.loans, link: '/mf/loans' },
    promises: { brokenCount: brokenPromises, link: '/mf/promises?status=broken', dueToday: dueTodayPromises, keptToday, brokenOpen: brokenPromises },
    pinsWaiting,
    conflicts,
    dueToday,
    collectionRate: { today: rate(sum(todayRows), dueToday.amountPoisha), monthToDate: rate(sum(mtdRows), dueSum(due).amountPoisha) },
    payStates,
  };
  if (perms.has('mf.attendance.view')) out.attendance = summarise(await allDays(actor, { date: today, ...(q.branchId ? { branchId: q.branchId } : {}) }));
  const pending: Record<string, number> = {};
  if (perms.has('mf.attendance.manage')) pending.leave = await MfLeave().countDocuments({ ...(q.branchId ? { branchId: q.branchId } : hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds } }), status: 'pending' });
  if (perms.has('mf.inbox.view')) {
    const now = ctx().clock.now();
    pending.inbox = await MfInboxItem().countDocuments({ $and: [inboxScope(actor), ...(q.branchId ? [{ branchId: q.branchId }] : []), { $or: [{ status: 'open' }, { status: 'snoozed', snoozedUntil: { $lte: now } }] }] });
  }
  if (perms.has('mf.pin.approve')) pending.pins = pinsWaiting;
  if (perms.has('mf.collection.view')) pending.conflicts = conflicts;
  out.pending = pending;
  if (perms.has('mf.location.view')) out.trackingIssues = (await trackingStatus(actor, q.branchId)).items.filter((i) => i.issues.length > 0).length;
  return out;
}

const monthRange = (month: string) => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) throw new AppError('VALIDATION_FAILED', { details: { month: 'YYYY-MM' } });
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
};

/** One staff member's day: every counted receipt in order, with the total (FR-MF-203). */
export async function collectionSheet(actor: MfActor, q: { userId?: string; date?: string }) {
  const userId = q.userId ?? actor.id;
  const date = q.date ?? businessDate(ctx().clock.now());
  const u = await MfUser().findById(userId).lean();
  if (!u || (!hasAllBranches(actor.role) && !(u.branchIds ?? []).some((b: string) => actor.branchIds.includes(b)))) throw new AppError('NOT_FOUND');
  const rows = (await MfCollection().find({ collectorId: userId, businessDate: date, counted: true }).sort({ recordedAt: 1 }).lean()) as unknown as (Amt & { receiptNo?: string; customerId?: string; loanId?: string; recordedAt?: Date })[];
  return { userId, date, rows: rows.map((r) => ({ receiptNo: r.receiptNo ?? null, customerId: r.customerId, loanId: r.loanId, method: r.method, amountPoisha: r.amountPoisha ?? 0, recordedAt: r.recordedAt ? r.recordedAt.toISOString() : null })), totals: { count: rows.length, totalPoisha: sum(rows) } };
}

/** Promise fulfilment of a month: kept / partly kept / broken / resolved counts, the money promised against paid, and per staff member (FR-MF-205, FR-MF-125). */
export async function promisesReport(actor: MfActor, q: { month?: string; branchId?: string }) {
  const { from, to } = monthRange(q.month ?? '');
  const rows = (await MfPromise().find({ ...branchScope(actor, q.branchId), promisedDate: { $gte: from, $lte: to }, status: { $nin: ['cancelled', 'superseded'] } }, { status: 1, promisedAmountPoisha: 1, paidTowardPoisha: 1, userId: 1, followUpId: 1 }).lean()) as unknown as { status: string; promisedAmountPoisha?: number; paidTowardPoisha?: number; userId?: string; followUpId?: string | null }[];
  const by = new Map<string, { count: number; promisedPoisha: number; paidPoisha: number }>();
  for (const r of rows) { const v = by.get(r.status) ?? { count: 0, promisedPoisha: 0, paidPoisha: 0 }; v.count += 1; v.promisedPoisha += r.promisedAmountPoisha ?? 0; v.paidPoisha += r.paidTowardPoisha ?? 0; by.set(r.status, v); }
  const judged = rows.filter((r) => ['kept', 'partially_kept', 'broken'].includes(r.status));
  const staff = new Map<string, { made: number; kept: number; partiallyKept: number; broken: number; resolved: number; promisedPoisha: number; paidPoisha: number }>();
  for (const r of rows) {
    const v = staff.get(r.userId ?? '') ?? { made: 0, kept: 0, partiallyKept: 0, broken: 0, resolved: 0, promisedPoisha: 0, paidPoisha: 0 };
    v.made += 1; v.promisedPoisha += r.promisedAmountPoisha ?? 0; v.paidPoisha += r.paidTowardPoisha ?? 0;
    if (r.status === 'kept') v.kept += 1; else if (r.status === 'partially_kept') v.partiallyKept += 1; else if (r.status === 'broken') v.broken += 1; else if (r.status === 'resolved') v.resolved += 1;
    staff.set(r.userId ?? '', v);
  }
  const users = await MfUser().find({ _id: { $in: [...staff.keys()].filter(Boolean) } }, { name: 1, employeeCode: 1 }).lean();
  const U = new Map(users.map((u) => [String(u._id), u]));
  return {
    month: q.month, rows: [...by.entries()].map(([status, v]) => ({ status, ...v })),
    totals: { count: rows.length, promisedPoisha: rows.reduce((s, r) => s + (r.promisedAmountPoisha ?? 0), 0), paidPoisha: rows.reduce((s, r) => s + (r.paidTowardPoisha ?? 0), 0) },
    keptRatePct: judged.length ? Math.round((judged.filter((r) => r.status === 'kept').length / judged.length) * 1000) / 10 : null,
    brokenWithoutFollowUp: rows.filter((r) => ['broken', 'partially_kept'].includes(r.status) && !r.followUpId).length,
    byStaff: [...staff.entries()].map(([id, v]) => ({ staff: { id, name: { bn: (U.get(id)?.name as { bn?: string } | undefined)?.bn ?? '', ...((U.get(id)?.name as { en?: string } | undefined)?.en ? { en: (U.get(id)!.name as { en: string }).en } : {}) }, employeeCode: (U.get(id)?.employeeCode as string | undefined) ?? '' }, ...v })).sort((x, y) => y.made - x.made),
  };
}

/** Per staff member of a month: receipts and money collected, promises made (FR-MF-204). */
export async function staffPerformance(actor: MfActor, q: { month?: string; branchId?: string }) {
  const { from, to } = monthRange(q.month ?? '');
  const f = branchScope(actor, q.branchId);
  const [cols, proms] = await Promise.all([
    MfCollection().find({ ...f, counted: true, businessDate: { $gte: from, $lte: to } }, { amountPoisha: 1, collectorId: 1 }).lean() as unknown as Promise<Amt[]>,
    MfPromise().find({ ...f, promisedDate: { $gte: from, $lte: to } }, { userId: 1 }).lean() as unknown as Promise<{ userId?: string }[]>,
  ]);
  const by = new Map<string, { receipts: number; collectedPoisha: number; promises: number }>();
  const at = (k: string) => by.get(k) ?? { receipts: 0, collectedPoisha: 0, promises: 0 };
  for (const c of cols) { const v = at(c.collectorId ?? ''); v.receipts += 1; v.collectedPoisha += c.amountPoisha ?? 0; by.set(c.collectorId ?? '', v); }
  for (const p of proms) { const v = at(p.userId ?? ''); v.promises += 1; by.set(p.userId ?? '', v); }
  const users = await MfUser().find({ _id: { $in: [...by.keys()] } }).lean();
  const rows = [...by.entries()].map(([userId, v]) => ({ userId, name: users.find((u) => String(u._id) === userId)?.name ?? null, ...v })).sort((a, b) => b.collectedPoisha - a.collectedPoisha);
  return { month: q.month, rows, totals: { receipts: cols.length, collectedPoisha: sum(cols) } };
}

const BUCKETS = [{ key: 'current', max: 0 }, { key: 'd1_7', max: 7 }, { key: 'd8_30', max: 30 }, { key: 'd31_90', max: 90 }, { key: 'd90_plus', max: Infinity }];

/** FR-MF-201: active loans by days overdue; the outstanding of all buckets equals the portfolio total for the same filter. */
export async function ageing(actor: MfActor, q: { branchId?: string }) {
  const loans = await MfLoan().find({ ...branchScope(actor, q.branchId), status: 'active' });
  const out = BUCKETS.map((b) => ({ key: b.key, loans: 0, outstandingPoisha: 0, arrearsPoisha: 0 }));
  for (const l of loans) {
    const v = (await loanView(l)).derived;
    const i = BUCKETS.findIndex((b) => v.daysOverdue <= b.max);
    const row = out[i === -1 ? out.length - 1 : i]!;
    row.loans += 1; row.outstandingPoisha += v.outstandingPoisha; row.arrearsPoisha += v.arrearsPoisha;
  }
  return { rows: out, totals: { loans: loans.length, outstandingPoisha: out.reduce((x, r) => x + r.outstandingPoisha, 0), arrearsPoisha: out.reduce((x, r) => x + r.arrearsPoisha, 0) } };
}

/** FR-MF-205: my own month: collected, visits, promises made and kept, present and late days. */
export async function myMonth(actor: MfActor, q: { month?: string }) {
  const { from, to } = monthRange(q.month ?? '');
  const [cols, visits, proms, days] = await Promise.all([
    MfCollection().find({ collectorId: actor.id, counted: true, businessDate: { $gte: from, $lte: to } }, { amountPoisha: 1 }).lean() as unknown as Promise<Amt[]>,
    MfVisit().countDocuments({ userId: actor.id, businessDate: { $gte: from, $lte: to } }),
    (MfPromise().find({ userId: actor.id, promisedDate: { $gte: from, $lte: to } }, { status: 1 }).lean() as unknown as Promise<{ status: string }[]>),
    myAttendanceMonth(actor, q.month!).then((m) => m.items as { status: string; late?: boolean }[]),
  ]);
  const row = {
    receipts: cols.length, collectedPoisha: sum(cols), visits, promises: proms.length, promisesKept: proms.filter((x) => x.status === 'kept').length,
    presentDays: days.filter((d) => ['present', 'late', 'half_day'].includes(d.status)).length, lateDays: days.filter((d) => d.late).length,
  };
  return { month: q.month, rows: [row], totals: row };
}
