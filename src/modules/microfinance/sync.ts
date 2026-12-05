import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash, withIdempotency, type IdempotencyModel } from '../../core/idempotency/index.js';
import type { MfActor } from './auth.js';
import { noticeDto, notExpiredFilter } from './notifications.js';
import { MfBranch, MfSamity, MfChange, MfCollection, MfCounter, MfCustomer, MfNote, MfNotice, MfPinProposal, MfPromise, MfVisit, MfDevice, MfHoliday, MfIdempotency, MfLoan, MfShift, MfUser } from './models.js';
import { meOf } from './auth.js';
import * as PL from './places.js';
import { syncSharedPlaces } from './places.js';
import { SharedPlace } from './shared-places.js';
import { customerDetail, scopeFilter } from './customers.js';
import { loanDto } from './loan-view.js';
import { collectionDto } from './collections.js';
import { visitDto, noteDto } from './visits.js';
import { promiseDto } from './promises.js';
import { pinDto } from './pins.js';
import { dayOf } from './attendance.js';
import { getSettings, flagsFor } from './settings.js';
import { permissionSet, hasAllBranches } from './rbac.js';
import { samityAllows, samityLimit } from './samity-scope.js';
export { recordMfChange, fanoutUpsert, fanoutDelete } from './feed.js';

const PAGE = 500;
const ENTITIES = ['branch', 'samity', 'staff', 'shift', 'holiday', 'customer', 'loan', 'collection', 'visit', 'note', 'promise', 'pin_proposal', 'notice', 'place'] as const;
type Entity = (typeof ENTITIES)[number];
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d);
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });

/** Version gate (FR-MF-017): an app older than `mf.app.minVersion` answers 426 UPGRADE_REQUIRED on sync. */
export async function versionGate(clientHeader: string | undefined, compare: (a: string, b: string) => number, parse: (h: string | undefined) => { app: string; version: string } | null) {
  const c = parse(clientHeader);
  if (!c || c.app !== 'ashar-alo') return;
  const min = (await import('./settings.js')).settingValue<string>('mf.app.minVersion', null);
  const m = (await min) ?? '0.0.0';
  if (compare(c.version, m) < 0) throw new AppError('UPGRADE_REQUIRED', { minVersion: m });
}

