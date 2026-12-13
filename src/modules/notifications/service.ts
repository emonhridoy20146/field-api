import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { isDuplicateKey, isOid, type LeanDoc } from '../../core/db/index.js';
import { recordChanges } from '../../core/changefeed/index.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import type { RequestMeta } from '../../core/http/router.js';
import type { I18n } from '../../core/module/types.js';
import { dhakaMinuteOfDay } from '../../core/time/index.js';
import { ROLES, canSeeBranch, hasAllBranches, type AuthUser, type Role } from '../../core/security/types.js';
import * as audit from '../audit/index.js';
import { getSetting } from '../settings/index.js';
import { getUsers, listByRole } from '../users/index.js';
import { can } from '../rbac/index.js';
import { dropPushToken, pushTokensFor } from '../devices/index.js';
import { shouldPush, type QuietHours } from './domain/quiet-hours.js';
import { BroadcastModel, NotificationModel } from './models/notification.model.js';
import { pushSender } from './push.js';
import { enqueue, type OutboxResult } from '../../core/events/outbox.js';

type Lean = LeanDoc;
const now = () => ctx().clock.now();

const view = (n: Lean) => ({
  id: n._id.toHexString(),
  type: n.type,
  title: n.title,
  body: n.body,
  data: n.data ?? {},
  read: !!n.readAt,
  ...(n.readAt ? { readAt: (n.readAt as Date).toISOString() } : {}),
  createdAt: (n.createdAt as Date).toISOString(),
});

function isCritical(type: string): boolean {
  for (const m of ctx().manifests) for (const t of m.notificationTypes ?? []) if (t.type === type) return !!t.critical;
  return false;
}

export interface NotifyInput {
  userIds: string[];
  type: string;
  title: I18n;
  body: I18n;
  /** Small routing payload for the app (ids only — no money totals, no phone numbers). */
  data?: Record<string, string>;
}

/** C4: at most this many recipients are pushed inside the request; a larger list (a broadcast) goes through the outbox. */
export const INLINE_PUSH_MAX = 25;
/** C4: one outbox item pushes at most this many stored notifications. */
const PUSH_JOB_SIZE = 100;
/** C4: a push not delivered by then is dropped (the item is in the app's list anyway). */
const PUSH_MAX_AGE_MS = 2 * 3600_000;
export const OUTBOX_PUSH = 'notifications.push';

type Stored = { _id: { toHexString(): string }; userId: string; type: string; title: I18n; body: I18n; data?: Record<string, string> };

/**
 * Push stored notifications that share one message (C4). Each device gets its user's language. A notification counts
 * as pushed when at least one of its user's devices took it; answers the ids of those none of whose devices could be
 * reached (the caller sends them again later). Users without a device are not pushed and not retried.
 */
async function pushStored(docs: Stored[]): Promise<string[]> {
  const first = docs[0];
  if (!first) return [];
  const userIds = [...new Set(docs.map((d) => d.userId))];
  const tokens = await pushTokensFor(userIds);
  if (!tokens.length) return [];
  const users = await getUsers(userIds);
  const failed = new Set<string>();
  for (const lang of ['bn', 'en'] as const) {
    const batch = tokens.filter((t) => (users.get(t.userId)?.locale ?? 'bn') === lang).map((t) => t.token);
    if (!batch.length) continue;
    const res = await pushSender().send(batch, { type: first.type, title: first.title[lang], body: first.body[lang], data: first.data ?? {} });
    for (const bad of res.invalidTokens) await dropPushToken(bad);
    for (const f of res.failedTokens ?? []) failed.add(f);
  }
  const reached = new Set(tokens.filter((t) => !failed.has(t.token)).map((t) => t.userId));
  const withDevice = new Set(tokens.map((t) => t.userId));
  const done = docs.filter((d) => reached.has(d.userId));
  if (done.length) await NotificationModel.updateMany({ _id: { $in: done.map((d) => d._id) } }, { $set: { pushed: true } });
  return docs.filter((d) => withDevice.has(d.userId) && !reached.has(d.userId)).map((d) => d._id.toHexString());
}

async function enqueuePush(ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += PUSH_JOB_SIZE) await enqueue(OUTBOX_PUSH, { ids: ids.slice(i, i + PUSH_JOB_SIZE) });
}

