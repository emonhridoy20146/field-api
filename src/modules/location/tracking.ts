/**
 * 1.58.0 (FR-LOC-014..017, ADR-076): tracking that does not stop silently. Device state events, the live tracking
 * state of staff on duty, GPS-off / silent intervals of a day, and the watchdog that opens one incident per staff
 * member and kind, raises it to the branch office, tells the staff member and wakes the phone until points resume.
 * Nothing here accepts or stores anything taken off duty (CLAUDE.md §2.12).
 */
import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { isDuplicateKey, type LeanDoc, type LooseObject } from '../../core/db/index.js';
import { addDays, businessDate, endOfBusinessDay, startOfBusinessDay } from '../../core/time/index.js';
import { canSeeBranch, type AuthUser } from '../../core/security/types.js';
import { getSetting } from '../settings/index.js';
import { branchCodesOf, getUser, listByRole, type UserView } from '../users/index.js';
import { allOnDutyNow, dutyStateAt, dutyWindows, onDutyNow, type DutyIntervals } from '../attendance/index.js';
import { checkDate, staffInScope } from './access.js';
import { gapIntervals, nextOffMarkers, trackedSpans, trackingState, type StateMark, type TrackingInterval, type TrackingState } from './domain/tracking.js';
import { GapsModel, HeartbeatModel, IncidentModel, LocationLatestModel, LocationPointModel, StateEventModel } from './models/location.model.js';

const now = () => ctx().clock.now();
const FUTURE_TOLERANCE_MS = 120_000;
/** A phone with an open incident is woken at most this often (data-only push). */
const WAKE_EVERY_MS = 10 * 60_000;

export const STATE_KINDS = ['gps_off', 'gps_on', 'permission_changed', 'service_started', 'service_stopped', 'app_killed_detected', 'boot', 'battery_saver_on', 'battery_saver_off', 'mock_detected'] as const;

