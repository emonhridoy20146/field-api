import { z } from 'zod';
import { defineRoutes, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';

const count = z.coerce.number().int().min(0).max(1_000_000).optional();
const bool = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
const pullStateQuery = { outboxPending: count, mediaPending: count, mediaFailed: count, locationPermission: z.enum(['always', 'while_in_use', 'denied']).optional(), gpsOn: bool, batteryOptimized: bool };

/** Sync routes are self-service: every item is permission- and scope-checked by its owning module. */
export const syncRoutes = defineRoutes((r) => {
  r.get('/sync/pull', { access: 'self' }, async (req) => {
    const { cursor, limit, fresh, ...state } = parse(
      z.object({
        cursor: z.string().max(40),
        limit: z.coerce.number().int().min(1).max(500).default(500),
        // 1.56.0: pull-to-refresh
        fresh: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
        // 1.57.0 (FR-ATT-016): device state the phone may report
        ...pullStateQuery,
      }),
      req.query,
    );
    return s.pull(requireUser(req), { cursor, limit, fresh }, requestMeta(req), state);
  });
  r.get('/users/:id/device-health', { access: { anyOf: ['attendance.view', 'user.manage'] } }, async (req) => s.deviceHealth(requireUser(req), (req.params as { id: string }).id));
  r.get('/sync/bootstrap', { access: 'self' }, async (req) => s.bootstrap(requireUser(req), parse(z.object({ cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), req.query), requestMeta(req)));
  r.post('/sync/push', { access: 'self' }, async (req) => s.push(requireUser(req), parse(s.pushSchema, req.body), requestMeta(req)));
  r.get('/system/sync-health', { access: perm('settings.manage') }, async (req) => s.health(requireUser(req), parse(z.object({ branchId: z.string().max(64).optional() }), req.query).branchId));
});
