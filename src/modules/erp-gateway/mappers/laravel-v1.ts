/**
 * Howlader ERP field integration API v1 (`/api/field/v1`) → internal types.
 * THE ONLY PLACE (besides test/fixtures/erp and mock-erp/) that knows Laravel field names (CLAUDE.md §2.2).
 * Shapes verified against the ERP code and a copy of its data (docs/erp-findings.md, erp-integration-spec v2).
 *
 * Key decisions (ADR-033):
 * - One FOS plan = one ERP invoice (`sales_invoices`, sale_type installment|credit; since 1.44.0 also cash, ADR-057). erpPlanId is the
 *   invoice id because the ERP records payments against invoices.
 * - Schedule line amount = due + late fee; paid comes from the ERP; zero lines are "rolled" (moved forward).
 * - Returned/cancelled invoices are not collectable (status closed/cancelled).
 * - Payments removed in the ERP (hard delete + audit log) come back as `reversed`.
 */
import { z } from 'zod';
import { decimalToPoisha, poishaToDecimal } from '../../../core/money/index.js';
import type {
  ConflictCode,
  CustomerPage,
  ErpChangeEvent,
  ErpChangePage,
  ErpBranch,
  ErpCustomer,
  ErpEmployee,
  ErpGuarantor,
  ErpLinePayment,
  ErpPayment,
  ErpPlan,
  ErpPlanFrequency,
  ErpPlanStatus,
  ErpRisk,
  ErpScheduleLine,
  PostPaymentInput,
  PostPaymentResult,
} from '../types.js';

const money = z.union([z.string(), z.number()]).nullable().optional(); // decimal string "1250.00"
const id = z.union([z.string(), z.number()]).transform(String);
const optId = id.nullable().optional();
const coord = z.union([z.string(), z.number()]).nullable().optional();
const str = z.string().nullable().optional();

// ---------------- reference data ----------------

const lvBranch = z.object({
  id,
  code: z.string(),
  name: z.string(),
  type: str,
  address: str,
  phone: str,
  manager_name: str,
  is_active: z.boolean().optional().default(true),
  updated_at: str,
  // Not in the ERP today (findings §2.1); read if a later API version adds them.
  name_bn: str,
  district: str,
  latitude: coord,
  longitude: coord,
});

const toNum = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const poisha = (v: string | number | null | undefined): number => decimalToPoisha(v ?? 0);

export function mapBranch(raw: unknown): ErpBranch {
  const b = lvBranch.parse(raw);
  return {
    erpBranchId: b.id,
    code: b.code.trim(),
    name: { en: b.name, bn: b.name_bn ?? b.name },
    district: b.district ?? '',
    address: b.address ?? '',
    lat: toNum(b.latitude),
    lng: toNum(b.longitude),
    active: b.is_active,
    updatedAt: b.updated_at ?? null,
    kind: b.type === 'warehouse' ? 'warehouse' : 'branch',
  };
}

const lvEmployee = z.object({
  id,
  employee_code: str,
  name: str,
  phone: str,
  user_id: optId,
  branch_ids: z.array(id).optional().default([]),
  is_active: z.boolean().optional().default(true),
  updated_at: str,
});

export function mapEmployee(raw: unknown): ErpEmployee {
  const e = lvEmployee.parse(raw);
  return {
    erpEmployeeId: e.id,
    code: e.employee_code ?? e.id,
    name: (e.name ?? '').trim(),
    phone: normalizePhones([e.phone])[0] ?? null,
    erpBranchIds: e.branch_ids,
    active: e.is_active,
  };
}

// ---------------- phones (findings §2.2: 4 % are free text) ----------------

const BD_MOBILE = /^01[3-9]\d{8}$/;

function normalizeMobile(digits: string): string | null {
  let d = digits;
  if (d.length === 13 && d.startsWith('880')) d = d.slice(2);
  else if (d.length === 12 && d.startsWith('88')) d = d.slice(2);
  else if (d.length === 10 && /^1[3-9]/.test(d)) d = `0${d}`;
  return BD_MOBILE.test(d) ? d : null;
}

