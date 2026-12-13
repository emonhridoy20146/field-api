import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError } from '../../core/errors/index.js';
import { db, type LeanDoc, type LooseObject } from '../../core/db/index.js';
import { encodePolyline, simplify } from '../../core/geo/index.js';
import { addDays, businessDate, endOfBusinessDay, startOfBusinessDay } from '../../core/time/index.js';
import type { JobRunOptions } from '../../core/jobs/index.js';
import { forEachResumable, markDone, type ResumableResult } from '../../core/jobs/progress.js';
import { canSeeBranch, type AuthUser } from '../../core/security/types.js';
import { getSetting } from '../settings/index.js';
import { branchCodesOf, getUser, listByRole, type UserView } from '../users/index.js';
import { attendanceEventsOfDay, dutyStateAt, dutyWindows, lastEventGeo, onDutyNow } from '../attendance/index.js';
import { getCustomerRefs, nearestCustomer } from '../customers/index.js';
import { can } from '../rbac/index.js';
import { visitCountsOfDay, visitsOfUserDay } from '../visits/index.js';
import { collectedOfDay, collectionsOfUserDay } from '../collections/index.js';
import { formatBdt } from '../../core/money/index.js';
import type { RequestMeta } from '../../core/http/router.js';
import { issueTrackingToken as issueToken, resolveTrackingToken } from '../auth/index.js';
import { deviceAllowed } from '../devices/index.js';
import { filterPoints, type RawPoint } from './domain/filter.js';
import { detectStops, freshness, segments, summarize, type TrackPoint } from './domain/track.js';
import { checkDate, checkDevice, staffInScope } from './access.js';
import { gaps as trackingGaps, onHeartbeat, onPoints, reportStates, stateBatchSchema, stateEventSchema, storeDayGaps } from './tracking.js';
import { DailySummaryModel, HeartbeatModel, LocationLatestModel, LocationPointModel, StopModel } from './models/location.model.js';

const now = () => ctx().clock.now();
const today = () => businessDate(now());

export const DEFAULT_SAMPLING = { fastSec: 15, slowSec: 45, stillSec: 180, distanceFilterM: 25, maxAccuracyM: 50 };

const pointSchema = z.object({
  t: z.string().datetime({ offset: true }),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  acc: z.number().min(0).max(100_000),
  spd: z.number().min(0).max(1000).optional(),
  hdg: z.number().min(0).max(360).optional(),
  alt: z.number().min(-1000).max(20_000).optional(),
  act: z.enum(['still', 'walking', 'on_bicycle', 'in_vehicle', 'unknown']).optional(),
  bat: z.number().min(0).max(1).optional(),
  chg: z.boolean().optional(),
  mock: z.boolean().optional(),
});
export const ingestSchema = z.object({ deviceId: z.string().min(1).max(100), points: z.array(pointSchema).max(500), states: z.array(stateEventSchema).max(100).optional() });
export { stateBatchSchema };
export { watchdog } from './tracking.js';

type Incoming = RawPoint & { src: z.infer<typeof pointSchema> };


/**
 * FR-LOC-001/003/004: store only points taken on duty (and outside breaks unless the setting allows
 * them). Bad points are reported per index, never stored; the batch itself always answers 200 so the
 * app can drop what was refused and keep going.
 */
/** A rough point (worse than `location.maxAccuracyM`) moves the live marker only when no good point is this recent. */
const ROUGH_AFTER_MS = 5 * 60_000;

