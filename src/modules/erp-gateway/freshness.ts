/**
 * 1.56.0 (FR-ERP-010..012, ADR-074): ERP changes reach FOS without waiting for the scheduled pull.
 *
 * - The ERP webhook names a changed customer; FOS fetches it at once (the ERP stays the truth) and the customers
 *   module puts it in the change feed and nudges the phones that hold it.
 * - The ERP change list (`/changes`) is read before each full delta sync, so a missed webhook is caught up.
 * - Admins force a sync of everything, one branch or one customer; phones ask for a short sync on pull-to-refresh.
 *
 * Works the same on Vercel (each call is a function invocation with a time budget) and on a long-running server:
 * everything is bounded by a budget, locks are in Mongo, and work that does not fit is queued in the outbox.
 */
import { ctx } from '../../core/context/index.js';
import { AppError, notFound } from '../../core/errors/index.js';
import { isDuplicateKey } from '../../core/db/index.js';
import { enqueue, outboxCounts, type OutboxResult } from '../../core/events/outbox.js';
import type { AuthUser } from '../../core/security/types.js';
import type { ErpChangeEvent } from './types.js';
import { getSetting } from '../settings/index.js';
import { mapChangeEvent } from './mappers/laravel-v1.js';
import { ErpSyncStateModel } from './models/sync-state.model.js';
import { ErpWebhookEventModel } from './models/webhook-event.model.js';
import { verifyWebhook, webhookAction } from './domain/webhook-signature.js';
import { deltaSync, erpClient, refreshCustomer } from './service.js';

const RUN_ID = 'delta-run';
const CHANGES_ID = 'changes';
const WEBHOOK_ID = 'webhook';
const LOCK_ID = 'manual-sync';
/** Webhook events are remembered this long (replays and ERP retries do nothing). */
const EVENT_TTL_MS = 7 * 86_400_000;
/** An ERP without a change list is asked again after this long (the owner enables it later). */
const CHANGES_REPROBE_MS = 3_600_000;
/** Pull-to-refresh sync budget: the phone waits for it. */
export const FRESH_PULL_BUDGET_MS = 8_000;
/** Budget of a queued run (outbox), small so a cron call keeps its 60 s limit. */
const QUEUED_RUN_BUDGET_MS = 15_000;

export const OUTBOX_REFRESH = 'erp.refresh_customer';
export const OUTBOX_SYNC = 'erp.sync_request';

const nowMs = () => ctx().clock.now().getTime();

// ---------------- one customer, live ----------------

export type FreshFetch = 'fresh' | 'not_found' | 'timeout' | 'unavailable';

/** Setting `erp.freshFetchTimeoutSec` (default 8) in ms. */
export async function freshFetchTimeoutMs(): Promise<number> {
  return Math.max(1, (await getSetting<number>('erp.freshFetchTimeoutSec')) ?? 8) * 1000;
}

/**
 * Fetch one customer from the ERP and update the cache, waiting at most `timeoutMs`. A fetch that loses the race
 * still finishes in the background on a long-running server (harmless: the same update); on Vercel it may be cut,
 * which is why callers queue a refresh on `timeout`.
 */
