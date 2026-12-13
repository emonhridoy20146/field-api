import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { isOid, withTransaction } from '../../core/db/index.js';
import type { ClientSession } from 'mongoose';
import { hashPassword, normalizeBdPhone, randomToken, sha256, verifyPassword } from '../../core/security/crypto.js';
import { signAccessToken } from '../../core/security/jwt.js';
import { OFFICE_ADMIN_ROLES, isSuperAdmin, sharesBranch, type AuthUser, type Role } from '../../core/security/types.js';
import type { RequestMeta } from '../../core/http/router.js';
import * as audit from '../audit/index.js';
import { changeOwnPassword, findForLogin, getUser, loadAuthUser, markLogin, type UserView } from '../users/index.js';
import { attendanceRequired } from '../attendance/index.js';
import { effectivePermissions } from '../rbac/index.js';
import { flagsFor } from '../flags/index.js';
import { getSetting } from '../settings/index.js';
import { LoginAttemptModel, SessionModel, TrackingTokenModel } from './models/session.model.js';

export type LoginGuard = (ctx: { user: UserView; client: 'app' | 'web'; deviceId: string | null; deviceInfo: DeviceInfo }) => Promise<void>;
export interface DeviceInfo {
  model?: string | null;
  manufacturer?: string | null;
  androidVersion?: string | null;
  appVersion?: string | null;
}

const guards: LoginGuard[] = [];
/** Other modules (devices) may veto a login, e.g. 403 DEVICE_NOT_APPROVED. */
export function registerLoginGuard(g: LoginGuard): void {
  guards.push(g);
}

/**
 * 1.79.0 (FR-AUTH-011, ADR-082): is this phone taken off this user's account (unbound)? The devices module plugs it
 * in (it depends on auth, not the reverse). Until then no phone counts as revoked.
 */
export type DeviceRevokedCheck = (userId: string, deviceId: string) => Promise<boolean>;
let deviceRevoked: DeviceRevokedCheck = async () => false;
export function registerDeviceRevokedCheck(f: DeviceRevokedCheck): void {
  deviceRevoked = f;
}

type SessionLean = { _id: { toHexString(): string }; userId: string; client: string; deviceId?: string | null };

/**
 * 1.79.0 (FR-AUTH-011): why this session's owner may not use the API any more, as a specific 401 the app acts on
 * (stop, sign out, keep the unsynced queue) instead of trying to refresh. Read from the CURRENT state, so a user or
 * phone that was re-enabled since gets the plain 401 and simply logs in again. Null = no specific reason.
 */
async function accessBlock(s: SessionLean): Promise<AppError | null> {
  const u = await getUser(s.userId);
  if (u && !u.active) return new AppError('ACCOUNT_DISABLED');
  if (s.client === 'app' && s.deviceId && (await deviceRevoked(s.userId, s.deviceId))) return new AppError('DEVICE_REVOKED');
  return null;
}

/** Refresh is how a disabled phone tries to come back: audited once per attempt (per-request 401s are not). */
async function denyRefresh(s: SessionLean, e: AppError, meta: RequestMeta): Promise<never> {
  await audit.record({ actor: { id: s.userId, role: null }, action: 'auth.access_denied', entity: 'session', entityId: s._id.toHexString(), after: { code: e.code, client: s.client, deviceId: s.deviceId ?? null }, meta });
  throw e;
}

let dummy: Promise<string> | null = null;
const dummyHash = () => (dummy ??= hashPassword(randomToken()));

/** FR-AUTH-005: an account locks after this many failures in the window. */
const LOCK_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60_000;

/**
 * Time the key unlocks, or null. `threshold` failures inside the window lock the key until the newest of them
 * is a full window old. A threshold of 0 or less turns the key off.
 */
async function lockedUntil(key: string, threshold: number): Promise<Date | null> {
  if (threshold <= 0) return null;
  const since = new Date(ctx().clock.now().getTime() - LOCK_WINDOW_MS);
  const fails = await LoginAttemptModel.find({ key, success: false, at: { $gte: since } }).sort({ at: -1 }).limit(threshold).lean();
  return fails.length >= threshold ? new Date(fails[0]!.at.getTime() + LOCK_WINDOW_MS) : null;
}