export async function ingest(user: AuthUser, input: z.infer<typeof ingestSchema>) {
  checkDevice(user, input.deviceId);
  const branchId = user.branchIds[0] ?? null;
  const sampling = { ...DEFAULT_SAMPLING, ...((await getSetting<Partial<typeof DEFAULT_SAMPLING>>('location.sampling', branchId)) ?? {}) };
  // 1.58.0 (FR-LOC-014): state events may ride along; they get their own per-index result.
  const states = input.states ? { states: await reportStates(user, input.deviceId, input.states) } : {};
  if (!input.points.length) return { accepted: 0, rejected: [], nextSampling: sampling, ...states };

  const points: Incoming[] = input.points.map((p) => ({ t: new Date(p.t), lat: p.lat, lng: p.lng, acc: p.acc, src: p }));
  const times = points.map((p) => p.t.getTime());
  const from = new Date(Math.min(...times));
  const to = new Date(Math.max(...times));
  const windows = await dutyWindows(user.id, from, to);
  const duringBreak = (await getSetting<boolean>('location.trackDuringBreak', branchId)) ?? false;
  const stored = (await LocationPointModel.find({ 'meta.userId': user.id, recordedAt: { $gte: from, $lte: to } }).select({ recordedAt: 1, lat: 1, lng: 1, accuracyM: 1 }).lean()) as LeanDoc[];
  const before = (await LocationPointModel.findOne({ 'meta.userId': user.id, recordedAt: { $lt: from }, lowAccuracy: { $ne: true } }).sort({ recordedAt: -1 }).lean()) as LeanDoc | null;

  const r = filterPoints(points, {
    now: now(),
    maxAccuracyM: (await getSetting<number>('location.maxAccuracyM', branchId)) ?? 50,
    maxSpeedKmh: (await getSetting<number>('location.maxSpeedKmh', branchId)) ?? 120,
    futureToleranceMs: 120_000,
    onDuty: (at) => {
      const s = dutyStateAt(windows, at);
      return s === 'on_duty' || (s === 'on_break' && duringBreak);
    },
    known: stored.map((s) => ({ t: s.recordedAt as Date, lat: s.lat as number, lng: s.lng as number, acc: s.accuracyM as number })),
    previous: before ? { t: before.recordedAt, lat: before.lat, lng: before.lng, acc: before.accuracyM } : null,
  });

  if (r.accepted.length) {
    const receivedAt = now();
    await LocationPointModel.insertMany(
      r.accepted.map((p) => ({
        recordedAt: p.t,
        meta: { userId: user.id, branchId, deviceId: input.deviceId },
        lat: p.lat,
        lng: p.lng,
        accuracyM: p.acc,
        speedMps: p.src.spd ?? null,
        headingDeg: p.src.hdg ?? null,
        altitudeM: p.src.alt ?? null,
        activity: p.src.act ?? 'unknown',
        battery: p.src.bat ?? null,
        charging: p.src.chg ?? null,
        mock: p.src.mock ?? false,
        ...(r.lowAccuracy.has(p) ? { lowAccuracy: true } : {}),
        receivedAt,
      })),
    );
    // The marker shows the newest point; a rough one only replaces a good one older than ROUGH_AFTER_MS (ADR-041).
    const newest = r.accepted[r.accepted.length - 1]!;
    const good = [...r.accepted].reverse().find((p) => !r.lowAccuracy.has(p));
    const pick = good && newest.t.getTime() - good.t.getTime() <= ROUGH_AFTER_MS ? good : newest;
    const rough = r.lowAccuracy.has(pick);
    const ahead = rough
      ? [{ recordedAt: null }, { recordedAt: { $lt: pick.t }, lowAccuracy: true }, { recordedAt: { $lt: new Date(pick.t.getTime() - ROUGH_AFTER_MS) } }]
      : [{ recordedAt: null }, { recordedAt: { $lt: pick.t } }];
    // Only move the marker forward: a late upload of old points must not rewind it.
    await LocationLatestModel.updateOne(
      { _id: user.id, $or: ahead },
      { $set: { branchId, point: { type: 'Point', coordinates: [pick.lng, pick.lat] }, accuracyM: pick.acc, lowAccuracy: rough, recordedAt: pick.t, activity: pick.src.act ?? 'unknown', mock: pick.src.mock ?? false, ...(pick.src.bat !== undefined ? { battery: pick.src.bat } : {}) } },
      { upsert: true },
    ).catch((e: { code?: number }) => {
      if (e.code !== 11000) throw e; // upsert raced with a newer point already stored
    });
    const mockDays = new Set(r.accepted.filter((p) => p.src.mock).map((p) => businessDate(p.t)));
    for (const d of mockDays) await ctx().bus.emit('location.mock_detected', { userId: user.id, branchId, businessDate: d });
    // FR-LOC-017: points resumed → GPS-off / tracking-lost incidents that began before them are over.
    await onPoints(user.id, new Date(Math.max(...r.accepted.map((p) => p.t.getTime()))));
  }
  return { accepted: r.accepted.length, rejected: withRetryHint(r.rejected, points, windows), nextSampling: sampling, ...states };
}

