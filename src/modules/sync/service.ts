import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound, toProblem } from '../../core/errors/index.js';
import { ChangeModel, currentSeq, feedBounds } from '../../core/changefeed/index.js';
import { withIdempotency, payloadHash } from '../../core/idempotency/index.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import type { RequestMeta } from '../../core/http/router.js';
import type { ModuleManifest, SyncEntityDef, SyncMutationDef, SyncMutationResult } from '../../core/module/types.js';
import { branchQuery, canSeeBranch, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import { isOid } from '../../core/db/index.js';
import { can, effectivePermissions, permissionsVersion } from '../rbac/index.js';
import { flagsFor, isEnabledForUser } from '../flags/index.js';
import { appSettings } from '../settings/index.js';
import { attendanceRequired } from '../attendance/index.js';
import { cashPositionOf } from '../cash/index.js';
import { myTarget } from '../targets/index.js';
import { getUser, getUsers } from '../users/index.js';
import { heartbeatStateOf } from '../location/index.js';
import { freshPull } from '../erp-gateway/index.js';
import { DeviceSyncStateModel } from './models/sync.model.js';

const now = () => ctx().clock.now();
const cursorOf = (seq: number) => `s_${seq}`;

function parseCursor(raw: string): number {
  const m = /^s_(\d{1,15})$/.exec(raw);
  if (!m) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'cursor', message: 'expected s_<number>' }] });
  return Number(m[1]);
}

/** Registries built from the manifests of enabled-by-flag modules, checked per call. */
function owners<T extends { entity: string }>(pick: (m: ModuleManifest) => T[] | undefined): Map<string, { def: T; manifest: ModuleManifest }> {
  const out = new Map<string, { def: T; manifest: ModuleManifest }>();
  for (const m of ctx().manifests) for (const def of pick(m) ?? []) out.set(def.entity, { def, manifest: m });
  return out;
}
const moduleOn = async (m: ModuleManifest, user: AuthUser) => !m.featureFlag || (await isEnabledForUser(m.featureFlag.key, user));

/** FR-ATT-016 (1.57.0): what the phone may report about itself on pull (query) or push (`deviceState`). */
export const deviceStateSchema = z
  .object({
    outboxPending: z.number().int().min(0).max(1_000_000).optional(),
    mediaPending: z.number().int().min(0).max(1_000_000).optional(),
    mediaFailed: z.number().int().min(0).max(1_000_000).optional(),
    locationPermission: z.enum(['always', 'while_in_use', 'denied']).optional(),
    gpsOn: z.boolean().optional(),
    batteryOptimized: z.boolean().optional(),
  })
  .strict();
export type DeviceStateInput = z.infer<typeof deviceStateSchema>;

/** Every reported field as its own `$set` path, so a later report without a field keeps the earlier value. */
function deviceStateSet(state: DeviceStateInput | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state ?? {})) if (v !== undefined) out[`deviceState.${k}`] = v;
  if (Object.keys(out).length) out['deviceState.reportedAt'] = now();
  return out;
}

async function touchState(user: AuthUser, set: Record<string, unknown>, meta?: { appVersion?: string | null }, state?: DeviceStateInput) {
  if (!user.deviceId) return;
  const $set = { branchId: user.branchIds[0] ?? null, lastSeenAt: now(), ...(meta?.appVersion ? { appVersion: meta.appVersion } : {}), ...set, ...deviceStateSet(state) };
  // A dotted path cannot be set inside a null `deviceState` (rows from before 1.57.0): start an empty object first.
  if (Object.keys($set).some((k) => k.startsWith('deviceState.'))) await DeviceSyncStateModel.updateOne({ deviceId: user.deviceId, userId: user.id, deviceState: null }, { $set: { deviceState: {} } });
  await DeviceSyncStateModel.updateOne({ deviceId: user.deviceId, userId: user.id }, { $set }, { upsert: true });
  // 1.58.0 (FR-LOC-015): the location module keeps the newest gps / permission / battery state for tracking health.
  if (state && (state.locationPermission !== undefined || state.gpsOn !== undefined || state.batteryOptimized !== undefined))
    await ctx().bus.emit('sync.device_state_reported', { userId: user.id, branchId: user.branchIds[0] ?? null, deviceId: user.deviceId, at: now(), locationPermission: state.locationPermission ?? null, gpsOn: state.gpsOn ?? null, batteryOptimized: state.batteryOptimized ?? null });
}

