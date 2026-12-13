import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, businessRule, notFound } from '../../core/errors/index.js';
import { isDuplicateKey, isOid, newId, withTransaction, type LeanDoc, type LooseObject } from '../../core/db/index.js';
import { recordChange, recordChanges } from '../../core/changefeed/index.js';
import { addDays, businessDate, dhakaInstant, dhakaParts, isIsoDate } from '../../core/time/index.js';
import type { JobRunOptions } from '../../core/jobs/index.js';
import { forEachResumable, markDone, type ResumableResult } from '../../core/jobs/progress.js';
import { branchQuery, canSeeBranch, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import type { RequestMeta } from '../../core/http/router.js';
import * as audit from '../audit/index.js';
import { getSetting, isHoliday, resolveShift, type ShiftView } from '../settings/index.js';
import { branchCodesOf, getUser, getUsers, listByRole, type UserView } from '../users/index.js';
import { effectivePermissions } from '../rbac/index.js';
import { attendanceRequired } from './domain/required.js';
import { datesOf, upcomingRange } from './domain/month.js';
import { isUploadedBy, markMediaDeleted, removeDeletedMediaFiles, type RemovalBatch } from '../media/index.js';
import { autoCloseAt, deriveDay, dutyIntervals, dutyStateAt, type DayEvent, type DayKind, type DutyIntervals, type EventType } from './domain/day.js';
import { DEFAULT_LATE_RULES, monthLate, type LateKind, type LateRules } from './domain/late.js';
import { applyOverride, kindWithOverride, OVERRIDE_LABEL, OVERRIDE_STATUSES, type OverrideInput, type OverrideStatus } from './domain/override.js';
import { geoReasonOf, isSelfieUploadStuck, selfieStateOf, type StoredEventFacts } from './domain/diagnostics.js';
import { AttendanceDayModel, AttendanceEventModel, LeaveModel } from './models/attendance.model.js';
import { weekday } from '../../core/time/index.js';

type Lean = LeanDoc;
const today = () => businessDate(ctx().clock.now());

export const SELFIE_EVENT_TYPES = ['work_in', 'break_start', 'break_end', 'work_out'] as const;
/** 1.36.0 (owner 2026-11-22): by default a photo only at work-in and work-out, not at breaks. */
export const DEFAULT_SELFIE_EVENTS = ['work_in', 'work_out'] as const;

export const eventSchema = z.object({
  clientId: z.string().uuid(),
  type: z.enum(['work_in', 'break_start', 'break_end', 'work_out']),
  at: z.string().datetime({ offset: true }),
  deviceTime: z.string().datetime({ offset: true }).optional(),
  geo: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0), mock: z.boolean().default(false) }).passthrough().nullable(),
  geoUnavailableReason: z.enum(['permission_denied', 'location_off', 'timeout', 'no_fix']).optional(),
  selfieMediaId: z.string().max(64).optional(),
  // FR-ATT-016 (1.57.0): the photo was taken and is still uploading from the phone.
  selfiePending: z.boolean().optional(),
});

/** Default of `attendance.selfiePendingAlertHours` (FR-ATT-016). */
export const DEFAULT_SELFIE_PENDING_ALERT_HOURS = 6;

async function kindOf(userId: string, date: string, shift: ShiftView, branchId: string | null): Promise<DayKind> {
  if (await LeaveModel.exists({ userId, status: 'approved', from: { $lte: date }, to: { $gte: date } })) return 'leave';
  if (await isHoliday(date, branchId)) return 'holiday';
  if (shift.weeklyOff.includes(weekday(date))) return 'weekly_off';
  return 'working';
}

/**
 * What kind of day each date is for each person (working, weekly off, holiday, leave), with the same
 * rules as the attendance day. Used by targets, so a target never applies to a day off. Batched:
 * one leave query and one holiday lookup per branch and date.
 */
export async function dayKindsOf(people: { id: string; shiftId: string | null; branchId: string | null }[], from: string, to: string): Promise<Map<string, Map<string, DayKind>>> {
  const leaves = (await LeaveModel.find({ userId: { $in: people.map((p) => p.id) }, status: 'approved', from: { $lte: to }, to: { $gte: from } }).lean()) as Lean[];
  const holidays = new Map<string, boolean>();
  const holiday = async (date: string, branchId: string | null) => {
    const k = `${branchId ?? ''}:${date}`;
    if (!holidays.has(k)) holidays.set(k, await isHoliday(date, branchId));
    return holidays.get(k)!;
  };
  const out = new Map<string, Map<string, DayKind>>();
  for (const p of people) {
    const shift = await resolveShift(p.shiftId, p.branchId);
    const mine = leaves.filter((l) => l.userId === p.id);
    const days = new Map<string, DayKind>();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (mine.some((l) => l.from <= d && l.to >= d)) days.set(d, 'leave');
      else if (await holiday(d, p.branchId)) days.set(d, 'holiday');
      else if (shift.weeklyOff.includes(weekday(d))) days.set(d, 'weekly_off');
      else days.set(d, 'working');
    }
    out.set(p.id, days);
  }
  return out;
}

/** FR-ATT-015 late rules in force (org-wide settings). */
export async function lateRules(): Promise<LateRules> {
  return {
    bigLateAfterMin: (await getSetting<number>('attendance.bigLateAfterMin', null)) ?? DEFAULT_LATE_RULES.bigLateAfterMin,
    smallLatesPerAbsent: (await getSetting<number>('attendance.smallLatesPerAbsent', null)) ?? DEFAULT_LATE_RULES.smallLatesPerAbsent,
    bigLateIsHalfDay: (await getSetting<boolean>('attendance.bigLateIsHalfDay', null)) ?? DEFAULT_LATE_RULES.bigLateIsHalfDay,
  };
}

/**
 * 1.58.0 (FR-LOC-016): GPS-off and silent minutes of days, filled by the location module (attendance must not depend
 * on it). Keys are `userId:date`; a missing key reads null. Without a source (module off) every day reads null.
 */
export type DayTrackingSource = (rows: { userId: string; branchId: string | null; date: string }[]) => Promise<Map<string, { gpsOffMin: number; silentMin: number }>>;
let dayTracking: DayTrackingSource | null = null;
export const registerDayTrackingSource = (fn: DayTrackingSource) => void (dayTracking = fn);

async function withTracking<T extends { userId: string; businessDate: string }>(rows: T[], branchOf: (userId: string) => string | null): Promise<(T & { gpsOffMin: number | null; silentMin: number | null })[]> {
  let found = new Map<string, { gpsOffMin: number; silentMin: number }>();
  if (dayTracking && rows.length)
    try {
      found = await dayTracking(rows.map((r) => ({ userId: r.userId, branchId: branchOf(r.userId), date: r.businessDate })));
    } catch (err) {
      // Tracking minutes are extra information: the attendance day must still load.
      ctx().logger.warn({ err }, 'day tracking minutes failed');
    }
  return rows.map((r) => {
    const g = found.get(`${r.userId}:${r.businessDate}`);
    return { ...r, gpsOffMin: g?.gpsOffMin ?? null, silentMin: g?.silentMin ?? null };
  });
}

/** FR-ATT-017: the override as clients see it (who by name, not id). */
function overrideView(o: LooseObject | null | undefined) {
  if (!o?.status) return null;
  return { status: o.status as OverrideStatus, reason: (o.reason ?? '') as string, byName: (o.byName ?? '') as string, at: new Date(o.at as Date).toISOString(), source: (o.source === 'erp' ? 'erp' : 'fos') as OverrideSource };
}

/** 1.63.0 (FR-ATT-018): who set an override: an admin in FOS, or an ERP user in the ERP (imported). */
export type OverrideSource = 'fos' | 'erp';

/** 1.63.0 (FR-ATT-018): the ERP user's correction of the day, as the ERP shows it. */
function erpCorrectionView(c: LooseObject | null | undefined) {
  if (!c?.at) return null;
  const iso = (x: unknown) => (x ? new Date(x as Date).toISOString() : null);
  return { status: (c.status ?? null) as string | null, firstIn: iso(c.firstIn), lastOut: iso(c.lastOut), reason: (c.reason ?? '') as string, byName: (c.byName ?? '') as string, at: iso(c.at)! };
}

function overrideHistoryView(h: LooseObject[] | null | undefined) {
  return (h ?? []).map((x) => ({
    at: new Date(x.at as Date).toISOString(),
    byName: (x.byName ?? '') as string,
    from: (x.from ?? null) as OverrideStatus | null,
    to: x.to as OverrideInput,
    reason: (x.reason ?? '') as string,
    source: (x.source === 'erp' ? 'erp' : 'fos') as OverrideSource,
  }));
}

function erpSyncView(e: LooseObject | null | undefined) {
  if (!e?.state) return null;
  return { state: e.state as 'pending' | 'synced' | 'refused', code: (e.code ?? null) as string | null, message: (e.message ?? null) as string | null, at: e.at ? new Date(e.at as Date).toISOString() : null };
}

