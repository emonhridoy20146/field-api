import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { businessDate } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { distanceM } from './collections.js';
import { recordMfChange } from './feed.js';
import { iso } from './loan-view.js';
import { MfAttEvent, MfAttOverride, MfBranch, MfHoliday, MfLeave, MfShift, MfUser } from './models.js';
import { hasAllBranches, permissionSet } from './rbac.js';
import { settingValue } from './settings.js';

/** FR-MF-160..166. Events are facts (idempotent by clientId, anomalies flagged, never rejected); a day is derived from them. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const TYPES = ['work_in', 'break_start', 'break_end', 'work_out'] as const;
const inScope = (a: MfActor, branchId: string) => hasAllBranches(a.role) || a.branchIds.includes(branchId);
const DAYNAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const dhakaMin = (d: Date) => Math.floor(((d.getTime() + 6 * 3600_000) % 86400_000) / 60_000);
const hm = (s: string) => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0); };

export interface ShiftRule { start: string; end: string; weeklyOff: string[]; lateGraceMin: number; breakLimitMin: number; shiftId?: string; shiftName?: { bn?: string; en?: string } }
export const WEEK_DAYS = DAYNAMES;
/**
 * The rule of one person's day: their own shift if one is set, else the branch's default shift, else the settings default.
 * Weekly off days: their own list if set (an empty list = works every day), else the branch's, else the settings'.
 * A shift that is switched off is ignored (falls back to the next level).
 */
export async function shiftFor(branchId: string, userId?: string): Promise<ShiftRule> {
  const v = (await settingValue<Partial<ShiftRule>>('mf.attendance.defaultShift', branchId)) ?? {};
  const rule: ShiftRule = { start: v.start ?? '09:00', end: v.end ?? '17:00', weeklyOff: v.weeklyOff ?? ['fri'], lateGraceMin: v.lateGraceMin ?? 15, breakLimitMin: v.breakLimitMin ?? 60 };
  const branch = branchId ? ((await MfBranch().findById(branchId).lean().catch(() => null)) as { defaultShiftId?: string; weeklyOffDays?: string[] } | null) : null;
  const user = userId ? ((await MfUser().findById(userId, { shiftId: 1, weeklyOffDays: 1 }).lean().catch(() => null)) as { shiftId?: string | null; weeklyOffDays?: string[] | null } | null) : null;
  if (Array.isArray(branch?.weeklyOffDays)) rule.weeklyOff = branch!.weeklyOffDays!;
  const shiftId = user?.shiftId || branch?.defaultShiftId;
  const shift = shiftId ? ((await MfShift().findById(shiftId).lean().catch(() => null)) as { active?: boolean; name?: { bn?: string; en?: string }; startTime?: string; endTime?: string; graceMin?: number; breakMin?: number } | null) : null;
  if (shift && shift.active !== false && shift.startTime && shift.endTime) {
    Object.assign(rule, { start: shift.startTime, end: shift.endTime, lateGraceMin: shift.graceMin ?? rule.lateGraceMin, breakLimitMin: shift.breakMin ?? rule.breakLimitMin, shiftId: String(shiftId), shiftName: shift.name });
  }
  if (Array.isArray(user?.weeklyOffDays)) rule.weeklyOff = user!.weeklyOffDays!;
  return rule;
}

export interface EventIn { selfieMediaId?: string; clientId: string; type: string; at: string; deviceTime: string; mock: boolean; geo?: { lat: number; lng: number; accuracyM: number; mock: boolean; at: string; provider?: string }; geoUnavailableReason?: string; selfiePending?: boolean }

export function eventDto(e: MfDoc) {
  return {
    id: String(e._id), userId: e.userId, type: e.type, at: iso(e.at), flags: e.flags ?? [], ...(e.photoMediaId ? { photoMediaId: e.photoMediaId } : {}),
    ...(e.geo?.lat != null ? { geo: { lat: e.geo.lat, lng: e.geo.lng, accuracyM: e.geo.accuracyM, mock: !!e.geo.mock, at: iso(e.geo.at), ...(e.geo.provider ? { provider: e.geo.provider } : {}) } } : {}),
  };
}