/** Things every sync response carries so the app converges without extra calls (FR-SYNC-001/004). */
async function envelope(user: AuthUser) {
  const flags = await flagsFor(user);
  const perms = await effectivePermissions(user);
  // Owner report 2026-12-05 (deposits refused): anyone who may record a deposit gets their cash position, not only
  // the field_staff role. Without it an area or branch manager who collected cash had 0 "in hand" on the phone, so
  // the deposit amount never matched the server and was refused (DEPOSIT_MUST_BE_ALL).
  const cash = perms.has('cash.deposit.record') && flags['module.cash'] ? await cashPositionOf(user.id).catch(() => undefined) : undefined;
  // FR-COL-015: the Today card works offline from this; progress is counted on the device.
  const target = user.role === 'field_staff' && flags['module.targets'] ? await myTarget(user).catch(() => undefined) : undefined;
  return {
    permissions: { version: await permissionsVersion(), keys: [...perms].sort() },
    flags,
    // FR-ATT-014 (1.45.0): the app hides attendance when false (e.g. super admins, attendance.exempt).
    attendanceRequired: attendanceRequired(perms, !!flags['module.attendance']),
    settings: await appSettings(user.branchIds[0] ?? null),
    ...(cash ? { cash } : {}),
    ...(target ? { target } : {}),
    serverTime: now().toISOString(),
  };
}

// ---------------- pull (FR-SYNC-001) ----------------

/**
 * Which feed entries a device reads. Own entries, plus branch-wide ones of the user's branches (ADR-038). 1.105.1
 * (production report 2026-12-16, due-today counts differing by account): users who see whole branches regardless
 * of `customers.staffVisibility` — everyone but field staff, as in the customer scope — also read every entry of
 * their branches (all branches for all-branch users). Before, in an `assigned` branch an entry reached only the
 * assignee, so a manager's, viewer's or admin's device kept the snapshot's due-today status, ERP balances and
 * unassigned customers until the record was opened. Each loader still applies the user's scope.
 */
function feedAudience(user: AuthUser): Record<string, unknown> {
  const own = { userIds: user.id };
  if (hasAllBranches(user)) return { $or: [own, { branchId: { $ne: null } }] };
  if (!user.branchIds.length) return own;
  const branchWide = user.role === 'field_staff' ? { fanoutBranchId: { $in: user.branchIds } } : { branchId: { $in: user.branchIds } };
  return { $or: [own, branchWide] };
}

export async function pull(user: AuthUser, q: { cursor: string; limit: number; fresh?: boolean | undefined }, meta?: { appVersion?: string | null }, state?: DeviceStateInput) {
  const since = parseCursor(q.cursor);
  // 1.56.0 (FR-ERP-012): pull-to-refresh runs a short ERP sync first (skipped when recent; never fails the pull).
  // Done before reading the feed so the customers it brings are in this page.
  const erpSync = q.fresh ? await freshPull() : undefined;
  const { head, floor } = await feedBounds();
  // A cursor ahead of the feed (database restored), behind the retained window (30-day TTL) or below a resync floor
  // (taken before the server widened the scope, e.g. ADR-038) cannot be continued: the device takes a fresh snapshot.
  const oldest = await ChangeModel.findOne().sort({ seq: 1 }).select({ seq: 1 }).lean();
  if (since > head || since < floor || (since < head && (!oldest || since + 1 < oldest.seq))) throw new AppError('CURSOR_EXPIRED');

  // Own changes, plus branch-wide ones of the user's branches (ADR-038); each loader still applies the user's scope.
  const audience = feedAudience(user);
  const rows = await ChangeModel.find({ ...audience, seq: { $gt: since } }).sort({ seq: 1 }).limit(q.limit + 1).lean();
  const page = rows.slice(0, q.limit);
  const hasMore = rows.length > q.limit;
  // Only the newest change per entity matters; data is loaded fresh, so older entries are redundant.
  const latest = new Map<string, (typeof page)[number]>();
  for (const r of page) latest.set(`${r.entity}:${r.entityId}`, r);

  const loaders = owners<SyncEntityDef>((m) => m.syncEntities);
  const byEntity = new Map<string, string[]>();
  for (const r of latest.values()) if (r.op === 'upsert') byEntity.set(r.entity, [...(byEntity.get(r.entity) ?? []), r.entityId]);
  const loaded = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [entity, ids] of byEntity) {
    const o = loaders.get(entity);
    if (o && (await moduleOn(o.manifest, user))) loaded.set(entity, await o.def.load(ids, user));
  }

  const changes = [...latest.values()]
    .sort((a, b) => a.seq - b.seq)
    .map((r) => {
      const data = r.op === 'upsert' ? loaded.get(r.entity)?.get(r.entityId) : undefined;
      // Not loadable any more (left the scope, module off) → tombstone so the device drops it.
      if (!data) return { seq: r.seq, entity: r.entity, op: 'delete' as const, id: r.entityId, reason: r.reason ?? (r.op === 'delete' ? 'removed' : 'out_of_scope') };
      return { seq: r.seq, entity: r.entity, op: 'upsert' as const, id: r.entityId, data };
    });

  // When the page is the tail, jump to the feed head so other users' changes are not rescanned.
  const next = hasMore ? page[page.length - 1]!.seq : head;
  await touchState(user, { lastPullSeq: next, lastPullAt: now() }, meta, state);
  return { changes, nextCursor: cursorOf(next), hasMore, ...(erpSync ? { erpSync } : {}), ...(await envelope(user)) };
}

