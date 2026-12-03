import type {
  ErpAdvances,
  ErpAttendanceCorrectionInput,
  ErpAttendanceOverrideInput,
  ErpAttendanceDay,
  ErpAttendanceEventInput,
  ErpAttendanceEventsResult,
  ErpAttendanceSummary,
  ErpEmployeePerformance,
  ErpEmployeeTargetInput,
  ErpPerformance,
  ErpEmployeeRules,
  ErpEmployeeTarget,
  ErpHoliday,
  ErpHrApi,
  ErpHrWriteResult,
  ErpOffDayPlan,
  ErpPayslip,
  ErpShifts,
  ErpWeeklyOffRule,
} from '../types.js';
import { ErpUnavailableError } from '../types.js';
import {
  mapAdvances,
  mapAttendanceDays,
  mapAttendanceSummary,
  mapEmployeePerformance,
  mapPerformance,
  mapEmployeeRules,
  mapEmployeeTarget,
  mapHolidays,
  mapOffDayPlans,
  mapPayslips,
  mapShifts,
  mapWeeklyOffs,
} from '../mappers/laravel-hr-v1.js';

type HrFail = 'transient' | 'auth' | 'reject';
const rows = (raw: unknown): Record<string, unknown>[] => ((raw as { data?: unknown } | null)?.data as Record<string, unknown>[] | undefined) ?? [];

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
  overrides: ErpAttendanceOverrideInput[] = [];
  days = new Map<string, ErpAttendanceDay>();
  summaries = new Map<string, ErpAttendanceSummary>();
  shifts: ErpShifts = { items: [], defaults: null };
  weeklyOffs: ErpWeeklyOffRule[] = [];
  holidays: ErpHoliday[] = [];
  rules = new Map<string, ErpEmployeeRules>();
  plans = new Map<string, ErpOffDayPlan>();
  payslips: ErpPayslip[] = [];
  advances = new Map<string, ErpAdvances>();
  targets = new Map<string, ErpEmployeeTarget>();
  performance = new Map<string, ErpEmployeePerformance>();
  /** 1.62.0 (E-40): what `GET /performance` answers (any period; `employee_id` filters the employees). */
  report: ErpPerformance | null = null;
  /** Employees the ERP knows; a batch naming another one is refused 422. Empty = any. */
  employees = new Set<string>();
  /** `<employee>:<date>` days the ERP has locked (payroll finalized): events accepted with `locked`, corrections 409. */
  lockedDays = new Set<string>();
  /** `<employee>:<date>` that are not off days: an off-day plan for them is refused NOT_OFF_DAY. */
  notOffDays = new Set<string>();
  calls = { postEvents: 0, correct: 0, override: 0, reads: 0 };
  private failQueue: HrFail[] = [];
  private seq = 900;

  seedLaravel(d: {
    days?: unknown;
    summary?: unknown;
    shifts?: unknown;
    weeklyOffs?: unknown;
    holidays?: unknown;
    rules?: unknown;
    plans?: unknown;
    payroll?: unknown;
    advances?: unknown;
    targets?: unknown;
    performance?: unknown;
    report?: unknown;
  }): this {
    for (const x of d.days ? mapAttendanceDays(d.days) : []) this.days.set(`${x.erpEmployeeId}:${x.date}`, x);
    for (const r of rows(d.summary)) {
      const s = mapAttendanceSummary({ data: [r] }, String(r.employee_id), String(r.month ?? ''));
      if (s) this.summaries.set(`${s.erpEmployeeId}:${s.month}`, s);
    }
    if (d.shifts) this.shifts = mapShifts(d.shifts);
    if (d.weeklyOffs) this.weeklyOffs = mapWeeklyOffs(d.weeklyOffs);
    if (d.holidays) this.holidays = mapHolidays(d.holidays);
    for (const r of rows(d.rules)) {
      const m = mapEmployeeRules({ data: [r] }, String(r.employee_id));
      if (m) this.rules.set(m.erpEmployeeId, m);
    }
    for (const r of rows(d.plans)) for (const p of mapOffDayPlans({ data: [r] })) this.plans.set(`${String(r.employee_id)}:${p.date}`, p);
    if (d.payroll) this.payslips.push(...mapPayslips(d.payroll));
    if (d.advances) {
      const balances = (d.advances as { balances?: { employee_id: unknown }[] }).balances ?? [];
      for (const e of new Set([...rows(d.advances), ...balances].map((r) => String(r.employee_id)))) this.advances.set(e, mapAdvances(d.advances, e));
    }
    for (const r of rows(d.targets)) {
      const t = mapEmployeeTarget({ data: [r] }, String(r.employee_id), String(r.month).slice(0, 7));
      this.targets.set(`${t.erpEmployeeId}:${t.month}`, t);
    }
    if (d.report) this.report = mapPerformance(d.report);
    for (const r of rows(d.performance)) {
      const p = mapEmployeePerformance({ data: [r] }, String(r.employee_id), String(r.month).slice(0, 7));
      this.performance.set(`${p.erpEmployeeId}:${p.month}`, p);
    }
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

  private gate(): Exclude<ErpHrWriteResult, { kind: 'ok' }> | null {
    if (this.unavailable) return { kind: 'transient', error: 'mock ERP unavailable' };
    if (!this.enabled) return { kind: 'fatal', code: 'NOT_ENABLED', error: 'ERP 404' };
    const f = this.failQueue.shift();
    if (f === 'transient') return { kind: 'transient', error: 'ERP 503' };
    if (f === 'auth') return { kind: 'fatal', code: 'AUTH', error: 'ERP auth failed (403)' };
    if (f === 'reject') return { kind: 'rejected', status: 422, code: 'VALIDATION_FAILED', message: 'refused by test' };
    return null;
  }

  private write(apply: () => ErpHrWriteResult): Promise<ErpHrWriteResult> {
    return Promise.resolve(this.gate() ?? apply());
  }

  postAttendanceEvents(events: ErpAttendanceEventInput[]): Promise<ErpAttendanceEventsResult> {
    this.calls.postEvents++;
    const g = this.gate();
    if (g) return Promise.resolve(g);
    if (events.length > 500) return Promise.resolve({ kind: 'rejected', status: 422, code: 'VALIDATION_FAILED', message: 'at most 500 events' });
    if (this.employees.size && events.some((e) => !this.employees.has(e.erpEmployeeId)))
      return Promise.resolve({ kind: 'rejected', status: 422, code: 'VALIDATION_FAILED', message: 'unknown employee' });
    const items = events.map((e) => {
      const date = new Date(e.at.getTime() + 6 * 3_600_000).toISOString().slice(0, 10);
      const duplicate = this.events.has(e.clientId);
      if (!duplicate) this.events.set(e.clientId, structuredClone(e));
      return { clientId: e.clientId, status: duplicate ? ('duplicate' as const) : ('created' as const), erpId: `ae-${e.clientId}`, attendanceDate: date, locked: this.lockedDays.has(`${e.erpEmployeeId}:${date}`) };
    });
    return Promise.resolve({ kind: 'ok', items });
  }

  correctAttendanceDay(i: ErpAttendanceCorrectionInput) {
    this.calls.correct++;
    return this.write(() => {
      const key = `${i.erpEmployeeId}:${i.date}`;
      if (this.lockedDays.has(key)) return { kind: 'rejected', status: 409, code: 'LOCKED', message: 'payroll month is locked' };
      this.corrections.push(structuredClone(i));
      const d = this.days.get(key);
      if (d) this.days.set(key, { ...d, source: 'correction', correction: { status: 'auto', reason: i.reason, byName: i.actorName, at: null, channel: 'field_api' } });
      return { kind: 'ok', erpId: key, replay: false };
    });
  }

  /** 1.60.0 (FR-ATT-017): the override goes to the same endpoint as a correction, with a status and no times. */
  overrideAttendanceDay(i: ErpAttendanceOverrideInput) {
    this.calls.override++;
    return this.write(() => {
      const key = `${i.erpEmployeeId}:${i.date}`;
      if (this.lockedDays.has(key)) return { kind: 'rejected', status: 409, code: 'LOCKED', message: 'payroll month is locked' };
      this.overrides.push(structuredClone(i));
      return { kind: 'ok', erpId: key, replay: false };
    });
  }

  listAttendanceDays(q: { erpEmployeeId: string; from: string; to: string }) {
    return this.read(() =>
      [...this.days.values()]
        .filter((d) => d.erpEmployeeId === q.erpEmployeeId && d.date >= q.from && d.date <= q.to)
        .map((d) => (this.lockedDays.has(`${d.erpEmployeeId}:${d.date}`) ? { ...d, locked: true } : d))
        .sort((a, b) => a.date.localeCompare(b.date)),
    );
  }

  getAttendanceSummary(q: { erpEmployeeId: string; month: string }) {
    return this.read(() => this.summaries.get(`${q.erpEmployeeId}:${q.month}`) ?? null);
  }

  listShifts() {
    return this.read(() => this.shifts);
  }

  putEmployeeShift(id: string, shift: { start: string; end: string; graceMin: number | null } | null) {
    return this.write(() => {
      this.shifts.items = this.shifts.items.filter((r) => !(r.scope === 'employee' && r.erpEmployeeId === id));
      if (shift) this.shifts.items.push({ erpId: String(++this.seq), scope: 'employee', erpBranchId: null, erpEmployeeId: id, start: shift.start, end: shift.end, graceMin: shift.graceMin, updatedAt: null });
      return { kind: 'ok', erpId: id, replay: false };
    });
  }

  listWeeklyOffs() {
    return this.read(() => this.weeklyOffs);
  }

  putEmployeeWeeklyOffs(id: string, weekdays: number[] | null) {
    return this.write(() => {
      this.weeklyOffs = this.weeklyOffs.filter((r) => !(r.scope === 'employee' && r.erpEmployeeId === id));
      if (weekdays) this.weeklyOffs.push({ erpId: String(++this.seq), scope: 'employee', erpBranchId: null, erpEmployeeId: id, weekdays: [...weekdays] });
      return { kind: 'ok', erpId: id, replay: false };
    });
  }

  listHolidays(q: { year: number }) {
    return this.read(() => this.holidays.filter((h) => h.date.startsWith(`${q.year}-`)));
  }

  getEmployeeRules(id: string) {
    return this.read(() => this.rules.get(id) ?? { erpEmployeeId: id, offDayDutyRate: null, isDefault: true });
  }

  putEmployeeRules(id: string, i: { offDayDutyRate: string | null }) {
    return this.write(() => {
      this.rules.set(id, { erpEmployeeId: id, offDayDutyRate: i.offDayDutyRate, isDefault: i.offDayDutyRate === null });
      return { kind: 'ok', erpId: id, replay: false };
    });
  }

  listOffDayPlans(q: { erpEmployeeId: string; from: string; to: string }) {
    return this.read(() =>
      [...this.plans.entries()]
        .filter(([k, p]) => k.startsWith(`${q.erpEmployeeId}:`) && p.date >= q.from && p.date <= q.to)
        .map(([, v]) => v)
        .sort((a, b) => a.date.localeCompare(b.date)),
    );
  }

  putOffDayPlan(i: { erpEmployeeId: string; date: string; plan: 'work' | 'off' }) {
    return this.write(() => {
      if (this.notOffDays.has(`${i.erpEmployeeId}:${i.date}`)) return { kind: 'rejected', status: 422, code: 'NOT_OFF_DAY', message: 'not an off day' };
      this.plans.set(`${i.erpEmployeeId}:${i.date}`, { date: i.date, plan: i.plan, chosenAt: null, source: 'field' });
      return { kind: 'ok', erpId: `${i.erpEmployeeId}:${i.date}`, replay: false };
    });
  }

  async listPayslips(q: { erpEmployeeId: string; month: string }) {
    return (await this.read(() => this.payslips.filter((p) => p.erpEmployeeId === q.erpEmployeeId && p.month === q.month))) ?? [];
  }

  getAdvances(q: { erpEmployeeId: string }) {
    return this.read(() => this.advances.get(q.erpEmployeeId) ?? { items: [], balance: null });
  }

  getEmployeeTarget(q: { erpEmployeeId: string; month: string }) {
    return this.read(
      () => this.targets.get(`${q.erpEmployeeId}:${q.month}`) ?? { erpEmployeeId: q.erpEmployeeId, month: q.month, salesTargetPoisha: null, collectionTargetPoisha: null, notes: null, updatedAt: null },
    );
  }

  putEmployeeTarget(i: { erpEmployeeId: string; month: string; salesTargetPoisha: number | null; collectionTargetPoisha: number | null; notes: string | null }) {
    return this.write(() => {
      const key = `${i.erpEmployeeId}:${i.month}`;
      if (i.salesTargetPoisha === null && i.collectionTargetPoisha === null) this.targets.delete(key);
      else this.targets.set(key, { erpEmployeeId: i.erpEmployeeId, month: i.month, salesTargetPoisha: i.salesTargetPoisha, collectionTargetPoisha: i.collectionTargetPoisha, notes: i.notes, updatedAt: null });
      const p = this.performance.get(key);
      if (p) this.performance.set(key, { ...p, salesTargetPoisha: i.salesTargetPoisha, collectionTargetPoisha: i.collectionTargetPoisha });
      return { kind: 'ok', erpId: key, replay: false };
    });
  }

  getEmployeePerformance(q: { erpEmployeeId: string; month: string }) {
    return this.read(
      () =>
        this.performance.get(`${q.erpEmployeeId}:${q.month}`) ?? {
          erpEmployeeId: q.erpEmployeeId,
          month: q.month,
          salesTargetPoisha: null,
          collectionTargetPoisha: null,
          salesPoisha: 0,
          collectionsPoisha: 0,
          salesAchievementPct: null,
          collectionAchievementPct: null,
          branches: [],
        },
    );
  }

  listEmployeePerformance(q: { month: string }) {
    return this.read(() => {
      // Like the ERP: every employee with a target or figures in the month.
      const keys = new Set([...this.performance.keys(), ...this.targets.keys()].filter((k) => k.endsWith(`:${q.month}`)));
      return [...keys].map((k) => {
        const [erpEmployeeId] = k.split(':') as [string];
        const t = this.targets.get(k);
        return (
          this.performance.get(k) ?? {
            erpEmployeeId,
            month: q.month,
            salesTargetPoisha: t?.salesTargetPoisha ?? null,
            collectionTargetPoisha: t?.collectionTargetPoisha ?? null,
            salesPoisha: 0,
            collectionsPoisha: 0,
            salesAchievementPct: null,
            collectionAchievementPct: null,
            branches: [],
          }
        );
      });
    });
  }

  /** All or nothing, like the ERP's transaction: an unknown employee refuses the whole batch. */
  putEmployeeTargets(items: ErpEmployeeTargetInput[]): Promise<ErpHrWriteResult> {
    return this.write(() => {
      if (items.length > 500) return { kind: 'rejected', status: 422, code: 'VALIDATION_FAILED', message: 'at most 500 items' };
      if (this.employees.size && items.some((i) => !this.employees.has(i.erpEmployeeId))) return { kind: 'rejected', status: 422, code: 'VALIDATION_FAILED', message: 'unknown employee' };
      for (const i of items) {
        const key = `${i.erpEmployeeId}:${i.month}`;
        if (i.salesTargetPoisha === null && i.collectionTargetPoisha === null) this.targets.delete(key);
        else this.targets.set(key, { erpEmployeeId: i.erpEmployeeId, month: i.month, salesTargetPoisha: i.salesTargetPoisha, collectionTargetPoisha: i.collectionTargetPoisha, notes: i.notes, updatedAt: null });
        const p = this.performance.get(key);
        if (p) this.performance.set(key, { ...p, salesTargetPoisha: i.salesTargetPoisha, collectionTargetPoisha: i.collectionTargetPoisha });
      }
      return { kind: 'ok', erpId: `targets:${items.length}`, replay: false };
    });
  }

  getPerformance(q: { from: string; to: string; erpBranchId?: string; erpEmployeeId?: string }) {
    return this.read(() => {
      const r = this.report ?? { from: q.from, to: q.to, totals: mapPerformance({ data: {} }).totals, branches: [] };
      const branches = r.branches
        .filter((b) => !q.erpBranchId || b.erpBranchId === q.erpBranchId)
        .map((b) => ({ ...b, employees: b.employees.filter((e) => !q.erpEmployeeId || e.erpEmployeeId === q.erpEmployeeId) }));
      return { ...r, from: q.from, to: q.to, branches };
    });
  }
}