/**
 * Store one notification per recipient (FR-NOT-003), feed it to mobile sync, then push (FR-NOT-001).
 * Inside quiet hours only critical types are pushed; the stored item is still there in the morning.
 * C4: a short list is pushed now; a long one (a broadcast), and any push that could not be delivered, goes through the
 * outbox, so a request is never held up by hundreds of sends and a failed push is tried again instead of lost.
 */
export async function notify(input: NotifyInput): Promise<number> {
  const userIds = [...new Set(input.userIds.filter(Boolean))];
  if (!userIds.length) return 0;
  const at = now();
  const docs = await NotificationModel.insertMany(userIds.map((userId) => ({ userId, type: input.type, title: input.title, body: input.body, data: input.data ?? {}, createdAt: at })));
  await recordChanges(docs.map((d) => ({ entity: 'notification', entityId: d._id.toHexString(), userIds: [d.userId] })));

  const quiet = (await getSetting<QuietHours>('notifications.quietHours')) ?? { start: '21:00', end: '08:00' };
  if (!shouldPush(dhakaMinuteOfDay(at), quiet, isCritical(input.type))) return userIds.length;
  const ids = docs.map((d) => d._id.toHexString());
  try {
    if (docs.length > INLINE_PUSH_MAX) await enqueuePush(ids);
    else {
      const retry = await pushStored(docs.map((d) => d.toObject() as unknown as Stored));
      if (retry.length) await enqueuePush(retry);
    }
  } catch (err) {
    // The notification is stored and reaches the app through sync; the push is tried again from the outbox.
    ctx().logger.warn({ err, type: input.type }, 'push failed');
    await enqueuePush(ids).catch((e: unknown) => ctx().logger.warn({ err: e, type: input.type }, 'push retry not queued'));
  }
  return userIds.length;
}

/** C4 outbox handler: push what is not pushed yet; nothing to do once it is too old or quiet hours began. */
export async function handlePushJob(payload: Record<string, unknown>): Promise<OutboxResult> {
  const ids = (Array.isArray(payload.ids) ? payload.ids : []).filter((x): x is string => typeof x === 'string' && isOid(x));
  const at = now();
  const docs = (await NotificationModel.find({ _id: { $in: ids }, pushed: { $ne: true }, createdAt: { $gte: new Date(at.getTime() - PUSH_MAX_AGE_MS) } }).lean()) as unknown as Stored[];
  if (!docs.length) return { status: 'done' };
  const quiet = (await getSetting<QuietHours>('notifications.quietHours')) ?? { start: '21:00', end: '08:00' };
  if (!shouldPush(dhakaMinuteOfDay(at), quiet, isCritical(docs[0]!.type))) return { status: 'done' };
  const left = await pushStored(docs);
  return left.length ? { status: 'retry', error: `${left.length} not reached` } : { status: 'done' };
}

// ---------------- sync nudge (1.56.0, FR-ERP-010, ADR-074) ----------------

/**
 * The ERP pushed a change to a customer: a data-only push `{ type: sync }` to the phones that hold it (assignee, and
 * the branch's field staff where staff see the whole branch), so the app pulls now. Not stored, not a notification
 * the user sees, so quiet hours do not apply. Best effort: the change is in the feed either way.
 */
export async function syncNudge(p: { customerId: string; assigneeId: string | null; fanoutBranchId: string | null; reason?: string }): Promise<number> {
  try {
    const ids = new Set<string>(p.assigneeId ? [p.assigneeId] : []);
    if (p.fanoutBranchId) for (const u of await listByRole(['field_staff'], [p.fanoutBranchId])) ids.add(u.id);
    if (!ids.size) return 0;
    const tokens = await pushTokensFor([...ids]);
    if (!tokens.length) return 0;
    const res = await pushSender().send(
      tokens.map((t) => t.token),
      { type: 'sync', title: '', body: '', data: { type: 'sync', reason: p.reason ?? 'erp', customerId: p.customerId }, dataOnly: true, collapseKey: 'sync' },
    );
    for (const bad of res.invalidTokens) await dropPushToken(bad);
    return tokens.length;
  } catch (err) {
    ctx().logger.warn({ err }, 'sync nudge failed');
    return 0;
  }
}

