import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "./__fixtures__/accounting.js";
import { isYearEndResultEntry, isYearEndTransferEntry } from "./year-end-closing-journal.js";

const ids = { calculatedResult: 9000, currentYearProfit: 2970, retainedEarnings: 2960, reserves: [2940] };

describe("year-end entry date predicates", () => {
  it("dates the result entry on the financial year's last day", () => {
    const result = makeJournal("2026-11-30", [makePosting(9000, "D", 5), makePosting(2970, "C", 5)]);
    expect(isYearEndResultEntry(result, 2026, ids, "2026-11-30")).toBe(true);
    expect(isYearEndResultEntry(result, 2026, ids)).toBe(false);
    expect(isYearEndResultEntry({ ...result, effective_date: "2026-12-31" }, 2026, ids)).toBe(true);
  });

  it("dates the transfer on the day after the financial year", () => {
    const transfer = makeJournal("2026-12-01", [makePosting(2970, "D", 5), makePosting(2960, "C", 5)]);
    expect(isYearEndTransferEntry(transfer, 2026, ids, "2026-12-01")).toBe(true);
    expect(isYearEndTransferEntry(transfer, 2026, ids)).toBe(false);
    expect(isYearEndTransferEntry({ ...transfer, effective_date: "2027-01-01" }, 2026, ids)).toBe(true);
  });
});
