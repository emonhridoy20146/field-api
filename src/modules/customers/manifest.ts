import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { raiseResyncFloor } from '../../core/changefeed/index.js';
import { registerSyncTargetResolver, type ErpCustomer } from '../erp-gateway/index.js';
import { customerRoutes } from './routes.js';
import { registerAuditTargets } from '../audit/index.js';
import { branchProposalsSnapshot, getCustomerRefs, markMissing, recomputeAllDerived, proposalSyncLoad, refeedBranches, refeedTaggedCustomers, resolveSyncTarget, setAsideReturnedPlans, showReturnedPlans, syncLoad, syncSnapshot, upsertFromErp } from './service.js';
import { listBranches } from '../branches/index.js';

export const manifest: ModuleManifest = {
  name: 'customers',
  version: '1.0.0',
  description: 'Customer read model from Laravel plus FOS overlay; status, bad suggestion, map, pin corrections and map pins (FR-CUS-*)',
  featureFlag: { key: 'module.customers', default: false, description: 'Customer list, detail, map', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'branches', 'users', 'erp-gateway'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'customer.location.proposed', entity: 'customer', group: 'customers', label: { en: 'Customer pin proposed', bn: 'কাস্টমার পিন প্রস্তাব' } },
    { action: 'customer.location.auto_applied', entity: 'customer', group: 'customers', label: { en: 'Customer pin set by staff', bn: 'স্টাফ কাস্টমার পিন দিয়েছেন' } },
    { action: 'customer.location.set', entity: 'customer', group: 'customers', label: { en: 'Customer pin set by office', bn: 'অফিস কাস্টমার পিন দিয়েছে' } },
    { action: 'customer.location.cleared', entity: 'customer', group: 'customers', label: { en: 'Customer pin removed', bn: 'কাস্টমার পিন মুছে ফেলা' } },
    { action: 'customer.location.approved', entity: 'customer', group: 'customers', label: { en: 'Customer pin approved', bn: 'কাস্টমার পিন অনুমোদন' } },
    { action: 'customer.location.rejected', entity: 'customer', group: 'customers', label: { en: 'Customer pin rejected', bn: 'কাস্টমার পিন বাতিল' } },
    { action: 'customer.phone.added', entity: 'customer', group: 'customers', label: { en: 'Customer phone added', bn: 'কাস্টমারের ফোন যোগ' } },
    { action: 'customer.phone.edited', entity: 'customer', group: 'customers', label: { en: 'Customer phone changed', bn: 'কাস্টমারের ফোন বদল' } },
    { action: 'customer.phone.removed', entity: 'customer', group: 'customers', label: { en: 'Customer phone removed', bn: 'কাস্টমারের ফোন মুছে ফেলা' } },
    // 1.65.0 (FR-CUS-025, ADR-081): the secondary address.
    { action: 'customer.address.added', entity: 'customer', group: 'customers', label: { en: 'Second address added by staff', bn: 'স্টাফ দ্বিতীয় ঠিকানা যোগ করেছেন' } },
    { action: 'customer.address.requested', entity: 'customer', group: 'customers', label: { en: 'Second address change requested', bn: 'দ্বিতীয় ঠিকানা পরিবর্তনের অনুরোধ' } },
    { action: 'customer.address.approved', entity: 'customer', group: 'customers', label: { en: 'Second address change approved', bn: 'দ্বিতীয় ঠিকানা পরিবর্তন অনুমোদন' } },
    { action: 'customer.address.rejected', entity: 'customer', group: 'customers', label: { en: 'Second address change rejected', bn: 'দ্বিতীয় ঠিকানা পরিবর্তন বাতিল' } },
    { action: 'customer.address.set', entity: 'customer', group: 'customers', label: { en: 'Second address set by office', bn: 'অফিস দ্বিতীয় ঠিকানা দিয়েছে' } },
    { action: 'customer.address.removed', entity: 'customer', group: 'customers', label: { en: 'Second address removed by office', bn: 'অফিস দ্বিতীয় ঠিকানা মুছে ফেলেছে' } },
  ],
  permissions: [
    { key: 'customer.view', description: { en: 'View customers in scope', bn: 'গ্রাহক দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true, viewer: true } },
    { key: 'customer.export', description: { en: 'Export customer lists', bn: 'গ্রাহক তালিকা এক্সপোর্ট' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'customer.phone.manage', description: { en: 'Add or remove extra phone numbers of a customer', bn: 'গ্রাহকের বাড়তি ফোন নম্বর যোগ বা বাদ দেওয়া' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'customer.phone.change', description: { en: 'Change or remove an extra phone number directly (others ask through a request)', bn: 'বাড়তি ফোন নম্বর সরাসরি বদলানো বা বাদ দেওয়া (অন্যরা অনুরোধ করে)' }, defaults: { super_admin: true } },
    { key: 'customer.address.request', description: { en: "Add a customer's second address once; ask to change or remove it (reason)", bn: 'গ্রাহকের দ্বিতীয় ঠিকানা একবার যোগ; পরিবর্তন বা মুছে ফেলার অনুরোধ (কারণসহ)' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'customer.address.approve', description: { en: 'Approve or reject second-address change requests', bn: 'দ্বিতীয় ঠিকানা পরিবর্তনের অনুরোধ অনুমোদন বা বাতিল' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'customer.address.manage', description: { en: "Add, change or remove a customer's second address directly", bn: 'গ্রাহকের দ্বিতীয় ঠিকানা সরাসরি যোগ, পরিবর্তন বা মুছে ফেলা' }, defaults: { super_admin: true } },
    { key: 'customer.location.propose', description: { en: 'Propose a corrected pin', bn: 'সঠিক পিন প্রস্তাব' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'customer.location.approve', description: { en: 'Approve/reject pin corrections; set or delete a pin on the map', bn: 'পিন সংশোধন অনুমোদন; ম্যাপে পিন বসানো বা মুছে ফেলা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: customerRoutes,
  settings: [
    {
      key: 'customers.staffPinApproval', label: { en: 'Staff map pins need approval', bn: 'স্টাফের ম্যাপ পিনে অনুমোদন' }, help: { en: 'When a pin set by staff waits for a manager.', bn: 'স্টাফের দেওয়া পিন কখন ম্যানেজারের অনুমোদন লাগবে।' }, group: 'customers', optionLabels: { when_missing: { en: 'Only when moving a pin', bn: 'শুধু পিন সরালে' }, always: { en: 'Always', bn: 'সবসময়' } },
      type: 'enum',
      enum: ['when_missing', 'always'],
      default: 'when_missing',
      branchOverridable: true,
      exposeToApp: true,
      description: 'FR-CUS-011 / ADR-031: when_missing = a staff pin for a customer without a usable pin applies at once (moving a pin still needs approval); always = every staff pin waits for a manager',
    },
    {
      key: 'customers.mapPinAutoApplyMaxDistanceM', label: { en: 'Map pin: phone must be within', bn: 'ম্যাপ পিন: ফোন থাকতে হবে' }, help: { en: 'A staff map pin for a customer without a pin applies at once only if the phone was this close to the chosen point. 0 = no limit.', bn: 'পিন নেই এমন গ্রাহকের জন্য স্টাফের ম্যাপ পিন তখনই বসবে যদি ফোন বাছা জায়গার এত কাছে থাকে। ০ = কোনো সীমা নেই।' }, group: 'customers', unit: 'm', min: 0,
      type: 'int', default: 0, branchOverridable: true,
      description: '1.96.0 (FR-CUS-027) with customers.staffPinApproval = when_missing: a map pin applies at once only when the phone position is within this many metres of the pick; otherwise it waits for a manager. 0 = no limit (behaviour before 1.96.0). Independently, a map pin applied at once with the phone missing or more than 300 m away raises the inbox item customer.pin_far',
    },
    {
      key: 'customers.staffVisibility', label: { en: 'Customers staff can see', bn: 'স্টাফ কোন কাস্টমার দেখবে' }, help: { en: 'Every customer of their branch, or only customers assigned to them.', bn: 'নিজ শাখার সব কাস্টমার, নাকি শুধু নিজের দায়িত্বের কাস্টমার।' }, group: 'customers', optionLabels: { branch: { en: 'Whole branch', bn: 'পুরো শাখা' }, assigned: { en: 'Only assigned', bn: 'শুধু নিজের' } },
      type: 'enum',
      enum: ['branch', 'assigned'],
      default: 'branch',
      branchOverridable: true,
      exposeToApp: true,
      description: 'FR-CUS-015 / ADR-038: branch = field staff see every customer of their branches (owner request 2026-11-18); assigned = only customers assigned to them (the rule before 1.19.0)',
    },
  ],
  events: {
    emits: ['customer.balance_cleared', 'customer.placed', 'customer.payments_synced', 'customer.location.proposed', 'customer.location.set_far', 'customer.location.approved', 'customer.location.cleared', 'customer.location.decided', 'customer.erp_changed', 'customer.address_request.created', 'customer.address_request.decided'],
    consumes: ['erp.customer.synced', 'erp.reconcile.completed', 'user.updated', 'settings.changed'],
  },
  // Every 10 minutes (owner report 2026-12-12, FR-CUS-026): a missed 00:05 slot no longer leaves yesterday's status
  // all day; a run with nothing left to do is one indexed query.
  jobs: [{ name: 'customers.recompute-derived', schedule: '*/10 * * * *', heavy: true, handler: async (o) => void (await recomputeAllDerived(o?.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {})) }],
  // 1.65.0 (FR-CUS-025): the office decides staff requests to change a customer's second address; the requester is told.
  inboxTypes: [
    { type: 'customer.address_request', severity: 'low', label: { en: 'Second address to approve', bn: 'দ্বিতীয় ঠিকানা অনুমোদন' } },
    // 1.96.0 (FR-CUS-027): a map pin applied at once from far away (or with no phone location)
    { type: 'customer.pin_far', severity: 'medium', label: { en: 'Pin set from far away', bn: 'দূর থেকে পিন বসানো' } },
  ],
  notificationTypes: [{ type: 'customer.address_request.decided' }],
  syncEntities: [
    { entity: 'customer', load: syncLoad, snapshot: syncSnapshot },
    { entity: 'location_proposal', load: proposalSyncLoad, snapshot: async (user) => branchProposalsSnapshot(user) },
  ],
  syncMutations,
  migrations: [
    // FR-CUS-026: the 10-minute recompute looks for documents not yet derived for today.
    indexMigration('20261212-0001-customers-derived-computed-for', [{ collection: 'erp_customers', key: { 'derived.computedFor': 1 } }]),
    indexMigration('20261115-0001-customers-indexes', [
      { collection: 'erp_customers', key: { erpCustomerId: 1 }, options: { unique: true } },
      { collection: 'erp_customers', key: { branchId: 1, 'derived.overdue': 1, 'derived.daysOverdue': -1 } },
      { collection: 'erp_customers', key: { branchId: 1, 'derived.dueToday': 1 } },
      { collection: 'erp_customers', key: { branchId: 1, 'derived.badSuggested': 1 } },
      { collection: 'erp_customers', key: { 'fos.assigneeId': 1, 'derived.daysOverdue': -1 } },
      { collection: 'erp_customers', key: { erpBranchId: 1, erpStatus: 1 } },
      { collection: 'erp_customers', key: { location: '2dsphere' } },
      { collection: 'erp_customers', key: { phones: 1 } },
      { collection: 'location_proposals', key: { clientId: 1 }, options: { unique: true } },
      { collection: 'location_proposals', key: { branchId: 1, status: 1, createdAt: -1 } },
      { collection: 'location_proposals', key: { customerId: 1, decidedAt: -1 } },
    ]),
    // 1.62.0 (FR-REP-012): staff activity counts a person's pins of a period.
    indexMigration('20261203-0001-location-proposals-by-proposer', [{ collection: 'location_proposals', key: { proposedBy: 1, createdAt: -1 } }]),
    // 1.65.0 (FR-CUS-025, ADR-081): secondary-address changes; one pending request per customer, idempotent by clientId.
    indexMigration('20261203-0002-customer-address-requests', [
      { collection: 'customer_address_requests', key: { clientId: 1 }, options: { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } } },
      { collection: 'customer_address_requests', key: { customerId: 1, status: 1 }, options: { unique: true, partialFilterExpression: { status: 'pending' } } },
      { collection: 'customer_address_requests', key: { customerId: 1, createdAt: -1 } },
      { collection: 'customer_address_requests', key: { branchId: 1, status: 1, createdAt: -1 } },
    ]),
    // 1.46.0 (ADR-062): each list sort (all end with _id) served from an index, so 1000-row pages and deep offsets
    // never sort in memory: branch first for scoped users and `branchId=`, sort-only for the super admin (no branch).
    indexMigration('20261123-0001-customers-list-sort-indexes', [
      { collection: 'erp_customers', key: { branchId: 1, 'derived.daysOverdue': -1, _id: 1 } },
      { collection: 'erp_customers', key: { branchId: 1, 'name.en': 1, _id: 1 } },
      { collection: 'erp_customers', key: { branchId: 1, 'derived.totalOutstandingPoisha': -1, _id: 1 } },
      { collection: 'erp_customers', key: { branchId: 1, 'derived.nextDueDate': 1, _id: 1 } },
      { collection: 'erp_customers', key: { 'derived.daysOverdue': -1, _id: 1 } },
      { collection: 'erp_customers', key: { 'name.en': 1, _id: 1 } },
      { collection: 'erp_customers', key: { 'derived.totalOutstandingPoisha': -1, _id: 1 } },
      { collection: 'erp_customers', key: { 'derived.nextDueDate': 1, _id: 1 } },
    ]),
    // 1.54.0 (FR-PRM-007, ADR-072): filter=promise_broken sorted newest break first, per branch and for the super admin.
    indexMigration('20261130-0001-customers-promise-broken-indexes', [
      { collection: 'erp_customers', key: { branchId: 1, 'fos.promiseCycle.state': 1, 'fos.promiseCycle.brokenDate': -1, _id: 1 } },
      { collection: 'erp_customers', key: { 'fos.promiseCycle.state': 1, 'fos.promiseCycle.brokenDate': -1, _id: 1 } },
    ]),
    // 1.14.0 (ADR-035): fill derived.missedCount (pin colours) for customers cached before it existed.
    { id: '20261118-0001-derive-missed-installments', up: async () => void (await recomputeAllDerived()) },
    // 1.50.0 (FR-CUS-023, ADR-068): returned invoices cached in `plans` move to `returnedPlans`; phones get the update.
    { id: '20261126-0001-set-aside-returned-plans', up: async () => void (await setAsideReturnedPlans()) },
    // 1.52.0 follow-up (FR-TAG-010, ADR-070): phones on staff-app schema 20 receive tag.reasonCode for every tagged
    // customer once, as ordinary deltas (customers only, no CURSOR_EXPIRED, outbox untouched).
    { id: '20261126-0002-refeed-tagged-customers', up: async () => void (await refeedTaggedCustomers()) },
    // 1.53.0 (FR-CUS-024, ADR-071): returned invoices are shown again (never counted). Flag their cached payments and
    // send each customer with a returned invoice through the change feed once (returnedPlans, marker fields).
    { id: '20261126-0003-show-returned-plans', up: async () => void (await showReturnedPlans()) },
  ],
  async init() {
    // ADR-038: phones that took their snapshot when staff saw only assigned customers reload once.
    await raiseResyncFloor('customers-branch-wide');
    const bus = ctx().bus;
    bus.on('erp.customer.synced', async (p) => void (await upsertFromErp(p.customer as ErpCustomer, p.fetchedAt as Date, { nudge: !!p.nudge })));
    // 1.56.0: the admin's force sync of one branch / customer resolves ids and scope here (no import cycle).
    registerSyncTargetResolver(resolveSyncTarget);
    // 1.61.0 (FR-AUD-005): audit entries name the customer.
    registerAuditTargets('customer', async (ids) => new Map([...(await getCustomerRefs(ids))].map(([id, c]) => [id, { name: c.name, code: c.code || null }])));
    bus.on('erp.reconcile.completed', async (p) => void (await markMissing(p.erpBranchId as string, p.seenErpCustomerIds as string[])));
    // ADR-038: a staff member's devices get the customers of a branch they joined and drop those of one they left.
    bus.on('user.updated', async (p) => {
      if (!p.branchesChanged) return;
      const before = (p.previousBranchIds as string[] | undefined) ?? [];
      const after = (p.branchIds as string[] | undefined) ?? [];
      const changed = [...before.filter((b) => !after.includes(b)), ...after.filter((b) => !before.includes(b))];
      if (changed.length) await refeedBranches(changed, p.userId as string);
    });
    // Visibility switched (branch ↔ assigned): every device of the branch reloads or drops its customers.
    bus.on('settings.changed', async (p) => {
      if (!(p.keys as string[]).includes('customers.staffVisibility')) return;
      const branchIds = p.branchId ? [p.branchId as string] : (await listBranches()).map((b) => b.id);
      await refeedBranches(branchIds);
    });
  },
};
