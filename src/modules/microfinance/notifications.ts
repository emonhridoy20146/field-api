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
export const NOTICE_PRIORITIES = ['normal', 'important', 'urgent'] as const;
type Priority = (typeof NOTICE_PRIORITIES)[number];
export const notExpiredFilter = () => ({ $or: [{ expiresAt: null }, { expiresAt: { $gt: ctx().clock.now() } }] });
const isExpired = (n: Record<string, any>) => !!n.expiresAt && new Date(n.expiresAt).getTime() <= ctx().clock.now().getTime(); // eslint-disable-line @typescript-eslint/no-explicit-any

/** The phone's view of a notice (also the sync `notice` payload): additive `priority` and `expiresAt` show urgency. */
export const noticeDto = (n: Record<string, any>, me: string) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: String(n._id), title: n.title, body: n.body, branchIds: n.branchIds ?? [], roles: n.roles ?? [], requireAck: !!n.requireAck, createdAt: iso(n.createdAt),
  acked: (n.acks ?? []).some((a: { userId: string }) => a.userId === me),
  priority: (n.priority ?? 'normal') as Priority, ...(n.expiresAt ? { expiresAt: iso(n.expiresAt) } : {}),
});

const audienceOf = (n: Record<string, any>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const userIds: string[] = n.userIds ?? [], branchIds: string[] = n.branchIds ?? [], roles: string[] = n.roles ?? [];
  const kind = userIds.length ? 'users' : branchIds.length ? 'branch' : roles.length ? 'role' : 'all';
  return { kind, branchIds, roles, userIds };
};

/** The office's view: the phone's view plus sender, audience and read counts. `names` maps user id to a name. */
const officeDto = (n: Record<string, any>, me: string, names: Map<string, { bn?: string; en?: string } | null>) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  ...noticeDto(n, me), userIds: n.userIds ?? [], audience: audienceOf(n), expired: isExpired(n),
  createdBy: { id: n.createdBy ?? '', name: names.get(n.createdBy ?? '') ?? null },
  recipientCount: (n.recipientIds ?? []).length, ackCount: (n.acks ?? []).length,
});
const namesOf = async (ids: string[]) => {
  const us = await MfUser().find({ _id: { $in: [...new Set(ids.filter(Boolean))] } }, { name: 1 }).lean();
  return new Map<string, { bn?: string; en?: string } | null>(us.map((u) => [String(u._id), (u.name as { bn?: string; en?: string } | undefined) ?? null]));
};

/**
 * `GET /mf/notices`. A user without `mf.notice.broadcast` gets the notices addressed to them that have not expired. With it, the
 * office list: the notices they sent, those in their branch scope (everything for an all-branch role) and those addressed to them,
 * expired ones included (`expired: true`).
 */
export async function mine(actor: MfActor, office = false) {
  if (!office) {
    const rows = await MfNotice().find({ recipientIds: actor.id, ...notExpiredFilter() }).sort({ _id: -1 }).limit(100).lean();
    return { items: rows.map((n) => noticeDto(n, actor.id)) };
  }
  const f = hasAllBranches(actor.role) ? {} : { $or: [{ createdBy: actor.id }, { recipientIds: actor.id }, { branchIds: { $in: actor.branchIds } }] };
  const rows = await MfNotice().find(f).sort({ _id: -1 }).limit(100).lean();
  const names = await namesOf(rows.map((n) => n.createdBy as string));
  return { items: rows.map((n) => officeDto(n, actor.id, names)) };
}

