import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError } from '../../core/errors/index.js';
import { failedOutboxByType } from '../../core/events/outbox.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import { formatBdt } from '../../core/money/index.js';
import type { I18n } from '../../core/module/types.js';
import { hasAllBranches, type AuthUser } from '../../core/security/types.js';
import { getUsers } from '../users/index.js';
import { getSetting } from '../settings/index.js';
import { stuckCollections, cashNotDepositedByCollector, depositsWithNotCounted } from '../collections/index.js';
import { staleDevices } from '../sync/index.js';
import { stuckSelfies } from '../attendance/index.js';
import { handoversNotApplied } from '../handovers/index.js';
import { branchInScope } from './trends.js';

export const STUCK_KINDS = [
  'collection_posting_stuck',
  'collection_failed',
  'collection_conflict',
  'cash_not_deposited',
  'deposit_has_not_counted',
  'outbox_failed',
  'device_sync_stale',
  'selfie_upload_stuck',
  'handover_not_applied',
] as const;
export type StuckKind = (typeof STUCK_KINDS)[number];

export const stuckQuery = z.object({
  branchId: z.string().max(64).optional(),
  kind: z.enum(STUCK_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

const POSTING_STUCK_MIN = 15;
const DEVICE_STALE_HOURS = 24;

export interface StuckItem {
  kind: StuckKind;
  entity: string;
  entityId: string;
  branchId: string | null;
  userId: string | null;
  since: string;
  ageMin: number;
  amountPoisha: number | null;
  count: number | null;
  summary: I18n;
  link: string;
}

const money = (p: number) => ({ en: formatBdt(p, 'latin'), bn: formatBdt(p, 'bn') });

/**
 * D4 (1.91.0, FR-REP-014): everything that waits for a person, oldest first, in the caller's scope. Items without a
 * branch (failed outbox work) are shown only to users who see every branch. Summaries carry names, receipt numbers and
 * amounts, never phone numbers or photo links.
 */
export async function stuckItems(user: AuthUser, q: z.infer<typeof stuckQuery>) {
  const asked = branchInScope(user, q.branchId);
  const branchIds = asked ? [asked] : hasAllBranches(user) ? null : user.branchIds;
  const nowD = ctx().clock.now();
  const now = nowD.getTime();
  const want = (k: StuckKind) => !q.kind || q.kind === k;
  const items: (Omit<StuckItem, 'ageMin' | 'since' | 'summary'> & { at: Date; names?: string[]; text: (n: (id: string | null) => string) => I18n })[] = [];

  if (want('collection_posting_stuck') || want('collection_failed') || want('collection_conflict'))
    for (const c of await stuckCollections(branchIds, POSTING_STUCK_MIN)) {
      const kind: StuckKind = c.state === 'posting' ? 'collection_posting_stuck' : c.state === 'conflict' ? 'collection_conflict' : 'collection_failed';
      if (!want(kind)) continue;
      const m = money(c.amountPoisha);
      const what = { collection_posting_stuck: ['still being sent to the ERP', 'ইআরপিতে পাঠানো আটকে আছে'], collection_failed: ['could not be sent to the ERP', 'ইআরপিতে পাঠানো যায়নি'], collection_conflict: ['in conflict with the ERP', 'ইআরপির সাথে অমিল'] }[kind as 'collection_failed'];
      items.push({ kind, entity: 'collection', entityId: c.id, branchId: c.branchId, userId: c.collectorId, amountPoisha: c.amountPoisha, count: null, at: c.since, link: `/collections/${c.id}`, text: (n) => ({ en: `${c.receiptNo} · ${m.en} · ${n(c.collectorId)}: ${what[0]}`, bn: `${c.receiptNo} · ${m.bn} · ${n(c.collectorId)}: ${what[1]}` }) });
    }

  if (want('cash_not_deposited')) {
    const days = Math.max(1, (await getSetting<number>('reports.cashNotDepositedDays')) ?? 2);
    for (const r of await cashNotDepositedByCollector(branchIds, new Date(now - days * 86_400_000))) {
      const m = money(r.poisha);
      items.push({ kind: 'cash_not_deposited', entity: 'user', entityId: r.collectorId, branchId: r.branchId, userId: r.collectorId, amountPoisha: r.poisha, count: r.count, at: r.oldest, link: `/cash/positions?userId=${r.collectorId}`, text: (n) => ({ en: `${n(r.collectorId)} holds ${m.en} cash from ${days}+ days ago (${r.count} collections)`, bn: `${n(r.collectorId)}-এর কাছে ${days}+ দিন আগের ${m.bn} নগদ জমা হয়নি (${r.count}টি কালেকশন)` }) });
    }
  }

  if (want('deposit_has_not_counted'))
    for (const d of await depositsWithNotCounted(branchIds)) {
      const m = money(d.poisha);
      items.push({ kind: 'deposit_has_not_counted', entity: 'deposit', entityId: d.depositId, branchId: d.branchId, userId: d.collectorId, amountPoisha: d.poisha, count: d.count, at: d.since, link: `/cash/deposits/${d.depositId}`, text: (n) => ({ en: `Deposit of ${n(d.collectorId)} holds ${d.count} collection(s) that no longer count (${m.en})`, bn: `${n(d.collectorId)}-এর জমায় ${d.count}টি কালেকশন আর গণনায় নেই (${m.bn})` }) });
    }

  if (want('outbox_failed') && !asked && hasAllBranches(user))
    for (const o of await failedOutboxByType()) {
      if (o.type.startsWith('mf.')) continue;
      items.push({ kind: 'outbox_failed', entity: 'outbox', entityId: o.type, branchId: null, userId: null, amountPoisha: null, count: o.count, at: o.oldest, link: '/system/jobs', text: () => ({ en: `${o.count} background task(s) of type ${o.type} failed`, bn: `${o.type} ধরনের ${o.count}টি কাজ ব্যর্থ হয়েছে` }) });
    }

  if (want('device_sync_stale'))
    for (const d of await staleDevices(branchIds, new Date(now - DEVICE_STALE_HOURS * 3_600_000))) {
      items.push({ kind: 'device_sync_stale', entity: 'device', entityId: d.deviceId, branchId: d.branchId, userId: d.userId, amountPoisha: null, count: d.pending, at: d.lastSyncAt ?? nowD, link: `/users/${d.userId}/device-health`, text: (n) => ({ en: `${n(d.userId)}'s phone has ${d.pending} unsent change(s) and has not synced for ${DEVICE_STALE_HOURS}+ h`, bn: `${n(d.userId)}-এর ফোনে ${d.pending}টি পরিবর্তন পাঠানো হয়নি, ${DEVICE_STALE_HOURS}+ ঘণ্টা সিঙ্ক হয়নি` }) });
    }

  if (want('selfie_upload_stuck'))
    for (const e of await stuckSelfies(branchIds)) {
      items.push({ kind: 'selfie_upload_stuck', entity: 'attendance_event', entityId: e.eventId, branchId: e.branchId, userId: e.userId, amountPoisha: null, count: null, at: e.since, link: `/attendance/days?userId=${e.userId}`, text: (n) => ({ en: `${n(e.userId)}: attendance photo (${e.type}) not uploaded`, bn: `${n(e.userId)}: হাজিরার ছবি (${e.type}) আসেনি` }) });
    }

  if (want('handover_not_applied'))
    for (const h of await handoversNotApplied(branchIds)) {
      items.push({ kind: 'handover_not_applied', entity: 'handover', entityId: h.id, branchId: h.branchId, userId: h.toUserId, names: [h.fromUserId], amountPoisha: null, count: null, at: h.since, link: `/handovers/${h.id}`, text: (n) => ({ en: `Handover ${n(h.fromUserId)} → ${n(h.toUserId)} from ${h.effectiveDate} is not applied`, bn: `${n(h.fromUserId)} → ${n(h.toUserId)} হস্তান্তর (${h.effectiveDate}) কার্যকর হয়নি` }) });
    }

  items.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.entityId < b.entityId ? -1 : 1));
  const counts = Object.fromEntries(STUCK_KINDS.map((k) => [k, items.filter((i) => i.kind === k).length]));
  const cur = decodeCursor<{ o: number }>(q.cursor);
  const offset = cur && Number.isInteger(cur.o) && cur.o >= 0 ? cur.o : 0;
  if (q.cursor && !cur) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'cursor', message: 'invalid cursor' }] });
  const page = items.slice(offset, offset + q.limit);
  const users = await getUsers([...new Set(page.flatMap((i) => [i.userId, ...(i.names ?? [])]).filter((x): x is string => !!x))]);
  const nameOf = (id: string | null) => {
    const u = id ? users.get(id) : undefined;
    return u ? u.name.en || u.name.bn : '—';
  };
  return {
    items: page.map(({ at, text, names: _names, ...i }) => ({ ...i, since: at.toISOString(), ageMin: Math.max(0, Math.floor((now - at.getTime()) / 60_000)), summary: text(nameOf) })),
    counts,
    nextCursor: offset + q.limit < items.length ? encodeCursor({ o: offset + q.limit }) : null,
  };
}