// ---------------- bootstrap (FR-SYNC-006) ----------------

const BOOTSTRAP_CHUNK = 50;
const BOOTSTRAP_PAGE_BUDGET_MS = 15_000;

interface BootCursor extends Record<string, unknown> {
  i: number; // index into the snapshot-capable entities
  c: string | null; // that entity's own cursor
  seq: number; // feed head captured on the first page → pull cursor after the snapshot
}

export async function bootstrap(user: AuthUser, q: { cursor?: string | undefined; limit: number }, meta?: { appVersion?: string | null }) {
  const snaps: { def: SyncEntityDef; manifest: ModuleManifest }[] = [];
  for (const o of owners<SyncEntityDef>((m) => m.syncEntities).values()) if (o.def.snapshot && (await moduleOn(o.manifest, user))) snaps.push(o);
  snaps.sort((a, b) => a.def.entity.localeCompare(b.def.entity));
  let cur = decodeCursor<BootCursor>(q.cursor) ?? { i: 0, c: null, seq: await currentSeq() };
  if (!Number.isInteger(cur.i) || cur.i < 0 || !Number.isInteger(cur.seq)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'cursor', message: 'invalid' }] });

  const items: { entity: string; op: 'upsert'; id: string; data: Record<string, unknown> }[] = [];
  let next: BootCursor | null = cur;
  // Small chunks and a time budget keep every page well inside a 60 s serverless call (Vercel test, ADR-034): a
  // field staff member's first load is now the whole branch. The app simply asks for the next page.
  const started = performance.now();
  while (next && items.length < q.limit && (items.length === 0 || performance.now() - started < BOOTSTRAP_PAGE_BUDGET_MS)) {
    const s: (typeof snaps)[number] | undefined = snaps[next.i];
    if (!s) {
      next = null;
      break;
    }
    const page: { items: Record<string, unknown>[]; nextCursor: string | null } = await s.def.snapshot!(user, next.c, Math.min(BOOTSTRAP_CHUNK, q.limit - items.length));
    for (const d of page.items) items.push({ entity: s.def.entity, op: 'upsert', id: String(d.id), data: d });
    cur = next;
    next = page.nextCursor ? { ...cur, c: page.nextCursor } : cur.i + 1 < snaps.length ? { i: cur.i + 1, c: null, seq: cur.seq } : null;
  }
  const done = next === null;
  if (done) await touchState(user, { lastPullSeq: cur.seq, lastPullAt: now() }, meta);
  return { items, nextCursor: next ? encodeCursor(next) : null, ...(done ? { pullCursor: cursorOf(cur.seq) } : {}), ...(await envelope(user)) };
}

// ---------------- push (FR-SYNC-002) ----------------

export const pushSchema = z.object({
  deviceId: z.string().max(100),
  lastPullCursor: z.string().max(40).optional(),
  pendingCount: z.number().int().min(0).max(100_000).optional(),
  deviceState: deviceStateSchema.optional(),
  mutations: z
    .array(z.object({ mutationId: z.string().uuid(), entity: z.string().max(40), op: z.enum(['create', 'update']), payload: z.record(z.unknown()), createdAt: z.string().datetime({ offset: true }).optional() }))
    .max(100),
});

type PushResult = { mutationId: string; result: 'applied' | 'replayed' | 'conflict' | 'rejected'; entityId?: string; status?: string; conflict?: SyncMutationResult['conflict']; error?: unknown } & Record<string, unknown>;

/**
 * Mutations are applied in the given order, each on its own: one failing item never blocks the rest.
 * `mutationId` makes every item idempotent, including kinds without a clientId (checkout, tag, decisions).
 */
