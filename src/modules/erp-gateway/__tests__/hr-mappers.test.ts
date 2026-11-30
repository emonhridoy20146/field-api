import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as m from '../mappers/laravel-hr-v1.js';
import { mapChangeEvent } from '../mappers/laravel-v1.js';
import { webhookAction } from '../domain/webhook-signature.js';

const fx = (n: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../test/fixtures/erp/v1/${n}`, import.meta.url)), 'utf8'));

// 1.59.0 (ADR-077, E-30..E-38): ERP HR attendance v2 + payroll v2 shapes.
describe('HR mappers: reads', () => {
  it('attendance days: numbers and flags as strings or numbers, unreadable rows dropped', () => {
    const days = m.mapAttendanceDays(fx('hr.attendance-days.ok.json'));
    expect(days).toHaveLength(3);
    expect(days[0]).toMatchObject({ erpEmployeeId: '7', date: '2026-11-12', lateMin: 5, lateKind: 'small', halfDay: false, offDayDuty: false, dutyMin: 520 });
    expect(days[1]).toMatchObject({ lateKind: 'big', halfDay: true });
    expect(days[2]).toMatchObject({ lateMin: 0, offDayDuty: true, overtimeMin: 360, corrected: true, updatedAt: null });
    expect(m.mapAttendanceDay({ employee_id: 1, date: '2026-11-01', late_kind: 'huge' })).toMatchObject({ lateKind: 'none', status: 'unknown', lateMin: 0 });
    expect(m.mapAttendanceDays(null)).toEqual([]);
  });

  it('month summary: half days kept to halves', () => {
    expect(m.mapAttendanceSummary(fx('hr.attendance-summary.ok.json'))).toEqual({
      erpEmployeeId: '7',
      month: '2026-11',
      presentDays: 3,
      absentDays: 1,
      leaveDays: 0,
      holidays: 1,
      weeklyOffs: 2,
      lateDays: 2,
      smallLates: 1,
      bigLates: 1,
      halfDays: 1,
      lateAbsences: 0,
      offDayDuties: 1,
      overtimeMin: 360,
      deductionDays: 1.5,
    });
    expect(m.mapAttendanceSummary({ data: { month: '2026-11' } })).toBeNull();
    expect(m.mapAttendanceSummary({ data: { employee_id: 1, month: '2026-11', deduction_days: 'x' } })?.deductionDays).toBe(0);
  });

  it('shifts, holidays, employee rules (weekly offs cleaned)', () => {
    expect(m.mapShifts(fx('hr.shifts.ok.json'))).toEqual([
      { erpShiftId: '2', name: 'Field day', start: '09:00', end: '18:00', lateGraceMin: 10, maxBreakMin: 60 },
      { erpShiftId: '3', name: 'Early', start: '08:00', end: '17:00', lateGraceMin: 5, maxBreakMin: 45 },
    ]);
    expect(m.mapHolidays(fx('hr.holidays.ok.json'))[1]).toEqual({ date: '2026-11-20', name: 'Local fair (Barishal only)', erpBranchIds: ['3'] });
    const r = m.mapEmployeeRules(fx('hr.employee-rules.ok.json'));
    expect(r).toMatchObject({ erpEmployeeId: '7', weeklyOffs: [5, 6], shift: { erpShiftId: '2' } });
    expect(m.mapEmployeeRules({ data: { employee_id: 8 } })).toMatchObject({ shift: null, weeklyOffs: [] });
    expect(m.mapEmployeeRules({ data: {} })).toBeNull();
  });

  it('off-day plans: unknown status is pending, unknown plan dropped', () => {
    const plans = m.mapOffDayPlans({ data: [{ date: '2026-11-20', plan: 'work', status: 'approved' }, { date: '2026-11-21', plan: 'off', status: 'weird', note: 'x' }, { date: '2026-11-22', plan: 'maybe' }] });
    expect(plans).toEqual([
      { date: '2026-11-20', plan: 'work', status: 'approved', note: null, updatedAt: null },
      { date: '2026-11-21', plan: 'off', status: 'pending', note: 'x', updatedAt: null },
    ]);
  });

  it('payslips: taka → poisha, bad lines and bad months dropped', () => {
    const p = m.mapPayslips(fx('hr.payroll-lines.ok.json'));
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ month: '2026-10', status: 'paid', grossPoisha: 1_850_000, deductionsPoisha: 125_050, netPoisha: 1_724_950, advanceRecoveredPoisha: 100_000 });
    expect(p[0]!.lines).toHaveLength(4);
    expect(p[0]!.lines[1]).toEqual({ label: 'Overtime', kind: 'earning', amountPoisha: 350_000 });
    expect(m.mapPayslip({ employee_id: 1, year: 2026, month: 1, status: '??', gross: 'abc' })).toMatchObject({ status: 'draft', grossPoisha: 0, lines: [] });
  });

  it('advances, target, performance', () => {
    expect(m.mapAdvances(fx('hr.advances.ok.json')).map((a) => a.outstandingPoisha)).toEqual([200_000, 150_000]);
    expect(m.mapEmployeeTarget(fx('hr.employee-target.ok.json'))).toMatchObject({ targetPoisha: 30_000_000, branches: [{ erpBranchId: '3', targetPoisha: 25_000_000 }, { erpBranchId: '99', targetPoisha: 5_000_000 }] });
    const perf = m.mapEmployeePerformance(fx('hr.employee-performance.ok.json'));
    expect(perf).toMatchObject({ achievedPoisha: 12_345_678, payments: 42, branches: [{ erpBranchId: '3', achievedPoisha: 12_000_000, payments: 40 }, { erpBranchId: '99' }] });
    expect(m.mapEmployeePerformance({ data: null })).toBeNull();
    expect(m.mapEmployeeTarget({})).toBeNull();
  });
});

describe('HR mappers: writes', () => {
  it('attendance event request: snake_case, geo, photo reference, ISO times', () => {
    const body = m.toAttendanceEventRequest({
      clientId: '9b2f2d8e-1111-4c4c-8888-000000000001',
      erpEmployeeId: '7',
      type: 'work_in',
      at: new Date('2026-11-15T03:00:00Z'),
      source: 'app',
      deviceTime: null,
      geo: { lat: 22.7, lng: 90.36, accuracyM: 12.4, mock: false },
      selfieRef: 'm1',
      flags: [],
    });
    expect(body).toEqual({
      client_id: '9b2f2d8e-1111-4c4c-8888-000000000001',
      employee_id: '7',
      type: 'work_in',
      occurred_at: '2026-11-15T03:00:00.000Z',
      source: 'app',
      device_time: null,
      latitude: 22.7,
      longitude: 90.36,
      accuracy_m: 12,
      mock_location: false,
      photo_ref: 'm1',
      flags: [],
    });
    expect(m.toAttendanceEventRequest({ clientId: 'c', erpEmployeeId: '7', type: 'work_out', at: new Date(0), source: 'system', deviceTime: new Date(0), geo: null, selfieRef: null, flags: ['auto_closed'] })).toMatchObject({ latitude: null, mock_location: false, device_time: '1970-01-01T00:00:00.000Z' });
  });

  it('correction, rules, plan, target requests', () => {
    expect(m.toAttendanceCorrectionRequest({ erpEmployeeId: '7', date: '2026-11-14', reason: 'forgot to work out', correctedBy: 'BM001', events: [{ clientId: 'a', type: 'work_out', at: new Date('2026-11-14T12:00:00Z'), source: 'correction' }] })).toEqual({
      reason: 'forgot to work out',
      corrected_by: 'BM001',
      events: [{ client_id: 'a', type: 'work_out', occurred_at: '2026-11-14T12:00:00.000Z', source: 'correction' }],
    });
    expect(m.toEmployeeRulesRequest({ erpShiftId: '2', weeklyOffs: [5] })).toEqual({ shift_id: '2', weekly_offs: [5] });
    expect(m.toOffDayPlanRequest({ plan: 'work', note: null })).toEqual({ plan: 'work', note: null });
    expect(m.toEmployeeTargetRequest({ targetPoisha: 30_000_050, branches: [{ erpBranchId: '3', targetPoisha: 100 }] })).toEqual({ amount: '300000.50', branches: [{ branch_id: '3', amount: '1.00' }] });
  });

  it('write answers', () => {
    expect(m.mapHrWrite(201, { data: { id: 55 } }, null)).toEqual({ kind: 'ok', erpId: '55', replay: false, data: { id: 55 } });
    expect(m.mapHrWrite(200, { data: { id: 55 }, meta: { replay: true } }, null)).toMatchObject({ kind: 'ok', replay: true });
    expect(m.mapHrWrite(200, null, null)).toMatchObject({ kind: 'ok', erpId: null, replay: true });
    expect(m.mapHrWrite(403, {}, null)).toMatchObject({ kind: 'fatal', code: 'AUTH' });
    expect(m.mapHrWrite(404, null, null)).toMatchObject({ kind: 'fatal', code: 'NOT_ENABLED' });
    expect(m.mapHrWrite(404, { message: 'Employee not found', error: { code: 'EMPLOYEE_NOT_FOUND' } }, null)).toMatchObject({ kind: 'rejected', code: 'EMPLOYEE_NOT_FOUND', status: 404 });
    expect(m.mapHrWrite(409, { error: { code: 'CONCURRENT_REQUEST' } }, null)).toMatchObject({ kind: 'transient', retryAfterSec: 5 });
    expect(m.mapHrWrite(429, {}, '12')).toMatchObject({ kind: 'transient', retryAfterSec: 12 });
    expect(m.mapHrWrite(502, {}, null)).toMatchObject({ kind: 'transient' });
    expect(m.mapHrWrite(422, { message: 'Outside window' }, null)).toEqual({ kind: 'rejected', status: 422, code: 'ERP_VALIDATION', message: 'Outside window' });
    expect(m.mapHrWrite(400, {}, null)).toMatchObject({ kind: 'rejected', code: 'HTTP_400' });
  });
});

describe('HR change events', () => {
  it('attendance.changed names a day; payroll.changed a month (string or year + month)', () => {
    expect(mapChangeEvent({ id: 1, type: 'attendance.changed', employeeId: 7, date: '2026-11-14' })).toMatchObject({ erpEmployeeId: '7', date: '2026-11-14' });
    expect(mapChangeEvent({ id: 2, type: 'payroll.changed', employee_id: 7, year: 2026, month: 11 })).toMatchObject({ month: '2026-11' });
    expect(mapChangeEvent({ id: 3, type: 'payroll.changed', month: '2026-10' })).toMatchObject({ month: '2026-10', erpEmployeeId: null });
    expect(mapChangeEvent({ id: 4, type: 'payroll.changed', year: 2026, month: 13 })).not.toHaveProperty('month');
    expect(mapChangeEvent({ id: 5, type: 'customer.updated', customerId: 1 })).not.toHaveProperty('date');
  });

  it('HR types go to the hr module', () => {
    for (const t of ['attendance.changed', 'hr_settings.changed', 'payroll.changed']) expect(webhookAction(t)).toBe('hr');
    expect(webhookAction('customer.updated')).toBe('refresh_customer');
    expect(webhookAction('employee.updated')).toBe('ignore');
  });
});
