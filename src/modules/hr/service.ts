/**
 * 1.59.0 (FR-HR-001..006, ADR-077): FOS ↔ ERP HR attendance v2 and payroll v2.
 *
 * - Every attendance event FOS accepts is sent to the ERP through the outbox (one batch per person and day,
 *   idempotent there by clientId); an admin correction is sent as the corrected day's first in / last out with its
 *   reason. A person with no ERP employee is kept `unlinked` and sent once linked.
 * - The ERP's day results, month summary, shifts, weekly offs, holidays, off-day plans, payslips, advances, targets and
 *   performance are read back. The ERP is the truth; FOS keeps the last answer with `erpFetchedAt` (hr_erp_cache) and
 *   falls back to it, or for attendance to its own derivation, when the ERP cannot be reached.
 * - Nothing happens until setting `erp.hrSync` is on.
 */
import { ctx } from '../../core/context/index.js';
import { AppError, businessRule, notFound } from '../../core/errors/index.js';
import { enqueue, hasActive, type OutboxResult } from '../../core/events/outbox.js';
import { recordChange } from '../../core/changefeed/index.js';
import { businessDate, isIsoDate } from '../../core/time/index.js';
import { canSeeBranch, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import type { RequestMeta } from '../../core/http/router.js';
import * as audit from '../audit/index.js';
import { getSetting, listHolidays, resolveShift } from '../settings/index.js';
import { branchCodesOf, displayName, findByErpEmployeeId, getUser, getUserInScope, listByRole, type UserView } from '../users/index.js';
import { fosStaffPerformance } from '../reports/index.js';
import { getBranch, getByErpBranchId } from '../branches/index.js';
import { attendanceEventsForErp, attendanceMyMonth, attendanceOverrideOf, importErpAttendanceCorrection, type AttendanceOverrideInput } from '../attendance/index.js';
import {
  erpClient,
  freshFetchTimeoutMs,
  ErpUnavailableError,
  type ErpAttendanceDay,
  type ErpAttendanceSummary,
  type ErpChangeEvent,
  type ErpEventOutcome,
  type ErpHrApi,
  type ErpHrWriteResult,
  type ErpShifts,
  type ErpWeeklyOffRule,
  fromErpCorrectionStatus,
} from '../erp-gateway/index.js';
import { HrCacheModel, HrPushModel } from './models/hr.model.js';
import { cleanWeekdays, expectedToDatePct, isFresh, isMonth, monthOf, monthRange, offDayPlanWindow, pushVerdict } from './domain/rules.js';

export const OUTBOX_PUSH_DAY = 'hr.push_day';
export const OUTBOX_PUSH_CORRECTION = 'hr.push_correction';
export const OUTBOX_PUSH_OVERRIDE = 'hr.push_override';
/** 1.63.0 (FR-ATT-018): read back a person's ERP days after `attendance.changed` and bring ERP users' corrections in. */
export const OUTBOX_IMPORT_CORRECTIONS = 'hr.import_corrections';
const PUSH_TTL_MS = 400 * 86_400_000;
const CACHE_TTL_MS = 40 * 86_400_000;
/** The ERP takes at most this many events per call. */
const MAX_BATCH = 500;
const ALL_ROLES = ['field_staff', 'branch_manager', 'area_manager', 'super_admin', 'viewer'] as const;

const now = () => ctx().clock.now();
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const thisMonth = () => monthOf(businessDate(now()));

// ---------------- switches ----------------

export async function hrSyncOn(): Promise<boolean> {
  return !!(await getSetting<boolean>('erp.hrSync'));
}

/** The ERP HR API, or null when this ERP client has none. */
function hrApi(): ErpHrApi | null {
  return erpClient().hr ?? null;
}

/** Routes that only exist with the ERP HR API: 403 FEATURE_DISABLED while `erp.hrSync` is off. */
async function requireHr(): Promise<ErpHrApi> {
  const api = hrApi();
  if (!(await hrSyncOn()) || !api) throw new AppError('FEATURE_DISABLED', { feature: 'erp.hrSync' });
  return api;
}

function validMonth(month: string): string {
  if (!isMonth(month)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'month', message: 'YYYY-MM' }] });
  return month;
}

const unavailable = (e: unknown) => new AppError('ERP_UNAVAILABLE', { reason: e instanceof Error ? e.message.slice(0, 120) : 'unknown' });
const notEnabled = () => new AppError('ERP_UNAVAILABLE', { reason: 'ERP_HR_NOT_ENABLED' });

