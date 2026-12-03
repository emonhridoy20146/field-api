/**
 * 1.59.0 (FR-HR-001..006, ADR-077): Howlader ERP HR attendance v2 + payroll v2 (`/api/field/v1`) ↔ internal types.
 * Like laravel-v1.ts, the only place that knows the ERP's field names for HR. Shapes from howlader-ERP main
 * docs/field-api/README.md (relayed verbatim by the coordinator session 2026-11-30): E-30..E-38, confirmed.
 *
 * Reading rules: unknown fields are ignored; a row that cannot be read is dropped (the rest is used); money comes as
 * strings with 2 decimals ("1250.00") and becomes integer poisha; errors are `{ message, error: { code, details } }`.
 */
import { z } from 'zod';
import { decimalToPoisha, poishaToDecimal } from '../../../core/money/index.js';
import type {
  ErpAdvances,
  ErpAttendanceCorrectionInput,
  ErpAttendanceOverrideInput,
  ErpDayOverrideStatus,
  ErpAttendanceDay,
  ErpAttendanceEventInput,
  ErpAttendanceEventsResult,
  ErpAttendanceSummary,
  ErpEmployeePerformance,
  ErpEmployeeTargetInput,
  ErpPerformance,
  ErpPerformanceFigures,
  ErpPerformanceKind,
  ErpEmployeeRules,
  ErpEmployeeTarget,
  ErpHoliday,
  ErpHrWriteResult,
  ErpLateKind,
  ErpOffDayPlan,
  ErpPayslip,
  ErpShiftRule,
  ErpShifts,
  ErpWeeklyOffRule,
} from '../types.js';

const id = z.union([z.string(), z.number()]).transform(String);
const optId = id.nullable().optional();
const str = z.string().nullable().optional();
const num = z.union([z.number(), z.string()]).nullable().optional();
const money = z.union([z.string(), z.number()]).nullable().optional();
const bool = z.union([z.boolean(), z.number(), z.string()]).nullable().optional();