async function exempt(userId: string): Promise<boolean> {
  // an exempt user never gives attendance (FR-MF-166): the permission is looked up through the same RBAC as everyone
  const u = await MfUser().findById(userId).lean();
  return !!u && (await permissionSet({ id: userId, role: u.role, branchIds: u.branchIds ?? [] } as unknown as MfActor)).has('mf.attendance.exempt');
}

export async function recordEvent(actor: MfActor, b: EventIn): Promise<{ event: MfDoc; replayed: boolean }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfAttEvent().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.userId !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { event: existing, replayed: true };
  }
  if (!(TYPES as readonly string[]).includes(b.type)) throw bad('type', 'unknown event type');
  if (await exempt(actor.id)) throw new AppError('BUSINESS_RULE', { reason: 'ATTENDANCE_EXEMPT' });
  const at = new Date(b.at), deviceTime = new Date(b.deviceTime);
  if (Number.isNaN(at.getTime()) || Number.isNaN(deviceTime.getTime())) throw bad('at', 'invalid time');
  const now = ctx().clock.now();
  const branchId = actor.branchIds[0] ?? '';
  const date = businessDate(at);
  const flags: string[] = [];
  if (b.mock || b.geo?.mock) flags.push('mock_location');
  if (!b.geo) flags.push('no_location');
  if (Math.abs(at.getTime() - deviceTime.getTime()) > 5 * 60_000) flags.push('clock_skew');
  // state machine in `at` order (FR-MF-161): a wrong order is flagged, never refused
  const todays = (await MfAttEvent().find({ userId: actor.id, businessDate: date }).sort({ at: 1 }).lean()).filter((e) => e.at.getTime() <= at.getTime());
  const last = todays[todays.length - 1]?.type as string | undefined;
  const okAfter: Record<string, string[]> = { none: ['work_in'], work_in: ['break_start', 'work_out'], break_start: ['break_end'], break_end: ['break_start', 'work_out'], work_out: [] };
  if (!(okAfter[last ?? 'none'] ?? []).includes(b.type)) flags.push(last === b.type ? 'duplicate' : 'out_of_order');
  if (b.type === 'work_in' && b.geo) {
    const radius = (await settingValue<number>('mf.attendance.workInGeofenceM', branchId)) ?? 0;
    const br = branchId ? await MfBranch().findById(branchId).lean() : null;
    if (radius > 0 && br?.location?.lat != null && distanceM({ lat: b.geo.lat, lng: b.geo.lng }, { lat: br.location.lat, lng: br.location.lng }) > radius) flags.push('far_from_branch');
  }
  const doc = await MfAttEvent().create({
    clientId: b.clientId, payloadHash: hash, userId: actor.id, branchId, type: b.type, at, deviceTime, receivedAt: now, businessDate: date,
    geo: b.geo ? { ...b.geo, at: new Date(b.geo.at) } : undefined, mock: b.mock, geoUnavailableReason: b.geoUnavailableReason, photoMediaId: b.selfieMediaId, flags,
  });
  await recordMfChange({ entity: 'attendance_day', entityId: `${actor.id}:${date}`, op: 'upsert', branchId, fanoutBranchId: branchId || undefined, userIds: [actor.id] });
  return { event: doc, replayed: false };
}

/** The selfie follows its event (FR-MF-160): the phone links the confirmed media id. */
export async function linkSelfie(actor: MfActor, eventClientId: string, mediaId: string) {
  const e = await MfAttEvent().findOne({ clientId: eventClientId });
  if (!e || e.userId !== actor.id) throw new AppError('NOT_FOUND');
  e.photoMediaId = mediaId;
  await e.save();
  return String(e._id);
}

async function holidayOn(date: string, branchId: string): Promise<boolean> {
  const h = await MfHoliday().findOne({ date }).lean();
  return !!h && (!(h.branchIds ?? []).length || (h.branchIds ?? []).includes(branchId));
}

