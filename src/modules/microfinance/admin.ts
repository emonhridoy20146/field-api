import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { hashPassword, normalizeBdPhone, temporaryPassword } from '../../core/security/crypto.js';
import { MF_PERMISSIONS, MF_ROLES, type MfRole } from './catalog.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { effectiveFor, hasAllBranches } from './rbac.js';
import { fanoutDelete, fanoutUpsert } from './feed.js';
import { MfBranch, MfCounter, MfDevice, MfHoliday, MfJobRow, MfOverride, MfSession, MfShift, MfUser } from './models.js';

const id = (d: Record<string, any>) => String(d._id); // eslint-disable-line @typescript-eslint/no-explicit-any
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
/** Roles only a super admin may create, edit, re-role or deactivate (catalog: "only SA manages SA/AM/BM"). */
const SA_ONLY: readonly MfRole[] = ['mf_super_admin', 'mf_area_manager', 'mf_branch_manager'];

// ---------- users
const userDto = (u: Record<string, any>) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: id(u), name: nm(u.name), phone: u.phone, ...(u.username ? { username: u.username } : {}), role: u.role, branchIds: u.branchIds ?? [], employeeCode: u.employeeCode ?? '', active: !!u.active,
  linkedFosUserId: u.linkedFosUserId ?? null, lastLoginAt: u.lastLoginAt ?? null,
  // null = follows the branch (default shift / weekly off days)
  shiftId: u.shiftId ?? null, weeklyOffDays: Array.isArray(u.weeklyOffDays) ? u.weeklyOffDays : null,
});
const scopeFilter = (a: MfActor) => (hasAllBranches(a.role) ? {} : { branchIds: { $in: a.branchIds } });
function mayManage(a: MfActor, targetRole: string) {
  if (SA_ONLY.includes(targetRole as MfRole) && a.role !== 'mf_super_admin') throw new AppError('FORBIDDEN', { permission: 'mf.user.manage', reason: 'ONLY_SUPER_ADMIN' });
}
async function assertBranches(a: MfActor, branchIds: string[]) {
  if (!branchIds.length) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'branchIds', message: 'at least one branch' }] });
  const found = await MfBranch().countDocuments({ _id: { $in: branchIds } });
  if (found !== new Set(branchIds).size) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'branchIds', message: 'unknown branch' }] });
  if (!hasAllBranches(a.role) && branchIds.some((b) => !a.branchIds.includes(b))) throw new AppError('FORBIDDEN', { reason: 'BRANCH_OUT_OF_SCOPE' });
}
async function lastSuperAdmin(userId: string) {
  const others = await MfUser().countDocuments({ role: 'mf_super_admin', active: true, _id: { $ne: userId } });
  return others === 0;
}

