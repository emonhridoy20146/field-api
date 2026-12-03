import type { LeanDoc } from '../../core/db/index.js';
import type { I18n } from '../../core/module/types.js';
import { branchQuery, type AuthUser } from '../../core/security/types.js';
import { branchCodesOf, getUsers } from '../users/index.js';
import { getCustomerRefs } from '../customers/index.js';
import { PromiseModel } from './models/promise.model.js';
import { BAD_ENDINGS } from './domain/cycle.js';
import { breakCounts, readScope } from './service.js';

type Lean = LeanDoc;
const MAX_GROUPS = 500;

export interface BrokenPromiseQuery {
  branchId?: string | undefined;
  from: string;
  to: string;
  groupBy: 'customer' | 'staff';
}

interface Group {
  key: string;
  broken: number;
  partiallyKept: number;
  promisedPoisha: number;
  paidTowardsPoisha: number;
  lastPromisedDate: string;
  lastPromiseId: string;
  others: Map<string, number>;
}

const staffRef = (id: string, users: Map<string, { name: I18n }>, codes: Map<string, string | null>) => ({ id, name: users.get(id)?.name ?? { bn: '', en: '' }, branchCode: codes.get(id) ?? null });

/**
 * 1.62.0 (FR-PRM-008): broken and partly kept promises whose promised date is in [from, to], grouped by customer
 * (who keeps breaking, and with whom) or by staff (whose customers break). Promised and paid-towards sums are what
 * the promises said and what the ERP had counted when they were judged; neither is a balance (CLAUDE.md §2.1).
 */
export async function brokenPromiseReport(user: AuthUser, q: BrokenPromiseQuery) {
  const rows = (await PromiseModel.find({ ...readScope(user), ...(q.branchId ? branchQuery(user, q.branchId) : {}), promisedDate: { $gte: q.from, $lte: q.to }, status: { $in: [...BAD_ENDINGS] } })
    .select({ customerId: 1, ownerId: 1, status: 1, promisedDate: 1, promisedAmountPoisha: 1, paidTowardsPoisha: 1 })
    .sort({ promisedDate: 1, _id: 1 })
    .lean()) as Lean[];
  const byCustomer = q.groupBy === 'customer';
  const groups = new Map<string, Group>();
  for (const p of rows) {
    const key = byCustomer ? (p.customerId as string) : (p.ownerId as string);
    const other = byCustomer ? (p.ownerId as string) : (p.customerId as string);
    const g = groups.get(key) ?? { key, broken: 0, partiallyKept: 0, promisedPoisha: 0, paidTowardsPoisha: 0, lastPromisedDate: '', lastPromiseId: '', others: new Map() };
    if (p.status === 'broken') g.broken++;
    else g.partiallyKept++;
    g.promisedPoisha += (p.promisedAmountPoisha as number) ?? 0;
    g.paidTowardsPoisha += (p.paidTowardsPoisha as number) ?? 0;
    // Rows come oldest first, so the last one seen is the latest.
    g.lastPromisedDate = p.promisedDate as string;
    g.lastPromiseId = p._id.toHexString();
    g.others.set(other, (g.others.get(other) ?? 0) + 1);
    groups.set(key, g);
  }
  const all = [...groups.values()].sort((a, b) => b.broken + b.partiallyKept - (a.broken + a.partiallyKept) || b.lastPromisedDate.localeCompare(a.lastPromisedDate) || a.key.localeCompare(b.key));
  const top = all.slice(0, MAX_GROUPS);

  const customerIds = byCustomer ? top.map((g) => g.key) : top.flatMap((g) => [...g.others.keys()]);
  const staffIds = byCustomer ? top.flatMap((g) => [...g.others.keys()]) : top.map((g) => g.key);
  const [refs, breaks, users, codes] = await Promise.all([getCustomerRefs(customerIds), breakCounts(customerIds), getUsers(staffIds), branchCodesOf(staffIds)]);
  const customerRef = (id: string) => ({ id, name: refs.get(id)?.name ?? { bn: '', en: '' }, code: refs.get(id)?.code ?? '', breakCount: breaks.get(id) ?? 0 });
  const common = (g: Group) => ({ broken: g.broken, partiallyKept: g.partiallyKept, promisedPoisha: g.promisedPoisha, paidTowardsPoisha: g.paidTowardsPoisha, lastPromisedDate: g.lastPromisedDate, lastPromiseId: g.lastPromiseId });
  const items = top.map((g) =>
    byCustomer
      ? { customer: customerRef(g.key), ...common(g), staff: [...g.others].map(([id, count]) => ({ ...staffRef(id, users, codes), count })).sort((a, b) => b.count - a.count) }
      : { staff: staffRef(g.key, users, codes), ...common(g), customers: g.others.size, repeatCustomers: [...g.others.values()].filter((n) => n > 1).length },
  );
  return {
    from: q.from,
    to: q.to,
    groupBy: q.groupBy,
    totals: { broken: rows.filter((r) => r.status === 'broken').length, partiallyKept: rows.filter((r) => r.status !== 'broken').length, customers: new Set(rows.map((r) => r.customerId)).size, staff: new Set(rows.map((r) => r.ownerId)).size },
    items,
    truncated: all.length > MAX_GROUPS,
  };
}