/** The day of one user, derived from events, shift, holidays, approved leave and an override (FR-MF-162, 164). */
export async function dayOf(userId: string, branchId: string, date: string) {
  const shift = await shiftFor(branchId, userId);
  const events = await MfAttEvent().find({ userId, businessDate: date }).sort({ at: 1 }).lean();
  const override = await MfAttOverride().findOne({ userId, date }).lean();
  const leave = await MfLeave().findOne({ userId, status: 'approved', from: { $lte: date }, to: { $gte: date } }).lean();
  const weekday = DAYNAMES[new Date(`${date}T00:00:00Z`).getUTCDay()]!;
  const firstIn = events.find((e) => e.type === 'work_in');
  const breaks: { from: string; to?: string; minutes: number }[] = [];
  for (const e of events) {
    if (e.type === 'break_start') breaks.push({ from: iso(e.at) as string, minutes: 0 });
    if (e.type === 'break_end' && breaks.length && !breaks[breaks.length - 1]!.to) { const b = breaks[breaks.length - 1]!; b.to = iso(e.at) as string; b.minutes = Math.round((e.at.getTime() - new Date(b.from).getTime()) / 60_000); }
  }
  const breakMin = breaks.reduce((s, b) => s + b.minutes, 0);
  let status: string;
  let lateMin = 0;
  if (override) status = override.status as string;
  else if (firstIn) {
    lateMin = Math.max(0, dhakaMin(firstIn.at) - (hm(shift.start) + shift.lateGraceMin));
    status = lateMin > 0 ? 'late' : 'present';
  } else if (leave) status = 'leave';
  else if (shift.weeklyOff.includes(weekday)) status = 'off';
  else if (await holidayOn(date, branchId)) status = 'holiday';
  else {
    const now = ctx().clock.now();
    status = date < businessDate(now) || (date === businessDate(now) && dhakaMin(now) > hm(shift.end)) ? 'absent' : 'not_started';
  }
  return {
    userId, date, status, late: lateMin > 0, lateMin, breaks, breakMin, overBreakMin: Math.max(0, breakMin - shift.breakLimitMin),
    events: events.map((e) => eventDto(e)), ...(override ? { override: { status: override.status, reason: override.reason, by: override.by, at: iso(override.at) } } : {}),
  };
}

export async function today(actor: MfActor) { return dayOf(actor.id, actor.branchIds[0] ?? '', businessDate(ctx().clock.now())); }
export async function month(actor: MfActor, ym: string) {
  if (!/^\d{4}-\d{2}$/.test(ym)) throw bad('month', 'YYYY-MM');
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const items = [];
  for (let d = 1; d <= days; d++) items.push(await dayOf(actor.id, actor.branchIds[0] ?? '', `${ym}-${String(d).padStart(2, '0')}`));
  return { items };
}
export async function myShift(actor: MfActor) { const s = await shiftFor(actor.branchIds[0] ?? '', actor.id); return { id: s.shiftId ?? 'default', name: s.shiftName ?? { bn: 'নিয়মিত শিফট', en: 'Regular shift' }, startTime: s.start, endTime: s.end, graceMin: s.lateGraceMin, breakMin: s.breakLimitMin, active: true }; }

async function staffOf(actor: MfActor, q: { branchId?: string; userId?: string }) {
  // Attendance is only for field staff (office roles do not clock in); the days list never shows a super admin or a manager.
  const f: Record<string, unknown> = { active: true, role: 'mf_field_staff' };
  if (q.userId) f._id = q.userId;
  if (!hasAllBranches(actor.role)) f.branchIds = { $in: actor.branchIds };
  if (q.branchId) f.branchIds = q.branchId;
  return MfUser().find(f).lean();
}
export async function days(actor: MfActor, q: { date?: string; from?: string; to?: string; branchId?: string; userId?: string }) {
  const all = await allDays(actor, q);
  return { items: all.filter((x) => x.status !== 'not_started'), summary: summarise(all) };
}

