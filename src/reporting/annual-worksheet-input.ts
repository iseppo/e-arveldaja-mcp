import { z } from "zod";
import { isIsoCalendarDate } from "../financial-period.js";
import { preparationSchema } from "./annual-preparation-input.js";
import { withTable } from "./annual-table.js";

const text = z.string().trim().min(1).max(240);
const date = z.string().refine(isIsoCalendarDate);
export const worksheetMoney = z.number().finite().min(-1e12).max(1e12).refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 0.0001, "Use whole cents.");
const amount = worksheetMoney.refine(n => n >= 0);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const category = z.enum(["micro", "small", "medium", "large"]);
const source = {
  company: text.describe("Exact active invoice company name, confirmed by owner."),
  from: date, to: date, source: text, unit: z.literal("EUR"), confirmed: z.literal(true),
};
const correction = z.object({ delta: worksheetMoney, reason: text, evidence: text }).strict();
const note = z.enum(["policies", "employees", "related_parties", "guarantees", "subsequent_events",
  "going_concern", "management_pay", "loans", "commitments", "share_capital", "inventory", "fixed_assets"]);
const code = z.string().regex(/^\d{4,5}$/);
export const worksheetSchema = z.object({
  preview_previous: z.object({
    company: text, from: date, to: date, source: text, unit: z.literal("EUR"),
    rows: z.string().max(160_000).describe("TSV with rida and summa columns. Estonian worksheet-v1 labels or IDs. Signed EUR. Send only the header to get the template."),
  }).strict().optional().describe("Use alone to check the previous report before supplying approved previous.rows. No comparison or approval."),
  handover: z.boolean().optional().describe("With rik, return an accountant review with source references, owner explanations and open questions. No filing or sending."),
  differences_only: z.boolean().optional().describe("With rik, return comparison and outstanding review items without full statements. Does not verify submission."),
  postings: z.object({
    row: identifier, offset: z.number().int().nonnegative().optional(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict().optional().describe("Fresh postings for a source row. Copy next_offset and fingerprint for later pages. Opening and current result close excluded. Prior profit transfers can remain."),
  preparation: preparationSchema.optional(),
  profile: z.object({
    legal_form: z.enum(["OU", "other"]).optional(),
    standard: z.enum(["EFS", "other"]).optional(),
    consolidated: z.boolean().optional(), group: z.boolean().optional(),
    special_rules: z.boolean().optional(),
    schema: z.enum(["1", "2"]).optional(),
    annual_income: amount.optional().describe("Owner-confirmed RPS category income in EUR."),
    audit_income: amount.optional().describe("Applicable AudS sales revenue or income, EUR."),
    average_employees: z.number().finite().min(0).max(1e7).optional(),
    selected: category.optional(), first_year: z.boolean().optional(),
    previous_category: category.optional().describe("Applicable prior category, not the voluntary report format."),
    previous_exceeded: z.boolean().optional().describe("Did the company exceed that category's limits on the preceding report date too?"),
    net_assets_compliant: z.boolean().optional(),
  }).strict().optional(),
  previous: z.object({ ...source, approved: z.literal(true),
    rows: withTable(z.array(z.object({ id: identifier, amount: worksheetMoney, correction: correction.optional() }).strict()).min(1).max(400), "id\tamount"),
  }).strict().optional(),
  rik: z.object({ ...source, taxonomy: identifier,
    stage: z.enum(["draft", "transferred", "filed"]).optional().describe("Owner-identified version: preview, transferred to RIK, or filed report. Never infer filing from a transfer."),
    emtak: withTable(z.array(z.object({ code, amount: z.number().int().min(-1e12).max(1e12) }).strict()).min(1).max(400), "code\tamount")
      .optional().describe("Sales by EMTAK from this same document, one signed whole EUR amount per code."),
    reviews: z.array(z.object({
      review_id: z.string().regex(/^[0-9a-f]{64}$/),
      category: z.enum(["rounding", "reclassification", "correction", "missing_data", "other"]),
      reason: text, evidence: text,
    }).strict()).max(1600).optional().describe("Owner explanations only. Copy review_id from comparison.review_queue.items for the exact comparison. For rounding independent of all other rows only, the owner may choose row_review_id instead. No approval or filing."),
    rows: withTable(z.array(z.object({ id: identifier, amount: z.number().int().min(-1e12).max(1e12),
      comparative: z.number().int().min(-1e12).max(1e12).optional() }).strict()).min(1).max(400), "id\tamount\tcomparative"),
  }).strict().optional(),
  taxonomy: z.object({ version: identifier, mappings: z.array(z.object({
    id: identifier.describe("Worksheet row ID"), concept: identifier.describe("RIK form key for this period"),
  }).strict()).min(1).max(400), details: z.array(z.object({
    id: identifier, parent: identifier, accounts: z.array(z.number().int().positive()).min(1).max(200),
  }).strict()).max(200).optional() }).strict().optional(),
  emtak: z.object({
    products: z.array(z.object({ product_id: z.number().int().positive(), code }).strict()).max(500).optional(),
    coverage: z.enum(["sample", "complete"]).optional().describe("Complete reads every missing sales detail in batches. Do not combine with detail_limit."),
    detail_limit: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
  notes: z.array(z.object({ topic: note, answer: text, evidence: text }).strict()).max(12).optional(),
  allocation: z.object({ dividends: amount, reserve: amount }).strict().optional(),
}).strict().describe("Read-only draft. Start with {}. Use worksheet row IDs for approved previous figures and versioned mappings to RIK row IDs. Expenses negative. No filing.");
export type WorksheetInput = z.infer<typeof worksheetSchema>;
export class WorksheetError extends Error {}

export function uniqueRows<T>(rows: T[], key: (row: T) => string | number): void {
  if (new Set(rows.map(key)).size !== rows.length) throw new WorksheetError("Duplicate worksheet key. Send each row, concept, product or question only once.");
}