/**
 * 1.96.0: an OFF_DUTY point of a day (today or yesterday) with no work-in stored yet gets `retry: true` — the phone's
 * tracking service often uploads before the app has synced the work-in. The app keeps such points and sends them
 * again after its attendance sync; any other refusal is final. The reason stays OFF_DUTY so strict clients still parse it.
 */
function withRetryHint<R extends { index: number; reason: string }>(rejected: R[], points: Incoming[], windows: { duty: { start: Date }[] }): (R & { retry?: true })[] {
  const today = businessDate(now());
  const worked = new Set(windows.duty.map((d) => businessDate(d.start)));
  return rejected.map((x) => {
    if (x.reason !== 'OFF_DUTY') return x;
    const day = businessDate(points[x.index]!.t);
    return day >= addDays(today, -1) && !worked.has(day) ? { ...x, retry: true as const } : x;
  });
}

/** POST /location/state (1.58.0, FR-LOC-014). */
export async function state(user: AuthUser, input: z.infer<typeof stateBatchSchema>) {
  checkDevice(user, input.deviceId);
  return reportStates(user, input.deviceId, input.events);
}

// ---------------- tracking token (FR-LOC-013, ADR-067) ----------------

/**
 * The staff app's native service uploads points after the app is closed, when nobody refreshes the access token. It
 * gets this token instead of the refresh token, so the two sides never race on refresh rotation (ADR-067).
 * The route's permission (attendance.record) is the same one that lets the user post points.
 */
export async function issueTrackingToken(user: AuthUser, meta: RequestMeta) {
  const hours = Math.min(168, Math.max(1, (await getSetting<number>('location.trackingTokenTtlHours', user.branchIds[0] ?? null)) ?? 24));
  return issueToken(user, hours, meta);
}

/** `trackingAuth` of POST /location/points: token, session and user (auth), then the device must still be approved. */
export async function trackingUser(token: string): Promise<AuthUser> {
  const user = await resolveTrackingToken(token);
  if (!user.deviceId || !(await deviceAllowed(user.id, user.deviceId))) throw new AppError('UNAUTHENTICATED', { reason: 'TRACKING_TOKEN_INVALID' });
  return user;
}

export const heartbeatSchema = z.object({
  battery: z.number().min(0).max(1).optional(),
  charging: z.boolean().optional(),
  gpsEnabled: z.boolean().optional(),
  permission: z.enum(['always', 'while_in_use', 'denied']).optional(),
  bgRestricted: z.boolean().optional(),
  appVersion: z.string().max(30).optional(),
  pendingPoints: z.number().int().min(0).max(1_000_000).optional(),
  pendingMutations: z.number().int().min(0).max(1_000_000).optional(),
  trackingProvider: z.enum(['free', 'paid']).optional(),
  trackingProviderFallback: z.boolean().optional(),
});

/** FR-LOC-010: device state without a position. */
export async function heartbeat(user: AuthUser, input: z.infer<typeof heartbeatSchema>): Promise<void> {
  const at = now();
  await HeartbeatModel.create({ userId: user.id, at, ...input });
  const set: Record<string, unknown> = { heartbeatAt: at, branchId: user.branchIds[0] ?? null };
  for (const k of ['battery', 'gpsEnabled', 'permission', 'bgRestricted', 'appVersion', 'trackingProvider', 'trackingProviderFallback'] as const) if (input[k] !== undefined) set[k] = input[k];
  await LocationLatestModel.updateOne({ _id: user.id }, { $set: set }, { upsert: true });
  // 1.58.0: gps / permission / background restriction also move the "off since" markers (FR-LOC-015).
  await onHeartbeat(user.id, user.branchIds[0] ?? null, at, input);
}

/**
 * FR-LOC-006: one marker per staff member who is on duty now. The position is the newest point of today; before the
 * first point arrives it is where they started work (`source: attendance`, ADR-041), so a staff member on duty is
 * never missing from the map just because the phone has not sent a point yet.
 */