export interface DaySummary { present: number; late: number; absent: number; leave: number; notStarted: number; onBreak: number }
/** Person-day counts of a derived day list. `present` includes half days; `onBreak` is a subset of present/late (a break still open). Off days and holidays are in no count. */
export function summarise(items: { status: string; breaks?: { to?: string }[] }[]): DaySummary {
  const s: DaySummary = { present: 0, late: 0, absent: 0, leave: 0, notStarted: 0, onBreak: 0 };
  for (const d of items) {
    if (d.status === 'present' || d.status === 'half_day') s.present += 1;
    else if (d.status === 'late') s.late += 1;
    else if (d.status === 'absent') s.absent += 1;
    else if (d.status === 'leave') s.leave += 1;
    else if (d.status === 'not_started') s.notStarted += 1;
    if (['present', 'half_day', 'late'].includes(d.status) && (d.breaks ?? []).some((b) => !b.to)) s.onBreak += 1;
  }
  return s;
}
/** The derived days of the field staff in scope (all of them, not-started included). */
export async function allDays(actor: MfActor, q: { date?: string; from?: string; to?: string; branchId?: string; userId?: string }) {
  const from = q.date ?? q.from ?? businessDate(ctx().clock.now());
  const to = q.date ?? q.to ?? from;
  const out = [];
  for (const u of await staffOf(actor, q)) {
    if (!inScope(actor, (u.branchIds ?? [])[0] ?? '') && !hasAllBranches(actor.role)) continue;
    for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d = new Date(d.getTime() + 86400_000)) out.push(await dayOf(String(u._id), (u.branchIds ?? [])[0] ?? '', d.toISOString().slice(0, 10)));
  }
  return out;
}
export async function events(actor: MfActor, q: { userId?: string; date?: string }) {
  const target = q.userId ?? actor.id;
  if (target !== actor.id) {
    const u = await MfUser().findById(target).lean();
    if (!u || !(hasAllBranches(actor.role) || (u.branchIds ?? []).some((b: string) => actor.branchIds.includes(b)))) throw new AppError('NOT_FOUND');
  }
  const rows = await MfAttEvent().find({ userId: target, ...(q.date ? { businessDate: q.date } : {}) }).sort({ at: 1 }).limit(500).lean();
  return { items: rows.map((e) => eventDto(e)) };
}

/** FR-MF-164: a correction adds an event (the original stays); an override sets the day's status. Both need a reason and are audited. */
export async function correct(actor: MfActor, b: { userId: string; date: string; reason: string; type?: string; at?: string }) {
  if ((b.reason ?? '').trim().length < 5) throw bad('reason', 'at least 5 characters');
  const u = await MfUser().findById(b.userId).lean();
  if (!u || !(hasAllBranches(actor.role) || (u.branchIds ?? []).some((x: string) => actor.branchIds.includes(x)))) throw new AppError('NOT_FOUND');
  if (!b.type || !(TYPES as readonly string[]).includes(b.type)) throw bad('type', 'event type required');
  const at = b.at ? new Date(b.at) : new Date(`${b.date}T${b.type === 'work_in' ? '09:00' : '17:00'}:00+06:00`);
  const e = await MfAttEvent().create({ clientId: `corr-${b.userId}-${b.date}-${b.type}-${at.getTime()}`, userId: b.userId, branchId: (u.branchIds ?? [])[0], type: b.type, at, deviceTime: at, receivedAt: ctx().clock.now(), businessDate: b.date, mock: false, flags: ['corrected'], correctedBy: actor.id, reason: b.reason.trim() });
  await recordAudit({ actorId: actor.id, action: 'mf.attendance.corrected', entity: 'attendance', entityId: `${b.userId}:${b.date}`, after: { type: b.type, at: at.toISOString() }, meta: { reason: b.reason } });
  await recordMfChange({ entity: 'attendance_day', entityId: `${b.userId}:${b.date}`, op: 'upsert', branchId: (u.branchIds ?? [])[0], fanoutBranchId: (u.branchIds ?? [])[0], userIds: [b.userId] });
  return eventDto(e);
}
export async function override(actor: MfActor, userId: string, date: string, b: { status: string; reason: string }) {
  if ((b.reason ?? '').trim().length < 5) throw bad('reason', 'at least 5 characters');
  if (!['present', 'late', 'absent', 'half_day', 'leave', 'off', 'holiday'].includes(b.status)) throw bad('status', 'unknown status');
  const u = await MfUser().findById(userId).lean();
  if (!u || !(hasAllBranches(actor.role) || (u.branchIds ?? []).some((x: string) => actor.branchIds.includes(x)))) throw new AppError('NOT_FOUND');
  await MfAttOverride().updateOne({ userId, date }, { $set: { status: b.status, reason: b.reason.trim(), by: actor.id, at: ctx().clock.now() } }, { upsert: true });
  await recordAudit({ actorId: actor.id, action: 'mf.attendance.overridden', entity: 'attendance', entityId: `${userId}:${date}`, after: { status: b.status }, meta: { reason: b.reason } });
  await recordMfChange({ entity: 'attendance_day', entityId: `${userId}:${date}`, op: 'upsert', branchId: (u.branchIds ?? [])[0], fanoutBranchId: (u.branchIds ?? [])[0], userIds: [userId] });
  return dayOf(userId, (u.branchIds ?? [])[0] ?? '', date);
}

