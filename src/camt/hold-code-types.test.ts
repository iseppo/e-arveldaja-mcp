import { describe, expect, it } from "vitest";
import type { CamtSkippedRow, ParsedCamtEntry } from "./types.js";

// Negative compile fixture (Astra M6). A CAMT producer field takes only the
// registry's codes (src/camt/hold-registry.ts), so an unregistered code fails
// to compile instead of reaching the inbox unrouted. `npm run typecheck:tests`
// fails if any `@ts-expect-error` below stops being an error.

const row = { date: "2026-01-02", amount: 1, bank_reference: "AB", duplicate_transaction_ids: [], reason: "r" };
const splitHeld = (kind: string) => kind === "split_legs";

describe("CAMT producer code fields are registry unions", () => {
  it("rejects unregistered skip, review and hold codes at compile time", () => {
    const rows: CamtSkippedRow[] = [
      { ...row, skip_code: "cross_source_ambiguous" },
      { ...row, review_code: "camt_duplicate_journal_conflict" },
      // @ts-expect-error unregistered skip_code
      { ...row, skip_code: "new_split_hold" },
      // @ts-expect-error unregistered code in a conditional (the shape Astra M6 used)
      { ...row, skip_code: splitHeld("split_legs") ? "new_split_hold" : "camt_split_entry_day" },
      // @ts-expect-error unregistered review_code
      { ...row, review_code: "new_review_code" },
      // @ts-expect-error unregistered acknowledged review code
      { ...row, acknowledged_review: { review_code: "new_review_code", journal_ids: [1] } },
    ];
    // @ts-expect-error unregistered entry hold code
    const hold: ParsedCamtEntry["hold"] = { code: "new_entry_hold", note: "n" };
    expect(rows).toHaveLength(6);
    expect(hold?.note).toBe("n");
  });
});