/**
 * 1.58.0 (FR-LOC-017, ADR-076): a data-only push `{ type: tracking.wake }` to the staff member's phones so the app
 * restarts its location service. Not stored, nothing shown; quiet hours do not apply (the person is on duty).
 */
export async function trackingWake(userId: string, data: { incidentId: string; kind: string }): Promise<number> {
  try {
    const tokens = await pushTokensFor([userId]);
    if (!tokens.length) return 0;
    const res = await pushSender().send(
      tokens.map((t) => t.token),
      { type: 'tracking.wake', title: '', body: '', data: { type: 'tracking.wake', ...data }, dataOnly: true, collapseKey: 'tracking' },
    );
    for (const bad of res.invalidTokens) await dropPushToken(bad);
    return tokens.length;
  } catch (err) {
    ctx().logger.warn({ err }, 'tracking wake failed');
    return 0;
  }
}

// ---------------- center (self-service) ----------------

export async function list(user: AuthUser, q: { limit: number; cursor?: string | undefined; unread?: boolean | undefined }) {
  const cur = decodeCursor<{ id: string }>(q.cursor);
  const f: Record<string, unknown> = { userId: user.id, ...(q.unread ? { readAt: null } : {}), ...(cur ? { _id: { $lt: cur.id } } : {}) };
  const rows = (await NotificationModel.find(f).sort({ _id: -1 }).limit(q.limit + 1).lean()) as Lean[];
  const items = rows.slice(0, q.limit);
  return {
    items: items.map(view),
    nextCursor: rows.length > q.limit ? encodeCursor({ id: items[items.length - 1]!._id.toHexString() }) : null,
    unreadCount: await NotificationModel.countDocuments({ userId: user.id, readAt: null }),
  };
}

export async function get(user: AuthUser, id: string) {
  const n = isOid(id) ? ((await NotificationModel.findOne({ _id: id, userId: user.id }).lean()) as Lean | null) : null;
  if (!n) throw notFound('notification');
  return view(n);
}

export async function markRead(user: AuthUser, id: string): Promise<void> {
  if (!isOid(id)) throw notFound('notification');
  const r = await NotificationModel.updateOne({ _id: id, userId: user.id }, [{ $set: { readAt: { $ifNull: ['$readAt', now()] } } }]);
  if (r.matchedCount !== 1) throw notFound('notification');
}

export async function markAllRead(user: AuthUser): Promise<void> {
  await NotificationModel.updateMany({ userId: user.id, readAt: null }, { $set: { readAt: now() } });
}

// ---------------- broadcasts (FR-NOT-005) ----------------

const i18n = z.object({ bn: z.string().trim().min(1).max(500), en: z.string().trim().max(500).default('') });
export const broadcastSchema = z.object({
  branchIds: z.array(z.string().max(64)).max(100).optional(),
  roles: z.array(z.enum(ROLES as [Role, ...Role[]])).max(ROLES.length).optional(),
  title: i18n,
  body: i18n.extend({ bn: z.string().trim().min(1).max(2000), en: z.string().trim().max(2000).default('') }),
  requireAck: z.boolean().default(false),
  // 1.87.0 (C4): the sender's id for this broadcast; sent again (a retry after a lost answer) it is the same broadcast
  clientId: z.string().trim().min(8).max(64).optional(),
});

const text = (t: { bn: string; en: string }): I18n => ({ bn: t.bn, en: t.en || t.bn });

function broadcastView(b: Lean, viewer: AuthUser, names: Map<string, { name: { en?: string; bn?: string } }>) {
  const by = names.get(b.createdBy);
  return {
    id: b._id.toHexString(),
    title: b.title,
    body: b.body,
    branchIds: b.branchIds,
    roles: b.roles,
    requireAck: b.requireAck,
    createdBy: { id: b.createdBy, name: by ? by.name.en || by.name.bn || '' : '' },
    createdAt: (b.createdAt as Date).toISOString(),
    recipientCount: (b.recipientIds as string[]).length,
    ackCount: (b.ackedBy as string[]).length,
    acked: (b.ackedBy as string[]).includes(viewer.id),
    ...ackedAtOf(b, viewer.id),
  };
}

