import { createHash, randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import { raise, resolveByKey } from './inbox.js';
import { authenticate, roleOf, type MfActor } from './auth.js';
import { iso } from './loan-view.js';
import { MfAttEvent, MfBranch, MfCollection, MfCustomer, MfLocPoint, MfSession, MfVisit, MfTrackBeat, MfTrackIncident, MfTrackState, MfTrackToken, MfUser } from './models.js';
import { hasAllBranches } from './rbac.js';
import { settingValue } from './settings.js';

/** FR-MF-170..174. Location is stored only while the user is on duty (work-in … work-out; breaks excluded unless `trackDuringBreak`). */
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const TOKEN_TTL_MS = 24 * 3600_000;

/** A 24 h, points-only token bound to user, device and session; every call rotates (the previous one stops at once). */
export async function issueTrackingToken(actor: MfActor) {
  const now = ctx().clock.now();
  await MfTrackToken().updateMany({ userId: actor.id, deviceId: actor.deviceId, revokedAt: null }, { $set: { revokedAt: now } });
  const token = `trk_${randomBytes(24).toString('hex')}`;
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS);
  await MfTrackToken().create({ userId: actor.id, sessionId: actor.sessionId, deviceId: actor.deviceId, hash: sha(token), expiresAt, createdAt: now });
  return { token, expiresAt: expiresAt.toISOString() };
}
/** Logout / session end revokes every tracking token of that session (FR-MF-171). */
export async function revokeTrackingTokens(sessionId: string) {
  await MfTrackToken().updateMany({ sessionId, revokedAt: null }, { $set: { revokedAt: ctx().clock.now() } });
}

/** `Authorization: Tracking <token>` (the native service, app closed) or the normal Bearer token. */
export async function authenticateTracking(req: FastifyRequest): Promise<MfActor> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Tracking ')) return authenticate(req);
  const t = await MfTrackToken().findOne({ hash: sha(h.slice(9)) }).lean();
  const now = ctx().clock.now();
  if (!t || t.revokedAt || (t.expiresAt as Date) <= now) throw new AppError('UNAUTHENTICATED');
  const s = await MfSession().findById(t.sessionId).lean();
  const u = await MfUser().findById(t.userId).lean();
  if (!s || s.revokedAt || !u || !u.active) throw new AppError('UNAUTHENTICATED');
  const actor: MfActor = {
    id: String(u._id), role: roleOf(u.role as string), branchIds: (u.branchIds ?? []) as string[], samityIds: ((u.samityIds ?? []) as string[]), name: { bn: u.name?.bn ?? undefined, en: u.name?.en ?? undefined }, employeeCode: u.employeeCode ?? '',
    sessionId: String(s._id), deviceId: s.deviceId ?? null, mustChangePassword: false, locale: u.locale === 'en' ? 'en' : 'bn', linkedFosUserId: u.linkedFosUserId ?? null,
  };
  req.mfActor = actor;
  return actor;
}

/** On duty at [at]: the last attendance event of that business day up to [at] is work_in or break_end (or break_start when breaks are tracked). */
export async function onDutyAt(userId: string, branchId: string, at: Date): Promise<boolean> {
  const evs = await MfAttEvent().find({ userId, businessDate: businessDate(at), at: { $lte: at } }).sort({ at: 1 }).lean();
  const last = evs[evs.length - 1]?.type as string | undefined;
  if (last === 'work_in' || last === 'break_end') return true;
  if (last === 'break_start') return !!(await settingValue<boolean>('mf.location.trackDuringBreak', branchId));
  return false;
}

interface PointIn { t: string; lat: number; lng: number; acc: number; mock: boolean; bat?: number; chg?: boolean; spd?: number; hdg?: number; act?: string }
export async function ingest(actor: MfActor, b: { deviceId: string; points: PointIn[]; states?: Record<string, unknown>[] }) {
  if (b.points.length > 500) throw bad('points', 'at most 500 per call');
  const branchId = actor.branchIds[0] ?? '';
  const now = ctx().clock.now();
  const rows = [];
  let rejected = 0;
  for (const p of b.points) {
    const t = new Date(p.t);
    if (Number.isNaN(t.getTime()) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) { rejected += 1; continue; }
    if (!(await onDutyAt(actor.id, branchId, t))) { rejected += 1; continue; }
    rows.push({ userId: actor.id, branchId, deviceId: b.deviceId, t, lat: p.lat, lng: p.lng, acc: p.acc, mock: p.mock, bat: p.bat, chg: p.chg, spd: p.spd, hdg: p.hdg, act: p.act, createdAt: now });
  }
  // nothing before work-in or after work-out is ever stored (FR-MF-170)
  if (!rows.length && b.points.length) throw new AppError('BUSINESS_RULE', { reason: 'OFF_DUTY' });
  if (rows.length) await MfLocPoint().insertMany(rows);
  if (b.states?.length) await recordStates(actor, b.deviceId, b.states);
  return { accepted: rows.length, rejected };
}

