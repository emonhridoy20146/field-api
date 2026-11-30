import { z } from 'zod';

export const monthQuery = z.object({ month: z.string().max(7) }).strict();
export const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).strict();
export const branchQuery = z.object({ branchId: z.string().max(64).optional() }).strict();

export const rulesBody = z
  .object({
    shiftId: z.string().max(64).nullable(),
    weeklyOffs: z.array(z.number().int().min(0).max(6)).max(7),
  })
  .strict();

export const offDayPlanBody = z
  .object({
    plan: z.enum(['work', 'off']),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

const poisha = z.number().int().min(0).max(100_000_000_000);

export const targetBody = z
  .object({
    month: z.string().max(7),
    targetPoisha: poisha,
    branches: z.array(z.object({ branchId: z.string().max(64), targetPoisha: poisha }).strict()).max(50).optional(),
  })
  .strict();
