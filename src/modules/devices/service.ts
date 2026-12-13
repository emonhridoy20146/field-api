import { Schema, model, type ClientSession } from 'mongoose';
import { keysetFilter, keysetPage } from '../../core/http/keyset.js';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { isOid, withTransaction } from '../../core/db/index.js';
import { branchQuery, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import type { RequestMeta } from '../../core/http/router.js';
import * as audit from '../audit/index.js';
import { getUser, type UserView } from '../users/index.js';
import { isEnabledForUser } from '../flags/index.js';
import { getSetting } from '../settings/index.js';
import { revokeForDevice, type DeviceInfo } from '../auth/index.js';

const deviceSchema = new Schema(
  {
    deviceId: { type: String, required: true },
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    model: String,
    manufacturer: String,
    androidVersion: String,
    appVersion: String,
    status: { type: String, enum: ['active', 'pending_approval', 'unbound'], default: 'active' },
    boundAt: Date,
    unboundAt: { type: Date, default: null },
    /** 1.79.0 (FR-AUTH-011): `admin` = an office user removed this phone (it then needs approval again), `system` = limit/replaced. */
    unboundBy: { type: String, default: null },
    /** 1.79.0 (ADR-082): when this phone was off the account (last 20), to flag money recorded on it meanwhile. */
    revokedPeriods: { type: [{ _id: false, from: Date, to: { type: Date, default: null } }], default: undefined },
    lastSeenAt: Date,
    rooted: { type: Boolean, default: false },
    emulator: { type: Boolean, default: false },
    fcmToken: { type: String, default: null },
    /** 1.102.0: false = the phone reported approximate location only (from location state events); null = never reported. */
    precise: { type: Boolean, default: null },
    preciseAt: { type: Date, default: null },
  },
  { collection: 'devices', versionKey: false, timestamps: true },
);
const DeviceModel = model('Device', deviceSchema);

type Row = Record<string, unknown> & { _id: { toHexString(): string } };
const view = (d: Row) => ({
  id: d._id.toHexString(),
  deviceId: d.deviceId as string,
  userId: d.userId as string,
  model: (d.model as string) ?? '',
  androidVersion: (d.androidVersion as string) ?? '',
  appVersion: (d.appVersion as string) ?? '',
  boundAt: d.boundAt ? (d.boundAt as Date).toISOString() : '',
  lastSeenAt: d.lastSeenAt ? (d.lastSeenAt as Date).toISOString() : '',
  rooted: !!d.rooted,
  emulator: !!d.emulator,
  status: d.status as 'active' | 'pending_approval' | 'unbound',
  likelyReinstall: false,
  precise: (d.precise ?? null) as boolean | null,
});

/** Takes a phone off its account and opens a revoked period (once: an unbound phone stays as it was). */
async function setUnbound(filter: Record<string, unknown>, now: Date, by: 'admin' | 'system', session?: ClientSession): Promise<void> {
  await DeviceModel.updateOne(
    { ...filter, status: { $ne: 'unbound' } },
    { $set: { status: 'unbound', unboundAt: now, unboundBy: by, fcmToken: null }, $push: { revokedPeriods: { $each: [{ from: now, to: null }], $slice: -20 } } },
    { session },
  );
}

/** Closes the open revoked period of a phone that is active again. */
async function closeRevokedPeriod(deviceId: string, now: Date, session?: ClientSession): Promise<void> {
  await DeviceModel.updateOne({ deviceId, revokedPeriods: { $elemMatch: { to: null } } }, { $set: { 'revokedPeriods.$.to': now } }, { session });
}

const asSubject = (u: UserView) => ({ id: u.id, role: u.role, branchIds: u.branchIds }) as unknown as AuthUser;

/**
 * 1.51.0 (ADR-069): in the staff app every role is device-bound except the roles listed in
 * `devices.multiDeviceRoles` (default super_admin). A role added later is bound without editing the setting.
 */
export function isDeviceBound(role: string, multiDeviceRoles: readonly string[]): boolean {
  return !multiDeviceRoles.includes(role);
}

/**
 * FR-AUTH-007 login guard: a bound app user has at most N active devices (default 1).
 * First device binds automatically; a new device needs manager approval.
 */
export async function loginGuard(p: { user: UserView; client: 'app' | 'web'; deviceId: string | null; deviceInfo: DeviceInfo }): Promise<void> {
  if (p.client !== 'app') return;
  if (!(await isEnabledForUser('module.devices', asSubject(p.user)))) return;
  if (!isDeviceBound(p.user.role, await getSetting<string[]>('devices.multiDeviceRoles'))) return;
  if (!p.deviceId) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'X-Device-Id', message: 'Device id header required' }] });
  const now = ctx().clock.now();
  const existing = await DeviceModel.findOne({ deviceId: p.deviceId }).lean();
  const max = await getSetting<number>('devices.maxPerUser');
  // 1.79.0 (FR-AUTH-011): a phone the office removed from this account does not bind itself again at the next
  // password login (that undid the removal); it waits for a manager's approval like a new phone.
  const removedByOffice = existing?.status === 'unbound' && existing.userId === p.user.id && existing.unboundBy === 'admin';
  if (existing && existing.userId === p.user.id && existing.status === 'active') {
    await DeviceModel.updateOne({ _id: existing._id }, { $set: { lastSeenAt: now, appVersion: p.deviceInfo.appVersion ?? existing.appVersion } });
    await unbindOverLimit(p.user, existing._id, max);
    return;
  }
  const active = await DeviceModel.countDocuments({ userId: p.user.id, status: 'active' });
  const fields = { userId: p.user.id, branchId: p.user.branchIds[0] ?? null, ...p.deviceInfo, lastSeenAt: now };
  if (active < max && !removedByOffice && (!existing || existing.status !== 'active')) {
    // the binding and its audit entry commit together (FR-AUD-001)
    const deviceId = p.deviceId;
    await withTransaction(async (session) => {
      await DeviceModel.updateOne({ deviceId }, { $set: { ...fields, status: 'active', boundAt: now, unboundAt: null, unboundBy: null } }, { upsert: true, session });
      await closeRevokedPeriod(deviceId, now, session);
      await audit.record({ actor: { id: p.user.id, role: p.user.role }, action: 'device.bound', entity: 'device', entityId: p.deviceId, branchId: fields.branchId, after: p.deviceInfo }, session);
    });
    await ctx().bus.emit('device.bound', { userId: p.user.id, deviceId: p.deviceId });
    return;
  }
  const pending = await DeviceModel.findOneAndUpdate(
    { deviceId: p.deviceId },
    { $set: { ...fields, status: 'pending_approval' } },
    { upsert: true, new: true, projection: { _id: 1 } },
  ).lean();
  // Ask the managers once per pending device, not on every retry of the login (1.47.0).
  if (existing?.status !== 'pending_approval' || existing.userId !== p.user.id)
    await ctx().bus.emit('device.approval_requested', { userId: p.user.id, deviceId: p.deviceId, branchId: fields.branchId });
  // 1.47.0: `pendingDeviceId` is the id an admin approves (POST /devices/{id}/approve); the app can show it.
  throw new AppError('DEVICE_NOT_APPROVED', { pendingDeviceId: pending!._id.toHexString(), deviceId: p.deviceId, status: 'pending_approval', maxActiveDevices: max });
}

