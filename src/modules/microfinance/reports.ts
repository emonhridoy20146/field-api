import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import type { MfActor } from './auth.js';
import { month as myAttendanceMonth } from './attendance.js';
import { MfBranch, MfCollection, MfLoan, MfPinProposal, MfPromise, MfUser, MfVisit } from './models.js';
import { loanView } from './loan-view.js';
import { hasAllBranches } from './rbac.js';

/** FR-MF-200…208. Branch scope only (reports are office numbers); money is poisha integers; everything is counted from the same rows the lists show. */
const branchScope = (actor: MfActor, branchId?: string): Record<string, unknown> => {
  if (branchId) {
    if (!hasAllBranches(actor.role) && !actor.branchIds.includes(branchId)) throw new AppError('NOT_FOUND');
    return { branchId };
  }
  return hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds } };
};
type Amt = { amountPoisha?: number; businessDate?: string; collectorId?: string; method?: string };
const sum = (rows: Amt[]) => rows.reduce((s, r) => s + (r.amountPoisha ?? 0), 0);

/** Outstanding of every active loan in scope, by branch; the total equals the sum of the loans list for the same filter (FR-MF-201). */
export async function portfolio(actor: MfActor, q: { branchId?: string }) {
  const f = { ...branchScope(actor, q.branchId), status: 'active' };
  const loans = await MfLoan().find(f, { branchId: 1, outstandingPoisha: 1, principalPoisha: 1 }).lean();
  const by = new Map<string, { loans: number; outstandingPoisha: number; principalPoisha: number }>();
  for (const l of loans) {
    const k = String(l.branchId);
    const r = by.get(k) ?? { loans: 0, outstandingPoisha: 0, principalPoisha: 0 };
    r.loans += 1; r.outstandingPoisha += l.outstandingPoisha ?? 0; r.principalPoisha += l.principalPoisha ?? 0;
    by.set(k, r);
  }
  const bs = await MfBranch().find({ _id: { $in: [...by.keys()] } }).lean();
  const branches = [...by.entries()].map(([id, v]) => ({ branchId: id, name: bs.find((b) => String(b._id) === id)?.name ?? null, ...v }));
  return {
    totals: { loans: loans.length, outstandingPoisha: loans.reduce((s, l) => s + (l.outstandingPoisha ?? 0), 0), principalPoisha: loans.reduce((s, l) => s + (l.principalPoisha ?? 0), 0) },
    branches,
    rows: branches,
  };
}

/** Counted collections of a date range, grouped by day, staff or method. */
export async function collectionsReport(actor: MfActor, q: { from?: string; to?: string; branchId?: string; groupBy?: string }) {
  const to = q.to ?? businessDate(ctx().clock.now());
  const from = q.from ?? to;
  if (from > to) throw new AppError('VALIDATION_FAILED', { details: { from: 'after to' } });
  const groupBy = q.groupBy ?? 'day';
  if (!['day', 'staff', 'method'].includes(groupBy)) throw new AppError('VALIDATION_FAILED', { details: { groupBy: 'day | staff | method' } });
  const rows = await MfCollection().find({ ...branchScope(actor, q.branchId), counted: true, businessDate: { $gte: from, $lte: to } }, { amountPoisha: 1, businessDate: 1, collectorId: 1, method: 1 }).lean() as unknown as Amt[];
  const key = (r: Amt) => (groupBy === 'day' ? r.businessDate : groupBy === 'staff' ? r.collectorId : r.method) ?? '';
  const g = new Map<string, { count: number; totalPoisha: number }>();
  for (const r of rows) { const k = key(r); const v = g.get(k) ?? { count: 0, totalPoisha: 0 }; v.count += 1; v.totalPoisha += r.amountPoisha ?? 0; g.set(k, v); }
  const names = groupBy === 'staff' ? new Map((await MfUser().find({ _id: { $in: [...g.keys()] } }).lean()).map((u) => [String(u._id), u.name])) : new Map();
  const items = [...g.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ key: k, ...(groupBy === 'staff' ? { name: names.get(k) ?? null } : {}), ...v }));
  return { from, to, groupBy, totals: { count: rows.length, totalPoisha: sum(rows) }, items, rows: items };
}

/** Today's numbers; each links to the list it is counted from (FR-MF-200). */
export async function overview(actor: MfActor, q: { branchId?: string }) {
  const f = branchScope(actor, q.branchId);
  const today = businessDate(ctx().clock.now());
  const [p, todayRows, brokenPromises] = await Promise.all([
    portfolio(actor, q),
    MfCollection().find({ ...f, counted: true, businessDate: today }, { amountPoisha: 1 }).lean() as unknown as Promise<Amt[]>,
    MfPromise().countDocuments({ ...f, status: 'broken' }),
  ]);
  const [conflicts, pinsWaiting] = await Promise.all([MfCollection().countDocuments({ ...f, status: 'conflict' }), MfPinProposal().countDocuments({ ...f, status: 'pending' })]);
  return {
    date: today,
    collections: { todayPoisha: sum(todayRows), count: todayRows.length, link: `/mf/collections?from=${today}&to=${today}` },
    portfolio: { outstandingPoisha: p.totals.outstandingPoisha, loans: p.totals.loans, link: '/mf/loans' },
    promises: { brokenCount: brokenPromises, link: '/mf/promises?status=broken' },
    pinsWaiting,
    conflicts,
  };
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