export async function fetchCustomerFresh(erpCustomerId: string, opts: { timeoutMs?: number; nudge?: boolean } = {}): Promise<FreshFetch> {
  const timeoutMs = opts.timeoutMs ?? (await freshFetchTimeoutMs());
  const work = refreshCustomer(erpCustomerId, { nudge: !!opts.nudge }).then(
    (c): FreshFetch => (c ? 'fresh' : 'not_found'),
    (e: unknown): FreshFetch => {
      ctx().logger.warn({ err: e, erpCustomerId }, 'erp customer fetch failed');
      return 'unavailable';
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<FreshFetch>((res) => {
    timer = setTimeout(() => res('timeout'), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Outbox `erp.refresh_customer`: a refresh the webhook (or the change list) could not finish in time. */
export async function handleRefreshCustomer(payload: Record<string, unknown>): Promise<OutboxResult> {
  const id = String(payload.erpCustomerId ?? '');
  if (!id) return { status: 'failed', error: 'no erpCustomerId' };
  const r = await fetchCustomerFresh(id, { nudge: true });
  return r === 'fresh' || r === 'not_found' ? { status: 'done' } : { status: 'retry', error: `erp ${r}` };
}

// ---------------- HR / payroll events (1.59.0, ADR-077) ----------------

/** What the hr module did with an ERP HR event: applied now, or left for its own retry. */
export type ErpEventOutcome = 'applied' | 'queued' | 'ignored';
export type ErpEventHandler = (ev: ErpChangeEvent) => Promise<ErpEventOutcome>;

let hrHandler: ErpEventHandler | null = null;
/**
 * The hr module handles `attendance.changed`, `hr_settings.changed` and `payroll.changed` (webhook and change list).
 * Registered from its init, so erp-gateway never imports it (hr depends on erp-gateway).
 */
export function registerErpEventHandler(h: ErpEventHandler): void {
  hrHandler = h;
}

async function handleHrEvent(ev: ErpChangeEvent): Promise<ErpEventOutcome> {
  if (!hrHandler) return 'ignored';
  try {
    return await hrHandler(ev);
  } catch (e) {
    ctx().logger.warn({ err: e, type: ev.type }, 'erp hr event failed');
    return 'queued';
  }
}

// ---------------- ERP change list (catch-up) ----------------

/**
 * Reads the ERP change list since the last event id and refreshes each named customer once. Never throws: the
 * delta sync that follows is the safety net. Returns how many customers it refreshed.
 */
export async function catchUpChanges(deadlineMs: number | null): Promise<{ refreshed: number; available: boolean }> {
  const client = erpClient();
  if (!client.listChanges) return { refreshed: 0, available: false };
  const state = (await ErpSyncStateModel.findById(CHANGES_ID).lean()) as { cursor?: string | null; supported?: boolean | null; checkedAt?: Date | null; lastSuccessAt?: Date | null } | null;
  if (state?.supported === false && state.checkedAt && nowMs() - state.checkedAt.getTime() < CHANGES_REPROBE_MS) return { refreshed: 0, available: false };
  let cursor = state?.cursor ?? null;
  const seen = new Set<string>();
  let refreshed = 0;
  try {
    for (let pages = 0; pages < 20; pages++) {
      const page = await client.listChanges(cursor, 100);
      if (!page) {
        await ErpSyncStateModel.updateOne({ _id: CHANGES_ID }, { $set: { supported: false, checkedAt: ctx().clock.now() } }, { upsert: true });
        return { refreshed, available: false };
      }
      // 410: the saved id is older than the ERP keeps. Start again from a time (the ERP takes ISO8601 too): the last
      // good read, else one hour back. Anything older is covered by the delta sync that follows.
      if (page.expired) {
        const restart = (state?.lastSuccessAt ?? new Date(nowMs() - 3_600_000)).toISOString();
        if (cursor === restart) break;
        cursor = restart;
        continue;
      }
      let cut = false;
      for (const ev of page.items) {
        if (refreshed > 0 && deadlineMs !== null && nowMs() >= deadlineMs) {
          cut = true;
          break;
        }
        if (webhookAction(ev.type) === 'hr') await handleHrEvent(ev);
        else if (webhookAction(ev.type) === 'refresh_customer' && ev.erpCustomerId && !seen.has(ev.erpCustomerId)) {
          seen.add(ev.erpCustomerId);
          const r = await fetchCustomerFresh(ev.erpCustomerId, { nudge: true });
          if (r === 'timeout' || r === 'unavailable') await enqueue(OUTBOX_REFRESH, { erpCustomerId: ev.erpCustomerId, eventId: ev.eventId });
          refreshed += 1;
        }
        cursor = ev.eventId;
      }
      if (!cut && page.next) cursor = page.next;
      await ErpSyncStateModel.updateOne(
        { _id: CHANGES_ID },
        { $set: { cursor, supported: true, checkedAt: ctx().clock.now(), lastSuccessAt: ctx().clock.now(), lastError: null, consecutiveFailures: 0 } },
        { upsert: true },
      );
      if (cut || !page.next || !page.items.length || page.hasMore === false) break;
    }
  } catch (e) {
    await ErpSyncStateModel.updateOne(
      { _id: CHANGES_ID },
      { $set: { lastErrorAt: ctx().clock.now(), lastError: e instanceof Error ? e.message.slice(0, 200) : String(e) }, $inc: { consecutiveFailures: 1 } },
      { upsert: true },
    );
    ctx().logger.warn({ err: e }, 'erp change list failed; the delta sync still runs');
  }
  return { refreshed, available: true };
}

// ---------------- delta sync with catch-up ----------------

export interface RunResult {
  customers: number;
  branches: number;
  partial: boolean;
  skipped: number;
  failedBranches: number;
  changes: number;
}

/**
 * The scheduled pull, the admin button and pull-to-refresh all run this: the ERP change list first (full runs only),
 * then the delta sync in the time left. A full run records when it ended (`lastRunAt`, for pull-to-refresh).
 */
export async function runDeltaSync(opts: { budgetMs?: number; erpBranchIds?: string[] } = {}): Promise<RunResult> {
  const t0 = nowMs();
  const full = !opts.erpBranchIds;
  const deadline = opts.budgetMs !== undefined ? t0 + opts.budgetMs : null;
  // The change list gets at most half the budget: the delta sync is the safety net and must always progress.
  const changes = full ? await catchUpChanges(opts.budgetMs !== undefined ? t0 + opts.budgetMs / 2 : null) : { refreshed: 0 };
  const left = deadline !== null ? Math.max(0, deadline - nowMs()) : undefined;
  const out = await deltaSync({ ...(left !== undefined ? { budgetMs: left } : {}), ...(opts.erpBranchIds ? { erpBranchIds: opts.erpBranchIds } : {}) });
  if (full) await ErpSyncStateModel.updateOne({ _id: RUN_ID }, { $set: { lastRunAt: ctx().clock.now(), lastPartial: out.partial } }, { upsert: true });
  return { ...out, changes: changes.refreshed };
}

// ---------------- the lock (one run at a time, across instances) ----------------

async function acquireLock(ms: number): Promise<boolean> {
  const now = ctx().clock.now();
  try {
    const got = await ErpSyncStateModel.findOneAndUpdate(
      { _id: LOCK_ID, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { lockedUntil: new Date(now.getTime() + ms) } },
      { upsert: true, new: true },
    ).lean();
    return !!got;
  } catch (e) {
    // upsert collides with the existing locked document (duplicate _id) → somebody else is syncing
    if (isDuplicateKey(e)) return false;
    throw e;
  }
}

const releaseLock = () => ErpSyncStateModel.updateOne({ _id: LOCK_ID }, { $set: { lockedUntil: null } });

// ---------------- admin force sync (FR-ERP-007, scopes 1.56.0) ----------------

export type SyncTarget = { kind: 'all' } | { kind: 'branch'; erpBranchId: string } | { kind: 'customer'; erpCustomerId: string };
export type SyncTargetResolver = (user: AuthUser, q: { branchId?: string; customerId?: string }) => Promise<SyncTarget>;

let resolver: SyncTargetResolver | null = null;
/**
 * The customers module resolves a FOS branch/customer id to the ERP one and applies the caller's scope (404 when out
 * of scope). Registered from its init, so erp-gateway never imports it (no cycle).
 */
export function registerSyncTargetResolver(r: SyncTargetResolver): void {
  resolver = r;
}

export async function resolveSyncTarget(user: AuthUser, q: { branchId?: string | undefined; customerId?: string | undefined }): Promise<SyncTarget> {
  if (q.branchId && q.customerId)
    throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'customerId', message: 'send branchId or customerId, not both' }] });
  if (!q.branchId && !q.customerId) return { kind: 'all' };
  if (!resolver) throw notFound(q.customerId ? 'customer' : 'branch');
  return resolver(user, { ...(q.branchId ? { branchId: q.branchId } : {}), ...(q.customerId ? { customerId: q.customerId } : {}) });
}

/** Oldest last-success over the ERP branches: every branch is at least this fresh. */
export async function lastSyncAt(): Promise<Date | null> {
  const states = await ErpSyncStateModel.find({ _id: { $regex: '^customers:branch:' } }, { lastSuccessAt: 1 }).lean();
  const dates = states.map((s) => s.lastSuccessAt).filter((d): d is Date => !!d);
  return dates.sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * 1.17.0 "Sync from ERP" button, scopes since 1.56.0. One run at a time (Mongo lock); cut at `budgetMs`, `partial`
 * tells the button to call again. ERP unreachable → 503 ERP_UNAVAILABLE.
 */
export async function manualSync(budgetMs: number, target: SyncTarget = { kind: 'all' }) {
  if (!(await acquireLock(budgetMs + 20_000))) throw new AppError('RATE_LIMITED', { reason: 'SYNC_RUNNING', retryAfterSec: 10 });
  const t0 = nowMs();
  try {
    let out: RunResult;
    if (target.kind === 'customer') {
      const r = await fetchCustomerFresh(target.erpCustomerId, { timeoutMs: budgetMs, nudge: true });
      if (r === 'timeout' || r === 'unavailable') throw new Error(`customer fetch ${r}`);
      out = { customers: r === 'fresh' ? 1 : 0, branches: 0, partial: false, skipped: 0, failedBranches: 0, changes: 0 };
    } else {
      out = await runDeltaSync({ budgetMs, ...(target.kind === 'branch' ? { erpBranchIds: [target.erpBranchId] } : {}) });
    }
    return {
      ...out,
      scope: target.kind,
      lastSyncAt: iso(await lastSyncAt()),
      durationMs: nowMs() - t0,
      finishedAt: ctx().clock.now().toISOString(),
    };
  } catch (e) {
    throw new AppError('ERP_UNAVAILABLE', { reason: e instanceof Error ? e.message.slice(0, 120) : 'unknown' });
  } finally {
    await releaseLock();
  }
}

/** `wait: false`: the next cron call or worker pass runs it (outbox `erp.sync_request`). */
export async function queueSync(target: SyncTarget) {
  await enqueue(OUTBOX_SYNC, { target });
  return { queued: true as const, scope: target.kind, lastSyncAt: iso(await lastSyncAt()) };
}

export async function handleSyncRequest(payload: Record<string, unknown>): Promise<OutboxResult> {
  const target = (payload.target ?? { kind: 'all' }) as SyncTarget;
  try {
    const r = await manualSync(QUEUED_RUN_BUDGET_MS, target);
    // A run that stopped for time continues: the next dispatch picks the item up again.
    return r.partial ? { status: 'retry', error: 'partial', delaySec: 1 } : { status: 'done' };
  } catch (e) {
    const busy = e instanceof AppError && e.code === 'RATE_LIMITED';
    return { status: 'retry', error: busy ? 'sync running' : e instanceof Error ? e.message : String(e), delaySec: busy ? 30 : 60 };
  }
}

// ---------------- pull-to-refresh (FR-ERP-012) ----------------

export interface FreshOutcome {
  ran: boolean;
  coalesced?: boolean;
  skipped?: 'recent' | 'busy' | 'erp_unavailable';
  partial?: boolean;
  lastSyncAt: string | null;
}

let inflight: Promise<FreshOutcome> | null = null;

async function lastRun(): Promise<{ at: Date | null; partial: boolean }> {
  const s = (await ErpSyncStateModel.findById(RUN_ID).lean()) as { lastRunAt?: Date | null; lastPartial?: boolean } | null;
  return { at: s?.lastRunAt ?? null, partial: !!s?.lastPartial };
}

async function freshRun(): Promise<FreshOutcome> {
  const maxAgeSec = (await getSetting<number>('erp.freshPullMaxAgeSec')) ?? 60;
  const last = await lastRun();
  if (last.at && !last.partial && nowMs() - last.at.getTime() < maxAgeSec * 1000) return { ran: false, skipped: 'recent', lastSyncAt: iso(last.at) };
  if (!(await acquireLock(FRESH_PULL_BUDGET_MS + 20_000))) return { ran: false, skipped: 'busy', lastSyncAt: iso(last.at) };
  try {
    const out = await runDeltaSync({ budgetMs: FRESH_PULL_BUDGET_MS });
    return { ran: true, partial: out.partial, lastSyncAt: iso((await lastRun()).at) };
  } catch (e) {
    ctx().logger.warn({ err: e }, 'fresh pull: erp sync failed');
    return { ran: false, skipped: 'erp_unavailable', lastSyncAt: iso(last.at) };
  } finally {
    await releaseLock();
  }
}

/**
 * A short delta sync before a phone's pull when the last one is older than `erp.freshPullMaxAgeSec`. Requests that
 * arrive while one runs in this process join it (`coalesced`); on another instance the Mongo lock answers `busy`.
 * Never throws: the pull goes on with what FOS has.
 */
export async function freshPull(): Promise<FreshOutcome> {
  if (inflight) return { ...(await inflight), coalesced: true };
  inflight = freshRun().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ---------------- the webhook (FR-ERP-010) ----------------

export type WebhookStatus = 'applied' | 'queued' | 'duplicate' | 'ignored';

export async function receiveWebhook(h: {
  timestamp: string | undefined;
  signature: string | undefined;
  eventId: string | undefined;
  rawBody: string | null;
  body: unknown;
}): Promise<{ received: true; eventId: string; status: WebhookStatus }> {
  const secret = ctx().config.ERP_WEBHOOK_SECRET;
  if (!secret) throw notFound('route');
  const verdict = verifyWebhook({ secret, timestamp: h.timestamp, signature: h.signature, rawBody: h.rawBody ?? '', nowSec: Math.floor(nowMs() / 1000) });
  if (verdict !== 'ok') {
    ctx().logger.warn({ verdict }, 'erp webhook refused');
    throw new AppError('UNAUTHENTICATED', { reason: verdict === 'stale' ? 'WEBHOOK_STALE' : 'WEBHOOK_SIGNATURE' });
  }
  const ev = mapChangeEvent(h.body);
  if (!ev) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'body', message: 'id and type required' }] });
  if (h.eventId && h.eventId !== ev.eventId) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'X-Field-Event-Id', message: 'does not match body id' }] });
  const now = ctx().clock.now();
  await ErpSyncStateModel.updateOne({ _id: WEBHOOK_ID }, { $set: { lastReceivedAt: now, lastEventType: ev.type } }, { upsert: true });
  try {
    await ErpWebhookEventModel.create({ _id: ev.eventId, type: ev.type, erpCustomerId: ev.erpCustomerId, receivedAt: now, expiresAt: new Date(now.getTime() + EVENT_TTL_MS) });
  } catch (e) {
    if (isDuplicateKey(e)) return { received: true, eventId: ev.eventId, status: 'duplicate' };
    throw e;
  }
  const done = async (status: Exclude<WebhookStatus, 'duplicate'>) => {
    await ErpWebhookEventModel.updateOne({ _id: ev.eventId }, { $set: { status } });
    return { received: true as const, eventId: ev.eventId, status };
  };
  if (webhookAction(ev.type) === 'ignore') return done('ignored');
  if (webhookAction(ev.type) === 'hr') return done(await handleHrEvent(ev));
  // No customer named: the next delta sync (every 2 min, or a phone's pull-to-refresh) brings the change.
  if (!ev.erpCustomerId) return done('queued');
  const r = await fetchCustomerFresh(ev.erpCustomerId, { nudge: true });
  if (r === 'fresh' || r === 'not_found') return done('applied');
  await enqueue(OUTBOX_REFRESH, { erpCustomerId: ev.erpCustomerId, eventId: ev.eventId });
  return done('queued');
}

