import { describe, expect, it } from "vitest";
import { annualWorksheet, type WorksheetLine } from "./annual-worksheet.js";
import { worksheetSchema } from "./annual-worksheet-input.js";
import { UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";

const period = { from: "2025-01-01", to: "2025-12-31" };
const rows: WorksheetLine[] = [
  { id: "assets", amount: 160 },
  { id: "equity", amount: 160, sum: ["retained", "net_profit"] },
  { id: "retained", amount: 10 },
  { id: "revenue", amount: 100, components: [{ account_id: 3200, amount: 100 }] },
  { id: "other_income", amount: 60, components: [{ account_id: 3850, amount: 40 }, { account_id: 3890, amount: 20 }] },
  { id: "operating_profit", amount: 160, sum: ["revenue", "other_income"] },
  { id: "finance", amount: -5 },
  { id: "before_tax", amount: 155, sum: ["operating_profit", "finance"] },
  { id: "income_tax", amount: -5 },
  { id: "net_profit", amount: 150, sum: ["before_tax", "income_tax"] },
];
const basis = { name: "Näidis", ...period, rows, preliminary: false, retained: 10, openingRetained: 0,
  priorResult: 0, transfers: [], journals: [], ledgerIssues: [], chart: [], relatedActivity: false };
const concepts = rows.map(r => ({ id: r.id, concept: "form." + r.id }));
const taxonomy = { version: "form", mappings: concepts };
const emtak = [{ code: "68201", amount: 40 }, { code: "85599", amount: 101 }];
function report(values: (number | null)[], options: Record<string, unknown> = {}) {
  const rik = { ...period, company: basis.name, source: "form", confirmed: true, unit: "EUR", taxonomy: "form",
    rows: values.flatMap((amount, i) => amount == null ? [] : [{ id: concepts[i].concept, amount }]), ...options };
  return annualWorksheet(worksheetSchema.parse({ taxonomy, rik }), basis).comparison!;
}

describe("annual report explanation", () => {
  const oneEuro = [160, 161, 10, 141, 20, 161, -5, 156, -5, 151];
  it("uses mapped concepts, keeps raw differences and follows one residual into earlier-listed equity", () => {
    const c = report(oneEuro, { stage: "filed", emtak });
    expect(c.stage).toBe("filed");
    expect(c.differences.filter(d => d.field === "current")).toHaveLength(6);
    expect(c.explanation).toMatchObject({
      supplied_current_rows: 10, matching_current_rows: 4, missing_current_rows: [],
      possible_reclassification: { from: "other_income", to: "revenue", overlapping_eur: 40,
        exact_amount_accounts: [3850], matching_emtak: [emtak[0]], remaining_revenue_eur: 1, remaining_other_income_eur: 0,
        to_accounts: rows[3].components, from_accounts: rows[4].components },
      residual_groups: [{ id: "revenue", difference_eur: 1,
        rows: ["revenue", "operating_profit", "before_tax", "net_profit", "equity"] }],
      subtotal_checks: [], offsetting_differences: [],
    });
  });
  it("keeps a smaller opposing finance difference visible when profit agrees", () => {
    const c = report([160, 160, 10, 140, 17, 157, -2, 155, -5, 150], { stage: "transferred" });
    expect(c.stage).toBe("transferred");
    expect(c.explanation).toMatchObject({
      possible_reclassification: { remaining_other_income_eur: -3, matching_emtak: [] },
      residual_groups: [{ rows: ["other_income", "operating_profit"], difference_eur: -3 },
        { rows: ["finance"], difference_eur: 3 }],
      offsetting_differences: [{ subtotal: "before_tax", parts: [
        { id: "operating_profit", difference_eur: -3 }, { id: "finance", difference_eur: 3 }] }],
    });
  });
  it("distinguishes a balanced document from a one-euro gap after rounding the ledger", () => {
    const adjusted = new Map([["assets", 161.49], ["equity", 159.98], ["retained", 9.98]]);
    const source = rows.map(r => ({ ...r, amount: adjusted.get(r.id) ?? r.amount }));
    source.push({ id: "liabilities", amount: 1.51 });
    const rik = { ...period, company: basis.name, source: "form", confirmed: true, unit: "EUR", taxonomy: "worksheet-v1",
      rows: [{ id: "assets", amount: 161 }, { id: "liabilities", amount: 2 }, { id: "equity", amount: 159 }] };
    const sheet = annualWorksheet(worksheetSchema.parse({ rik }), { ...basis, rows: source });
    expect(sheet.comparison?.explanation.assets_minus_liabilities_and_equity).toEqual({ supplied_eur: 0, rounded_worksheet_eur: -1 });
  });
  it("does not infer filing, claim an incomplete breakdown or join through a missing sibling", () => {
    const c = report([160, 161, 10, 141, 20, 161, null, 156, -5, 151], { emtak: [emtak[0]] });
    expect(c.stage).toBe("unspecified");
    expect(c.explanation).toMatchObject({
      missing_current_rows: ["finance"], emtak: { difference_from_supplied_revenue_eur: -101 },
      possible_reclassification: { matching_emtak: [] },
      residual_groups: [{ rows: ["revenue", "operating_profit"] }, { rows: ["before_tax", "net_profit", "equity"] }],
      subtotal_checks: [{ id: "before_tax", missing_parts: ["finance"], supplied_minus_parts_eur: null }],
    });
  });
  it("distinguishes reverse flow, simultaneous increases and inconsistent subtotals", () => {
    const c = report([160, 160, 10, 60, 100, 160, -5, 155, -5, 150], { stage: "draft" });
    expect(c.stage).toBe("draft");
    expect(c.explanation.possible_reclassification).toMatchObject({ from: "revenue", to: "other_income" });
    const inconsistent = report([160, 160, 10, 102, 61, 160, -5, 155, -5, 150]);
    expect(inconsistent.explanation.possible_reclassification).toBeNull();
    expect(inconsistent.explanation.subtotal_checks).toMatchObject([{ id: "operating_profit", supplied_minus_parts_eur: -3 }]);
  });
  it("rejects ambiguous stages, duplicate codes and non-integer source amounts", () => {
    expect(() => report(oneEuro, { stage: "sent" })).toThrow();
    expect(() => report(oneEuro, { emtak: [emtak[0], emtak[0]] })).toThrow(/Duplicate/);
    expect(() => report(oneEuro, { emtak: [{ code: "68201", amount: 40.1 }] })).toThrow();
  });
});

describe("final comparison review queue", () => {
  const rik = { ...period, company: basis.name, source: "draft A", confirmed: true, unit: "EUR", taxonomy: "form",
    stage: "draft", emtak, rows: [
      { id: "form.revenue", amount: 141, comparative: 98 },
      { id: "form.other_income", amount: 20 },
      { id: "form.finance", amount: -5, comparative: 0 },
      { id: "extra", amount: 0, comparative: 0 },
    ] };
  const previous = { ...period, from: "2024-01-01", to: "2024-12-31", company: basis.name, source: "approved",
    confirmed: true, approved: true, unit: "EUR", rows: [
      { id: "revenue", amount: 97.1 }, { id: "other_income", amount: 0 },
    ] };
  const compare = (changes = {}, ledger = rows, prior = previous) => annualWorksheet(
    worksheetSchema.parse({ taxonomy, rik: { ...rik, ...changes }, previous: prior }), { ...basis, rows: ledger }).comparison!;
  const review = (review_id: string) => ({ review_id, category: "reclassification", reason: "Owner reason", evidence: "Owner source" });
  it("covers every raw difference, including omitted values, unknown concepts and both comparative cases", () => {
    const c = compare();
    const q = c.review_queue;
    expect(q.total).toBe(c.differences.length);
    expect(q.open).toBe(q.total);
    expect(new Set(q.items.map(i => i.review_id)).size).toBe(q.total);
    expect(q.items.map(({ id, field, expected, supplied }) => ({ id, field, expected, supplied }))).toEqual(c.differences);
    expect(q.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "form.assets", field: "current", expected: 160, supplied: null }),
      expect.objectContaining({ id: "form.revenue", worksheet_id: "revenue", field: "comparative", expected: 97, supplied: 98 }),
      expect.objectContaining({ id: "form.other_income", field: "comparative", expected: 0, supplied: null }),
      expect.objectContaining({ id: "form.finance", field: "unverified_comparative", expected: null, supplied: 0 }),
      expect.objectContaining({ id: "extra", worksheet_id: null, field: "unknown_row", supplied: 0 }),
      expect.objectContaining({ id: "extra", worksheet_id: null, field: "unknown_comparative", supplied: 0 }),
    ]));
    const annotated = compare({ reviews: q.items.map(item => review(item.review_id)) });
    expect(annotated.review_queue).toMatchObject({ open: 0, owner_explained: q.total, stale_reviews: [] });
    expect(annotated.differences).toEqual(c.differences);
    expect(annotated.explanation).toEqual(c.explanation);
  });
  it("retains a single owner explanation across reordering, sandboxing both supplied texts", () => {
    const before = compare();
    const id = before.review_queue.items.find(i => i.id === "form.revenue" && i.field === "current")!.review_id;
    const q = compare({ reviews: [review(id)], rows: [...rik.rows].reverse(), emtak: [...emtak].reverse() },
      [...rows].reverse(), { ...previous, rows: [...previous.rows].reverse() }).review_queue;
    expect(q).toMatchObject({ open: q.total - 1, owner_explained: 1, stale_reviews: [] });
    const note = q.items.find(i => i.status === "owner_explained")!;
    expect(note).toMatchObject({ review_id: id, field: "current", worksheet_id: "revenue" });
    expect(note.owner_review?.reason).toContain(UNTRUSTED_OCR_START_PREFIX);
    expect(note.owner_review?.evidence).toContain(UNTRUSTED_OCR_START_PREFIX);
  });
  it("reopens after changed forms, prior source, account split, or even one cent under unchanged whole euros", () => {
    const id = compare().review_queue.items.find(i => i.id === "form.revenue" && i.field === "current")!.review_id;
    const reviews = [review(id)];
    for (const c of [
      compare({ reviews, source: "draft B" }), compare({ reviews, stage: "filed" }),
      compare({ reviews, rows: [{ ...rik.rows[0], amount: 142 }, ...rik.rows.slice(1)] }),
      compare({ reviews }, rows, { ...previous, source: "updated previous" }),
      compare({ reviews }, rows.map(r => r.id === "revenue" ? { ...r, amount: 100.01 } : r)),
      compare({ reviews }, rows.map(r => r.id === "other_income" ? { ...r,
        components: [{ account_id: 3850, amount: 40.01 }, { account_id: 3890, amount: 19.99 }] } : r)),
    ]) {
      expect(c.review_queue).toMatchObject({ open: c.differences.length, owner_explained: 0, stale_reviews: [id] });
    }
  });
  it("rejects duplicate reviews, empty evidence and ad hoc categories", () => {
    const note = review(compare().review_queue.items[0].review_id);
    expect(() => compare({ reviews: [note, note] })).toThrow(/Duplicate/);
    expect(() => compare({ reviews: [{ ...note, evidence: " " }] })).toThrow();
    expect(() => compare({ reviews: [{ ...note, category: "accepted" }] })).toThrow();
  });
});