function dayView(userId: string, date: string, d: LooseObject) {
  const iso = (x: Date | null | undefined) => (x ? new Date(x).toISOString() : null);
  return {
    userId,
    businessDate: date,
    status: d.status,
    firstIn: iso(d.firstIn),
    lastOut: iso(d.lastOut),
    lateMin: d.lateMin ?? 0,
    lateKind: (d.lateKind ?? 'none') as LateKind,
    halfDay: !!d.halfDay,
    breakMin: d.breakMin ?? 0,
    dutyMin: d.dutyMin ?? 0,
    overBreakMin: d.overBreakMin ?? 0,
    overtimeMin: d.overtimeMin ?? 0,
    breaks: (d.breaks ?? []).map((b: { start: Date; end: Date | null }) => ({ start: iso(b.start)!, end: iso(b.end) })),
    autoClosed: !!d.autoClosed,
    corrected: !!d.corrected,
    flags: d.flags ?? [],
    // FR-ATT-017 (1.60.0): days stored before 1.60.0 have no countedPresent: a work-in made them present.
    countedPresent: typeof d.countedPresent === 'boolean' ? d.countedPresent : !!d.firstIn,
    override: overrideView(d.override),
    overrideHistory: overrideHistoryView(d.overrideHistory),
    erpSync: erpSyncView(d.erpSync),
    erpCorrection: erpCorrectionView(d.erpCorrection),
  };
}

/** Rebuild the derived day from its events and store it. Returns the contract view. */
export async function recompute(user: Pick<UserView, 'id' | 'branchIds' | 'shiftId'>, date: string) {
  const branchId = user.branchIds[0] ?? null;
  const shift = await resolveShift(user.shiftId, branchId);
  const rows = (await AttendanceEventModel.find({ userId: user.id, businessDate: date, replacedBy: null }).lean()) as Lean[];
  const events: DayEvent[] = rows.map((e) => ({ id: e._id.toHexString(), type: e.type as EventType, at: e.at }));
  const now = ctx().clock.now();
  const shiftEnd = dhakaInstant(date, shift.end);
  const autoClosed = rows.some((e) => e.source === 'system' && e.type === 'work_out');
  const closed = date < today() || autoClosed;
  const day = weekday(date);
  const breakWindows = shift.breakWindows.filter((w) => w.weekday === day).map((w) => ({ start: dhakaInstant(date, w.start), end: dhakaInstant(date, w.end) }));
  const overtimeAfterMin = await getSetting<number>('attendance.overtimeAfterMin', branchId);
  // FR-ATT-017: an admin's override (kept on the stored day, never written here) wins over the derived status.
  const kept = (await AttendanceDayModel.findOne({ userId: user.id, businessDate: date }, { override: 1, overrideHistory: 1, erpSync: 1, erpCorrection: 1 }).lean()) as Lean | null;
  const ov = (kept?.override?.status ?? null) as OverrideStatus | null;
  const kind = kindWithOverride(await kindOf(user.id, date, shift, branchId), ov);
  const r = deriveDay({ events, shiftStart: dhakaInstant(date, shift.start), shiftEnd, lateGraceMin: shift.lateGraceMin, maxBreakMin: shift.maxBreakMin, breakWindows, overtimeAfterMin, autoClosed, lateRules: await lateRules(), kind, now, closed });
  const merged = [...r.flags, ...new Set(rows.flatMap((e) => e.flags as string[]))].filter((f, i, a) => a.indexOf(f) === i);
  const o = applyOverride({ ...r, flags: merged }, ov);
  const flags = o.flags;
  const doc = {
    userId: user.id,
    branchId,
    businessDate: date,
    status: o.status,
    state: r.state,
    firstIn: r.firstIn,
    lastOut: r.lastOut,
    lateMin: o.lateMin,
    lateKind: o.lateKind,
    halfDay: o.halfDay,
    breakMin: r.breakMin,
    dutyMin: r.dutyMin,
    overBreakMin: r.overBreakMin,
    windowBreakMin: r.windowBreakMin,
    overtimeMin: o.overtimeMin,
    breaks: r.breaks,
    autoClosed,
    corrected: rows.some((e) => e.source === 'correction'),
    closed,
    flags,
    shift: { start: shift.start, end: shift.end },
    countedPresent: o.countedPresent,
    updatedAt: now,
  };
  await AttendanceDayModel.updateOne({ userId: user.id, businessDate: date }, { $set: doc }, { upsert: true });
  return dayView(user.id, date, { ...doc, override: kept?.override ?? null, overrideHistory: kept?.overrideHistory ?? [], erpSync: kept?.erpSync ?? null, erpCorrection: kept?.erpCorrection ?? null });
}

/**
 * FR-ATT-001/002: accept every well-formed event (idempotent by clientId); sequence anomalies are flagged, not rejected.
 * `meta.appVersion` is the app version of the request that delivered it (FR-ATT-016).
 */
export async function recordEvent(user: AuthUser, input: z.infer<typeof eventSchema>, meta: { appVersion?: string | null } = {}) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const at = new Date(input.at);
  const prior = await AttendanceEventModel.findOne({ clientId: input.clientId }).lean();
  if (prior) {
    if (prior.userId !== user.id) throw new AppError('IDEMPOTENCY_MISMATCH', { clientId: input.clientId });
    return { statusCode: 200 as const, body: await recompute(u, prior.businessDate) };
  }
  // A break or a work-out after Dhaka midnight belongs to the day that is still open from yesterday.
  const date = (await openDayCarriedInto(u, at, input.type)) ?? businessDate(at);
  const now = ctx().clock.now();
  const flags: string[] = [];
  if (input.geo?.mock) flags.push('mock_location');
  if (!input.geo) flags.push('no_location');
  if (input.deviceTime && Math.abs(new Date(input.deviceTime).getTime() - at.getTime()) > 5 * 60_000) flags.push('clock_skew');
  if (at.getTime() - now.getTime() > 5 * 60_000) flags.push('clock_skew');
  if (now.getTime() - at.getTime() > 12 * 3_600_000) flags.push('late_sync');
  // Only a photo this user uploaded counts; an id that is not theirs is treated as no photo at all.
  const selfieMediaId = input.selfieMediaId && (await isUploadedBy(input.selfieMediaId, user.id)) ? input.selfieMediaId : null;
  if (!selfieMediaId && (await photoEvents(u.branchIds[0] ?? null)).has(input.type)) flags.push('no_selfie');
  try {
    await AttendanceEventModel.create({
      clientId: input.clientId,
      userId: user.id,
      branchId: u.branchIds[0] ?? null,
      businessDate: date,
      type: input.type,
      at,
      deviceTime: input.deviceTime ? new Date(input.deviceTime) : null,
      receivedAt: now,
      geo: input.geo ? { lat: input.geo.lat, lng: input.geo.lng, accuracyM: input.geo.accuracyM, mock: input.geo.mock } : null,
      // 1.57.0 (FR-ATT-016): no reason from the app is kept as null (shown `not_reported`, an older app), no longer `no_fix`.
      geoUnavailableReason: input.geo ? null : (input.geoUnavailableReason ?? null),
      selfieMediaId,
      selfiePendingSince: !selfieMediaId && input.selfiePending ? now : null,
      appVersion: meta.appVersion ?? null,
      flags: [...new Set(flags)],
    });
  } catch (e) {
    if (!isDuplicateKey(e)) throw e;
    return { statusCode: 200 as const, body: await recompute(u, date) };
  }
  const day = await recompute(u, date);
  await recordChange({ entity: 'attendance_day', entityId: `${user.id}:${date}`, userIds: [user.id], branchId: u.branchIds[0] ?? null });
  await ctx().bus.emit('attendance.event', { userId: user.id, branchId: u.branchIds[0] ?? null, businessDate: date, type: input.type, at, status: day.status, flags: day.flags, clientId: input.clientId });
  return { statusCode: 201 as const, body: day };
}

export const attachSelfieSchema = z.object({
  eventClientId: z.string().uuid(),
  selfieMediaId: z.string().max(64),
});

/**
 * Adds the photo to an attendance event that reached the server without it (contract 1.21.0, owner request
 * 2026-11-19: "image upload or not does not matter"). The app now sends every event at once and the photo after
 * it, so duty, attendance and location never wait for an upload. Only the person's own event and own uploaded photo;
 * an event that already has a photo keeps it. Removes the `no_selfie` flag.
 */
export async function attachSelfie(user: AuthUser, input: z.infer<typeof attachSelfieSchema>) {
  const ev = (await AttendanceEventModel.findOne({ clientId: input.eventClientId }).lean()) as Lean | null;
  if (!ev || ev.userId !== user.id) throw notFound('attendance_event');
  if (!(await isUploadedBy(input.selfieMediaId, user.id))) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'selfieMediaId', message: 'not a photo you uploaded' }] });
  // A photo an admin deleted is not replaced from the phone's queue (FR-MED-004).
  // 1.57.0 (FR-ATT-016): linking ends the wait for the photo and clears the stuck flag.
  const linked =
    !ev.selfieMediaId &&
    !ev.selfieDeleted &&
    (
      await AttendanceEventModel.updateOne(
        { _id: ev._id, selfieMediaId: null, selfieDeleted: null },
        { $set: { selfieMediaId: input.selfieMediaId, selfiePendingSince: null }, $pull: { flags: { $in: ['no_selfie', 'selfie_upload_stuck'] } } },
      )
    ).modifiedCount > 0;
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const day = await recompute(u, ev.businessDate as string);
  await recordChange({ entity: 'attendance_day', entityId: `${user.id}:${ev.businessDate}`, userIds: [user.id], branchId: u.branchIds[0] ?? null });
  if (linked) await ctx().bus.emit('attendance.selfie_linked', { eventId: ev._id.toHexString(), userId: user.id, branchId: ev.branchId ?? null, businessDate: ev.businessDate });
  return day;
}