export async function listUsers(a: MfActor, q: { branchId?: string; role?: string; active?: string; q?: string; limit: number; cursor?: string }) {
  const f: Record<string, unknown> = { ...scopeFilter(a) };
  if (q.branchId) f.branchIds = q.branchId;
  if (q.role) f.role = q.role;
  if (q.active) f.active = q.active === 'true';
  if (q.q) f.$or = [{ 'name.bn': { $regex: escape(q.q), $options: 'i' } }, { 'name.en': { $regex: escape(q.q), $options: 'i' } }, { phone: { $regex: escape(q.q) } }, { employeeCode: q.q }];
  if (q.cursor) f._id = { ...(f._id as object), $gt: q.cursor };
  const rows = await MfUser().find(f).sort({ _id: 1 }).limit(q.limit + 1).lean();
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit);
  return { items: items.map(userDto), nextCursor: more ? id(items[items.length - 1]!) : null };
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function getUser(a: MfActor, uid: string) {
  const u = await MfUser().findOne({ _id: uid, ...scopeFilter(a) }).lean();
  if (!u) throw new AppError('NOT_FOUND');
  return userDto(u);
}
const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** A person's own shift must be an existing, active shift; their weekly off days are weekday names (an empty list = works every day). */
async function assertShiftAndDays(shiftId?: string | null, days?: string[] | null) {
  if (shiftId) {
    const sh = await MfShift().findById(shiftId).lean().catch(() => null);
    if (!sh || (sh as { active?: boolean }).active === false) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'shiftId', message: 'unknown or inactive shift' }] });
  }
  if (Array.isArray(days) && days.some((d) => !WEEK.includes(d))) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'weeklyOffDays', message: 'sun … sat' }] });
}
export async function createUser(a: MfActor, b: { name: { bn: string; en?: string }; phone: string; username?: string; role: MfRole; branchIds: string[]; employeeCode: string; shiftId?: string | null; weeklyOffDays?: string[] | null }) {
  mayManage(a, b.role);
  await assertShiftAndDays(b.shiftId, b.weeklyOffDays);
  await assertBranches(a, b.branchIds);
  const phone = normalizeBdPhone(b.phone);
  if (!phone) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'phone', message: 'invalid BD mobile number' }] });
  const U = MfUser();
  if (await U.exists({ phone })) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'phone', message: 'already used' }] });
  const pw = temporaryPassword();
  const now = ctx().clock.now();
  const u = await U.create({ name: b.name, phone, username: b.username?.toLowerCase(), role: b.role, branchIds: b.branchIds, employeeCode: b.employeeCode, shiftId: b.shiftId ?? null, weeklyOffDays: b.weeklyOffDays ?? null, passwordHash: await hashPassword(pw), mustChangePassword: true, active: true, createdAt: now, updatedAt: now });
  await MfBranch().updateMany({ _id: { $in: b.branchIds } }, { $set: { codeLocked: true } });
  await recordAudit({ actorId: a.id, action: 'mf.user.created', entity: 'user', entityId: id(u), after: { role: b.role, branchIds: b.branchIds } });
  for (const br of b.branchIds) await fanoutUpsert('staff', id(u), br);
  return { user: userDto(u.toObject()), temporaryPassword: pw };
}
export async function patchUser(a: MfActor, uid: string, b: Record<string, any>, ifMatch: number | null) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const u = await MfUser().findOne({ _id: uid, ...scopeFilter(a) });
  if (!u) throw new AppError('NOT_FOUND');
  if (ifMatch !== null && ifMatch !== u.version) throw new AppError('PRECONDITION_FAILED');
  mayManage(a, u.role as string);
  if (b.role) mayManage(a, b.role);
  if (b.linkedFosUserId !== undefined && a.role !== 'mf_super_admin') throw new AppError('FORBIDDEN', { reason: 'LINK_SUPER_ADMIN_ONLY' });
  if (b.role && b.role !== u.role && u.role === 'mf_super_admin' && (await lastSuperAdmin(uid))) throw new AppError('BUSINESS_RULE', { reason: 'LAST_SUPER_ADMIN' });
  if (b.branchIds) await assertBranches(a, b.branchIds);
  await assertShiftAndDays(b.shiftId, b.weeklyOffDays);
  const before = { role: u.role, branchIds: u.branchIds, linkedFosUserId: u.linkedFosUserId, shiftId: u.shiftId ?? null, weeklyOffDays: Array.isArray(u.weeklyOffDays) ? u.weeklyOffDays : null };
  for (const k of ['name', 'username', 'role', 'branchIds', 'employeeCode', 'linkedFosUserId', 'shiftId', 'weeklyOffDays'] as const) if (b[k] !== undefined) (u as any)[k] = k === 'username' ? String(b[k]).toLowerCase() : b[k]; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (b.phone && b.phone !== u.phone) { // an unchanged phone is kept as it is (the linked owner has a placeholder, not a mobile number)
    const p = normalizeBdPhone(b.phone);
    if (!p) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'phone', message: 'invalid BD mobile number' }] });
    u.phone = p;
  }
  u.version = (u.version ?? 1) + 1;
  u.updatedAt = ctx().clock.now();
  await u.save();
  await recordAudit({ actorId: a.id, action: b.linkedFosUserId !== undefined ? 'mf.user.linked' : 'mf.user.updated', entity: 'user', entityId: uid, before, after: { role: u.role, branchIds: u.branchIds, linkedFosUserId: u.linkedFosUserId, shiftId: u.shiftId ?? null, weeklyOffDays: Array.isArray(u.weeklyOffDays) ? u.weeklyOffDays : null } });
  for (const br of new Set([...(before.branchIds ?? []), ...(u.branchIds ?? [])] as string[])) await fanoutUpsert('staff', uid, br);
  return userDto(u.toObject());
}
export async function resetPassword(a: MfActor, uid: string, reason?: string) {
  const u = await MfUser().findOne({ _id: uid, ...scopeFilter(a) });
  if (!u) throw new AppError('NOT_FOUND');
  mayManage(a, u.role as string);
  const pw = temporaryPassword();
  u.passwordHash = await hashPassword(pw);
  u.mustChangePassword = true;
  await u.save();
  await MfSession().updateMany({ userId: uid, revokedAt: null }, { $set: { revokedAt: ctx().clock.now() } });
  await recordAudit({ actorId: a.id, action: 'mf.user.password_reset', entity: 'user', entityId: uid, meta: { reason: reason ?? null } });
  return { temporaryPassword: pw };
}
export async function setActive(a: MfActor, uid: string, active: boolean, reason?: string) {
  const u = await MfUser().findOne({ _id: uid, ...scopeFilter(a) });
  if (!u) throw new AppError('NOT_FOUND');
  mayManage(a, u.role as string);
  if (!active && uid === a.id) throw new AppError('BUSINESS_RULE', { reason: 'CANNOT_DEACTIVATE_SELF' });
  // A super admin is never switched off from the Users page (owner decision 2026-12-05): change the role first.
  if (!active && u.role === 'mf_super_admin') throw new AppError('BUSINESS_RULE', { reason: (await lastSuperAdmin(uid)) ? 'LAST_SUPER_ADMIN' : 'SUPER_ADMIN_NOT_DEACTIVATED' });
  u.active = active;
  await u.save();
  if (!active) await MfSession().updateMany({ userId: uid, revokedAt: null }, { $set: { revokedAt: ctx().clock.now() } });
  await recordAudit({ actorId: a.id, action: active ? 'mf.user.activated' : 'mf.user.deactivated', entity: 'user', entityId: uid, meta: { reason: reason ?? null } });
  for (const br of (u.branchIds ?? []) as string[]) await fanoutUpsert('staff', uid, br);
}