/**
 * Every Bangladeshi mobile number found in the ERP phone fields, as `01XXXXXXXXX`, de-duplicated.
 * Handles "a, b", "a / b", "+880…", numbers split by a space or dash, and "01711111111, 22222222"
 * (second number sharing the operator prefix). If nothing valid is found the raw text is kept so
 * staff still see what the office typed.
 */
export function normalizePhones(values: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const raw: string[] = [];
  for (const v of values) {
    const text = (v ?? '').trim();
    if (!text) continue;
    raw.push(text);
    const tokens = text.match(/\d+/g) ?? [];
    let prev: string | null = null;
    for (let i = 0; i < tokens.length; i++) {
      let found = normalizeMobile(tokens[i]!);
      let joined = tokens[i]!;
      for (let j = i + 1; !found && j < tokens.length && joined.length < 13; j++) {
        joined += tokens[j]!;
        found = normalizeMobile(joined);
        if (found) i = j;
      }
      if (!found && prev && tokens[i]!.length === 8) found = normalizeMobile(prev.slice(0, 3) + tokens[i]!);
      if (found) {
        if (!out.includes(found)) out.push(found);
        prev = found;
      }
    }
  }
  if (out.length) return out;
  return raw.filter((r) => /\d/.test(r)).slice(0, 2);
}

// ---------------- customers ----------------

const lvGuarantor = z.object({
  customer_id: optId,
  name: str,
  phones: z
    .array(z.union([z.string(), z.number()]).transform(String))
    .nullable()
    .optional(),
  address: str,
});

const lvLinePayment = z.object({
  payment_id: id,
  payment_number: str,
  payment_date: str,
  amount: money,
});

const lvLine = z.object({
  id: optId,
  installment_no: z.number().int(),
  due_date: z.string(),
  due_amount: money,
  paid_amount: money,
  late_fee_amount: money,
  remaining_amount: money,
  status: str,
  // 1.14.0 (additive in the ERP field API): which payments paid this line, and write-offs on it.
  written_off: money,
  payments: z.array(lvLinePayment).nullable().optional(),
});

const lvInstallmentPlan = z.object({
  id,
  status: str,
  total_amount: money,
  down_payment: money,
  financed_amount: money,
  remaining_amount: money,
  frequency: str,
  custom_days: z.number().int().nullable().optional(),
  installment_count: z.number().int().nullable().optional(),
  penalty_enabled: z.boolean().optional(),
  penalty_rate: z.union([z.string(), z.number()]).transform(String).nullable().optional(),
  schedules: z.array(lvLine).optional().default([]),
});

const lvItem = z.object({
  line_id: optId,
  product_id: optId,
  name: str,
  model_number: str,
  qty: z.union([z.number(), z.string()]).optional(),
  unit_price: money,
  discount_amount: money,
  service_charge: money,
  line_total: money,
  serials: z.array(z.string()).optional().default([]),
});

const lvInvoice = z.object({
  id,
  invoice_number: str,
  invoice_date: str,
  branch_id: optId,
  sale_type: z.string(),
  status: z.string(),
  payment_status: str,
  collectable: z.boolean().optional(),
  subtotal: money,
  tax_total: money,
  grand_total: money,
  discount_total: money,
  amount_paid: money,
  amount_due: money,
  written_off: money,
  settlement_discount: money,
  refunded: money,
  credit_due_date: str,
  items: z.array(lvItem).optional().default([]),
  guarantor: lvGuarantor.nullable().optional(),
  installment_plan: lvInstallmentPlan.nullable().optional(),
  updated_at: str,
});

const lvPayment = z.object({
  id,
  payment_number: str,
  customer_id: optId,
  sales_invoice_id: optId,
  payment_date: z.string(),
  amount: money,
  settlement_discount: money,
  payment_method: str,
  payment_method_id: optId,
  payment_method_name: str,
  payment_method_type: str,
  collector_employee_id: optId,
  collector_name: str,
  reference_no: str,
  is_advance: z.boolean().optional().default(false),
  source: str,
  idempotency_key: str,
  created_at: str,
});

const lvRemoved = z.object({
  id: optId,
  payment_number: str,
  payment_date: str,
  sales_invoice_id: optId,
  amount: money,
  removed_at: str,
  idempotency_key: str,
});