export async function create(actor: MfActor, b: { title: { bn?: string; en?: string }; body: { bn?: string; en?: string }; branchIds?: string[]; roles?: string[]; userIds?: string[]; requireAck?: boolean; priority?: Priority; expiresAt?: string }) {
  if (!b.title?.bn?.trim() || !b.body?.bn?.trim()) throw bad('title', 'Bangla title and body are required');
  const now = ctx().clock.now();
  let expiresAt: Date | null = null;
  if (b.expiresAt) {
    expiresAt = new Date(b.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) throw bad('expiresAt', 'must be a future time');
  }
  if (b.priority && !NOTICE_PRIORITIES.includes(b.priority)) throw bad('priority', 'normal, important or urgent');
  let recipientIds: string[];
  let branchIds: string[] = [];
  const userIds = [...new Set(b.userIds ?? [])];
  if (userIds.length) {
    if (b.branchIds?.length || b.roles?.length) throw bad('userIds', 'cannot be combined with branchIds or roles');
    // active users inside the caller's scope; one unknown, inactive or out-of-scope id refuses the whole notice
    const found = await MfUser().find({ _id: { $in: userIds.filter((x) => /^[a-f0-9]{24}$/i.test(x)) }, active: true, ...(hasAllBranches(actor.role) ? {} : { branchIds: { $in: actor.branchIds } }) }, { _id: 1 }).lean();
    const ok = new Set(found.map((u) => String(u._id)));
    const missing = userIds.filter((x) => !ok.has(x));
    if (missing.length) throw new AppError('VALIDATION_FAILED', { fields: missing.map((x) => ({ path: 'userIds', message: `unknown or out-of-scope user ${x}` })) });
    recipientIds = userIds;
  } else {
    branchIds = b.branchIds?.length ? b.branchIds : hasAllBranches(actor.role) ? [] : actor.branchIds;
    if (!hasAllBranches(actor.role) && branchIds.some((x) => !actor.branchIds.includes(x))) throw new AppError('NOT_FOUND');
    const users = await MfUser().find({ status: { $ne: 'disabled' }, ...(branchIds.length ? { branchIds: { $in: branchIds } } : {}), ...(b.roles?.length ? { role: { $in: b.roles } } : {}) }, { _id: 1 }).lean();
    recipientIds = users.map((u) => String(u._id));
  }
  const n = await MfNotice().create({ title: nameOf(b.title), body: nameOf(b.body), branchIds, roles: userIds.length ? [] : (b.roles ?? []), userIds, requireAck: !!b.requireAck, priority: b.priority ?? 'normal', expiresAt, recipientIds, acks: [], createdBy: actor.id, createdAt: now });
  await recordMfChange({ entity: 'notice', entityId: String(n._id), op: 'upsert', userIds: recipientIds });
  await notify(recipientIds, { type: 'notice', title: b.title.bn!, link: `/notices/${String(n._id)}` });
  await recordAudit({ actorId: actor.id, action: 'mf.notice.created', entity: 'notice', entityId: String(n._id), after: { recipients: recipientIds.length, priority: b.priority ?? 'normal' } });
  return officeDto(n.toObject(), actor.id, await namesOf([actor.id]));
}

/** Recipients with who read (acknowledged) and when. `acked`, `ackedAt` and `employeeCode` stay for older clients. */
export async function recipients(actor: MfActor, id: string) {
  const n = /^[a-f0-9]{24}$/i.test(id) ? await MfNotice().findById(id).lean() : null;
  const inScope = !!n && (hasAllBranches(actor.role) || n.createdBy === actor.id || (n.branchIds ?? []).some((x: string) => actor.branchIds.includes(x)));
  if (!n || !inScope) throw new AppError('NOT_FOUND');
  const users = await MfUser().find({ _id: { $in: n.recipientIds ?? [] } }, { name: 1, employeeCode: 1, role: 1 }).lean();
  const acked = new Map((n.acks ?? []).map((a: { userId: string; at?: Date }) => [a.userId, a.at]));
  return {
    items: users.map((u) => {
      const at = acked.get(String(u._id)) as Date | undefined;
      return { userId: String(u._id), name: u.name ?? null, role: u.role as string, employeeCode: u.employeeCode ?? '', readAt: at ? iso(at)! : null, acked: acked.has(String(u._id)), ...(at ? { ackedAt: iso(at) } : {}) };
    }),
  };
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