// ---------- rbac
export const permissionCatalog = () => ({ items: MF_PERMISSIONS.map((p) => ({ key: p.key, description: p.description, defaults: p.defaults, neverFor: p.neverFor })) });
export async function effectiveOf(a: MfActor, uid: string) {
  const u = await MfUser().findOne({ _id: uid, ...scopeFilter(a) }).lean();
  if (!u) throw new AppError('NOT_FOUND');
  return { items: await effectiveFor({ id: id(u), role: u.role as MfRole, branchIds: (u.branchIds ?? []) as string[] }) };
}
export async function setOverride(a: MfActor, scope: 'branch' | 'user', scopeId: string, b: { role?: string; key: string; effect: 'allow' | 'deny' | 'inherit'; reason: string }) {
  const def = MF_PERMISSIONS.find((p) => p.key === b.key);
  if (!def) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'key', message: 'unknown permission' }] });
  if (b.role && !(MF_ROLES as readonly string[]).includes(b.role)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'role', message: 'unknown role' }] });
  if (b.effect === 'allow' && b.role && def.neverFor.includes(b.role as MfRole)) throw new AppError('BUSINESS_RULE', { reason: 'NEVER_FOR_ROLE' });
  if (scope === 'branch' ? !(await MfBranch().exists({ _id: scopeId })) : !(await MfUser().exists({ _id: scopeId }))) throw new AppError('NOT_FOUND');
  const key = { scope, scopeId, role: b.role ?? null, key: b.key };
  const before = (await MfOverride().findOne(key).lean())?.effect ?? 'inherit';
  if (b.effect === 'inherit') await MfOverride().deleteOne(key);
  else await MfOverride().updateOne(key, { $set: { effect: b.effect, reason: b.reason, updatedAt: ctx().clock.now(), updatedBy: a.id } }, { upsert: true });
  await recordAudit({ actorId: a.id, action: 'mf.rbac.override', entity: scope, entityId: scopeId, before: { effect: before }, after: { key: b.key, effect: b.effect, role: b.role ?? null }, meta: { reason: b.reason } });
}

