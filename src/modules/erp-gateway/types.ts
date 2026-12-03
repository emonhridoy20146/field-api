/** Internal ERP types. No Laravel field names here (those live only in mappers/). */
export interface I18nName {
  bn: string;
  en: string;
}

export interface ErpBranch {
  erpBranchId: string;
  code: string;
  name: I18nName;
  district: string;
  address: string;
  lat: number | null;
  lng: number | null;
  active: boolean;
  updatedAt: string | null;
  /** ERP location type. Warehouses can hold receivables too, so they are synced as branches (ADR-033). */
  kind?: 'branch' | 'warehouse';
}

/** An ERP employee: the collector id every ERP payment needs (users.erpEmployeeId). */
export interface ErpEmployee {
  erpEmployeeId: string;
  code: string;
  name: string;
  phone: string | null;
  erpBranchIds: string[];
  active: boolean;
}

export interface ErpScheduleLine {
  seq: number;
  dueDate: string;
  amountPoisha: number;
  /** null when Laravel does not track per-line paid amounts (ASSUMPTION E-07). */
  paidPoisha: number | null;
  /** Late fee, already included in amountPoisha (1.13.0). */
  lateFeePoisha?: number;
  /** The ERP roll-forward job zeroed this line and moved its balance to a later line (1.13.0). */
  rolled?: boolean;
  // ---- 1.14.0 (ERP field API: installment_payment_allocations + write-off allocations) ----
  /** Payments that went to this line, oldest first. Absent when the ERP does not send them. */
  payments?: ErpLinePayment[];
  /** Part of paidPoisha that the office wrote off (not cash). */
  writtenOffPoisha?: number;
}

/** One payment slice on one installment line (1.14.0). */
export interface ErpLinePayment {
  erpPaymentId: string;
  receiptNo: string | null;
  date: string;
  amountPoisha: number;
}

/** What one FOS plan is in the ERP: an installment invoice or a credit (pay-later) invoice (ADR-033). */
/** 1.44.0 (ADR-057): `cash` = a cash sale, pulled with `invoices=all`; never due, never collectable in FOS. */
export type ErpPlanKind = 'installment' | 'credit' | 'cash';
export type ErpPlanFrequency = 'monthly' | 'weekly' | 'daily' | 'custom';

export interface ErpPlanItem {
  name: string;
  model: string | null;
  qty: number;
  serials: string[];
  // ---- 1.14.0: invoice line money, as the ERP invoice page shows it ----
  unitPricePoisha?: number;
  discountPoisha?: number;
  serviceChargePoisha?: number;
  lineTotalPoisha?: number;
}

export interface ErpGuarantor {
  name: string;
  phone: string;
  phones?: string[];
  address?: string | null;
}

/** ERP customer risk snapshot (read-only signal shown next to FOS tags). */
export interface ErpRisk {
  grade: string | null;
  level: string | null;
  classification: string | null;
  overdueCount: number;
  maxDaysLate: number;
  computedAt: string | null;
}

export type ErpPlanStatus = 'active' | 'completed' | 'closed' | 'defaulted' | 'cancelled';

export interface ErpPlan {
  erpPlanId: string;
  product: string;
  saleDate: string | null;
  principalPoisha: number;
  downPaymentPoisha: number;
  totalPayablePoisha: number;
  installmentCount: number | null;
  startDate: string | null;
  /** Final due date from Laravel; null → derive max(schedule.dueDate) (ASSUMPTION E-05). */
  endDate: string | null;
  paidPoisha: number;
  outstandingPoisha: number;
  status: ErpPlanStatus;
  schedule: ErpScheduleLine[];
  // ---- 1.13.0, from the real ERP shape (all optional so older data still reads) ----
  kind?: ErpPlanKind;
  /** ERP invoice number shown to staff and on receipts (may be null for a few old invoices). */
  invoiceNo?: string | null;
  /** The ERP installment plan id; erpPlanId is the invoice id, which is what payments are posted against. */
  erpInstallmentPlanId?: string | null;
  /** Branch of the invoice (can differ from the customer's branch). */
  erpBranchId?: string | null;
  frequency?: ErpPlanFrequency | null;
  customDays?: number | null;
  items?: ErpPlanItem[];
  guarantor?: ErpGuarantor | null;
  writtenOffPoisha?: number;
  // ---- 1.14.0: the invoice header, for the invoice viewer (all optional) ----
  /** Financed part of an installment invoice (total − down payment). */
  financedPoisha?: number;
  subtotalPoisha?: number;
  /** Invoice-level discount (ERP discount_total). */
  discountPoisha?: number;
  taxPoisha?: number;
  /** Settlement discounts given with payments (count as paid in the ERP). */
  settlementDiscountPoisha?: number;
  /** Cash refunded for returns on this invoice. */
  refundedPoisha?: number;
  /** ERP invoice status as stored (draft|active|posted|cancelled|returned). */
  invoiceStatus?: string | null;
  /** ERP payment status (unpaid|partial|paid). */
  paymentStatus?: string | null;
  /** Credit sale: the one due date. */
  creditDueDate?: string | null;
  penaltyEnabled?: boolean;
  /** ERP penalty rate as stored (e.g. "0.0200"), display only. */
  penaltyRate?: string | null;
  /**
   * 1.50.0 (FR-CUS-023, ADR-068): the invoice was returned in the ERP. `status` stays `closed` (its /api/v1
   * meaning is unchanged); this keeps a return apart from a paid-off or not-collectable invoice so FOS can hide
   * it from every client. Absent = not returned.
   */
  returned?: true;
}

