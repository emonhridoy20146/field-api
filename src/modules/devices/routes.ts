import { z } from 'zod';
import { defineRoutes, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';
import { pageHeaders } from '../../core/http/keyset.js';

export const deviceRoutes = defineRoutes((r) => {
  r.get('/devices', { access: perm('device.manage') }, async (req, reply) => {
    const q = z.object({ branchId: z.string().max(64).optional(), userId: z.string().max(64).optional(), limit: z.coerce.number().int().min(1).max(500).optional(), cursor: z.string().max(200).optional() });
    const r2 = await s.list(requireUser(req), parse(q, req.query));
    pageHeaders(reply, r2.next);
    return r2.items;
  });
  r.post('/devices/:id/unbind', { access: perm('device.manage') }, async (req) => {
    const b = parse(z.object({ reason: z.string().min(5) }), req.body ?? {});
    return s.unbind(requireUser(req), (req.params as { id: string }).id, b.reason, requestMeta(req));
  });
  r.post('/devices/:id/approve', { access: perm('device.manage') }, async (req) => s.approve(requireUser(req), (req.params as { id: string }).id, requestMeta(req)));
});