const lvRisk = z.object({
  grade: str,
  risk_level: str,
  classification: str,
  score: money,
  overdue_count: z.number().int().nullable().optional(),
  max_days_late: z.number().int().nullable().optional(),
  computed_at: str,
});

const lvCustomer = z.object({
  id,
  customer_code: str,
  name: z.string(),
  phone: str,
  phone_numbers: z
    .array(z.union([z.string(), z.number()]).transform(String))
    .nullable()
    .optional(),
  branch_id: optId,
  branch_source: str,
  address: str,
  detailed_address: str,
  location_instructions: str,
  latitude: coord,
  longitude: coord,
  is_active: z.boolean().optional().default(true),
  outstanding_balance: money,
  default_guarantor: lvGuarantor.nullable().optional(),
  risk: lvRisk.nullable().optional(),
  updated_at: str,
  changed_at: str,
  invoices: z.array(lvInvoice).optional().default([]),
  recent_payments: z.array(lvPayment).optional().default([]),
  removed_payments: z.array(lvRemoved).optional().default([]),
  // Not in the ERP (findings E-11, E-25); read if a later version adds them.
  name_bn: str,
  area_code: str,
});

type LvInvoice = z.infer<typeof lvInvoice>;
type LvGuarantor = z.infer<typeof lvGuarantor>;

const FREQUENCIES: ErpPlanFrequency[] = ['monthly', 'weekly', 'daily', 'custom'];

function mapGuarantor(g: LvGuarantor | null | undefined): ErpGuarantor | null {
  if (!g || !(g.name ?? '').trim()) return null;
  const phones = normalizePhones(g.phones ?? []);
  return { name: g.name!.trim(), phone: phones[0] ?? '', phones, address: g.address ?? null };
}

/** ERP invoice status `returned` (FR-CUS-023): the goods came back; FOS hides the invoice everywhere. */
const isReturned = (inv: LvInvoice) => inv.status.trim().toLowerCase() === 'returned';

function planStatus(inv: LvInvoice, duePoisha: number): ErpPlanStatus {
  const s = inv.status.toLowerCase();
  if (s === 'cancelled') return 'cancelled';
  if (s === 'returned' || s === 'draft') return 'closed';
  // 1.44.0 (ADR-057): a cash sale is never collected in the field. Paid → completed (shown, nothing due); a cash
  // invoice with money left is still closed here, so it never counts as due, overdue or collectable in FOS.
  if (inv.sale_type === 'cash') return duePoisha <= 0 ? 'completed' : 'closed';
  if (inv.sale_type !== 'installment' && inv.sale_type !== 'credit') return 'closed';
  if (duePoisha <= 0) return 'completed';
  if (inv.collectable === false) return 'closed';
  if ((inv.installment_plan?.status ?? '').toLowerCase() === 'defaulted') return 'defaulted';
  return 'active';
}

function productLabel(inv: LvInvoice): string {
  const parts = inv.items
    .map((i) => {
      const name = [i.name, i.model_number].filter((x) => !!x && x.trim()).join(' ');
      const qty = Number(i.qty ?? 1);
      return name ? (qty > 1 ? `${name} ×${qty}` : name) : '';
    })
    .filter(Boolean);
  return parts.join(', ') || inv.invoice_number || '';
}

function linePayment(p: z.infer<typeof lvLinePayment>): ErpLinePayment {
  return {
    erpPaymentId: p.payment_id,
    receiptNo: p.payment_number ?? null,
    date: (p.payment_date ?? '').slice(0, 10),
    amountPoisha: poisha(p.amount),
  };
}

/** Optional ERP money (1.14.0 fields): absent stays absent, so older ERP versions read as before. */
const optPoisha = (v: string | number | null | undefined): number | undefined =>
  v === null || v === undefined || v === '' ? undefined : poisha(v);

