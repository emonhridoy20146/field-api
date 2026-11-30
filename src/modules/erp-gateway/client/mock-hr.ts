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
  ErpHrApi,
  ErpHrWriteResult,
  ErpOffDayPlan,
  ErpPayslip,
  ErpShift,
} from '../types.js';
import { ErpUnavailableError } from '../types.js';
import {
  mapAdvance,
  mapAttendanceDays,
  mapAttendanceSummary,
  mapEmployeePerformance,
  mapEmployeeRules,
  mapEmployeeTarget,
  mapHolidays,
  mapPayslips,
  mapShifts,
} from '../mappers/laravel-hr-v1.js';

type HrFail = 'transient' | 'auth' | 'reject';

/**
 * 1.59.0 (ADR-077): the ERP HR attendance v2 + payroll v2 API in memory, for ERP_MODE=mock and tests. Seeded with
 * ERP-shaped JSON (test/fixtures/erp/v1/hr.*.json) through the real mappers. `enabled = false` behaves like an ERP
 * with HR_ATTENDANCE_V2_ENABLED / PAYROLL_V2_ENABLED off (404 on every call).
 */
export class MockErpHr implements ErpHrApi {
  enabled = true;
  unavailable = false;
  events = new Map<string, ErpAttendanceEventInput>();
  corrections: ErpAttendanceCorrectionInput[] = [];
  days = new Map<string, ErpAttendanceDay>();
  summaries = new Map<string, ErpAttendanceSummary>();
  shifts: ErpShift[] = [];
  holidays: ErpHoliday[] = [];
  rules = new Map<string, ErpEmployeeRules>();
  plans = new Map<string, ErpOffDayPlan>();
  payslips: ErpPayslip[] = [];
  advances = new Map<string, ErpAdvance[]>();
  targets = new Map<string, ErpEmployeeTarget>();
  performance = new Map<string, ErpEmployeePerformance>();
  /** Employees the ERP knows; an event for another one is refused 422 EMPLOYEE_NOT_FOUND. Empty = any. */
  employees = new Set<string>();
  calls = { postEvent: 0, correct: 0, reads: 0 };
  private failQueue: HrFail[] = [];

  seedLaravel(d: {
    days?: unknown;
    summary?: unknown;
    shifts?: unknown;
    holidays?: unknown;
    rules?: unknown[];
    payroll?: unknown;
    advances?: unknown;
    target?: unknown;
    performance?: unknown;
  }): this {
    for (const x of d.days ? mapAttendanceDays(d.days) : []) this.days.set(`${x.erpEmployeeId}:${x.date}`, x);
    const sum = d.summary ? mapAttendanceSummary(d.summary) : null;
    if (sum) this.summaries.set(`${sum.erpEmployeeId}:${sum.month}`, sum);
    if (d.shifts) this.shifts = mapShifts(d.shifts);
    if (d.holidays) this.holidays = mapHolidays(d.holidays);
    for (const r of d.rules ?? []) {
      const m = mapEmployeeRules(r);
      if (m) this.rules.set(m.erpEmployeeId, m);
    }
    if (d.payroll) this.payslips.push(...mapPayslips(d.payroll));
    for (const a of d.advances ? mapAdvancesWithEmployee(d.advances) : []) this.advances.set(a.employee, [...(this.advances.get(a.employee) ?? []), a.advance]);
    const t = d.target ? mapEmployeeTarget(d.target) : null;
    if (t) this.targets.set(`${t.erpEmployeeId}:${t.month}`, t);
    const p = d.performance ? mapEmployeePerformance(d.performance) : null;
    if (p) this.performance.set(`${p.erpEmployeeId}:${p.month}`, p);
    return this;
  }

  failNext(...modes: HrFail[]): void {
    this.failQueue.push(...modes);
  }

  private read<T>(v: () => T): Promise<T | null> {
    this.calls.reads++;
    if (this.unavailable) return Promise.reject(new ErpUnavailableError('mock ERP unavailable'));
    if (!this.enabled) return Promise.resolve(null);
    return Promise.resolve(structuredClone(v()));
  }

  private write(apply: () => ErpHrWriteResult): Promise<ErpHrWriteResult> {
    if (this.unavailable) return Promise.resolve({ kind: 'transient', error: 'mock ERP unavailable' });
    if (!this.enabled) return Promise.resolve({ kind: 'fatal', code: 'NOT_ENABLED', error: 'ERP HR API not enabled (404)' });
    const f = this.failQueue.shift();
    if (f === 'transient') return Promise.resolve({ kind: 'transient', error: 'ERP 503' });
    if (f === 'auth') return Promise.resolve({ kind: 'fatal', code: 'AUTH', error: 'ERP auth failed (403)' });
    if (f === 'reject') return Promise.resolve({ kind: 'rejected', status: 422, code: 'ERP_VALIDATION', message: 'refused by test' });
    return Promise.resolve(apply());
  }

