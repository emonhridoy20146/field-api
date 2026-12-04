import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import type { MfActor } from './auth.js';
import { MfBranch, MfCollection, MfLoan, MfPinProposal, MfPromise, MfUser } from './models.js';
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
  const branches = await MfBranch().find({ _id: { $in: [...by.keys()] } }).lean();
  return {
    totals: { loans: loans.length, outstandingPoisha: loans.reduce((s, l) => s + (l.outstandingPoisha ?? 0), 0), principalPoisha: loans.reduce((s, l) => s + (l.principalPoisha ?? 0), 0) },
    branches: [...by.entries()].map(([id, v]) => ({ branchId: id, name: branches.find((b) => String(b._id) === id)?.name ?? null, ...v })),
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
  return { from, to, groupBy, totals: { count: rows.length, totalPoisha: sum(rows) }, items: [...g.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ key: k, ...(groupBy === 'staff' ? { name: names.get(k) ?? null } : {}), ...v })) };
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
