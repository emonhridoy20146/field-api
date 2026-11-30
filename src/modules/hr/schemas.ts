import { z } from 'zod';

export const monthQuery = z.object({ month: z.string().max(7) }).strict();
export const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).strict();
export const branchQuery = z.object({ branchId: z.string().max(64).optional() }).strict();

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const poisha = z.number().int().min(0).max(100_000_000_000);

export const rulesBody = z
  .object({
    // null removes the person's own rule (the branch rule or the ERP default applies again)
    shift: z.object({ start: hhmm, end: hhmm, graceMin: z.number().int().min(0).max(240).optional() }).strict().nullable().optional(),
    weeklyOffs: z.array(z.number().int().min(0).max(6)).max(7).nullable().optional(),
    offDayDutyRate: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/, 'decimal').nullable().optional(),
  })
  .strict();

export const offDayPlanBody = z.object({ plan: z.enum(['work', 'off']) }).strict();

export const targetBody = z
  .object({
    month: z.string().max(7),
    salesTargetPoisha: poisha.nullable(),
    collectionTargetPoisha: poisha.nullable(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();