export async function latest(user: AuthUser, branchId?: string) {
  if (branchId && !canSeeBranch(user, branchId)) return [];
  const onDuty = await onDutyNow(user, branchId);
  if (!onDuty.size) return [];
  const dayStart = startOfBusinessDay(today());
  const all = (await LocationLatestModel.find({ _id: { $in: [...onDuty.keys()] } }).lean()) as LooseObject[];
  const byId = new Map(all.map((r) => [r._id as string, r]));
  const tracked = new Set(all.filter((r) => r.recordedAt && (r.recordedAt as Date) >= dayStart).map((r) => r._id as string));
  const startGeo = await lastEventGeo([...onDuty.keys()].filter((id) => !tracked.has(id)), today());
  const maxAcc = (await getSetting<number>('location.maxAccuracyM', branchId ?? null)) ?? 50;
  const at = now().getTime();
  const ids = [...onDuty.keys()].filter((id) => tracked.has(id) || startGeo.has(id));
  // Today's activity on the marker, each part only for callers who may see that data anyway.
  const visits = (await can(user, 'visit.view')) ? await visitCountsOfDay(ids, today()) : null;
  const collected = (await can(user, 'collection.view')) ? await collectedOfDay(ids, today()) : null;
  const codes = await branchCodesOf(ids);
  return ids.map((id) => {
    const d = onDuty.get(id)!;
    const r = byId.get(id) ?? {};
    const g = tracked.has(id) ? null : startGeo.get(id)!;
    const pos = g
      ? { lat: g.lat, lng: g.lng, accuracyM: g.accuracyM, recordedAt: g.at, mock: g.mock, lowAccuracy: g.accuracyM > maxAcc }
      : { lat: r.point.coordinates[1] as number, lng: r.point.coordinates[0] as number, accuracyM: r.accuracyM as number, recordedAt: r.recordedAt as Date, mock: !!r.mock, lowAccuracy: !!r.lowAccuracy };
    return {
      userId: id,
      name: d.name,
      // 1.61.0 (FR-USER-004): shown as "Karim · B-03".
      branchCode: codes.get(id) ?? null,
      lat: pos.lat,
      lng: pos.lng,
      accuracyM: pos.accuracyM,
      recordedAt: pos.recordedAt.toISOString(),
      freshness: freshness(at - pos.recordedAt.getTime()),
      source: g ? 'attendance' : 'track',
      lowAccuracy: pos.lowAccuracy,
      ...(r.battery !== null && r.battery !== undefined ? { battery: r.battery as number } : {}),
      onBreak: d.onBreak,
      mock: pos.mock,
      activity: g ? 'unknown' : ((r.activity as string) ?? 'unknown'),
      ...(visits ? { todayVisits: visits.get(id) ?? 0 } : {}),
      ...(collected ? { todayCollectedPoisha: collected.get(id) ?? 0 } : {}),
      ...(r.trackingProvider ? { trackingProvider: r.trackingProvider as string } : {}),
      ...(r.trackingProviderFallback !== null && r.trackingProviderFallback !== undefined ? { trackingProviderFallback: r.trackingProviderFallback as boolean } : {}),
    };
  });
}

// ---------------- history, stops, summary (FR-LOC-007/008/012) ----------------

async function trackOf(userId: string, date: string): Promise<TrackPoint[]> {
  // Rough points (ADR-041) are for the live marker only: they would draw zig-zags and false distance on the route.
  const rows = (await LocationPointModel.find({ 'meta.userId': userId, recordedAt: { $gte: startOfBusinessDay(date), $lte: endOfBusinessDay(date) }, lowAccuracy: { $ne: true } }).sort({ recordedAt: 1 }).lean()) as LeanDoc[];
  return rows.map((r) => ({ t: r.recordedAt as Date, lat: r.lat as number, lng: r.lng as number, mock: !!r.mock }));
}

interface StopView {
  start: string;
  end: string;
  dwellMin: number;
  lat: number;
  lng: number;
  customerId: string | null;
  customerName: string | null;
  distanceToPinM: number | null;
  visitId: string | null;
}

const VISIT_SLACK_MS = 5 * 60_000;

