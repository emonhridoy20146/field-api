import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { storage } from '../../core/storage/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { MfExportJob } from './models.js';
import { collectionsReport, portfolio, staffPerformance } from './reports.js';
import { permissionSet } from './rbac.js';

/**
 * FR-MF-206: report exports as CSV (UTF-8 with BOM so Excel shows Bangla). The file is built from the same report
 * functions the screens use, kept in storage, and read with a short-lived signed link. No phone numbers or NIDs are exported.
 */
const KINDS = ['portfolio', 'collections', 'staff-performance'] as const;
const cell = (v: unknown) => {
  const s = v == null ? '' : typeof v === 'object' ? ((v as { bn?: string }).bn ?? JSON.stringify(v)) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows: Record<string, unknown>[]) => {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return '\uFEFF' + [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
};

export async function create(actor: MfActor, b: { kind: string; params?: Record<string, string> }) {
  if (!(KINDS as readonly string[]).includes(b.kind)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'kind', message: KINDS.join(' | ') }] });
  if (!(await permissionSet(actor)).has('mf.report.export')) throw new AppError('FORBIDDEN');
  const p = b.params ?? {};
  const data = b.kind === 'portfolio' ? await portfolio(actor, p) : b.kind === 'collections' ? await collectionsReport(actor, p) : await staffPerformance(actor, p);
  const rows = data.rows as Record<string, unknown>[];
  const job = await MfExportJob().create({ kind: b.kind, params: p, status: 'done', rows: rows.length, requestedBy: actor.id, createdAt: ctx().clock.now() });
  const key = `mf/exports/${String(job._id)}.csv`;
  await storage().put(key, new TextEncoder().encode(toCsv(rows)), 'text/csv; charset=utf-8');
  await MfExportJob().updateOne({ _id: job._id }, { $set: { key } });
  await recordAudit({ actorId: actor.id, action: 'mf.export.created', entity: 'export', entityId: String(job._id), after: { kind: b.kind, rows: rows.length } });
  return { id: String(job._id), status: 'done', url: await storage().presignGet(key), rows: rows.length };
}

export async function get(actor: MfActor, id: string) {
  const j = await MfExportJob().findOne({ _id: id, requestedBy: actor.id });
  if (!j) throw new AppError('NOT_FOUND');
  return { id: String(j._id), status: j.status, ...(j.key ? { url: await storage().presignGet(j.key as string) } : {}), rows: j.rows ?? 0 };
}
