import { ctx } from '../../core/context/index.js';
import type { I18n } from '../../core/module/types.js';
import { formatBdt } from '../../core/money/index.js';
import { autoResolve, raise, type InboxContext } from './service.js';

type P = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const t = (bn: string, en: string): I18n => ({ bn, en });
const DAY = 86_400_000;

interface Raise {
  event: string;
  type: string;
  when?: (p: P) => boolean;
  id: (p: P) => string;
  entity: string;
  summary: (p: P) => I18n;
  link: (p: P) => string;
  delayMs?: number;
  /** 1.42.0 (ADR-054): shown to every holder of this permission in any branch (shared records such as map places). */
  permission?: string;
  /** 1.62.0 (FR-INB-004): what the item is about; items about a user get `staff` (+ `date`) by default. */
  context?: (p: P) => InboxContext;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const i18n = (v: unknown): I18n | undefined => (v && typeof v === 'object' && 'en' in v && 'bn' in v ? { bn: str((v as I18n).bn), en: str((v as I18n).en) } : undefined);

/** Drop the keys with no value so the stored context stays small. */
function compact(c: InboxContext): InboxContext {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== '' && v !== null)) as InboxContext;
}

function farPinSummary(p: P): I18n {
  const m = num(p.deviceDistanceM);
  if (m === undefined) return t('ফোনের লোকেশন ছাড়া ম্যাপে পিন বসানো হয়েছে — যাচাই করুন', 'Pin set on the map without a phone location — please check');
  return t(`ফোন থেকে ${Math.round(m)} মিটার দূরে পিন বসানো হয়েছে — যাচাই করুন`, `Pin set ${Math.round(m)} m away from the phone — please check`);
}

function defaultContext(r: Raise, p: P): InboxContext | undefined {
  if (r.context) return compact(r.context(p));
  if (r.entity !== 'user' && !p.userId) return undefined;
  const id = str(p.userId);
  return id ? compact({ staff: { id }, date: str(p.businessDate) || undefined }) : undefined;
}

/** promise.broken (1.62.0): "Rahim (C-1042) · ৳ 2,000 due 2026-11-20 · 3rd break · by Karim". */
function brokenSummary(p: P): I18n {
  const name = i18n(p.customerName) ?? { bn: '', en: '' };
  const code = str(p.customerCode);
  const who = (l: 'bn' | 'en') => [name[l] || name.en || name.bn, code ? `(${code})` : ''].filter(Boolean).join(' ');
  const amount = num(p.promisedAmountPoisha);
  const date = str(p.promisedDate);
  const breaks = num(p.breakCount) ?? 0;
  const partial = p.status === 'partially_kept';
  const money = (l: 'bn' | 'en') => (amount !== undefined ? formatBdt(amount, l === 'bn' ? 'bn' : 'latin') : '');
  const en = [`${partial ? 'Partly kept' : 'Broken'} promise: ${who('en')}`.trim(), [money('en'), date ? `due ${date}` : ''].filter(Boolean).join(' '), breaks > 1 ? `${breaks} breaks` : ''].filter(Boolean).join(' · ');
  const bn = [`${partial ? 'আংশিক রক্ষিত' : 'ভাঙা'} প্রতিশ্রুতি: ${who('bn')}`.trim(), [money('bn'), date ? `${date} তারিখে` : ''].filter(Boolean).join(' '), breaks > 1 ? `${breaks} বার ভেঙেছে` : ''].filter(Boolean).join(' · ');
  return { bn, en };
}

/** customer.address_request (1.65.0): "Second address change: Rahim (C-1042)" or "… removal: …". */
function addressSummary(p: P): I18n {
  const name = i18n(p.customerName) ?? { bn: '', en: '' };
  const code = str(p.customerCode);
  const who = (l: 'bn' | 'en') => [name[l] || name.en || name.bn, code ? `(${code})` : ''].filter(Boolean).join(' ');
  return p.kind === 'remove'
    ? t(`দ্বিতীয় ঠিকানা মুছে ফেলার অনুরোধ: ${who('bn')}`.trim(), `Second address removal request: ${who('en')}`.trim())
    : t(`দ্বিতীয় ঠিকানা পরিবর্তনের অনুরোধ: ${who('bn')}`.trim(), `Second address change request: ${who('en')}`.trim());
}

