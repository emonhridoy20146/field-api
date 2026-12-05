import type { Model } from 'mongoose';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { fanoutUpsert, recordMfChanges } from './feed.js';
import { MfBranch, MfCollection, MfContactAttempt, MfCustomer, MfLoan, MfNote, MfPinProposal, MfPromise, MfSamity, MfUser, MfVisit } from './models.js';
import { hasAllBranches } from './rbac.js';
import { isSamityRestricted, samityAllows } from './samity-scope.js';

/**
 * Samities (clusters) under a branch, FR-MF-230. A member belongs to one samity; a staff member may be limited to some samities
 * of their branches (`MfUser.samityIds`, empty = no limit). The samity id is copied onto the member's loans, collections,
 * promises, visits, pin proposals, notes and contact attempts (`samityId`) so every list filters with one clause; moving a member
 * to another samity rewrites those copies (`propagateCustomerSamity`).
 */
const ID = /^[a-f0-9]{24}$/i;
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : (d as string | undefined));

export const samityRef = (s: MfDoc) => ({ id: String(s._id), code: s.code as string, name: nm(s.name) });

/** `{ id, code, name }` for each id (one query); an unknown id is absent from the map. */
export async function samityRefs(ids: (string | null | undefined)[]): Promise<Map<string, ReturnType<typeof samityRef>>> {
  const list = [...new Set(ids.filter((x): x is string => !!x && ID.test(x)))];
  if (!list.length) return new Map();
  return new Map((await MfSamity().find({ _id: { $in: list } }, { code: 1, name: 1 }).lean()).map((s) => [String(s._id), samityRef(s)]));
}

const inBranchScope = (a: MfActor, branchId: string) => hasAllBranches(a.role) || a.branchIds.includes(branchId);
/** Samity list and detail scope: the user's branches and, for a samity-limited user, only their samities. */
function scope(a: MfActor): Record<string, unknown> {
  const f: Record<string, unknown> = hasAllBranches(a.role) ? {} : { branchId: { $in: a.branchIds } };
  if (isSamityRestricted(a)) f._id = { $in: a.samityIds!.filter((x) => ID.test(x)) };
  return f;
}

async function counts(ids: string[]) {
  const [members, users] = await Promise.all([
    MfCustomer().aggregate([{ $match: { samityId: { $in: ids }, status: { $ne: 'closed' } } }, { $group: { _id: '$samityId', n: { $sum: 1 } } }]),
    MfUser().aggregate([{ $match: { active: true, samityIds: { $in: ids } } }, { $unwind: '$samityIds' }, { $match: { samityIds: { $in: ids } } }, { $group: { _id: '$samityIds', n: { $sum: 1 } } }]),
  ]);
  return { members: new Map(members.map((r) => [r._id as string, r.n as number])), users: new Map(users.map((r) => [r._id as string, r.n as number])) };
}

async function dtos(rows: MfDoc[]) {
  const ids = rows.map((r) => String(r._id));
  const [c, branches] = await Promise.all([counts(ids), MfBranch().find({ _id: { $in: [...new Set(rows.map((r) => r.branchId as string))] } }, { code: 1, name: 1 }).lean()]);
  const B = new Map(branches.map((b) => [String(b._id), b]));
  return rows.map((s) => {
    const b = B.get(s.branchId as string);
    return {
      id: String(s._id), branchId: s.branchId as string, branch: { id: s.branchId as string, name: nm(b?.name), code: b?.code ?? '' }, code: s.code as string, name: nm(s.name),
      ...(s.note ? { note: s.note as string } : {}), active: s.active !== false, memberCount: c.members.get(String(s._id)) ?? 0, userCount: c.users.get(String(s._id)) ?? 0,
      version: (s.version as number) ?? 1, createdAt: iso(s.createdAt),
    };
  });
}

