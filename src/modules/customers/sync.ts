import { ctx } from '../../core/context/index.js';
import { z } from 'zod';
import type { SyncMutationDef } from '../../core/module/types.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';
import * as sa from './secondary-address.js';
import { addPhonesBody, editPhoneBody, addressReason, addressText, proposalBody } from './routes.js';

/** 1.65.0 (FR-CUS-025): `customer_secondary_address` payload, the REST bodies plus customerId and `action`. */
const secondaryAddressPayload = z.discriminatedUnion('action', [
  z.object({ customerId: z.string().max(64), clientId: z.string().uuid(), action: z.literal('set'), text: addressText }),
  z.object({ customerId: z.string().max(64), clientId: z.string().uuid(), action: z.literal('edit'), text: addressText, reason: addressReason }),
  z.object({ customerId: z.string().max(64), clientId: z.string().uuid(), action: z.literal('remove'), reason: addressReason }),
]);

const ADDRESS_STATUS: Record<sa.AddressOutcome, string> = { added: 'added', requested: 'pending', applied: 'applied', unchanged: 'unchanged' };

export const syncMutations: SyncMutationDef[] = [
  {
    entity: 'location_proposal',
    permission: 'customer.location.propose',
    apply: async (user, payload, m) => {
      const r = await s.proposeLocation(user, parse(z.object({ customerId: z.string().max(64) }), payload).customerId, parse(proposalBody, payload), m.meta);
      return { entityId: r.id, replayed: r.replayed, status: r.status };
    },
  },
  {
    // 1.23.0 (FR-CUS-016): numbers typed on the phone, also offline. A repeat adds nothing.
    entity: 'customer_phone',
    permission: 'customer.phone.manage',
    apply: async (user, payload, m) => {
      const customerId = parse(z.object({ customerId: z.string().max(64) }), payload).customerId;
      const r = await s.addPhones(user, customerId, parse(addPhonesBody, payload).phones, m.meta);
      return { entityId: customerId, replayed: r.added.length === 0 };
    },
  },
  {
    // 1.70.0 (FR-CUS-016): change a number added in the field, also offline. A repeat changes nothing.
    entity: 'customer_phone_edit',
    permission: 'customer.phone.change',
    apply: async (user, payload, m) => {
      const p = parse(z.object({ customerId: z.string().max(64), oldNumber: z.string().max(30), newNumber: editPhoneBody.shape.newNumber }), payload);
      const r = await s.editPhone(user, p.customerId, p.oldNumber, p.newNumber, m.meta);
      return { entityId: p.customerId, replayed: !r.changed };
    },
  },
  {
    // 1.65.0 (FR-CUS-025, ADR-081): add the secondary address (once, applied at once) or ask to change / remove it.
    // Idempotent by mutationId and by the payload's clientId. An add that met another user's address is kept as an
    // edit request and answered `conflict` SECONDARY_ADDRESS_EXISTS (stored, not rejected).
    entity: 'customer_secondary_address',
    permission: 'customer.address.request',
    apply: async (user, payload, m) => {
      const p = parse(secondaryAddressPayload, payload);
      const r =
        p.action === 'set'
          ? await sa.staffAdd(user, p.customerId, { clientId: p.clientId, text: p.text }, m.meta)
          : await sa.requestChange(user, p.customerId, p.action === 'edit' ? { clientId: p.clientId, kind: 'edit', text: p.text, reason: p.reason } : { clientId: p.clientId, kind: 'remove', reason: p.reason }, m.meta);
      return {
        entityId: p.customerId,
        replayed: r.replayed,
        status: ADDRESS_STATUS[r.outcome],
        ...(r.offlineConflict
          ? { conflict: { code: 'SECONDARY_ADDRESS_EXISTS', message: { en: 'Another address was added first; yours was sent for approval', bn: 'আগেই অন্য একটি ঠিকানা যোগ হয়েছে; আপনার ঠিকানা অনুমোদনের জন্য পাঠানো হয়েছে' }, resolutionHint: 'sent_for_approval', notifiedAt: ctx().clock.now().toISOString() } }
          : {}),
        extra: { outcome: r.outcome, requestId: r.request && r.request.mode === 'request' ? r.request.id : null },
      };
    },
  },
];