export async function recordStates(actor: MfActor, deviceId: string, states: Record<string, unknown>[]) {
  const now = ctx().clock.now();
  const docs = states.filter((s) => typeof s.state === 'string' || typeof s.type === 'string').map((s) => ({
    userId: actor.id, branchId: actor.branchIds[0] ?? '', deviceId, at: new Date(String(s.at ?? s.t ?? now.toISOString())), state: String(s.state ?? s.type), details: s, createdAt: now,
  }));
  if (docs.length) await MfTrackState().insertMany(docs);
  return { recorded: docs.length };
}

export async function heartbeat(actor: MfActor, data: Record<string, unknown>) {
  await MfTrackBeat().updateOne({ userId: actor.id }, { $set: { branchId: actor.branchIds[0] ?? '', deviceId: actor.deviceId, at: ctx().clock.now(), data } }, { upsert: true });
}

const scopeUsers = async (a: MfActor, branchId?: string) => {
  const f: Record<string, unknown> = { active: true };
  if (!hasAllBranches(a.role)) f.branchIds = { $in: a.branchIds };
  if (branchId) f.branchIds = branchId;
  return MfUser().find(f).lean();
};

/** Latest point of every user who is on duty now (FR-MF-174). */
const FRESH_MS = 5 * 60_000;
const LOST_MS = 30 * 60_000;
/** What the live map needs about each person on duty: where, how old, battery, break, mock, and the day so far (same fields as Howlader's board). */
export async function latest(actor: MfActor, branchId?: string) {
  const now = ctx().clock.now();
  const today = businessDate(now);
  const branches = new Map((await MfBranch().find({}, { code: 1 }).lean()).map((x) => [String(x._id), x.code as string]));
  const items = [];
  for (const u of await scopeUsers(actor, branchId)) {
    const uid = String(u._id);
    const b = (u.branchIds ?? [])[0] ?? '';
    if (!(await onDutyAt(uid, b, now))) continue;
    const p = await MfLocPoint().findOne({ userId: uid }).sort({ t: -1 }).lean();
    const beat = await MfTrackBeat().findOne({ userId: uid }).lean();
    const lastEv = await MfAttEvent().findOne({ userId: uid, businessDate: today }).sort({ at: -1 }).lean();
    const [todayVisits, cols] = await Promise.all([
      MfVisit().countDocuments({ userId: uid, businessDate: today }),
      MfCollection().aggregate([{ $match: { collectorId: uid, businessDate: today, counted: true } }, { $group: { _id: null, sum: { $sum: '$amountPoisha' } } }]),
    ]);
    const age = p ? now.getTime() - (p.t as Date).getTime() : null;
    items.push({
      userId: uid, name: { bn: u.name?.bn ?? '', ...(u.name?.en ? { en: u.name.en } : {}) }, employeeCode: u.employeeCode ?? '', branchCode: branches.get(b) ?? null,
      ...(p
        ? { lat: p.lat, lng: p.lng, accuracyM: p.acc, at: iso(p.t), recordedAt: iso(p.t), ageSec: Math.round((age as number) / 1000), freshness: (age as number) <= FRESH_MS ? 'fresh' : (age as number) <= LOST_MS ? 'stale' : 'lost', mock: !!p.mock, activity: p.act ?? 'unknown', battery: p.bat ?? (beat?.data as { bat?: number } | undefined)?.bat ?? null }
        : { at: null, freshness: 'lost', mock: false, battery: null }),
      onBreak: lastEv?.type === 'break_start', todayVisits, todayCollectedPoisha: (cols[0]?.sum as number | undefined) ?? 0,
    });
  }
  return { items };
}

export async function route(actor: MfActor, q: { userId?: string; date?: string }) {
  const userId = q.userId ?? actor.id;
  if (userId !== actor.id) {
    const u = await MfUser().findById(userId).lean();
    if (!u || !(hasAllBranches(actor.role) || (u.branchIds ?? []).some((x: string) => actor.branchIds.includes(x)))) throw new AppError('NOT_FOUND');
  }
  const date = q.date ?? businessDate(ctx().clock.now());
  const from = new Date(`${date}T00:00:00+06:00`), to = new Date(from.getTime() + 86400_000);
  const pts = await MfLocPoint().find({ userId, t: { $gte: from, $lt: to } }).sort({ t: 1 }).limit(5000).lean();
  return { userId, date, points: pts.map((p) => ({ t: iso(p.t), lat: p.lat, lng: p.lng, acc: p.acc })) };
}

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;
const dist = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const STOP_RADIUS_M = 40;
const STOP_MIN_MS = 5 * 60_000;