/** ERP call bounded by `erp.freshFetchTimeoutSec`. */
async function bounded<T>(work: Promise<T>): Promise<T> {
  const ms = await freshFetchTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new ErpUnavailableError(`timeout after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** An ERP write bounded in time; a timeout or network error is transient. */
const boundedWrite = (w: Promise<ErpHrWriteResult>): Promise<ErpHrWriteResult> =>
  bounded(w).catch((e: unknown) => ({ kind: 'transient' as const, error: e instanceof Error ? e.message : String(e) }));

// ---------------- the cache ----------------

export interface Cached<T> {
  value: T;
  erpFetchedAt: Date;
  stale: boolean;
}

/**
 * The ERP answer for `key`: from the cache while younger than `erp.hrCacheMin`, else asked again. When the ERP cannot
 * be reached the last answer is used (`stale: true`); with none, ERP_UNAVAILABLE. A `null` answer (the feature is off in
 * the ERP) is not cached and resolves null.
 */
async function cached<T>(key: string, userId: string | null, fetch: () => Promise<T | null>, opts: { force?: boolean } = {}): Promise<Cached<T> | null> {
  const hit = (await HrCacheModel.findById(key).lean()) as { value: T; erpFetchedAt: Date } | null;
  const ttl = (await getSetting<number>('erp.hrCacheMin')) ?? 10;
  if (hit && !opts.force && isFresh(hit.erpFetchedAt, now(), ttl)) return { value: hit.value, erpFetchedAt: hit.erpFetchedAt, stale: false };
  try {
    const value = await bounded(fetch());
    if (value === null) return null;
    const at = now();
    await HrCacheModel.updateOne({ _id: key }, { $set: { userId, value, erpFetchedAt: at, expiresAt: new Date(at.getTime() + CACHE_TTL_MS) } }, { upsert: true });
    return { value, erpFetchedAt: at, stale: false };
  } catch (e) {
    if (!(e instanceof ErpUnavailableError)) throw e;
    ctx().logger.warn({ err: e, key: key.split(':')[0] }, 'erp hr read failed');
    if (hit) return { value: hit.value, erpFetchedAt: hit.erpFetchedAt, stale: true };
    throw unavailable(e);
  }
}

/** Drops cached answers (the ERP said they changed). */
async function invalidate(prefix: string): Promise<void> {
  await HrCacheModel.deleteMany({ _id: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } });
}

const oldest = (...c: (Cached<unknown> | null | undefined)[]) => {
  const d = c.filter((x): x is Cached<unknown> => !!x).map((x) => x.erpFetchedAt);
  return d.length ? iso(d.reduce((a, b) => (a < b ? a : b))) : null;
};
const anyStale = (...c: (Cached<unknown> | null | undefined)[]) => c.some((x) => !!x?.stale);

// ---------------- FR-HR-001: attendance to the ERP ----------------

/** bus `attendance.event` / `attendance.auto_closed`: send the day (one queued item per person and day). */
export async function onAttendanceDay(p: Record<string, unknown>): Promise<void> {
  const userId = typeof p.userId === 'string' ? p.userId : null;
  const date = typeof p.businessDate === 'string' ? p.businessDate : null;
  if (!userId || !date || !(await hrSyncOn())) return;
  if (await hasActive(OUTBOX_PUSH_DAY, { userId, businessDate: date })) return;
  await enqueue(OUTBOX_PUSH_DAY, { userId, businessDate: date });
}

/** bus `attendance.corrected`: send the corrected day with the reason. */
export async function onAttendanceCorrected(p: Record<string, unknown>): Promise<void> {
  const userId = typeof p.userId === 'string' ? p.userId : null;
  const date = typeof p.businessDate === 'string' ? p.businessDate : null;
  if (!userId || !date || !(await hrSyncOn())) return;
  await enqueue(OUTBOX_PUSH_CORRECTION, { userId, businessDate: date, eventId: String(p.eventId ?? ''), reason: String(p.reason ?? ''), by: String(p.by ?? '') });
}

type PushKind = 'event' | 'correction' | 'override';

async function markPush(
  id: string,
  doc: {
    kind: PushKind;
    userId: string;
    branchId: string | null;
    businessDate: string;
    status: string;
    erpId?: string | null;
    code?: string | null;
    message?: string | null;
    reason?: string | null;
    by?: string | null;
    overrideStatus?: string | null;
  },
) {
  const at = now();
  await HrPushModel.updateOne({ _id: id }, { $set: { erpId: null, code: null, message: null, reason: null, by: null, overrideStatus: null, ...doc, at, expiresAt: new Date(at.getTime() + PUSH_TTL_MS) } }, { upsert: true });
}

/**
 * Outbox `hr.push_day`: the events of the day the ERP has not accepted yet (app and system; corrections go as a day),
 * in one batch. An event on a day the ERP has locked is still recorded there (`locked`, kept as code LOCKED).
 */
export async function handlePushDay(payload: Record<string, unknown>): Promise<OutboxResult> {
  const userId = String(payload.userId ?? '');
  const date = String(payload.businessDate ?? '');
  if (!userId || !isIsoDate(date)) return { status: 'failed', error: 'bad payload' };
  const api = hrApi();
  if (!api || !(await hrSyncOn())) return { status: 'done' };
  const u = await getUser(userId);
  if (!u) return { status: 'done' };
  const branchId = u.branchIds[0] ?? null;
  const base = { kind: 'event' as const, userId, branchId, businessDate: date };
  const events = (await attendanceEventsForErp(userId, date)).filter((e) => e.source !== 'correction');
  const done = new Set((await HrPushModel.find({ _id: { $in: events.map((e) => e.clientId) }, status: { $in: ['sent', 'rejected'] } }, { _id: 1 }).lean()).map((d) => String(d._id)));
  const todo = events.filter((e) => !done.has(e.clientId)).slice(0, MAX_BATCH);
  if (!todo.length) return { status: 'done' };
  if (!u.erpEmployeeId) {
    for (const e of todo) await markPush(e.clientId, { ...base, status: 'unlinked' });
    return { status: 'done' };
  }
  const emp = u.erpEmployeeId;
  const r = await api.postAttendanceEvents(
    todo.map((e) => ({ clientId: e.clientId, erpEmployeeId: emp, type: e.type, at: e.at, source: e.source, geo: e.geo, selfieRef: e.selfieMediaId, device: e.appVersion })),
  );
  if (r.kind !== 'ok') {
    const v = pushVerdict(r);
    if (!v.done) return { status: 'retry', error: v.error, ...(v.delaySec ? { delaySec: v.delaySec } : {}) };
    for (const e of todo) await markPush(e.clientId, { ...base, status: 'rejected', code: r.kind === 'rejected' ? r.code : null, message: r.kind === 'rejected' ? r.message : null });
    return { status: 'done' };
  }
  const acks = new Map(r.items.map((a) => [a.clientId, a]));
  for (const e of todo) {
    const a = acks.get(e.clientId);
    if (a) await markPush(e.clientId, { ...base, status: 'sent', erpId: a.erpId, code: a.locked ? 'LOCKED' : null });
  }
  await invalidate(`att:${userId}:${monthOf(date)}`);
  // An event the ERP did not answer for: try again later (idempotent by client_id).
  return todo.every((e) => acks.has(e.clientId)) ? { status: 'done' } : { status: 'retry', error: 'ERP did not acknowledge every event' };
}

/** Outbox `hr.push_correction`: the corrected day (first in, last out of the events in force) and the reason. */
export async function handlePushCorrection(payload: Record<string, unknown>): Promise<OutboxResult> {
  const userId = String(payload.userId ?? '');
  const date = String(payload.businessDate ?? '');
  const id = `correction:${String(payload.eventId ?? '') || `${userId}:${date}`}`;
  if (!userId || !isIsoDate(date)) return { status: 'failed', error: 'bad payload' };
  const api = hrApi();
  if (!api || !(await hrSyncOn())) return { status: 'done' };
  const u = await getUser(userId);
  if (!u) return { status: 'done' };
  const reason = String(payload.reason ?? '');
  const by = String(payload.by ?? '');
  const base = { kind: 'correction' as const, userId, branchId: u.branchIds[0] ?? null, businessDate: date, reason, by };
  if (!u.erpEmployeeId) {
    await markPush(id, { ...base, status: 'unlinked' });
    return { status: 'done' };
  }
  const actor = by ? await getUser(by) : null;
  const events = await attendanceEventsForErp(userId, date);
  const ins = events.filter((e) => e.type === 'work_in').map((e) => e.at.getTime());
  const outs = events.filter((e) => e.type === 'work_out').map((e) => e.at.getTime());
  const r = await api.correctAttendanceDay({
    erpEmployeeId: u.erpEmployeeId,
    date,
    firstIn: ins.length ? new Date(Math.min(...ins)) : null,
    lastOut: outs.length ? new Date(Math.max(...outs)) : null,
    reason,
    actorName: actor ? displayName(actor) : 'Field app',
  });
  const v = pushVerdict(r);
  if (!v.done) return { status: 'retry', error: v.error, ...(v.delaySec ? { delaySec: v.delaySec } : {}) };
  await markPush(id, { ...base, status: v.status, erpId: r.kind === 'ok' ? r.erpId : null, ...(r.kind === 'rejected' ? { code: r.code, message: r.message } : {}) });
  await invalidate(`att:${userId}:${monthOf(date)}`);
  return { status: 'done' };
}

// ---------------- FR-ATT-017: admin overrides to the ERP (1.60.0, ADR-079) ----------------

/**
 * The attendance module asks before it stores an override (registered as its port): forward to the ERP when
 * `erp.hrSync` is on, and refuse a day the ERP has locked (payroll finalized). The lock is read fresh from the ERP's day
 * row; when the ERP cannot be reached the override is stored and the ERP's later refusal shows on the day.
 */
export async function overrideErpCheck(userId: string, date: string): Promise<{ forward: boolean; locked: boolean }> {
  const api = hrApi();
  if (!api || !(await hrSyncOn())) return { forward: false, locked: false };
  const u = await getUser(userId);
  if (!u?.erpEmployeeId) return { forward: true, locked: false };
  const emp = u.erpEmployeeId;
  try {
    const days = await bounded(api.listAttendanceDays({ erpEmployeeId: emp, from: date, to: date }));
    return { forward: true, locked: !!days?.some((d) => d.date === date && d.locked) };
  } catch (e) {
    ctx().logger.warn({ err: e }, 'erp lock check failed');
    return { forward: true, locked: false };
  }
}

/** The ERP's answer for one override change, written on the attendance day by the attendance module (by event). */
async function overrideResult(p: { userId: string; branchId: string | null; businessDate: string; changeId: string }, state: 'pending' | 'synced' | 'refused', code: string | null, message: string | null) {
  await ctx().bus.emit('hr.attendance_override_synced', { ...p, state, code, message });
}

/** bus `attendance.overridden`: queue the change for the ERP (only when it was meant to be forwarded). */
export async function onAttendanceOverridden(p: Record<string, unknown>): Promise<void> {
  const userId = typeof p.userId === 'string' ? p.userId : null;
  const date = typeof p.businessDate === 'string' ? p.businessDate : null;
  if (!userId || !date || p.forward !== true || !(await hrSyncOn())) return;
  await enqueue(OUTBOX_PUSH_OVERRIDE, { userId, businessDate: date, changeId: String(p.changeId ?? ''), status: String(p.status ?? ''), reason: String(p.reason ?? ''), by: String(p.by ?? '') });
}

const OVERRIDE_INPUTS = new Set<AttendanceOverrideInput>(['absent', 'present', 'half_day', 'leave', 'holiday', 'weekly_off', 'auto']);

/**
 * Outbox `hr.push_override`: ERP `PUT /attendance-days/{employee}/{date}` with the status, reason and the admin's
 * name. A change already replaced by a newer one is not sent (the newer one is queued). Refusals (409 LOCKED …) are kept
 * for the data-quality page and shown on the day (`erpSync: refused`).
 */
export async function handlePushOverride(payload: Record<string, unknown>): Promise<OutboxResult> {
  const userId = String(payload.userId ?? '');
  const date = String(payload.businessDate ?? '');
  const changeId = String(payload.changeId ?? '');
  const status = String(payload.status ?? '') as AttendanceOverrideInput;
  if (!userId || !isIsoDate(date) || !changeId || !OVERRIDE_INPUTS.has(status)) return { status: 'failed', error: 'bad payload' };
  const api = hrApi();
  if (!api || !(await hrSyncOn())) return { status: 'done' };
  const u = await getUser(userId);
  if (!u) return { status: 'done' };
  const current = await attendanceOverrideOf(userId, date);
  if (current?.changeId !== changeId) return { status: 'done' };
  const reason = String(payload.reason ?? '');
  const by = String(payload.by ?? '');
  const branchId = u.branchIds[0] ?? null;
  const id = `override:${changeId}`;
  const base = { kind: 'override' as const, userId, branchId, businessDate: date, reason, by, overrideStatus: status };
  const ref = { userId, branchId, businessDate: date, changeId };
  if (!u.erpEmployeeId) {
    await markPush(id, { ...base, status: 'unlinked' });
    await overrideResult(ref, 'pending', 'NOT_LINKED', null);
    return { status: 'done' };
  }
  const actor = by ? await getUser(by) : null;
  const r = await boundedWrite(api.overrideAttendanceDay({ erpEmployeeId: u.erpEmployeeId, date, status, reason, actorName: actor ? displayName(actor) : 'Field app' }));
  const v = pushVerdict(r);
  if (!v.done) return { status: 'retry', error: v.error, ...(v.delaySec ? { delaySec: v.delaySec } : {}) };
  const code = r.kind === 'rejected' ? r.code : null;
  const message = r.kind === 'rejected' ? r.message : null;
  await markPush(id, { ...base, status: v.status, erpId: r.kind === 'ok' ? r.erpId : null, code, message });
  await overrideResult(ref, v.status === 'sent' ? 'synced' : 'refused', code, message);
  await invalidate(`att:${userId}:${monthOf(date)}`);
  await recordChange({ entity: 'hr_month', entityId: `${userId}:${monthOf(date)}`, userIds: [userId], branchId });
  return { status: 'done' };
}

/** The outbox gave up (24 h): keep it visible on the data-quality page. */
export async function onPushGaveUp(payload: Record<string, unknown>, error: string, kind: PushKind): Promise<void> {
  const userId = String(payload.userId ?? '');
  const date = String(payload.businessDate ?? '');
  const u = userId ? await getUser(userId) : null;
  if (kind === 'override') {
    const changeId = String(payload.changeId ?? '');
    await markPush(`override:${changeId}`, {
      kind,
      userId,
      branchId: u?.branchIds[0] ?? null,
      businessDate: date,
      status: 'failed',
      message: error.slice(0, 300),
      reason: String(payload.reason ?? ''),
      by: String(payload.by ?? ''),
      overrideStatus: String(payload.status ?? ''),
    });
    await overrideResult({ userId, branchId: u?.branchIds[0] ?? null, businessDate: date, changeId }, 'refused', 'GAVE_UP', error.slice(0, 300));
    return;
  }
  await markPush(kind === 'correction' ? `correction:${String(payload.eventId ?? '')}` : `day:${userId}:${date}`, {
    kind,
    userId,
    branchId: u?.branchIds[0] ?? null,
    businessDate: date,
    status: 'failed',
    message: error.slice(0, 300),
    ...(kind === 'correction' ? { reason: String(payload.reason ?? ''), by: String(payload.by ?? '') } : {}),
  });
}

/**
 * Job `hr.send-unlinked` (hourly): days and corrections kept `unlinked` whose person is now linked to an ERP employee
 * are queued again. Only the last 35 days (older ones are past the ERP payroll month).
 */
export async function resendUnlinked(): Promise<number> {
  if (!(await hrSyncOn())) return 0;
  const since = businessDate(new Date(now().getTime() - 35 * 86_400_000));
  const rows = (await HrPushModel.find({ status: 'unlinked', businessDate: { $gte: since } }).lean()) as {
    _id: string;
    kind: string;
    userId: string;
    businessDate: string;
    reason?: string | null;
    by?: string | null;
    overrideStatus?: string | null;
  }[];
  const linked = new Map<string, boolean>();
  let queued = 0;
  const days = new Set<string>();
  for (const r of rows) {
    if (!linked.has(r.userId)) linked.set(r.userId, !!(await getUser(r.userId))?.erpEmployeeId);
    if (!linked.get(r.userId)) continue;
    if (r.kind === 'correction') {
      await HrPushModel.deleteOne({ _id: r._id });
      await enqueue(OUTBOX_PUSH_CORRECTION, { userId: r.userId, businessDate: r.businessDate, eventId: r._id.replace(/^correction:/, ''), reason: r.reason ?? '', by: r.by ?? '' });
      queued++;
    } else if (r.kind === 'override') {
      await HrPushModel.deleteOne({ _id: r._id });
      await enqueue(OUTBOX_PUSH_OVERRIDE, { userId: r.userId, businessDate: r.businessDate, changeId: r._id.replace(/^override:/, ''), status: r.overrideStatus ?? '', reason: r.reason ?? '', by: r.by ?? '' });
      queued++;
    } else days.add(`${r.userId}|${r.businessDate}`);
  }
  for (const d of days) {
    const [userId, date] = d.split('|') as [string, string];
    await onAttendanceDay({ userId, businessDate: date });
    queued++;
  }
  return queued;
}

/**
 * FR-HR-001 data quality: field staff in scope with no ERP employee (their attendance cannot reach the ERP), with how
 * many events wait for the link, and what the ERP refused or what was given up on.
 */
export async function dataQuality(actor: AuthUser, q: { branchId?: string | undefined }) {
  if (q.branchId && !canSeeBranch(actor, q.branchId)) throw notFound('branch');
  const branches = q.branchId ? [q.branchId] : hasAllBranches(actor) ? undefined : actor.branchIds;
  const staff = await listByRole(['field_staff'], branches);
  const scope = branches ? { branchId: { $in: branches } } : {};
  const waiting = (await HrPushModel.aggregate([
    { $match: { status: 'unlinked', ...scope } },
    { $group: { _id: '$userId', events: { $sum: 1 }, oldest: { $min: '$businessDate' } } },
  ])) as { _id: string; events: number; oldest: string }[];
  const byUser = new Map(waiting.map((w) => [w._id, w]));
  const problems = (await HrPushModel.find({ status: { $in: ['rejected', 'failed'] }, ...scope }).sort({ at: -1 }).limit(200).lean()) as {
    _id: string;
    kind: string;
    userId: string;
    branchId: string | null;
    businessDate: string;
    status: string;
    code: string | null;
    message: string | null;
    at: Date;
  }[];
  return {
    hrSync: await hrSyncOn(),
    unlinked: staff
      .filter((s) => !s.erpEmployeeId)
      .map((s) => ({
        userId: s.id,
        name: s.name,
        employeeCode: s.employeeCode,
        branchId: s.branchIds[0] ?? null,
        waitingEvents: byUser.get(s.id)?.events ?? 0,
        oldestDate: byUser.get(s.id)?.oldest ?? null,
      })),
    problems: problems.map((p) => ({
      id: p._id,
      kind: p.kind as PushKind,
      userId: p.userId,
      branchId: p.branchId,
      businessDate: p.businessDate,
      status: p.status as 'rejected' | 'failed',
      code: p.code,
      message: p.message,
      at: p.at.toISOString(),
    })),
  };
}

// ---------------- FR-HR-002: attendance from the ERP ----------------

export interface HrDay {
  businessDate: string;
  status: string;
  dayKind: string | null;
  holidayName: string | null;
  shiftStart: string | null;
  shiftEnd: string | null;
  firstIn: string | null;
  lastOut: string | null;
  lateMin: number;
  lateKind: 'none' | 'small' | 'big';
  halfDay: boolean;
  offDayDuty: boolean;
  overtimeMin: number;
  planChoice: 'work' | 'off' | null;
  source: string | null;
  corrected: boolean;
  correction: { reason: string | null; byName: string | null; at: string | null } | null;
  locked: boolean;
}

export type HrSummary = Omit<ErpAttendanceSummary, 'erpEmployeeId' | 'month'>;

const erpDay = (d: ErpAttendanceDay): HrDay => ({
  businessDate: d.date,
  status: d.status,
  dayKind: d.dayKind,
  holidayName: d.holidayName,
  shiftStart: d.shiftStart,
  shiftEnd: d.shiftEnd,
  firstIn: d.firstIn,
  lastOut: d.lastOut,
  lateMin: d.lateMin,
  lateKind: d.lateKind,
  halfDay: d.halfDay,
  offDayDuty: d.offDayDuty,
  overtimeMin: d.overtimeMin,
  planChoice: d.planChoice,
  source: d.source,
  corrected: !!d.correction || d.source === 'correction',
  correction: d.correction ? { reason: d.correction.reason, byName: d.correction.byName, at: d.correction.at } : null,
  locked: d.locked,
});

const erpSummary = (s: ErpAttendanceSummary): HrSummary => {
  const { erpEmployeeId: _e, month: _m, ...rest } = s;
  return rest;
};

const LOCAL_KINDS = new Set(['holiday', 'weekly_off', 'leave']);

/** FOS's own derivation, in the same shape (fallback; ADR-077). Pay figures are the ERP's only: null here. */
async function localMonth(userId: string, month: string): Promise<{ days: HrDay[]; summary: HrSummary | null }> {
  const m = await attendanceMyMonth({ id: userId }, month);
  const days: HrDay[] = m.days.map((d) => ({
    businessDate: d.businessDate,
    status: String(d.status),
    dayKind: LOCAL_KINDS.has(String(d.status)) ? String(d.status) : 'working',
    holidayName: null,
    shiftStart: null,
    shiftEnd: null,
    firstIn: d.firstIn,
    lastOut: d.lastOut,
    lateMin: d.lateMin,
    lateKind: d.lateKind,
    halfDay: d.halfDay,
    offDayDuty: (d.flags as string[]).includes('worked_on_off_day'),
    overtimeMin: d.overtimeMin,
    planChoice: null,
    source: d.corrected ? 'correction' : 'app',
    corrected: d.corrected,
    correction: null,
    locked: false,
  }));
  const s = m.summary;
  const offDayOvertime = days.filter((d) => d.offDayDuty).reduce((a, d) => a + d.overtimeMin, 0);
  return {
    days,
    summary: s
      ? {
          presentDays: s.present,
          absentDays: s.absent,
          halfDays: s.bigLateHalfDays,
          manualHalfDays: s.manualHalfDays,
          holidays: s.holiday,
          weeklyOffs: s.weeklyOff,
          offDayDuties: s.offDaysWorked,
          pendingDays: 0,
          smallLates: s.smallLateCount,
          bigLates: s.bigLateCount,
          lateDeductionDays: s.lateDeductionDays,
          overtimeNormalMin: s.overtimeMin - offDayOvertime,
          overtimeOffDayMin: offDayOvertime,
          overtimeDays: s.overtimeDays,
          payableDays: null,
          offDayDutyRate: null,
          offDayDutyPayPoisha: null,
          locked: false,
        }
      : null,
  };
}

/** One person's month: the ERP's result when `erp.hrSync` is on and they are linked, else FOS's own (`source`). */
async function attendanceMonthOf(u: UserView, month: string) {
  const local = async (reason: string) => ({ month, source: 'local' as const, reason, erpFetchedAt: null, stale: false, ...(await localMonth(u.id, month)) });
  const api = hrApi();
  if (!(await hrSyncOn()) || !api) return local('hr_sync_off');
  if (!u.erpEmployeeId) return local('not_linked');
  const emp = u.erpEmployeeId;
  const { from, to } = monthRange(month);
  try {
    const c = await cached(`att:${u.id}:${month}`, u.id, async () => {
      const [days, summary] = await Promise.all([api.listAttendanceDays({ erpEmployeeId: emp, from, to }), api.getAttendanceSummary({ erpEmployeeId: emp, month })]);
      return days === null ? null : { days: days.map(erpDay), summary: summary ? erpSummary(summary) : null };
    });
    if (!c) return local('erp_hr_off');
    return { month, source: 'erp' as const, reason: null, erpFetchedAt: iso(c.erpFetchedAt), stale: c.stale, days: c.value.days, summary: c.value.summary };
  } catch (e) {
    if (e instanceof AppError && e.code === 'ERP_UNAVAILABLE') return local('erp_unavailable');
    throw e;
  }
}

export async function myAttendance(user: AuthUser, month: string) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return attendanceMonthOf(u, validMonth(month));
}

export async function userAttendance(actor: AuthUser, userId: string, month: string) {
  return attendanceMonthOf(await getUserInScope(actor, userId), validMonth(month));
}

// ---------------- FR-HR-002: shift, weekly offs, holidays ----------------

type ShiftView = { scope: 'employee' | 'branch' | 'default' | 'local'; start: string; end: string; graceMin: number | null };

/** The ERP rule that applies to one employee: their own, else their branch's, else the ERP defaults (shift only). */
export function effectiveShift(shifts: ErpShifts, emp: string, erpBranch: string | null): ShiftView | null {
  const own = shifts.items.find((r) => r.scope === 'employee' && r.erpEmployeeId === emp);
  const br = erpBranch ? shifts.items.find((r) => r.scope === 'branch' && r.erpBranchId === erpBranch) : undefined;
  const r = own ?? br;
  if (r) return { scope: r.scope, start: r.start, end: r.end, graceMin: r.graceMin };
  return shifts.defaults ? { scope: 'default', ...shifts.defaults } : null;
}

export function effectiveWeeklyOffs(rules: ErpWeeklyOffRule[], emp: string, erpBranch: string | null): { scope: 'employee' | 'branch' | 'none'; weekdays: number[] } {
  const r = rules.find((x) => x.scope === 'employee' && x.erpEmployeeId === emp) ?? (erpBranch ? rules.find((x) => x.scope === 'branch' && x.erpBranchId === erpBranch) : undefined);
  return r ? { scope: r.scope, weekdays: r.weekdays } : { scope: 'none', weekdays: [] };
}

async function erpBranchOf(u: UserView): Promise<string | null> {
  const b = u.branchIds[0] ? await getBranch(u.branchIds[0]) : null;
  return b?.erpBranchId ?? null;
}

async function scheduleOf(u: UserView, month: string) {
  const branchId = u.branchIds[0] ?? null;
  const year = Number(month.slice(0, 4));
  const local = async (reason: string) => {
    const shift = await resolveShift(u.shiftId, branchId);
    const hol = await listHolidays(year, branchId ?? undefined);
    return {
      month,
      source: 'local' as const,
      reason,
      erpFetchedAt: null,
      stale: false,
      shift: { scope: 'local' as const, start: shift.start, end: shift.end, graceMin: shift.lateGraceMin },
      weeklyOffs: cleanWeekdays(shift.weeklyOff),
      weeklyOffsScope: 'local' as const,
      holidays: hol.filter((h) => h.date.startsWith(month)).map((h) => ({ date: h.date, name: h.name.en || h.name.bn })),
    };
  };
  const api = hrApi();
  if (!(await hrSyncOn()) || !api) return local('hr_sync_off');
  if (!u.erpEmployeeId) return local('not_linked');
  const emp = u.erpEmployeeId;
  const erpBranch = await erpBranchOf(u);
  try {
    const shifts = await cached('shifts', null, () => api.listShifts());
    const offs = await cached('weeklyoffs', null, () => api.listWeeklyOffs());
    const hol = await cached(`holidays:${year}`, null, () => api.listHolidays({ year }));
    if (!shifts || !offs || !hol) return local('erp_hr_off');
    const w = effectiveWeeklyOffs(offs.value, emp, erpBranch);
    return {
      month,
      source: 'erp' as const,
      reason: null,
      erpFetchedAt: oldest(shifts, offs, hol),
      stale: anyStale(shifts, offs, hol),
      shift: effectiveShift(shifts.value, emp, erpBranch),
      weeklyOffs: w.weekdays,
      weeklyOffsScope: w.scope,
      holidays: hol.value.filter((h) => h.date.startsWith(month) && (!h.erpBranchIds.length || (erpBranch !== null && h.erpBranchIds.includes(erpBranch)))).map((h) => ({ date: h.date, name: h.name })),
    };
  } catch (e) {
    if (e instanceof AppError && e.code === 'ERP_UNAVAILABLE') return local('erp_unavailable');
    throw e;
  }
}

export async function mySchedule(user: AuthUser, month: string) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return scheduleOf(u, validMonth(month));
}

/** Admin: the ERP's shift and weekly-off rules (with the FOS branch where known), its defaults and the year's holidays. */
export async function hrSettings(year: number) {
  const api = await requireHr();
  const shifts = await cached('shifts', null, () => api.listShifts());
  const offs = await cached('weeklyoffs', null, () => api.listWeeklyOffs());
  const hol = await cached(`holidays:${year}`, null, () => api.listHolidays({ year }));
  if (!shifts || !offs || !hol) throw notEnabled();
  const fosBranch = new Map<string, string | null>();
  const branchOf = async (erpId: string | null) => {
    if (!erpId) return null;
    if (!fosBranch.has(erpId)) fosBranch.set(erpId, (await getByErpBranchId(erpId))?.id ?? null);
    return fosBranch.get(erpId) ?? null;
  };
  const shiftRows = [];
  for (const r of shifts.value.items) shiftRows.push({ id: r.erpId, scope: r.scope, erpBranchId: r.erpBranchId, branchId: await branchOf(r.erpBranchId), erpEmployeeId: r.erpEmployeeId, start: r.start, end: r.end, graceMin: r.graceMin });
  const offRows = [];
  for (const r of offs.value) offRows.push({ id: r.erpId, scope: r.scope, erpBranchId: r.erpBranchId, branchId: await branchOf(r.erpBranchId), erpEmployeeId: r.erpEmployeeId, weekdays: r.weekdays });
  return {
    erpFetchedAt: oldest(shifts, offs, hol),
    stale: anyStale(shifts, offs, hol),
    defaults: shifts.value.defaults,
    shifts: shiftRows,
    weeklyOffs: offRows,
    holidays: hol.value.map((h) => ({ date: h.date, name: h.name, erpBranchIds: h.erpBranchIds })),
  };
}

function linkedOrConflict(u: UserView): string {
  if (!u.erpEmployeeId) throw new AppError('INVALID_STATE', { reason: 'NOT_LINKED_TO_ERP', userId: u.id });
  return u.erpEmployeeId;
}

/** ERP codes FOS shows with its own rule name. */
const RULE_OF: Record<string, string> = { PLAN_WINDOW_CLOSED: 'OFF_DAY_PLAN_WINDOW' };

/** Turns an ERP write answer into the HTTP answer: ok passes, a refusal is 422 (ERP_REJECTED), the rest 503. */
function writeOrThrow(r: ErpHrWriteResult): void {
  if (r.kind === 'ok') return;
  if (r.kind === 'rejected') throw businessRule(RULE_OF[r.code] ?? 'ERP_REJECTED', { erpCode: r.code, message: r.message });
  throw new AppError('ERP_UNAVAILABLE', { reason: r.kind === 'fatal' ? r.code : r.error.slice(0, 120) });
}

export async function userRules(actor: AuthUser, userId: string, opts: { force?: boolean } = { force: true }) {
  const api = await requireHr();
  const u = await getUserInScope(actor, userId);
  const emp = linkedOrConflict(u);
  const erpBranch = await erpBranchOf(u);
  const shifts = await cached('shifts', null, () => api.listShifts(), opts);
  const offs = await cached('weeklyoffs', null, () => api.listWeeklyOffs(), opts);
  const rules = await cached(`rules:${u.id}`, u.id, () => api.getEmployeeRules(emp), opts);
  if (!shifts || !offs) throw notEnabled();
  const w = effectiveWeeklyOffs(offs.value, emp, erpBranch);
  return {
    userId: u.id,
    erpFetchedAt: oldest(shifts, offs, rules),
    stale: anyStale(shifts, offs, rules),
    shift: effectiveShift(shifts.value, emp, erpBranch),
    weeklyOffs: w.weekdays,
    weeklyOffsScope: w.scope,
    offDayDutyRate: rules?.value.offDayDutyRate ?? null,
    offDayDutyRateIsDefault: rules?.value.isDefault ?? true,
  };
}

/**
 * FR-HR-002: admin sets a person's own ERP shift and weekly offs (null removes the override: the branch rule applies
 * again) and the off-day duty rate (proxied; the ERP stores them). Audited.
 */
export async function setUserRules(
  actor: AuthUser,
  userId: string,
  input: { shift?: { start: string; end: string; graceMin?: number | undefined } | null | undefined; weeklyOffs?: number[] | null | undefined; offDayDutyRate?: string | null | undefined },
  meta: RequestMeta,
) {
  const api = await requireHr();
  const u = await getUserInScope(actor, userId);
  const emp = linkedOrConflict(u);
  if (input.shift === undefined && input.weeklyOffs === undefined && input.offDayDutyRate === undefined)
    throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'body', message: 'send shift, weeklyOffs or offDayDutyRate' }] });
  const before = await userRules(actor, u.id, { force: false }).catch(() => null);
  const after: Record<string, unknown> = {};
  if (input.shift !== undefined) {
    const shift = input.shift ? { start: input.shift.start, end: input.shift.end, graceMin: input.shift.graceMin ?? null } : null;
    writeOrThrow(await boundedWrite(api.putEmployeeShift(emp, shift)));
    after.shift = shift;
  }
  if (input.weeklyOffs !== undefined) {
    const days = input.weeklyOffs ? cleanWeekdays(input.weeklyOffs) : null;
    writeOrThrow(await boundedWrite(api.putEmployeeWeeklyOffs(emp, days)));
    after.weeklyOffs = days;
  }
  if (input.offDayDutyRate !== undefined) {
    writeOrThrow(await boundedWrite(api.putEmployeeRules(emp, { offDayDutyRate: input.offDayDutyRate })));
    after.offDayDutyRate = input.offDayDutyRate;
  }
  await audit.record({ actor, action: 'hr.rules_set', entity: 'user', entityId: u.id, branchId: u.branchIds[0] ?? null, before, after, meta });
  await invalidate('shifts');
  await invalidate('weeklyoffs');
  await invalidate(`rules:${u.id}`);
  await invalidate(`att:${u.id}:`);
  await recordChange({ entity: 'hr_schedule', entityId: u.id, userIds: [u.id], branchId: u.branchIds[0] ?? null });
  return userRules(actor, u.id);
}

// ---------------- FR-HR-003: off-day plans ----------------

const planView = (p: { date: string; plan: 'work' | 'off'; chosenAt: string | null; source: string | null }, t: Date) => {
  const w = offDayPlanWindow(p.date, t);
  return { date: p.date, plan: p.plan, chosenAt: p.chosenAt, source: p.source, editable: w.open, opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() };
};

export async function myOffDayPlans(user: AuthUser, month: string) {
  const api = await requireHr();
  validMonth(month);
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const emp = linkedOrConflict(u);
  const { from, to } = monthRange(month);
  const c = await cached(`plans:${u.id}:${month}`, u.id, () => api.listOffDayPlans({ erpEmployeeId: emp, from, to }));
  if (!c) throw notEnabled();
  const t = now();
  return { month, erpFetchedAt: iso(c.erpFetchedAt), stale: c.stale, items: c.value.map((p) => planView(p, t)) };
}

export async function setMyOffDayPlan(user: AuthUser, date: string, input: { plan: 'work' | 'off' }, meta: RequestMeta) {
  const api = await requireHr();
  if (!isIsoDate(date)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'date', message: 'YYYY-MM-DD' }] });
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const emp = linkedOrConflict(u);
  const w = offDayPlanWindow(date, now());
  if (!w.open) throw businessRule('OFF_DAY_PLAN_WINDOW', { opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() });
  writeOrThrow(await boundedWrite(api.putOffDayPlan({ erpEmployeeId: emp, date, plan: input.plan })));
  await audit.record({ actor: user, action: 'hr.off_day_plan_set', entity: 'user', entityId: u.id, branchId: u.branchIds[0] ?? null, after: { date, plan: input.plan }, meta });
  await invalidate(`plans:${u.id}:${monthOf(date)}`);
  await invalidate(`att:${u.id}:${monthOf(date)}`);
  const list = await myOffDayPlans(user, monthOf(date));
  return list.items.find((p) => p.date === date) ?? planView({ date, plan: input.plan, chosenAt: null, source: null }, now());
}

// ---------------- FR-HR-004: payslips and advances ----------------

async function payslipsOf(u: UserView, month: string) {
  const api = await requireHr();
  validMonth(month);
  const noAdvances = { outstandingPoisha: 0, advancedPoisha: 0, recoveredPoisha: 0, plannedNextDeductionPoisha: 0, items: [] };
  if (!u.erpEmployeeId) return { month, linked: false, erpFetchedAt: null, stale: false, items: [], advances: noAdvances };
  const emp = u.erpEmployeeId;
  const slips = await cached(`pay:${u.id}:${month}`, u.id, () => api.listPayslips({ erpEmployeeId: emp, month }));
  const adv = await cached(`adv:${u.id}`, u.id, () => api.getAdvances({ erpEmployeeId: emp }));
  const b = adv?.value.balance;
  return {
    month,
    linked: true,
    erpFetchedAt: oldest(slips, adv),
    stale: anyStale(slips, adv),
    items: (slips?.value ?? []).map(({ erpEmployeeId: _e, ...p }) => p),
    advances: {
      outstandingPoisha: b?.outstandingPoisha ?? 0,
      advancedPoisha: b?.advancedPoisha ?? 0,
      recoveredPoisha: b?.recoveredPoisha ?? 0,
      plannedNextDeductionPoisha: b?.plannedNextDeductionPoisha ?? 0,
      items: (adv?.value.items ?? []).map((a) => ({ id: a.erpAdvanceId, date: a.date, amountPoisha: a.amountPoisha, plannedMonthlyDeductionPoisha: a.plannedMonthlyDeductionPoisha, notes: a.notes })),
    },
  };
}

export async function myPayslips(user: AuthUser, month: string) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return payslipsOf(u, month);
}

export async function userPayslips(actor: AuthUser, userId: string, month: string) {
  await requireHr();
  return payslipsOf(await getUserInScope(actor, userId), month);
}

/**
 * 1.99.0 (FR-HR-013, admin-web request): the payslips and advances of everyone in scope for one month, in one call.
 * The ERP answers payslips per employee only, so this asks it once per linked person (5 at a time), each through the
 * same cache as GET /users/{id}/payslips; a person the ERP cannot answer comes back empty with `stale`, the rest
 * still arrive. Amounts are the ERP's; nothing is added up here (CLAUDE.md §2.1).
 */
export async function teamPayroll(actor: AuthUser, q: { branchId?: string | undefined; month: string }) {
  await requireHr();
  const month = validMonth(q.month);
  const people = await teamOf(actor, q.branchId);
  const codes = await branchCodesOf(people.map((u) => u.id));
  type Slips = Awaited<ReturnType<typeof payslipsOf>>;
  const empty: Slips = { month, linked: true, erpFetchedAt: null, stale: true, items: [], advances: { outstandingPoisha: 0, advancedPoisha: 0, recoveredPoisha: 0, plannedNextDeductionPoisha: 0, items: [] } };
  let failed: unknown = null;
  const one = (u: UserView): Promise<Slips> =>
    payslipsOf(u, month).catch((e: unknown) => {
      // One person the ERP cannot answer (and nothing cached) must not hide everyone else's.
      if (!(e instanceof AppError) || e.status !== 503) throw e;
      failed = e;
      return empty;
    });
  const slips: Slips[] = [];
  for (let i = 0; i < people.length; i += 5) slips.push(...(await Promise.all(people.slice(i, i + 5).map(one))));
  if (failed && slips.every((x) => !x.linked || x === empty)) throw failed; // nothing at all came back: same 503 as one person
  const items = people.map((u, i) => ({ user: { id: u.id, name: u.name, employeeCode: u.employeeCode, role: u.role, branchCode: codes.get(u.id) ?? null }, ...slips[i]! }));
  const fetched = items.map((i) => i.erpFetchedAt).filter((d) => d !== null).sort((a, b) => String(a).localeCompare(String(b)));
  return { month, branchId: q.branchId ?? null, erpFetchedAt: fetched[0] ?? null, stale: items.some((i) => i.stale), linked: items.filter((i) => i.linked).length, items };
}

// ---------------- FR-HR-005: targets and performance ----------------

async function performanceOf(u: UserView, month: string) {
  const api = await requireHr();
  validMonth(month);
  const empty = { salesTargetPoisha: null, collectionTargetPoisha: null, notes: null, salesPoisha: 0, collectionsPoisha: 0, salesAchievementPct: null, collectionAchievementPct: null, branches: [] };
  if (!u.erpEmployeeId) return { userId: u.id, month, linked: false, erpFetchedAt: null, stale: false, ...empty };
  const emp = u.erpEmployeeId;
  const perf = await cached(`perf:${u.id}:${month}`, u.id, () => api.getEmployeePerformance({ erpEmployeeId: emp, month }));
  const target = await cached(`target:${u.id}:${month}`, u.id, () => api.getEmployeeTarget({ erpEmployeeId: emp, month }));
  if (!perf && !target) throw notEnabled();
  const p = perf?.value ?? null;
  const t = target?.value ?? null;
  const branches = [];
  for (const b of p?.branches ?? []) {
    const fos = await getByErpBranchId(b.erpBranchId);
    branches.push({ branchId: fos?.id ?? null, erpBranchId: b.erpBranchId, name: fos?.name ?? null, erpBranchName: b.erpBranchName, salesPoisha: b.salesPoisha, salesCount: b.salesCount, collectionsPoisha: b.collectionsPoisha });
  }
  return {
    userId: u.id,
    month,
    linked: true,
    erpFetchedAt: oldest(perf, target),
    stale: anyStale(perf, target),
    salesTargetPoisha: t ? t.salesTargetPoisha : (p?.salesTargetPoisha ?? null),
    collectionTargetPoisha: t ? t.collectionTargetPoisha : (p?.collectionTargetPoisha ?? null),
    notes: t?.notes ?? null,
    salesPoisha: p?.salesPoisha ?? 0,
    collectionsPoisha: p?.collectionsPoisha ?? 0,
    salesAchievementPct: p?.salesAchievementPct ?? null,
    collectionAchievementPct: p?.collectionAchievementPct ?? null,
    branches,
  };
}

export async function myPerformance(user: AuthUser, month: string) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return performanceOf(u, month);
}

export async function userPerformance(actor: AuthUser, userId: string, month: string) {
  await requireHr();
  return performanceOf(await getUserInScope(actor, userId), month);
}

/** FR-HR-005: admin sets a person's ERP monthly sales and collection targets (totals; both null removes). Audited. */
export async function setUserTarget(
  actor: AuthUser,
  userId: string,
  input: { month: string; salesTargetPoisha: number | null; collectionTargetPoisha: number | null; notes?: string | undefined },
  meta: RequestMeta,
) {
  const api = await requireHr();
  validMonth(input.month);
  const u = await getUserInScope(actor, userId);
  const emp = linkedOrConflict(u);
  const before = (await HrCacheModel.findById(`target:${u.id}:${input.month}`).lean())?.value ?? null;
  writeOrThrow(
    await boundedWrite(api.putEmployeeTarget({ erpEmployeeId: emp, month: input.month, salesTargetPoisha: input.salesTargetPoisha, collectionTargetPoisha: input.collectionTargetPoisha, notes: input.notes ?? null })),
  );
  await audit.record({
    actor,
    action: 'hr.target_set',
    entity: 'user',
    entityId: u.id,
    branchId: u.branchIds[0] ?? null,
    before,
    after: { month: input.month, salesTargetPoisha: input.salesTargetPoisha, collectionTargetPoisha: input.collectionTargetPoisha },
    meta,
  });
  await invalidate(`target:${u.id}:${input.month}`);
  await invalidate(`perf:${u.id}:${input.month}`);
  await invalidate(`perflist:${input.month}`);
  await recordChange({ entity: 'hr_performance', entityId: `${u.id}:${input.month}`, userIds: [u.id], branchId: u.branchIds[0] ?? null });
  return performanceOf(u, input.month);
}

// ---------------- 1.62.0 FR-HR-012: the team's month and bulk targets ----------------

const TEAM_ROLES = ['field_staff', 'branch_manager', 'area_manager'] as const;

/** People in scope whose ERP month the team screens show: one branch (checked, else 404) or every branch in scope. */
async function teamOf(actor: AuthUser, branchId: string | undefined): Promise<UserView[]> {
  if (branchId && !canSeeBranch(actor, branchId)) throw notFound('branch');
  const branches = branchId ? [branchId] : hasAllBranches(actor) ? undefined : actor.branchIds;
  return (await listByRole([...TEAM_ROLES], branches)).sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
}

/**
 * GET /hr/performance: every person's ERP monthly target and achievement with one ERP call (`employee-performance`
 * without `employee_id`, cached like every HR read), next to the field (FOS) month: daily targets summed to date,
 * collected and achievement. ERP money is the ERP's; FOS money is field collections, labelled apart (CLAUDE.md §2.1).
 */
export async function teamPerformance(actor: AuthUser, q: { branchId?: string | undefined; month: string }) {
  const api = await requireHr();
  const month = validMonth(q.month);
  const people = await teamOf(actor, q.branchId);
  const all = await cached(`perflist:${month}`, null, () => api.listEmployeePerformance({ month }));
  if (!all) throw notEnabled();
  const byEmp = new Map(all.value.map((p) => [p.erpEmployeeId, p]));
  const codes = await branchCodesOf(people.map((u) => u.id));
  const today = businessDate(now());
  // The field month only exists up to today; a future month has none.
  const fos = month <= thisMonth() ? await fosStaffPerformance(actor, { period: 'monthly', date: month, ...(q.branchId ? { branchId: q.branchId } : {}) }) : [];
  const fosOf = new Map(fos.map((f) => [f.userId, f]));
  const items = people.map((u) => {
    const p = u.erpEmployeeId ? byEmp.get(u.erpEmployeeId) : undefined;
    const f = fosOf.get(u.id);
    return {
      user: { id: u.id, name: u.name, employeeCode: u.employeeCode, role: u.role, branchCode: codes.get(u.id) ?? null },
      linked: !!u.erpEmployeeId,
      salesTargetPoisha: p?.salesTargetPoisha ?? null,
      collectionTargetPoisha: p?.collectionTargetPoisha ?? null,
      salesPoisha: p?.salesPoisha ?? 0,
      collectionsPoisha: p?.collectionsPoisha ?? 0,
      salesAchievementPct: p?.salesAchievementPct ?? null,
      collectionAchievementPct: p?.collectionAchievementPct ?? null,
      fos: f
        ? {
            targetToDatePoisha: f.targetToDatePoisha,
            collectedPoisha: Object.values(f.collectedPoisha).reduce((a, b) => a + b, 0),
            amountAchievement: f.amountAchievement,
            visitAchievement: f.visitAchievement,
          }
        : null,
    };
  });
  return {
    month,
    branchId: q.branchId ?? null,
    expectedToDatePct: expectedToDatePct(month, today),
    erpFetchedAt: iso(all.erpFetchedAt),
    stale: all.stale,
    linked: items.filter((i) => i.linked).length,
    items,
  };
}

/**
 * PUT /hr/targets: up to 200 people's monthly targets in one ERP request (all or nothing in the ERP). A person out of
 * scope or not linked to an ERP employee is reported per item and left out of the ERP request; an ERP refusal or
 * outage fails the whole request (nothing was saved). Each saved target is audited like PUT /hr/users/{id}/target.
 */
export async function setTargets(
  actor: AuthUser,
  input: { month: string; items: { userId: string; salesTargetPoisha: number | null; collectionTargetPoisha: number | null; notes?: string | undefined }[] },
  meta: RequestMeta,
) {
  const api = await requireHr();
  const month = validMonth(input.month);
  const results: { userId: string; status: 'saved' | 'not_found' | 'not_linked' }[] = [];
  const ok: { u: UserView; item: (typeof input.items)[number] }[] = [];
  for (const item of input.items) {
    const u = await getUserInScope(actor, item.userId).catch(() => null);
    if (!u) results.push({ userId: item.userId, status: 'not_found' });
    else if (!u.erpEmployeeId) results.push({ userId: item.userId, status: 'not_linked' });
    else ok.push({ u, item });
  }
  if (ok.length) {
    writeOrThrow(
      await boundedWrite(
        api.putEmployeeTargets(ok.map(({ u, item }) => ({ erpEmployeeId: u.erpEmployeeId!, month, salesTargetPoisha: item.salesTargetPoisha, collectionTargetPoisha: item.collectionTargetPoisha, notes: item.notes ?? null }))),
      ),
    );
    for (const { u, item } of ok) {
      const before = (await HrCacheModel.findById(`target:${u.id}:${month}`).lean())?.value ?? null;
      await audit.record({
        actor,
        action: 'hr.target_set',
        entity: 'user',
        entityId: u.id,
        branchId: u.branchIds[0] ?? null,
        before,
        after: { month, salesTargetPoisha: item.salesTargetPoisha, collectionTargetPoisha: item.collectionTargetPoisha, bulk: true },
        meta,
      });
      await invalidate(`target:${u.id}:${month}`);
      await invalidate(`perf:${u.id}:${month}`);
      await recordChange({ entity: 'hr_performance', entityId: `${u.id}:${month}`, userIds: [u.id], branchId: u.branchIds[0] ?? null });
      results.push({ userId: u.id, status: 'saved' });
    }
    await invalidate(`perflist:${month}`);
  }
  const order = new Map(input.items.map((i, n) => [i.userId, n]));
  results.sort((a, b) => order.get(a.userId)! - order.get(b.userId)!);
  return { month, saved: results.filter((r) => r.status === 'saved').length, results };
}

// ---------------- 1.63.0 FR-ATT-018: corrections made in the ERP ----------------

const instant = (v: string | null | undefined): Date | null => {
  if (!v || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Outbox `hr.import_corrections`: read the person's ERP days of [from, to] (to at most today) and import every day an
 * ERP user corrected (channel erp, or none from an older ERP; field_api = FOS's own change, skipped). A correction with
 * no status removes an earlier ERP override (`auto`) and otherwise keeps only the ERP times. The attendance module
 * decides what wins (newest change). ERP unreachable → retry.
 */
export async function handleImportCorrections(payload: Record<string, unknown>): Promise<OutboxResult> {
  const userId = typeof payload.userId === 'string' ? payload.userId : '';
  const from = typeof payload.from === 'string' ? payload.from : '';
  const to0 = typeof payload.to === 'string' ? payload.to : '';
  if (!userId || !isIsoDate(from) || !isIsoDate(to0)) return { status: 'failed', error: 'bad payload' };
  if (!(await hrSyncOn())) return { status: 'done' };
  const api = hrApi();
  const u = await getUser(userId);
  if (!api || !u?.erpEmployeeId) return { status: 'done' };
  const today = businessDate(now());
  const to = to0 > today ? today : to0;
  if (from > to) return { status: 'done' };
  let days: ErpAttendanceDay[] | null;
  try {
    days = await bounded(api.listAttendanceDays({ erpEmployeeId: u.erpEmployeeId, from, to }));
  } catch (e) {
    return { status: 'retry', error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
  }
  for (const d of days ?? []) {
    const c = d.correction;
    const at = instant(c?.at);
    if (!c || !at || c.channel === 'field_api' || d.erpEmployeeId !== u.erpEmployeeId) continue;
    const decoded = fromErpCorrectionStatus(c.status, (c.reason ?? '').trim());
    const mine = await attendanceOverrideOf(u.id, d.date);
    // No status from the ERP: an override the ERP set before is removed; one FOS set stays.
    const status = decoded.status ?? (c.status === null && mine?.source === 'erp' ? 'auto' : null);
    await importErpAttendanceCorrection(u, d.date, { status, firstIn: instant(c.firstIn), lastOut: instant(c.lastOut), reason: decoded.reason, byName: (c.byName ?? '').trim() || 'ERP', at });
  }
  return { status: 'done' };
}

// ---------------- FR-HR-006: ERP webhooks ----------------

/** Who an HR event is about: the employee, else everyone linked in the branch, else everyone linked. */
async function peopleOf(ev: ErpChangeEvent): Promise<UserView[]> {
  if (ev.erpEmployeeId) return findByErpEmployeeId(ev.erpEmployeeId);
  if (ev.erpBranchId) {
    const b = await getByErpBranchId(ev.erpBranchId);
    return b ? (await listByRole([...ALL_ROLES], [b.id])).filter((u) => !!u.erpEmployeeId) : [];
  }
  return (await listByRole([...ALL_ROLES])).filter((u) => !!u.erpEmployeeId);
}

/**
 * `attendance.changed` (employee, branch), `hr_settings.changed` (branch, or employee + branch), `payroll.changed`
 * (employee, branch; no month): the cached answers are dropped and the phones of the people concerned get a change
 * (`hr_month`, `hr_schedule`, `payslip` of the current month, or of the month the event names), so they reload.
 */
export async function onErpEvent(ev: ErpChangeEvent): Promise<ErpEventOutcome> {
  if (!(await hrSyncOn())) return 'ignored';
  const people = await peopleOf(ev);
  // An employee or branch FOS has no user for: nothing cached for them, nobody to tell.
  if ((ev.erpEmployeeId || ev.erpBranchId) && !people.length) return 'ignored';
  const month = ev.month ?? (ev.date ? monthOf(ev.date) : thisMonth());
  const change = async (entity: string, u: UserView, entityId: string) => recordChange({ entity, entityId, userIds: [u.id], branchId: u.branchIds[0] ?? null });
  if (ev.type === 'attendance.changed') {
    for (const u of people) {
      await invalidate(`att:${u.id}:`);
      await invalidate(`plans:${u.id}:`);
      await change('hr_month', u, `${u.id}:${month}`);
      // 1.63.0 (FR-ATT-018): a change FOS itself sent (channel field_api) is not imported back. An older ERP sends no
      // channel: the import tells FOS's own changes apart by time and reason. No date: the whole month is read.
      if (ev.erpEmployeeId && ev.channel !== 'field_api') {
        const range = ev.date ? { from: ev.date, to: ev.date } : monthRange(month);
        await enqueue(OUTBOX_IMPORT_CORRECTIONS, { userId: u.id, from: range.from, to: range.to });
      }
    }
    return 'applied';
  }
  if (ev.type === 'hr_settings.changed') {
    await invalidate('shifts');
    await invalidate('weeklyoffs');
    await invalidate('holidays:');
    for (const u of people) {
      await invalidate(`rules:${u.id}`);
      await invalidate(`att:${u.id}:`);
      await change('hr_schedule', u, u.id);
    }
    return 'applied';
  }
  if (ev.type === 'payroll.changed') {
    // The event names no month: the team lists of every month are asked again (1.62.0).
    await invalidate('perflist:');
    for (const u of people) {
      await invalidate(`pay:${u.id}:`);
      await invalidate(`adv:${u.id}`);
      await change('payslip', u, `${u.id}:${month}`);
    }
    return 'applied';
  }
  return 'ignored';
}
