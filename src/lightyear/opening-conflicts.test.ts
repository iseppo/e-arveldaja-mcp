import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { parseAccountStatement } from "./csv.js";
import { historicalReviewSchema, referenceConflict } from "./opening-conflicts.js";

const day = "2026-03-10", scope = { broker_account: 1120, broker_dimension_id: null, lightyear_account: "EXAMPLE" };
const rows = parseAccountStatement(lightyearStatementCsv([
  ...twinOrder(day + "T10:00:00Z", "Buy", "SAP", 1, 15).rows,
  ...twinOrder(day + "T11:00:00Z", "Buy", "SAP", 2, 15).rows,
  ...twinIncome(day + "T12:00:00Z", "Interest", "EUR", 5).rows,
]));
const buy = (id: number, quantity: number) => ({
  ...hand(id, day, posting(1120, -quantity * 15), posting(1550, quantity * 15)),
  title: "aktsiad SAP+" + quantity, document_number: "OR-ABCDEF0123",
});
const first = buy(1, 1), second = buy(2, 2);
const journals = [first, second];
const links = rows.slice(0, 2).map((r, i) => ({ journal_id: i + 1, reference: r.reference }));
const review = historicalReviewSchema.parse({
  owner_confirmed: true, review_id: "0".repeat(64), links, positions: { investment_account: 1550, reporting_method: "efs_fair_value", holdings: [],
    cost_basis: { method: "fifo", as_of: day, reconciliation_id: "CHECKED", balances_and_fees_reconciled: true, complete_statement_confirmed: true, lots: [] } },
});
const coverage = { of: () => ({ state: "open" as const }), groups: [], journalStates: new Map([1, 2].map(id => [id, "unresolved" as const])) };
const context = { rows, journals, scope, coverage, income: new Set([8400]) };

describe("repeated historical document links", () => {
  it("accepts at most 50 journal links for one historical review", async () => {
    await assertConstantBoundary("lightyear_review_links", edgeProbes<typeof import("./opening-conflicts.js")>("submitted links", [
      [49, 1, "inside", true], [50, 1, "inside", true], [51, 1, "outside", false],
    ], (module, count) => module.historicalReviewSchema.safeParse({ ...review,
      links: Array.from({ length: count }, (_, i) => ({ journal_id: i + 1, reference: "OR-EXAMPLE" + i })),
    }).success));
  });
  it("requires a unique match in both directions and respects existing coverage", () => {
    expect(referenceConflict(review, [1, 2], context)).toBeUndefined();
    expect(referenceConflict(review, [1, 2], { ...context, journals: [...journals, buy(3, 1)] })).toBeDefined();
    expect(referenceConflict(review, [1, 2], { ...context, rows: [...rows, { ...rows[0]!, reference: "other" }] })).toBeDefined();
    expect(referenceConflict(review, [1, 2], { ...context, coverage: { ...coverage,
      of: () => ({ state: "booked", by: "owner", ids: [3] }) } })).toBeDefined();
  });
  it("refuses a repeated order linked to a missing parent even when its movement matches", () => {
    const journals = [{ ...first, parent_id: 9999 }, second];
    expect(referenceConflict(review, [1, 2], { ...context, journals })).toBeDefined();
  });
  it.each(["aktsiad SAP+1.00000000001", "aktsiad SAP-1", "aktsiad AMD+1", "aktsiad SAP ost"])("rejects an unsupported title %s", title => {
    expect(referenceConflict(review, [1, 2], { ...context, journals: [{ ...first, title }, second] })).toBeDefined();
  });
  it("requires a simple interest receipt with a real income credit, no deductions and the right title", () => {
    const receipt = { ...hand(1, day, posting(1120, 5), posting(8400, -5)), title: "Interest", document_number: "IN-ABCDEF0123" };
    const proposal = { ...review, links: [{ journal_id: 1, reference: rows[2]!.reference }] };
    const source = { ...context, journals: [receipt] };
    expect(referenceConflict(proposal, [1], source)).toBeUndefined();
    expect(referenceConflict(proposal, [1], { ...source, income: new Set() })).toBeDefined();
    expect(referenceConflict(proposal, [1], { ...source, journals: [{ ...receipt, title: "Dividend" }] })).toBeDefined();
    expect(referenceConflict(proposal, [1], { ...source, rows: [{ ...rows[2]!, fee: 0.1, gross_amount: 5.1 }] })).toBeDefined();
  });
});