/** Event types that need a photo in this branch (FR-ATT-001). Unknown values in the setting are ignored. */
export async function photoEvents(branchId: string | null): Promise<Set<string>> {
  if (!(await getSetting<boolean>('attendance.selfieRequired', branchId))) return new Set();
  const v = await getSetting<unknown>('attendance.selfieEvents', branchId);
  return new Set((Array.isArray(v) ? v : DEFAULT_SELFIE_EVENTS).filter((t): t is string => (SELFIE_EVENT_TYPES as readonly unknown[]).includes(t)));
}

/**
 * One staff member's raw events of a day for managers (photo, place and flags per event). Corrected
 * events stay in the list, marked `replaced`, so the original is always visible.
 */
export async function eventsOfDay(user: AuthUser, q: { userId: string; date: string }) {
  if (!isIsoDate(q.date)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'date', message: 'YYYY-MM-DD' }] });
  if (!(await staffInScope(user, undefined, q.userId)).length) throw notFound('user');
  const rows = (await AttendanceEventModel.find({ userId: q.userId, businessDate: q.date }).sort({ at: 1 }).lean()) as Lean[];
  const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);
  // FR-ATT-017 (1.60.0): the day's override is shown next to the punches it overrules (the punches stay as evidence).
  const day = (await AttendanceDayModel.findOne({ userId: q.userId, businessDate: q.date }, { override: 1 }).lean()) as Lean | null;
  const override = overrideView(day?.override);
  return rows.map((e) => ({
    id: e._id.toHexString(),
    type: e.type as string,
    at: (e.at as Date).toISOString(),
    // FR-ATT-016 (1.57.0): when it reached the server, the phone clock and app version, to tell "sent late" or "old app".
    receivedAt: iso(e.receivedAt),
    deviceTime: iso(e.deviceTime),
    appVersion: (e.appVersion ?? null) as string | null,
    geo: e.geo ? { lat: e.geo.lat, lng: e.geo.lng, accuracyM: e.geo.accuracyM, mock: !!e.geo.mock } : null,
    geoUnavailableReason: geoReasonOf(e as StoredEventFacts),
    selfieMediaId: (e.selfieMediaId ?? null) as string | null,
    selfieDeleted: e.selfieDeleted ? { at: (e.selfieDeleted.at as Date).toISOString(), by: e.selfieDeleted.by as string, byName: e.selfieDeleted.byName as string } : null,
    selfieState: selfieStateOf(e as StoredEventFacts),
    selfiePendingSince: e.selfieMediaId || e.selfieDeleted ? null : iso(e.selfiePendingSince),
    flags: (e.flags ?? []) as string[],
    source: (e.source ?? 'app') as string,
    correction: e.correction ? { by: e.correction.by as string, reason: e.correction.reason as string, replacesEventId: (e.correction.replacesEventId ?? null) as string | null } : null,
    replaced: !!e.replacedBy,
    override,
  }));
}

export const deletePhotosSchema = z.object({
  userId: z.string().max(64),
  date: z.string().refine(isIsoDate, 'YYYY-MM-DD'),
  reason: z.string().trim().max(500).optional(),
});

/**
 * FR-MED-004 (1.37.0): an admin deletes one staff member's attendance photos of one day. The events keep a log in place
 * of the photo (`selfieDeleted`); the files leave Cloudinary and the base store (media module). Branch scope → 404.
 */
export async function deletePhotosOfDay(actor: AuthUser, input: z.infer<typeof deletePhotosSchema>, meta: RequestMeta) {
  const [u] = isOid(input.userId) ? await staffInScope(actor, undefined, input.userId) : [];
  if (!u) throw notFound('user');
  const rows = (await AttendanceEventModel.find({ userId: u.id, businessDate: input.date, selfieMediaId: { $ne: null } }).lean()) as Lean[];
  let batches: RemovalBatch[] = [];
  if (rows.length) {
    const mediaIds = rows.map((e) => e.selfieMediaId as string);
    const at = ctx().clock.now();
    const byName = actor.name.en || actor.name.bn || actor.employeeCode;
    await withTransaction(async (session) => {
      ({ batches } = await markMediaDeleted(mediaIds, actor, { scope: 'attendance_day', reason: input.reason ?? null }, session));
      for (const e of rows)
        await AttendanceEventModel.updateOne({ _id: e._id }, { $set: { selfieMediaId: null, selfieDeleted: { at, by: actor.id, byName, mediaId: e.selfieMediaId } } }, { session });
      await audit.record(
        { actor, action: 'attendance.photos_deleted', entity: 'attendance_day', entityId: `${u.id}:${input.date}`, branchId: u.branchIds[0] ?? null, before: { mediaIds }, after: { deleted: mediaIds.length }, reason: input.reason ?? null, meta },
        session,
      );
    });
    await removeDeletedMediaFiles(batches);
  }
  return { deleted: rows.length, events: await eventsOfDay(actor, { userId: u.id, date: input.date }) };
}

/**
 * 1.36.0: today's day with its events, so a phone that lost its local data (app reinstalled, data cleared) restores
 * the work-in, breaks and work-out already recorded instead of asking for attendance again.
 */
export async function myToday(user: AuthUser) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const [day] = await withTracking([await recompute(u, today())], () => u.branchIds[0] ?? null);
  const rows = (await AttendanceEventModel.find({ userId: u.id, businessDate: today(), replacedBy: null }).sort({ at: 1, _id: 1 }).lean()) as Lean[];
  return { ...day, events: rows.map((e) => ({ id: e._id.toHexString(), clientId: (e.clientId as string | null) ?? null, type: e.type as string, at: (e.at as Date).toISOString(), source: (e.source as string | undefined) ?? 'app' })) };
}

/** One of the caller's own days (sync pull). */
export async function dayOf(user: Pick<AuthUser, 'id'>, date: string) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return (await withTracking([await recompute(u, date)], () => u.branchIds[0] ?? null))[0]!;
}

/**
 * 1.60.1 (FR-SYNC-006): the caller's own days for /sync/bootstrap, newest first, from the 1st of the previous Dhaka
 * month through today, so a phone that signs in fresh shows past attendance offline. Today comes with its events
 * (myToday). The cursor is the next (older) date to send. Someone exempt from attendance (FR-ATT-014) gets nothing.
 */
export async function snapshotDays(user: AuthUser, cursor: string | null, limit: number) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const [me] = await withoutExempt([u]);
  const now = today();
  const [y, m] = now.split('-').map(Number) as [number, number];
  const first = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
  const top = cursor && isIsoDate(cursor) && cursor <= now ? cursor : now;
  if (!me || top < first) return { items: [], nextCursor: null };
  const bottom = addDays(top, -(Math.max(1, limit) - 1)) < first ? first : addDays(top, -(Math.max(1, limit) - 1));
  const items: Record<string, unknown>[] = [];
  const pastTop = top === now ? addDays(now, -1) : top;
  if (top === now) items.push(await myToday(user));
  if (pastTop >= bottom) items.push(...(await daysOf([me], bottom, pastTop)).reverse());
  return { items: items.map((d) => ({ ...d, id: `${u.id}:${d.businessDate as string}` })), nextCursor: bottom > first ? addDays(bottom, -1) : null };
}

/** Dashboard counters for today in the caller's scope. */
export async function todayCounts(user: AuthUser, branchId?: string) {
  const all = await days(user, { branchId, from: today(), to: today() });
  return {
    present: all.filter((d) => d.countedPresent).length,
    late: all.filter((d) => d.countedPresent && d.lateMin > 0).length,
    absent: all.filter((d) => d.status === 'absent').length,
    onDutyNow: all.filter((d) => d.status === 'on_duty').length,
  };
}

/**
 * Yesterday's business date when that day is still open at `at` (work-in yesterday, no work-out yet, before its
 * auto-close time), else null. A late shift (ending after 21:00) runs past Dhaka midnight: its break and work-out
 * events were filed under the new date, where they were "invalid sequence" events of a day that never started, and
 * the real day never got its work-out. A work-in always starts the day it is made on.
 */
async function openDayCarriedInto(u: Pick<UserView, 'id' | 'branchIds' | 'shiftId'>, at: Date, type: string): Promise<string | null> {
  if (type === 'work_in') return null;
  const y = addDays(businessDate(at), -1);
  const rows = (await AttendanceEventModel.find({ userId: u.id, businessDate: y, replacedBy: null }).lean()) as Lean[];
  if (!rows.length) return null;
  const shift = await resolveShift(u.shiftId, u.branchIds[0] ?? null);
  const open = dutyIntervals(rows.map((e) => ({ id: e._id.toHexString(), type: e.type as EventType, at: e.at })), autoCloseAt(dhakaInstant(y, shift.end)));
  return dutyStateAt(open, at) !== 'off_duty' ? y : null;
}