function ackedAtOf(b: Lean, userId: string): { ackedAt?: string } {
  const a = ((b.acks ?? []) as { userId: string; at: Date }[]).find((x) => x.userId === userId);
  return a ? { ackedAt: a.at.toISOString() } : {};
}

export async function createBroadcast(actor: AuthUser, input: z.infer<typeof broadcastSchema>, meta: RequestMeta) {
  const again = input.clientId ? await sentBefore(actor, input.clientId) : null;
  if (again) return again;
  // Target branches: asked ones must be visible; default is everything the sender can see.
  const asked = input.branchIds?.length ? input.branchIds : null;
  if (asked && !asked.every((b) => canSeeBranch(actor, b))) throw notFound('branch');
  const branchIds = asked ?? (hasAllBranches(actor) ? null : actor.branchIds);
  const roles = (input.roles?.length ? input.roles : ['field_staff']) as Role[];
  const recipients = (await listByRole(roles, branchIds ?? undefined)).map((u) => u.id).filter((id) => id !== actor.id);
  if (!recipients.length) throw new AppError('BUSINESS_RULE', { rule: 'NO_RECIPIENTS' });
  const title = text(input.title);
  const body = text(input.body);
  let b;
  try {
    b = await BroadcastModel.create({ title, body, branchIds: branchIds ?? [], roles, requireAck: input.requireAck, createdBy: actor.id, createdAt: now(), recipientIds: recipients, ...(input.clientId ? { clientId: input.clientId } : {}) });
  } catch (e) {
    // the same broadcast sent twice at once (unique index, once its migration ran): the first one stands
    const raced = isDuplicateKey(e) && input.clientId ? await sentBefore(actor, input.clientId) : null;
    if (raced) return raced;
    throw e;
  }
  const id = b._id.toHexString();
  await audit.record({ actor, action: 'broadcast.sent', entity: 'broadcast', entityId: id, after: { recipients: recipients.length, roles, requireAck: input.requireAck }, meta });
  await recordChanges(recipients.map((userId) => ({ entity: 'broadcast', entityId: id, userIds: [userId] })));
  await notify({ userIds: recipients, type: 'announcement', title, body, data: { broadcastId: id, requireAck: String(input.requireAck) } });
  return broadcastView(b.toObject() as Lean, actor, await getUsers([actor.id]));
}

async function sentBefore(actor: AuthUser, clientId: string) {
  const b = (await BroadcastModel.findOne({ createdBy: actor.id, clientId }).lean()) as Lean | null;
  return b ? broadcastView(b, actor, await getUsers([actor.id])) : null;
}

/** Senders see what they can manage; everyone else sees broadcasts addressed to them. */
/**
 * Who may read which broadcast: senders (notification.broadcast) those in their scope, everyone else those sent to
 * them. 1.93.0: a broadcast to every branch (`branchIds` empty) covers a sender's branch too.
 */
function broadcastScope(user: AuthUser, canSend: boolean): Record<string, unknown> {
  return canSend ? (hasAllBranches(user) ? {} : { $or: [{ createdBy: user.id }, { branchIds: { $in: user.branchIds } }, { branchIds: { $size: 0 } }, { recipientIds: user.id }] }) : { recipientIds: user.id };
}

export async function listBroadcasts(user: AuthUser, canSend: boolean, q: { limit: number; cursor?: string | undefined }) {
  const cur = decodeCursor<{ id: string }>(q.cursor);
  const scope = broadcastScope(user, canSend);
  const rows = (await BroadcastModel.find({ ...scope, ...(cur ? { _id: { $lt: cur.id } } : {}) }).sort({ _id: -1 }).limit(q.limit + 1).lean()) as Lean[];
  const items = rows.slice(0, q.limit);
  const names = await getUsers(items.map((b) => b.createdBy));
  return { items: items.map((b) => broadcastView(b, user, names)), nextCursor: rows.length > q.limit ? encodeCursor({ id: items[items.length - 1]!._id.toHexString() }) : null };
}

/**
 * One broadcast, same scope as the list (1.93.0): a sender (notification.broadcast) reads those in their scope without
 * being a recipient (no ack is counted for them); everyone else only those sent to them. Else 404.
 */
