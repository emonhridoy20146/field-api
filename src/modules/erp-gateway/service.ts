import { ctx } from '../../core/context/index.js';
import { outboxCounts, setOutboxPaused, type OutboxResult } from '../../core/events/outbox.js';
import { businessDate } from '../../core/time/index.js';
import { getSetting } from '../settings/index.js';
import { LaravelErpClient } from './client/laravel-client.js';
import { MockErpClient } from './client/mock-client.js';
import { ErpSyncStateModel } from './models/sync-state.model.js';
import { ErpUnavailableError, type CustomerPage, type ErpClient, type ErpCustomer, type ErpCustomerScope, type PostPaymentInput } from './types.js';

let client: ErpClient | null = null;

export function createClientFromConfig(): ErpClient {
  const c = ctx().config;
  if (c.ERP_MODE === 'mock') return new MockErpClient();
  return new LaravelErpClient({
    baseUrl: c.ERP_BASE_URL!,
    token: c.ERP_API_TOKEN!,
    nextToken: c.ERP_API_TOKEN_NEXT,
    timeoutMs: c.ERP_TIMEOUT_MS,
    onWarn: (data, msg) => ctx().logger.warn(data, msg),
  });
}

export function erpClient(): ErpClient {
  if (!client) client = createClientFromConfig();
  return client;
}

/** Test/dev hook: replace the ERP client (e.g. a seeded MockErpClient). */
export function setErpClient(c: ErpClient): void {
  client = c;
}

export async function isRecordOnly(): Promise<boolean> {
  return ctx().config.ERP_MODE === 'record_only' || (await getSetting<boolean>('erp.recordOnly'));
}

/** Setting `erp.customerScope` (1.44.0); anything unexpected counts as the default. */
export async function customerScope(): Promise<ErpCustomerScope> {
  return (await getSetting<string>('erp.customerScope')) === 'receivables' ? 'receivables' : 'all';
}

async function markSuccess(id: string, cursor: string | null, extra: Record<string, unknown> = {}) {
  const now = ctx().clock.now();
  await ErpSyncStateModel.updateOne(
    { _id: id },
    { $set: { lastSuccessAt: now, consecutiveFailures: 0, lastError: null, lagSec: 0, ...(cursor ? { cursor } : {}), ...extra } },
    { upsert: true },
  );
}

async function markFailure(id: string, err: unknown) {
  await ErpSyncStateModel.updateOne(
    { _id: id },
    {
      $set: { lastErrorAt: ctx().clock.now(), lastError: err instanceof Error ? err.message : String(err) },
      $inc: { consecutiveFailures: 1 },
    },
    { upsert: true },
  );
}

export async function syncBranches(): Promise<number> {
  try {
    const branches = await erpClient().listBranches();
    await ctx().bus.emit('erp.branches.synced', { branches });
    await markSuccess('branches', null);
    return branches.length;
  } catch (e) {
    await markFailure('branches', e);
    throw e;
  }
}

/**
 * Emit one customer to consumers (customers module upserts the read model). `nudge` (1.56.0): the change came from
 * the ERP pushing it (webhook, change list), so the phones holding the customer are told to pull now.
 */
export async function publishCustomer(customer: ErpCustomer, opts: { reconcile?: boolean; nudge?: boolean } = {}): Promise<void> {
  await ctx().bus.emit('erp.customer.synced', { customer, fetchedAt: ctx().clock.now(), reconcile: !!opts.reconcile, nudge: !!opts.nudge });
}

interface SyncResume {
  /** 1.44.0: the customer scope the run was started with; a run of another scope is not continued. */
  scope?: ErpCustomerScope;
  /** Cursor of the page being worked on (null = the branch's first page). */
  cursor: string | null;
  since: string | null;
  serverTime: string | null;
  /** 1.44.0: customers of that page already handled, so a run cut inside a page does not redo them. */
  done?: string[];
}

type PageSkip = NonNullable<CustomerPage['skipped']>[number];