export type PaymentMethod = 'cash' | 'bkash' | 'nagad' | 'rocket' | 'bank_transfer' | 'other_mobile';

export interface ErpPayment {
  erpPaymentId: string;
  erpPlanId: string | null;
  date: string;
  amountPoisha: number;
  method: string;
  source: 'office' | 'field';
  receiptNo: string | null;
  idempotencyKey: string | null;
  reversed: boolean;
  reversedAt: string | null;
  // ---- 1.13.0 ----
  /** ERP payment method name, e.g. "Cash-03". */
  methodLabel?: string | null;
  collectorName?: string | null;
  collectorEmployeeId?: string | null;
  /** 1.44.0: name of the ERP referrer employee, null when the payment has none. */
  referrerName?: string | null;
  /** 1.44.0: for a field payment posted by name (no ERP employee, ADR-049), the collector name the ERP stored. */
  referenceName?: string | null;
  /** The ERP's down-payment advance. */
  advance?: boolean;
  /** Settlement discount given with this payment (counts as paid in the ERP). */
  discountPoisha?: number;
}

export interface ErpCustomer {
  erpCustomerId: string;
  erpBranchId: string;
  code: string;
  name: I18nName;
  phones: string[];
  guarantor: { name: string; phone: string } | null;
  address: string;
  areaCode: string | null;
  lat: number | null;
  lng: number | null;
  status: 'active' | 'inactive' | 'closed';
  updatedAt: string | null;
  plans: ErpPlan[];
  recentPayments: ErpPayment[];
  // ---- 1.13.0 ----
  detailedAddress?: string | null;
  /** How to find the house (ERP `location_instructions`). */
  directions?: string | null;
  risk?: ErpRisk | null;
  /** Where erpBranchId came from: the customer row, or the customer's latest invoice. */
  branchSource?: 'customer' | 'last_invoice' | null;
}

/** Which ERP customers the pull asks for (setting `erp.customerScope`, 1.44.0). */
export type ErpCustomerScope = 'receivables' | 'all';

export interface CustomerPage {
  items: ErpCustomer[];
  nextCursor: string | null;
  serverTime: string | null;
  /** 1.44.0: rows the mapper could not read; the rest of the page is still used. */
  skipped?: { erpCustomerId: string | null; error: string }[];
}

export interface PostPaymentInput {
  idempotencyKey: string;
  erpCustomerId: string;
  erpPlanId: string;
  erpBranchId: string;
  amountPoisha: number;
  method: PaymentMethod;
  transactionRef: string | null;
  collectedAt: Date;
  employeeId: string | null;
  /** 1.35.0: the staff member's name; the ERP writes it as the payment reference, and it identifies a collector with no ERP employee. */
  collectorName?: string | null;
  fieldReceiptNo: string;
  physicalReceiptNo: string | null;
  note: string | null;
  fieldCollectionId: string;
  geo: { lat: number; lng: number; accuracyM: number } | null;
}

export type ConflictCode =
  | 'PLAN_SETTLED'
  | 'AMOUNT_EXCEEDS_OUTSTANDING'
  | 'PLAN_NOT_FOUND'
  | 'CUSTOMER_INACTIVE'
  | 'PERIOD_LOCKED'
  | 'ERP_VALIDATION'
  // 1.13.0: rules of the real ERP (ADR-033)
  | 'PLAN_CLOSED'
  | 'DUPLICATE_SAME_DAY'
  | 'METHOD_NOT_AVAILABLE'
  | 'COLLECTOR_NOT_LINKED';

