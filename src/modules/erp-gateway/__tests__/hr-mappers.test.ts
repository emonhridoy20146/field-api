import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as m from '../mappers/laravel-hr-v1.js';
import { mapChangeEvent } from '../mappers/laravel-v1.js';
import { webhookAction } from '../domain/webhook-signature.js';

const fx = (n: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../test/fixtures/erp/v1/${n}`, import.meta.url)), 'utf8'));

// 1.59.0 (ADR-077, E-30..E-38 confirmed from howlader-ERP docs/field-api/README.md): ERP HR attendance v2 + payroll v2.
describe('HR mappers: reads', () => {
  it('attendance days: numbers and flags as strings or numbers, correction, lock, unreadable rows dropped', () => {
    const days = m.mapAttendanceDays(fx('hr.attendance-days.ok.json'));
    expect(days).toHaveLength(3);
    expect(days[0]).toMatchObject({ erpEmployeeId: '7', date: '2026-11-12', status: 'present', dayKind: 'working', shiftStart: '10:00', lateMin: 5, lateKind: 'small', overtimeMin: 10, source: 'app', correction: null, locked: false });
    expect(days[1]).toMatchObject({ status: 'half_day', lateKind: 'big', halfDay: true });
    expect(days[2]).toMatchObject({ status: 'off_day_duty', offDayDuty: true, overtimeMin: 360, planChoice: 'work', source: 'correction', locked: true, correction: { reason: 'forgot to work out', byName: 'HR Officer' } });
    expect(m.mapAttendanceDay({ employee_id: 1, date: '2026-11-01', late_kind: 'huge', plan_choice: 'maybe' })).toMatchObject({ lateKind: 'none', status: 'pending', planChoice: null, shiftStart: null });
    expect(m.mapAttendanceDays(null)).toEqual([]);
  });

  it('month summary: the employee\'s row, halves kept, pay figures as the ERP sends them', () => {
    expect(m.mapAttendanceSummary(fx('hr.attendance-summary.ok.json'), '7', '2026-11')).toEqual({
      erpEmployeeId: '7',
      month: '2026-11',
      presentDays: 3,
      absentDays: 1,
      halfDays: 1,
      manualHalfDays: 0,
      holidays: 1,
      weeklyOffs: 2,
      offDayDuties: 1,
      pendingDays: 0,
      smallLates: 1,
      bigLates: 1,
      lateDeductionDays: 0.5,
      overtimeNormalMin: 10,
      overtimeOffDayMin: 360,
      overtimeDays: 2,
      payableDays: 27.5,
      offDayDutyRate: '1.50',
      offDayDutyPayPoisha: 75_000,
      locked: false,
    });
    expect(m.mapAttendanceSummary(fx('hr.attendance-summary.ok.json'), '8', '2026-11')).toBeNull();
    expect(m.mapAttendanceSummary({ data: { employee_id: 9 } }, '9', '2026-10')).toMatchObject({ month: '2026-10', payableDays: null, offDayDutyPayPoisha: null });
  });

  it('shifts with defaults, weekly offs by weekday name, holidays, employee rules', () => {
    const s = m.mapShifts(fx('hr.shifts.ok.json'));
    expect(s.defaults).toEqual({ start: '09:00', end: '21:00', graceMin: 15 });
    expect(s.items).toHaveLength(3); // the unknown scope is dropped
    expect(s.items[2]).toEqual({ erpId: '4', scope: 'employee', erpBranchId: null, erpEmployeeId: '7', start: '09:30', end: '18:30', graceMin: 5, updatedAt: null });
    expect(s.items[1]!.graceMin).toBeNull();
    expect(m.mapShifts({ data: [], meta: { defaults: { start_time: '10:00', end_time: '19:00' } } }).defaults).toEqual({ start: '10:00', end: '19:00', graceMin: null });
    expect(m.mapShifts({ data: [] }).defaults).toBeNull();
    const w = m.mapWeeklyOffs(fx('hr.weekly-offs.ok.json'));
    expect(w.map((x) => x.weekdays)).toEqual([[5], [5, 6]]);
    expect(m.mapHolidays(fx('hr.holidays.ok.json'))[0]).toEqual({ date: '2026-12-16', name: 'Victory Day', erpBranchIds: [] });
    expect(m.mapHolidays(fx('hr.holidays.ok.json'))[1]!.erpBranchIds).toEqual(['3']);
    expect(m.mapEmployeeRules(fx('hr.employee-rules.ok.json'), '7')).toEqual({ erpEmployeeId: '7', offDayDutyRate: '1.50', isDefault: false });
    expect(m.mapEmployeeRules({ employee_id: 8, off_day_duty_rate: null, is_default: true }, '8')).toEqual({ erpEmployeeId: '8', offDayDutyRate: null, isDefault: true });
    expect(m.mapEmployeeRules(fx('hr.employee-rules.ok.json'), '99')).toBeNull();
    expect(m.weekdayNumber('Friday')).toBe(5);
    expect(m.weekdayNumber('x')).toBeNull();
    expect(m.weekdayName(0)).toBe('sun');
  });

  it('off-day plans: choice, unknown choice dropped', () => {
    expect(m.mapOffDayPlans(fx('hr.off-day-plans.ok.json'))).toEqual([{ date: '2026-11-14', plan: 'work', chosenAt: '2026-11-13T09:00:00+06:00', source: 'field' }]);
    expect(m.mapOffDayPlans({ data: [{ date: '2026-11-22', choice: 'maybe' }] })).toEqual([]);
  });

  it('payslips: money strings → poisha, nested parts, unreadable rows dropped', () => {
    const p = m.mapPayslips(fx('hr.payroll-lines.ok.json'));
    expect(p).toHaveLength(1);
    const s = p[0]!;
    expect(s).toMatchObject({ month: '2026-10', status: 'finalized', grossPoisha: 1_800_000, perDayRatePoisha: 58_065, netPoisha: 1_750_000, paidPoisha: 1_000_000, unpaidPoisha: 750_000 });
    expect(s.components[0]).toEqual({ key: 'basic_salary', amountPoisha: 1_200_000 });
    expect(s.deductions).toEqual({ absentPoisha: 58_065, halfDayPoisha: 29_032, latePoisha: 0, notEmployedPoisha: 0, totalPoisha: 87_097, appliedPoisha: 87_097, capped: false });
    expect(s.additions).toEqual({ offDayPayPoisha: 87_097, performanceBonusPoisha: 50_000, overtimeBonusPoisha: 0, totalPoisha: 137_097 });
    expect(s.advance).toEqual({ outstandingPoisha: 350_000, plannedPoisha: 100_000, deductionPoisha: 100_000, carriedForwardPoisha: 250_000 });
    expect(s.attendance).toMatchObject({ daysInMonth: 31, absentDays: 1, offDayDuties: 1 });
    expect(m.mapPayslip({ employee_id: 1, month: '2026-01', status: '??', gross: 'abc' })).toMatchObject({ status: 'draft', grossPoisha: 0, components: [], deductions: { capped: false } });
  });

  it('advances and balance of one employee', () => {
    const a = m.mapAdvances(fx('hr.advances.ok.json'), '7');
    expect(a.items.map((x) => x.amountPoisha)).toEqual([500_000, 150_000]);
    expect(a.items[0]).toEqual({ erpAdvanceId: '41', date: '2026-09-10', amountPoisha: 500_000, plannedMonthlyDeductionPoisha: 100_000, notes: 'family' });
    expect(a.balance).toEqual({ advancedPoisha: 650_000, recoveredPoisha: 300_000, outstandingPoisha: 350_000, plannedNextDeductionPoisha: 100_000 });
    expect(m.mapAdvances({ data: [] }, '7')).toEqual({ items: [], balance: null });
  });

  it('targets (totals only) and performance', () => {
    expect(m.mapEmployeeTarget(fx('hr.employee-targets.ok.json'), '7', '2026-11')).toEqual({
      erpEmployeeId: '7',
      month: '2026-11',
      salesTargetPoisha: 50_000_000,
      collectionTargetPoisha: 30_000_000,
      notes: 'festival month',
      updatedAt: '2026-11-01T10:00:00+06:00',
    });
    expect(m.mapEmployeeTarget(fx('hr.employee-targets.ok.json'), '7', '2026-12')).toMatchObject({ salesTargetPoisha: null, collectionTargetPoisha: null });
    const perf = m.mapEmployeePerformance(fx('hr.employee-performance.ok.json'), '7', '2026-11');
    expect(perf).toMatchObject({ salesPoisha: 12_500_000, collectionsPoisha: 12_345_678, salesAchievementPct: 25, collectionAchievementPct: 41.15 });
    expect(perf.branches[0]).toEqual({ erpBranchId: '3', erpBranchName: 'Barishal', salesPoisha: 10_000_000, salesCount: 4, collectionsPoisha: 12_000_000 });
    expect(m.mapEmployeePerformance({ data: [] }, '7', '2026-11')).toMatchObject({ salesPoisha: 0, salesAchievementPct: null, branches: [] });
  });

  it('1.62.0: every employee of the month in one answer', () => {
    const all = m.mapEmployeePerformanceList(fx('hr.employee-performance.ok.json'), '2026-11');
    expect(all.map((p) => p.erpEmployeeId)).toEqual(['7', '8']);
    expect(all[1]).toMatchObject({ salesTargetPoisha: null, collectionsPoisha: 1_500_000, collectionAchievementPct: null, branches: [] });
    expect(m.mapEmployeePerformanceList({ data: [{ month: '2026-11' }] }, '2026-11')).toEqual([]);
  });

  it('1.62.0 (E-40): GET /performance per branch and employee, split by channel and kind', () => {
    const r = m.mapPerformance(fx('hr.performance.ok.json'));
    expect(r).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(r.totals.collections).toMatchObject({ amountPoisha: 3_000_000, fieldAppPoisha: 1_800_000, officePoisha: 1_200_000 });
    expect(r.totals.sales).toEqual({ count: 4, amountPoisha: 7_600_000, cashPoisha: 3_000_000, creditPoisha: 0, installmentPoisha: 4_600_000 });
    const b = r.branches[0]!;
    expect(b).toMatchObject({ erpBranchId: '3', branchCode: 'B03', branchName: 'Bhanga' });
    expect(b.unattributed.collections.atSale).toEqual({ amountPoisha: 650_000, fieldAppPoisha: 0, officePoisha: 650_000, paymentCount: 1 });
    expect(b.employees[0]).toMatchObject({ erpEmployeeId: '7', employeeCode: 'EMP-00007', name: 'Rahim Uddin' });
    expect(b.employees[0]!.collections.installment).toEqual({ amountPoisha: 1_800_000, fieldAppPoisha: 1_800_000, officePoisha: 0, paymentCount: 9 });
    // Missing parts read as zero; a branch without an id is left out.
    const empty = m.mapPerformance({ data: { branches: [{ branch_name: 'x' }] } });
    expect(empty.branches).toEqual([]);
    expect(empty.totals.collections.due).toEqual({ amountPoisha: 0, fieldAppPoisha: 0, officePoisha: 0, paymentCount: 0 });
  });

  it('1.62.0: bulk targets in one request', () => {
    expect(
      m.toEmployeeTargetsRequest([
        { erpEmployeeId: '7', month: '2026-12', salesTargetPoisha: 10_000_000, collectionTargetPoisha: null, notes: null },
        { erpEmployeeId: '8', month: '2026-12', salesTargetPoisha: null, collectionTargetPoisha: 5_000_050, notes: 'eid' },
      ]),
    ).toEqual({
      items: [
        { employee_id: '7', month: '2026-12', sales_target: '100000.00', collection_target: null },
        { employee_id: '8', month: '2026-12', sales_target: null, collection_target: '50000.50', notes: 'eid' },
      ],
    });
  });
});

describe('1.63.0 (FR-ATT-018): ERP corrections read back', () => {
  it('correction times and channel; HH:MM times and unknown channels kept raw / null', () => {
    const days = m.mapAttendanceDays(fx('hr.attendance-days.corrections.ok.json'));
    expect(days).toHaveLength(4);
    expect(days[0]!.correction).toMatchObject({ status: 'absent', reason: 'Leave: family wedding', byName: 'HR Officer', channel: 'erp', firstIn: null, lastOut: null });
    expect(days[1]!.correction?.channel).toBe('field_api');
    expect(days[2]!.correction).toMatchObject({ channel: null, firstIn: '2026-11-12T09:58:00+06:00', lastOut: '2026-11-12T18:05:00+06:00' });
    expect(days[3]!.correction).toMatchObject({ status: null, channel: 'erp' });
    const old = m.mapAttendanceDays(fx('hr.attendance-days.ok.json')).find((d) => d.date === '2026-11-14')!;
    expect(old.correction).toMatchObject({ status: 'present', firstIn: '10:00', channel: null });
  });

  it('fromErpCorrectionStatus: absent + "Leave: " is leave without the prefix; unknown statuses are null', () => {
    expect(m.fromErpCorrectionStatus('absent', 'Leave: family wedding')).toEqual({ status: 'leave', reason: 'family wedding' });
    expect(m.fromErpCorrectionStatus('absent', 'leave:sick')).toEqual({ status: 'leave', reason: 'sick' });
    expect(m.fromErpCorrectionStatus('absent', 'did not come')).toEqual({ status: 'absent', reason: 'did not come' });
    for (const st of ['present', 'half_day', 'holiday', 'weekly_off']) expect(m.fromErpCorrectionStatus(st, 'x').status).toBe(st);
    expect(m.fromErpCorrectionStatus('auto', 'x').status).toBeNull();
    expect(m.fromErpCorrectionStatus('off_day_duty', 'x').status).toBeNull();
    expect(m.fromErpCorrectionStatus(null, 'times fixed')).toEqual({ status: null, reason: 'times fixed' });
    // round trip with what FOS sends
    const sent = m.toAttendanceOverrideRequest({ erpEmployeeId: '8', date: '2026-11-10', status: 'leave', reason: 'family wedding', actorName: 'Owner' });
    expect(m.fromErpCorrectionStatus(sent.status as string, sent.reason as string)).toEqual({ status: 'leave', reason: 'family wedding' });
  });
});

describe('HR mappers: writes', () => {
  it('attendance events: a batch, in/out, Dhaka offset, place, selfie reference as a note', () => {
    const body = m.toAttendanceEventsRequest([
      { clientId: 'c1', erpEmployeeId: '7', type: 'work_in', at: new Date('2026-11-15T03:00:00Z'), source: 'app', geo: { lat: 22.7, lng: 90.36, accuracyM: 12.4 }, selfieRef: 'm1', device: '1.12.0' },
      { clientId: 'c2', erpEmployeeId: '7', type: 'work_out', at: new Date('2026-11-15T18:30:00Z'), source: 'system', geo: null, selfieRef: null, device: null },
      { clientId: 'c3', erpEmployeeId: '7', type: 'break_start', at: new Date('2026-11-15T06:00:00Z'), source: 'correction', geo: null, selfieRef: null, device: null },
    ]);
    expect(body).toEqual({
      events: [
        { client_id: 'c1', employee_id: '7', type: 'in', at: '2026-11-15T09:00:00+06:00', source: 'app', lat: 22.7, lng: 90.36, accuracy_m: 12, device: '1.12.0', note: 'fos-selfie:m1' },
        { client_id: 'c2', employee_id: '7', type: 'out', at: '2026-11-16T00:30:00+06:00', source: 'system' },
        { client_id: 'c3', employee_id: '7', type: 'break_start', at: '2026-11-15T12:00:00+06:00', source: 'manual' },
      ],
    });
  });

  it('1.60.0 day override (FR-ATT-017, E-39): status, reason, actor; no times; leave goes as absent with "Leave: "', () => {
    const o = (status: Parameters<typeof m.toAttendanceOverrideRequest>[0]['status']) =>
      m.toAttendanceOverrideRequest({ erpEmployeeId: '7', date: '2026-11-12', status, reason: 'not at work', actorName: 'Owner' });
    expect(o('absent')).toEqual({ status: 'absent', reason: 'not at work', actor_name: 'Owner' });
    for (const s of ['present', 'half_day', 'holiday', 'weekly_off', 'auto'] as const) expect(o(s)).toEqual({ status: s, reason: 'not at work', actor_name: 'Owner' });
    expect(o('leave')).toEqual({ status: 'absent', reason: 'Leave: not at work', actor_name: 'Owner' });
    expect(o('absent')).not.toHaveProperty('first_in');
    expect(o('absent')).not.toHaveProperty('last_out');
  });

  it('correction, shift, weekly offs, rules, plan, target requests', () => {
    expect(m.toAttendanceCorrectionRequest({ erpEmployeeId: '7', date: '2026-11-14', firstIn: new Date('2026-11-14T04:00:00Z'), lastOut: null, reason: 'forgot', actorName: 'Manager A' })).toEqual({
      first_in: '2026-11-14T10:00:00+06:00',
      last_out: null,
      status: 'auto',
      reason: 'forgot',
      actor_name: 'Manager A',
    });
    expect(m.toEmployeeShiftRequest('7', { start: '09:30', end: '18:30', graceMin: null })).toEqual({ items: [{ employee_id: '7', start_time: '09:30', end_time: '18:30' }] });
    expect(m.toEmployeeShiftRequest('7', { start: '09:30', end: '18:30', graceMin: 5 })).toEqual({ items: [{ employee_id: '7', start_time: '09:30', end_time: '18:30', grace_minutes: 5 }] });
    expect(m.toEmployeeShiftRequest('7', null)).toEqual({ employee_id: '7', clear: true });
    expect(m.toEmployeeWeeklyOffsRequest('7', [5, 6])).toEqual({ items: [{ employee_id: '7', weekdays: ['fri', 'sat'] }] });
    expect(m.toEmployeeWeeklyOffsRequest('7', null)).toEqual({ employee_id: '7', clear: true });
    expect(m.toEmployeeRulesRequest('7', { offDayDutyRate: null })).toEqual({ items: [{ employee_id: '7', off_day_duty_rate: null }] });
    expect(m.toOffDayPlanRequest({ erpEmployeeId: '7', date: '2026-11-16', plan: 'work' })).toEqual({ employee_id: '7', date: '2026-11-16', choice: 'work' });
    expect(m.toEmployeeTargetRequest({ erpEmployeeId: '7', month: '2026-12', salesTargetPoisha: 30_000_050, collectionTargetPoisha: null, notes: null })).toEqual({
      items: [{ employee_id: '7', month: '2026-12', sales_target: '300000.50', collection_target: null }],
    });
    expect(m.toEmployeeTargetRequest({ erpEmployeeId: '7', month: '2026-12', salesTargetPoisha: null, collectionTargetPoisha: 100, notes: 'x' })).toMatchObject({ items: [{ collection_target: '1.00', notes: 'x' }] });
  });

  it('write answers and the event batch answer', () => {
    expect(m.mapHrWrite(200, { data: { id: 55 } }, null)).toEqual({ kind: 'ok', erpId: '55', replay: false, data: { id: 55 } });
    expect(m.mapHrWrite(200, { data: [] }, null)).toMatchObject({ kind: 'ok', erpId: null });
    expect(m.mapHrWrite(403, { message: 'Forbidden', error: { code: 'FORBIDDEN' } }, null)).toMatchObject({ kind: 'fatal', code: 'AUTH' });
    expect(m.mapHrWrite(404, { error: { code: 'NOT_FOUND' } }, null)).toMatchObject({ kind: 'fatal', code: 'NOT_ENABLED' });
    expect(m.mapHrWrite(409, { message: 'Payroll month locked', error: { code: 'LOCKED' } }, null)).toEqual({ kind: 'rejected', status: 409, code: 'LOCKED', message: 'Payroll month locked' });
    expect(m.mapHrWrite(409, { error: { code: 'CONCURRENT_REQUEST' } }, null)).toMatchObject({ kind: 'transient', retryAfterSec: 5 });
    expect(m.mapHrWrite(429, {}, '12')).toMatchObject({ kind: 'transient', retryAfterSec: 12 });
    expect(m.mapHrWrite(502, {}, null)).toMatchObject({ kind: 'transient' });
    expect(m.mapHrWrite(422, { message: 'Window closed', error: { code: 'PLAN_WINDOW_CLOSED' } }, null)).toMatchObject({ kind: 'rejected', code: 'PLAN_WINDOW_CLOSED' });
    expect(m.mapHrWrite(422, {}, null)).toMatchObject({ kind: 'rejected', code: 'VALIDATION_FAILED' });
    expect(m.mapHrWrite(400, {}, null)).toMatchObject({ kind: 'rejected', code: 'HTTP_400' });
    expect(m.mapAttendanceEventsAnswer(200, fx('hr.attendance-events.ok.json'), null)).toEqual({
      kind: 'ok',
      items: [
        { clientId: '9b2f2d8e-1111-4c4c-8888-000000000001', status: 'created', erpId: '9001', attendanceDate: '2026-11-15', locked: false },
        { clientId: '9b2f2d8e-1111-4c4c-8888-000000000002', status: 'duplicate', erpId: '9000', attendanceDate: '2026-11-15', locked: true },
      ],
    });
    expect(m.mapAttendanceEventsAnswer(422, { message: 'too far in the future', error: { code: 'VALIDATION_FAILED' } }, null)).toMatchObject({ kind: 'rejected' });
  });

  it('dhakaIso keeps the instant', () => {
    const d = new Date('2026-11-30T18:00:00Z'); // Dhaka midnight
    expect(m.dhakaIso(d)).toBe('2026-12-01T00:00:00+06:00');
    expect(new Date(m.dhakaIso(d)).getTime()).toBe(d.getTime());
  });
});

describe('HR change events', () => {
  it('attendance.changed / payroll.changed carry employee and branch; date or month only when sent', () => {
    expect(mapChangeEvent({ id: 1, type: 'attendance.changed', employeeId: 7, branchId: 3 })).toMatchObject({ erpEmployeeId: '7', erpBranchId: '3' });
    expect(mapChangeEvent({ id: 1, type: 'attendance.changed', employeeId: 7, branchId: 3 })).not.toHaveProperty('date');
    expect(mapChangeEvent({ id: 2, type: 'payroll.changed', employee_id: 7, year: 2026, month: 11 })).toMatchObject({ month: '2026-11' });
    expect(mapChangeEvent({ id: 3, type: 'hr_settings.changed', branchId: 3 })).toMatchObject({ erpEmployeeId: null, erpBranchId: '3' });
    expect(mapChangeEvent({ id: 4, type: 'payroll.changed', year: 2026, month: 13 })).not.toHaveProperty('month');
    expect(mapChangeEvent({ id: 5, type: 'attendance.changed', date: '2026-11-14' })).toMatchObject({ date: '2026-11-14' });
  });

  it('1.63.0 (FR-ATT-018): channel erp | field_api only; older ERPs send none', () => {
    expect(mapChangeEvent({ id: 6, type: 'attendance.changed', employeeId: 8, date: '2026-11-10', channel: 'erp' })).toMatchObject({ channel: 'erp', date: '2026-11-10' });
    expect(mapChangeEvent({ id: 7, type: 'attendance.changed', employeeId: 8, channel: 'field_api' })).toMatchObject({ channel: 'field_api' });
    expect(mapChangeEvent({ id: 8, type: 'attendance.changed', employeeId: 8, channel: 'console' })).not.toHaveProperty('channel');
    expect(mapChangeEvent({ id: 9, type: 'attendance.changed', employeeId: 8 })).not.toHaveProperty('channel');
  });

  it('HR types go to the hr module', () => {
    for (const t of ['attendance.changed', 'hr_settings.changed', 'payroll.changed']) expect(webhookAction(t)).toBe('hr');
    expect(webhookAction('customer.updated')).toBe('refresh_customer');
    expect(webhookAction('employee.updated')).toBe('ignore');
  });
});
