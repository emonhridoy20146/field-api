import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { hashPassword, normalizeBdPhone, randomToken, sha256, verifyPassword } from '../../core/security/crypto.js';
import { signAccessToken, verifyAccessToken } from '../../core/security/jwt.js';
import type { Role } from '../../core/security/types.js';
import { MF_ROLES, MF_FLAGS, type MfRole } from './catalog.js';
import { recordAudit } from './audit.js';
import { MfBranch, MfDevice, MfSession, MfUser } from './models.js';
import { permissionSet, hasAllBranches } from './rbac.js';
import { settingValue, flagsFor } from './settings.js';

export const COOKIE = 'mf_rt';
const LOCK_FAILURES = 5;
const LOCK_MIN = 15;

export interface MfActor {
  id: string;
  role: MfRole;
  branchIds: string[];
  /** Samities the user is limited to (FR-MF-230); empty = no samity limit. Always empty for all-branch roles. */
  samityIds: string[];
  name: { bn?: string; en?: string };
  employeeCode: string;
  sessionId: string;
  deviceId: string | null;
  mustChangePassword: boolean;
  locale: 'bn' | 'en';
  linkedFosUserId: string | null;
}
declare module 'fastify' {
  interface FastifyRequest {
    mfActor?: MfActor;
    mfPerms?: Set<string>;
  }
}

export const roleOf = (r: string): MfRole => {
  if (!(MF_ROLES as readonly string[]).includes(r)) throw new AppError('UNAUTHENTICATED');
  return r as MfRole;
};

/** Verifies an `aud: mf` bearer token and loads the MF user and session. A Howlader token is refused (TOKEN_AUDIENCE_MISMATCH). */
export async function authenticate(req: FastifyRequest): Promise<MfActor> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw new AppError('UNAUTHENTICATED');
  const claims = await verifyAccessToken(h.slice(7), ctx().clock.now(), 'mf');
  const u = await MfUser().findById(claims.sub).lean();
  const s = await MfSession().findById(claims.sid).lean();
  if (!u || !u.active || !s || s.revokedAt || (s.expiresAt as Date) <= ctx().clock.now()) throw new AppError('UNAUTHENTICATED');
  const actor: MfActor = {
    id: String(u._id), role: roleOf(u.role as string), branchIds: (u.branchIds ?? []) as string[], samityIds: hasAllBranches(roleOf(u.role as string)) ? [] : ((u.samityIds ?? []) as string[]),
    name: { bn: u.name?.bn ?? undefined, en: u.name?.en ?? undefined }, employeeCode: u.employeeCode ?? '', sessionId: String(s._id),
    deviceId: s.deviceId ?? null, mustChangePassword: !!u.mustChangePassword, locale: u.locale === 'en' ? 'en' : 'bn', linkedFosUserId: u.linkedFosUserId ?? null,
  };
  req.mfActor = actor;
  return actor;
}

export async function can(req: FastifyRequest, key: string): Promise<boolean> {
  const a = req.mfActor;
  if (!a) return false;
  req.mfPerms ??= await permissionSet(a);
  return req.mfPerms.has(key);
}

async function issue(user: { _id?: unknown; role?: string } & Record<string, unknown>, opts: { client: 'app' | 'web'; deviceId: string | null; ua?: string | null }) {
  const c = ctx();
  const now = c.clock.now();
  const refreshToken = `mrt_${randomToken()}`;
  const ttlMs = opts.client === 'app' ? c.config.REFRESH_TOKEN_TTL_DAYS_APP * 86_400_000 : c.config.REFRESH_TOKEN_TTL_HOURS_WEB * 3_600_000;
  const expiresAt = new Date(now.getTime() + ttlMs);
  const s = await MfSession().create({ userId: String(user._id), client: opts.client, deviceId: opts.deviceId, refreshHash: sha256(refreshToken), lastUsedAt: now, createdAt: now, expiresAt });
  // MF roles are not Howlader roles; the claim is carried as an opaque string and checked against the MF catalog on every request.
  const { token, expiresAt: accessExp } = await signAccessToken({ sub: String(user._id), sid: String(s._id), role: String(user.role) as unknown as Role }, now, c.config.ACCESS_TOKEN_TTL_SEC, 'mf');
  return { accessToken: token, expiresIn: Math.round((accessExp.getTime() - now.getTime()) / 1000), refreshToken, refreshTokenExpiresAt: expiresAt };
}