export function mapInvoice(inv: LvInvoice): ErpPlan {
  const due = poisha(inv.amount_due);
  const paid = poisha(inv.amount_paid);
  const writtenOff = poisha(inv.written_off);
  const plan = inv.installment_plan ?? null;
  const kind: ErpPlan['kind'] = inv.sale_type === 'credit' ? 'credit' : inv.sale_type === 'cash' ? 'cash' : 'installment';
  let schedule: ErpScheduleLine[];
  if (kind === 'cash') {
    // 1.44.0: a cash sale has no schedule: no due dates, so it can never be due, missed or overdue.
    schedule = [];
  } else if (plan) {
    schedule = [...plan.schedules]
      .sort((a, b) => a.installment_no - b.installment_no)
      .map((l) => {
        const dueAmt = poisha(l.due_amount);
        const fee = poisha(l.late_fee_amount);
        const linePaid = poisha(l.paid_amount);
        return {
          seq: l.installment_no,
          dueDate: l.due_date.slice(0, 10),
          amountPoisha: dueAmt + fee,
          paidPoisha: l.paid_amount === null || l.paid_amount === undefined ? null : linePaid,
          lateFeePoisha: fee,
          rolled: dueAmt === 0 && fee === 0 && linePaid === 0,
          ...(l.payments ? { payments: l.payments.map(linePayment).filter((x) => !!x.date) } : {}),
          ...(l.written_off != null ? { writtenOffPoisha: poisha(l.written_off) } : {}),
        };
      });
  } else {
    // Credit sale: one amount due on credit_due_date (findings §2.3). The ERP adds a write-off to amount_paid
    // (DebtWriteoffService; grand_total = amount_paid + amount_due in the real data), so it is already settled here.
    schedule = [
      {
        seq: 1,
        dueDate: (inv.credit_due_date ?? inv.invoice_date ?? '').slice(0, 10),
        amountPoisha: paid + due,
        paidPoisha: paid,
        lateFeePoisha: 0,
        rolled: false,
      },
    ].filter((l) => !!l.dueDate);
  }
  const dates = schedule.map((l) => l.dueDate).sort();
  const total = poisha(inv.grand_total);
  const down = plan ? poisha(plan.down_payment) : 0;
  const frequency = (plan?.frequency ?? null) as ErpPlanFrequency | null;
  return {
    erpPlanId: inv.id,
    product: productLabel(inv),
    saleDate: inv.invoice_date ? inv.invoice_date.slice(0, 10) : null,
    principalPoisha: plan ? poisha(plan.financed_amount) : total,
    downPaymentPoisha: down,
    totalPayablePoisha: total,
    installmentCount: plan ? (plan.installment_count ?? schedule.length) : kind === 'cash' ? 0 : 1,
    startDate: dates[0] ?? null,
    // No end-date column in the ERP: the last line's due date is the final due date (E-05).
    endDate: dates[dates.length - 1] ?? null,
    paidPoisha: paid,
    outstandingPoisha: due,
    status: planStatus(inv, due),
    schedule,
    kind,
    invoiceNo: inv.invoice_number ?? null,
    erpInstallmentPlanId: plan ? plan.id : null,
    erpBranchId: inv.branch_id ?? null,
    frequency: frequency && FREQUENCIES.includes(frequency) ? frequency : plan ? 'monthly' : null,
    customDays: plan?.custom_days ?? null,
    items: inv.items.map((i) => ({
      name: i.name ?? '',
      model: i.model_number ?? null,
      qty: Number(i.qty ?? 1) || 1,
      serials: i.serials,
      ...defined({
        unitPricePoisha: optPoisha(i.unit_price),
        discountPoisha: optPoisha(i.discount_amount),
        serviceChargePoisha: optPoisha(i.service_charge),
        lineTotalPoisha: optPoisha(i.line_total),
      }),
    })),
    guarantor: mapGuarantor(inv.guarantor),
    writtenOffPoisha: writtenOff,
    ...defined({
      financedPoisha: plan ? optPoisha(plan.financed_amount) : undefined,
      subtotalPoisha: optPoisha(inv.subtotal),
      discountPoisha: optPoisha(inv.discount_total),
      taxPoisha: optPoisha(inv.tax_total),
      settlementDiscountPoisha: optPoisha(inv.settlement_discount),
      refundedPoisha: optPoisha(inv.refunded),
    }),
    invoiceStatus: inv.status,
    paymentStatus: inv.payment_status ?? null,
    creditDueDate: kind === 'credit' ? (inv.credit_due_date ?? '').slice(0, 10) || null : null,
    ...(plan ? { penaltyEnabled: !!plan.penalty_enabled, penaltyRate: plan.penalty_rate ?? null } : {}),
    // 1.50.0 (ADR-068): status stays `closed` for a return; this flag is what tells it apart from a paid-off plan.
    ...(isReturned(inv) ? { returned: true as const } : {}),
  };
}