async function loadEntity(actor: MfActor, entity: string, ids: string[], canNid: boolean): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  const inScope = (branchId: string, samityId?: string | null) => (hasAllBranches(actor.role) || actor.branchIds.includes(branchId)) && samityAllows(actor, samityId);
  if (entity === 'customer') {
    for (const c of await MfCustomer().find({ _id: { $in: ids }, ...(await scopeFilter(actor)) })) out.set(String(c._id), await customerDetail(actor, c.toObject(), canNid, false));
  } else if (entity === 'loan') {
    const scope = await scopeFilter(actor);
    const custIds = new Set((await MfCustomer().find({ ...scope }, { _id: 1 }).lean()).map((c) => String(c._id)));
    for (const l of await MfLoan().find({ _id: { $in: ids } }).lean()) if (inScope(l.branchId as string, l.samityId as string | null) && custIds.has(l.customerId as string)) out.set(String(l._id), await loanDto(l));
  } else if (entity === 'collection') {
    for (const c of await MfCollection().find({ _id: { $in: ids } }).lean()) if (c.collectorId === actor.id || (actor.role !== 'mf_field_staff' && inScope(c.branchId as string, c.samityId as string | null))) out.set(String(c._id), await collectionDto(c));
  } else if (entity === 'visit') {
    for (const v of await MfVisit().find({ _id: { $in: ids } }).lean()) if (v.userId === actor.id || (actor.role !== 'mf_field_staff' && inScope(v.branchId as string, v.samityId as string | null))) out.set(String(v._id), await visitDto(v));
  } else if (entity === 'note') {
    for (const n of await MfNote().find({ _id: { $in: ids } }).lean()) if (inScope(n.branchId as string, n.samityId as string | null)) out.set(String(n._id), await noteDto(n));
  } else if (entity === 'promise') {
    for (const p of await MfPromise().find({ _id: { $in: ids } }).lean()) if (p.userId === actor.id || (actor.role !== 'mf_field_staff' && inScope(p.branchId as string, p.samityId as string | null))) out.set(String(p._id), await promiseDto(p));
  } else if (entity === 'pin_proposal') {
    for (const p of await MfPinProposal().find({ _id: { $in: ids } }).lean()) if (p.proposedBy === actor.id || (actor.role !== 'mf_field_staff' && inScope(p.branchId as string, p.samityId as string | null))) out.set(String(p._id), await pinDto(p));
  } else if (entity === 'notice') {
    for (const n of await MfNotice().find({ _id: { $in: ids }, recipientIds: actor.id, ...notExpiredFilter() }).lean()) out.set(String(n._id), noticeDto(n, actor.id));
  } else if (entity === 'place') {
    for (const [id, d] of await PL.syncLoad(ids)) out.set(id, d);
  } else if (entity === 'attendance_day') {
    // id = `${userId}:${date}`: my own day, or a day of someone in my scope
    for (const id of ids) {
      const [uid, date] = id.split(':') as [string, string];
      const u = uid === actor.id ? null : await MfUser().findById(uid).lean();
      const own = uid === actor.id;
      if (!own && (actor.role === 'mf_field_staff' || !u || !(hasAllBranches(actor.role) || (u.branchIds ?? []).some((b: string) => actor.branchIds.includes(b))))) continue;
      out.set(id, { ...(await dayOf(uid, own ? (actor.branchIds[0] ?? '') : ((u?.branchIds ?? [])[0] ?? ''), date)) });
    }
  } else if (entity === 'samity') {
    for (const s of await MfSamity().find({ _id: { $in: ids } }).lean()) if (inScope(s.branchId as string, String(s._id))) out.set(String(s._id), { id: String(s._id), branchId: s.branchId, code: s.code, name: nm(s.name), ...(s.note ? { note: s.note } : {}), active: s.active !== false });
  } else if (entity === 'branch') {
    for (const b of await MfBranch().find({ _id: { $in: ids } }).lean()) if (inScope(String(b._id))) out.set(String(b._id), { id: String(b._id), code: b.code, name: nm(b.name), active: !!b.active, ...(b.location?.lat != null ? { location: { lat: b.location.lat, lng: b.location.lng } } : {}) });
  } else if (entity === 'staff') {
    for (const u of await MfUser().find({ _id: { $in: ids }, branchIds: { $in: actor.branchIds } }).lean()) out.set(String(u._id), { id: String(u._id), name: nm(u.name), employeeCode: u.employeeCode ?? '', role: u.role, active: !!u.active });
  } else if (entity === 'shift') {
    for (const s of await MfShift().find({ _id: { $in: ids } }).lean()) out.set(String(s._id), { id: String(s._id), name: nm(s.name), startTime: s.startTime, endTime: s.endTime, graceMin: s.graceMin, breakMin: s.breakMin });
  } else if (entity === 'holiday') {
    for (const h of await MfHoliday().find({ _id: { $in: ids } }).lean()) out.set(String(h._id), { id: String(h._id), date: h.date, name: nm(h.name), branchIds: h.branchIds ?? [] });
  }
  return out;
}

