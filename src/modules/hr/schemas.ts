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

/** 1.62.0 (FR-HR-012): the team's ERP month, one branch or every branch in scope. */
export const teamPerformanceQuery = z.object({ branchId: z.string().max(64).optional(), month: z.string().max(7) }).strict();

/** 1.62.0 (FR-HR-012): several people's ERP monthly targets in one ERP call (all or nothing there). */
export const targetsBulkBody = z
  .object({
    month: z.string().max(7),
    items: z
      .array(
        z
          .object({
            userId: z.string().max(64),
            salesTargetPoisha: poisha.nullable(),
            collectionTargetPoisha: poisha.nullable(),
            notes: z.string().trim().max(500).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(200)
      .refine((items) => new Set(items.map((i) => i.userId)).size === items.length, 'each userId at most once'),
  })
  .strict();