function logSkipped(erpBranchId: string, rows: PageSkip[]) {
  for (const r of rows)
    ctx().logger.warn({ erpBranchId, erpCustomerId: r.erpCustomerId, error: r.error }, 'erp customer row could not be read; skipped');
}

/**
 * FR-ERP-002 delta sync: per ERP branch, customers changed since the watermark (60 s overlap
 * for clock skew / offset pagination, de-duplicated downstream by erpCustomerId).
 *
 * 1.17.0: `budgetMs` stops the run and remembers where it was (`resume` on the branch's sync state), so a host with a
 * short request limit (the manual "Sync from ERP" button on Vercel, 60 s) finishes a first, full pull over several
 * calls. The next run, manual or scheduled, continues from there and only then moves the watermark.
 *
 * 1.44.0 (owner report: the ERP has far more customers than the app shows):
 * - progress is saved after EVERY page, not only when the budget runs out. A run the host stopped (Vercel ends a
 *   function at 60 s; the scheduled job had no budget at all) used to lose all of its progress and the next run
 *   started the same branch from the beginning, so a slow branch could never finish;
 * - the budget is checked per customer, not per page: a page of 100 customers can take longer than the 20 s left
 *   between the 40 s budget and the 60 s stop;
 * - a row the mapper cannot read is skipped and counted (`skipped`) instead of failing the branch for good;
 * - a branch that fails is counted (`failedBranches`) instead of only logged, so the button can say so;
 * - a page that answers with the same cursor again ends the branch instead of looping.
 */
export async function deltaSync(
  opts: { budgetMs?: number; erpBranchIds?: string[] } = {},
): Promise<{ customers: number; branches: number; partial: boolean; skipped: number; failedBranches: number }> {
  const startedAtMs = ctx().clock.now().getTime();
  const overBudget = () => opts.budgetMs !== undefined && ctx().clock.now().getTime() - startedAtMs >= opts.budgetMs;
  const all = await erpClient().listBranches();
  await ctx().bus.emit('erp.branches.synced', { branches: all });
  // 1.56.0: the admin's force sync of one branch (same watermark and resume state as the full run).
  const branches = opts.erpBranchIds ? all.filter((b) => opts.erpBranchIds!.includes(b.erpBranchId)) : all;
  const scope = await customerScope();
  let total = 0;
  let skipped = 0;
  let failedBranches = 0;
  let partial = false;
  for (const b of branches) {
    // always make progress: a run handles at least one customer, so a tiny budget cannot starve the sync
    if (total > 0 && overBudget()) {
      partial = true;
      break;
    }
    const id = `customers:branch:${b.erpBranchId}`;
    const state = await ErpSyncStateModel.findById(id).lean();
    // 1.44.0: the watermark and an unfinished run belong to the scope they were made with (documents from before
    // 1.44.0 have none: receivables). After a scope change the branch is pulled again from the start, otherwise
    // the customers the new scope adds, unchanged since the watermark, would never arrive.
    const stateScope = ((state as { scope?: string } | null)?.scope ?? 'receivables') as ErpCustomerScope;
    const sameScope = stateScope === scope;
    const savedResume = (state?.resume ?? null) as SyncResume | null;
    const resume = savedResume && (savedResume.scope ?? 'receivables') === scope ? savedResume : null;
    const since = resume
      ? resume.since
      : state?.cursor && sameScope
        ? new Date(new Date(state.cursor).getTime() - 60_000).toISOString()
        : null;
    const startedAt = ctx().clock.now();
    const saveResume = (r: SyncResume) => ErpSyncStateModel.updateOne({ _id: id }, { $set: { resume: r } }, { upsert: true });
    try {
      let cursor: string | null = resume?.cursor ?? null;
      let serverTime: string | null = resume?.serverTime ?? null;
      let done = new Set(resume?.done ?? []);
      const branchSkips: PageSkip[] = [];
      for (;;) {
        const page = await erpClient().listCustomers({
          erpBranchId: b.erpBranchId,
          updatedSince: since,
          cursor,
          pageSize: 100,
          scope,
        });
        // Watermark = server time of the FIRST page: rows changed while we paged are picked up next run.
        serverTime ??= page.serverTime;
        if (page.skipped?.length) {
          logSkipped(b.erpBranchId, page.skipped);
          branchSkips.push(...page.skipped);
          skipped += page.skipped.length;
        }
        let cut = false;
        for (const c of page.items) {
          if (done.has(c.erpCustomerId)) continue;
          if (total > 0 && overBudget()) {
            cut = true;
            break;
          }
          await publishCustomer(c);
          done.add(c.erpCustomerId);
          total += 1;
        }
        if (cut) {
          await saveResume({ scope, cursor, since, serverTime, done: [...done] });
          partial = true;
          break;
        }
        const next = page.nextCursor;
        if (!next) break;
        if (next === cursor) {
          ctx().logger.warn({ erpBranchId: b.erpBranchId, cursor }, 'erp returned the same cursor again; branch ended');
          break;
        }
        cursor = next;
        done = new Set();
        await saveResume({ scope, cursor, since, serverTime, done: [] });
        if (overBudget()) {
          partial = true;
          break;
        }
      }
      if (branchSkips.length)
        await ErpSyncStateModel.updateOne({ _id: id }, { $set: { lastSkipped: branchSkips.slice(0, 50) } }, { upsert: true });
      if (partial) break;
      await markSuccess(id, serverTime ?? startedAt.toISOString(), { scope });
      await ErpSyncStateModel.updateOne({ _id: id }, { $set: { resume: null, ...(branchSkips.length ? {} : { lastSkipped: [] }) } });
    } catch (e) {
      failedBranches += 1;
      await markFailure(id, e);
      ctx().logger.warn({ err: e, erpBranchId: b.erpBranchId }, 'erp delta sync failed');
    }
  }
  return { customers: total, branches: branches.length, partial, skipped, failedBranches };
}

