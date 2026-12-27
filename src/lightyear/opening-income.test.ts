import { expect, it } from "vitest";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import { parseAccountStatement } from "./csv.js";
import { openingIncomeDetails } from "./opening-income.js";
import { rowName } from "./start.js";

it("shows the two references and each income component in the statement currency", () => {
  const rows = parseAccountStatement(lightyearStatementCsv([
    ["01/02/2026 08:15:00", "DD-A1", "ABC", "", "Dividend", "0", "USD", "0", "12", "1.21", "0.5", "10.30", "1.2"],
    ["02/02/2026 08:15:00", "IN-B2", "", "", "Interest", "0", "EUR", "0", "0.04", "0", "0", "0.04", "0"],
  ]));
  const details = openingIncomeDetails(rows);
  expect(details).toMatchObject([
    { date: "2026-02-01", type: "Dividend", currency: "USD", gross_amount: 12, net_amount: 10.3, tax_amount: 1.2, fee: 0.5 },
    { date: "2026-02-02", type: "Interest", currency: "EUR", gross_amount: 0.04, net_amount: 0.04, tax_amount: 0, fee: 0 },
  ]);
  expect(unwrapUntrustedOcr(details[0]!.reference)).toBe("IN-20260201T081500-DIVIDEND-USD-ABC");
  expect(unwrapUntrustedOcr(details[0]!.broker_reference!)).toBe("DD-A1");
  expect(unwrapUntrustedOcr(details[0]!.ticker!)).toBe("ABC");
  expect(details[1]).not.toHaveProperty("ticker");
  expect(rowName(rows[0]!)).toContain("(2026-02-01 Dividend ABC 10.30 USD)");
});

it("keeps conflicting amounts visible and wraps external display text", () => {
  const rows = parseAccountStatement(lightyearStatementCsv([
    ["03/02/2026 09:00:00", "ref label", "ticker label", "", "Distribution", "0", "currency label", "0", "-2.47", "0", "-0.10", "0", "0"],
  ]));
  const [detail] = openingIncomeDetails(rows);
  expect(detail).toMatchObject({ gross_amount: -2.47, fee: -0.1, net_amount: 0, tax_amount: 0 });
  expect(detail).not.toHaveProperty("broker_reference");
  for (const [field, raw] of [[detail!.reference, "ref label"], [detail!.ticker!, "ticker label"], [detail!.currency, "currency label"]] as const) {
    expect(field).toMatch(/^<<UNTRUSTED_OCR_START:/);
    expect(unwrapUntrustedOcr(field)).toBe(raw);
  }
  const label = rowName(rows[0]!);
  for (const raw of ["ref label", "ticker label", "currency label"]) {
    expect(label).toMatch(new RegExp(`<<UNTRUSTED_OCR_START:([a-f0-9]+)>>\\n${raw}\\n<<UNTRUSTED_OCR_END:\\1>>`));
  }
});
