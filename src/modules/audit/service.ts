import { Schema, model, type ClientSession } from 'mongoose';
import { createHash } from 'node:crypto';
import { ctx } from '../../core/context/index.js';
import { withTransaction } from '../../core/db/index.js';
import { canonicalJson } from '../../core/idempotency/index.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import { branchQuery, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import { AUDIT_GROUPS, humanizeCode } from '../../core/module/catalog.js';
import type { AuditActionDef, I18n } from '../../core/module/types.js';
import { AuditLogModel } from './models/audit-log.model.js';

const headSchema = new Schema({ _id: String, seq: Number, hash: String }, { collection: 'audit_head', versionKey: false });
const AuditHeadModel = model('AuditHead', headSchema);

const GENESIS = 'genesis';

export interface AuditActor {
  id: string | null;
  role: string | null;
  name?: string | { bn?: string; en?: string } | null;
}

export interface AuditEntryInput {
  actor: AuditActor | null;
  action: string;
  entity: string;
  entityId?: string | null;
  branchId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  meta?: { ip?: string | null; deviceId?: string | null; requestId?: string | null; userAgent?: string | null };
  money?: boolean;
}

function actorFields(a: AuditEntryInput['actor']) {
  if (!a) return { actorId: null, actorRole: 'system', actorName: 'system' };
  const n = a.name;
  const name = n && typeof n === 'object' ? (n.en || n.bn || null) : (n ?? null);
  return { actorId: a.id, actorRole: a.role, actorName: name };
}

export function computeHash(prevHash: string, body: Record<string, unknown>): string {
  return createHash('sha256').update(prevHash).update(canonicalJson(body)).digest('hex');
}

/**
 * Append an audit entry with a hash chain (ADR-023). Pass the caller's session so the entry
 * commits atomically with the change it describes.
 */
export async function record(entry: AuditEntryInput, session?: ClientSession): Promise<void> {
  // Without a caller transaction the entry still gets one of its own: the chain head and the log row are two
  // writes, and a process stopped between them left a head whose row does not exist, so every later entry failed
  // chain verification (FR-AUD-004) from then on.
  if (!session) return withTransaction((own) => record(entry, own));
  const base = {
    at: ctx().clock.now(),
    ...actorFields(entry.actor),
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId ?? null,
    branchId: entry.branchId ?? null,
    before: entry.before ?? null,
    after: entry.after ?? null,
    reason: entry.reason ?? null,
    ip: entry.meta?.ip ?? null,
    deviceId: entry.meta?.deviceId ?? null,
    userAgent: entry.meta?.userAgent ?? null,
    requestId: entry.meta?.requestId ?? null,
    money: entry.money ?? false,
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    const head = (await AuditHeadModel.findById('head').session(session ?? null).lean()) ?? { seq: 0, hash: GENESIS };
    const seq = (head.seq ?? 0) + 1;
    const prevHash = head.hash ?? GENESIS;
    const doc = { ...base, seq, prevHash };
    const hash = computeHash(prevHash, JSON.parse(JSON.stringify(doc)) as Record<string, unknown>);
    const res = await AuditHeadModel.updateOne(
      head.seq ? { _id: 'head', seq: head.seq } : { _id: 'head', seq: { $exists: false } },
      { $set: { seq, hash } },
      { upsert: !head.seq, session },
    ).catch((e: unknown) => {
      if ((e as { code?: number }).code === 11000) return { modifiedCount: 0, upsertedCount: 0 };
      throw e;
    });
    if (res.modifiedCount === 0 && res.upsertedCount === 0) continue; // lost the race; retry
    await AuditLogModel.create([{ ...doc, hash }], { session });
    return;
  }
  throw new Error('audit: could not append after retries');
}

/** Verify the hash chain (restore drill, FR-AUD-004). Returns first broken seq or null. */
export async function verifyChain(): Promise<{ ok: boolean; checked: number; brokenAt: number | null }> {
  let prev = GENESIS;
  let checked = 0;
  for await (const d of AuditLogModel.find().sort({ seq: 1 }).lean().cursor()) {
    const { _id, hash, ...rest } = d as unknown as Record<string, unknown> & { hash: string };
    void _id;
    const body = JSON.parse(JSON.stringify(rest)) as Record<string, unknown>;
    if (rest.prevHash !== prev || computeHash(prev, body) !== hash) return { ok: false, checked, brokenAt: rest.seq as number };
    prev = hash;
    checked++;
  }
  return { ok: true, checked, brokenAt: null };
}

export interface AuditQuery {
  branchId?: string;
  actorId?: string;
  action?: string;
  /** 1.61.0: one of the catalog groups (`other` = codes the catalog does not name). */
  group?: string;
  entity?: string;
  entityId?: string;
  from?: string;
  to?: string;
  limit: number;
  cursor?: string;
}

// ---------------- 1.61.0 (FR-AUD-005): readable entries ----------------