async function analyse(u: UserView, date: string) {
  const branchId = u.branchIds[0] ?? null;
  const radiusM = (await getSetting<number>('stops.radiusM', branchId)) ?? 60;
  const minDwell = (await getSetting<number>('stops.minDwellMin', branchId)) ?? 5;
  const gapMin = (await getSetting<number>('location.gapMin', branchId)) ?? 10;
  const track = await trackOf(u.id, date);
  // 1.96.0: fake-GPS points stay on the drawn route (flagged) but are not travel: they are left out of the distance,
  // the moving time and the stops. Before, a mock app inflated the kilometres and could invent customer stops.
  const real = track.filter((p) => !p.mock);
  const visits = track.length ? await visitsOfUserDay(u.id, date) : [];
  const stops: (StopView & { pointsCount: number })[] = [];
  for (const s of detectStops(real, radiusM, minDwell)) {
    const c = branchId ? await nearestCustomer(branchId, s, radiusM) : null;
    // A customer stop is "explained" by a visit to that customer recorded during the stop (5 min either side).
    const v = c ? visits.find((x) => x.customerId === c.id && x.checkInAt.getTime() >= s.start.getTime() - VISIT_SLACK_MS && x.checkInAt.getTime() <= s.end.getTime() + VISIT_SLACK_MS) : undefined;
    stops.push({ start: s.start.toISOString(), end: s.end.toISOString(), dwellMin: s.dwellMin, lat: s.lat, lng: s.lng, customerId: c?.id ?? null, customerName: c ? c.name.bn || c.name.en : null, distanceToPinM: c?.distanceM ?? null, visitId: v?.id ?? null, pointsCount: s.pointsCount });
  }
  return { track, stops, gapMin, summary: { ...summarize(real, stops, gapMin), mockPoints: track.length - real.length } };
}

const stopOut = (s: StopView): StopView => ({ start: s.start, end: s.end, dwellMin: s.dwellMin, lat: s.lat, lng: s.lng, customerId: s.customerId, customerName: s.customerName, distanceToPinM: s.distanceToPinM, visitId: s.visitId });

/** Stored results for days whose raw points have aged out (stops 12 months, summaries 24 months). */
async function stored(userId: string, date: string) {
  const stops = (await StopModel.find({ userId, businessDate: date }).sort({ start: 1 }).lean()) as LeanDoc[];
  const sum = (await DailySummaryModel.findOne({ userId, businessDate: date }).lean()) as LeanDoc | null;
  return {
    stops: stops.map((s) => stopOut({ start: (s.start as Date).toISOString(), end: (s.end as Date).toISOString(), dwellMin: s.dwellMin, lat: s.lat, lng: s.lng, customerId: s.customerId ?? null, customerName: s.customerName ?? null, distanceToPinM: s.distanceToPinM ?? null, visitId: s.visitId ?? null })),
    summary: sum ? { distanceKm: sum.distanceKm, movingMin: sum.movingMin, stoppedMin: sum.stoppedMin, stopsCount: sum.stopsCount, customerStops: sum.customerStops, gapsMin: sum.gapsMin, mockPoints: sum.mockPoints } : null,
  };
}

/** Visits and collections of the day as timeline items for the map (FR-LOC-007), limited to what the caller may view. */
async function dayEvents(user: AuthUser, u: UserView, date: string) {
  const visits = (await can(user, 'visit.view')) ? await visitsOfUserDay(u.id, date) : [];
  const collections = (await can(user, 'collection.view')) ? await collectionsOfUserDay(u.id, date) : [];
  const refs = await getCustomerRefs([...visits.map((v) => v.customerId), ...collections.map((c) => c.customerId)]);
  const actor = { id: u.id, name: u.name.en || u.name.bn };
  const who = (id: string, l: 'bn' | 'en') => {
    const n = refs.get(id)?.name;
    return n ? (l === 'bn' ? n.bn || n.en : n.en || n.bn) : '';
  };
  const items = [
    ...visits.map((v) => ({ kind: 'visit', at: v.checkInAt, actor, summary: { bn: `ভিজিট: ${who(v.customerId, 'bn')}`, en: `Visit: ${who(v.customerId, 'en')}` }, refId: v.id, data: { customerId: v.customerId, outcome: v.outcome, lat: v.lat, lng: v.lng } })),
    ...collections.map((c) => ({ kind: 'collection', at: c.recordedAt, actor, summary: { bn: `আদায় ${formatBdt(c.amountPoisha, 'bn')}: ${who(c.customerId, 'bn')}`, en: `Collected ${formatBdt(c.amountPoisha)}: ${who(c.customerId, 'en')}` }, refId: c.id, data: { customerId: c.customerId, amountPoisha: c.amountPoisha, method: c.method, receiptNo: c.receiptNo, lat: c.lat, lng: c.lng } })),
  ];
  return items.sort((a, b) => a.at.getTime() - b.at.getTime()).map((i) => ({ ...i, at: i.at.toISOString() }));
}

