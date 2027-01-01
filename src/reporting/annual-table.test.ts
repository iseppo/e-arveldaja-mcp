import { describe, expect, it } from "vitest";
import { worksheetSchema } from "./annual-worksheet-input.js";
import { compareActivities } from "./annual-worksheet-emtak.js";

const company = { company: "Example", from: "2025-01-01", to: "2025-12-31", confirmed: true };
const source = { ...company, source: "Report", unit: "EUR", taxonomy: "worksheet-v1" };
const header = "id\tamount\tcomparative\n";
describe("annual spreadsheet paste", () => {
  it("preserves missing comparatives, zero, sign and leading code digits", () => {
    const sheet = worksheetSchema.parse({ rik: { ...source,
      rows: "\uFEFFid\tamount\tcomparative\r\nstaff\t-34\t0\r\nfinance\t20\t\r\n",
      emtak: "code\tamount\n01234\t20" },
      preparation: { ...company, balances: "account_id\tclosing_eur\tevidence\n1000\t-20,31\tCount sheet" } });
    expect(sheet.rik?.rows).toEqual([{ id: "staff", amount: -34, comparative: 0 }, { id: "finance", amount: 20 }]);
    expect(sheet.rik?.emtak).toEqual([{ code: "01234", amount: 20 }]);
    expect(sheet.preparation?.balances).toEqual([{ account_id: 1000, closing_eur: -20.31, evidence: "Count sheet" }]);
  });
  it.each(["", "id;amount;comparative\nassets;1;2", header + "assets\t\t0", header + "a\t0",
    header + "x\t=1+1\t", header + "x\t1,00\t0.5", header + "x\t1,000\t", header + "a\t12.34\t",
    header + "x\t23\t\n\n", header + "a\t0\t\n".repeat(401)])("rejects malformed or ambiguous input %#", rows => {
    expect(worksheetSchema.safeParse({ rik: { ...source, rows } }).success).toBe(false);
  });
  it("rejects blank proof, invalid cents and fractional account numbers", () => {
    for (const row of ["1020\t1\t", "1020\t1.002\tBank", "1020.0\t2\tBank"]) {
      expect(worksheetSchema.safeParse({ preparation: { ...company, balances:
        "account_id\tclosing_eur\tevidence\n" + row } }).success).toBe(false);
    }
  });
  it("does not offset equal totals across activities or treat missing as zero", () => {
    const result = compareActivities([{ code: "01234", eur: 1.5 }, { code: "01235", eur: -1.5 },
      { code: "01236", eur: 0 }], [{ code: "01234", amount: 1 }, { code: "01235", amount: -1 }, { code: "01237", amount: 0 }]);
    expect(result?.matching).toBe(0);
    expect(result?.differences.map(d => d.difference_eur)).toEqual([-1, 1, null, null]);
    expect(result?.differences[2].supplied_eur).toBeNull();
    expect(result?.differences[3].assigned_eur).toBeNull();
  });
});