export async function meOf(a: { id: string; role: MfRole; branchIds: string[] }) {
  const u = (await MfUser().findById(a.id).lean())!;
  // A super admin / area manager sees every active branch, whatever is in their own list (a linked owner has none).
  const all = hasAllBranches(a.role);
  const branches = await MfBranch().find(all ? { active: { $ne: false } } : { _id: { $in: a.branchIds } }).lean();
  const order = new Map(a.branchIds.map((b, i) => [b, i]));
  branches.sort((x, y) => (order.get(String(x._id)) ?? 1e9) - (order.get(String(y._id)) ?? 1e9) || String(x.code).localeCompare(String(y.code)));
  return {
    id: String(u._id), name: { bn: u.name?.bn ?? '', en: u.name?.en ?? undefined }, role: a.role,
    branches: branches.map((b) => ({ id: String(b._id), code: b.code, name: { bn: b.name?.bn ?? '', en: b.name?.en ?? undefined } })),
    samityIds: all ? [] : ((u.samityIds ?? []) as string[]),
    homeBranchId: a.branchIds[0] ?? (all ? String(branches[0]?._id ?? '') : ''), permissions: [...(await permissionSet(a))].sort(), flags: await flagsFor(a.branchIds[0] ?? null),
    attendanceRequired: a.role === 'mf_field_staff', mustChangePassword: !!u.mustChangePassword, locale: u.locale === 'en' ? 'en' : 'bn', digits: 'bn' as const, linkedFos: !!u.linkedFosUserId,
  };
}

export async function login(b: { login: string; password: string; deviceId?: string; device?: { model?: string; os?: string; appVersion?: string } }, ip: string) {
  const c = ctx();
  const now = c.clock.now();
  const phone = normalizeBdPhone(b.login);
  const u = await MfUser().findOne(phone ? { phone } : { username: b.login.toLowerCase() });
  const bad = () => new AppError('INVALID_CREDENTIALS');
  if (!u || !u.active) throw bad();
  if (u.lockedUntil && u.lockedUntil > now) throw new AppError('ACCOUNT_LOCKED', { until: u.lockedUntil.toISOString(), retryAfterSec: Math.ceil((u.lockedUntil.getTime() - now.getTime()) / 1000) });
  if (!u.passwordHash || !(await verifyPassword(u.passwordHash, b.password))) {
    u.failedLogins = (u.failedLogins ?? 0) + 1;
    if (u.failedLogins >= LOCK_FAILURES) {
      u.lockedUntil = new Date(now.getTime() + LOCK_MIN * 60_000);
      u.failedLogins = 0;
    }
    await u.save();
    await recordAudit({ actorId: null, action: 'mf.auth.login_failed', entity: 'user', entityId: String(u._id), meta: { ip } });
    throw bad();
  }
  const role = roleOf(u.role as string);
  const client = b.deviceId ? 'app' : 'web';
  if (client === 'app') {
    const multi = (await settingValue<string[]>('mf.devices.multiDeviceRoles', null)) ?? [];
    if (!multi.includes(role)) {
      const Dev = MfDevice();
      const dev = await Dev.findOne({ userId: String(u._id), deviceId: b.deviceId });
      if (!dev) {
        const created = await Dev.create({ userId: String(u._id), deviceId: b.deviceId, status: 'pending', ...b.device, lastSeenAt: now, createdAt: now });
        throw new AppError('DEVICE_NOT_APPROVED', { pendingDeviceId: String(created._id) });
      }
      if (dev.status !== 'approved') throw new AppError('DEVICE_NOT_APPROVED', { pendingDeviceId: String(dev._id) });
      dev.lastSeenAt = now;
      await dev.save();
    }
  }
  u.failedLogins = 0;
  u.lockedUntil = null;
  u.lastLoginAt = now;
  await u.save();
  const t = await issue(u, { client, deviceId: b.deviceId ?? null });
  await recordAudit({ actorId: String(u._id), action: 'mf.auth.login', entity: 'user', entityId: String(u._id), meta: { client } });
  return { ...t, client, user: await meOf({ id: String(u._id), role, branchIds: u.branchIds as string[] }) };
}

export async function refresh(token: string | undefined) {
  if (!token) throw new AppError('UNAUTHENTICATED');
  const now = ctx().clock.now();
  const S = MfSession();
  const h = sha256(token);
  const s = await S.findOne({ refreshHash: h });
  if (!s) {
    const reused = await S.findOne({ prevRefreshHash: h });
    if (reused && !reused.revokedAt) await S.updateOne({ _id: reused._id }, { $set: { revokedAt: now } });
    throw new AppError(reused ? 'REFRESH_REUSED' : 'UNAUTHENTICATED');
  }
  if (s.revokedAt || (s.expiresAt as Date) <= now) throw new AppError('UNAUTHENTICATED');
  const u = await MfUser().findById(s.userId);
  if (!u || !u.active) throw new AppError('UNAUTHENTICATED');
  const next = `mrt_${randomToken()}`;
  s.prevRefreshHash = h;
  s.refreshHash = sha256(next);
  s.lastUsedAt = now;
  await s.save();
  const { token: access, expiresAt } = await signAccessToken({ sub: String(u._id), sid: String(s._id), role: u.role as unknown as Role }, now, ctx().config.ACCESS_TOKEN_TTL_SEC, 'mf');
  return { accessToken: access, refreshToken: next, refreshTokenExpiresAt: s.expiresAt as Date, expiresIn: Math.round((expiresAt.getTime() - now.getTime()) / 1000), client: s.client, user: await meOf({ id: String(u._id), role: roleOf(u.role as string), branchIds: u.branchIds as string[] }) };
}

