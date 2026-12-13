/**
 * D3 (1.90.0, FR-REP-013): where the money of one business date is now, as the field system sees it. Pure, no I/O.
 * Counted / not counted follows the one rule of the collections module (#136): a row comes with `notCounted` set.
 * Nothing here is an ERP balance; the ERP figures are reported beside these, never added to them.
 */

export interface MoneyRow {
  collectorId: string;
  branchId: string;
  amountPoisha: number;
  method: string;
  status: string;
  depositId: string | null;
  notCounted: string | null;
}

export interface Amount {
  poisha: number;
  count: number;
}

export interface MoneyBuckets {
  collected: { cashPoisha: number; nonCashPoisha: number; count: number };
  notCounted: Amount;
  handedIn: Amount;
  notHandedIn: Amount;
  erp: { posted: Amount; waiting: Amount; problem: Amount };
}

const POSTED = ['posted', 'resolved_posted'];
const WAITING = ['received', 'posting'];
const PROBLEM = ['conflict', 'posting_failed'];

export function emptyBuckets(): MoneyBuckets {
  const z = (): Amount => ({ poisha: 0, count: 0 });
  return { collected: { cashPoisha: 0, nonCashPoisha: 0, count: 0 }, notCounted: z(), handedIn: z(), notHandedIn: z(), erp: { posted: z(), waiting: z(), problem: z() } };
}

const add = (a: Amount, poisha: number) => {
  a.poisha += poisha;
  a.count++;
};

/** Adds one collection to the buckets. Every counted row is in exactly one of handedIn / notHandedIn and one ERP state. */
export function addRow(b: MoneyBuckets, r: MoneyRow): void {
  if (r.notCounted) return add(b.notCounted, r.amountPoisha);
  if (r.method === 'cash') b.collected.cashPoisha += r.amountPoisha;
  else b.collected.nonCashPoisha += r.amountPoisha;
  b.collected.count++;
  add(r.depositId ? b.handedIn : b.notHandedIn, r.amountPoisha);
  if (POSTED.includes(r.status)) add(b.erp.posted, r.amountPoisha);
  else if (PROBLEM.includes(r.status)) add(b.erp.problem, r.amountPoisha);
  else if (WAITING.includes(r.status)) add(b.erp.waiting, r.amountPoisha);
}

/** Rows grouped by branch, and inside each branch by collector. */
export function moneyDay(rows: MoneyRow[]): Map<string, { buckets: MoneyBuckets; collectors: Map<string, MoneyBuckets> }> {
  const out = new Map<string, { buckets: MoneyBuckets; collectors: Map<string, MoneyBuckets> }>();
  for (const r of rows) {
    let br = out.get(r.branchId);
    if (!br) out.set(r.branchId, (br = { buckets: emptyBuckets(), collectors: new Map() }));
    let col = br.collectors.get(r.collectorId);
    if (!col) br.collectors.set(r.collectorId, (col = emptyBuckets()));
    addRow(br.buckets, r);
    addRow(col, r);
  }
  return out;
}

/** Sum of several buckets (report totals). */
export function sumBuckets(list: MoneyBuckets[]): MoneyBuckets {
  const t = emptyBuckets();
  const plus = (a: Amount, b: Amount) => {
    a.poisha += b.poisha;
    a.count += b.count;
  };
  for (const b of list) {
    t.collected.cashPoisha += b.collected.cashPoisha;
    t.collected.nonCashPoisha += b.collected.nonCashPoisha;
    t.collected.count += b.collected.count;
    plus(t.notCounted, b.notCounted);
    plus(t.handedIn, b.handedIn);
    plus(t.notHandedIn, b.notHandedIn);
    plus(t.erp.posted, b.erp.posted);
    plus(t.erp.waiting, b.erp.waiting);
    plus(t.erp.problem, b.erp.problem);
  }
  return t;
}
