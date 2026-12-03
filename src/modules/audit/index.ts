/** Public API of the audit module. */
export {
  record,
  verifyChain,
  reportRows as auditReportRows,
  registerAuditTargets,
  registerAuditActors,
  registerAuditSummary,
  labelOf as auditLabelOf,
  type AuditReportRow,
  type AuditEntryInput,
  type AuditActor,
  type AuditTargetInfo,
} from './service.js';