export async function history(user: AuthUser, q: { userId: string; date: string; simplify: number }) {
  checkDate(q.date);
  const u = await staffInScope(user, q.userId);
  const a = await analyse(u, q.date);
  const events = await dayEvents(user, u, q.date);
  if (!a.track.length) {
    const old = await stored(u.id, q.date);
    return { polyline: '', segments: [], stops: old.stops, events, summary: old.summary ?? a.summary };
  }
  return {
    polyline: encodePolyline(simplify(a.track, q.simplify)),
    segments: segments(a.track, a.gapMin).map((s) => ({ from: s.from.toISOString(), to: s.to.toISOString(), kind: s.kind })),
    stops: a.stops.map(stopOut),
    events,
    summary: a.summary,
  };
}

const ATTENDANCE_LABEL: Record<string, { bn: string; en: string }> = {
  work_in: { bn: 'কাজ শুরু', en: 'Work in' },
  work_out: { bn: 'কাজ শেষ', en: 'Work out' },
  break_start: { bn: 'বিরতি শুরু', en: 'Break start' },
  break_end: { bn: 'বিরতি শেষ', en: 'Break end' },
};

/**
 * GET /staff/{id}/day (1.101.0, FR-LOC-020, admin-web request): one person's day as one ordered list, from what the
 * separate reads already give: attendance punches (with attendance.view), visits and collections (with their view
 * permissions), stops, and GPS-off / silent gaps. Nothing new is computed; each item says where it came from.
 */