export async function getBroadcastFor(user: AuthUser, id: string) {
  const canSend = await can(user, 'notification.broadcast');
  const b = isOid(id) ? ((await BroadcastModel.findOne({ _id: id, ...broadcastScope(user, canSend) }).lean()) as Lean | null) : null;
  if (!b) throw notFound('broadcast');
  return broadcastView(b, user, await getUsers([b.createdBy]));
}

/** Days of broadcasts a fresh phone receives (1.93.0). */
export const BROADCAST_SNAPSHOT_DAYS = 60;

/** Sync bootstrap (1.93.0): the last 60 days of broadcasts the user may read, newest first, paged by id. */
export async function broadcastSnapshot(user: AuthUser, cursor: string | null, limit: number) {
  const canSend = await can(user, 'notification.broadcast');
  const c = decodeCursor<{ id: string }>(cursor ?? undefined);
  const since = new Date(now().getTime() - BROADCAST_SNAPSHOT_DAYS * 86_400_000);
  const rows = (await BroadcastModel.find({ ...broadcastScope(user, canSend), createdAt: { $gte: since }, ...(c ? { _id: { $lt: c.id } } : {}) })
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean()) as Lean[];
  const items = rows.slice(0, limit);
  const names = await getUsers(items.map((b) => b.createdBy));
  return { items: items.map((b) => broadcastView(b, user, names)), nextCursor: rows.length > limit ? encodeCursor({ id: items[items.length - 1]!._id.toHexString() }) : null };
}

/**
 * The recipient read it (FR-NOT-005). Idempotent; the first time counts. `at` is when the phone
 * recorded the tap (offline acks arrive later through sync); it is kept between sending and now.
 */
export async function ack(user: AuthUser, id: string, at?: Date): Promise<void> {
  if (!isOid(id)) throw notFound('broadcast');
  const b = (await BroadcastModel.findOne({ _id: id, recipientIds: user.id }, { createdAt: 1, ackedBy: 1 }).lean()) as Lean | null;
  if (!b) throw notFound('broadcast');
  if ((b.ackedBy as string[]).includes(user.id)) return;
  const nowAt = now();
  const created = b.createdAt as Date;
  const when = at && at.getTime() >= created.getTime() && at.getTime() <= nowAt.getTime() ? at : nowAt;
  const r = await BroadcastModel.updateOne({ _id: id, recipientIds: user.id, ackedBy: { $ne: user.id } }, { $addToSet: { ackedBy: user.id }, $push: { acks: { userId: user.id, at: when } } });
  // The phone's copy follows (acked = true) on its next pull.
  if (r.modifiedCount === 1) await recordChanges([{ entity: 'broadcast', entityId: id, userIds: [user.id] }]);
}

/** Who got a broadcast and who has read it (1.12.0). Same scope as the sender's list; else 404. */
export async function recipients(user: AuthUser, id: string) {
  const scope = hasAllBranches(user) ? {} : { $or: [{ createdBy: user.id }, { branchIds: { $in: user.branchIds } }] };
  const b = isOid(id) ? ((await BroadcastModel.findOne({ _id: id, ...scope }).lean()) as Lean | null) : null;
  if (!b) throw notFound('broadcast');
  const ids = b.recipientIds as string[];
  const users = await getUsers(ids);
  const acks = new Map(((b.acks ?? []) as { userId: string; at: Date }[]).map((a) => [a.userId, a.at]));
  const acked = new Set(b.ackedBy as string[]);
  const items = ids.map((uid) => {
    const u = users.get(uid);
    const at = acks.get(uid);
    return {
      userId: uid,
      name: u ? { bn: u.name.bn, en: u.name.en } : { bn: '', en: '' },
      employeeCode: u?.employeeCode ?? '',
      branchId: u?.branchIds[0] ?? null,
      role: u?.role ?? 'field_staff',
      acked: acked.has(uid),
      ...(at ? { ackedAt: at.toISOString() } : {}),
    };
  });
  // Not read first, so the manager sees whom to chase.
  items.sort((a, b2) => Number(a.acked) - Number(b2.acked) || (a.name.en || a.name.bn).localeCompare(b2.name.en || b2.name.bn));
  return { broadcastId: id, recipientCount: ids.length, ackCount: acked.size, items };
}