/** What an entry's target is called, from the module that owns that kind of record. */
export interface AuditTargetInfo {
  name: I18n | null;
  code: string | null;
}
type TargetResolver = (ids: string[]) => Promise<Map<string, AuditTargetInfo>>;
type ActorResolver = (ids: string[]) => Promise<Map<string, { branchCode: string | null }>>;
type Summarizer = (e: { entityId: string; before: unknown; after: unknown }, target: AuditTargetInfo | null) => I18n | null;

const targetResolvers = new Map<string, TargetResolver>();
const summarizers = new Map<string, Summarizer>();
let actorResolver: ActorResolver | null = null;

/** Modules that own a kind of record (`entity`) say how it is named (users, branches, customers, settings). */
export function registerAuditTargets(entity: string, resolve: TargetResolver): void {
  targetResolvers.set(entity, resolve);
}
/** The users module tells the actor's home branch code. */
export function registerAuditActors(resolve: ActorResolver): void {
  actorResolver = resolve;
}
/** A module may phrase the summary of one of its actions (e.g. settings.changed: "Cash limit: ৳50,000 → ৳60,000"). */
export function registerAuditSummary(action: string, summarize: Summarizer): void {
  summarizers.set(action, summarize);
}

export interface AuditCatalogAction extends AuditActionDef {
  module: string;
}

/** Every audit action the modules declare, and the groups (GET /audit/catalog). */
export function catalog(): { groups: { key: string; label: I18n }[]; actions: AuditCatalogAction[] } {
  const actions = ctx().manifests.flatMap((m) => (m.auditActions ?? []).map((a) => ({ ...a, module: m.name })));
  actions.sort((a, b) => a.action.localeCompare(b.action));
  return { groups: AUDIT_GROUPS, actions };
}

function actionIndex(): Map<string, AuditCatalogAction> {
  return new Map(catalog().actions.map((a) => [a.action, a]));
}

/** A code nobody declared (older entries, tests) still reads as words, in the group `other`. */
export function labelOf(action: string, index = actionIndex()): { label: I18n; group: string } {
  const a = index.get(action);
  if (a) return { label: a.label, group: a.group };
  const h = humanizeCode(action);
  return { label: { en: h, bn: h }, group: 'other' };
}

async function safely<T>(f: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await f();
  } catch {
    return fallback; // a name lookup never breaks the audit log
  }
}

const nameText = (n: I18n | null, lang: 'en' | 'bn') => (n ? n[lang] || n.en || n.bn : '');

type Row = { _id: { toHexString(): string }; at: Date; actorId?: string | null; actorName?: string | null; actorRole?: string | null; action: string; entity: string; entityId?: string | null; branchId?: string | null; before?: unknown; after?: unknown; reason?: string | null; ip?: string | null; deviceId?: string | null; requestId?: string | null };

function phrase(r: Row, t: AuditTargetInfo | null): I18n | null {
  const custom = summarizers.get(r.action);
  if (!custom) return null;
  try {
    return custom({ entityId: r.entityId ?? '', before: r.before, after: r.after }, t);
  } catch {
    return null;
  }
}

/** The API shape of entries, with label, group, target, actor branch code and a one-line summary. */
export async function present(rows: Row[]) {
  const index = actionIndex();
  const byEntity = new Map<string, Set<string>>();
  for (const r of rows) if (r.entityId) (byEntity.get(r.entity) ?? byEntity.set(r.entity, new Set()).get(r.entity)!).add(r.entityId);
  const targets = new Map<string, Map<string, AuditTargetInfo>>();
  for (const [entity, ids] of byEntity) {
    const resolve = targetResolvers.get(entity);
    if (resolve) targets.set(entity, await safely(() => resolve([...ids]), new Map()));
  }
  const actorIds = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))];
  const actors = actorResolver && actorIds.length ? await safely(() => actorResolver!(actorIds), new Map()) : new Map<string, { branchCode: string | null }>();
  return rows.map((r) => {
    const { label, group } = labelOf(r.action, index);
    const t = r.entityId ? (targets.get(r.entity)?.get(r.entityId) ?? null) : null;
    const target = { type: r.entity, id: r.entityId ?? '', name: t?.name ?? null, code: t?.code ?? null };
    const phrased = phrase(r, t);
    const what = (lang: 'en' | 'bn') => [nameText(t?.name ?? null, lang), t?.code ? `(${t.code})` : ''].filter(Boolean).join(' ');
    const summary = phrased ?? { en: [label.en, what('en')].filter(Boolean).join(': '), bn: [label.bn, what('bn')].filter(Boolean).join(': ') };
    return {
      id: r._id.toHexString(),
      at: r.at.toISOString(),
      actor: { id: r.actorId ?? '', name: r.actorName ?? '', role: r.actorRole ?? '', branchCode: r.actorId ? (actors.get(r.actorId)?.branchCode ?? null) : null },
      action: r.action,
      label,
      group,
      entity: r.entity,
      entityId: r.entityId ?? '',
      target,
      summary,
      branchId: r.branchId ?? '',
      before: (r.before as Record<string, unknown> | null) ?? {},
      after: (r.after as Record<string, unknown> | null) ?? {},
      reason: r.reason ?? '',
      ip: r.ip ?? '',
      deviceId: r.deviceId ?? '',
      requestId: r.requestId ?? '',
    };
  });
}