export async function webhookInfo(): Promise<{ enabled: boolean; lastReceivedAt: string | null }> {
  const s = (await ErpSyncStateModel.findById(WEBHOOK_ID).lean()) as { lastReceivedAt?: Date | null } | null;
  return { enabled: !!ctx().config.ERP_WEBHOOK_SECRET, lastReceivedAt: iso(s?.lastReceivedAt) };
}

// ---------------- status (FR-ERP-011) ----------------

export async function syncStatus() {
  const last = await lastSyncAt();
  const run = await lastRun();
  const wh = await webhookInfo();
  const changes = (await ErpSyncStateModel.findById(CHANGES_ID).lean()) as { supported?: boolean | null } | null;
  const branches = await ErpSyncStateModel.find({ _id: { $regex: '^customers:branch:' } }).lean();
  const errored = await ErpSyncStateModel.find({ lastError: { $ne: null }, consecutiveFailures: { $gt: 0 } }).sort({ lastErrorAt: -1 }).limit(20).lean();
  return {
    lastSyncAt: iso(last),
    lagSec: last ? Math.round((nowMs() - last.getTime()) / 1000) : -1,
    lastRunAt: iso(run.at),
    lastWebhookAt: wh.lastReceivedAt,
    webhookEnabled: wh.enabled,
    changesFeed: changes?.supported === true ? 'available' : changes?.supported === false ? 'unavailable' : 'unknown',
    pending: {
      refreshes: (await outboxCounts(OUTBOX_REFRESH)).pending,
      syncRequests: (await outboxCounts(OUTBOX_SYNC)).pending,
      resumingBranches: branches.filter((b) => !!b.resume).length,
    },
    errors: errored.map((s) => ({
      scope: String(s._id).replace(/^customers:branch:/, 'branch:'),
      message: String(s.lastError ?? '').slice(0, 200),
      at: iso(s.lastErrorAt),
      consecutiveFailures: s.consecutiveFailures ?? 0,
    })),
  };
}