/** Linked admin (ADR-MF-002): a Howlader access token (aud fos) buys an MF session of the linked MF account. */
export async function exchange(bearer: string | undefined) {
  if (!bearer?.startsWith('Bearer ')) throw new AppError('UNAUTHENTICATED');
  const c = ctx();
  const claims = await verifyAccessToken(bearer.slice(7), c.clock.now(), 'fos');
  const fos = await c.ports.loadAuthUser?.(claims);
  if (!fos) throw new AppError('UNAUTHENTICATED');
  // Every Howlader super admin is automatically an MF super admin (owner decision 2026-12-05): linked, no password, created on first use.
  // A linked account that was deactivated on purpose stays deactivated (no new one is made).
  let u = await MfUser().findOne({ linkedFosUserId: claims.sub, active: true });
  if (!u && fos.role === 'super_admin' && !(await MfUser().exists({ linkedFosUserId: claims.sub }))) {
    const now = c.clock.now();
    u = await MfUser().create({
      name: { bn: fos.name.bn ?? fos.name.en ?? 'মালিক', en: fos.name.en ?? fos.name.bn ?? 'Owner' }, phone: `linked-${claims.sub}`, role: 'mf_super_admin', branchIds: [],
      employeeCode: fos.employeeCode || 'MF-OWNER', mustChangePassword: false, active: true, linkedFosUserId: claims.sub, createdAt: now, updatedAt: now,
    });
    await recordAudit({ actorId: String(u._id), action: 'mf.auth.super_admin_linked', entity: 'user', entityId: String(u._id), meta: { fosUserId: claims.sub } });
  }
  const linkable = (await settingValue<string[]>('mf.auth.linkableRoles', null)) ?? [];
  if (!u || !linkable.includes(u.role as string)) throw new AppError('NOT_LINKED');
  const t = await issue(u, { client: 'web', deviceId: null });
  await recordAudit({ actorId: String(u._id), action: 'mf.auth.exchange', entity: 'user', entityId: String(u._id), meta: { fosUserId: claims.sub } });
  return { ...t, user: await meOf({ id: String(u._id), role: roleOf(u.role as string), branchIds: u.branchIds as string[] }) };
}

export async function logout(a: MfActor) {
  await MfSession().updateOne({ _id: a.sessionId }, { $set: { revokedAt: ctx().clock.now() } });
  await recordAudit({ actorId: a.id, action: 'mf.auth.logout', entity: 'session', entityId: a.sessionId });
}

export async function changePassword(a: MfActor, current: string, next: string) {
  const u = await MfUser().findById(a.id);
  if (!u?.passwordHash || !(await verifyPassword(u.passwordHash, current))) throw new AppError('INVALID_CREDENTIALS');
  if (next.length < 8) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'next', message: 'min 8 characters' }] });
  u.passwordHash = await hashPassword(next);
  u.mustChangePassword = false;
  await u.save();
  await MfSession().updateMany({ userId: a.id, _id: { $ne: a.sessionId }, revokedAt: null }, { $set: { revokedAt: ctx().clock.now() } });
  await recordAudit({ actorId: a.id, action: 'mf.auth.password_changed', entity: 'user', entityId: a.id });
}

export async function listSessions(a: MfActor, userId: string) {
  const rows = await MfSession().find({ userId, revokedAt: null, expiresAt: { $gt: ctx().clock.now() } }).sort({ lastUsedAt: -1 }).lean();
  return { items: rows.map((s) => ({ id: String(s._id), client: s.client ?? 'web', device: s.deviceId ?? undefined, lastUsedAt: s.lastUsedAt, current: String(s._id) === a.sessionId })) };
}
export async function revokeSession(a: MfActor, id: string, canManage: boolean) {
  const s = await MfSession().findById(id);
  if (!s || (s.userId !== a.id && !canManage)) throw new AppError('NOT_FOUND');
  s.revokedAt = ctx().clock.now();
  await s.save();
  await recordAudit({ actorId: a.id, action: 'mf.auth.session_revoked', entity: 'session', entityId: id });
}
export { hasAllBranches, MF_FLAGS };
export type { FastifyReply };