/** One staff member's day: a track thinned for the map, where they stopped (with the member there, if any), gaps and a summary (FR-MF-171). */
export async function history(actor: MfActor, q: { userId?: string; date?: string }) {
  const r = await route(actor, q);
  const pts = r.points.map((p) => ({ t: new Date(p.t as string), lat: p.lat as number, lng: p.lng as number }));
  let distanceM = 0;
  for (let i = 1; i < pts.length; i++) distanceM += dist(pts[i - 1]!, pts[i]!);
  // stops: a run of points inside STOP_RADIUS_M of the run's first point lasting STOP_MIN_MS or more
  const stops: { start: string; end: string; dwellMin: number; lat: number; lng: number; customerId: string | null; customerName: string | null; distanceToPinM: number | null }[] = [];
  let i = 0;
  while (i < pts.length) {
    let j = i;
    while (j + 1 < pts.length && dist(pts[i]!, pts[j + 1]!) <= STOP_RADIUS_M) j++;
    const span = pts[j]!.t.getTime() - pts[i]!.t.getTime();
    if (j > i && span >= STOP_MIN_MS) {
      const run = pts.slice(i, j + 1);
      const lat = run.reduce((s, x) => s + x.lat, 0) / run.length, lng = run.reduce((s, x) => s + x.lng, 0) / run.length;
      let near: { id: string; name: string; d: number } | null = null;
      try {
        const c = await MfCustomer().findOne({ location: { $near: { $geometry: { type: 'Point', coordinates: [lng, lat] }, $maxDistance: 60 } } }).lean();
        if (c) near = { id: String(c._id), name: ((c.name as { bn?: string } | undefined)?.bn ?? ''), d: Math.round(dist({ lat, lng }, { lat: c.location.coordinates[1], lng: c.location.coordinates[0] })) };
      } catch { /* no geo index in this environment: the stop simply has no member */ }
      stops.push({ start: pts[i]!.t.toISOString(), end: pts[j]!.t.toISOString(), dwellMin: Math.round(span / 60_000), lat, lng, customerId: near?.id ?? null, customerName: near?.name ?? null, distanceToPinM: near?.d ?? null });
      i = j + 1;
    } else i++;
  }
  const g = await gaps(actor, q);
  const track = pts.filter((_, k) => k % Math.max(1, Math.ceil(pts.length / 800)) === 0 || k === pts.length - 1).map((p) => ({ t: p.t.toISOString(), lat: p.lat, lng: p.lng }));
  // the day as moving spans and silent gaps, for the time bar
  const segments: { from: string; to: string; kind: 'moving' | 'gap' }[] = [];
  const limitMs = ((await settingValue<number>('mf.tracking.silentAlertMin', actor.branchIds[0] ?? null)) ?? 15) * 60_000;
  for (let k = 1; k < pts.length; k++) {
    const kind = pts[k]!.t.getTime() - pts[k - 1]!.t.getTime() > limitMs ? 'gap' : 'moving';
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) last.to = pts[k]!.t.toISOString();
    else segments.push({ from: pts[k - 1]!.t.toISOString(), to: pts[k]!.t.toISOString(), kind });
  }
  // visits and collections of the day, with where they were made
  const dayFilter = { businessDate: r.date };
  const [visits, cols] = await Promise.all([MfVisit().find({ userId: r.userId, ...dayFilter }).lean(), MfCollection().find({ collectorId: r.userId, ...dayFilter, status: { $ne: 'void' } }).lean()]);
  const names = new Map((await MfCustomer().find({ _id: { $in: [...visits, ...cols].map((x) => x.customerId as string) } }, { name: 1 }).lean()).map((c) => [String(c._id), (c.name as { bn?: string } | undefined)?.bn ?? '']));
  const events = [
    ...visits.map((v) => ({ kind: 'visit', at: iso(v.checkInAt), summary: { bn: `ভিজিট: ${names.get(v.customerId as string) ?? ''}`, en: `Visit: ${names.get(v.customerId as string) ?? ''}` }, data: { customerId: v.customerId, lat: v.geo?.lat ?? null, lng: v.geo?.lng ?? null } })),
    ...cols.map((c) => ({ kind: 'collection', at: iso(c.recordedAt), summary: { bn: `আদায়: ${names.get(c.customerId as string) ?? ''}`, en: `Collection: ${names.get(c.customerId as string) ?? ''}` }, data: { customerId: c.customerId, lat: c.geo?.lat ?? null, lng: c.geo?.lng ?? null, amountPoisha: c.amountPoisha, method: c.method, receiptNo: c.receiptNo } })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const stoppedMin = stops.reduce((s, x) => s + x.dwellMin, 0);
  const firstT = pts[0]?.t.getTime(), lastT = pts[pts.length - 1]?.t.getTime();
  const totalMin = firstT && lastT ? Math.round((lastT - firstT) / 60_000) : 0;
  return {
    userId: r.userId, date: r.date, track, stops, gaps: g.gaps, segments, events,
    summary: { distanceKm: Math.round(distanceM / 100) / 10, movingMin: Math.max(0, totalMin - stoppedMin), stoppedMin, stopsCount: stops.length, customerStops: stops.filter((x) => x.customerId).length, gapsMin: g.gaps.reduce((s, x) => s + x.minutes, 0), mockPoints: 0 },
  };
}

/** Silent gaps longer than `mf.tracking.silentAlertMin` while on duty (FR-MF-173). */
export async function gaps(actor: MfActor, q: { userId?: string; date?: string }) {
  const r = await route(actor, q);
  const limit = ((await settingValue<number>('mf.tracking.silentAlertMin', actor.branchIds[0] ?? null)) ?? 15) * 60_000;
  const out: { from: string; to: string; minutes: number }[] = [];
  for (let i = 1; i < r.points.length; i++) {
    const a = new Date(r.points[i - 1]!.t as string).getTime(), b = new Date(r.points[i]!.t as string).getTime();
    if (b - a > limit) out.push({ from: new Date(a).toISOString(), to: new Date(b).toISOString(), minutes: Math.round((b - a) / 60_000) });
  }
  return { userId: r.userId, date: r.date, gaps: out };
}

/** Who is on duty and how healthy their tracking is: `gps_off` and `tracking_lost` incidents (FR-MF-173). */
export async function status(actor: MfActor, branchId?: string) {
  const now = ctx().clock.now();
  const items = [];
  for (const u of await scopeUsers(actor, branchId)) {
    const uid = String(u._id);
    const b = (u.branchIds ?? [])[0] ?? '';
    if (!(await onDutyAt(uid, b, now))) continue;
    const gpsOffMin = (await settingValue<number>('mf.tracking.gpsOffAlertMin', b)) ?? 5;
    const silentMin = (await settingValue<number>('mf.tracking.silentAlertMin', b)) ?? 15;
    const lastPoint = await MfLocPoint().findOne({ userId: uid }).sort({ t: -1 }).lean();
    const lastState = await MfTrackState().findOne({ userId: uid }).sort({ at: -1 }).lean();
    const beat = await MfTrackBeat().findOne({ userId: uid }).lean();
    const signalAt = Math.max(lastPoint ? (lastPoint.t as Date).getTime() : 0, beat ? (beat.at as Date).getTime() : 0);
    const issues: string[] = [];
    if (lastState?.state === 'gps_off' && now.getTime() - (lastState.at as Date).getTime() > gpsOffMin * 60_000) issues.push('gps_off');
    if (now.getTime() - signalAt > silentMin * 60_000) issues.push('tracking_lost');
    items.push({ userId: uid, branchId: b, name: { bn: u.name?.bn ?? '' }, employeeCode: u.employeeCode ?? '', lastPointAt: lastPoint ? iso(lastPoint.t) : null, lastHeartbeatAt: beat ? iso(beat.at) : null, state: lastState?.state ?? 'ok', issues });
  }
  return { at: now.toISOString(), items };
}

/** Watchdog (every 5 min): opens an incident once per user, kind and day, and closes it when the issue is gone; audited. */
export async function watchdog(): Promise<number> {
  const root = { id: 'system', role: 'mf_super_admin', branchIds: [] } as unknown as MfActor;
  const now = ctx().clock.now();
  const date = businessDate(now);
  let opened = 0;
  for (const it of (await status(root)).items) {
    for (const kind of ['gps_off', 'tracking_lost']) {
      const open = await MfTrackIncident().findOne({ userId: it.userId, kind, date, resolvedAt: null });
      const has = it.issues.includes(kind);
      if (has && !open) {
        const u = await MfUser().findById(it.userId).lean();
        await MfTrackIncident().create({ userId: it.userId, branchId: (u?.branchIds ?? [])[0], kind, date, openedAt: now });
        await recordAudit({ actorId: 'system', action: `mf.tracking.${kind}`, entity: 'user', entityId: it.userId, after: { date } });
        await raise({ type: `mf.tracking.${kind}`, severity: 'warning', title: `Tracking ${kind === 'gps_off' ? 'GPS off' : 'signal lost'}`, link: '/mf/live', branchId: (u?.branchIds ?? [])[0], dedupeKey: `track:${it.userId}:${kind}:${date}` });
        opened += 1;
      } else if (!has && open) { open.resolvedAt = now; await open.save(); await resolveByKey(`track:${it.userId}:${kind}:${date}`); }
    }
  }
  return opened;
}
