/**
 * 1.59.0 (FR-HR-001..006, ADR-077): Howlader ERP HR attendance v2 + payroll v2 (`/api/field/v1`) ↔ internal types.
 * Like laravel-v1.ts, the only place that knows the ERP's field names for HR. The shapes follow the ERP field API
 * README and docs/hr of howlader-ERP main e2ff313 as relayed to field-api; every field this file reads is listed as
 * ASSUMPTION E-30..E-38 in docs/erp-integration-spec.md §9 until a contract test against the real ERP confirms it.
 *
 * Reading rules: unknown fields are ignored; a row that cannot be read is dropped (the rest of the page is used);
 * money is a decimal string ("1250.00") or a number of taka and becomes integer poisha.
 */
import { z } from 'zod';
import { decimalToPoisha, poishaToDecimal } from '../../../core/money/index.js';
import type {
  ErpAdvance,
  ErpAttendanceCorrectionInput,
  ErpAttendanceDay,
  ErpAttendanceEventInput,
  ErpAttendanceSummary,
  ErpEmployeePerformance,
  ErpEmployeeRules,
  ErpEmployeeTarget,
  ErpHoliday,
  ErpHrWriteResult,
  ErpLateKind,
  ErpOffDayPlan,
  ErpPayslip,
  ErpShift,
} from '../types.js';

const id = z.union([z.string(), z.number()]).transform(String);
const str = z.string().nullable().optional();
const int = z.union([z.number(), z.string()]).nullable().optional();
const money = z.union([z.string(), z.number()]).nullable().optional();
const bool = z.union([z.boolean(), z.number(), z.string()]).nullable().optional();