export async function push(user: AuthUser, input: z.infer<typeof pushSchema>, meta: RequestMeta) {
  if (user.deviceId && input.deviceId !== user.deviceId) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'deviceId', message: 'does not match the signed-in device' }] });
  const handlers = owners<SyncMutationDef>((m) => m.syncMutations);
  const results: PushResult[] = [];
  let lastError: string | null = null;
  for (const m of input.mutations) {
    try {
      const h = handlers.get(m.entity);
      if (!h) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'entity', message: `unknown entity ${m.entity}` }] });
      if (!(await moduleOn(h.manifest, user))) throw new AppError('FEATURE_DISABLED', { flag: h.manifest.featureFlag?.key });
      if (h.def.permission && !(await can(user, h.def.permission))) throw new AppError('FORBIDDEN', { permission: h.def.permission });
      const r = await withIdempotency('sync', `${user.id}:${m.mutationId}`, payloadHash({ entity: m.entity, payload: JSON.stringify(m.payload) }, ['entity', 'payload']), async () => {
        const res = await h.def.apply(user, m.payload, { mutationId: m.mutationId, meta });
        return { statusCode: 200, body: res, entityId: res.entityId };
      });
      const b = r.body;
      results.push({ mutationId: m.mutationId, result: b.conflict ? 'conflict' : r.replayed || b.replayed ? 'replayed' : 'applied', entityId: b.entityId, ...(b.status ? { status: b.status } : {}), ...(b.conflict ? { conflict: b.conflict } : {}), ...(b.extra ?? {}) });
    } catch (e) {
      if (!(e instanceof AppError)) {
        // Unexpected failure: not final. The app keeps the item queued and retries it.
        ctx().logger.error({ err: e, entity: m.entity, mutationId: m.mutationId }, 'sync push item failed');
        lastError = `${m.entity}: INTERNAL`;
        results.push({ mutationId: m.mutationId, result: 'rejected', error: toProblem(new AppError('INTERNAL'), user.locale, meta.requestId), retryable: true });
        continue;
      }
      lastError = `${m.entity}: ${e.code}`;
      results.push({ mutationId: m.mutationId, result: 'rejected', error: toProblem(e, user.locale, meta.requestId), retryable: e.status >= 500 || e.code === 'INVALID_STATE' && (e.details as { reason?: string } | undefined)?.reason === 'REQUEST_IN_PROGRESS' });
    }
  }
  // Without deviceState.outboxPending, the older pendingCount is the outbox count.
  const state = input.deviceState?.outboxPending === undefined && input.pendingCount !== undefined ? { ...input.deviceState, outboxPending: input.pendingCount } : input.deviceState;
  await touchState(user, { lastPushAt: now(), ...(input.pendingCount !== undefined ? { pendingReported: input.pendingCount } : {}), ...(input.mutations.length ? { lastError } : {}) }, meta, state);
  // 1.83.0: the cash position after the batch, as a pull gives it. A push that succeeded followed by a pull that
  // failed on a weak network left the phone's cash in hand wrong until the next good pull. Never fails the push.
  const cash = (await effectivePermissions(user)).has('cash.deposit.record') && (await flagsFor(user))['module.cash'] ? await cashPositionOf(user.id).catch(() => undefined) : undefined;
  return { serverTime: now().toISOString(), results, ...(cash ? { cash } : {}) };
}

// ---------------- health (FR-SYNC-005) ----------------

export async function health(user: AuthUser, branchId?: string) {
  const rows = await DeviceSyncStateModel.find(branchQuery(user, branchId)).sort({ lastPullAt: -1 }).limit(500).lean();
  const names = await getUsers(rows.map((r) => r.userId));
  return rows.map((r) => ({
    userId: r.userId,
    userName: names.get(r.userId)?.name.en || names.get(r.userId)?.name.bn || '',
    deviceId: r.deviceId,
    ...(r.lastPullAt ? { lastPullAt: r.lastPullAt.toISOString() } : {}),
    ...(r.lastPushAt ? { lastPushAt: r.lastPushAt.toISOString() } : {}),
    pendingReported: r.pendingReported ?? 0,
    ...(r.lastError ? { lastError: r.lastError } : {}),
    ...(r.appVersion ? { appVersion: r.appVersion } : {}),
    ...(r.lastSeenAt ? { lastSeenAt: r.lastSeenAt.toISOString() } : {}),
    ...(r.deviceState ? { deviceState: stateView(r.deviceState) } : {}),
  }));
}

