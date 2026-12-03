/** Public API of the customers module (CLAUDE.md §2.5). */
export {
  scopeFilter,
  inScope,
  getCustomerRef,
  getCustomerRefs,
  getByErpId,
  idsInArea,
  idsAssignedTo,
  erpPaidBetween,
  assignmentStateOfBranch,
  applyAssignments,
  setTag,
  setOpenPromiseDates,
  setPromiseCycle,
  countedErpPayments,
  promiseBrokenCount,
  customerVersion,
  registerListEnricher,
  registerDetailContributor,
  registerTimelineSource,
  registerMonthPendingSource,
  overdueSummary,
  searchCustomers,
  nearestCustomer,
  overdueAging,
  overdueRows,
  erpFieldPayments,
  dataQualityScan,
  payStateCounts,
  pendingProposalCount,
  pinStatsBy,
  pinsBy,
} from './service.js';
export { QUALITY_ISSUES, type QualityIssue } from './domain/quality.js';
export type { PromiseCycleOverlay, CountedErpPayment } from './service.js';
export type { PinStats, CustomerRef, AssignmentChange, ListExtras, ListEnricher, DetailContributor, TimelineItem, TimelineSource, OverdueRow, ErpFieldPayment, QualityRow, TagSummary } from './service.js';
export type { CustomerStatus } from './domain/status.js';
export { PAID_THIS_MONTH, type PaidThisMonth } from './domain/paid-month.js';
export type { ActivityPerson, MonthCollectionRef } from './domain/activity-by.js';