export async function dayTimeline(user: AuthUser, q: { userId: string; date: string }) {
  const h = await history(user, { ...q, simplify: 10 }); // scope check (404) and date check happen here
  const g = await trackingGaps(user, q);
  const punches = (await can(user, 'attendance.view')) ? await attendanceEventsOfDay(user, q) : [];
  const mins = (m: number) => ({ bn: `${m} মিনিট`, en: `${m} min` });
  const items = [
    ...punches
      .filter((e) => !e.replaced)
      .map((e) => ({ kind: 'attendance', at: e.at, end: null, summary: ATTENDANCE_LABEL[e.type] ?? { bn: e.type, en: e.type }, refId: e.id, data: { type: e.type, hasLocation: !!e.geo, selfieState: e.selfieState, source: e.source } })),
    ...h.events.map((e) => ({ kind: e.kind, at: e.at, end: null, summary: e.summary, refId: e.refId as string | null, data: e.data as Record<string, unknown> })),
    ...h.stops.map((s) => ({
      kind: 'stop',
      at: s.start,
      end: s.end,
      summary: s.customerName ? { bn: `থেমেছিল ${mins(s.dwellMin).bn}: ${s.customerName}`, en: `Stopped ${mins(s.dwellMin).en}: ${s.customerName}` } : { bn: `থেমেছিল ${mins(s.dwellMin).bn}`, en: `Stopped ${mins(s.dwellMin).en}` },
      refId: null,
      data: { dwellMin: s.dwellMin, lat: s.lat, lng: s.lng, customerId: s.customerId, distanceToPinM: s.distanceToPinM },
    })),
    ...g.intervals.map((i) => ({
      kind: i.kind === 'gps_off' ? 'gps_off' : 'silent',
      at: i.from,
      end: i.to,
      summary: i.kind === 'gps_off' ? { bn: `জিপিএস বন্ধ ${mins(i.minutes).bn}`, en: `GPS off ${mins(i.minutes).en}` } : { bn: `কোনো সংকেত নেই ${mins(i.minutes).bn}`, en: `No signal ${mins(i.minutes).en}` },
      refId: null,
      data: { minutes: i.minutes, open: i.open, reason: i.reason },
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return { userId: q.userId, date: q.date, summary: h.summary, gpsOffMin: g.gpsOffMin, silentMin: g.silentMin, items };
}

export async function stops(user: AuthUser, q: { userId: string; date: string }) {
  checkDate(q.date);
  const u = await staffInScope(user, q.userId);
  const a = await analyse(u, q.date);
  return a.track.length ? a.stops.map(stopOut) : (await stored(u.id, q.date)).stops;
}

// ---------------- jobs ----------------

/** Nightly: keep yesterday's stops and summary beyond the raw-point retention, and apply the retention setting. */
async function summarizeUser(u: UserView, date: string): Promise<boolean> {
  const a = await analyse(u, date);
  if (!a.track.length) return false;
  const branchId = u.branchIds[0] ?? null;
  await StopModel.deleteMany({ userId: u.id, businessDate: date });
  if (a.stops.length) await StopModel.insertMany(a.stops.map((s) => ({ userId: u.id, branchId, businessDate: date, start: new Date(s.start), end: new Date(s.end), dwellMin: s.dwellMin, lat: s.lat, lng: s.lng, customerId: s.customerId, customerName: s.customerName, distanceToPinM: s.distanceToPinM, visitId: s.visitId, pointsCount: s.pointsCount })));
  await DailySummaryModel.updateOne({ userId: u.id, businessDate: date }, { $set: { ...a.summary, branchId, day: startOfBusinessDay(date), firstPointAt: a.track[0]!.t, lastPointAt: a.track[a.track.length - 1]!.t } }, { upsert: true });
  return true;
}

export async function summarizeDay(date = addDays(today(), -1)): Promise<number> {
  let n = 0;
  for (const u of await listByRole(['field_staff'])) if (await summarizeUser(u, date)) n++;
  await storeDayGaps(date); // 1.58.0 (FR-LOC-016)
  await applyRetention();
  return n;
}

export const SUMMARIZE_JOB = 'location.summarize';

/**
 * C3: the nightly job. Runs every 5 minutes in its window and continues from the last staff member it finished, so a
 * cron call stopped at 60 s does not start the day again; once the day is done the later calls do nothing.
 */
export async function summarizeNightly(opts: JobRunOptions = {}): Promise<ResumableResult> {
  const date = addDays(today(), -1);
  const r = await forEachResumable(SUMMARIZE_JOB, date, await listByRole(['field_staff']), async (u) => void (await summarizeUser(u, date)), opts);
  if (r !== 'finished') return r;
  await storeDayGaps(date);
  await applyRetention();
  await markDone(SUMMARIZE_JOB, date);
  return r;
}

/** FR-LOC-009: raw points expire after `location.retentionDays` (time-series TTL, changed with collMod). */
export async function applyRetention(): Promise<void> {
  const days = Math.min(730, Math.max(7, (await getSetting<number>('location.retentionDays')) ?? 90));
  await db().command({ collMod: 'location_points', expireAfterSeconds: days * 86_400 });
}

/**
 * Distance and time in the field per staff member (FR-LOC-012, FR-REP-001). Closed days come from the
 * stored summaries; today has none yet, so it is analysed live.
 */
export async function fieldStatsByUser(userIds: string[], from: string, to: string) {
  const out = new Map<string, { distanceKm: number; fieldMin: number }>();
  const add = (id: string, km: number, min: number) => {
    const d = out.get(id) ?? { distanceKm: 0, fieldMin: 0 };
    d.distanceKm = Math.round((d.distanceKm + km) * 100) / 100;
    d.fieldMin += min;
    out.set(id, d);
  };
  const t = today();
  const rows = (await DailySummaryModel.find({ userId: { $in: userIds }, businessDate: { $gte: from, $lte: to, $ne: t } }).lean()) as LeanDoc[];
  for (const r of rows) add(r.userId, r.distanceKm, r.movingMin + r.stoppedMin);
  if (from <= t && t <= to)
    for (const id of userIds) {
      const u = await getUser(id);
      if (!u) continue;
      const a = await analyse(u, t);
      if (a.track.length) add(id, a.summary.distanceKm, a.summary.movingMin + a.summary.stoppedMin);
    }
  return out;
}

/**
 * FR-ATT-016 (1.57.0): the phone state from the latest location heartbeat (FR-LOC-010), for the device health of a
 * staff member. null when no heartbeat was ever received.
 */
export async function heartbeatStateOf(userId: string): Promise<{ heartbeatAt: Date; gpsEnabled: boolean | null; permission: 'always' | 'while_in_use' | 'denied' | null; appVersion: string | null } | null> {
  const l = (await LocationLatestModel.findById(userId).lean()) as LooseObject | null;
  if (!l?.heartbeatAt) return null;
  return { heartbeatAt: l.heartbeatAt as Date, gpsEnabled: (l.gpsEnabled ?? null) as boolean | null, permission: (l.permission ?? null) as 'always' | 'while_in_use' | 'denied' | null, appVersion: (l.appVersion ?? null) as string | null };
}