/** First install: the whole scope, staged by entity, keyset-paged by `_id`. `feedSeq` is where the first pull starts. */
export async function bootstrap(actor: MfActor, cursor: string | undefined, canNid: boolean) {
  const [stageName, last] = (cursor ?? `${ENTITIES[0]}:`).split(':') as [Entity, string];
  const si = ENTITIES.indexOf(stageName);
  if (si < 0) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'cursor', message: 'invalid' }] });
  const scope = await scopeFilter(actor);
  const model = { branch: MfBranch(), samity: MfSamity(), staff: MfUser(), shift: MfShift(), holiday: MfHoliday(), customer: MfCustomer(), loan: MfLoan(), collection: MfCollection(), visit: MfVisit(), note: MfNote(), promise: MfPromise(), pin_proposal: MfPinProposal(), notice: MfNotice(), place: SharedPlace() }[stageName] as unknown as ReturnType<typeof MfBranch>;
  const f: Record<string, unknown> = last ? { _id: { $gt: last } } : {};
  if (stageName === 'staff') f.branchIds = { $in: actor.branchIds };
  if (stageName === 'samity' && !hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, actor.samityIds.length ? { _id: { ...(f._id as object | undefined), $in: actor.samityIds } } : {});
  if (stageName === 'customer') Object.assign(f, scope);
  if (stageName === 'branch' && !hasAllBranches(actor.role)) f._id = { ...(f._id as object), $in: actor.branchIds };
  if (stageName === 'collection') {
    // the snapshot carries the last 60 days; the phone's own are always there, a manager also sees the branch
    f.businessDate = { $gte: new Date(ctx().clock.now().getTime() - 60 * 86400_000).toISOString().slice(0, 10) };
    if (actor.role === 'mf_field_staff') f.collectorId = actor.id;
    else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  }
  if (stageName === 'visit') {
    f.businessDate = { $gte: new Date(ctx().clock.now().getTime() - 60 * 86400_000).toISOString().slice(0, 10) };
    if (actor.role === 'mf_field_staff') f.userId = actor.id;
    else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  }
  if (stageName === 'pin_proposal') {
    f.status = { $in: ['pending', 'approved', 'rejected'] };
    if (actor.role === 'mf_field_staff') f.proposedBy = actor.id;
    else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  }
  if (stageName === 'promise') {
    if (actor.role === 'mf_field_staff') f.userId = actor.id;
    else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  }
  if (stageName === 'notice') Object.assign(f, { recipientIds: actor.id }, notExpiredFilter());
  if (stageName === 'place') f.status = 'active';
  if (stageName === 'note' && !hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  if (stageName === 'loan') Object.assign(f, { branchId: hasAllBranches(actor.role) ? { $exists: true } : { $in: actor.branchIds } }, hasAllBranches(actor.role) ? {} : samityLimit(actor));
  const ids = (await model.find(f, { _id: 1 }).sort({ _id: 1 }).limit(PAGE + 1).lean()).map((r) => String(r._id));
  const page = ids.slice(0, PAGE);
  const loaded = await loadEntity(actor, stageName, page, canNid);
  const items = page.filter((id) => loaded.has(id)).map((id) => ({ entity: stageName, id, data: loaded.get(id)! }));
  const more = ids.length > PAGE;
  const nextStage = ENTITIES[si + 1];
  const nextCursor = more ? `${stageName}:${page[page.length - 1]}` : nextStage ? `${nextStage}:` : null;
  const head = (await MfCounter().findById('sync_seq').lean())?.value ?? 0;
  return { stage: stageName, items, nextCursor, done: nextCursor === null, serverTime: iso(ctx().clock.now()), feedSeq: head };
}

/** Incremental feed. A cursor below the floor cannot be continued: 410 CURSOR_EXPIRED → fresh snapshot, outbox kept. */
export async function pull(actor: MfActor, cursor: string | undefined, limit: number, canNid: boolean) {
  await syncSharedPlaces().catch(() => undefined); // places set from the Howlader app (shared collection)
  const from = Number(cursor ?? 0) || 0;
  const floor = (await MfCounter().findById('sync_floor').lean())?.value ?? 0;
  if (from > 0 && from < floor) throw new AppError('CURSOR_EXPIRED');
  const head = (await MfCounter().findById('sync_seq').lean())?.value ?? 0;
  const rows = await MfChange()
    .find({ seq: { $gt: from }, $or: [{ userIds: actor.id }, { fanoutBranchId: { $in: actor.branchIds } }, ...(hasAllBranches(actor.role) ? [{ fanoutBranchId: { $ne: null } }] : [])] })
    .sort({ seq: 1 })
    .limit(limit + 1)
    .lean();
  const page = rows.slice(0, limit);
  const byEntity = new Map<string, string[]>();
  for (const r of page) byEntity.set(r.entity as string, [...(byEntity.get(r.entity as string) ?? []), r.entityId as string]);
  const loaded = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [e, ids] of byEntity) loaded.set(e, await loadEntity(actor, e, [...new Set(ids)], canNid));
  const changes = page.map((r) => {
    const data = loaded.get(r.entity as string)?.get(r.entityId as string);
    // a missing record (deleted, or no longer in this user's scope) is a delete: the phone removes it after its own pending mutations
    return r.op === 'delete' || !data ? { seq: r.seq, entity: r.entity, op: 'delete', id: r.entityId } : { seq: r.seq, entity: r.entity, op: 'upsert', id: r.entityId, data };
  });
  const hasMore = rows.length > limit;
  const settings = (await getSettings({ appOnly: true })).values;
  return {
    changes, nextCursor: String(hasMore ? page[page.length - 1]!.seq : Math.max(from, head)), hasMore, serverTime: iso(ctx().clock.now()),
    me: await meOf(actor), settings, flags: await flagsFor(actor.branchIds[0] ?? null), permissions: [...(await permissionSet(actor))].sort(),
  };
}