/**
 * 1.51.0 (ADR-069): a user whose role was not bound before (area / branch manager, viewer) may already have several
 * "active" rows, made by the push-token registration of each phone. The phone they log in with keeps its place;
 * the others beyond devices.maxPerUser (least recently seen first) are unbound and their sessions end, so their next
 * login needs approval like a field staff's new phone. Also settles a lowered devices.maxPerUser.
 */
async function unbindOverLimit(user: UserView, keepId: unknown, maxSetting: number): Promise<void> {
  const max = Math.max(1, maxSetting);
  const others = await DeviceModel.find({ userId: user.id, status: 'active', _id: { $ne: keepId } }).sort({ lastSeenAt: 1 }).lean();
  const extra = others.slice(0, Math.max(0, others.length - max + 1));
  if (!extra.length) return;
  const now = ctx().clock.now();
  for (const old of extra) {
    await withTransaction(async (session) => {
      await setUnbound({ _id: old._id, status: 'active' }, now, 'system', session);
      await audit.record({ actor: null, action: 'device.unbound', entity: 'device', entityId: old.deviceId, branchId: old.branchId ?? null, before: { status: 'active' }, after: { status: 'unbound', keptOnLoginOfUser: user.id }, reason: 'device_limit' }, session);
    });
    await revokeForDevice(old.deviceId, 'device_limit');
    await ctx().bus.emit('device.unbound', { userId: user.id, deviceId: old.deviceId });
  }
}