function lockedError(until: Date, scope: 'account' | 'ip'): AppError {
  const retryAfterSec = Math.max(1, Math.ceil((until.getTime() - ctx().clock.now().getTime()) / 1000));
  return new AppError('ACCOUNT_LOCKED', { until: until.toISOString(), retryAfterSec, scope });
}

/**
 * 1.47.0 (ADR-064): a user whose IP is locked may still log in from a device or browser that already had a
 * session of theirs: the app's X-Device-Id of an earlier session, or admin-web's refresh cookie. Staff behind one
 * office or carrier NAT share an IP, so a stranger's mistakes must not lock them out; an attacker who guesses
 * passwords across accounts from that IP has neither, so the IP lock still stops them.
 */
async function knownClient(userId: string, deviceId: string | null, cookieToken: string | undefined): Promise<boolean> {
  if (deviceId && (await SessionModel.exists({ userId, deviceId }))) return true;
  if (cookieToken) {
    const h = sha256(cookieToken);
    if (await SessionModel.exists({ userId, $or: [{ refreshTokenHash: h }, { previousTokenHashes: h }] })) return true;
  }
  return false;
}

export interface LoginInput {
  phone?: string | undefined;
  username?: string | undefined;
  password: string;
  client: 'app' | 'web';
  /** admin-web's fos_rt cookie, if the browser still has one (only used to recognise a known browser). */
  cookieToken?: string | undefined;
}

/** How long a token that was just rotated away is still answered with its successor (1.86.0). */
export const REFRESH_GRACE_MS = 60_000;

/**
 * The key that seals a successor: HMAC-SHA256 of the previous token under a key derived from the server's signing key
 * (JWT_PRIVATE_KEY, from the environment). Opening it needs both the previous token (never stored, only its sha256)
 * and the server secret, so neither a copy of the database nor a stolen old token alone reveals the successor.
 */
function graceKey(previous: string): Buffer {
  const server = createHash('sha256').update(`refresh-grace-key:${ctx().config.JWT_PRIVATE_KEY ?? ''}`).digest();
  return createHmac('sha256', server).update(previous).digest();
}

