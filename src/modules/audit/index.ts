/** Public API of the audit module. */
export {
  record,
  verifyChain,
  reportRows as auditReportRows,
  registerAuditTargets,
  registerAuditActors,
  registerAuditSummary,
  labelOf as auditLabelOf,
  actionCounts as auditActionCounts,
  actionsOf as auditActionsOf,
  type AuditReportRow,
  type AuditEntryInput,
  type AuditActor,
  type AuditTargetInfo,
} from './service.js';
