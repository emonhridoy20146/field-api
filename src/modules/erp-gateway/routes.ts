import { z } from 'zod';
import { AppError } from '../../core/errors/index.js';
import { parse } from '../../core/http/index.js';
import { defineRoutes, perm, requireUser } from '../../core/http/router.js';
import * as s from './service.js';
import * as f from './freshness.js';

/** One call may run this long (Vercel functions stop at 60 s); the button calls again while `partial` is true. */
const MANUAL_SYNC_BUDGET_MS = 40_000;

const syncBody = z
  .object({ branchId: z.string().max(64).optional(), customerId: z.string().max(64).optional(), wait: z.boolean().optional() })
  .strict();

const header = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export const erpRoutes = defineRoutes((r) => {
  r.get('/system/erp-status', { access: perm('settings.manage') }, async () => s.status());
  // 1.17.0: the "Sync from ERP" button. Pulls what changed in the ERP since the last sync (everything on the first run).
  // 1.56.0: optionally one branch or one customer (scope-checked, 404), and `wait: false` queues it (202).
  r.post('/system/erp-sync', { access: perm('erp.sync') }, async (req, reply) => {
    const q = parse(syncBody, req.body ?? {});
    const target = await f.resolveSyncTarget(requireUser(req), q);
    if (q.wait === false) {
      reply.code(202);
      return f.queueSync(target);
    }
    return f.manualSync(MANUAL_SYNC_BUDGET_MS, target);
  });
  r.get('/system/erp-sync/status', { access: perm('erp.sync') }, async () => f.syncStatus());
  // 1.56.0 (ADR-074): the ERP tells FOS what changed. Public route: authenticated by the HMAC signature only.
  r.post('/erp/webhook', { access: 'public', rateLimit: { max: 600, timeWindow: '1 minute' } }, async (req) =>
    f.receiveWebhook({
      timestamp: header(req.headers['x-field-timestamp']),
      signature: header(req.headers['x-field-signature']),
      eventId: header(req.headers['x-field-event-id']),
      rawBody: req.rawBody,
      body: req.body,
    }),
  );
  // 1.13.0: pick the ERP employee a staff user collects as (the ERP requires one on every payment).
  r.get('/system/erp-employees', { access: perm('user.manage') }, async () => {
    try {
      const { items } = await s.listErpEmployees();
      return {
        items: items.map((e) => ({
          erpEmployeeId: e.erpEmployeeId,
          code: e.code,
          name: e.name,
          erpBranchIds: e.erpBranchIds,
          active: e.active,
        })),
      };
    } catch (e) {
      throw new AppError('ERP_UNAVAILABLE', { reason: e instanceof Error ? e.message.slice(0, 120) : 'unknown' });
    }
  });
});