/** Is the user on duty (work-in, not on break / out) at this instant? Used to refuse off-duty location points. */
export async function isOnDuty(userId: string, at: Date): Promise<boolean> {
  return dutyStateAt(await dutyWindows(userId, at, at), at) === 'on_duty';
}

/**
 * Duty and break ranges of a user for the business dates touching [from, to]. An open day counts
 * only until its auto-close time (shift end + 3 h), so nothing is "on duty" past that (FR-LOC-001).
 */
export async function dutyWindows(userId: string, from: Date, to: Date): Promise<DutyIntervals> {
  const u = await getUser(userId);
  const out: DutyIntervals = { duty: [], breaks: [] };
  if (!u) return out;
  const shift = await resolveShift(u.shiftId, u.branchIds[0] ?? null);
  // From the day before: a day that is still open (until its auto-close time) reaches into the next date. Reading
  // only the dates of [from, to] made everyone working past Dhaka midnight "off duty" at 00:00, so their points
  // were refused and they vanished from the live map.
  const rows = (await AttendanceEventModel.find({ userId, businessDate: { $gte: addDays(businessDate(from), -1), $lte: businessDate(to) }, replacedBy: null }).lean()) as Lean[];
  const byDate = new Map<string, DayEvent[]>();
  for (const e of rows) byDate.set(e.businessDate, [...(byDate.get(e.businessDate) ?? []), { id: e._id.toHexString(), type: e.type as EventType, at: e.at }]);
  for (const [date, events] of byDate) {
    const i = dutyIntervals(events, autoCloseAt(dhakaInstant(date, shift.end)));
    out.duty.push(...i.duty);
    out.breaks.push(...i.breaks);
  }
  return out;
}

/** Field staff of the caller's scope who are on duty (or on break) right now, with that state. */
export async function onDutyNow(user: AuthUser, branchId?: string): Promise<Map<string, { name: string; branchId: string | null; onBreak: boolean }>> {
  const now = ctx().clock.now();
  const out = new Map<string, { name: string; branchId: string | null; onBreak: boolean }>();
  for (const s of await staffInScope(user, branchId)) {
    const state = dutyStateAt(await dutyWindows(s.id, now, now), now);
    if (state !== 'off_duty') out.set(s.id, { name: s.name.en || s.name.bn, branchId: s.branchIds[0] ?? null, onBreak: state === 'on_break' });
  }
  return out;
}

/**
 * Where each person's last attendance event of the day was taken (work-in, break end…), for the live map before the
 * phone's first tracked point arrives (ADR-041). Events without a position are skipped.
 */
export async function lastEventGeo(userIds: string[], date: string): Promise<Map<string, { lat: number; lng: number; accuracyM: number; mock: boolean; at: Date }>> {
  const out = new Map<string, { lat: number; lng: number; accuracyM: number; mock: boolean; at: Date }>();
  if (!userIds.length) return out;
  const rows = (await AttendanceEventModel.find({ userId: { $in: userIds }, businessDate: date, 'geo.lat': { $type: 'number' } }).sort({ at: 1 }).lean()) as Lean[];
  for (const r of rows) out.set(r.userId as string, { lat: r.geo.lat as number, lng: r.geo.lng as number, accuracyM: (r.geo.accuracyM as number) ?? 0, mock: !!r.geo.mock, at: r.at as Date });
  return out;
}

/** Every active field staff member who is on duty right now (system jobs; no caller scope). */
export async function allOnDutyNow(): Promise<{ userId: string; branchId: string | null; onBreak: boolean }[]> {
  const now = ctx().clock.now();
  const out: { userId: string; branchId: string | null; onBreak: boolean }[] = [];
  for (const s of await listByRole(['field_staff'])) {
    const state = dutyStateAt(await dutyWindows(s.id, now, now), now);
    if (state !== 'off_duty') out.push({ userId: s.id, branchId: s.branchIds[0] ?? null, onBreak: state === 'on_break' });
  }
  return out;
}

async function staffInScope(user: AuthUser, branchId?: string, userId?: string): Promise<UserView[]> {
  if (branchId && !canSeeBranch(user, branchId)) return [];
  const staff = await listByRole(['field_staff'], branchId ? [branchId] : hasAllBranches(user) ? undefined : user.branchIds);
  return withoutExempt(userId ? staff.filter((s) => s.id === userId) : staff);
}

/**
 * FR-ATT-014 (1.45.0): people who do not do attendance (permission attendance.exempt, or no attendance.record) are left
 * out of the day grid, counts and the nightly absences, so they are never shown absent. Permissions are cached 60 s.
 */
export async function withoutExempt(users: UserView[]): Promise<UserView[]> {
  const out: UserView[] = [];
  for (const u of users) if (attendanceRequired(await effectivePermissions(u), true)) out.push(u);
  return out;
}

/** Day grid for a date range (max 62 days); days without events are derived (absent / holiday / weekly off / leave). */
export async function days(user: AuthUser, q: { branchId?: string | undefined; userId?: string | undefined; from: string; to: string }) {
  if (!isIsoDate(q.from) || !isIsoDate(q.to) || q.to < q.from || q.to > addDays(q.from, 62)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'to', message: 'from..to must be at most 62 days' }] });
  return daysOf(await staffInScope(user, q.branchId, q.userId), q.from, q.to);
}

async function daysOf(staff: UserView[], from: string, to: string) {
  const end = to > today() ? today() : to;
  const stored = await AttendanceDayModel.find({ userId: { $in: staff.map((s) => s.id) }, businessDate: { $gte: from, $lte: end } }).lean();
  const byKey = new Map(stored.map((d) => [`${d.userId}:${d.businessDate}`, d]));
  const out = [];
  for (const s of staff)
    for (let d = from; d <= end; d = addDays(d, 1)) {
      const hit = byKey.get(`${s.id}:${d}`);
      // Stored closed days are final; everything else is recomputed so "today" is always live.
      // A closed day stored before 1.25.0 has no overtime yet, one stored before 1.55.0 no late kind: it is derived
      // once more, then it is final again.
      out.push(hit && hit.closed && typeof hit.overtimeMin === 'number' && typeof hit.lateKind === 'string' ? dayView(s.id, d, hit) : await recompute(s, d));
    }
  const branch = new Map(staff.map((s) => [s.id, s.branchIds[0] ?? null]));
  // Only days someone worked can have tracking minutes; the others read null without asking.
  const worked = await withTracking(out.filter((d) => d.firstIn !== null), (id) => branch.get(id) ?? null);
  const tracked = new Map(worked.map((d) => [`${d.userId}:${d.businessDate}`, d]));
  return out.map((d) => tracked.get(`${d.userId}:${d.businessDate}`) ?? { ...d, gpsOffMin: null, silentMin: null });
}

type DayRow = ReturnType<typeof dayView>;

/** First and last date of a YYYY-MM month (validated). */
function monthRange(month: string): { from: string; to: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'month', message: 'YYYY-MM' }] });
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: `${month}-01`, to: `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}` };
}

/** One person's month row (FR-ATT-004, -011, -015) from their days of that month. */
function summaryRow(userId: string, userName: string, mine: DayRow[], rules: LateRules) {
  const r = { userId, userName, present: 0, late: 0, absent: 0, leave: 0, holiday: 0, weeklyOff: 0, lateMin: 0, breakMin: 0, dutyMin: 0, overBreakDays: 0, overBreakMin: 0, overtimeMin: 0, overtimeDays: 0, offDaysWorked: 0 };
  for (const d of mine) {
    // FR-ATT-017: an override decides (absent with punches is not present; present without a work-in is).
    const worked = d.countedPresent;
    if (worked) r.present++;
    if (worked && d.lateMin > 0) r.late++;
    if (d.status === 'absent') r.absent++;
    if (d.status === 'leave') r.leave++;
    if (d.status === 'holiday') r.holiday++;
    if (d.status === 'weekly_off') r.weeklyOff++;
    r.lateMin += d.lateMin;
    r.breakMin += d.breakMin;
    r.dutyMin += d.dutyMin;
    if (d.flags.includes('over_break')) r.overBreakDays++;
    r.overBreakMin += d.overBreakMin;
    r.overtimeMin += d.overtimeMin;
    if (d.overtimeMin > 0) r.overtimeDays++;
    // weekly off day or holiday worked (work during approved leave carries the flag too, but no overtime)
    if (d.flags.includes('worked_on_off_day') && d.overtimeMin > 0) r.offDaysWorked++;
  }
  // FR-ATT-015: counted inside this month only, so nothing carries over to the next one.
  return { ...r, ...monthLate(mine, rules) };
}

export async function summary(user: AuthUser, q: { branchId?: string | undefined; month: string }) {
  const { from, to } = monthRange(q.month);
  const all = await days(user, { branchId: q.branchId, from, to });
  const names = await getUsers([...new Set(all.map((d) => d.userId))]);
  const rules = await lateRules();
  const byUser = new Map<string, DayRow[]>();
  for (const d of all) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
  return { month: q.month, items: [...byUser].map(([id, mine]) => summaryRow(id, names.get(id)?.name.en ?? '', mine, rules)) };
}

