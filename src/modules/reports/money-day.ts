import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError } from '../../core/errors/index.js';
import { businessDate } from '../../core/time/index.js';
import { branchQuery, canSeeBranch, type AuthUser } from '../../core/security/types.js';
import { getUsers } from '../users/index.js';
import { listBranches } from '../branches/index.js';
import { erpFieldPayments, scopeFilter as customerScope } from '../customers/index.js';
import { collectionRows } from '../collections/index.js';
import { validRange } from './domain/period.js';
import { reconcileDay } from './domain/reconcile.js';
import { emptyBuckets, moneyDay as group, sumBuckets } from './domain/money-day.js';
import { branchInScope } from './trends.js';

export const moneyDayQuery = z.object({ branchId: z.string().max(64).optional(), date: z.string().max(10) });

/**
 * D3 (1.90.0, FR-REP-013): one row per branch in scope for a business date, with a row per collector inside: what was
 * collected, what does not count, what a deposit has taken, and where each counted collection stands with the ERP.
 * Beside it, per branch, what the ERP reported for the day (cached, with erpFetchedAt) and whether the two agree (the
 * same comparison as /reports/reconciliation). The field figures and the ERP figures are never added together.
 */
export async function moneyDayReport(user: AuthUser, q: z.infer<typeof moneyDayQuery>) {
  const today = businessDate(ctx().clock.now());
  if (!validRange(q.date, q.date, today, 0)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'date', message: 'today or earlier (YYYY-MM-DD)' }] });
  const asked = branchInScope(user, q.branchId);
  const rows = await collectionRows(user, asked, q.date, q.date);
  const grouped = group(rows);
  const branches = (await listBranches()).filter((b) => (asked ? b.id === asked : canSeeBranch(user, b.id)) && (b.kind !== 'warehouse' || grouped.has(b.id)));
  const names = await getUsers([...new Set(rows.map((r) => r.collectorId))]);
  const scope = await customerScope(user);
  const out = [];
  for (const b of branches) {
    const g = grouped.get(b.id);
    const erp = await erpFieldPayments({ ...scope, ...branchQuery(user, b.id) }, q.date);
    if (!g && !erp.length && !asked) continue;
    const fos = rows.filter((r) => r.branchId === b.id);
    const rec = reconcileDay(fos, erp);
    const fetched = erp.map((p) => p.erpFetchedAt.getTime());
    out.push({
      branch: { id: b.id, code: b.code, name: b.name },
      ...(g?.buckets ?? emptyBuckets()),
      erpReported: { poisha: rec.totals.erpPoisha, count: rec.totals.erpCount, erpFetchedAt: fetched.length ? new Date(Math.min(...fetched)).toISOString() : null },
      balanced: rec.balanced,
      mismatchCount: rec.mismatches.length,
      collectors: [...(g?.collectors ?? new Map())].map(([id, c]) => {
        const u = names.get(id);
        return { collectorId: id, name: u ? u.name.en || u.name.bn : '', ...c };
      }).sort((a, z2) => z2.collected.cashPoisha + z2.collected.nonCashPoisha - (a.collected.cashPoisha + a.collected.nonCashPoisha)),
    });
  }
  return { date: q.date, generatedAt: ctx().clock.now().toISOString(), branches: out, totals: sumBuckets(out.map((b) => b)) };
}