export const stateEventSchema = z
  .object({
    at: z.string().datetime({ offset: true }),
    kind: z.enum(STATE_KINDS),
    permission: z.enum(['always', 'while_in_use', 'denied']).optional(),
    // 1.96.0: false = the user allowed only approximate location (Android 12+ / iOS 14+); kept apart from `permission` so old apps stay valid
    precise: z.boolean().optional(),
    gpsOn: z.boolean().optional(),
    batteryOptimized: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();
export const stateBatchSchema = z.object({ deviceId: z.string().min(1).max(100), events: z.array(stateEventSchema).max(100) }).strict();
type StateIn = z.infer<typeof stateEventSchema>;

export interface TrackingSettings {
  silentAlertMin: number;
  gpsOffAlertMin: number;
  minAppVersion: string;
  trackDuringBreak: boolean;
}

export async function trackingSettings(branchId: string | null): Promise<TrackingSettings> {
  return {
    silentAlertMin: Math.max(1, (await getSetting<number>('tracking.silentAlertMin', branchId)) ?? 15),
    gpsOffAlertMin: Math.max(1, (await getSetting<number>('tracking.gpsOffAlertMin', branchId)) ?? 5),
    minAppVersion: ((await getSetting<string>('tracking.minAppVersion', branchId)) ?? '').trim(),
    trackDuringBreak: (await getSetting<boolean>('location.trackDuringBreak', branchId)) ?? false,
  };
}

/** What a gps / permission report means as an explicit mark (a kind alone implies some of it). */
function markOf(e: StateIn): StateMark & { batteryOptimized: boolean | null; precise: boolean | null } {
  const gpsOn = e.gpsOn ?? (e.kind === 'gps_off' ? false : e.kind === 'gps_on' ? true : null);
  const batteryOptimized = e.batteryOptimized ?? (e.kind === 'battery_saver_on' ? true : e.kind === 'battery_saver_off' ? false : null);
  return { at: new Date(e.at), gpsOn, permission: e.permission ?? null, batteryOptimized, precise: e.precise ?? null };
}

/**
 * Keep the newest reported gps / permission / battery on the live record and the "off since" markers. An older report
 * (sent late) does not overwrite a newer one. When location is available again, a GPS-off incident is closed.
 */
export async function applyDeviceState(userId: string, branchId: string | null, m: StateMark & { batteryOptimized?: boolean | null; precise?: boolean | null }): Promise<void> {
  const cur = (await LocationLatestModel.findById(userId).lean()) as LooseObject | null;
  if (cur?.deviceStateAt && (cur.deviceStateAt as Date) > m.at) return;
  const markers = nextOffMarkers({ gpsOffSince: (cur?.gpsOffSince as Date | null) ?? null, permissionDeniedSince: (cur?.permissionDeniedSince as Date | null) ?? null }, m);
  const set: Record<string, unknown> = { branchId, deviceStateAt: m.at, ...markers };
  if (m.gpsOn !== undefined && m.gpsOn !== null) set.gpsEnabled = m.gpsOn;
  if (m.permission) set.permission = m.permission;
  if (m.batteryOptimized !== undefined && m.batteryOptimized !== null) set.batteryOptimized = m.batteryOptimized;
  if (m.precise !== undefined && m.precise !== null) set.precise = m.precise;
  await LocationLatestModel.updateOne({ _id: userId }, { $set: set }, { upsert: true });
  if (!markers.gpsOffSince && !markers.permissionDeniedSince) await resolveIncidents(userId, 'gps_on', { kind: 'gps_off' });
}

/**
 * FR-LOC-014: store the on-duty state events of one upload. Each refused event is reported by index (OFF_DUTY,
 * FUTURE_TIME, DUPLICATE); the upload itself always succeeds, like points.
 */
export async function reportStates(user: AuthUser, deviceId: string, events: StateIn[]): Promise<{ accepted: number; rejected: { index: number; reason: 'OFF_DUTY' | 'FUTURE_TIME' | 'DUPLICATE' }[] }> {
  if (!events.length) return { accepted: 0, rejected: [] };
  const branchId = user.branchIds[0] ?? null;
  const at = now();
  const times = events.map((e) => new Date(e.at).getTime());
  const windows = await dutyWindows(user.id, new Date(Math.min(...times)), new Date(Math.max(...times)));
  const duringBreak = (await getSetting<boolean>('location.trackDuringBreak', branchId)) ?? false;
  const known = await StateEventModel.find({ userId: user.id, at: { $gte: new Date(Math.min(...times)), $lte: new Date(Math.max(...times)) } }, { at: 1, kind: 1 }).lean();
  const seen = new Set(known.map((k) => `${(k.at as Date).getTime()}|${k.kind as string}`));
  const rejected: { index: number; reason: 'OFF_DUTY' | 'FUTURE_TIME' | 'DUPLICATE' }[] = [];
  const accepted: StateIn[] = [];
  events.forEach((e, index) => {
    const t = new Date(e.at);
    const key = `${t.getTime()}|${e.kind}`;
    const duty = dutyStateAt(windows, t);
    if (t.getTime() > at.getTime() + FUTURE_TOLERANCE_MS) rejected.push({ index, reason: 'FUTURE_TIME' });
    else if (!(duty === 'on_duty' || (duty === 'on_break' && duringBreak))) rejected.push({ index, reason: 'OFF_DUTY' });
    else if (seen.has(key)) rejected.push({ index, reason: 'DUPLICATE' });
    else {
      seen.add(key);
      accepted.push(e);
    }
  });
  if (!accepted.length) return { accepted: 0, rejected };
  accepted.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  await StateEventModel.insertMany(
    accepted.map((e) => {
      const m = markOf(e);
      return { userId: user.id, branchId, deviceId, businessDate: businessDate(m.at), at: m.at, kind: e.kind, permission: m.permission ?? null, gpsOn: m.gpsOn ?? null, batteryOptimized: m.batteryOptimized, precise: m.precise, reason: e.reason ?? null, receivedAt: at };
    }),
  );
  const newest = new Date(accepted[accepted.length - 1]!.at);
  await LocationLatestModel.updateOne({ _id: user.id, $or: [{ lastStateAt: null }, { lastStateAt: { $lt: newest } }] }, { $set: { lastStateAt: newest, branchId } }, { upsert: true }).catch((e: { code?: number }) => {
    if (e.code !== 11000) throw e; // a newer state event is already recorded
  });
  for (const e of accepted) {
    const m = markOf(e);
    if (m.gpsOn !== null || m.permission || m.batteryOptimized !== null || m.precise !== null) await applyDeviceState(user.id, branchId, m);
    // 1.102.0: the devices module keeps it per phone (System → devices).
    if (m.precise !== null) await ctx().bus.emit('location.precision_reported', { userId: user.id, deviceId, precise: m.precise, at: m.at.toISOString() });
  }
  for (const d of new Set(accepted.filter((e) => e.kind === 'mock_detected').map((e) => businessDate(new Date(e.at))))) await ctx().bus.emit('location.mock_detected', { userId: user.id, branchId, businessDate: d });
  return { accepted: accepted.length, rejected };
}

// ---------------- incidents (FR-LOC-017) ----------------

type IncidentKind = 'tracking_lost' | 'gps_off';
type ResolvedBy = 'point' | 'gps_on' | 'off_duty';

function incidentView(i: LooseObject) {
  return {
    id: String(i._id),
    kind: i.kind as IncidentKind,
    reason: (i.reason ?? null) as 'gps_off' | 'permission_denied' | null,
    since: (i.since as Date).toISOString(),
    openedAt: (i.openedAt as Date).toISOString(),
    resolvedAt: i.resolvedAt ? (i.resolvedAt as Date).toISOString() : null,
    resolvedBy: (i.resolvedBy ?? null) as ResolvedBy | null,
  };
}

async function resolveIncidents(userId: string, by: ResolvedBy, extra: Record<string, unknown> = {}): Promise<number> {
  const open = (await IncidentModel.find({ userId, open: true, ...extra }).lean()) as LeanDoc[];
  let n = 0;
  for (const i of open) {
    const r = await IncidentModel.updateOne({ _id: i._id, open: true }, { $set: { resolvedAt: now(), resolvedBy: by }, $unset: { open: 1 } });
    if (!r.modifiedCount) continue;
    n++;
    await ctx().bus.emit('location.tracking_incident_resolved', { incidentId: i._id.toHexString(), userId, branchId: i.branchId ?? null, kind: i.kind, resolvedBy: by });
  }
  return n;
}

/**
 * Points arrived: location works again at their time. Incidents that started before the newest point are closed, and
 * "GPS off since" markers older than it are cleared. A late upload of points older than the incident changes nothing.
 */
export async function onPoints(userId: string, newest: Date): Promise<void> {
  await LocationLatestModel.updateOne({ _id: userId, gpsOffSince: { $lt: newest } }, { $set: { gpsOffSince: null, gpsEnabled: true } });
  await LocationLatestModel.updateOne({ _id: userId, permissionDeniedSince: { $lt: newest } }, { $set: { permissionDeniedSince: null } });
  await resolveIncidents(userId, 'point', { since: { $lt: newest } });
}

/** Heartbeat: a sign of life, and maybe a gps / permission / battery report. */
export async function onHeartbeat(userId: string, branchId: string | null, at: Date, h: { gpsEnabled?: boolean | undefined; permission?: string | undefined; bgRestricted?: boolean | undefined }): Promise<void> {
  if (h.gpsEnabled === undefined && h.permission === undefined && h.bgRestricted === undefined) return;
  await applyDeviceState(userId, branchId, { at, gpsOn: h.gpsEnabled ?? null, permission: h.permission ?? null, batteryOptimized: h.bgRestricted ?? null });
}

/** The sync deviceState of 1.57.0 (event `sync.device_state_reported`). */
export async function onSyncDeviceState(p: Record<string, unknown>): Promise<void> {
  const userId = typeof p.userId === 'string' ? p.userId : '';
  if (!userId || !(p.at instanceof Date || typeof p.at === 'string')) return;
  const perm = typeof p.locationPermission === 'string' ? p.locationPermission : null;
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
  await applyDeviceState(userId, typeof p.branchId === 'string' ? p.branchId : null, { at: new Date(p.at), gpsOn: bool(p.gpsOn), permission: perm, batteryOptimized: bool(p.batteryOptimized) });
}

// ---------------- live state (FR-LOC-015) ----------------

/** Start of what must be tracked now: the work-in of the current span, or the end of the latest break in it. */
function trackedSince(w: DutyIntervals, at: Date): Date | null {
  const span = w.duty.find((d) => d.start <= at && d.end >= at);
  if (!span) return null;
  let since = span.start;
  for (const b of w.breaks) if (b.end <= at && b.end > since && b.start >= span.start) since = b.end;
  return since;
}

const lastSignalOf = (l: LooseObject | null): Date | null => {
  const t = Math.max(...[l?.recordedAt, l?.heartbeatAt, l?.lastStateAt].map((d) => (d ? (d as Date).getTime() : 0)));
  return t ? new Date(t) : null;
};

async function evaluate(userId: string, onBreak: boolean, at: Date, set: TrackingSettings) {
  const l = (await LocationLatestModel.findById(userId).lean()) as LooseObject | null;
  const since = trackedSince(await dutyWindows(userId, at, at), at) ?? at;
  const r = trackingState({
    now: at,
    onBreak,
    trackedSince: since,
    lastSignalAt: lastSignalOf(l),
    gpsOffSince: (l?.gpsOffSince as Date | null) ?? null,
    permissionDeniedSince: (l?.permissionDeniedSince as Date | null) ?? null,
    batteryOptimized: (l?.batteryOptimized ?? l?.bgRestricted ?? null) as boolean | null,
    appVersion: (l?.appVersion ?? null) as string | null,
    minAppVersion: set.minAppVersion,
    silentAlertMin: set.silentAlertMin,
    gpsOffAlertMin: set.gpsOffAlertMin,
  });
  return { ...r, latest: l };
}

/** GET /tracking/status: every staff member on duty now in the caller's scope. */
export async function status(user: AuthUser, branchId?: string) {
  if (branchId && !canSeeBranch(user, branchId)) return [];
  const onDuty = await onDutyNow(user, branchId);
  if (!onDuty.size) return [];
  const at = now();
  const open = (await IncidentModel.find({ userId: { $in: [...onDuty.keys()] }, open: true }).sort({ openedAt: 1 }).lean()) as LooseObject[];
  const codes = await branchCodesOf([...onDuty.keys()]);
  const out = [];
  for (const [id, d] of onDuty) {
    const e = await evaluate(id, d.onBreak, at, await trackingSettings(d.branchId));
    const l = e.latest;
    const point = l?.recordedAt && l.point ? { lat: l.point.coordinates[1] as number, lng: l.point.coordinates[0] as number, accuracyM: (l.accuracyM ?? null) as number | null, recordedAt: (l.recordedAt as Date).toISOString() } : null;
    const inc = open.find((i) => i.userId === id) ?? null;
    out.push({
      userId: id,
      name: d.name,
      branchId: d.branchId,
      branchCode: codes.get(id) ?? null,
      state: e.state,
      onBreak: d.onBreak,
      lastPointAt: point?.recordedAt ?? null,
      lastSignalAt: lastSignalOf(l)?.toISOString() ?? null,
      lastLocation: point,
      gpsOn: (l?.gpsEnabled ?? null) as boolean | null,
      permission: (l?.permission ?? null) as 'always' | 'while_in_use' | 'denied' | null,
      precise: (l?.precise ?? null) as boolean | null,
      batteryOptimized: (l?.batteryOptimized ?? l?.bgRestricted ?? null) as boolean | null,
      appVersion: (l?.appVersion ?? null) as string | null,
      deviceStateAt: ((l?.deviceStateAt ?? l?.heartbeatAt ?? null) as Date | null)?.toISOString() ?? null,
      incident: inc ? incidentView(inc) : null,
    });
  }
  return out;
}

const INCIDENT_OF: Partial<Record<TrackingState, { kind: IncidentKind; reason: 'gps_off' | 'permission_denied' | null }>> = {
  gps_off: { kind: 'gps_off', reason: 'gps_off' },
  permission_denied: { kind: 'gps_off', reason: 'permission_denied' },
  tracking_lost: { kind: 'tracking_lost', reason: null },
};

/**
 * FR-LOC-017 (job location.watchdog, every 3 minutes; stateless, so a late or skipped cron call just catches up):
 * staff on duty and not on a break with GPS off / permission denied for `tracking.gpsOffAlertMin`, or no point,
 * heartbeat or state event for `tracking.silentAlertMin`, get one incident per kind. Opening it raises the inbox item
 * for the branch office and a visible push to the staff member; while it is open the phone gets a data-only wake push
 * every 10 minutes. Incidents of people no longer on duty are closed. Returns the number of incidents opened.
 */
export async function watchdog(): Promise<number> {
  const at = now();
  const onDuty = await allOnDutyNow();
  let opened = 0;
  for (const s of onDuty) {
    const set = await trackingSettings(s.branchId);
    const e = await evaluate(s.userId, s.onBreak, at, set);
    const want = INCIDENT_OF[e.state];
    // GPS is usable again (e.g. a heartbeat said so) but no point yet: the GPS-off incident is over; silence is not.
    if (want?.kind !== 'gps_off' && !e.latest?.gpsOffSince && !e.latest?.permissionDeniedSince) await resolveIncidents(s.userId, 'gps_on', { kind: 'gps_off' });
    if (want && e.since && !(await IncidentModel.exists({ userId: s.userId, kind: want.kind, open: true }))) {
      try {
        const doc = await IncidentModel.create({ userId: s.userId, branchId: s.branchId, kind: want.kind, reason: want.reason, since: e.since, businessDate: businessDate(at), openedAt: at, open: true });
        opened++;
        const u = await getUser(s.userId);
        await ctx().bus.emit('location.tracking_incident_opened', { incidentId: doc._id.toHexString(), userId: s.userId, branchId: s.branchId, kind: want.kind, reason: want.reason, since: e.since.toISOString(), businessDate: businessDate(at), userName: u ? u.name.bn || u.name.en : '' });
      } catch (err) {
        if (!isDuplicateKey(err)) throw err; // another run opened it a moment ago
      }
    }
    const due = (await IncidentModel.find({ userId: s.userId, open: true, $or: [{ lastWakeAt: null }, { lastWakeAt: { $lte: new Date(at.getTime() - WAKE_EVERY_MS) } }] }).lean()) as LeanDoc[];
    for (const i of due) {
      await IncidentModel.updateOne({ _id: i._id }, { $set: { lastWakeAt: at }, $inc: { wakes: 1 } });
      await ctx().bus.emit('location.tracking_wake', { incidentId: i._id.toHexString(), userId: s.userId, kind: i.kind });
    }
  }
  const stillOn = onDuty.map((s) => s.userId);
  for (const userId of await IncidentModel.distinct('userId', { open: true, userId: { $nin: stillOn } })) await resolveIncidents(userId as string, 'off_duty');
  return opened;
}

// ---------------- day gaps (FR-LOC-016) ----------------

type DayGaps = { gpsOffMin: number; silentMin: number; intervals: TrackingInterval[] };

/** GPS-off and silent intervals of a user's business day; null when the user was never on duty that day. */
export async function dayGaps(u: Pick<UserView, 'id' | 'branchIds'>, date: string): Promise<DayGaps | null> {
  const from = startOfBusinessDay(date);
  const end = endOfBusinessDay(date);
  const at = now();
  const live = at < end;
  const until = live ? at : end;
  const w = await dutyWindows(u.id, from, end);
  if (!w.duty.some((d) => d.end > from && d.start < end)) return null;
  const set = await trackingSettings(u.branchIds[0] ?? null);
  const spans = trackedSpans(w.duty, w.breaks, from, until, set.trackDuringBreak);
  const range = { $gte: from, $lte: until };
  const points = ((await LocationPointModel.find({ 'meta.userId': u.id, recordedAt: range }, { recordedAt: 1 }).lean()) as LeanDoc[]).map((p) => p.recordedAt as Date);
  const beats = (await HeartbeatModel.find({ userId: u.id, at: range }, { at: 1, gpsEnabled: 1, permission: 1 }).lean()) as LeanDoc[];
  const states = (await StateEventModel.find({ userId: u.id, at: range }, { at: 1, gpsOn: 1, permission: 1 }).lean()) as LeanDoc[];
  const marks: StateMark[] = [...beats.map((b) => ({ at: b.at as Date, gpsOn: b.gpsEnabled ?? null, permission: b.permission ?? null })), ...states.map((x) => ({ at: x.at as Date, gpsOn: x.gpsOn ?? null, permission: x.permission ?? null }))];
  return gapIntervals({ spans, signals: [...points, ...marks.map((m) => m.at)], points, marks, silentMin: set.silentAlertMin, until, live });
}

const intervalOut = (i: TrackingInterval) => ({ kind: i.kind, from: i.from.toISOString(), to: i.to.toISOString(), minutes: i.minutes, open: i.open, reason: i.reason });

/** GET /tracking/gaps: a closed day from the nightly store when there is one, else computed now. */
export async function gaps(user: AuthUser, q: { userId: string; date: string }) {
  checkDate(q.date);
  const u = await staffInScope(user, q.userId);
  const stored = q.date < businessDate(now()) ? ((await GapsModel.findOne({ userId: u.id, businessDate: q.date }).lean()) as LooseObject | null) : null;
  const g: DayGaps = stored
    ? { gpsOffMin: stored.gpsOffMin, silentMin: stored.silentMin, intervals: (stored.intervals as LooseObject[]).map((i) => ({ kind: i.kind, from: i.from, to: i.to, minutes: i.minutes, open: false, reason: i.reason ?? null })) }
    : ((await dayGaps(u, q.date)) ?? { gpsOffMin: 0, silentMin: 0, intervals: [] });
  const from = startOfBusinessDay(q.date);
  const to = endOfBusinessDay(q.date);
  const states = (await StateEventModel.find({ userId: u.id, at: { $gte: from, $lte: to } }).sort({ at: 1 }).lean()) as LeanDoc[];
  const incidents = (await IncidentModel.find({ userId: u.id, businessDate: q.date }).sort({ openedAt: 1 }).lean()) as LooseObject[];
  return {
    userId: u.id,
    businessDate: q.date,
    gpsOffMin: g.gpsOffMin,
    silentMin: g.silentMin,
    intervals: g.intervals.map(intervalOut),
    states: states.map((x) => ({ at: (x.at as Date).toISOString(), kind: x.kind as string, permission: (x.permission ?? null) as string | null, precise: (x.precise ?? null) as boolean | null, gpsOn: (x.gpsOn ?? null) as boolean | null, reason: (x.reason ?? null) as string | null })),
    incidents: incidents.map(incidentView),
  };
}

/** Nightly (with location.summarize): keep each field staff member's closed day. */
export async function storeDayGaps(date: string): Promise<number> {
  let n = 0;
  for (const u of await listByRole(['field_staff'])) {
    const g = await dayGaps(u, date);
    if (!g) continue;
    await GapsModel.updateOne(
      { userId: u.id, businessDate: date },
      { $set: { branchId: u.branchIds[0] ?? null, day: startOfBusinessDay(date), gpsOffMin: g.gpsOffMin, silentMin: g.silentMin, intervals: g.intervals.map((i) => ({ kind: i.kind, from: i.from, to: i.to, minutes: i.minutes, reason: i.reason })), computedAt: now() } },
      { upsert: true },
    );
    n++;
  }
  return n;
}

/**
 * Port for the attendance day (FR-LOC-016 → AttendanceDay.gpsOffMin / silentMin): today live, closed days from the
 * nightly store (null when none was stored, e.g. days before 1.58.0).
 */
export async function trackingMinutes(rows: { userId: string; branchId: string | null; date: string }[]): Promise<Map<string, { gpsOffMin: number; silentMin: number }>> {
  const out = new Map<string, { gpsOffMin: number; silentMin: number }>();
  const today = businessDate(now());
  const past = rows.filter((r) => r.date < today);
  if (past.length) {
    const stored = await GapsModel.find({ userId: { $in: [...new Set(past.map((r) => r.userId))] }, businessDate: { $gte: past.reduce((a, r) => (r.date < a ? r.date : a), today), $lt: today } }, { userId: 1, businessDate: 1, gpsOffMin: 1, silentMin: 1 }).lean();
    for (const g of stored) out.set(`${g.userId}:${g.businessDate}`, { gpsOffMin: g.gpsOffMin, silentMin: g.silentMin });
  }
  for (const r of rows.filter((x) => x.date === today)) {
    const g = await dayGaps({ id: r.userId, branchIds: r.branchId ? [r.branchId] : [] }, today);
    if (g) out.set(`${r.userId}:${today}`, { gpsOffMin: g.gpsOffMin, silentMin: g.silentMin });
  }
  return out;
}

export const yesterday = () => addDays(businessDate(now()), -1);