/**
 * 1.55.0 (FR-ATT-015): the caller's own days and summary of a month for the staff app. Someone exempt from attendance
 * (FR-ATT-014) has no days and no summary.
 * 1.80.0 (FR-ATT-019): also `today` (the server's Dhaka business date) and `upcoming`, the dates of the month after
 * today with the kind of day each will be (working, weekly off, holiday, approved leave), so the app lists the whole
 * month. Exempt: none.
 */
export async function myMonth(user: Pick<AuthUser, 'id'>, month: string) {
  const { from, to } = monthRange(month);
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  const rules = await lateRules();
  const [me] = await withoutExempt([u]);
  const now = today();
  const ahead = me ? upcomingRange(from, to, now) : null;
  const kinds = ahead ? (await dayKindsOf([{ id: u.id, shiftId: u.shiftId, branchId: u.branchIds[0] ?? null }], ahead.from, ahead.to)).get(u.id) : undefined;
  const upcoming = datesOf(ahead).map((businessDate) => ({ businessDate, kind: kinds?.get(businessDate) ?? 'working' }));
  // 1.94.0: `exempt` says why an exempt user's month is empty
  if (!me || from > now) return { month, today: now, exempt: !me, days: [], upcoming, summary: me ? summaryRow(me.id, me.name.en, [], rules) : null, rules };
  const mine = await daysOf([me], from, to);
  return { month, today: now, exempt: false, days: mine, upcoming, summary: summaryRow(me.id, me.name.en, mine, rules), rules };
}

/**
 * 1.59.0 (FR-HR-001, ADR-077): the events of one person's day in force (corrected ones left out), with what the ERP
 * HR API needs: client id, source, place and the photo reference. Read by the hr module when it sends a day.
 */
export async function eventsForErp(userId: string, date: string) {
  const rows = (await AttendanceEventModel.find({ userId, businessDate: date, replacedBy: null }).sort({ at: 1, _id: 1 }).lean()) as Lean[];
  return rows.map((e) => ({
    clientId: (e.clientId as string | null) ?? `event:${e._id.toHexString()}`,
    type: e.type as EventType,
    at: e.at as Date,
    source: ((e.source as string | undefined) ?? 'app') as 'app' | 'correction' | 'system',
    deviceTime: (e.deviceTime as Date | null) ?? null,
    geo: e.geo ? { lat: e.geo.lat as number, lng: e.geo.lng as number, accuracyM: (e.geo.accuracyM as number) ?? 0, mock: !!e.geo.mock } : null,
    selfieMediaId: (e.selfieMediaId as string | null) ?? null,
    appVersion: (e.appVersion as string | null) ?? null,
    flags: (e.flags ?? []) as string[],
  }));
}

// ---------------- corrections (FR-ATT-006) ----------------

export const correctionSchema = z.object({
  userId: z.string().max(64),
  businessDate: z.string().refine(isIsoDate, 'YYYY-MM-DD'),
  type: z.enum(['work_in', 'break_start', 'break_end', 'work_out']),
  at: z.string().datetime({ offset: true }),
  replacesEventId: z.string().max(64).optional(),
  reason: z.string().trim().min(5).max(500),
});

export async function correct(actor: AuthUser, input: z.infer<typeof correctionSchema>, meta: RequestMeta) {
  const u = isOid(input.userId) ? await getUser(input.userId) : null;
  if (!u || !u.branchIds.some((b) => canSeeBranch(actor, b))) throw notFound('user');
  if (u.id === actor.id) throw businessRule('CANNOT_CORRECT_OWN_ATTENDANCE');
  const at = new Date(input.at);
  if (businessDate(at) !== input.businessDate) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'at', message: 'must fall on businessDate (Asia/Dhaka)' }] });
  if (input.businessDate > today()) throw businessRule('FUTURE_DATE');
  const id = newId();
  await withTransaction(async (session) => {
    let before: unknown = null;
    if (input.replacesEventId) {
      if (!isOid(input.replacesEventId)) throw notFound('attendance_event');
      const old = await AttendanceEventModel.findOneAndUpdate({ _id: input.replacesEventId, userId: u.id, businessDate: input.businessDate, replacedBy: null }, { $set: { replacedBy: id } }, { session }).lean();
      if (!old) throw notFound('attendance_event');
      before = { type: old.type, at: old.at };
    }
    await AttendanceEventModel.create(
      [{ _id: id, clientId: `correction:${id}`, userId: u.id, branchId: u.branchIds[0] ?? null, businessDate: input.businessDate, type: input.type, at, receivedAt: ctx().clock.now(), source: 'correction', correction: { by: actor.id, reason: input.reason, replacesEventId: input.replacesEventId ?? null } }],
      { session },
    );
    await audit.record({ actor, action: 'attendance.corrected', entity: 'attendance_day', entityId: `${u.id}:${input.businessDate}`, branchId: u.branchIds[0] ?? null, before, after: { type: input.type, at }, reason: input.reason, meta }, session);
  });
  const day = await recompute(u, input.businessDate);
  await recordChange({ entity: 'attendance_day', entityId: `${u.id}:${input.businessDate}`, userIds: [u.id], branchId: u.branchIds[0] ?? null });
  // 1.59.0 (FR-HR-001): the reason and event id go with the event, so the hr module can send the correction to the ERP.
  await ctx().bus.emit('attendance.corrected', { userId: u.id, businessDate: input.businessDate, by: actor.id, eventId: id, reason: input.reason });
  return { eventId: id, day };
}

// ---------------- overrides (FR-ATT-017, ADR-079) ----------------

export const overrideSchema = z.object({ status: z.enum([...OVERRIDE_STATUSES, 'auto']), reason: z.string().trim().min(5).max(500) }).strict();

/**
 * What the ERP side (hr module) says about overriding a day: whether the change will be forwarded (`erp.hrSync` on)
 * and whether the ERP has locked the day (payroll finalized). Registered by hr, so attendance does not depend on it;
 * without it nothing is forwarded and nothing is locked.
 */
export interface OverrideErpPort {
  check(userId: string, date: string): Promise<{ forward: boolean; locked: boolean }>;
}
let erpPort: OverrideErpPort | null = null;
export const registerOverrideErpPort = (p: OverrideErpPort) => void (erpPort = p);

async function overrideTarget(actor: AuthUser, userId: string, date: string): Promise<UserView> {
  if (!isIsoDate(date)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'date', message: 'YYYY-MM-DD' }] });
  const [u] = isOid(userId) ? await staffInScope(actor, undefined, userId) : [];
  if (!u) throw notFound('user');
  return u;
}

/**
 * FR-ATT-017: set (or with `auto` remove) the status of one staff member's day, today or any past day. The events stay;
 * the day is derived again with the override winning, the change is audited with the reason, the staff member is told
 * (bus `attendance.overridden` → notification) and their phone reloads the day (change feed). With `erp.hrSync` on the
 * hr module forwards it to the ERP (outbox) and the day shows `erpSync`. Future date 422; ERP-locked day 409 LOCKED.
 */
export async function setOverride(actor: AuthUser, userId: string, date: string, input: z.infer<typeof overrideSchema>, meta: RequestMeta) {
  const u = await overrideTarget(actor, userId, date);
  if (u.id === actor.id) throw businessRule('CANNOT_OVERRIDE_OWN_ATTENDANCE');
  if (date > today()) throw businessRule('FUTURE_DATE');
  const before = (await AttendanceDayModel.findOne({ userId: u.id, businessDate: date }).lean()) as Lean | null;
  const from = (before?.override?.status ?? null) as OverrideStatus | null;
  const to = input.status;
  // Nothing to change: removing an override that is not there, or the same status and reason again (PUT is idempotent).
  if ((to === 'auto' && !from) || (to === from && before?.override?.reason === input.reason)) return dayOf(u, date);
  const erp = erpPort ? await erpPort.check(u.id, date) : { forward: false, locked: false };
  if (erp.locked) throw new AppError('INVALID_STATE', { reason: 'LOCKED', businessDate: date });
  const at = ctx().clock.now();
  const changeId = newId();
  const byName = actor.name.en || actor.name.bn || actor.employeeCode;
  const branchId = u.branchIds[0] ?? null;
  await withTransaction(async (session) => {
    await AttendanceDayModel.updateOne(
      { userId: u.id, businessDate: date },
      {
        $set: {
          override: to === 'auto' ? null : { status: to, reason: input.reason, by: actor.id, byName, at, changeId, source: 'fos' },
          erpSync: erp.forward ? { state: 'pending', changeId, code: null, message: null, at } : null,
        },
        $push: { overrideHistory: { changeId, at, by: actor.id, byName, from, to, reason: input.reason, source: 'fos' } },
        $setOnInsert: { branchId },
      },
      { upsert: true, session },
    );
    await audit.record(
      {
        actor,
        action: 'attendance.override',
        entity: 'attendance_day',
        entityId: `${u.id}:${date}`,
        branchId,
        before: { status: before?.status ?? null, override: from },
        after: { override: to === 'auto' ? null : to },
        reason: input.reason,
        meta,
      },
      session,
    );
  });
  const day = await dayOf(u, date);
  await recordChange({ entity: 'attendance_day', entityId: `${u.id}:${date}`, userIds: [u.id], branchId });
  // The labels ride on the event so the notification text needs nothing from this module.
  await ctx().bus.emit('attendance.overridden', {
    userId: u.id,
    branchId,
    businessDate: date,
    status: to,
    statusLabelBn: OVERRIDE_LABEL[to].bn,
    statusLabelEn: OVERRIDE_LABEL[to].en,
    previous: from,
    reason: input.reason,
    by: actor.id,
    byName,
    changeId,
    forward: erp.forward,
  });
  return day;
}