const RECONCILE_ID = 'reconcile';

/** Where an unfinished reconcile stands (`erp_sync_state` `reconcile`.resume); `finishedFor` = the Dhaka date of the last full run. */
interface ReconcileState {
  finishedFor?: string;
  /** ERP branches already finished (or failed) in this run. */
  doneBranches?: string[];
  /** The branch being read, the cursor of its current page and the customers of the branch seen so far. */
  branch?: string | null;
  cursor?: string | null;
  seen?: string[];
  unknownSkipped?: boolean;
  total?: number;
}

/**
 * Nightly full reconcile: catches missed deltas and marks ERP-missing customers (never deletes).
 * 1.44.0: one branch failing no longer stops the others; a row the mapper could not read still counts as seen (it
 * is in the ERP), and when such a row has no id the branch marks nobody missing.
 *
 * `budgetMs` (a serverless cron call, ADR-034): the run stops there, remembers the branch, page and customers seen,
 * and the next call goes on. Before, the job had no budget: with thousands of customers it could not finish inside
 * the 60 s a function gets, was stopped every night at the same place and never reached "missing" or the later
 * branches, so a missed delta was never caught. Returns the customers handled by this call; `partial` on the state.
 */
export async function reconcile(opts: { budgetMs?: number } = {}): Promise<number> {
  const startedAtMs = ctx().clock.now().getTime();
  const overBudget = () => opts.budgetMs !== undefined && ctx().clock.now().getTime() - startedAtMs >= opts.budgetMs;
  const branches = await erpClient().listBranches();
  const scope = await customerScope();
  const saved = ((await ErpSyncStateModel.findById(RECONCILE_ID).lean())?.resume ?? null) as ReconcileState | null;
  // A finished run (or none) starts over; an unfinished one goes on where it stopped.
  const st: ReconcileState = saved && !saved.finishedFor && saved.doneBranches ? saved : { doneBranches: [], total: 0 };
  const save = () => ErpSyncStateModel.updateOne({ _id: RECONCILE_ID }, { $set: { resume: st } }, { upsert: true });
  let handled = 0;
  let partial = false;
  for (const b of branches) {
    if (st.doneBranches!.includes(b.erpBranchId)) continue;
    if (handled > 0 && overBudget()) {
      partial = true;
      break;
    }
    try {
      const resumed = st.branch === b.erpBranchId;
      const seen = new Set<string>(resumed ? (st.seen ?? []) : []);
      let unknownSkipped = resumed ? !!st.unknownSkipped : false;
      let cursor: string | null = resumed ? (st.cursor ?? null) : null;
      for (;;) {
        const page: CustomerPage = await erpClient().listCustomers({ erpBranchId: b.erpBranchId, cursor, pageSize: 200, scope });
        let cut = false;
        for (const c of page.items) {
          if (seen.has(c.erpCustomerId)) continue; // handled before the run was cut inside this page
          // always make progress: a call handles at least one customer
          if (handled > 0 && overBudget()) {
            cut = true;
            break;
          }
          await publishCustomer(c, { reconcile: true });
          seen.add(c.erpCustomerId);
          handled += 1;
        }
        if (!cut) {
          if (page.skipped?.length) logSkipped(b.erpBranchId, page.skipped);
          for (const sk of page.skipped ?? []) {
            if (sk.erpCustomerId) seen.add(sk.erpCustomerId);
            else unknownSkipped = true;
          }
          cursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
        }
        if (cut || (cursor && overBudget())) {
          Object.assign(st, { branch: b.erpBranchId, cursor, seen: [...seen], unknownSkipped });
          partial = true;
          break;
        }
        if (!cursor) break;
      }
      if (partial) break;
      if (!unknownSkipped) await ctx().bus.emit('erp.reconcile.completed', { erpBranchId: b.erpBranchId, seenErpCustomerIds: [...seen] });
    } catch (e) {
      await markFailure(`customers:branch:${b.erpBranchId}`, e);
      ctx().logger.warn({ err: e, erpBranchId: b.erpBranchId }, 'erp reconcile failed for branch');
    }
    st.doneBranches!.push(b.erpBranchId);
    Object.assign(st, { branch: null, cursor: null, seen: [], unknownSkipped: false });
  }
  st.total = (st.total ?? 0) + handled;
  if (partial) {
    await save();
    return handled;
  }
  await markSuccess(RECONCILE_ID, null, { resume: { finishedFor: businessDate(ctx().clock.now()), total: st.total } });
  return handled;
}