/** FR-MF-163: a user still on duty after shift end + `autoCloseAfterMin` gets a `work_out` flagged `auto_closed`. */
export async function autoClose(): Promise<number> {
  const now = ctx().clock.now();
  const date = businessDate(now);
  let closed = 0;
  for (const u of await MfUser().find({ active: true }).lean()) {
    const userId = String(u._id);
    const branchId = (u.branchIds ?? [])[0] ?? '';
    const evs = await MfAttEvent().find({ userId, businessDate: date }).sort({ at: 1 }).lean();
    const last = evs[evs.length - 1];
    if (!last || last.type === 'work_out') continue;
    const shift = await shiftFor(branchId, userId);
    const after = (await settingValue<number>('mf.attendance.autoCloseAfterMin', branchId)) ?? 180;
    if (dhakaMin(now) < hm(shift.end) + after) continue;
    const at = new Date(`${date}T${shift.end}:00+06:00`);
    await MfAttEvent().create({ clientId: `auto-${userId}-${date}`, userId, branchId, type: 'work_out', at, deviceTime: at, receivedAt: now, businessDate: date, mock: false, flags: ['auto_closed'] }).catch((e: { code?: number }) => { if (e.code !== 11000) throw e; });
    await recordMfChange({ entity: 'attendance_day', entityId: `${userId}:${date}`, op: 'upsert', branchId, fanoutBranchId: branchId || undefined, userIds: [userId] });
    closed += 1;
  }
  return closed;
}

