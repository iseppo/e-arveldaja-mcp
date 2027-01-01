import { z } from "zod";
import { isIsoCalendarDate } from "../financial-period.js";
import { withTable } from "./annual-table.js";

const reference = z.string().trim().min(1).max(240);
export const preparationSchema = z.object({
  company: reference,
  from: z.string().refine(isIsoCalendarDate),
  to: z.string().refine(isIsoCalendarDate),
  confirmed: z.literal(true),
  balances: withTable(z.array(z.object({
    account_id: z.number().int().positive(),
    closing_eur: z.number().finite().min(-1e12).max(1e12)
      .refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 0.0001, "Use whole cents."),
    evidence: reference,
  }).strict()).max(400), "account_id\tclosing_eur\tevidence").optional(),
  management: z.object({
    operations: reference.optional(), changes: reference.optional(),
    investments: reference.optional(), risks: reference.optional(), plans: reference.optional(),
  }).strict().optional(),
  followup_offset: z.number().int().nonnegative().max(1e7).optional(),
}).strict().describe("Owner-confirmed company and period. Compare signed closing balances (worksheet signs) with separate evidence. Supply only verified management facts.");