/**
 * The scheduled reconcile: every 5 minutes from 02:00 to 05:55 Dhaka, a part per call until the night's run is done
 * (a long-running worker without a budget does it all in the first call). An unfinished run goes on the next night.
 */
export async function reconcileNightly(opts: { budgetMs?: number } = {}): Promise<void> {
  const st = ((await ErpSyncStateModel.findById(RECONCILE_ID).lean())?.resume ?? null) as ReconcileState | null;
  if (st?.finishedFor === businessDate(ctx().clock.now())) return;
  await reconcile(opts);
}

/** ERP employees for linking FOS staff (users.erpEmployeeId). Read-through, nothing cached. */
export async function listErpEmployees() {
  const rows = await erpClient().listEmployees();
  return { items: rows.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)) };
}

export async function refreshCustomer(erpCustomerId: string, opts: { nudge?: boolean } = {}): Promise<ErpCustomer | null> {
  const c = await erpClient().getCustomer(erpCustomerId, { scope: await customerScope() });
  if (c) await publishCustomer(c, { nudge: !!opts.nudge });
  return c;
}

// ---------- payment posting (outbox handler) ----------

export interface PostPaymentJob {
  collectionId: string;
  /** The ERP may already hold this payment (an earlier answer was lost): look it up by key before posting. */
  checkFirst?: boolean;
  input: Omit<PostPaymentInput, 'collectedAt'> & { collectedAt: string };
}