export type PostPaymentResult =
  | {
      kind: 'posted';
      erpPaymentId: string;
      receiptNo: string | null;
      postedAt: string;
      planOutstandingAfterPoisha: number | null;
      customerOutstandingAfterPoisha: number | null;
      replay: boolean;
    }
  | { kind: 'business_error'; code: ConflictCode; message: string; details: Record<string, unknown> }
  | { kind: 'transient'; error: string; retryAfterSec?: number }
  | { kind: 'fatal'; error: string; code: 'IDEMPOTENCY_MISMATCH' | 'AUTH' | 'UNKNOWN' };

/**
 * 1.56.0 (ADR-074): one ERP change notice, from the webhook or the ERP change list (`/changes`). Only ids: the ERP
 * stays the truth, FOS fetches the customer itself. Types are the ERP's (customer.updated, payment.created, …).
 */
export interface ErpChangeEvent {
  eventId: string;
  type: string;
  occurredAt: string | null;
  erpCustomerId: string | null;
  erpInvoiceId: string | null;
  erpPaymentId: string | null;
  erpEmployeeId: string | null;
  erpBranchId: string | null;
  /** 1.59.0 (ADR-077): HR events (`attendance.changed`) name a day; absent on other events. */
  date?: string | null;
  /** 1.59.0: `payroll.changed` names a month (YYYY-MM); absent on other events. */
  month?: string | null;
  /** 1.63.0 (FR-ATT-018): `attendance.changed` after a correction: who made it (erp = an ERP user; field_api = FOS). */
  channel?: 'erp' | 'field_api' | null;
}

/** A page of the ERP change list; `next` = the `since` value for the following call (null = caught up). */
export interface ErpChangePage {
  items: ErpChangeEvent[];
  next: string | null;
  /** ERP `meta.has_more`; absent = keep asking while `next` is set. */
  hasMore?: boolean;
  /** 410 CURSOR_EXPIRED: `since` is older than the ERP keeps (7 days); start again from a time. */
  expired?: boolean;
}

export interface ErpClient {
  readonly mode: 'live' | 'mock';
  health(): Promise<{ ok: boolean; time: string | null }>;
  listBranches(): Promise<ErpBranch[]>;
  /** ERP employees, to link FOS staff to the collector id the ERP requires (1.13.0). */
  listEmployees(): Promise<ErpEmployee[]>;
  listCustomers(q: {
    erpBranchId?: string;
    updatedSince?: string | null;
    cursor?: string | null;
    pageSize?: number;
    /** 1.44.0: `receivables` (default) = customers with an installment or credit invoice; `all` = every ERP customer. */
    scope?: ErpCustomerScope;
  }): Promise<CustomerPage>;
  /** 1.44.0: `scope: 'all'` also returns cash invoices (`invoices=all`) where the ERP supports it. */
  getCustomer(erpCustomerId: string, opts?: { scope?: ErpCustomerScope }): Promise<ErpCustomer | null>;
  listPayments(erpCustomerId: string): Promise<ErpPayment[]>;
  postPayment(input: PostPaymentInput): Promise<PostPaymentResult>;
  /** Used after timeouts before retrying (erp-integration-spec v2 §4.9). */
  getPaymentByKey(key: string): Promise<Extract<PostPaymentResult, { kind: 'posted' }> | null>;
  /**
   * 1.56.0 (ADR-074, ASSUMPTION E-27): changes after event id `since` (null = the most recent ones). Resolves `null`
   * when the ERP has no change list (404: not built or not enabled yet); the caller then relies on the delta sync.
   */
  listChanges?(since: string | null, limit?: number): Promise<ErpChangePage | null>;
  /**
   * 1.59.0 (FR-HR-001..006, ADR-077): ERP HR attendance v2 + payroll v2 (`HR_ATTENDANCE_V2_ENABLED`,
   * `PAYROLL_V2_ENABLED`). Absent on a client that has none; the hr module then answers from FOS data only.
   */
  hr?: ErpHrApi;
}

// ---------------- 1.59.0: HR attendance v2 + payroll v2 (ADR-077, E-30..E-38 confirmed 2026-11-30) ----------------