/** Drops undefined values so optional fields stay absent in the cache and the API. */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** ERP method type → the method words FOS already uses for display. */
function methodOf(type: string | null | undefined, legacy: string | null | undefined): string {
  switch ((type ?? '').toLowerCase()) {
    case 'cash':
      return 'cash';
    case 'mobile_banking':
      return 'other_mobile';
    case 'bank':
      return 'bank_transfer';
    case 'card_terminal':
      return 'card';
    default:
      return legacy ?? 'cash';
  }
}

export function mapPayment(raw: unknown): ErpPayment {
  const p = lvPayment.parse(raw);
  return {
    erpPaymentId: p.id,
    erpPlanId: p.sales_invoice_id ?? null,
    date: p.payment_date.slice(0, 10),
    amountPoisha: poisha(p.amount),
    method: methodOf(p.payment_method_type, p.payment_method),
    source: p.source === 'field_app' ? 'field' : 'office',
    receiptNo: p.payment_number ?? null,
    idempotencyKey: p.idempotency_key ?? null,
    reversed: false,
    reversedAt: null,
    methodLabel: p.payment_method_name ?? null,
    collectorName: p.collector_name ?? null,
    collectorEmployeeId: p.collector_employee_id ?? null,
    // 1.44.0: the ERP referrer employee (the payment's collector_employee_id); its name is collector_name.
    referrerName: p.collector_employee_id ? (p.collector_name ?? null) : null,
    // 1.44.0: a field payment posted by name (no ERP employee, ADR-049) carries the collector's name as its reference.
    referenceName: p.source === 'field_app' ? (p.reference_no?.trim() || null) : null,
    advance: p.is_advance,
    discountPoisha: poisha(p.settlement_discount),
  };
}

/** Dhaka business date of an ISO timestamp. */
function dhakaDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso.slice(0, 10) : new Date(t + 6 * 3600_000).toISOString().slice(0, 10);
}

/** A payment the office removed in the ERP (hard delete + audit log) → a reversed payment. */
export function mapRemovedPayment(raw: unknown): ErpPayment {
  const r = lvRemoved.parse(raw);
  const fromNumber = /^PAY-(\d{4})(\d{2})(\d{2})-/.exec(r.payment_number ?? '');
  const date =
    r.payment_date?.slice(0, 10) ??
    (fromNumber ? `${fromNumber[1]}-${fromNumber[2]}-${fromNumber[3]}` : r.removed_at ? dhakaDate(r.removed_at) : '');
  return {
    erpPaymentId: r.id ?? `removed:${r.payment_number ?? r.removed_at ?? ''}`,
    erpPlanId: r.sales_invoice_id ?? null,
    date,
    amountPoisha: poisha(r.amount),
    method: '',
    source: r.idempotency_key ? 'field' : 'office',
    receiptNo: r.payment_number ?? null,
    idempotencyKey: r.idempotency_key ?? null,
    reversed: true,
    reversedAt: r.removed_at ?? null,
  };
}

function mapRisk(r: z.infer<typeof lvRisk> | null | undefined): ErpRisk | null {
  if (!r) return null;
  return {
    grade: r.grade ?? null,
    level: r.risk_level ?? null,
    classification: r.classification ?? null,
    overdueCount: r.overdue_count ?? 0,
    maxDaysLate: r.max_days_late ?? 0,
    computedAt: r.computed_at ?? null,
  };
}