export async function handlePostPayment(payload: Record<string, unknown>, attempt: number): Promise<OutboxResult> {
  const job = payload as unknown as PostPaymentJob;
  const bus = ctx().bus;
  if (await isRecordOnly()) {
    await bus.emit('erp.payment.deferred', { collectionId: job.collectionId, reason: 'record_only' });
    return { status: 'done' };
  }
  const c = erpClient();
  if (c instanceof LaravelErpClient && !c.breaker.canRequest())
    return { status: 'retry', error: 'circuit open', delaySec: 60 };
  await bus.emit('erp.payment.posting', { collectionId: job.collectionId, attempt });
  try {
    // After an ambiguous failure, ask Laravel first so a stored payment is never posted twice.
    if (attempt > 1 || job.checkFirst) {
      const found = await c.getPaymentByKey(job.input.idempotencyKey);
      if (found) {
        await bus.emit('erp.payment.posted', { collectionId: job.collectionId, result: found });
        return { status: 'done' };
      }
    }
  } catch (e) {
    if (e instanceof ErpUnavailableError) {
      await bus.emit('erp.payment.retrying', { collectionId: job.collectionId, error: e.message, attempt });
      return { status: 'retry', error: e.message };
    }
    throw e;
  }
  const res = await c.postPayment({ ...job.input, collectedAt: new Date(job.input.collectedAt) });
  switch (res.kind) {
    case 'posted':
      await bus.emit('erp.payment.posted', { collectionId: job.collectionId, result: res });
      return { status: 'done' };
    case 'business_error':
      await bus.emit('erp.payment.rejected', {
        collectionId: job.collectionId,
        code: res.code,
        message: res.message,
        details: res.details,
      });
      return { status: 'done' };
    case 'transient':
      await bus.emit('erp.payment.retrying', { collectionId: job.collectionId, error: res.error, attempt });
      return { status: 'retry', error: res.error, ...(res.retryAfterSec ? { delaySec: res.retryAfterSec } : {}) };
    case 'fatal':
      if (res.code === 'AUTH') {
        // Token/ability problem: pause posting so items are not burnt; ops alert via inbox.
        await setOutboxPaused('erp.post_payment', true);
        await bus.emit('erp.auth_failed', { error: res.error });
        return { status: 'retry', error: res.error, delaySec: 300 };
      }
      await bus.emit('erp.payment.failed', { collectionId: job.collectionId, code: res.code, error: res.error });
      return { status: 'failed', error: res.error };
  }
}

export async function onPostPaymentGaveUp(payload: Record<string, unknown>, error: string): Promise<void> {
  await ctx().bus.emit('erp.payment.failed', {
    collectionId: (payload as unknown as PostPaymentJob).collectionId,
    code: 'GAVE_UP',
    error,
  });
}

export async function resumePosting(): Promise<void> {
  await setOutboxPaused('erp.post_payment', false);
}

export async function status() {
  const states = await ErpSyncStateModel.find({ _id: { $regex: '^customers:branch:' } }).lean();
  const lastSuccess =
    states
      .map((s) => s.lastSuccessAt)
      .filter((d): d is Date => !!d)
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  const now = ctx().clock.now();
  const c = erpClient();
  const out = await outboxCounts('erp.post_payment');
  return {
    mode: (await isRecordOnly()) ? 'record_only' : c.mode,
    lastSuccessAt: lastSuccess ? lastSuccess.toISOString() : '',
    lagSec: lastSuccess ? Math.round((now.getTime() - lastSuccess.getTime()) / 1000) : -1,
    consecutiveFailures: Math.max(0, ...states.map((s) => s.consecutiveFailures ?? 0)),
    circuit: c instanceof LaravelErpClient ? c.breaker.state : 'closed',
    outboxPending: out.pending,
    outboxFailed: out.failed,
  } as const;
}