export type ErpAttendanceEventType = 'work_in' | 'break_start' | 'break_end' | 'work_out';
export type ErpAttendanceSource = 'app' | 'correction' | 'system';

/** One FOS attendance event forwarded to the ERP (idempotent there by `clientId`). */
export interface ErpAttendanceEventInput {
  clientId: string;
  erpEmployeeId: string;
  type: ErpAttendanceEventType;
  at: Date;
  source: ErpAttendanceSource;
  geo: { lat: number; lng: number; accuracyM: number } | null;
  /** FOS media id of the selfie: the photo stays in FOS's private store; the ERP gets a reference in `note`. */
  selfieRef: string | null;
  /** Staff app version that delivered the event, if known. */
  device: string | null;
}

/** The ERP's answer for one event of a batch. `locked` = it fell on a day the ERP has locked (payroll finalized). */
export interface ErpAttendanceEventAck {
  clientId: string;
  status: 'created' | 'duplicate';
  erpId: string | null;
  attendanceDate: string | null;
  locked: boolean;
}

export type ErpAttendanceEventsResult = { kind: 'ok'; items: ErpAttendanceEventAck[] } | Exclude<ErpHrWriteResult, { kind: 'ok' }>;

/** An admin correction of one ERP attendance day: first in / last out of the corrected day and the reason. */
export interface ErpAttendanceCorrectionInput {
  erpEmployeeId: string;
  date: string;
  firstIn: Date | null;
  lastOut: Date | null;
  reason: string;
  /** The corrector's name (the ERP has no employee-code field for it). */
  actorName: string;
}

/**
 * 1.60.0 (FR-ATT-017, ADR-079): an admin's override of a day's status. `auto` removes it (the ERP derives the day from
 * its times again). FOS statuses; the mapper turns them into the ERP's.
 */
export type ErpDayOverrideStatus = 'absent' | 'present' | 'half_day' | 'leave' | 'holiday' | 'weekly_off' | 'auto';
export interface ErpAttendanceOverrideInput {
  erpEmployeeId: string;
  date: string;
  status: ErpDayOverrideStatus;
  reason: string;
  actorName: string;
}

/** Result of an ERP HR write. */
export type ErpHrWriteResult =
  | { kind: 'ok'; erpId: string | null; replay: boolean; data?: unknown }
  | { kind: 'rejected'; code: string; message: string; status: number }
  | { kind: 'transient'; error: string; retryAfterSec?: number }
  | { kind: 'fatal'; error: string; code: 'AUTH' | 'NOT_ENABLED' | 'UNKNOWN' };

export type ErpLateKind = 'none' | 'small' | 'big';

/** The ERP's result for one employee day (the ERP decides late kind, half day, off-day duty and overtime). */
export interface ErpAttendanceDay {
  erpEmployeeId: string;
  date: string;
  /** present | half_day | absent | holiday | weekly_off | off_day_duty | pending | not_employed */
  status: string;
  dayKind: string | null;
  holidayName: string | null;
  shiftStart: string | null;
  shiftEnd: string | null;
  firstIn: string | null;
  lastOut: string | null;
  lateMin: number;
  lateKind: ErpLateKind;
  halfDay: boolean;
  offDayDuty: boolean;
  overtimeMin: number;
  planChoice: 'work' | 'off' | null;
  /** app | manual | system | mixed | correction | none */
  source: string | null;
  correction: { status: string | null; reason: string | null; byName: string | null; at: string | null; firstIn?: string | null; lastOut?: string | null; channel?: 'erp' | 'field_api' | null } | null;
  locked: boolean;
}

export interface ErpAttendanceSummary {
  erpEmployeeId: string;
  month: string;
  presentDays: number;
  absentDays: number;
  halfDays: number;
  manualHalfDays: number;
  holidays: number;
  weeklyOffs: number;
  offDayDuties: number;
  pendingDays: number;
  smallLates: number;
  bigLates: number;
  lateDeductionDays: number;
  overtimeNormalMin: number;
  overtimeOffDayMin: number;
  overtimeDays: number;
  payableDays: number | null;
  /** As the ERP sends it (display only; FOS does not interpret it). */
  offDayDutyRate: string | null;
  offDayDutyPayPoisha: number | null;
  locked: boolean;
}

/** A shift rule: for a branch or for one employee; the ERP defaults apply when neither exists. */
export interface ErpShiftRule {
  erpId: string;
  scope: 'branch' | 'employee';
  erpBranchId: string | null;
  erpEmployeeId: string | null;
  start: string;
  end: string;
  graceMin: number | null;
  updatedAt: string | null;
}