/** FR-INB-001: events that open a "needs attention" item. Types and severities are declared by the owning modules. */
const RAISE: Raise[] = [
  { event: 'collection.conflict', type: 'collection.conflict', id: (p) => str(p.collectionId), entity: 'collection', summary: (p) => t(`আদায়ে সমস্যা: ${str(p.code)}`, `Collection conflict: ${str(p.code)}`), link: (p) => `/collections/${str(p.collectionId)}` },
  { event: 'collection.posting_failed', type: 'collection.posting_failed', id: (p) => str(p.collectionId), entity: 'collection', summary: () => t('আদায় ERP-তে পোস্ট করা যায়নি', 'Collection could not be posted to the ERP'), link: (p) => `/collections/${str(p.collectionId)}` },
  {
    event: 'collection.received',
    type: 'collection.flagged',
    when: (p) => Array.isArray(p.flags) && p.flags.length > 0,
    id: (p) => str(p.collectionId),
    entity: 'collection',
    summary: (p) => t(`সন্দেহজনক আদায়: ${(p.flags as string[]).join(', ')}`, `Flagged collection: ${(p.flags as string[]).join(', ')}`),
    link: (p) => `/collections/${str(p.collectionId)}`,
  },
  { event: 'cash.limit_reached', type: 'cash.over_limit', when: (p) => p.state === 'exceeded', id: (p) => str(p.userId), entity: 'user', summary: () => t('হাতে নগদ সীমা ছাড়িয়েছে', 'Cash on hand is over the limit'), link: (p) => `/cash?userId=${str(p.userId)}` },
  { event: 'cash.deposit.recorded', type: 'cash.deposit.pending', id: (p) => str(p.depositId), entity: 'deposit', summary: () => t('জমা ২৪ ঘণ্টার বেশি যাচাই হয়নি', 'Deposit unverified for more than 24 hours'), link: () => '/cash/deposits?status=pending', delayMs: DAY },
  { event: 'handover.unaccepted', type: 'handover.unaccepted', id: (p) => str(p.handoverId), entity: 'handover', summary: () => t('হস্তান্তর ২৪ ঘণ্টায় গৃহীত হয়নি', 'Handover not accepted within 24 hours'), link: (p) => `/handovers/${str(p.handoverId)}` },
  { event: 'tag.review_requested', type: 'tag.review', id: (p) => str(p.eventId), entity: 'customer', summary: (p) => (p.kind === 'balance_cleared' ? t('ট্যাগ করা গ্রাহকের বকেয়া শূন্য', 'Tagged customer cleared the balance') : t('ট্যাগ অনুমোদনের অপেক্ষায়', 'Tag waiting for approval')), link: () => '/tags/review-queue' },
  // 1.65.0 (FR-CUS-025): a staff member asked to change or remove a customer's second address; closed by the decision.
  {
    event: 'customer.address_request.created',
    type: 'customer.address_request',
    id: (p) => str(p.requestId),
    entity: 'customer',
    summary: (p) => addressSummary(p),
    link: () => '/customers/address-requests',
    context: (p) => ({
      customer: { id: str(p.customerId), ...(i18n(p.customerName) ? { name: i18n(p.customerName)! } : {}), ...(str(p.customerCode) ? { code: str(p.customerCode) } : {}) },
      ...(str(p.requestedBy) ? { staff: { id: str(p.requestedBy) } } : {}),
      text: str(p.text) || undefined,
    }),
  },
  // 1.96.0 (FR-CUS-027): a map pin applied at once although the phone was not near the pick; the office checks it
  { event: 'customer.location.set_far', type: 'customer.pin_far', id: (p) => str(p.proposalId), entity: 'customer', summary: farPinSummary, link: (p) => `/customers/${str(p.customerId)}`, context: (p) => ({ customer: { id: str(p.customerId) }, staff: { id: str(p.proposedBy) } }) },
  { event: 'customer.location.proposed', type: 'location.proposal', id: (p) => str(p.proposalId), entity: 'customer', summary: () => t('লোকেশন প্রস্তাব অনুমোদনের অপেক্ষায়', 'Location proposal waiting for approval'), link: () => '/location-proposals' },
  // 1.62.0 (FR-INB-004): the payload carries who and how much (older payloads without them still read "Broken promise").
  {
    event: 'promise.broken',
    type: 'promise.broken',
    id: (p) => str(p.promiseId),
    entity: 'promise',
    summary: (p) => (p.customerName || p.promisedAmountPoisha !== undefined ? brokenSummary(p) : t('প্রতিশ্রুতি রক্ষা হয়নি', 'Promise broken')),
    link: (p) => `/customers/${str(p.customerId)}`,
    context: (p) => ({
      customer: { id: str(p.customerId), ...(i18n(p.customerName) ? { name: i18n(p.customerName)! } : {}), ...(str(p.customerCode) ? { code: str(p.customerCode) } : {}) },
      ...(str(p.ownerId) ? { staff: { id: str(p.ownerId) } } : {}),
      // 2026-12-16: who recorded the promise (name read when listed); events from before have none.
      ...(str(p.createdBy) ? { maker: { id: str(p.createdBy) } } : {}),
      amountPoisha: num(p.promisedAmountPoisha),
      date: str(p.promisedDate) || undefined,
      breakCount: num(p.breakCount),
      promiseId: str(p.promiseId) || undefined,
    }),
  },
  { event: 'attendance.absent', type: 'attendance.absent', id: (p) => `${str(p.userId)}:${str(p.businessDate)}`, entity: 'user', summary: (p) => t(`${str(p.businessDate)} তারিখে অনুপস্থিত`, `Absent on ${str(p.businessDate)}`), link: (p) => `/attendance?userId=${str(p.userId)}` },
  // 1.57.0 (FR-ATT-016): the phone said a photo was taken but it never arrived; one item per event, closed when it arrives.
  {
    event: 'attendance.selfie_upload_stuck',
    type: 'attendance.selfie_upload_stuck',
    id: (p) => str(p.eventId),
    entity: 'user',
    summary: (p) => t(`${str(p.userName)}: ${str(p.businessDate)} তারিখের হাজিরার ছবি ফোন থেকে আসেনি`, `${str(p.userName)}: attendance photo of ${str(p.businessDate)} has not arrived from the phone`),
    link: (p) => `/attendance?userId=${str(p.userId)}&date=${str(p.businessDate)}`,
  },
  { event: 'location.mock_detected', type: 'location.mock', id: (p) => `${str(p.userId)}:${str(p.businessDate)}`, entity: 'user', summary: (p) => t(`${str(p.businessDate)} তারিখে নকল GPS ধরা পড়েছে`, `Mock GPS detected on ${str(p.businessDate)}`), link: (p) => `/location/history?userId=${str(p.userId)}&date=${str(p.businessDate)}` },
  { event: 'location.tracking_lost', type: 'location.tracking_lost', id: (p) => `${str(p.userId)}:${str(p.businessDate)}`, entity: 'user', summary: () => t('ডিউটিতে থাকা অবস্থায় ট্র্যাকিং বন্ধ', 'Tracking stopped while on duty'), link: (p) => `/location/latest?userId=${str(p.userId)}` },
  // 1.58.0 (FR-LOC-017): one item per tracking incident, closed when points resume (or GPS is back, or duty ends).
  {
    event: 'location.tracking_incident_opened',
    type: 'tracking.lost',
    when: (p) => p.kind === 'tracking_lost',
    id: (p) => str(p.incidentId),
    entity: 'user',
    summary: (p) => t(`${str(p.userName)}: ডিউটিতে লোকেশন আসছে না (অ্যাপ বন্ধ বা ফোন বন্ধ)`, `${str(p.userName)}: no location while on duty (app or phone off)`),
    link: (p) => `/tracking?userId=${str(p.userId)}&date=${str(p.businessDate)}`,
  },
  {
    event: 'location.tracking_incident_opened',
    type: 'tracking.gps_off',
    when: (p) => p.kind === 'gps_off',
    id: (p) => str(p.incidentId),
    entity: 'user',
    summary: (p) =>
      p.reason === 'permission_denied'
        ? t(`${str(p.userName)}: ডিউটিতে লোকেশনের অনুমতি বন্ধ`, `${str(p.userName)}: location permission denied while on duty`)
        : t(`${str(p.userName)}: ডিউটিতে GPS বন্ধ`, `${str(p.userName)}: GPS off while on duty`),
    link: (p) => `/tracking?userId=${str(p.userId)}&date=${str(p.businessDate)}`,
  },
  { event: 'leave.requested', type: 'leave.requested', id: (p) => str(p.leaveId), entity: 'leave_request', summary: () => t('ছুটির আবেদন অপেক্ষমাণ', 'Leave request pending'), link: () => '/leave-requests?status=pending' },
  // 1.38.0 (FR-PLC-004): a staff member asked to move a map place; one item per request, closed by the decision.
  // 1.42.0 (ADR-054): places belong to no branch, so the item goes to every `place.manage` holder.
  { event: 'place.move_requested', type: 'place.move_request', permission: 'place.manage', id: (p) => `${str(p.placeId)}:${str(p.requestClientId)}`, entity: 'place', summary: (p) => t(`জায়গা সরানোর অনুরোধ: ${str(p.name)}`, `Place move request: ${str(p.name)}`), link: () => '/places/move-requests' },
  { event: 'task.resolve_requested', type: 'task.resolve_requested', id: (p) => str(p.taskId), entity: 'task', summary: (p) => t(`কাজ যাচাইয়ের অপেক্ষায়: ${str(p.title)}`, `Task waiting for verification: ${str(p.title)}`), link: () => '/tasks?status=resolve_requested' },
  // 1.48.0 (FR-REQ-005, ADR-066): a request waits in the super admin queue. No branch: it goes to every
  // `request.important.manage` holder (and the every-branch roles), not to the branch managers of the creator's branch.
  { event: 'request.top_waiting', type: 'request.important', permission: 'request.important.manage', id: (p) => str(p.requestId), entity: 'request', summary: (p) => t(`সুপার অ্যাডমিনের অপেক্ষায় অনুরোধ: ${str(p.title)}`, `Request waiting for the super admin: ${str(p.title)}`), link: (p) => `/requests/${str(p.requestId)}` },
];

