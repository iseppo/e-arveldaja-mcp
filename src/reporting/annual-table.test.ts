import { describe, expect, it } from "vitest";
import { worksheetSchema } from "./annual-worksheet-input.js";
import { compareActivities } from "./annual-worksheet-emtak.js";
import { previousPreview } from "./annual-previous-preview.js";
import { UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";

const company = { company: "Example", from: "2025-01-01", to: "2025-12-31", confirmed: true };
const source = { ...company, source: "Report", unit: "EUR", taxonomy: "worksheet-v1" };
const header = "id\tamount\tcomparative\n";
describe("approved report import preview", () => {
  const doc = { company: "Example", source: "Report", from: "2024-01-01", to: "2024-12-31", unit: "EUR" as const };
  const preview = (rows: string) => previousPreview({ ...doc, rows }, doc.company, company);
  it("shows a template without guessing approval, supports decimal commas and grouped amounts", () => {
    const empty = preview("rida\tsumma");
    expect(empty.missing).toHaveLength(21);
    expect(empty.missing).not.toContain("unmapped");
    expect(preview("rida\tsumma\nunmapped\t10").rows).toEqual([{ id: "unmapped", amount: 10 }]);
    expect(empty.rows).toBeNull();
    expect(empty.source).toContain(UNTRUSTED_OCR_START_PREFIX);
    const data = preview("\uFEFFrida\tsumma\r\nTööjõukulud\t-1\u00a0234,56\r\nfinance\t0\r\n");
    expect(data.rows).toEqual([{ id: "staff", amount: -1234.56 }, { id: "finance", amount: 0 }]);
    expect(data.missing).toContain("revenue");
    expect(worksheetSchema.parse({ previous: { ...doc, confirmed: true, approved: true, rows: data.rows } }).previous?.rows).toEqual(data.rows);
  });
  it("rejects partial imports on any broken line, identifies duplicate aliases and never echoes pasted text", () => {
    const result = preview("rida\tsumma\nrevenue\t0\nMüügitulu\t2\nsecret-row\t100\nstaff\t\nfinance\t=1+1\nassets\t0\t0");
    expect(result.rows).toBeNull();
    expect(result.issues).toEqual([{ line: 3, issue: "duplicate_row" }, { line: 4, issue: "unknown_row" },
      { line: 5, issue: "invalid_amount" }, { line: 6, issue: "invalid_amount" }, { line: 7, issue: "invalid_columns" }]);
    expect(JSON.stringify(result)).not.toContain("secret-row");
  });
  it.each(["1 2", "1.000,00", "- 4", "1,234", "0e1", "1000000000001", "1\n0"])("rejects ambiguous amount %s", value => {
    expect(preview("rida\tsumma\nrevenue\t" + value).rows).toBeNull();
  });
  it("checks active company, adjacent year, length, headers and row limit", () => {
    const rows = "rida\tsumma";
    expect(() => previousPreview({ ...doc, rows }, "Other", company)).toThrow(/company/);
    for (const dates of [{ to: "2024-11-30" }, { from: "2023-01-01" }, { from: "2025-01-01" }])
      expect(() => previousPreview({ ...doc, ...dates, rows }, doc.company, company)).toThrow(/period/);
    expect(() => preview("rida;summa")).toThrow(/TSV/);
    expect(() => preview(rows + "\nassets\t0".repeat(401))).toThrow(/400/);
  });
});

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