// ---------- branches
const branchDto = (b: Record<string, any>) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: id(b), code: b.code, name: nm(b.name), ...(b.address ? { address: b.address } : {}), ...(b.phone ? { phone: b.phone } : {}), ...(b.district ? { district: b.district } : {}), ...(b.upazila ? { upazila: b.upazila } : {}),
  ...(b.location?.lat != null ? { location: { lat: b.location.lat, lng: b.location.lng } } : {}), ...(b.defaultShiftId ? { defaultShiftId: b.defaultShiftId } : {}), weeklyOffDays: b.weeklyOffDays ?? [], active: !!b.active, codeLocked: !!b.codeLocked, version: b.version ?? 1,
});
export async function listBranches(a: MfActor) {
  const rows = await MfBranch().find(hasAllBranches(a.role) ? {} : { _id: { $in: a.branchIds } }).sort({ code: 1 }).lean();
  return { items: rows.map(branchDto) };
}
export async function getBranch(a: MfActor, bid: string) {
  const b = await MfBranch().findOne({ _id: bid, ...(hasAllBranches(a.role) ? {} : { _id2: undefined }) }).lean();
  if (!b || (!hasAllBranches(a.role) && !a.branchIds.includes(bid))) throw new AppError('NOT_FOUND');
  return branchDto(b);
}
export async function createBranch(a: MfActor, b: { code: string; name: { bn: string; en?: string }; address?: string; phone?: string; district?: string; upazila?: string; defaultShiftId?: string; weeklyOffDays?: string[] }) {
  const code = b.code.toUpperCase();
  if (await MfBranch().exists({ code })) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'code', message: 'already used' }] });
  const now = ctx().clock.now();
  const row = await MfBranch().create({ ...b, code, weeklyOffDays: b.weeklyOffDays ?? ['fri'], active: true, codeLocked: false, createdAt: now, updatedAt: now });
  await recordAudit({ actorId: a.id, action: 'mf.branch.created', entity: 'branch', entityId: id(row), after: { code } });
  await fanoutUpsert('branch', id(row), id(row));
  return branchDto(row.toObject());
}
export async function patchBranch(a: MfActor, bid: string, b: Record<string, any>, ifMatch: number | null) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const row = await MfBranch().findById(bid);
  if (!row) throw new AppError('NOT_FOUND');
  if (ifMatch !== null && ifMatch !== row.version) throw new AppError('PRECONDITION_FAILED');
  if (b.code && b.code.toUpperCase() !== row.code) {
    if (row.codeLocked) throw new AppError('BRANCH_CODE_LOCKED');
    row.code = b.code.toUpperCase();
  }
  if (b.active === false && row.active) {
    const users = await MfUser().countDocuments({ branchIds: bid, active: true });
    if (users) throw new AppError('BRANCH_IN_USE', { users, activeLoans: 0 });
  }
  const before = { active: row.active, code: row.code };
  for (const k of ['name', 'address', 'phone', 'district', 'upazila', 'defaultShiftId', 'weeklyOffDays', 'active'] as const) if (b[k] !== undefined) (row as any)[k] = b[k]; // eslint-disable-line @typescript-eslint/no-explicit-any
  row.version = (row.version ?? 1) + 1;
  row.updatedAt = ctx().clock.now();
  await row.save();
  await recordAudit({ actorId: a.id, action: 'mf.branch.updated', entity: 'branch', entityId: bid, before, after: { active: row.active, code: row.code } });
  await fanoutUpsert('branch', bid, bid);
  return branchDto(row.toObject());
}
export async function setBranchLocation(a: MfActor, bid: string, p: { lat: number; lng: number }) {
  const row = await MfBranch().findById(bid);
  if (!row) throw new AppError('NOT_FOUND');
  row.location = p;
  row.version = (row.version ?? 1) + 1;
  await row.save();
  await recordAudit({ actorId: a.id, action: 'mf.branch.location_set', entity: 'branch', entityId: bid, after: p });
  await fanoutUpsert('branch', bid, bid);
  return branchDto(row.toObject());
}