const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/**
 * 1.47.0 (ADR-064): a hint for the admin, never an approval. A pending device is "probably a reinstall" when the
 * user has exactly one active device, both report the same non-empty model and Android version, and the active one
 * has not been seen for `devices.reinstallHintIdleDays` days (0 = hint off, the default).
 */
export function isLikelyReinstall(pending: { model?: unknown; androidVersion?: unknown }, actives: { model?: unknown; androidVersion?: unknown; lastSeenAt?: Date | null }[], idleDays: number, now: Date): boolean {
  if (idleDays <= 0 || actives.length !== 1) return false;
  const old = actives[0]!;
  if (!norm(pending.model) || norm(pending.model) !== norm(old.model)) return false;
  if (!norm(pending.androidVersion) || norm(pending.androidVersion) !== norm(old.androidVersion)) return false;
  const seen = old.lastSeenAt ? old.lastSeenAt.getTime() : 0;
  return now.getTime() - seen >= idleDays * 86400_000;
}

async function inScope(actor: AuthUser, userId: string): Promise<boolean> {
  const u = await getUser(userId);
  return !!u && (hasAllBranches(actor) || u.branchIds.some((b) => actor.branchIds.includes(b)));
}

export async function list(actor: AuthUser, q: { branchId?: string | undefined; userId?: string | undefined; limit?: number | undefined; cursor?: string | undefined }) {
  const filter: Record<string, unknown> = {};
  if (q.userId) filter.userId = q.userId;
  // Audit 2026-12-13 (item 8): a branch out of the caller's scope gives an empty list (it used to fall back to all of
  // the caller's branches, which answered a different question than the one asked).
  if (!hasAllBranches(actor) && q.branchId && !actor.branchIds.includes(q.branchId)) return { items: [], next: null };
  if (!hasAllBranches(actor)) filter.branchId = q.branchId ?? { $in: actor.branchIds };
  else if (q.branchId) filter.branchId = q.branchId;
  const limit = q.limit ?? 500;
  const found = (await DeviceModel.find({ ...filter, ...keysetFilter('updatedAt', q.cursor) }).sort({ updatedAt: -1, _id: -1 }).limit(limit + 1).lean()) as unknown as (Row & { _id: { toHexString(): string }; updatedAt: Date })[];
  const { page: rows, next } = keysetPage(found, limit, 'updatedAt');
  const out = rows.map((r) => view(r as unknown as Row));
  const idleDays = await getSetting<number>('devices.reinstallHintIdleDays');
  const pendingUsers = [...new Set(rows.filter((r) => r.status === 'pending_approval').map((r) => r.userId))];
  if (idleDays > 0 && pendingUsers.length) {
    const actives = await DeviceModel.find({ userId: { $in: pendingUsers }, status: 'active' }).lean();
    const now = ctx().clock.now();
    rows.forEach((r, i) => {
      if (r.status === 'pending_approval') out[i]!.likelyReinstall = isLikelyReinstall(r as { model?: unknown; androidVersion?: unknown }, actives.filter((a) => a.userId === r.userId), idleDays, now);
    });
  }
  return { items: out, next };
}