export interface ErpShifts {
  items: ErpShiftRule[];
  defaults: { start: string; end: string; graceMin: number | null } | null;
}

/** Weekly off days of a branch or one employee (0 = Sunday … 6 = Saturday). */
export interface ErpWeeklyOffRule {
  erpId: string;
  scope: 'branch' | 'employee';
  erpBranchId: string | null;
  erpEmployeeId: string | null;
  weekdays: number[];
}

export interface ErpHoliday {
  date: string;
  name: string;
  /** Empty = every branch. */
  erpBranchIds: string[];
}

/** The ERP's HR rules of one employee (`hr-employee-rules`). */
export interface ErpEmployeeRules {
  erpEmployeeId: string;
  /** As the ERP sends it (display only). */
  offDayDutyRate: string | null;
  isDefault: boolean;
}

export type ErpOffDayPlanKind = 'work' | 'off';

export interface ErpOffDayPlan {
  date: string;
  plan: ErpOffDayPlanKind;
  chosenAt: string | null;
  source: string | null;
}

/** One payroll line (payslip) of one employee and month. Every amount is the ERP's; FOS never recomputes it. */
export interface ErpPayslip {
  erpEmployeeId: string;
  month: string;
  status: 'draft' | 'finalized';
  finalizedAt: string | null;
  components: { key: string; amountPoisha: number }[];
  grossPoisha: number;
  perDayRatePoisha: number;
  attendance: {
    daysInMonth: number;
    notEmployedDays: number;
    absentDays: number;
    halfDays: number;
    smallLates: number;
    smallLateDeductionDays: number;
    holidays: number;
    weeklyOffs: number;
    offDayDuties: number;
    pendingDays: number;
  };
  deductions: { absentPoisha: number; halfDayPoisha: number; latePoisha: number; notEmployedPoisha: number; totalPoisha: number; appliedPoisha: number; capped: boolean };
  additions: { offDayPayPoisha: number; performanceBonusPoisha: number; overtimeBonusPoisha: number; totalPoisha: number };
  advance: { outstandingPoisha: number; plannedPoisha: number; deductionPoisha: number; carriedForwardPoisha: number };
  netPoisha: number;
  paidPoisha: number;
  unpaidPoisha: number;
  updatedAt: string | null;
}

export interface ErpAdvance {
  erpAdvanceId: string;
  date: string;
  amountPoisha: number;
  plannedMonthlyDeductionPoisha: number;
  notes: string | null;
}

export interface ErpAdvances {
  items: ErpAdvance[];
  balance: { advancedPoisha: number; recoveredPoisha: number; outstandingPoisha: number; plannedNextDeductionPoisha: number } | null;
}

/** ERP monthly targets: totals only (no per-branch split). null = no target. */
export interface ErpEmployeeTarget {
  erpEmployeeId: string;
  month: string;
  salesTargetPoisha: number | null;
  collectionTargetPoisha: number | null;
  notes: string | null;
  updatedAt: string | null;
}

export interface ErpEmployeePerformance {
  erpEmployeeId: string;
  month: string;
  salesTargetPoisha: number | null;
  collectionTargetPoisha: number | null;
  salesPoisha: number;
  collectionsPoisha: number;
  salesAchievementPct: number | null;
  collectionAchievementPct: number | null;
  branches: { erpBranchId: string; erpBranchName: string | null; salesPoisha: number; salesCount: number; collectionsPoisha: number }[];
}

/** 1.62.0 (E-40): a money figure of `GET /performance` split by channel (field app vs office). */
export interface ErpPerformanceKind {
  amountPoisha: number;
  fieldAppPoisha: number;
  officePoisha: number;
  paymentCount: number;
}

/** Sales (by invoice referrer) and collections (by collecting employee) of a period (E-40). */
export interface ErpPerformanceFigures {
  sales: { count: number; amountPoisha: number; cashPoisha: number; creditPoisha: number; installmentPoisha: number };
  collections: { amountPoisha: number; fieldAppPoisha: number; officePoisha: number; downPayment: ErpPerformanceKind; atSale: ErpPerformanceKind; installment: ErpPerformanceKind; due: ErpPerformanceKind };
}

export interface ErpPerformanceEmployee extends ErpPerformanceFigures {
  erpEmployeeId: string;
  employeeCode: string | null;
  name: string | null;
}