/** FR-ATT-017: the override of a day and every change of it (who, when, from, to, why), newest last. */
export async function overrideHistory(actor: AuthUser, userId: string, date: string) {
  const u = await overrideTarget(actor, userId, date);
  const d = (await AttendanceDayModel.findOne({ userId: u.id, businessDate: date }, { override: 1, overrideHistory: 1, erpSync: 1, erpCorrection: 1 }).lean()) as Lean | null;
  return { userId: u.id, businessDate: date, override: overrideView(d?.override), erpSync: erpSyncView(d?.erpSync), erpCorrection: erpCorrectionView(d?.erpCorrection), items: overrideHistoryView(d?.overrideHistory) };
}

/** The override of a day in force, for the hr module when it forwards it (null = none). */
export async function overrideOf(userId: string, date: string): Promise<{ status: OverrideStatus | null; changeId: string | null; source: OverrideSource | null } | null> {
  const d = (await AttendanceDayModel.findOne({ userId, businessDate: date }, { override: 1, erpSync: 1 }).lean()) as Lean | null;
  if (!d) return null;
  const source = d.override?.status ? ((d.override.source === 'erp' ? 'erp' : 'fos') as OverrideSource) : null;
  return { status: (d.override?.status ?? null) as OverrideStatus | null, changeId: (d.erpSync?.changeId ?? d.override?.changeId ?? null) as string | null, source };
}

/**
 * bus `hr.attendance_override_synced`: the ERP's answer to an override change. Only the latest change of the day is
 * written (an older answer arriving late changes nothing); the phone and the admin see it through the change feed.
 */
export async function onOverrideErpResult(p: Record<string, unknown>): Promise<void> {
  const userId = typeof p.userId === 'string' ? p.userId : '';
  const date = typeof p.businessDate === 'string' ? p.businessDate : '';
  const changeId = typeof p.changeId === 'string' ? p.changeId : '';
  const state = p.state === 'synced' || p.state === 'refused' || p.state === 'pending' ? p.state : null;
  if (!userId || !date || !changeId || !state) return;
  const r = await AttendanceDayModel.updateOne(
    { userId, businessDate: date, 'erpSync.changeId': changeId },
    { $set: { erpSync: { state, changeId, code: typeof p.code === 'string' ? p.code : null, message: typeof p.message === 'string' ? p.message.slice(0, 300) : null, at: ctx().clock.now() } } },
  );
  if (r.modifiedCount) await recordChange({ entity: 'attendance_day', entityId: `${userId}:${date}`, userIds: [userId], branchId: typeof p.branchId === 'string' ? p.branchId : null });
}

// ---------------- 1.63.0 (FR-ATT-018): corrections made in the ERP ----------------

/** What the hr module read back from the ERP for one day an ERP user corrected. */
export interface ErpCorrectionInput {
  /** The status the ERP user set (override statuses, or `auto` = theirs removed); null = times only. */
  status: OverrideInput | null;
  firstIn: Date | null;
  lastOut: Date | null;
  reason: string;
  byName: string;
  at: Date;
}

export type ImportOutcome = 'imported' | 'times_only' | 'unchanged' | 'older';

/**
 * Bring an ERP user's correction of a day into FOS. The ERP's times are kept on the day (`erpCorrection`); a status
 * becomes the day's override with `source: erp`, unless FOS has a newer override (newest `at` wins), or it is already
 * there. It wins every count like an admin's override, is audited (`attendance.override_imported`), the staff member
 * is told (`attendance.overridden`, not forwarded back to the ERP) and their phone reloads the day.
 */
export async function importErpCorrection(u: Pick<UserView, 'id' | 'branchIds'>, date: string, c: ErpCorrectionInput): Promise<ImportOutcome> {
  const before = (await AttendanceDayModel.findOne({ userId: u.id, businessDate: date }).lean()) as Lean | null;
  const branchId = u.branchIds[0] ?? null;
  const seen = before?.erpCorrection?.at ? new Date(before.erpCorrection.at as Date).getTime() : 0;
  const correction = { status: c.status, firstIn: c.firstIn, lastOut: c.lastOut, reason: c.reason, byName: c.byName, at: c.at };
  let outcome: ImportOutcome = 'unchanged';
  if (c.at.getTime() > seen) {
    await AttendanceDayModel.updateOne({ userId: u.id, businessDate: date }, { $set: { erpCorrection: correction }, $setOnInsert: { branchId } }, { upsert: true });
    outcome = 'times_only';
  }
  const from = (before?.override?.status ?? null) as OverrideStatus | null;
  const fosAt = before?.override?.at ? new Date(before.override.at as Date).getTime() : 0;
  const lastChange = (before?.overrideHistory as LooseObject[] | undefined)?.at(-1);
  const lastAt = lastChange?.at ? new Date(lastChange.at as Date).getTime() : 0;
  const to = c.status;
  const same = to === 'auto' ? !from : to === from && before?.override?.reason === c.reason;
  if (!to || same) {
    if (outcome === 'times_only') await recordChange({ entity: 'attendance_day', entityId: `${u.id}:${date}`, userIds: [u.id], branchId });
    return outcome;
  }
  // FOS changed the day after the ERP user did: FOS's change is newer and stays.
  if (Math.max(fosAt, lastAt) >= c.at.getTime()) return outcome === 'times_only' ? outcome : 'older';
  const changeId = newId();
  await withTransaction(async (session) => {
    await AttendanceDayModel.updateOne(
      { userId: u.id, businessDate: date },
      {
        $set: { override: to === 'auto' ? null : { status: to, reason: c.reason, by: null, byName: c.byName, at: c.at, changeId, source: 'erp' }, erpSync: null },
        $push: { overrideHistory: { changeId, at: c.at, by: null, byName: c.byName, from, to, reason: c.reason, source: 'erp' } },
        $setOnInsert: { branchId },
      },
      { upsert: true, session },
    );
    await audit.record(
      {
        actor: { id: null, role: 'system', name: `ERP: ${c.byName}` },
        action: 'attendance.override_imported',
        entity: 'attendance_day',
        entityId: `${u.id}:${date}`,
        branchId,
        before: { status: before?.status ?? null, override: from },
        after: { override: to === 'auto' ? null : to, source: 'erp', byName: c.byName, correctedAt: c.at.toISOString() },
        reason: c.reason,
      },
      session,
    );
  });
  await dayOf(u, date);
  await recordChange({ entity: 'attendance_day', entityId: `${u.id}:${date}`, userIds: [u.id], branchId });
  await ctx().bus.emit('attendance.overridden', {
    userId: u.id,
    branchId,
    businessDate: date,
    status: to,
    statusLabelBn: OVERRIDE_LABEL[to].bn,
    statusLabelEn: OVERRIDE_LABEL[to].en,
    previous: from,
    reason: c.reason,
    by: null,
    byName: c.byName,
    changeId,
    source: 'erp',
    // It came from the ERP: never sent back there.
    forward: false,
  });
  return 'imported';
}

export const overridesQuery = z
  .object({ branchId: z.string().max(64).optional(), userId: z.string().max(64).optional(), from: z.string().max(10), to: z.string().max(10), source: z.enum(['fos', 'erp']).optional() })
  .strict();

/**
 * GET /attendance/overrides: every override change (FOS admins and ERP users) of staff in scope whose day is in
 * [from, to] (≤ 92 days), newest change first, with the override in force on that day.
 */
export async function overrideLog(actor: AuthUser, q: z.infer<typeof overridesQuery>) {
  if (!isIsoDate(q.from) || !isIsoDate(q.to) || q.to < q.from || q.to > addDays(q.from, 92))
    throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'to', message: 'from..to must be at most 92 days' }] });
  if (q.branchId && (!isOid(q.branchId) || !canSeeBranch(actor, q.branchId))) throw notFound('branch');
  const staff = await staffInScope(actor, q.branchId, q.userId);
  if (q.userId && !staff.length) throw notFound('user');
  const byId = new Map(staff.map((u) => [u.id, u]));
  const rows = (await AttendanceDayModel.find({ userId: { $in: [...byId.keys()] }, businessDate: { $gte: q.from, $lte: q.to }, 'overrideHistory.0': { $exists: true } }, { userId: 1, businessDate: 1, override: 1, overrideHistory: 1 }).lean()) as Lean[];
  const codes = await branchCodesOf([...new Set(rows.map((r) => r.userId as string))]);
  const items = rows.flatMap((d) => {
    const u = byId.get(d.userId as string)!;
    const user = { id: u.id, name: u.name, employeeCode: u.employeeCode, branchCode: codes.get(u.id) ?? null };
    const current = overrideView(d.override);
    return overrideHistoryView(d.overrideHistory)
      .filter((h) => !q.source || h.source === q.source)
      .map((h) => ({ user, businessDate: d.businessDate as string, ...h, current }));
  });
  items.sort((a, b) => b.at.localeCompare(a.at) || b.businessDate.localeCompare(a.businessDate));
  return { from: q.from, to: q.to, items };
}