async function load(actor: AuthUser, id: string) {
  if (!isOid(id)) throw notFound('device');
  const d = await DeviceModel.findById(id).lean();
  if (!d || !(await inScope(actor, d.userId))) throw notFound('device');
  return d;
}

export async function unbind(actor: AuthUser, id: string, reason: string, meta: RequestMeta) {
  const d = await load(actor, id);
  await withTransaction(async (session) => {
    await setUnbound({ _id: d._id }, ctx().clock.now(), 'admin', session);
    // An already unbound phone is still marked as removed by the office (it must not bind itself again).
    await DeviceModel.updateOne({ _id: d._id }, { $set: { unboundBy: 'admin', fcmToken: null } }, { session });
    await audit.record({ actor, action: 'device.unbound', entity: 'device', entityId: d.deviceId, branchId: d.branchId ?? null, before: { status: d.status }, after: { status: 'unbound' }, reason, meta }, session);
  });
  // after the commit: the phone is unbound whatever happens here, and revoking again is harmless
  await revokeForDevice(d.deviceId, 'device_unbound');
  await ctx().bus.emit('device.unbound', { userId: d.userId, deviceId: d.deviceId });
  return { id, status: 'unbound' };
}

export async function approve(actor: AuthUser, id: string, meta: RequestMeta) {
  const d = await load(actor, id);
  const now = ctx().clock.now();
  // The state change is atomic, so two managers approving at once (or a double click) bind it once; the second
  // answers the same 200 and changes nothing (1.47.0).
  const max = Math.max(1, await getSetting<number>('devices.maxPerUser'));
  // The approval, the phones it replaces and the audit entry commit together (FR-AUD-001).
  const replaced = await withTransaction(async (session) => {
    const won = await DeviceModel.updateOne({ _id: d._id, status: 'pending_approval' }, { $set: { status: 'active', boundAt: now, unboundAt: null, unboundBy: null } }, { session });
    if (won.modifiedCount === 0) return null;
    await closeRevokedPeriod(d.deviceId, now, session);
    // The approved device replaces the least recently seen active ones, so the user stays within devices.maxPerUser
    // (default 1: the old phone is unbound and its sessions end).
    const others = await DeviceModel.find({ userId: d.userId, status: 'active', _id: { $ne: d._id } }, null, { session }).sort({ lastSeenAt: 1 }).lean();
    const out = others.slice(0, Math.max(0, others.length - max + 1));
    for (const old of out) await setUnbound({ _id: old._id }, now, 'system', session);
    await audit.record({ actor, action: 'device.approved', entity: 'device', entityId: d.deviceId, branchId: d.branchId ?? null, before: { status: 'pending_approval' }, after: { status: 'active', replacedDeviceIds: out.map((o) => o.deviceId) }, meta }, session);
    return out;
  });
  if (!replaced) {
    const cur = await DeviceModel.findById(d._id, { status: 1 }).lean();
    if (cur?.status === 'active') return { id, status: 'active' };
    throw new AppError('INVALID_STATE', { reason: 'NOT_PENDING' });
  }
  for (const old of replaced) await revokeForDevice(old.deviceId, 'replaced_by_new_device');
  for (const old of replaced) await ctx().bus.emit('device.unbound', { userId: old.userId, deviceId: old.deviceId });
  await ctx().bus.emit('device.bound', { userId: d.userId, deviceId: d.deviceId });
  return { id, status: 'active' };
}