// ---------- push (ADR-MF-009): idempotent dispatcher with an entity registry
export interface SyncMutationIn {
  mutationId: string;
  entity: string;
  op: string;
  payload: Record<string, unknown>;
  clientTime: string;
}
export interface SyncResult {
  mutationId: string;
  status: 'applied' | 'replayed' | 'conflict' | 'rejected';
  entityId?: string;
  code?: string;
  message?: string;
  data?: Record<string, unknown>;
}
export interface MutationHandler {
  /** permission key, checked before the handler runs */
  permission?: string;
  /** `mf.module.*` sub-flag that must be on */
  flag?: string;
  apply: (actor: MfActor, m: SyncMutationIn) => Promise<{ entityId: string; conflict?: { code: string; message?: string }; data?: Record<string, unknown> }>;
}
/** Later phases register their mutation types here (collection in MF-4, visit/note/promise in MF-5, …). */
const registry = new Map<string, MutationHandler>();
export const registerMutation = (entity: string, h: MutationHandler) => void registry.set(entity, h);
export const registeredMutations = () => [...registry.keys()];

export async function push(actor: MfActor, mutations: SyncMutationIn[], has: (key: string) => Promise<boolean>) {
  if (mutations.length > 50) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'mutations', message: 'at most 50' }] });
  const flags = await flagsFor(actor.branchIds[0] ?? null);
  const results: SyncResult[] = [];
  for (const m of mutations) {
    const h = registry.get(m.entity);
    if (!h) { results.push({ mutationId: m.mutationId, status: 'rejected', code: 'UNKNOWN_ENTITY', message: `no handler for ${m.entity}` }); continue; }
    if ((h.permission && !(await has(h.permission))) ) { results.push({ mutationId: m.mutationId, status: 'rejected', code: 'FORBIDDEN' }); continue; }
    if (h.flag && !flags[h.flag]) { results.push({ mutationId: m.mutationId, status: 'rejected', code: 'FEATURE_DISABLED', message: h.flag }); continue; }
    try {
      const r = await withIdempotency(`mf.sync:${actor.id}`, m.mutationId, payloadHash({ entity: m.entity, op: m.op, payload: m.payload }), async () => {
        const out = await h.apply(actor, m);
        return { statusCode: 200, body: { entityId: out.entityId, conflict: out.conflict ?? null, data: out.data ?? {} }, entityId: out.entityId };
      }, MfIdempotency() as unknown as typeof IdempotencyModel);
      const b = r.body as { entityId: string; conflict: { code: string; message?: string } | null; data: Record<string, unknown> };
      results.push({ mutationId: m.mutationId, status: b.conflict ? 'conflict' : r.replayed ? 'replayed' : 'applied', entityId: b.entityId, ...(b.conflict ? b.conflict : {}), data: b.data });
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'INTERNAL';
      // a failed mutation stays visible in the phone's Problems with its code; it is never silently dropped
      results.push({ mutationId: m.mutationId, status: 'rejected', code, message: e instanceof Error ? e.message : undefined });
    }
  }
  return { results, serverTime: iso(ctx().clock.now()) };
}

/** Device sync state (what the office sees in Devices): last sync, app version, pending count reported by the phone. */
export async function touchDevice(actor: MfActor, state: { appVersion?: string | null; pending?: number } = {}) {
  if (!actor.deviceId) return;
  await MfDevice().updateOne({ userId: actor.id, deviceId: actor.deviceId }, { $set: { lastSeenAt: ctx().clock.now(), ...(state.appVersion ? { appVersion: state.appVersion } : {}), ...(state.pending != null ? { pendingMutations: state.pending, lastSyncAt: ctx().clock.now() } : {}) } });
}