  postAttendanceEvent(i: ErpAttendanceEventInput) {
    this.calls.postEvent++;
    return this.write(() => {
      if (this.employees.size && !this.employees.has(i.erpEmployeeId)) return { kind: 'rejected', status: 422, code: 'EMPLOYEE_NOT_FOUND', message: 'unknown employee' };
      const prior = this.events.get(i.clientId);
      if (prior) return { kind: 'ok', erpId: `ae-${i.clientId}`, replay: true };
      this.events.set(i.clientId, structuredClone(i));
      return { kind: 'ok', erpId: `ae-${i.clientId}`, replay: false };
    });
  }

  correctAttendanceDay(i: ErpAttendanceCorrectionInput) {
    this.calls.correct++;
    return this.write(() => {
      this.corrections.push(structuredClone(i));
      const key = `${i.erpEmployeeId}:${i.date}`;
      const d = this.days.get(key);
      if (d) this.days.set(key, { ...d, corrected: true });
      return { kind: 'ok', erpId: key, replay: false };
    });
  }

  listAttendanceDays(q: { erpEmployeeId: string; from: string; to: string }) {
    return this.read(() => [...this.days.values()].filter((d) => d.erpEmployeeId === q.erpEmployeeId && d.date >= q.from && d.date <= q.to).sort((a, b) => a.date.localeCompare(b.date)));
  }

  getAttendanceSummary(q: { erpEmployeeId: string; month: string }) {
    return this.read(() => this.summaries.get(`${q.erpEmployeeId}:${q.month}`) ?? null);
  }

  listShifts() {
    return this.read(() => this.shifts);
  }

  listHolidays(q: { year: number }) {
    return this.read(() => this.holidays.filter((h) => h.date.startsWith(`${q.year}-`)));
  }

  getEmployeeRules(id: string) {
    return this.read(() => this.rules.get(id) ?? null);
  }

  putEmployeeRules(id: string, i: { erpShiftId: string | null; weeklyOffs: number[] }) {
    return this.write(() => {
      const shift = i.erpShiftId ? (this.shifts.find((s) => s.erpShiftId === i.erpShiftId) ?? null) : null;
      if (i.erpShiftId && !shift) return { kind: 'rejected', status: 422, code: 'SHIFT_NOT_FOUND', message: 'unknown shift' };
      this.rules.set(id, { erpEmployeeId: id, shift, weeklyOffs: [...i.weeklyOffs].sort(), updatedAt: new Date(0).toISOString() });
      return { kind: 'ok', erpId: id, replay: false };
    });
  }

  listOffDayPlans(q: { erpEmployeeId: string; month: string }) {
    return this.read(() =>
      [...this.plans.entries()]
        .filter(([k]) => k.startsWith(`${q.erpEmployeeId}:${q.month}`))
        .map(([, v]) => v)
        .sort((a, b) => a.date.localeCompare(b.date)),
    );
  }

  putOffDayPlan(id: string, date: string, i: { plan: 'work' | 'off'; note: string | null }) {
    return this.write(() => {
      this.plans.set(`${id}:${date}`, { date, plan: i.plan, status: 'pending', note: i.note, updatedAt: null });
      return { kind: 'ok', erpId: `${id}:${date}`, replay: false };
    });
  }

  listPayslips(q: { erpEmployeeId: string; month: string }) {
    return this.read(() => this.payslips.filter((p) => p.erpEmployeeId === q.erpEmployeeId && p.month === q.month));
  }

  listAdvances(q: { erpEmployeeId: string }) {
    return this.read(() => this.advances.get(q.erpEmployeeId) ?? []);
  }

  getEmployeeTarget(q: { erpEmployeeId: string; month: string }) {
    return this.read(() => this.targets.get(`${q.erpEmployeeId}:${q.month}`) ?? null);
  }

  putEmployeeTarget(i: { erpEmployeeId: string; month: string; targetPoisha: number; branches: { erpBranchId: string; targetPoisha: number }[] }) {
    return this.write(() => {
      this.targets.set(`${i.erpEmployeeId}:${i.month}`, { erpEmployeeId: i.erpEmployeeId, month: i.month, targetPoisha: i.targetPoisha, branches: i.branches, updatedAt: null });
      const p = this.performance.get(`${i.erpEmployeeId}:${i.month}`);
      if (p) this.performance.set(`${i.erpEmployeeId}:${i.month}`, { ...p, targetPoisha: i.targetPoisha });
      return { kind: 'ok', erpId: `${i.erpEmployeeId}:${i.month}`, replay: false };
    });
  }

  getEmployeePerformance(q: { erpEmployeeId: string; month: string }) {
    return this.read(() => this.performance.get(`${q.erpEmployeeId}:${q.month}`) ?? null);
  }
}

/** Advances fixture rows carry `employee_id`; the internal type does not (the caller asked for one employee). */
function mapAdvancesWithEmployee(raw: unknown): { employee: string; advance: ErpAdvance }[] {
  const rows = (raw as { data?: { employee_id?: unknown }[] }).data ?? [];
  return rows.flatMap((r) => {
    const advance = mapAdvance(r);
    return advance ? [{ employee: String(r.employee_id ?? ''), advance }] : [];
  });
}