const toInt = (v: number | string | null | undefined): number => {
  const n = typeof v === 'string' ? Number(v) : (v ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
};
const toBool = (v: boolean | number | string | null | undefined): boolean => v === true || v === 1 || v === '1' || v === 'true';
const poisha = (v: string | number | null | undefined): number => {
  try {
    return decimalToPoisha(v ?? null);
  } catch {
    return 0;
  }
};
/** "09:00:00" / "09:00" → "09:00". */
const hhmm = (v: string | null | undefined): string => (v ? v.slice(0, 5) : '00:00');
/** "2026-11-30" or "2026-11-30T…" → "2026-11-30". */
const ymd = (v: string): string => v.slice(0, 10);

const dataOf = (raw: unknown): unknown => (raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw);
const listOf = <T>(raw: unknown, one: (x: unknown) => T | null): T[] => {
  const d = dataOf(raw);
  return (Array.isArray(d) ? d : []).map(one).filter((x): x is T => x !== null);
};

// ---------------- writes ----------------

/** POST /attendance-events body (E-30). */
export function toAttendanceEventRequest(i: ErpAttendanceEventInput): Record<string, unknown> {
  return {
    client_id: i.clientId,
    employee_id: i.erpEmployeeId,
    type: i.type,
    occurred_at: i.at.toISOString(),
    source: i.source,
    device_time: i.deviceTime ? i.deviceTime.toISOString() : null,
    latitude: i.geo?.lat ?? null,
    longitude: i.geo?.lng ?? null,
    accuracy_m: i.geo ? Math.round(i.geo.accuracyM) : null,
    mock_location: i.geo?.mock ?? false,
    photo_ref: i.selfieRef,
    flags: i.flags,
  };
}

/** PUT /attendance-days/{employee}/{date} body (E-31): the whole corrected day and why. */
export function toAttendanceCorrectionRequest(i: ErpAttendanceCorrectionInput): Record<string, unknown> {
  return {
    reason: i.reason,
    corrected_by: i.correctedBy,
    events: i.events.map((e) => ({ client_id: e.clientId, type: e.type, occurred_at: e.at.toISOString(), source: e.source })),
  };
}

export function toEmployeeRulesRequest(i: { erpShiftId: string | null; weeklyOffs: number[] }): Record<string, unknown> {
  return { shift_id: i.erpShiftId, weekly_offs: i.weeklyOffs };
}

export function toOffDayPlanRequest(i: { plan: 'work' | 'off'; note: string | null }): Record<string, unknown> {
  return { plan: i.plan, note: i.note };
}

export function toEmployeeTargetRequest(i: { targetPoisha: number; branches: { erpBranchId: string; targetPoisha: number }[] }): Record<string, unknown> {
  return { amount: poishaToDecimal(i.targetPoisha), branches: i.branches.map((b) => ({ branch_id: b.erpBranchId, amount: poishaToDecimal(b.targetPoisha) })) };
}

/**
 * Any HR write answer → result. 200/201 ok (`data.id`, `meta.replay` or `data.replay`); 401/403 = the integration user
 * lacks `field-api.hr-write` (fatal AUTH: retrying does not help); 404 with no body = the ERP feature is off;
 * 409 CONCURRENT_REQUEST, 429, 5xx = transient; other 4xx = rejected with the ERP's code and message.
 */
export function mapHrWrite(status: number, body: unknown, retryAfter: string | null): ErpHrWriteResult {
  const b = (body ?? {}) as { message?: string; data?: { id?: unknown; replay?: unknown } | null; meta?: { replay?: unknown } | null; error?: { code?: string } };
  if (status >= 200 && status < 300) {
    const rawId = b.data?.id;
    return {
      kind: 'ok',
      erpId: rawId === undefined || rawId === null ? null : String(rawId),
      replay: toBool((b.meta?.replay ?? b.data?.replay ?? status === 200) as boolean),
      data: b.data ?? null,
    };
  }
  if (status === 401 || status === 403) return { kind: 'fatal', code: 'AUTH', error: `ERP auth failed (${status})` };
  if (status === 404 && !b.error?.code && !b.message) return { kind: 'fatal', code: 'NOT_ENABLED', error: 'ERP HR API not enabled (404)' };
  if (status === 409 && b.error?.code === 'CONCURRENT_REQUEST') return { kind: 'transient', error: 'concurrent request', retryAfterSec: 5 };
  if (status === 429) return { kind: 'transient', error: 'rate limited', retryAfterSec: Number(retryAfter) || 30 };
  if (status >= 500) return { kind: 'transient', error: `ERP ${status}` };
  return { kind: 'rejected', status, code: b.error?.code ?? (status === 422 ? 'ERP_VALIDATION' : `HTTP_${status}`), message: (b.message ?? `ERP ${status}`).slice(0, 300) };
}

// ---------------- reads ----------------

const LATE_KINDS = new Set<ErpLateKind>(['none', 'small', 'big']);

const dayRow = z
  .object({
    employee_id: id,
    date: z.string().min(10),
    status: str,
    first_in: str,
    last_out: str,
    late_minutes: int,
    late_kind: str,
    half_day: bool,
    off_day_duty: bool,
    overtime_minutes: int,
    duty_minutes: int,
    corrected: bool,
    updated_at: str,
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
    status: v.status ?? 'unknown',
    firstIn: v.first_in ?? null,
    lastOut: v.last_out ?? null,
    lateMin: toInt(v.late_minutes),
    lateKind: LATE_KINDS.has(kind) ? kind : 'none',
    halfDay: toBool(v.half_day),
    offDayDuty: toBool(v.off_day_duty),
    overtimeMin: toInt(v.overtime_minutes),
    dutyMin: toInt(v.duty_minutes),
    corrected: toBool(v.corrected),
    updatedAt: v.updated_at ?? null,
  };
}

export const mapAttendanceDays = (raw: unknown): ErpAttendanceDay[] => listOf(raw, mapAttendanceDay);

const summaryRow = z
  .object({
    employee_id: id,
    month: z.string().min(7),
    present_days: int,
    absent_days: int,
    leave_days: int,
    holidays: int,
    weekly_offs: int,
    late_days: int,
    small_lates: int,
    big_lates: int,
    half_days: int,
    late_absences: int,
    off_day_duties: int,
    overtime_minutes: int,
    deduction_days: z.union([z.number(), z.string()]).nullable().optional(),
  })
  .passthrough();

/** `attendance-summary` (E-33). Null when unreadable. */
export function mapAttendanceSummary(raw: unknown): ErpAttendanceSummary | null {
  const r = summaryRow.safeParse(dataOf(raw));
  if (!r.success) return null;
  const v = r.data;
  const ded = typeof v.deduction_days === 'string' ? Number(v.deduction_days) : (v.deduction_days ?? 0);
  return {
    erpEmployeeId: v.employee_id,
    month: v.month.slice(0, 7),
    presentDays: toInt(v.present_days),
    absentDays: toInt(v.absent_days),
    leaveDays: toInt(v.leave_days),
    holidays: toInt(v.holidays),
    weeklyOffs: toInt(v.weekly_offs),
    lateDays: toInt(v.late_days),
    smallLates: toInt(v.small_lates),
    bigLates: toInt(v.big_lates),
    halfDays: toInt(v.half_days),
    lateAbsences: toInt(v.late_absences),
    offDayDuties: toInt(v.off_day_duties),
    overtimeMin: toInt(v.overtime_minutes),
    deductionDays: Number.isFinite(ded) ? Math.round(ded * 2) / 2 : 0,
  };
}

const shiftRow = z
  .object({ id, name: z.string(), start_time: z.string(), end_time: z.string(), late_grace_minutes: int, max_break_minutes: int })
  .passthrough();

export function mapShift(raw: unknown): ErpShift | null {
  const r = shiftRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  return { erpShiftId: v.id, name: v.name, start: hhmm(v.start_time), end: hhmm(v.end_time), lateGraceMin: toInt(v.late_grace_minutes), maxBreakMin: toInt(v.max_break_minutes) };
}

export const mapShifts = (raw: unknown): ErpShift[] => listOf(raw, mapShift);

const holidayRow = z.object({ date: z.string().min(10), name: z.string().nullable().optional(), branch_ids: z.array(id).nullable().optional() }).passthrough();

export function mapHoliday(raw: unknown): ErpHoliday | null {
  const r = holidayRow.safeParse(raw);
  if (!r.success) return null;
  return { date: ymd(r.data.date), name: r.data.name ?? '', erpBranchIds: r.data.branch_ids ?? [] };
}

export const mapHolidays = (raw: unknown): ErpHoliday[] => listOf(raw, mapHoliday);

const weekdays = z.array(z.union([z.number(), z.string()])).nullable().optional();
const rulesRow = z.object({ employee_id: id, shift: z.unknown().optional(), weekly_offs: weekdays, updated_at: str }).passthrough();

/** `hr-employee-rules/{employee}` (E-34). */
export function mapEmployeeRules(raw: unknown): ErpEmployeeRules | null {
  const r = rulesRow.safeParse(dataOf(raw));
  if (!r.success) return null;
  const v = r.data;
  const offs = (v.weekly_offs ?? []).map((d) => toInt(d)).filter((d) => d >= 0 && d <= 6);
  return { erpEmployeeId: v.employee_id, shift: v.shift ? mapShift(v.shift) : null, weeklyOffs: [...new Set(offs)].sort(), updatedAt: v.updated_at ?? null };
}

const planRow = z.object({ date: z.string().min(10), plan: z.enum(['work', 'off']), status: str, note: str, updated_at: str }).passthrough();

/** `off-day-plans` (E-35). */
export function mapOffDayPlan(raw: unknown): ErpOffDayPlan | null {
  const r = planRow.safeParse(raw);
  if (!r.success) return null;
  const st = r.data.status;
  return {
    date: ymd(r.data.date),
    plan: r.data.plan,
    status: st === 'approved' || st === 'rejected' ? st : 'pending',
    note: r.data.note ?? null,
    updatedAt: r.data.updated_at ?? null,
  };
}

export const mapOffDayPlans = (raw: unknown): ErpOffDayPlan[] => listOf(raw, mapOffDayPlan);

const payLine = z.object({ label: z.string(), kind: z.enum(['earning', 'deduction']), amount: money }).passthrough();
const payslipRow = z
  .object({
    employee_id: id,
    year: z.union([z.number(), z.string()]),
    month: z.union([z.number(), z.string()]),
    status: str,
    gross: money,
    total_deductions: money,
    net: money,
    advance_recovered: money,
    paid_at: str,
    lines: z.array(z.unknown()).nullable().optional(),
  })
  .passthrough();

/** One `payroll/{y}/{m}/lines` row (E-36). Amounts are the ERP's; FOS only converts taka to poisha. */
export function mapPayslip(raw: unknown): ErpPayslip | null {
  const r = payslipRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const m = toInt(v.month);
  if (m < 1 || m > 12) return null;
  const status = v.status === 'final' || v.status === 'paid' ? v.status : 'draft';
  const lines = (v.lines ?? [])
    .map((l) => payLine.safeParse(l))
    .filter((x) => x.success)
    .map((x) => ({ label: x.data.label, kind: x.data.kind, amountPoisha: poisha(x.data.amount) }));
  return {
    erpEmployeeId: v.employee_id,
    month: `${toInt(v.year)}-${String(m).padStart(2, '0')}`,
    status,
    grossPoisha: poisha(v.gross),
    deductionsPoisha: poisha(v.total_deductions),
    netPoisha: poisha(v.net),
    advanceRecoveredPoisha: poisha(v.advance_recovered),
    paidAt: v.paid_at ?? null,
    lines,
  };
}

export const mapPayslips = (raw: unknown): ErpPayslip[] => listOf(raw, mapPayslip);

const advanceRow = z.object({ id, date: z.string().min(10), amount: money, recovered: money, outstanding: money, status: str }).passthrough();

export function mapAdvance(raw: unknown): ErpAdvance | null {
  const r = advanceRow.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  return { erpAdvanceId: v.id, date: ymd(v.date), amountPoisha: poisha(v.amount), recoveredPoisha: poisha(v.recovered), outstandingPoisha: poisha(v.outstanding), status: v.status ?? 'open' };
}

export const mapAdvances = (raw: unknown): ErpAdvance[] => listOf(raw, mapAdvance);

const targetRow = z
  .object({ employee_id: id, month: z.string().min(7), amount: money, branches: z.array(z.object({ branch_id: id, amount: money }).passthrough()).nullable().optional(), updated_at: str })
  .passthrough();

/** `employee-targets` (E-37). */
export function mapEmployeeTarget(raw: unknown): ErpEmployeeTarget | null {
  const r = targetRow.safeParse(dataOf(raw));
  if (!r.success) return null;
  const v = r.data;
  return {
    erpEmployeeId: v.employee_id,
    month: v.month.slice(0, 7),
    targetPoisha: poisha(v.amount),
    branches: (v.branches ?? []).map((b) => ({ erpBranchId: b.branch_id, targetPoisha: poisha(b.amount) })),
    updatedAt: v.updated_at ?? null,
  };
}

const perfBranch = z.object({ branch_id: id, target: money, achieved: money, payments_count: int }).passthrough();
const perfRow = z
  .object({ employee_id: id, month: z.string().min(7), target: money, achieved: money, payments_count: int, branches: z.array(z.unknown()).nullable().optional(), computed_at: str })
  .passthrough();

/** `employee-performance` (E-38): collections attributed to the employee in the month, per branch. */
export function mapEmployeePerformance(raw: unknown): ErpEmployeePerformance | null {
  const r = perfRow.safeParse(dataOf(raw));
  if (!r.success) return null;
  const v = r.data;
  return {
    erpEmployeeId: v.employee_id,
    month: v.month.slice(0, 7),
    targetPoisha: poisha(v.target),
    achievedPoisha: poisha(v.achieved),
    payments: toInt(v.payments_count),
    branches: (v.branches ?? [])
      .map((b) => perfBranch.safeParse(b))
      .filter((x) => x.success)
      .map((x) => ({ erpBranchId: x.data.branch_id, targetPoisha: poisha(x.data.target), achievedPoisha: poisha(x.data.achieved), payments: toInt(x.data.payments_count) })),
    computedAt: v.computed_at ?? null,
  };
}