export function mapCustomer(raw: unknown): ErpCustomer {
  const c = lvCustomer.parse(raw);
  const plans = c.invoices.map(mapInvoice);
  // Customer-level guarantor: the one on the most recent open plan, else the customer's default (ERP display rule).
  const open = [...plans].reverse().find((p) => p.status === 'active' && p.guarantor);
  const guarantor = open?.guarantor ?? mapGuarantor(c.default_guarantor);
  const payments = c.recent_payments.map((p) => mapPayment(p));
  const seen = new Set(payments.map((p) => p.erpPaymentId));
  const removed = c.removed_payments.map((p) => mapRemovedPayment(p)).filter((p) => !seen.has(p.erpPaymentId));
  return {
    erpCustomerId: c.id,
    erpBranchId: c.branch_id ?? '',
    code: c.customer_code ?? c.id,
    // The ERP stores no Bangla names (E-25).
    name: { en: c.name, bn: c.name_bn ?? c.name },
    phones: normalizePhones([c.phone, ...(c.phone_numbers ?? [])]),
    guarantor: guarantor ? { name: guarantor.name, phone: guarantor.phone } : null,
    address: c.address ?? '',
    areaCode: c.area_code ?? null,
    lat: toNum(c.latitude),
    lng: toNum(c.longitude),
    status: c.is_active ? 'active' : 'inactive',
    // changed_at covers invoices, schedule lines and payments, which the customer row's updated_at does not.
    updatedAt: c.changed_at ?? c.updated_at ?? null,
    plans,
    recentPayments: [...payments, ...removed],
    detailedAddress: c.detailed_address ?? null,
    directions: c.location_instructions ?? null,
    risk: mapRisk(c.risk),
    branchSource: c.branch_source === 'customer' || c.branch_source === 'last_invoice' ? c.branch_source : null,
  };
}

/**
 * 1.44.0: rows are read one by one. Before, one row the mapper could not read (a null name, a number where a string
 * was expected) failed the whole page; the delta sync then logged a warning for that branch and never got past it, so
 * every customer after the bad row in that branch stayed out of FOS. A bad row is now skipped and reported.
 * `next_cursor` is also read from the top level (Laravel's plain cursor paginator) when `meta` lacks it.
 */
export function mapCustomerPage(raw: unknown): CustomerPage {
  const r = z
    .object({
      data: z.array(z.unknown()),
      meta: z
        .object({ next_cursor: z.string().nullable().optional(), server_time: z.string().nullable().optional() })
        .partial()
        .nullable()
        .optional(),
      next_cursor: z.string().nullable().optional(),
    })
    .parse(raw);
  const items: ErpCustomer[] = [];
  const skipped: CustomerPage['skipped'] = [];
  for (const row of r.data) {
    try {
      items.push(mapCustomer(row));
    } catch (e) {
      const rawId = (row as { id?: unknown } | null)?.id;
      skipped.push({
        erpCustomerId: typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : null,
        error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) : String(e).slice(0, 300),
      });
    }
  }
  return {
    items,
    nextCursor: r.meta?.next_cursor ?? r.next_cursor ?? null,
    serverTime: r.meta?.server_time ?? null,
    skipped,
  };
}

// ---------------- payment posting ----------------

/** Dhaka offset timestamp for Laravel (E-09). */
function dhakaIso(d: Date): string {
  const t = new Date(d.getTime() + 6 * 3600_000).toISOString().slice(0, 19);
  return `${t}+06:00`;
}

/** FOS method → ERP payment method type (the ERP picks the branch's method of that type). */
const METHOD_TO_ERP_TYPE: Record<string, string> = {
  cash: 'cash',
  bkash: 'mobile_banking',
  nagad: 'mobile_banking',
  rocket: 'mobile_banking',
  other_mobile: 'mobile_banking',
  bank_transfer: 'bank',
};

/** Lets the ERP pick the right mobile wallet when a branch has more than one. */
const MOBILE_PROVIDER: Record<string, string> = { bkash: 'bkash', nagad: 'nagad', rocket: 'rocket' };

const asInt = (v: string): number | string => (/^\d+$/.test(v) ? Number(v) : v);