/** Events that close an item without a human: [event, item type, id from payload]. */
const RESOLVE: [string, string, (p: P) => string][] = [
  ['collection.resolved', 'collection.conflict', (p) => str(p.collectionId)],
  ['collection.voided', 'collection.conflict', (p) => str(p.collectionId)],
  ['collection.resolved', 'collection.posting_failed', (p) => str(p.collectionId)],
  ['collection.voided', 'collection.posting_failed', (p) => str(p.collectionId)],
  ['collection.posted', 'collection.posting_failed', (p) => str(p.collectionId)],
  ['collection.posted', 'collection.conflict', (p) => str(p.collectionId)],
  ['cash.deposit.verified', 'cash.deposit.pending', (p) => str(p.depositId)],
  ['cash.deposit.rejected', 'cash.deposit.pending', (p) => str(p.depositId)],
  ['cash.deposit.deleted', 'cash.deposit.pending', (p) => str(p.depositId)],
  ['collection.withdrawn', 'collection.conflict', (p) => str(p.collectionId)],
  ['collection.withdrawn', 'collection.posting_failed', (p) => str(p.collectionId)],
  ['cash.deposit.verified', 'cash.over_limit', (p) => str(p.userId)],
  ['cash.limit_cleared', 'cash.over_limit', (p) => str(p.userId)],
  ['handover.accepted', 'handover.unaccepted', (p) => str(p.handoverId)],
  ['handover.rejected', 'handover.unaccepted', (p) => str(p.handoverId)],
  ['handover.expired', 'handover.unaccepted', (p) => str(p.handoverId)],
  ['handover.cancelled', 'handover.unaccepted', (p) => str(p.handoverId)],
  ['tag.review_decided', 'tag.review', (p) => str(p.eventId)],
  ['customer.location.decided', 'location.proposal', (p) => str(p.proposalId)],
  ['customer.address_request.decided', 'customer.address_request', (p) => str(p.requestId)],
  ['leave.decided', 'leave.requested', (p) => str(p.leaveId)],
  ['leave.cancelled', 'leave.requested', (p) => str(p.leaveId)],
  ['task.verified', 'task.resolve_requested', (p) => str(p.taskId)],
  ['task.rejected', 'task.resolve_requested', (p) => str(p.taskId)],
  ['task.cancelled', 'task.resolve_requested', (p) => str(p.taskId)],
  ['place.move_decided', 'place.move_request', (p) => `${str(p.placeId)}:${str(p.requestClientId)}`],
  ['request.top_cleared', 'request.important', (p) => str(p.requestId)],
  ['attendance.selfie_linked', 'attendance.selfie_upload_stuck', (p) => str(p.eventId)],
  ['location.tracking_incident_resolved', 'tracking.lost', (p) => str(p.incidentId)],
  ['location.tracking_incident_resolved', 'tracking.gps_off', (p) => str(p.incidentId)],
];

export const CONSUMED_EVENTS = [...new Set([...RAISE.map((r) => r.event), ...RESOLVE.map((r) => r[0])])];

export function subscribe(): void {
  const bus = ctx().bus;
  for (const r of RAISE)
    bus.on(r.event, async (payload) => {
      const p = payload as P;
      if (r.when && !r.when(p)) return;
      const id = r.id(p);
      if (!id) return;
      const context = defaultContext(r, p);
      await raise({ key: `${r.type}:${id}`, type: r.type, branchId: str(p.branchId) || null, entity: r.entity, entityId: id, summary: r.summary(p), link: r.link(p), ...(context ? { context } : {}), ...(r.delayMs ? { delayMs: r.delayMs } : {}), ...(r.permission ? { permission: r.permission } : {}) });
    });
  for (const [event, type, id] of RESOLVE) bus.on(event, async (payload) => autoResolve(`${type}:${id(payload as P)}`));
}