type StoredState = { outboxPending?: number | null; mediaPending?: number | null; mediaFailed?: number | null; locationPermission?: string | null; gpsOn?: boolean | null; batteryOptimized?: boolean | null; reportedAt?: Date | null };

/** Only the fields the phone reported. */
function stateView(s: StoredState) {
  const out: Record<string, unknown> = {};
  for (const k of ['outboxPending', 'mediaPending', 'mediaFailed', 'locationPermission', 'gpsOn', 'batteryOptimized'] as const) if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
  if (s.reportedAt) out.reportedAt = s.reportedAt.toISOString();
  return out as DeviceStateInput & { reportedAt?: string };
}

const later = (...ds: (Date | null | undefined)[]): Date | null => ds.reduce<Date | null>((a, d) => (d && (!a || d > a) ? d : a), null);
const isoOrNull = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * FR-ATT-016 (1.57.0): one staff member's phone as it last reported, for the admin next to an attendance event without
 * location or photo. Scope: a user outside the caller's branches is 404.
 */
export async function deviceHealth(actor: AuthUser, userId: string) {
  const u = isOid(userId) ? await getUser(userId) : null;
  if (!u || !(hasAllBranches(actor) || u.branchIds.some((b) => canSeeBranch(actor, b)))) throw notFound('user');
  const rows = await DeviceSyncStateModel.find({ userId: u.id }).lean();
  const devices = rows
    .map((r) => ({
      deviceId: r.deviceId,
      appVersion: r.appVersion ?? null,
      lastPullAt: isoOrNull(r.lastPullAt),
      lastPushAt: isoOrNull(r.lastPushAt),
      seen: later(r.lastSeenAt, r.lastPullAt, r.lastPushAt),
      pendingReported: r.pendingReported ?? 0,
      ...(r.lastError ? { lastError: r.lastError } : {}),
      ...(r.deviceState ? { deviceState: stateView(r.deviceState as StoredState) } : {}),
    }))
    .sort((a, b) => (b.seen?.getTime() ?? 0) - (a.seen?.getTime() ?? 0));
  const top = devices[0];
  const hb = await heartbeatStateOf(u.id);
  const st: Record<string, unknown> = { ...(top?.deviceState ?? {}) };
  const fromSync = st.locationPermission !== undefined || st.gpsOn !== undefined;
  const fallback = !fromSync && hb && (hb.permission !== null || hb.gpsEnabled !== null);
  const lastSyncAt = top ? later(top.lastPullAt ? new Date(top.lastPullAt) : null, top.lastPushAt ? new Date(top.lastPushAt) : null) : null;
  return {
    userId: u.id,
    deviceId: top?.deviceId ?? null,
    appVersion: top?.appVersion ?? hb?.appVersion ?? null,
    lastSyncAt: isoOrNull(lastSyncAt),
    lastSeenAt: isoOrNull(later(top?.seen, hb?.heartbeatAt)),
    ...st,
    ...(fallback ? { ...(hb.permission !== null ? { locationPermission: hb.permission } : {}), ...(hb.gpsEnabled !== null ? { gpsOn: hb.gpsEnabled } : {}) } : {}),
    ...(fromSync ? { source: 'sync' as const } : fallback ? { source: 'heartbeat' as const } : {}),
    ...(top?.lastError ? { lastError: top.lastError } : {}),
    devices: devices.map(({ seen, ...d }) => ({ ...d, lastSeenAt: isoOrNull(seen) })),
  };
}

/**
 * D4 (1.91.0, FR-REP-014): phones that still report unsent changes and have not synced since `before` (neither pull nor
 * push). `branchIds` null = every branch.
 */
export async function staleDevices(branchIds: string[] | null, before: Date, limit = 500) {
  const rows = (await DeviceSyncStateModel.find({
    ...(branchIds ? { branchId: { $in: branchIds } } : {}),
    pendingReported: { $gt: 0 },
    $and: [{ $or: [{ lastPullAt: null }, { lastPullAt: { $lt: before } }] }, { $or: [{ lastPushAt: null }, { lastPushAt: { $lt: before } }] }],
  })
    .limit(limit)
    .lean()) as { deviceId: string; userId: string; branchId: string | null; pendingReported: number; lastPullAt: Date | null; lastPushAt: Date | null }[];
  return rows.map((r) => {
    const last = [r.lastPullAt, r.lastPushAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    return { deviceId: r.deviceId, userId: r.userId, branchId: r.branchId, pending: r.pendingReported, lastSyncAt: last };
  });
}