export interface ErpPerformanceBranch {
  erpBranchId: string;
  branchCode: string | null;
  branchName: string | null;
  totals: ErpPerformanceFigures;
  unattributed: ErpPerformanceFigures;
  employees: ErpPerformanceEmployee[];
}

/** `GET /performance?from&to&branch_id&employee_id` (E-40): at most 366 days, both dates inclusive. */
export interface ErpPerformance {
  from: string;
  to: string;
  totals: ErpPerformanceFigures;
  branches: ErpPerformanceBranch[];
}

/** One row of a bulk target write (E-37, `PUT /employee-targets` with up to 500 items, all or nothing). */
export interface ErpEmployeeTargetInput {
  erpEmployeeId: string;
  month: string;
  salesTargetPoisha: number | null;
  collectionTargetPoisha: number | null;
  notes: string | null;
}

/**
 * ERP HR + payroll reads and writes (E-30..E-38). Reads resolve `null` when the ERP answers 404 (its feature flag is
 * off); they throw ErpUnavailableError when the ERP cannot be reached.
 */
export interface ErpHrApi {
  postAttendanceEvents(events: ErpAttendanceEventInput[]): Promise<ErpAttendanceEventsResult>;
  correctAttendanceDay(input: ErpAttendanceCorrectionInput): Promise<ErpHrWriteResult>;
  /** 1.60.0 (FR-ATT-017): the same ERP endpoint with a status and no times (the punches stay as they are). */
  overrideAttendanceDay(input: ErpAttendanceOverrideInput): Promise<ErpHrWriteResult>;
  listAttendanceDays(q: { erpEmployeeId: string; from: string; to: string }): Promise<ErpAttendanceDay[] | null>;
  getAttendanceSummary(q: { erpEmployeeId: string; month: string }): Promise<ErpAttendanceSummary | null>;
  listShifts(): Promise<ErpShifts | null>;
  putEmployeeShift(erpEmployeeId: string, shift: { start: string; end: string; graceMin: number | null } | null): Promise<ErpHrWriteResult>;
  listWeeklyOffs(): Promise<ErpWeeklyOffRule[] | null>;
  putEmployeeWeeklyOffs(erpEmployeeId: string, weekdays: number[] | null): Promise<ErpHrWriteResult>;
  listHolidays(q: { year: number }): Promise<ErpHoliday[] | null>;
  getEmployeeRules(erpEmployeeId: string): Promise<ErpEmployeeRules | null>;
  putEmployeeRules(erpEmployeeId: string, input: { offDayDutyRate: string | null }): Promise<ErpHrWriteResult>;
  listOffDayPlans(q: { erpEmployeeId: string; from: string; to: string }): Promise<ErpOffDayPlan[] | null>;
  putOffDayPlan(input: { erpEmployeeId: string; date: string; plan: ErpOffDayPlanKind }): Promise<ErpHrWriteResult>;
  /** A month without payroll answers 404 in the ERP: an empty list here. */
  listPayslips(q: { erpEmployeeId: string; month: string }): Promise<ErpPayslip[]>;
  getAdvances(q: { erpEmployeeId: string }): Promise<ErpAdvances | null>;
  getEmployeeTarget(q: { erpEmployeeId: string; month: string }): Promise<ErpEmployeeTarget | null>;
  putEmployeeTarget(input: { erpEmployeeId: string; month: string; salesTargetPoisha: number | null; collectionTargetPoisha: number | null; notes: string | null }): Promise<ErpHrWriteResult>;
  getEmployeePerformance(q: { erpEmployeeId: string; month: string }): Promise<ErpEmployeePerformance | null>;
  /** 1.62.0 (FR-HR-012): every employee of the month in one call (`employee_id` left out). */
  listEmployeePerformance(q: { month: string }): Promise<ErpEmployeePerformance[] | null>;
  /** 1.62.0 (FR-HR-012): several targets in one ERP transaction (all or nothing). */
  putEmployeeTargets(items: ErpEmployeeTargetInput[]): Promise<ErpHrWriteResult>;
  /** 1.62.0 (FR-REP-012, E-40): sales and collections per branch and employee of a period. Always on with the API. */
  getPerformance(q: { from: string; to: string; erpBranchId?: string; erpEmployeeId?: string }): Promise<ErpPerformance | null>;
}

export class ErpUnavailableError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ErpUnavailableError';
  }
}