/** The successor sealed for the holder of the previous token (AES-256-GCM); deleted when the grace ends. */
function seal(successor: string, previous: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', graceKey(previous), iv);
  const body = Buffer.concat([c.update(successor, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
function open(box: string, key: Buffer): string | null {
  try {
    const [iv, tag, body] = box.split('.').map((x) => Buffer.from(x, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', key, iv!);
    d.setAuthTag(tag!);
    return Buffer.concat([d.update(body!), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
function unseal(box: string, previous: string): string | null {
  // A box sealed before the server-secret key (#146 builds) still opens in the minute after the deploy, so that token
  // gets its grace answer and not a 409 (staff-app build 372 signs out on 409). Such boxes are wiped after 60 s.
  return open(box, graceKey(previous)) ?? open(box, createHash('sha256').update(`refresh-grace:${previous}`).digest());
}

/** Deletes the sealed successors whose grace is over (job `auth.grace-wipe`, every 5 minutes). Returns how many. */
export async function wipeEndedGrace(): Promise<number> {
  const r = await SessionModel.updateMany({ 'grace.box': { $type: 'string' }, 'grace.until': { $lte: ctx().clock.now() } }, { $set: { 'grace.box': null } });
  return r.modifiedCount;
}

/** Raised inside issueTokens when another refresh of the same token won; `refresh` then looks at the grace. */
class LostRotation extends Error {}

async function issueTokens(user: UserView, client: 'app' | 'web', meta: RequestMeta, familyId?: string, prev?: { id: string; hashes: string[]; token?: string }, reuse?: { refreshToken: string; expiresAt: Date }) {
  const cfg = ctx().config;
  const now = ctx().clock.now();
  const refreshToken = reuse?.refreshToken ?? `rt_${randomToken(32)}`;
  const ttlMs = client === 'app' ? cfg.REFRESH_TOKEN_TTL_DAYS_APP * 86400_000 : cfg.REFRESH_TOKEN_TTL_HOURS_WEB * 3600_000;
  const expiresAt = reuse?.expiresAt ?? new Date(now.getTime() + ttlMs);
  let sessionId: string;
  if (prev && reuse) {
    // The successor was issued already (grace): a new access token only, no second rotation.
    sessionId = prev.id;
  } else if (prev) {
    sessionId = prev.id;
    // Atomic on the token being rotated: two refreshes of the same token used to both "win", and the first one's new
    // token was then unknown (that client was signed out at its next refresh) and reuse was never detected.
    const r = await SessionModel.updateOne(
      { _id: prev.id, refreshTokenHash: prev.hashes[0], revokedAt: null },
      {
        $set: {
          refreshTokenHash: sha256(refreshToken),
          lastUsedAt: now,
          expiresAt,
          ip: meta.ip,
          grace: prev.token ? { hash: prev.hashes[0], until: new Date(now.getTime() + REFRESH_GRACE_MS), box: seal(refreshToken, prev.token), expiresAt } : null,
        },
        $push: { previousTokenHashes: { $each: prev.hashes, $slice: -20 } },
      },
    );
    if (r.modifiedCount !== 1) throw new LostRotation();
  } else {
    const s = await SessionModel.create({
      userId: user.id,
      familyId: familyId ?? randomUUID(),
      refreshTokenHash: sha256(refreshToken),
      deviceId: meta.deviceId,
      client,
      userAgent: meta.userAgent,
      ip: meta.ip,
      lastUsedAt: now,
      expiresAt,
    });
    sessionId = s._id.toHexString();
  }
  const access = await signAccessToken({ sub: user.id, sid: sessionId, role: user.role }, now, cfg.ACCESS_TOKEN_TTL_SEC);
  const authUser = (await loadAuthUser(user.id, sessionId, client, meta.deviceId))!;
  return {
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt.toISOString(),
    refreshToken,
    refreshTokenExpiresAt: expiresAt.toISOString(),
    user,
    ...(await permissionSnapshot(authUser)),
    serverTime: now.toISOString(),
  };
}

export async function login(input: LoginInput, meta: RequestMeta, deviceInfo: DeviceInfo) {
  const ident = input.phone ?? input.username ?? '';
  // One key per account however the phone is written: the lookup below accepts 017…, 88017…, +88017… and dashes
  // anywhere, and a key built from the raw text gave each spelling its own five attempts (no lock at all).
  const acctKey = `acct:${(input.phone ? normalizeBdPhone(input.phone) : null) ?? ident.replace(/\s/g, '').toLowerCase()}`;
  const ipKey = `ip:${meta.ip}`;
  // FR-AUTH-005: the account lock (5 / 15 min) always applies. The IP lock has a much higher threshold (setting
  // auth.ipLockFailures, default 50) and does not stop a known device or browser of the user (ADR-064).
  const acctUntil = await lockedUntil(acctKey, LOCK_FAILURES);
  if (acctUntil) throw lockedError(acctUntil, 'account');
  const ipUntil = await lockedUntil(ipKey, await getSetting<number>('auth.ipLockFailures'));
  const found = await findForLogin({ phone: input.phone, username: input.username });
  if (ipUntil && !(found && (await knownClient(found.view.id, meta.deviceId, input.cookieToken)))) {
    // Same answer whether or not the user exists or the password is right: no oracle for a locked IP.
    throw lockedError(ipUntil, 'ip');
  }
  // Always run one argon2 verification so unknown users take as long as known ones.
  const ok = (await verifyPassword(found?.passwordHash ?? (await dummyHash()), input.password)) && !!found;
  const at = ctx().clock.now();
  if (!found || !ok || !found.view.active) {
    await LoginAttemptModel.insertMany([
      { key: acctKey, at, success: false },
      { key: ipKey, at, success: false },
    ]);
    await audit.record({ actor: found ? { id: found.view.id, role: found.view.role } : null, action: 'auth.login_failed', entity: 'user', entityId: found?.view.id ?? null, branchId: found?.view.branchIds[0] ?? null, after: { identifier: acctKey.slice(0, 9) + '…', ...(found && ok && !found.view.active ? { reason: 'ACCOUNT_DISABLED' } : {}) }, meta });
    await ctx().bus.emit('auth.login_failed', { userId: found?.view.id ?? null });
    // 1.79.0 (FR-AUTH-011): with the right password, say that the account is off (no oracle: the password is known).
    if (found && ok && !found.view.active) throw new AppError('ACCOUNT_DISABLED');
    throw new AppError('INVALID_CREDENTIALS');
  }
  for (const g of guards) await g({ user: found.view, client: input.client, deviceId: meta.deviceId, deviceInfo });
  await LoginAttemptModel.create({ key: acctKey, at, success: true });
  await markLogin(found.view.id);
  const tokens = await issueTokens(found.view, input.client, meta);
  await audit.record({ actor: found.view, action: 'auth.login', entity: 'user', entityId: found.view.id, branchId: found.view.branchIds[0] ?? null, after: { client: input.client }, meta });
  await ctx().bus.emit('auth.login', { userId: found.view.id, client: input.client, deviceId: meta.deviceId, deviceInfo });
  return tokens;
}

export async function refresh(token: string | undefined, meta: RequestMeta) {
  if (!token) throw new AppError('UNAUTHENTICATED');
  const hash = sha256(token);
  const now = ctx().clock.now();
  const s = await SessionModel.findOne({ refreshTokenHash: hash }).lean();
  if (!s) {
    // 1.86.0: rotated away a moment ago (an answer lost on the way, or another tab refreshed first): the same
    // successor again, sealed for this token, with a fresh access token. No second rotation, no sign-out.
    const g = await graceAnswer(hash, token, now, meta);
    if (g) return g;
    // Unknown token: if it matches a rotated one, the family is compromised → revoke all (FR-AUTH-002).
    const reused = await SessionModel.findOne({ previousTokenHashes: hash }).lean();
    if (reused) {
      await SessionModel.updateMany({ familyId: reused.familyId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: 'refresh_reuse' } });
      await audit.record({ actor: { id: reused.userId, role: null }, action: 'auth.refresh_reused', entity: 'session', entityId: reused._id.toHexString(), meta });
      await ctx().bus.emit('auth.session_revoked', { userId: reused.userId, reason: 'refresh_reuse' });
      throw new AppError('REFRESH_REUSED');
    }
    throw new AppError('UNAUTHENTICATED');
  }
  if (s.revokedAt || s.expiresAt <= now) {
    const why = s.revokedAt ? await accessBlock(s) : null;
    if (why) await denyRefresh(s, why, meta);
    throw new AppError('UNAUTHENTICATED');
  }
  const user = await getUser(s.userId);
  // FR-AUTH-011: a deactivated user or a removed phone never gets a new token, even before the sessions are revoked.
  const why = await accessBlock(s);
  if (why) await denyRefresh(s, why, meta);
  if (!user) throw new AppError('UNAUTHENTICATED');
  try {
    return await issueTokens(user, s.client as 'app' | 'web', { ...meta, deviceId: s.deviceId ?? null }, s.familyId, { id: s._id.toHexString(), hashes: [s.refreshTokenHash], token });
  } catch (e) {
    if (!(e instanceof LostRotation)) throw e;
    // Another refresh of this very token won a moment ago: answer with its successor.
    const g = await graceAnswer(hash, token, now, meta);
    if (g) return g;
    throw new AppError('REFRESH_RACE');
  }
}

/** The successor of a token rotated away less than REFRESH_GRACE_MS ago, or null (then the usual rules apply). */
async function graceAnswer(hash: string, token: string, now: Date, meta: RequestMeta) {
  const s = await SessionModel.findOne({ 'grace.hash': hash, 'grace.until': { $gt: now }, revokedAt: null }).lean();
  if (!s?.grace?.box) return null;
  const successor = unseal(s.grace.box, token);
  if (!successor || sha256(successor) !== s.refreshTokenHash) return null; // rotated again since: not this one's
  if ((await accessBlock(s)) || s.expiresAt <= now) return null;
  const user = await getUser(s.userId);
  if (!user) return null;
  return issueTokens(user, s.client as 'app' | 'web', { ...meta, deviceId: s.deviceId ?? null }, s.familyId, { id: s._id.toHexString(), hashes: [] }, { refreshToken: successor, expiresAt: s.grace.expiresAt ?? s.expiresAt });
}

export async function logout(user: AuthUser, meta: RequestMeta) {
  // ADR-067 / ADR-069 (1.51.0): logging out stops the native location service of this session and this device only.
  // A super admin's other phones keep their sessions and tracking tokens.
  // the revocations and their audit entries commit together (FR-AUD-001)
  await withTransaction(async (session) => {
    await revoke(user.sessionId, 'logout', user, meta, session);
    if (user.deviceId) await revokeTrackingTokens({ userId: user.id, deviceId: user.deviceId }, 'logout', user, meta, session);
    await audit.record({ actor: user, action: 'auth.logout', entity: 'session', entityId: user.sessionId, meta }, session);
  });
}

async function revoke(sessionId: string, reason: string, actor?: AuthUser, meta?: RequestMeta, session?: ClientSession) {
  await SessionModel.updateOne({ _id: sessionId, revokedAt: null }, { $set: { revokedAt: ctx().clock.now(), revokedReason: reason } }, { session });
  await revokeTrackingTokens({ sessionId }, reason, actor, meta, session);
}

export async function revokeAllForUser(userId: string, reason: string, exceptSessionId?: string): Promise<number> {
  const r = await SessionModel.updateMany(
    { userId, revokedAt: null, ...(exceptSessionId ? { _id: { $ne: exceptSessionId } } : {}) },
    { $set: { revokedAt: ctx().clock.now(), revokedReason: reason } },
  );
  await revokeTrackingTokens({ userId, ...(exceptSessionId ? { sessionId: { $ne: exceptSessionId } } : {}) }, reason);
  if (r.modifiedCount) await ctx().bus.emit('auth.session_revoked', { userId, reason });
  return r.modifiedCount;
}

export async function revokeForDevice(deviceId: string, reason: string): Promise<void> {
  await SessionModel.updateMany({ deviceId, revokedAt: null }, { $set: { revokedAt: ctx().clock.now(), revokedReason: reason } });
  await revokeTrackingTokens({ deviceId }, reason);
}

// ---------------- tracking tokens (1.49.0, FR-LOC-013, ADR-067) ----------------

/** `details.reason` of the 401 a tracking token gets; the native service never refreshes, it keeps points buffered. */
export type TrackingTokenProblem = 'TRACKING_TOKEN_INVALID' | 'TRACKING_TOKEN_EXPIRED' | 'TRACKING_TOKEN_NOT_ALLOWED';
const trackingError = (reason: TrackingTokenProblem) => new AppError('UNAUTHENTICATED', { reason });
const TRACKING_TOKEN_RE = /^trk_[A-Za-z0-9_-]{40,60}$/;

/** Revokes the live tracking tokens matching `filter` and audits it once per affected user. */
async function revokeTrackingTokens(filter: Record<string, unknown>, reason: string, actor?: AuthUser, meta?: RequestMeta, session?: ClientSession): Promise<number> {
  const run = async (tx: ClientSession) => {
    const rows = await TrackingTokenModel.find({ ...filter, revokedAt: null }, { userId: 1 }, { session: tx }).lean();
    if (!rows.length) return 0;
    await TrackingTokenModel.updateMany({ _id: { $in: rows.map((r) => r._id) }, revokedAt: null }, { $set: { revokedAt: ctx().clock.now(), revokedReason: reason } }, { session: tx });
    const perUser = new Map<string, number>();
    for (const r of rows) perUser.set(r.userId, (perUser.get(r.userId) ?? 0) + 1);
    for (const [userId, count] of perUser)
      await audit.record({ actor: actor ?? null, action: 'auth.tracking_token_revoked', entity: 'user', entityId: userId, after: { reason, count }, ...(meta ? { meta } : {}) }, tx);
    return rows.length;
  };
  // the revocation and its audit entries commit together (FR-AUD-001); inside the caller's transaction when given
  return session ? run(session) : withTransaction(run);
}

/**
 * Issues a new tracking token for the caller's app session and revokes the previous one of this user and device
 * (rotation). The caller (location) decides who may have one and for how long.
 */
export async function issueTrackingToken(user: AuthUser, ttlHours: number, meta: RequestMeta): Promise<{ token: string; expiresAt: string }> {
  if (user.client !== 'app' || !user.deviceId || user.via === 'tracking') throw new AppError('FORBIDDEN', { reason: 'APP_ONLY' });
  const now = ctx().clock.now();
  const token = `trk_${randomToken(32)}`;
  const expiresAt = new Date(now.getTime() + ttlHours * 3600_000);
  const deviceId = user.deviceId;
  await withTransaction(async (session) => {
    const replaced = await TrackingTokenModel.updateMany({ userId: user.id, deviceId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: 'rotated' } }, { session });
    await TrackingTokenModel.create([{ userId: user.id, deviceId, sessionId: user.sessionId, tokenHash: sha256(token), expiresAt }], { session });
    await audit.record({ actor: user, action: 'auth.tracking_token_issued', entity: 'user', entityId: user.id, branchId: user.branchIds[0] ?? null, after: { deviceId, expiresAt: expiresAt.toISOString(), replaced: replaced.modifiedCount }, meta }, session);
  });
  return { token, expiresAt: expiresAt.toISOString() };
}

/**
 * Resolves `Authorization: Tracking <token>` to the user, or throws 401 with `details.reason`. The token must be
 * live, its session live and on the same device, and the user active. The device check is the caller's (location).
 */
export async function resolveTrackingToken(token: string): Promise<AuthUser> {
  if (!TRACKING_TOKEN_RE.test(token)) throw trackingError('TRACKING_TOKEN_INVALID');
  const now = ctx().clock.now();
  const t = await TrackingTokenModel.findOne({ tokenHash: sha256(token) }).lean();
  if (!t || t.revokedAt) throw trackingError('TRACKING_TOKEN_INVALID');
  if (t.expiresAt <= now) throw trackingError('TRACKING_TOKEN_EXPIRED');
  const s = isOid(t.sessionId) ? await SessionModel.findById(t.sessionId).lean() : null;
  if (!s || s.revokedAt || s.expiresAt <= now || s.userId !== t.userId || s.deviceId !== t.deviceId) throw trackingError('TRACKING_TOKEN_INVALID');
  const user = await loadAuthUser(t.userId, t.sessionId, 'app', t.deviceId);
  if (!user) throw trackingError('TRACKING_TOKEN_INVALID');
  await TrackingTokenModel.updateOne({ _id: t._id }, { $set: { lastUsedAt: now } });
  return { ...user, via: 'tracking' };
}

export async function changePassword(user: AuthUser, current: string, next: string, meta: RequestMeta) {
  // A wrong current password counts like a failed login (5 in 15 minutes lock it): with a stolen access token this
  // route was a way to guess the password with no lock at all.
  const key = `pwchange:${user.id}`;
  const until = await lockedUntil(key, LOCK_FAILURES);
  if (until) throw lockedError(until, 'account');
  try {
    await changeOwnPassword(user.id, current, next);
  } catch (e) {
    if (e instanceof AppError && e.code === 'INVALID_CREDENTIALS') {
      await LoginAttemptModel.create({ key, at: ctx().clock.now(), success: false });
      await audit.record({ actor: user, action: 'auth.login_failed', entity: 'user', entityId: user.id, branchId: user.branchIds[0] ?? null, after: { reason: 'PASSWORD_CHANGE_WRONG_CURRENT' }, meta });
    }
    throw e;
  }
  await revokeAllForUser(user.id, 'password_changed', user.sessionId);
  await audit.record({ actor: user, action: 'auth.password_changed', entity: 'user', entityId: user.id, branchId: user.branchIds[0] ?? null, meta });
}

export async function me(user: AuthUser) {
  const u = await getUser(user.id);
  return { user: u, ...(await permissionSnapshot(user)) };
}

/** Permissions, flags and (1.45.0, FR-ATT-014) whether the user must do attendance: login, refresh and /auth/me. */
async function permissionSnapshot(user: AuthUser) {
  const perms = await effectivePermissions(user);
  const flags = await flagsFor(user);
  return { permissions: [...perms].sort(), flags, attendanceRequired: attendanceRequired(perms, !!flags['module.attendance']) };
}

export async function listSessions(userId: string, currentSessionId: string) {
  const rows = await SessionModel.find({ userId, revokedAt: null, expiresAt: { $gt: ctx().clock.now() } }).sort({ lastUsedAt: -1 }).lean();
  return rows.map((s) => ({
    id: s._id.toHexString(),
    client: s.client,
    deviceId: s.deviceId ?? '',
    userAgent: s.userAgent ?? '',
    ip: s.ip ?? '',
    createdAt: (s as unknown as { createdAt: Date }).createdAt.toISOString(),
    lastUsedAt: s.lastUsedAt.toISOString(),
    current: s._id.toHexString() === currentSessionId,
  }));
}

/**
 * Whose sessions an actor may list and end besides their own (needs `device.manage`): people who share a branch, and
 * never an office admin role (super admin, area manager, branch manager) unless the actor is a super admin. The same
 * rule the users module has (ADR-065); without it the manager of a super admin's home branch could read that
 * person's IPs and device ids and sign them out at will.
 */
export function maySeeSessionsOf(actor: AuthUser, target: { id: string; role: Role; branchIds: string[] }): boolean {
  if (actor.id === target.id) return true;
  if (!sharesBranch(actor, target)) return false;
  return isSuperAdmin(actor) || !OFFICE_ADMIN_ROLES.includes(target.role);
}

export async function revokeSession(actor: AuthUser, sessionId: string, canManageOthers: boolean, meta: RequestMeta) {
  if (!isOid(sessionId)) throw notFound('session');
  const s = await SessionModel.findById(sessionId).lean();
  if (!s) throw notFound('session');
  if (s.userId !== actor.id) {
    const target = await getUser(s.userId);
    const inScope = !!target && maySeeSessionsOf(actor, target);
    if (!canManageOthers || !inScope) throw notFound('session');
  }
  await withTransaction(async (session) => {
    await revoke(sessionId, s.userId === actor.id ? 'self_revoked' : 'admin_revoked', actor, meta, session);
    await audit.record({ actor, action: 'auth.session_revoked', entity: 'session', entityId: sessionId, after: { userId: s.userId }, meta }, session);
  });
}

/**
 * Port for the core auth hook, on EVERY request (no cache): the session must be live, the user active and, for the
 * app, the phone still on the account. An access token issued before a deactivation or a phone removal is refused
 * at its next request with 401 ACCOUNT_DISABLED / DEVICE_REVOKED (FR-AUTH-011, ADR-082); other dead sessions get
 * the plain 401 (null).
 */
export async function resolveAuthUser(claims: { sub: string; sid: string }): Promise<AuthUser | null> {
  if (!isOid(claims.sid)) return null;
  const s = await SessionModel.findById(claims.sid).lean();
  if (!s || s.userId !== claims.sub) return null;
  const user = s.revokedAt ? null : await loadAuthUser(claims.sub, claims.sid, s.client as 'app' | 'web', s.deviceId ?? null);
  if (user && !(user.client === 'app' && user.deviceId && (await deviceRevoked(user.id, user.deviceId)))) return user;
  const why = await accessBlock(s);
  if (why) throw why;
  return null;
}
