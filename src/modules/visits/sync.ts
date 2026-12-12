import { z } from 'zod';
import type { SyncMutationDef } from '../../core/module/types.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';

/** A `visit` item that is not a new visit: only the visit's clientId and photo ids (no customer, no check-in). */
const isPhotoLink = (raw: unknown, p = (raw ?? {}) as Record<string, unknown>) => Array.isArray(p.photoMediaIds) && p.photoMediaIds.length > 0 && p.customerId === undefined && p.checkInAt === undefined;

export const syncMutations: SyncMutationDef[] = [
  {
    entity: 'visit',
    permission: 'visit.record',
    apply: async (user, payload) => {
      // App builds before 1.83.0 link photos with a second `visit` item (op update) that carries only the visit's
      // clientId and the photo ids. It was read as a new visit and refused (VALIDATION_FAILED), so no photo was ever
      // linked. Such an item is now the photo link; new builds send `visit_photo`.
      if (isPhotoLink(payload)) {
        const p = parse(z.object({ clientId: z.string().uuid() }).merge(s.photoLinkSchema), payload);
        const v = await s.addPhotos(user, await s.idByClientId(user, p.clientId), { photoMediaIds: p.photoMediaIds });
        return { entityId: v.id };
      }
      const r = await s.create(user, parse(s.createSchema, payload));
      return { entityId: r.body.id, replayed: r.statusCode === 200 };
    },
  },
  {
    // 1.83.0: photos of a visit, sent when their upload has finished.
    entity: 'visit_photo',
    permission: 'visit.record',
    apply: async (user, payload) => {
      const p = parse(z.object({ visitClientId: z.string().uuid() }).merge(s.photoLinkSchema), payload);
      const v = await s.addPhotos(user, await s.idByClientId(user, p.visitClientId), { photoMediaIds: p.photoMediaIds });
      return { entityId: v.id };
    },
  },
  {
    entity: 'visit_checkout',
    permission: 'visit.record',
    apply: async (user, payload) => {
      // The app may only know its own clientId when the visit was created offline in the same batch.
      const p = parse(z.object({ visitId: z.string().max(64).optional(), visitClientId: z.string().uuid().optional(), checkOutAt: z.string().datetime({ offset: true }), outcome: z.enum(s.OUTCOMES).optional() }).refine((x) => x.visitId || x.visitClientId, { message: 'visitId or visitClientId required', path: ['visitId'] }), payload);
      const id = p.visitId ?? (await s.idByClientId(user, p.visitClientId!));
      const v = await s.checkout(user, id, { checkOutAt: p.checkOutAt, outcome: p.outcome });
      return { entityId: v.id };
    },
  },
];