// ---------- holidays, shifts, devices, health
export async function listHolidays() { return { items: (await MfHoliday().find({}).sort({ date: 1 }).lean()).map((h) => ({ id: id(h), date: h.date, name: nm(h.name), branchIds: h.branchIds ?? [] })) }; }
export async function addHoliday(a: MfActor, b: { date: string; name: { bn: string; en?: string }; branchIds?: string[] }) {
  const h = await MfHoliday().create({ ...b, branchIds: b.branchIds ?? [] });
  await recordAudit({ actorId: a.id, action: 'mf.holiday.created', entity: 'holiday', entityId: id(h), after: { date: b.date } });
  for (const br of await MfBranch().find({}, { _id: 1 }).lean()) await fanoutUpsert('holiday', id(h), String(br._id));
  return { id: id(h), date: h.date, name: nm(h.name), branchIds: h.branchIds ?? [] };
}
export async function deleteHoliday(a: MfActor, hid: string) {
  const r = await MfHoliday().deleteOne({ _id: hid });
  if (!r.deletedCount) throw new AppError('NOT_FOUND');
  await recordAudit({ actorId: a.id, action: 'mf.holiday.deleted', entity: 'holiday', entityId: hid });
  for (const br of await MfBranch().find({}, { _id: 1 }).lean()) await fanoutDelete('holiday', hid, String(br._id));
}
const shiftDto = (s: Record<string, any>) => ({ id: id(s), name: nm(s.name), startTime: s.startTime, endTime: s.endTime, graceMin: s.graceMin, breakMin: s.breakMin, active: s.active !== false }); // eslint-disable-line @typescript-eslint/no-explicit-any
export async function listShifts() { return { items: (await MfShift().find({}).sort({ _id: 1 }).lean()).map(shiftDto) }; }
export async function upsertShift(a: MfActor, sid: string | null, b: Record<string, unknown>) {
  const s = sid ? await MfShift().findByIdAndUpdate(sid, { $set: b }, { new: true }) : await MfShift().create(b);
  if (!s) throw new AppError('NOT_FOUND');
  await recordAudit({ actorId: a.id, action: sid ? 'mf.shift.updated' : 'mf.shift.created', entity: 'shift', entityId: id(s) });
  for (const br of await MfBranch().find({}, { _id: 1 }).lean()) await fanoutUpsert('shift', id(s), String(br._id));
  return shiftDto(s.toObject());
}
const devDto = (d: Record<string, any>) => ({ id: id(d), userId: d.userId, status: d.status, model: d.model, os: d.os, appVersion: d.appVersion, lastSeenAt: d.lastSeenAt }); // eslint-disable-line @typescript-eslint/no-explicit-any
export async function listDevices(a: MfActor, status?: string) {
  const users = hasAllBranches(a.role) ? null : (await MfUser().find({ branchIds: { $in: a.branchIds } }, { _id: 1 }).lean()).map(id);
  const rows = await MfDevice().find({ ...(status ? { status } : {}), ...(users ? { userId: { $in: users } } : {}) }).sort({ createdAt: -1 }).lean();
  return { items: rows.map(devDto) };
}
export async function decideDevice(a: MfActor, did: string, status: 'approved' | 'unbound') {
  const d = await MfDevice().findById(did);
  if (!d) throw new AppError('NOT_FOUND');
  if (!hasAllBranches(a.role)) {
    const u = await MfUser().findOne({ _id: d.userId, branchIds: { $in: a.branchIds } }).lean();
    if (!u) throw new AppError('NOT_FOUND');
  }
  d.status = status;
  await d.save();
  if (status === 'unbound') await MfSession().updateMany({ userId: d.userId, deviceId: d.deviceId, revokedAt: null }, { $set: { revokedAt: ctx().clock.now() } });
  await recordAudit({ actorId: a.id, action: status === 'approved' ? 'mf.device.approved' : 'mf.device.unbound', entity: 'device', entityId: did });
  return devDto(d.toObject());
}
export async function health() {
  const jobs = await MfJobRow().find({}).lean();
  const seq = await MfCounter().findById('sync_seq').lean();
  return { db: 'ok', changefeedSeq: seq?.value ?? 0, jobs: jobs.map((j) => ({ name: String(j._id), lastRunAt: j.lastFinishedAt ?? null, ok: !j.lastError })), counts: { users: await MfUser().countDocuments({}), branches: await MfBranch().countDocuments({}) } };
}