export function toPaymentRequest(i: PostPaymentInput): Record<string, unknown> {
  const note = [i.physicalReceiptNo ? `Book receipt ${i.physicalReceiptNo}` : null, i.note]
    .filter((x): x is string => !!x && !!x.trim())
    .join(' · ')
    .slice(0, 300);
  return {
    sales_invoice_id: asInt(i.erpPlanId),
    customer_id: asInt(i.erpCustomerId),
    amount: poishaToDecimal(i.amountPoisha),
    collected_at: dhakaIso(i.collectedAt),
    method_type: METHOD_TO_ERP_TYPE[i.method] ?? 'cash',
    mobile_provider: MOBILE_PROVIDER[i.method] ?? null,
    collector_employee_id: i.employeeId ? asInt(i.employeeId) : null,
    // 1.35.0: without an ERP employee the ERP needs the name (it becomes the payment reference; the referrer stays empty).
    collector_name: i.collectorName ? i.collectorName.slice(0, 100) : null,
    transaction_ref: i.transactionRef,
    field_receipt_no: i.fieldReceiptNo,
    field_collection_id: i.fieldCollectionId,
    note: note || null,
  };
}

const lvPosted = z.object({
  data: z.object({
    id,
    payment_number: str,
    posted_at: z.string(),
    invoice_amount_due_after: money,
    customer_outstanding_after: money,
  }),
  idempotent_replay: z.boolean().optional().default(false),
});

export function mapPosted(raw: unknown): Extract<PostPaymentResult, { kind: 'posted' }> {
  const r = lvPosted.parse(raw);
  return {
    kind: 'posted',
    erpPaymentId: r.data.id,
    receiptNo: r.data.payment_number ?? null,
    postedAt: r.data.posted_at,
    planOutstandingAfterPoisha:
      r.data.invoice_amount_due_after == null ? null : decimalToPoisha(r.data.invoice_amount_due_after),
    customerOutstandingAfterPoisha:
      r.data.customer_outstanding_after == null ? null : decimalToPoisha(r.data.customer_outstanding_after),
    replay: r.idempotent_replay,
  };
}

const CONFLICTS: Record<string, ConflictCode> = {
  PLAN_SETTLED: 'PLAN_SETTLED',
  AMOUNT_EXCEEDS_OUTSTANDING: 'AMOUNT_EXCEEDS_OUTSTANDING',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',
  CUSTOMER_NOT_FOUND: 'PLAN_NOT_FOUND',
  CUSTOMER_INACTIVE: 'CUSTOMER_INACTIVE',
  PERIOD_LOCKED: 'PERIOD_LOCKED',
  VALIDATION_FAILED: 'ERP_VALIDATION',
  ERP_REJECTED: 'ERP_VALIDATION',
  PLAN_CLOSED: 'PLAN_CLOSED',
  DUPLICATE_SAME_DAY: 'DUPLICATE_SAME_DAY',
  METHOD_NOT_AVAILABLE: 'METHOD_NOT_AVAILABLE',
  COLLECTOR_NOT_LINKED: 'COLLECTOR_NOT_LINKED',
};

/** erp-integration-spec §6: map an HTTP error response to a result kind. */
export function mapPaymentError(status: number, body: unknown, retryAfter: string | null): PostPaymentResult {
  const b = (body ?? {}) as {
    message?: string;
    error?: { code?: string; details?: Record<string, unknown> };
    errors?: Record<string, unknown>;
  };
  const code = b.error?.code ?? (status === 422 && b.errors ? 'VALIDATION_FAILED' : undefined);
  if (code === 'IDEMPOTENCY_MISMATCH')
    return { kind: 'fatal', code: 'IDEMPOTENCY_MISMATCH', error: b.message ?? 'Idempotency mismatch' };
  if (status === 401 || status === 403) return { kind: 'fatal', code: 'AUTH', error: `ERP auth failed (${status})` };
  if (status === 409 && code === 'CONCURRENT_REQUEST')
    return { kind: 'transient', error: 'concurrent request', retryAfterSec: 5 };
  if (status === 429) return { kind: 'transient', error: 'rate limited', retryAfterSec: Number(retryAfter) || 30 };
  if (status >= 500) return { kind: 'transient', error: `ERP ${status}` };
  const mapped = code ? CONFLICTS[code] : undefined;
  if (mapped)
    return {
      kind: 'business_error',
      code: mapped,
      message: b.message ?? code!,
      details: { ...(b.error?.details ?? {}), ...(b.errors ? { errors: b.errors } : {}) },
    };
  if (status === 404)
    return { kind: 'business_error', code: 'PLAN_NOT_FOUND', message: b.message ?? 'Not found', details: {} };
  if (status === 423)
    return { kind: 'business_error', code: 'PERIOD_LOCKED', message: b.message ?? 'Period locked', details: {} };
  return {
    kind: 'business_error',
    code: 'ERP_VALIDATION',
    message: b.message ?? `ERP ${status}`,
    details: b.error?.details ?? {},
  };
}