// ---------------- jobs ----------------

/** FR-ATT-005: close days still open 3 h after shift end with a system work-out at that time. */
export async function autoClose(): Promise<number> {
  const now = ctx().clock.now();
  // `closed` only says the date is over (any recompute after Dhaka midnight sets it: the 00:15 finalize, a dashboard
  // read), not that the day has its work-out. Selecting `closed: false` alone lost every open day that was recomputed
  // after midnight before its close time (always, for a shift ending after 21:15): no system work-out, no
  // `attendance.auto_closed`, and duty and overtime minutes that grew with every later read. Days of the last two
  // dates are taken whatever `closed` says; older ones are left as they are (no surprise events for old months).
  const recent = addDays(today(), -2);
  const open = await AttendanceDayModel.find({ state: { $in: ['on_duty', 'on_break'] }, autoClosed: { $ne: true }, $or: [{ closed: false }, { closed: true, businessDate: { $gte: recent } }] }).lean();
  let n = 0;
  for (const d of open) {
    const u = await getUser(d.userId);
    if (!u) continue;
    const shift = await resolveShift(u.shiftId, u.branchIds[0] ?? null);
    // A day that started yesterday is closed at its own shift end + 3 h.
    const closeAt = autoCloseAt(dhakaInstant(d.businessDate, shift.end));
    if (now < closeAt) continue;
    const id = newId();
    await AttendanceEventModel.create({ _id: id, clientId: `auto:${d.userId}:${d.businessDate}`, userId: d.userId, branchId: d.branchId, businessDate: d.businessDate, type: 'work_out', at: closeAt, receivedAt: now, source: 'system', flags: ['auto_closed'] }).catch((e) => {
      if (!isDuplicateKey(e)) throw e;
    });
    await recompute(u, d.businessDate);
    await recordChange({ entity: 'attendance_day', entityId: `${d.userId}:${d.businessDate}`, userIds: [d.userId], branchId: d.branchId });
    await ctx().bus.emit('attendance.auto_closed', { userId: d.userId, branchId: d.branchId, businessDate: d.businessDate });
    n++;
  }
  return n;
}

/**
 * FR-ATT-016 (1.57.0): photos the phone announced (`selfiePending`) and did not deliver within
 * `attendance.selfiePendingAlertHours` get the flag `selfie_upload_stuck` and one inbox item for the branch office.
 * The flag is set with a guard, so each event alerts once even when two runs overlap.
 */
export async function flagStuckSelfies(): Promise<number> {
  const hours = (await getSetting<number>('attendance.selfiePendingAlertHours', null)) ?? DEFAULT_SELFIE_PENDING_ALERT_HOURS;
  if (!(hours > 0)) return 0;
  const now = ctx().clock.now();
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  const rows = (await AttendanceEventModel.find({ selfiePendingSince: { $ne: null, $lte: cutoff }, selfieMediaId: null, selfieDeleted: null, flags: { $ne: 'selfie_upload_stuck' } })
    .limit(500)
    .lean()) as Lean[];
  let n = 0;
  for (const e of rows) {
    if (!isSelfieUploadStuck(e.selfiePendingSince as Date, now, hours)) continue;
    const r = await AttendanceEventModel.updateOne({ _id: e._id, selfieMediaId: null, flags: { $ne: 'selfie_upload_stuck' } }, { $addToSet: { flags: 'selfie_upload_stuck' } });
    if (!r.modifiedCount) continue;
    n++;
    const u = await getUser(e.userId as string);
    if (u) await recompute(u, e.businessDate as string);
    await recordChange({ entity: 'attendance_day', entityId: `${e.userId}:${e.businessDate}`, userIds: [e.userId as string], branchId: e.branchId ?? null });
    await ctx().bus.emit('attendance.selfie_upload_stuck', {
      eventId: e._id.toHexString(),
      userId: e.userId,
      userName: u ? u.name.en || u.name.bn || u.employeeCode : '',
      branchId: e.branchId ?? null,
      businessDate: e.businessDate,
      type: e.type,
      pendingSince: (e.selfiePendingSince as Date).toISOString(),
    });
  }
  return n;
}

/** Nightly: materialize yesterday for every active field staff (absent / off days) and emit absences. */
async function finalizeUser(s: UserView, date: string): Promise<boolean> {
  const d = await recompute(s, date);
  // The day is final now (absent, leave, holiday, weekly off or worked): the phone gets its final state. Before, a
  // no-show day that turned absent here reached no phone that had already bootstrapped.
  await recordChange({ entity: 'attendance_day', entityId: `${s.id}:${date}`, userIds: [s.id], branchId: s.branchIds[0] ?? null });
  if (d.status !== 'absent') return false;
  // Once per absent day, claimed on the day itself. Comparing with the status stored before missed every absence
  // that any read had already stored (a no-show is `absent` from shift end, and the dashboard stores what it reads).
  const claim = await AttendanceDayModel.updateOne({ userId: s.id, businessDate: date, absentNotifiedAt: null }, { $set: { absentNotifiedAt: ctx().clock.now() } });
  if (claim.modifiedCount !== 1) return false;
  await ctx().bus.emit('attendance.absent', { userId: s.id, branchId: s.branchIds[0] ?? null, businessDate: date });
  return true;
}

export async function finalize(date = addDays(today(), -1)): Promise<number> {
  let absent = 0;
  for (const s of await withoutExempt(await listByRole(['field_staff']))) if (await finalizeUser(s, date)) absent++;
  return absent;
}

export const FINALIZE_JOB = 'attendance.finalize';

/**
 * A holiday was added or removed (settings): the field staff it applies to get the changed day in their feed, when
 * that day is one their phone holds (from the 1st of the previous month to today). Later days come with
 * /attendance/me/month (`upcoming`). One batch per call; national holidays cover every branch.
 */
export async function onHolidayChanged(p: Record<string, unknown>): Promise<number> {
  const date = typeof p.date === 'string' && isIsoDate(p.date) ? p.date : null;
  if (!date) return 0;
  const now = today();
  const [y, m] = now.split('-').map(Number) as [number, number];
  const first = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
  if (date > now || date < first) return 0;
  const branchIds = Array.isArray(p.branchIds) ? p.branchIds.filter((b): b is string => typeof b === 'string') : [];
  const staff = await withoutExempt(await listByRole(['field_staff'], branchIds.length ? branchIds : undefined));
  for (const u of staff) await recompute(u, date);
  await recordChanges(staff.map((u) => ({ entity: 'attendance_day', entityId: `${u.id}:${date}`, userIds: [u.id], branchId: u.branchIds[0] ?? null })));
  return staff.length;
}

/**
 * C3: the nightly job. Runs every 5 minutes from 00:15 to 05:55 and continues from the last staff member it finished,
 * so a cron call stopped at 60 s does not start again; once the day is done the later calls do nothing.
 */
export async function finalizeNightly(opts: JobRunOptions = {}): Promise<ResumableResult | 'too_early'> {
  const p = dhakaParts(ctx().clock.now());
  if (p.hour === 0 && p.minute < 15) return 'too_early'; // after the night's auto-close, as before
  const date = addDays(today(), -1);
  const r = await forEachResumable(FINALIZE_JOB, date, await withoutExempt(await listByRole(['field_staff'])), async (u) => void (await finalizeUser(u, date)), opts);
  if (r === 'finished') await markDone(FINALIZE_JOB, date);
  return r;
}

// ---------------- leave (FR-ATT-008) ----------------

export const leaveSchema = z
  .object({ type: z.enum(['casual', 'sick', 'other']), from: z.string().refine(isIsoDate), to: z.string().refine(isIsoDate), reason: z.string().max(500).optional() })
  .refine((l) => l.to >= l.from, { message: 'to before from', path: ['to'] });

const leaveView = (l: Lean, name?: string) => ({
  id: l._id.toHexString(),
  userId: l.userId,
  ...(name !== undefined ? { userName: name } : {}),
  branchId: l.branchId ?? null,
  type: l.type,
  from: l.from,
  to: l.to,
  days: daysBetween(l.from, l.to),
  reason: l.reason ?? '',
  status: l.status,
  ...(l.decidedBy ? { decidedBy: l.decidedBy, decidedAt: (l.decidedAt as Date).toISOString() } : {}),
  ...(l.decisionReason ? { decisionReason: l.decisionReason } : {}),
  ...(l.cancelledAt ? { cancelledAt: (l.cancelledAt as Date).toISOString() } : {}),
  createdAt: (l.createdAt as Date).toISOString(),
});

/** Calendar days from `from` to `to`, both included. */
function daysBetween(from: string, to: string): number {
  let n = 1;
  for (let d = from; d < to && n <= 62; d = addDays(d, 1)) n++;
  return n;
}