export async function registerPushToken(user: AuthUser, deviceId: string, fcmToken: string) {
  const now = ctx().clock.now();
  // Token belongs to one device; clear it elsewhere (reinstalls reuse tokens rarely, but be safe).
  await DeviceModel.updateMany({ fcmToken, deviceId: { $ne: deviceId } }, { $set: { fcmToken: null } });
  const existing = await DeviceModel.findOne({ deviceId }).lean();
  if (existing && existing.userId !== user.id) throw notFound('device');
  if (existing) {
    await DeviceModel.updateOne({ deviceId, userId: user.id }, { $set: { fcmToken, lastSeenAt: now } });
    return;
  }
  // No row yet. A role that needs an approved phone (FR-AUTH-007) never gets one here: this used to insert an
  // `active` device for whatever id the caller named, so a web session (no device) could register a second phone
  // and then sign in on it without a manager's approval. Their phone gets its row at login (`loginGuard`).
  if (await isEnabledForUser('module.devices', user)) {
    if (isDeviceBound(user.role, await getSetting<string[]>('devices.multiDeviceRoles'))) return;
  }
  await DeviceModel.updateOne(
    { deviceId },
    { $set: { fcmToken, lastSeenAt: now }, $setOnInsert: { userId: user.id, branchId: user.branchIds[0] ?? null, status: 'active', boundAt: now } },
    { upsert: true },
  );
}

/** FCM tokens for users' active devices (notifications module). */
export async function pushTokensFor(userIds: string[]): Promise<{ userId: string; token: string; deviceId: string }[]> {
  const rows = await DeviceModel.find({ userId: { $in: userIds }, status: 'active', fcmToken: { $ne: null } }).lean();
  return rows.map((r) => ({ userId: r.userId, token: r.fcmToken!, deviceId: r.deviceId }));
}

export async function dropPushToken(token: string): Promise<void> {
  await DeviceModel.updateMany({ fcmToken: token }, { $set: { fcmToken: null } });
}

export async function touch(deviceId: string, appVersion?: string | null): Promise<void> {
  await DeviceModel.updateOne({ deviceId }, { $set: { lastSeenAt: ctx().clock.now(), ...(appVersion ? { appVersion } : {}) } });
}


/**
 * 1.49.0 (ADR-067): may this device still send data for this user? False when the device is known and is not an
 * active device of this user (pending, unbound, or someone else's). Unknown devices pass: users outside device binding
 * (module off, role not bound) have no row, and binding is enforced at login.
 */
export async function deviceAllowed(userId: string, deviceId: string): Promise<boolean> {
  const d = await DeviceModel.findOne({ deviceId }, { userId: 1, status: 1 }).lean();
  return !d || (d.userId === userId && d.status === 'active');
}

/** 1.79.0 (FR-AUTH-011): is this phone taken off this user's account? Checked on every app request (auth). */
export async function deviceRevoked(userId: string, deviceId: string): Promise<boolean> {
  return !!(await DeviceModel.exists({ deviceId, userId, status: 'unbound' }));
}

/**
 * 1.79.0 (ADR-082): was this phone off this user's account at `at`? A collection recorded on it then (offline, before
 * the phone heard) goes to a manager instead of the ERP.
 */
export async function deviceRevokedAt(userId: string, deviceId: string, at: Date): Promise<boolean> {
  return !!(await DeviceModel.exists({ deviceId, userId, revokedPeriods: { $elemMatch: { from: { $lte: at }, $or: [{ to: null }, { to: { $gt: at } }] } } }));
}

/** 1.63.0 (GET /admin/summary): new phones waiting for a manager's approval in the caller's scope. */
export async function pendingApprovalCount(user: AuthUser, branchId: string | undefined): Promise<number> {
  return DeviceModel.countDocuments({ ...branchQuery(user, branchId), status: 'pending_approval' });
}

/**
 * 1.102.0 (admin-web request): the location module reports a phone's precise / approximate permission as the event
 * `location.precision_reported`; it is kept on that device row so System → devices can show "approximate only".
 * An older report never overwrites a newer one. Does not touch `updatedAt` (the device list's order).
 */
export async function onPrecisionReported(p: Record<string, unknown>): Promise<void> {
  if (typeof p.deviceId !== 'string' || typeof p.userId !== 'string' || typeof p.precise !== 'boolean' || typeof p.at !== 'string') return;
  const at = new Date(p.at);
  await DeviceModel.updateOne({ deviceId: p.deviceId, userId: p.userId, $or: [{ preciseAt: null }, { preciseAt: { $lt: at } }] }, { $set: { precise: p.precise, preciseAt: at } }, { timestamps: false });
}
