import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { recordMfChange } from './feed.js';
import { MfNotice, MfNotification, MfPushToken, MfUser } from './models.js';
import { hasAllBranches } from './rbac.js';

/**
 * FR-MF-185/186: the notification centre and notices. A notification body never carries a phone number or NID
 * (callers pass names and amounts only); `notify` is the one place other modules add a row for a user.
 */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const iso = (d?: Date | null) => (d ? d.toISOString() : undefined);

export async function notify(userIds: string[], n: { type: string; title: string; body?: string; link?: string }) {
  const now = ctx().clock.now();
  const ids = [...new Set(userIds)];
  if (!ids.length) return 0;
  await MfNotification().insertMany(ids.map((userId) => ({ userId, type: n.type, title: n.title, ...(n.body ? { body: n.body } : {}), ...(n.link ? { link: n.link } : {}), createdAt: now })));
  return ids.length;
}

const nDto = (n: { _id: unknown; type?: string; title?: string; body?: string; link?: string; readAt?: Date | null; createdAt?: Date }) => ({
  id: String(n._id), type: n.type ?? '', title: n.title ?? '', ...(n.body ? { body: n.body } : {}), ...(n.link ? { link: n.link } : {}), read: !!n.readAt, createdAt: iso(n.createdAt),
});

export async function list(actor: MfActor, q: { cursor?: string; limit?: string | number }) {
  const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
  const rows = await MfNotification().find({ userId: actor.id, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  const unread = await MfNotification().countDocuments({ userId: actor.id, readAt: null });
  return { items: page.map(nDto), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null, unread };
}

export async function markRead(actor: MfActor, b: { ids?: string[]; all?: boolean }) {
  if (!b.all && !b.ids?.length) throw bad('ids', 'ids or all');
  const f = { userId: actor.id, readAt: null, ...(b.all ? {} : { _id: { $in: b.ids } }) };
  await MfNotification().updateMany(f, { $set: { readAt: ctx().clock.now() } });
}

// ---------- notices
const nameOf = (v: unknown) => (v && typeof v === 'object' ? v : { bn: String(v ?? '') });
export const noticeDto = (n: Record<string, any>, me: string) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: String(n._id), title: n.title, body: n.body, branchIds: n.branchIds ?? [], roles: n.roles ?? [], requireAck: !!n.requireAck, createdAt: iso(n.createdAt),
  acked: (n.acks ?? []).some((a: { userId: string }) => a.userId === me),
});

/** Notices addressed to me (my id is a recipient). */
export async function mine(actor: MfActor) {
  const rows = await MfNotice().find({ recipientIds: actor.id }).sort({ _id: -1 }).limit(100).lean();
  return { items: rows.map((n) => noticeDto(n, actor.id)) };
}

export async function create(actor: MfActor, b: { title: { bn?: string; en?: string }; body: { bn?: string; en?: string }; branchIds?: string[]; roles?: string[]; requireAck?: boolean }) {
  if (!b.title?.bn?.trim() || !b.body?.bn?.trim()) throw bad('title', 'Bangla title and body are required');
  const branchIds = b.branchIds?.length ? b.branchIds : hasAllBranches(actor.role) ? [] : actor.branchIds;
  if (!hasAllBranches(actor.role) && branchIds.some((x) => !actor.branchIds.includes(x))) throw new AppError('NOT_FOUND');
  const users = await MfUser().find({ status: { $ne: 'disabled' }, ...(branchIds.length ? { branchIds: { $in: branchIds } } : {}), ...(b.roles?.length ? { role: { $in: b.roles } } : {}) }, { _id: 1 }).lean();
  const recipientIds = users.map((u) => String(u._id));
  const now = ctx().clock.now();
  const n = await MfNotice().create({ title: nameOf(b.title), body: nameOf(b.body), branchIds, roles: b.roles ?? [], requireAck: !!b.requireAck, recipientIds, acks: [], createdBy: actor.id, createdAt: now });
  await recordMfChange({ entity: 'notice', entityId: String(n._id), op: 'upsert', userIds: recipientIds });
  await notify(recipientIds, { type: 'notice', title: b.title.bn!, link: `/notices/${String(n._id)}` });
  await recordAudit({ actorId: actor.id, action: 'mf.notice.created', entity: 'notice', entityId: String(n._id), after: { recipients: recipientIds.length } });
  return noticeDto(n.toObject(), actor.id);
}

export async function recipients(actor: MfActor, id: string) {
  const n = await MfNotice().findById(id).lean();
  if (!n || (!hasAllBranches(actor.role) && n.createdBy !== actor.id)) throw new AppError('NOT_FOUND');
  const users = await MfUser().find({ _id: { $in: n.recipientIds ?? [] } }, { name: 1, employeeCode: 1 }).lean();
  const acked = new Map((n.acks ?? []).map((a: { userId: string; at?: Date }) => [a.userId, a.at]));
  return { items: users.map((u) => ({ userId: String(u._id), name: u.name ?? null, employeeCode: u.employeeCode ?? '', acked: acked.has(String(u._id)), ...(acked.get(String(u._id)) ? { ackedAt: iso(acked.get(String(u._id)) as Date) } : {}) })) };
}

/** FR-MF-186: only a recipient can acknowledge; a second call changes nothing and answers the same notice. */
export async function ack(actor: MfActor, id: string) {
  const n = await MfNotice().findOne({ _id: id, recipientIds: actor.id });
  if (!n) throw new AppError('NOT_FOUND');
  if (!(n.acks ?? []).some((a: { userId: string }) => a.userId === actor.id)) {
    n.acks.push({ userId: actor.id, at: ctx().clock.now() });
    await n.save();
    await recordMfChange({ entity: 'notice', entityId: String(n._id), op: 'upsert', userIds: [actor.id] });
  }
  return noticeDto(n.toObject(), actor.id);
}

/** FR-MF-185: the phone registers its FCM token; one row per user and device. The token is never logged or put in a notification. */
export async function registerPushToken(actor: MfActor, b: { deviceId: string; fcmToken: string }) {
  if (!b.deviceId || !b.fcmToken) throw bad('fcmToken', 'deviceId and fcmToken are required');
  await MfPushToken().updateOne({ userId: actor.id, deviceId: b.deviceId }, { $set: { fcmToken: b.fcmToken, updatedAt: ctx().clock.now() } }, { upsert: true });
}