export async function list(user: AuthUser, q: AuditQuery) {
  const filter: Record<string, unknown> = {};
  if (!hasAllBranches(user)) Object.assign(filter, branchQuery(user, q.branchId));
  else if (q.branchId) filter.branchId = q.branchId;
  if (q.actorId) filter.actorId = q.actorId;
  // Audit 2026-12-13 (item 4): only a trailing `*` is a wildcard; every other character is matched literally.
  if (q.action) filter.action = q.action.endsWith('*') ? { $regex: `^${q.action.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } : q.action;
  if (q.group) {
    const inGroup = catalog().actions.filter((a) => a.group === q.group).map((a) => a.action);
    filter.$and = [...((filter.$and as unknown[]) ?? []), { action: q.group === 'other' ? { $nin: catalog().actions.map((a) => a.action) } : { $in: inGroup } }];
  }
  if (q.entity) filter.entity = q.entity;
  if (q.entityId) filter.entityId = q.entityId;
  if (q.from || q.to) filter.at = { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lte: new Date(q.to) } : {}) };
  const c = decodeCursor<{ seq: number }>(q.cursor);
  if (c) filter.seq = { $lt: c.seq };
  const rows = await AuditLogModel.find(filter).sort({ seq: -1 }).limit(q.limit + 1).lean();
  const page = rows.slice(0, q.limit);
  return {
    items: await present(page as unknown as Row[]),
    nextCursor: rows.length > q.limit ? encodeCursor({ seq: page[page.length - 1]!.seq }) : null,
  };
}

/** 1.62.0 (FR-REP-012): how many of these actions each person did in [from, to] (staff activity counters). */
export async function actionCounts(actorIds: string[], actions: string[], from: Date, to: Date): Promise<Map<string, Record<string, number>>> {
  if (!actorIds.length || !actions.length) return new Map();
  const rows = await AuditLogModel.aggregate<{ _id: { a: string; x: string }; n: number }>([
    { $match: { actorId: { $in: [...new Set(actorIds)] }, at: { $gte: from, $lte: to }, action: { $in: actions } } },
    { $group: { _id: { a: '$actorId', x: '$action' }, n: { $sum: 1 } } },
  ]);
  const out = new Map<string, Record<string, number>>();
  for (const r of rows) out.set(r._id.a, { ...(out.get(r._id.a) ?? {}), [r._id.x]: r.n });
  return out;
}

/**
 * 1.62.0 (FR-REP-012): one person's entries of these actions, newest first, as a report reads them (label, target and
 * summary; no IP, device or diff, which stay behind audit.view).
 */
export async function actionsOf(actorId: string, actions: string[], from: Date, to: Date, q: { limit: number; cursor?: string | undefined }) {
  const c = decodeCursor<{ seq: number }>(q.cursor);
  const rows = await AuditLogModel.find({ actorId, action: { $in: actions }, at: { $gte: from, $lte: to }, ...(c ? { seq: { $lt: c.seq } } : {}) })
    .sort({ seq: -1 })
    .limit(q.limit + 1)
    .lean();
  const page = rows.slice(0, q.limit);
  const items = (await present(page as unknown as Row[])).map((r) => ({ id: r.id, at: r.at, action: r.action, label: r.label, summary: r.summary, target: r.target, branchId: r.branchId }));
  return { items, nextCursor: rows.length > q.limit ? encodeCursor({ seq: page[page.length - 1]!.seq }) : null };
}

export interface AuditReportRow {
  at: Date;
  actorName: string;
  actorRole: string;
  action: string;
  entity: string;
  entityId: string;
  branchId: string;
  reason: string;
  requestId: string;
}

/**
 * Audit entries of a period in the caller's scope, oldest first (export). Before/after snapshots, IPs
 * and device ids stay out: they can hold personal data and are for the on-screen log only.
 */
export async function reportRows(user: AuthUser, q: { branchId?: string | undefined; from: Date; to: Date }, limit: number): Promise<AuditReportRow[]> {
  const filter: Record<string, unknown> = { at: { $gte: q.from, $lte: q.to } };
  if (!hasAllBranches(user)) Object.assign(filter, branchQuery(user, q.branchId));
  else if (q.branchId) filter.branchId = q.branchId;
  const rows = await AuditLogModel.find(filter).sort({ seq: 1 }).limit(limit).lean();
  return rows.map((r) => ({ at: r.at, actorName: r.actorName ?? '', actorRole: r.actorRole ?? '', action: r.action, entity: r.entity, entityId: r.entityId ?? '', branchId: r.branchId ?? '', reason: r.reason ?? '', requestId: r.requestId ?? '' }));
}