export async function requestLeave(user: AuthUser, input: z.infer<typeof leaveSchema>) {
  if (input.to > addDays(input.from, 30)) throw businessRule('LEAVE_TOO_LONG', { maxDays: 31 });
  if (await LeaveModel.exists({ userId: user.id, status: { $in: ['pending', 'approved'] }, from: { $lte: input.to }, to: { $gte: input.from } })) throw new AppError('INVALID_STATE', { reason: 'LEAVE_OVERLAPS' });
  const l = await LeaveModel.create({ ...input, reason: input.reason ?? null, userId: user.id, branchId: user.branchIds[0] ?? null, createdAt: ctx().clock.now() });
  await ctx().bus.emit('leave.requested', { leaveId: l._id.toHexString(), userId: user.id, branchId: user.branchIds[0] ?? null });
  return leaveView(l.toObject() as Lean);
}

export const leaveListSchema = z
  .object({
    branchId: z.string().max(64).optional(),
    userId: z.string().max(64).optional(),
    status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
    // Requests overlapping this window (1.12.0), e.g. "who is on leave this month".
    from: z.string().refine(isIsoDate).optional(),
    to: z.string().refine(isIsoDate).optional(),
  })
  .refine((q) => !q.from || !q.to || q.to >= q.from, { message: 'to before from', path: ['to'] });

/** 1.63.0 (GET /admin/summary): leave requests waiting for a decision in the caller's scope. */
export async function pendingLeaveCount(user: AuthUser, branchId: string | undefined): Promise<number> {
  return LeaveModel.countDocuments({ ...branchQuery(user, branchId), status: 'pending' });
}

export async function listLeave(user: AuthUser, canManage: boolean, q: z.infer<typeof leaveListSchema>) {
  const f: Record<string, unknown> = canManage ? branchQuery(user, q.branchId) : { userId: user.id };
  if (canManage && q.userId) f.userId = q.userId;
  if (q.status) f.status = q.status;
  if (q.to) f.from = { $lte: q.to };
  if (q.from) f.to = { $gte: q.from };
  const rows = (await LeaveModel.find(f).sort({ createdAt: -1 }).limit(300).lean()) as Lean[];
  if (!canManage || !rows.length) {
    const names = await getUsers(rows.map((r) => r.userId));
    return { items: rows.map((l) => leaveView(l, names.get(l.userId)?.name.en ?? '')) };
  }
  // 1.100.0 (FR-ATT-020, for the approver): who else in the same branch is off on those dates, and how many leave days
  // the person already had approved this calendar year. FOS has no leave allowance, so this is a count, not a balance.
  const branches = [...new Set(rows.map((r) => r.branchId as string | null).filter((b): b is string => !!b))];
  const minFrom = rows.reduce((m, r) => (r.from < m ? (r.from as string) : m), rows[0]!.from as string);
  const maxTo = rows.reduce((m, r) => (r.to > m ? (r.to as string) : m), rows[0]!.to as string);
  const others = (await LeaveModel.find({ branchId: { $in: branches }, status: { $in: ['pending', 'approved'] }, from: { $lte: maxTo }, to: { $gte: minFrom } }).limit(2000).lean()) as Lean[];
  const years = [...new Set(rows.map((r) => (r.from as string).slice(0, 4)))];
  const taken = (await LeaveModel.find({ userId: { $in: [...new Set(rows.map((r) => r.userId as string))] }, status: 'approved', from: { $lte: `${years.sort().at(-1)}-12-31` }, to: { $gte: `${years[0]}-01-01` } }).lean()) as Lean[];
  const names = await getUsers([...rows, ...others].map((r) => r.userId));
  const nameOf = (id: string) => names.get(id)?.name.en ?? '';
  return {
    items: rows.map((l) => {
      const year = (l.from as string).slice(0, 4);
      const overlapsWith = others
        .filter((o) => o._id.toHexString() !== l._id.toHexString() && o.userId !== l.userId && o.branchId === l.branchId && o.from <= l.to && o.to >= l.from)
        .map((o) => ({ id: o._id.toHexString(), userId: o.userId as string, userName: nameOf(o.userId as string), from: o.from as string, to: o.to as string, status: o.status as string }));
      const takenDaysThisYear = taken
        .filter((o) => o.userId === l.userId && o._id.toHexString() !== l._id.toHexString())
        .reduce((n, o) => n + daysInYear(o.from as string, o.to as string, year), 0);
      return { ...leaveView(l, nameOf(l.userId as string)), overlapsWith, takenDaysThisYear };
    }),
  };
}

/** Days of [from, to] (both included) that fall in calendar year `year`. */
function daysInYear(from: string, to: string, year: string): number {
  const a = from < `${year}-01-01` ? `${year}-01-01` : from;
  const b = to > `${year}-12-31` ? `${year}-12-31` : to;
  return a > b ? 0 : daysBetween(a, b);
}

/** The requester withdraws a request nobody has decided yet (1.12.0), e.g. to fix the dates. */
export async function cancelLeave(user: AuthUser, id: string) {
  if (!isOid(id)) throw notFound('leave_request');
  const l = (await LeaveModel.findOne({ _id: id, userId: user.id }).lean()) as Lean | null;
  if (!l) throw notFound('leave_request');
  if (l.status === 'cancelled') return leaveView(l);
  const r = await LeaveModel.updateOne({ _id: id, status: 'pending' }, { $set: { status: 'cancelled', cancelledAt: ctx().clock.now() } });
  if (r.modifiedCount !== 1) throw new AppError('INVALID_STATE', { reason: 'ALREADY_DECIDED' });
  await ctx().bus.emit('leave.cancelled', { leaveId: id, userId: user.id, branchId: l.branchId ?? null });
  return leaveView((await LeaveModel.findById(id).lean()) as Lean);
}

/** The caller's own shift: personal shift, else the branch default (1.12.0). */
export async function myShift(user: AuthUser) {
  const u = await getUser(user.id);
  if (!u) throw notFound('user');
  return resolveShift(u.shiftId, u.branchIds[0] ?? null);
}

export async function decideLeave(actor: AuthUser, id: string, input: { decision: 'approve' | 'reject'; reason?: string | undefined }, meta: RequestMeta) {
  if (!isOid(id)) throw notFound('leave_request');
  const l = (await LeaveModel.findOne({ _id: id, ...branchQuery(actor, undefined) }).lean()) as Lean | null;
  if (!l) throw notFound('leave_request');
  if (l.userId === actor.id) throw businessRule('CANNOT_DECIDE_OWN_LEAVE');
  if (input.decision === 'reject' && (input.reason ?? '').trim().length < 5) throw businessRule('REASON_REQUIRED');
  const status = input.decision === 'approve' ? 'approved' : 'rejected';
  await withTransaction(async (session) => {
    const r = await LeaveModel.updateOne({ _id: id, status: 'pending' }, { $set: { status, decidedBy: actor.id, decidedAt: ctx().clock.now(), decisionReason: input.reason ?? null } }, { session });
    if (r.modifiedCount !== 1) throw new AppError('INVALID_STATE', { reason: 'ALREADY_DECIDED' });
    await audit.record({ actor, action: `leave.${status}`, entity: 'leave_request', entityId: id, branchId: l.branchId, after: { from: l.from, to: l.to }, reason: input.reason ?? null, meta }, session);
  });
  // Approved leave changes already-derived days in the range (absence logic).
  if (status === 'approved') {
    const u = await getUser(l.userId);
    if (u) {
      const dates: string[] = [];
      for (let d = l.from; d <= l.to && d <= today(); d = addDays(d, 1)) {
        await recompute(u, d);
        dates.push(d);
      }
      // the phone shows these days as leave now, not absent (it held the old ones)
      await recordChanges(dates.map((d) => ({ entity: 'attendance_day', entityId: `${u.id}:${d}`, userIds: [u.id], branchId: u.branchIds[0] ?? null })));
    }
  }
  await ctx().bus.emit('leave.decided', { leaveId: id, userId: l.userId, decision: input.decision });
  return leaveView((await LeaveModel.findById(id).lean()) as Lean);
}

/**
 * FR-DSH-002: today's counters in the caller's scope (`todayCounts` plus `onLeave`), from the same day rows as
 * GET /attendance/days for today, so whoever that list leaves out is not counted here either.
 */
export async function todayDashboardCounts(user: AuthUser, branchId?: string) {
  const all = await days(user, { branchId, from: today(), to: today() });
  return {
    present: all.filter((d) => d.countedPresent).length,
    late: all.filter((d) => d.countedPresent && d.lateMin > 0).length,
    absent: all.filter((d) => d.status === 'absent').length,
    onLeave: all.filter((d) => d.status === 'leave').length,
    onDutyNow: all.filter((d) => d.status === 'on_duty').length,
    // FR-ATT-015: big late today = a half duty day
    halfDay: all.filter((d) => d.halfDay).length,
  };
}

/** D4 (1.91.0, FR-REP-014): attendance photos announced and still not uploaded (flag `selfie_upload_stuck`). */
export async function stuckSelfies(branchIds: string[] | null, limit = 500) {
  const rows = (await AttendanceEventModel.find({ ...(branchIds ? { branchId: { $in: branchIds } } : {}), flags: 'selfie_upload_stuck', selfieMediaId: null, selfieDeleted: null, replacedBy: null })
    .sort({ selfiePendingSince: 1 })
    .limit(limit)
    .lean()) as Lean[];
  return rows.map((e) => ({ eventId: e._id.toHexString() as string, userId: e.userId as string, branchId: (e.branchId as string | null) ?? null, type: e.type as string, since: (e.selfiePendingSince ?? e.at) as Date }));
}