const toNum = (v: number | string | null | undefined): number => {
  const x = typeof v === 'string' ? Number(v) : (v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const toInt = (v: number | string | null | undefined): number => Math.round(toNum(v));
const toNumOrNull = (v: number | string | null | undefined): number | null =>
  v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null;
const toBool = (v: boolean | number | string | null | undefined): boolean => v === true || v === 1 || v === '1' || v === 'true';
const poisha = (v: string | number | null | undefined): number => {
  try {
    return decimalToPoisha(v ?? null);
  } catch {
    return 0;
  }
};
const poishaOrNull = (v: string | number | null | undefined): number | null => (v === null || v === undefined || v === '' ? null : poisha(v));
const rawString = (v: string | number | null | undefined): string | null => (v === null || v === undefined || v === '' ? null : String(v));
/** "09:00:00" / "09:00" → "09:00". */
const hhmm = (v: string): string => v.slice(0, 5);
const optHhmm = (v: string | null | undefined): string | null => (v ? hhmm(v) : null);
const ymd = (v: string): string => v.slice(0, 10);

const dataOf = (raw: unknown): unknown => (raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw);
const rowsOf = (raw: unknown): unknown[] => {
  const d = dataOf(raw);
  return Array.isArray(d) ? d : d && typeof d === 'object' ? [d] : [];
};
const listOf = <T>(raw: unknown, one: (x: unknown) => T | null): T[] => rowsOf(raw).map(one).filter((x): x is T => x !== null);

/** ERP weekday names ↔ 0 = Sunday … 6 = Saturday. */
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export const weekdayNumber = (v: unknown): number | null => {
  const i = (WEEKDAYS as readonly string[]).indexOf(String(v).slice(0, 3).toLowerCase());
  return i >= 0 ? i : null;
};
export const weekdayName = (d: number): string => WEEKDAYS[d] ?? 'sun';

/** An instant as ISO 8601 with the Dhaka offset ("2026-11-15T09:00:00+06:00"), as the ERP expects `at`. */
export function dhakaIso(d: Date): string {
  return `${new Date(d.getTime() + 6 * 3_600_000).toISOString().slice(0, 19)}+06:00`;
}

// ---------------- writes ----------------

const EVENT_TYPE: Record<ErpAttendanceEventInput['type'], string> = { work_in: 'in', work_out: 'out', break_start: 'break_start', break_end: 'break_end' };
const EVENT_SOURCE: Record<ErpAttendanceEventInput['source'], string> = { app: 'app', system: 'system', correction: 'manual' };

/** POST /attendance-events body (E-30): a batch of at most 500 events, idempotent by `client_id` (no header). */
export function toAttendanceEventsRequest(events: ErpAttendanceEventInput[]): Record<string, unknown> {
  return {
    events: events.map((i) => ({
      client_id: i.clientId,
      employee_id: i.erpEmployeeId,
      type: EVENT_TYPE[i.type],
      at: dhakaIso(i.at),
      source: EVENT_SOURCE[i.source],
      ...(i.geo ? { lat: i.geo.lat, lng: i.geo.lng, accuracy_m: Math.round(i.geo.accuracyM) } : {}),
      ...(i.device ? { device: i.device.slice(0, 100) } : {}),
      // The photo stays in FOS's private store (its links expire in 5 minutes): the ERP keeps a reference, not a URL.
      ...(i.selfieRef ? { note: `fos-selfie:${i.selfieRef}` } : {}),
    })),
  };
}

/** PUT /attendance-days/{employee}/{date} body (E-31). `status: auto` lets the ERP derive the day from the times. */
export function toAttendanceCorrectionRequest(i: ErpAttendanceCorrectionInput): Record<string, unknown> {
  return { first_in: i.firstIn ? dhakaIso(i.firstIn) : null, last_out: i.lastOut ? dhakaIso(i.lastOut) : null, status: 'auto', reason: i.reason, actor_name: i.actorName };
}

/**
 * 1.60.0 (FR-ATT-017, E-31): an admin's override as `PUT /attendance-days/{employee}/{date}` with a status and no times,
 * so the ERP keeps the punches it has. The ERP has no `leave` status (E-31: auto|present|absent|half_day|holiday|
 * weekly_off): leave goes as absent with the reason prefixed "Leave: " (ASSUMPTION E-39).
 */
const OVERRIDE_STATUS: Record<ErpDayOverrideStatus, string> = { absent: 'absent', present: 'present', half_day: 'half_day', leave: 'absent', holiday: 'holiday', weekly_off: 'weekly_off', auto: 'auto' };
export function toAttendanceOverrideRequest(i: ErpAttendanceOverrideInput): Record<string, unknown> {
  return { status: OVERRIDE_STATUS[i.status], reason: i.status === 'leave' ? `Leave: ${i.reason}` : i.reason, actor_name: i.actorName };
}

/**
 * 1.63.0 (FR-ATT-018): an ERP correction status read back as a FOS override, undoing the "Leave: " convention above
 * (absent + "Leave: …" = leave). Statuses FOS has no override for, and none (times only), give null.
 */
const FROM_ERP_STATUS: Record<string, ErpDayOverrideStatus> = { absent: 'absent', present: 'present', half_day: 'half_day', holiday: 'holiday', weekly_off: 'weekly_off' };
export function fromErpCorrectionStatus(status: string | null, reason: string): { status: ErpDayOverrideStatus | null; reason: string } {
  const leave = /^leave:\s*/i;
  if (status === 'absent' && leave.test(reason)) return { status: 'leave', reason: reason.replace(leave, '').trim() };
  return { status: (status && FROM_ERP_STATUS[status]) || null, reason };
}

/** PUT /shifts body (E-34): one employee override, or `clear: true` to remove it. */
export function toEmployeeShiftRequest(erpEmployeeId: string, shift: { start: string; end: string; graceMin: number | null } | null): Record<string, unknown> {
  if (!shift) return { employee_id: erpEmployeeId, clear: true };
  return { items: [{ employee_id: erpEmployeeId, start_time: shift.start, end_time: shift.end, ...(shift.graceMin !== null ? { grace_minutes: shift.graceMin } : {}) }] };
}

/** PUT /weekly-offs body (E-34): one employee override, or `clear: true`. */
export function toEmployeeWeeklyOffsRequest(erpEmployeeId: string, weekdays: number[] | null): Record<string, unknown> {
  if (!weekdays) return { employee_id: erpEmployeeId, clear: true };
  return { items: [{ employee_id: erpEmployeeId, weekdays: weekdays.map(weekdayName) }] };
}

export function toEmployeeRulesRequest(erpEmployeeId: string, i: { offDayDutyRate: string | null }): Record<string, unknown> {
  return { items: [{ employee_id: erpEmployeeId, off_day_duty_rate: i.offDayDutyRate }] };
}

export function toOffDayPlanRequest(i: { erpEmployeeId: string; date: string; plan: 'work' | 'off' }): Record<string, unknown> {
  return { employee_id: i.erpEmployeeId, date: i.date, choice: i.plan };
}

const targetItem = (i: ErpEmployeeTargetInput) => ({
  employee_id: i.erpEmployeeId,
  month: i.month,
  sales_target: i.salesTargetPoisha === null ? null : poishaToDecimal(i.salesTargetPoisha),
  collection_target: i.collectionTargetPoisha === null ? null : poishaToDecimal(i.collectionTargetPoisha),
  ...(i.notes !== null ? { notes: i.notes } : {}),
});

/** PUT /employee-targets (E-37): totals only (no branch split); both null removes the target. */
export function toEmployeeTargetRequest(i: ErpEmployeeTargetInput): Record<string, unknown> {
  return { items: [targetItem(i)] };
}

/** 1.62.0: the same endpoint with several items (the ERP takes up to 500 in one transaction). */
export function toEmployeeTargetsRequest(items: ErpEmployeeTargetInput[]): Record<string, unknown> {
  return { items: items.map(targetItem) };
}

type ErrBody = { message?: string; error?: { code?: string } | null; data?: unknown } | null;

/**
 * Any HR write answer → result. 2xx ok; 401/403 = the integration user lacks `field-api.hr-write` (fatal AUTH: retrying
 * does not help); 404 = the ERP flag is off (fatal NOT_ENABLED); 409 CONCURRENT_REQUEST, 429, 5xx = transient; other
 * 4xx (VALIDATION_FAILED, LOCKED, FUTURE_DATE, PLAN_WINDOW_CLOSED, NOT_OFF_DAY …) = rejected with the ERP's code.
 */
export function mapHrWrite(status: number, body: unknown, retryAfter: string | null): ErpHrWriteResult {
  const b = (body ?? {}) as NonNullable<ErrBody>;
  if (status >= 200 && status < 300) {
    const d = b.data;
    const rawId = d && typeof d === 'object' && !Array.isArray(d) ? (d as { id?: unknown }).id : undefined;
    return { kind: 'ok', erpId: rawId === undefined || rawId === null ? null : String(rawId), replay: false, data: d ?? null };
  }
  if (status === 401 || status === 403) return { kind: 'fatal', code: 'AUTH', error: `ERP auth failed (${status})` };
  if (status === 404) return { kind: 'fatal', code: 'NOT_ENABLED', error: `ERP 404 ${b.error?.code ?? ''}`.trim() };
  if (status === 409 && b.error?.code === 'CONCURRENT_REQUEST') return { kind: 'transient', error: 'concurrent request', retryAfterSec: 5 };
  if (status === 429) return { kind: 'transient', error: 'rate limited', retryAfterSec: Number(retryAfter) || 30 };
  if (status >= 500) return { kind: 'transient', error: `ERP ${status}` };
  return { kind: 'rejected', status, code: b.error?.code ?? (status === 422 ? 'VALIDATION_FAILED' : `HTTP_${status}`), message: (b.message ?? `ERP ${status}`).slice(0, 300) };
}

const ack = z.object({ client_id: z.string(), status: z.string(), id: optId, attendance_date: str, locked: bool }).passthrough();

/** POST /attendance-events answer: one entry per event (`created` | `duplicate`). */
export function mapAttendanceEventsAnswer(status: number, body: unknown, retryAfter: string | null): ErpAttendanceEventsResult {
  const w = mapHrWrite(status, body, retryAfter);
  if (w.kind !== 'ok') return w;
  const items = rowsOf(body).flatMap((r) => {
    const x = ack.safeParse(r);
    if (!x.success) return [];
    return [
      {
        clientId: x.data.client_id,
        status: x.data.status === 'duplicate' ? ('duplicate' as const) : ('created' as const),
        erpId: x.data.id ?? null,
        attendanceDate: x.data.attendance_date ? ymd(x.data.attendance_date) : null,
        locked: toBool(x.data.locked),
      },
    ];
  });
  return { kind: 'ok', items };
}

// ---------------- reads ----------------

const LATE_KINDS = new Set<ErpLateKind>(['none', 'small', 'big']);

const dayRow = z
  .object({
    employee_id: id,
    date: z.string().min(10),
    status: str,
    day_kind: str,
    holiday_name: str,
    shift_start: str,
    shift_end: str,
    first_in: str,
    last_out: str,
    late_min: num,
    late_kind: str,
    half_day: bool,
    off_day_duty: bool,
    overtime_min: num,
    plan_choice: str,
    source: str,
    correction: z.object({ status: str, first_in: str, last_out: str, reason: str, by_name: str, at: str, channel: str }).passthrough().nullable().optional(),
    locked: bool,
  })
  .passthrough();

/** One `attendance-days` row (E-32). */
export function mapAttendanceDay(raw: unknown): ErpAttendanceDay | null {
  const r = dayRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const kind = (v.late_kind ?? 'none') as ErpLateKind;
  return {
    erpEmployeeId: v.employee_id,
    date: ymd(v.date),
    status: v.status ?? 'pending',
    dayKind: v.day_kind ?? null,
    holidayName: v.holiday_name ?? null,
    shiftStart: optHhmm(v.shift_start),
    shiftEnd: optHhmm(v.shift_end),
    firstIn: v.first_in ?? null,
    lastOut: v.last_out ?? null,
    lateMin: toInt(v.late_min),
    lateKind: LATE_KINDS.has(kind) ? kind : 'none',
    halfDay: toBool(v.half_day),
    offDayDuty: toBool(v.off_day_duty),
    overtimeMin: toInt(v.overtime_min),
    planChoice: v.plan_choice === 'work' || v.plan_choice === 'off' ? v.plan_choice : null,
    source: v.source ?? null,
    correction: v.correction
      ? {
          status: v.correction.status ?? null,
          reason: v.correction.reason ?? null,
          byName: v.correction.by_name ?? null,
          at: v.correction.at ?? null,
          // 1.63.0 (FR-ATT-018): ISO times, or HH:MM from older ERP builds (then only shown, never stored as times).
          firstIn: v.correction.first_in ?? null,
          lastOut: v.correction.last_out ?? null,
          // erp | field_api (ERP 2026-12-04); null from an older ERP.
          channel: v.correction.channel === 'erp' || v.correction.channel === 'field_api' ? v.correction.channel : null,
        }
      : null,
    locked: toBool(v.locked),
  };
}

export const mapAttendanceDays = (raw: unknown): ErpAttendanceDay[] => listOf(raw, mapAttendanceDay);

const summaryRow = z
  .object({
    employee_id: id,
    month: str,
    present_days: num,
    absent_days: num,
    half_days: num,
    manual_half_days: num,
    holidays: num,
    weekly_offs: num,
    off_day_duties: num,
    pending_days: num,
    small_lates: num,
    big_lates: num,
    late_deduction_days: num,
    overtime_normal_min: num,
    overtime_off_day_min: num,
    overtime_days: num,
    payable_days: num,
    off_day_duty_rate: num,
    off_day_duty_pay: money,
    locked: bool,
  })
  .passthrough();

/** `attendance-summary` (E-33): the row of `erpEmployeeId` (the ERP answers per employee). Null when absent. */
export function mapAttendanceSummary(raw: unknown, erpEmployeeId: string, month: string): ErpAttendanceSummary | null {
  const v = rowsOf(raw)
    .map((x) => summaryRow.safeParse(x))
    .find((x) => x.success && x.data.employee_id === erpEmployeeId)?.data;
  if (!v) return null;
  return {
    erpEmployeeId: v.employee_id,
    month: v.month ? v.month.slice(0, 7) : month,
    presentDays: toNum(v.present_days),
    absentDays: toNum(v.absent_days),
    halfDays: toNum(v.half_days),
    manualHalfDays: toNum(v.manual_half_days),
    holidays: toNum(v.holidays),
    weeklyOffs: toNum(v.weekly_offs),
    offDayDuties: toNum(v.off_day_duties),
    pendingDays: toNum(v.pending_days),
    smallLates: toNum(v.small_lates),
    bigLates: toNum(v.big_lates),
    lateDeductionDays: toNum(v.late_deduction_days),
    overtimeNormalMin: toInt(v.overtime_normal_min),
    overtimeOffDayMin: toInt(v.overtime_off_day_min),
    overtimeDays: toNum(v.overtime_days),
    payableDays: toNumOrNull(v.payable_days),
    offDayDutyRate: rawString(v.off_day_duty_rate),
    offDayDutyPayPoisha: poishaOrNull(v.off_day_duty_pay),
    locked: toBool(v.locked),
  };
}

const scope = z.enum(['branch', 'employee']);
const shiftRow = z
  .object({ id, scope, branch_id: optId, employee_id: optId, start_time: z.string(), end_time: z.string(), grace_minutes: num, updated_at: str })
  .passthrough();

export function mapShiftRule(raw: unknown): ErpShiftRule | null {
  const r = shiftRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  return {
    erpId: v.id,
    scope: v.scope,
    erpBranchId: v.branch_id ?? null,
    erpEmployeeId: v.employee_id ?? null,
    start: hhmm(v.start_time),
    end: hhmm(v.end_time),
    graceMin: toNumOrNull(v.grace_minutes),
    updatedAt: v.updated_at ?? null,
  };
}

const shiftDefaults = z.object({ start_time: z.string(), end_time: z.string(), grace_minutes: num }).passthrough();

/** GET /shifts (E-34): the rules and the ERP defaults (top level `defaults`, or `meta.defaults`). */
export function mapShifts(raw: unknown): ErpShifts {
  const b = (raw ?? {}) as { defaults?: unknown; meta?: { defaults?: unknown } | null };
  const d = shiftDefaults.safeParse(b.defaults ?? b.meta?.defaults);
  return {
    items: listOf(raw, mapShiftRule),
    defaults: d.success ? { start: hhmm(d.data.start_time), end: hhmm(d.data.end_time), graceMin: toNumOrNull(d.data.grace_minutes) } : null,
  };
}

const weeklyRow = z.object({ id, scope, branch_id: optId, employee_id: optId, weekdays: z.array(z.unknown()) }).passthrough();

export function mapWeeklyOffRule(raw: unknown): ErpWeeklyOffRule | null {
  const r = weeklyRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const days = v.weekdays.map(weekdayNumber).filter((d): d is number => d !== null);
  return { erpId: v.id, scope: v.scope, erpBranchId: v.branch_id ?? null, erpEmployeeId: v.employee_id ?? null, weekdays: [...new Set(days)].sort((a, b) => a - b) };
}

export const mapWeeklyOffs = (raw: unknown): ErpWeeklyOffRule[] => listOf(raw, mapWeeklyOffRule);

const holidayRow = z.object({ date: z.string().min(10), name: z.string().nullable().optional(), branch_ids: z.array(id).nullable().optional() }).passthrough();

export function mapHoliday(raw: unknown): ErpHoliday | null {
  const r = holidayRow.safeParse(raw);
  if (!r.success) return null;
  return { date: ymd(r.data.date), name: r.data.name ?? '', erpBranchIds: r.data.branch_ids ?? [] };
}

export const mapHolidays = (raw: unknown): ErpHoliday[] => listOf(raw, mapHoliday);

const rulesRow = z.object({ employee_id: id, off_day_duty_rate: num, is_default: bool }).passthrough();

/** `hr-employee-rules` (E-34): the row of `erpEmployeeId`. */
export function mapEmployeeRules(raw: unknown, erpEmployeeId: string): ErpEmployeeRules | null {
  const v = rowsOf(raw)
    .map((x) => rulesRow.safeParse(x))
    .find((x) => x.success && x.data.employee_id === erpEmployeeId)?.data;
  return v ? { erpEmployeeId: v.employee_id, offDayDutyRate: rawString(v.off_day_duty_rate), isDefault: toBool(v.is_default) } : null;
}

const planRow = z.object({ employee_id: optId, date: z.string().min(10), choice: z.enum(['work', 'off']), chosen_at: str, source: str }).passthrough();

/** `off-day-plans` (E-35). */
export function mapOffDayPlan(raw: unknown): ErpOffDayPlan | null {
  const r = planRow.safeParse(raw);
  if (!r.success) return null;
  return { date: ymd(r.data.date), plan: r.data.choice, chosenAt: r.data.chosen_at ?? null, source: r.data.source ?? null };
}

export const mapOffDayPlans = (raw: unknown): ErpOffDayPlan[] => listOf(raw, mapOffDayPlan);

type Obj = Record<string, unknown> | null | undefined;
const obj = z.record(z.string(), z.unknown()).nullable().optional();
const payslipRow = z
  .object({
    employee_id: id,
    month: z.string().min(7),
    status: str,
    finalized_at: str,
    components: obj,
    gross: money,
    per_day_rate: money,
    attendance: obj,
    deductions: obj,
    additions: obj,
    advance: obj,
    net: money,
    paid: money,
    unpaid: money,
    updated_at: str,
  })
  .passthrough();

const mOf = (o: Obj, k: string) => poisha((o?.[k] ?? null) as string | number | null);
const nOf = (o: Obj, k: string) => toNum((o?.[k] ?? null) as string | number | null);

/** One `payroll/{y}/{m}/lines` row (E-36). Amounts are the ERP's; FOS only converts taka strings to poisha. */
export function mapPayslip(raw: unknown): ErpPayslip | null {
  const r = payslipRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const a = v.attendance;
  const d = v.deductions;
  const ad = v.additions;
  const adv = v.advance;
  return {
    erpEmployeeId: v.employee_id,
    month: v.month.slice(0, 7),
    status: v.status === 'finalized' ? 'finalized' : 'draft',
    finalizedAt: v.finalized_at ?? null,
    components: Object.entries(v.components ?? {}).map(([key, val]) => ({ key, amountPoisha: poisha(val as string | number | null) })),
    grossPoisha: poisha(v.gross),
    perDayRatePoisha: poisha(v.per_day_rate),
    attendance: {
      daysInMonth: nOf(a, 'days_in_month'),
      notEmployedDays: nOf(a, 'not_employed_days'),
      absentDays: nOf(a, 'absent_days'),
      halfDays: nOf(a, 'half_days'),
      smallLates: nOf(a, 'small_lates'),
      smallLateDeductionDays: nOf(a, 'small_late_deduction_days'),
      holidays: nOf(a, 'holidays'),
      weeklyOffs: nOf(a, 'weekly_offs'),
      offDayDuties: nOf(a, 'off_day_duties'),
      pendingDays: nOf(a, 'pending_days'),
    },
    deductions: {
      absentPoisha: mOf(d, 'absent'),
      halfDayPoisha: mOf(d, 'half_day'),
      latePoisha: mOf(d, 'late'),
      notEmployedPoisha: mOf(d, 'not_employed'),
      totalPoisha: mOf(d, 'total'),
      appliedPoisha: mOf(d, 'applied'),
      capped: toBool((d?.capped ?? null) as boolean | null),
    },
    additions: { offDayPayPoisha: mOf(ad, 'off_day_pay'), performanceBonusPoisha: mOf(ad, 'performance_bonus'), overtimeBonusPoisha: mOf(ad, 'overtime_bonus'), totalPoisha: mOf(ad, 'total') },
    advance: { outstandingPoisha: mOf(adv, 'outstanding'), plannedPoisha: mOf(adv, 'planned'), deductionPoisha: mOf(adv, 'deduction'), carriedForwardPoisha: mOf(adv, 'carried_forward') },
    netPoisha: poisha(v.net),
    paidPoisha: poisha(v.paid),
    unpaidPoisha: poisha(v.unpaid),
    updatedAt: v.updated_at ?? null,
  };
}

export const mapPayslips = (raw: unknown): ErpPayslip[] => listOf(raw, mapPayslip);

const advanceRow = z.object({ id, employee_id: optId, date: z.string().min(10), amount: money, planned_monthly_deduction: money, notes: str }).passthrough();
const balanceRow = z.object({ employee_id: id, advanced: money, recovered: money, outstanding: money, planned_next_deduction: money }).passthrough();

/** GET /advances (E-36): the employee's advances and balance (`balances[]`). */
export function mapAdvances(raw: unknown, erpEmployeeId: string): ErpAdvances {
  const b = (raw ?? {}) as { balances?: unknown };
  const items = rowsOf(raw).flatMap((x) => {
    const r = advanceRow.safeParse(x);
    if (!r.success || (r.data.employee_id && r.data.employee_id !== erpEmployeeId)) return [];
    const v = r.data;
    return [{ erpAdvanceId: v.id, date: ymd(v.date), amountPoisha: poisha(v.amount), plannedMonthlyDeductionPoisha: poisha(v.planned_monthly_deduction), notes: v.notes ?? null }];
  });
  const bal = (Array.isArray(b.balances) ? b.balances : []).map((x) => balanceRow.safeParse(x)).find((x) => x.success && x.data.employee_id === erpEmployeeId)?.data;
  return {
    items,
    balance: bal
      ? { advancedPoisha: poisha(bal.advanced), recoveredPoisha: poisha(bal.recovered), outstandingPoisha: poisha(bal.outstanding), plannedNextDeductionPoisha: poisha(bal.planned_next_deduction) }
      : null,
  };
}

const targetRow = z.object({ employee_id: id, month: z.string().min(7), sales_target: money, collection_target: money, notes: str, updated_at: str }).passthrough();

/** `employee-targets` (E-37): the row of the employee and month; none = no target (both null). */
export function mapEmployeeTarget(raw: unknown, erpEmployeeId: string, month: string): ErpEmployeeTarget {
  const v = rowsOf(raw)
    .map((x) => targetRow.safeParse(x))
    .find((x) => x.success && x.data.employee_id === erpEmployeeId && x.data.month.slice(0, 7) === month)?.data;
  if (!v) return { erpEmployeeId, month, salesTargetPoisha: null, collectionTargetPoisha: null, notes: null, updatedAt: null };
  return { erpEmployeeId, month, salesTargetPoisha: poishaOrNull(v.sales_target), collectionTargetPoisha: poishaOrNull(v.collection_target), notes: v.notes ?? null, updatedAt: v.updated_at ?? null };
}

const perfBranch = z.object({ branch_id: id, branch_name: str, sales: money, sales_count: num, collections: money }).passthrough();
const perfRow = z
  .object({
    employee_id: id,
    month: z.string().min(7),
    sales_target: money,
    collection_target: money,
    sales: money,
    collections: money,
    sales_achievement_pct: num,
    collection_achievement_pct: num,
    branches: z.array(z.unknown()).nullable().optional(),
  })
  .passthrough();

/** `employee-performance` (E-37): sales and collections attributed to the employee in the month, per branch. */
export function mapEmployeePerformance(raw: unknown, erpEmployeeId: string, month: string): ErpEmployeePerformance {
  const v = rowsOf(raw)
    .map((x) => perfRow.safeParse(x))
    .find((x) => x.success && x.data.employee_id === erpEmployeeId)?.data;
  if (!v)
    return { erpEmployeeId, month, salesTargetPoisha: null, collectionTargetPoisha: null, salesPoisha: 0, collectionsPoisha: 0, salesAchievementPct: null, collectionAchievementPct: null, branches: [] };
  return {
    erpEmployeeId,
    month: v.month.slice(0, 7),
    salesTargetPoisha: poishaOrNull(v.sales_target),
    collectionTargetPoisha: poishaOrNull(v.collection_target),
    salesPoisha: poisha(v.sales),
    collectionsPoisha: poisha(v.collections),
    salesAchievementPct: toNumOrNull(v.sales_achievement_pct),
    collectionAchievementPct: toNumOrNull(v.collection_achievement_pct),
    branches: (v.branches ?? []).flatMap((b) => {
      const x = perfBranch.safeParse(b);
      return x.success
        ? [{ erpBranchId: x.data.branch_id, erpBranchName: x.data.branch_name ?? null, salesPoisha: poisha(x.data.sales), salesCount: toInt(x.data.sales_count), collectionsPoisha: poisha(x.data.collections) }]
        : [];
    }),
  };
}

/** 1.62.0 (FR-HR-012): `employee-performance` without `employee_id`: one row per employee of the month. */
export function mapEmployeePerformanceList(raw: unknown, month: string): ErpEmployeePerformance[] {
  return rowsOf(raw).flatMap((r) => {
    const v = perfRow.safeParse(r);
    return v.success ? [mapEmployeePerformance({ data: [r] }, v.data.employee_id, month)] : [];
  });
}

const rec = z.record(z.string(), z.unknown());
const kindOf = (raw: unknown): ErpPerformanceKind => {
  const k = rec.safeParse(raw);
  const v = k.success ? k.data : {};
  return { amountPoisha: poisha(v.amount as string), fieldAppPoisha: poisha(v.field_app as string), officePoisha: poisha(v.office as string), paymentCount: toInt(v.payment_count as number) };
};

function figuresOf(raw: unknown): ErpPerformanceFigures {
  const f = rec.safeParse(raw);
  const v = f.success ? f.data : {};
  const s = rec.safeParse(v.sales);
  const sales = s.success ? s.data : {};
  const c = rec.safeParse(v.collections);
  const col = c.success ? c.data : {};
  const typed = (x: unknown) => poisha((rec.safeParse(x).success ? (x as Record<string, unknown>).amount : 0) as string);
  return {
    sales: { count: toInt(sales.count as number), amountPoisha: poisha(sales.amount as string), cashPoisha: typed(sales.cash), creditPoisha: typed(sales.credit), installmentPoisha: typed(sales.installment) },
    collections: {
      amountPoisha: poisha(col.amount as string),
      fieldAppPoisha: poisha(col.field_app as string),
      officePoisha: poisha(col.office as string),
      downPayment: kindOf(col.down_payment),
      atSale: kindOf(col.at_sale),
      installment: kindOf(col.installment),
      due: kindOf(col.due),
    },
  };
}

const perfEmployee = z.object({ employee_id: id, employee_code: str, name: str }).passthrough();
const perfReportBranch = z.object({ branch_id: id, branch_code: str, branch_name: str, employees: z.array(z.unknown()).nullable().optional() }).passthrough();

/** 1.62.0 (E-40): `GET /performance`; money arrives as decimal strings, rows that do not parse are left out. */
export function mapPerformance(raw: unknown): ErpPerformance {
  const d = rec.safeParse(raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw);
  const v = d.success ? d.data : {};
  return {
    from: typeof v.from === 'string' ? v.from : '',
    to: typeof v.to === 'string' ? v.to : '',
    totals: figuresOf(v.totals),
    branches: (Array.isArray(v.branches) ? v.branches : []).flatMap((b) => {
      const x = perfReportBranch.safeParse(b);
      if (!x.success) return [];
      const r = b as Record<string, unknown>;
      return [
        {
          erpBranchId: x.data.branch_id,
          branchCode: x.data.branch_code ?? null,
          branchName: x.data.branch_name ?? null,
          totals: figuresOf(r.totals),
          unattributed: figuresOf(r.unattributed),
          employees: (x.data.employees ?? []).flatMap((e) => {
            const y = perfEmployee.safeParse(e);
            return y.success ? [{ erpEmployeeId: y.data.employee_id, employeeCode: y.data.employee_code ?? null, name: y.data.name ?? null, ...figuresOf(e) }] : [];
          }),
        },
      ];
    }),
  };
}