// ---------------- change notices (1.56.0, ADR-074, ASSUMPTION E-27) ----------------

/**
 * One ERP change notice. The webhook body is camelCase (`customerId`, `salesInvoiceId`, …, as agreed with the ERP
 * session 2026-11-30); the change list may use Laravel's snake_case, so both spellings are read. Unknown fields are
 * ignored. Returns null when there is no usable id or type.
 */
const changeEvent = z
  .object({
    id: id.optional(),
    event_id: id.optional(),
    type: z.string().max(60).optional(),
    event: z.string().max(60).optional(),
    occurredAt: str,
    occurred_at: str,
    customerId: optId,
    customer_id: optId,
    salesInvoiceId: optId,
    sales_invoice_id: optId,
    paymentId: optId,
    payment_id: optId,
    employeeId: optId,
    employee_id: optId,
    branchId: optId,
    branch_id: optId,
    // 1.59.0 (ADR-077, E-38): HR events name a day (attendance.changed) or a month (payroll.changed).
    date: str,
    channel: str,
    month: z.union([z.string(), z.number()]).nullable().optional(),
    year: z.union([z.string(), z.number()]).nullable().optional(),
  })
  .passthrough();

/** payroll.changed names `month` as "YYYY-MM", or `year` + `month` numbers. */
function eventMonth(v: { month?: string | number | null; year?: string | number | null }): string | null {
  if (typeof v.month === 'string' && /^\d{4}-\d{2}/.test(v.month)) return v.month.slice(0, 7);
  const y = Number(v.year);
  const m = Number(v.month);
  return Number.isInteger(y) && y > 2000 && Number.isInteger(m) && m >= 1 && m <= 12 ? `${y}-${String(m).padStart(2, '0')}` : null;
}

export function mapChangeEvent(raw: unknown): ErpChangeEvent | null {
  const r = changeEvent.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const eventId = v.id ?? v.event_id;
  const type = v.type ?? v.event;
  if (!eventId || eventId.length > 100 || !type) return null;
  return {
    eventId,
    type,
    occurredAt: v.occurredAt ?? v.occurred_at ?? null,
    erpCustomerId: v.customerId ?? v.customer_id ?? null,
    erpInvoiceId: v.salesInvoiceId ?? v.sales_invoice_id ?? null,
    erpPaymentId: v.paymentId ?? v.payment_id ?? null,
    erpEmployeeId: v.employeeId ?? v.employee_id ?? null,
    erpBranchId: v.branchId ?? v.branch_id ?? null,
    ...(v.date && /^\d{4}-\d{2}-\d{2}/.test(v.date) ? { date: v.date.slice(0, 10) } : {}),
    ...(eventMonth(v) ? { month: eventMonth(v) } : {}),
    ...(v.channel === 'erp' || v.channel === 'field_api' ? { channel: v.channel } : {}),
  };
}

/**
 * `GET /changes` → `{ data: [notice…], meta: { next, has_more } }` (`next_since` accepted too; next = last id returned,
 * null on an empty page); a notice that cannot be read is dropped.
 */
export function mapChangePage(raw: unknown): ErpChangePage {
  const b = z
    .object({
      data: z.array(z.unknown()).default([]),
      meta: z.object({ next: optId, next_since: optId, has_more: z.boolean().optional() }).passthrough().nullable().optional(),
    })
    .passthrough()
    .parse(raw ?? {});
  const items = b.data.map(mapChangeEvent).filter((e): e is ErpChangeEvent => e !== null);
  return { items, next: b.meta?.next ?? b.meta?.next_since ?? null, ...(b.meta?.has_more !== undefined ? { hasMore: b.meta.has_more } : {}) };
}