// ---------- leave (FR-MF-165)
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000) + 1;
const leaveDto = (l: MfDoc, extra: { user?: MfDoc | null; branch?: MfDoc | null; approvedDaysThisYear?: number; annualDays?: number | null } = {}) => ({
  id: String(l._id), userId: l.userId, from: l.from, to: l.to, status: l.status, ...(l.reason ? { reason: l.reason } : {}),
  // additive: the phone shows when it asked and what the manager answered
  createdAt: iso(l.createdAt), ...(l.decidedAt ? { decidedAt: iso(l.decidedAt) } : {}), ...(l.decisionReason ? { decisionReason: l.decisionReason } : {}),
  // 1.73.0 (office list): days asked, who, branch and the approved days this year against the optional yearly allowance
  days: daysBetween(l.from, l.to),
  ...(extra.user ? { user: { id: String(extra.user._id), name: { bn: extra.user.name?.bn ?? '', ...(extra.user.name?.en ? { en: extra.user.name.en } : {}) }, employeeCode: extra.user.employeeCode ?? '' } } : {}),
  ...(extra.branch ? { branch: { id: String(extra.branch._id), code: extra.branch.code as string } } : {}),
  ...(extra.approvedDaysThisYear != null ? { approvedDaysThisYear: extra.approvedDaysThisYear } : {}),
  ...(extra.annualDays != null ? { annualDays: extra.annualDays } : {}),
});
export async function createLeave(actor: MfActor, b: { clientId?: string; from: string; to: string; reason?: string }) {
  if (b.to < b.from) throw bad('to', 'not before the start');
  if (b.clientId) { const ex = await MfLeave().findOne({ clientId: b.clientId, userId: actor.id }); if (ex) return leaveDto(ex); }
  const l = await MfLeave().create({ ...b, userId: actor.id, branchId: actor.branchIds[0] ?? '', createdAt: ctx().clock.now() });
  return leaveDto(l);
}
export async function listLeave(actor: MfActor, q: { status?: string; userId?: string; branchId?: string; from?: string; to?: string } = {}) {
  const f: Record<string, unknown> = {};
  const office = (await permissionSet(actor)).has('mf.attendance.manage');
  if (!office) f.userId = actor.id;
  else if (!hasAllBranches(actor.role)) f.branchId = { $in: actor.branchIds };
  if (office && q.userId) f.userId = q.userId;
  if (q.branchId) f.branchId = hasAllBranches(actor.role) || actor.branchIds.includes(q.branchId) ? q.branchId : { $in: [] };
  // leave that touches the range
  if (q.from) f.to = { $gte: q.from };
  if (q.to) f.from = { $lte: q.to };
  const g = await MfLeave().aggregate([{ $match: f }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
  for (const r of g) counts[r._id as string] = r.n as number;
  if (q.status) f.status = q.status;
  const rows = await MfLeave().find(f).sort({ _id: -1 }).limit(200).lean();
  const ids = [...new Set(rows.map((r) => r.userId as string))];
  const year = businessDate(ctx().clock.now()).slice(0, 4);
  const [users, branches, taken] = await Promise.all([
    MfUser().find({ _id: { $in: ids } }, { name: 1, employeeCode: 1 }).lean(),
    MfBranch().find({ _id: { $in: [...new Set(rows.map((r) => r.branchId as string).filter(Boolean))] } }, { code: 1 }).lean(),
    MfLeave().find({ userId: { $in: ids }, status: 'approved', from: { $lte: `${year}-12-31` }, to: { $gte: `${year}-01-01` } }, { userId: 1, from: 1, to: 1 }).lean(),
  ]);
  const U = new Map(users.map((u) => [String(u._id), u]));
  const B = new Map(branches.map((b) => [String(b._id), b]));
  const used = new Map<string, number>();
  for (const t of taken) used.set(t.userId as string, (used.get(t.userId as string) ?? 0) + daysBetween(t.from < `${year}-01-01` ? `${year}-01-01` : t.from, t.to > `${year}-12-31` ? `${year}-12-31` : t.to));
  const allowance = (await settingValue<number>('mf.leave.annualDays', null)) ?? 0; // 0 = no yearly allowance set
  const annual = allowance > 0 ? allowance : null;
  return { items: rows.map((l) => leaveDto(l, { user: U.get(l.userId as string), branch: B.get(l.branchId as string), approvedDaysThisYear: used.get(l.userId as string) ?? 0, annualDays: annual })), counts };
}
export async function decideLeave(actor: MfActor, id: string, b: { decision: 'approve' | 'reject'; reason?: string }) {
  const l = await MfLeave().findById(id);
  if (!l || !inScope(actor, l.branchId)) throw new AppError('NOT_FOUND');
  if (l.status !== 'pending') throw new AppError('BUSINESS_RULE', { reason: 'NOT_PENDING' });
  l.status = b.decision === 'approve' ? 'approved' : 'rejected'; l.decidedBy = actor.id; l.decidedAt = ctx().clock.now(); l.decisionReason = b.reason;
  await l.save();
  await recordAudit({ actorId: actor.id, action: `mf.leave.${l.status}`, entity: 'leave', entityId: id });
  return leaveDto(l);
}
export async function cancelLeave(actor: MfActor, id: string) {
  const l = await MfLeave().findById(id);
  if (!l || l.userId !== actor.id) throw new AppError('NOT_FOUND');
  if (l.status !== 'pending') throw new AppError('BUSINESS_RULE', { reason: 'NOT_PENDING' });
  l.status = 'cancelled';
  await l.save();
  return leaveDto(l);
}