export async function listSamities(actor: MfActor, q: { branchId?: string; active?: string; q?: string; cursor?: string }, limit: number) {
  const f: Record<string, unknown> = scope(actor);
  if (q.branchId) {
    if (!inBranchScope(actor, q.branchId)) return { items: [], nextCursor: null };
    f.branchId = q.branchId;
  }
  if (q.active === 'true' || q.active === 'false') f.active = q.active === 'true' ? { $ne: false } : false;
  const text = (q.q ?? '').trim().slice(0, 100);
  if (text) {
    const rx = new RegExp(esc(text), 'i');
    f.$or = [{ code: rx }, { 'name.bn': rx }, { 'name.en': rx }];
  }
  if (q.cursor && ID.test(q.cursor)) f._id = { ...(f._id as object | undefined), $gt: q.cursor };
  const rows = await MfSamity().find(f).sort({ _id: 1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: await dtos(page), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

async function scoped(actor: MfActor, id: string): Promise<MfDoc> {
  const s = ID.test(id) ? await MfSamity().findOne({ _id: id, ...scope(actor) }) : null;
  if (!s) throw new AppError('NOT_FOUND');
  return s;
}
export async function getSamity(actor: MfActor, id: string) {
  return (await dtos([(await scoped(actor, id)).toObject()]))[0]!;
}

/** Members and staff limits are the manager's business; a samity-limited user cannot add or rename samities. */
export async function createSamity(actor: MfActor, b: { branchId: string; code: string; name: { bn: string; en?: string }; note?: string }) {
  if (!inBranchScope(actor, b.branchId)) throw new AppError('FORBIDDEN', { reason: 'BRANCH_OUT_OF_SCOPE' });
  if (isSamityRestricted(actor)) throw new AppError('FORBIDDEN', { reason: 'SAMITY_RESTRICTED' });
  const branch = ID.test(b.branchId) ? await MfBranch().findById(b.branchId).lean() : null;
  if (!branch || !branch.active) throw bad('branchId', 'unknown or inactive branch');
  const code = b.code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{2,12}$/.test(code)) throw bad('code', '2 to 12 letters, digits or hyphens');
  if (await MfSamity().exists({ branchId: b.branchId, code })) throw new AppError('SAMITY_CODE_TAKEN', { code });
  const now = ctx().clock.now();
  let row: MfDoc;
  try {
    row = await MfSamity().create({ branchId: b.branchId, code, name: nm(b.name), ...(b.note ? { note: b.note } : {}), active: true, createdBy: actor.id, version: 1, createdAt: now, updatedAt: now });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError('SAMITY_CODE_TAKEN', { code });
    throw e;
  }
  await recordAudit({ actorId: actor.id, action: 'mf.samity.created', entity: 'samity', entityId: String(row._id), after: { code, name: nm(b.name), branchId: b.branchId } });
  await fanoutUpsert('samity', String(row._id), b.branchId);
  return (await dtos([row.toObject()]))[0]!;
}

export async function patchSamity(actor: MfActor, id: string, b: { name?: { bn: string; en?: string }; note?: string | null; active?: boolean }, ifMatch: number | null) {
  const s = await scoped(actor, id);
  if (ifMatch !== null && ifMatch !== s.version) throw new AppError('PRECONDITION_FAILED');
  if (isSamityRestricted(actor)) throw new AppError('FORBIDDEN', { reason: 'SAMITY_RESTRICTED' });
  const before = { name: nm(s.name), note: s.note ?? null, active: s.active !== false };
  if (b.name) s.name = nm(b.name);
  if (b.note !== undefined) s.note = b.note ?? undefined;
  if (b.active !== undefined) s.active = b.active;
  s.version = (s.version ?? 1) + 1;
  s.updatedAt = ctx().clock.now();
  await s.save();
  await recordAudit({ actorId: actor.id, action: b.active !== undefined && b.active !== before.active ? (b.active ? 'mf.samity.activated' : 'mf.samity.deactivated') : 'mf.samity.updated', entity: 'samity', entityId: id, before, after: { name: nm(s.name), note: s.note ?? null, active: s.active !== false } });
  await fanoutUpsert('samity', id, s.branchId);
  return (await dtos([s.toObject()]))[0]!;
}

/** A samity a member may be put into: of the member's branch, active, and inside the actor's samity limit. Throws 400 otherwise. */
export async function assertMemberSamity(actor: MfActor, samityId: string, branchId: string): Promise<MfDoc> {
  const s = ID.test(samityId) ? await MfSamity().findById(samityId).lean() : null;
  if (!s) throw bad('samityId', 'unknown samity');
  if (s.branchId !== branchId) throw bad('samityId', 'the samity belongs to another branch');
  if (s.active === false) throw bad('samityId', 'the samity is inactive');
  if (!samityAllows(actor, String(s._id))) throw bad('samityId', 'outside your samities');
  return s;
}
/** `mf.customers.samityRequired`: a branch with at least one active samity needs one on each new member. */
export const branchHasActiveSamity = async (branchId: string) => !!(await MfSamity().exists({ branchId, active: { $ne: false } }));

/**
 * `samityIds` of a staff member (admin users API). Each id must be a samity of one of the user's branches. All-branch roles
 * carry no samity limit: their list is stored empty whatever is sent.
 */
export async function normaliseUserSamities(role: string, branchIds: string[], samityIds: string[] | undefined): Promise<string[]> {
  if (!samityIds?.length || hasAllBranches(role as MfActor['role'])) return [];
  const uniq = [...new Set(samityIds)];
  if (uniq.some((x) => !ID.test(x))) throw bad('samityIds', 'unknown samity');
  const rows = await MfSamity().find({ _id: { $in: uniq } }, { branchId: 1 }).lean();
  if (rows.length !== uniq.length) throw bad('samityIds', 'unknown samity');
  if (rows.some((r) => !branchIds.includes(r.branchId as string))) throw bad('samityIds', 'a samity is not in the branches of this user');
  return uniq;
}

/** After a branch list change: keeps only the samities of the branches the user still has. */
export async function pruneSamities(branchIds: string[], samityIds: string[]): Promise<string[]> {
  if (!samityIds.length) return [];
  const rows = await MfSamity().find({ _id: { $in: samityIds.filter((x) => ID.test(x)) } }, { branchId: 1 }).lean();
  return rows.filter((r) => branchIds.includes(r.branchId as string)).map((r) => String(r._id));
}

const DAYS60 = () => new Date(ctx().clock.now().getTime() - 60 * 86400_000).toISOString().slice(0, 10);

/**
 * A staff member's samity list (or branch list) changed: the phone gets the members and their data that came into scope and a
 * delete for what went out (the pull loader drops anything the user may not see, so the upsert of a stale row is harmless).
 */
export async function reemitUserScope(user: { id: string; role: string; branchIds: string[]; samityIds: string[] }, before: { branchIds: string[]; samityIds: string[] }) {
  if (hasAllBranches(user.role as MfActor['role'])) return;
  const allowed = (side: { branchIds: string[]; samityIds: string[] }, branchId?: string, samityId?: string | null) =>
    !!branchId && side.branchIds.includes(branchId) && (side.samityIds.length === 0 || (!!samityId && side.samityIds.includes(samityId)));
  const branches = [...new Set([...before.branchIds, ...user.branchIds])];
  const out: { entity: string; entityId: string; op: 'upsert' | 'delete'; branchId: string; userIds: string[]; reason?: string }[] = [];
  const staff = user.role === 'mf_field_staff';
  const kinds: [string, Model<MfDoc>, Record<string, unknown>][] = [['customer', MfCustomer(), {}], ['loan', MfLoan(), {}], ['note', MfNote(), {}]];
  if (!staff) kinds.push(['promise', MfPromise(), {}], ['pin_proposal', MfPinProposal(), {}], ['collection', MfCollection(), { businessDate: { $gte: DAYS60() } }], ['visit', MfVisit(), { businessDate: { $gte: DAYS60() } }]);
  for (const [entity, model, extra] of kinds) {
    for await (const r of model.find({ branchId: { $in: branches }, ...extra }, { branchId: 1, samityId: 1 }).lean().cursor()) {
      const was = allowed(before, r.branchId as string, r.samityId as string | null), now = allowed(user, r.branchId as string, r.samityId as string | null);
      if (was !== now) out.push({ entity, entityId: String(r._id), op: now ? 'upsert' : 'delete', branchId: r.branchId as string, userIds: [user.id], ...(now ? {} : { reason: 'scope' }) });
    }
  }
  // the samity rows themselves
  const sams = await MfSamity().find({ branchId: { $in: branches } }, { branchId: 1 }).lean();
  for (const s of sams) {
    const was = allowed(before, s.branchId as string, String(s._id));
    const now = allowed(user, s.branchId as string, String(s._id));
    if (was !== now) out.push({ entity: 'samity', entityId: String(s._id), op: now ? 'upsert' : 'delete', branchId: s.branchId as string, userIds: [user.id], ...(now ? {} : { reason: 'scope' }) });
  }
  for (let i = 0; i < out.length; i += 500) await recordMfChanges(out.slice(i, i + 500));
}

/** A member moved to another samity (or none): rewrite the copies on the member's data and tell the phones. */
export async function propagateCustomerSamity(customerId: string, branchId: string, samityId: string | null) {
  const set = { $set: { samityId } };
  await Promise.all([MfLoan(), MfCollection(), MfPromise(), MfVisit(), MfPinProposal(), MfNote(), MfContactAttempt()].map((m) => m.updateMany({ customerId }, set)));
  const out: { entity: string; entityId: string; op: 'upsert'; branchId: string; fanoutBranchId: string }[] = [];
  const add = async (entity: string, model: Model<MfDoc>, extra: Record<string, unknown> = {}) => {
    for (const r of await model.find({ customerId, ...extra }, { _id: 1 }).limit(2000).lean()) out.push({ entity, entityId: String(r._id), op: 'upsert', branchId, fanoutBranchId: branchId });
  };
  await add('note', MfNote());
  await add('promise', MfPromise());
  await add('pin_proposal', MfPinProposal());
  await add('collection', MfCollection(), { businessDate: { $gte: DAYS60() } });
  await add('visit', MfVisit(), { businessDate: { $gte: DAYS60() } });
  for (let i = 0; i < out.length; i += 500) await recordMfChanges(out.slice(i, i + 500));
}
