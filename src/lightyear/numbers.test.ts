import { describe, expect, it } from "vitest";
import type { Account, Journal } from "../types/api.js";
import { useMovementKeys } from "../__fixtures__/lightyear-names.js";
import { memberHash, monthReference } from "./movement-key.js";
import { baseNumber, claimOf, coveredAccounts, isUnchanged, withDigest } from "./numbers.js";

useMovementKeys();
const KEY = "OR-20260310T100000-BUY-EUR-SAP-1", BASE = `LY:${KEY}`;
const chart = [{ id: 1120, account_type_est: "Varad" }, { id: 1550, account_type_est: "Varad" }, { id: 8335, account_type_est: "Kulud" }, { id: 8500, account_type_est: "Tulud" }] as Account[];
const covered = coveredAccounts(chart);
const postings = [{ accounts_id: 1550, accounts_dimensions_id: 5, type: "D", amount: 150 }, { accounts_id: 8335, type: "D", amount: 1 }, { accounts_id: 1120, type: "C", amount: 151 }] as const;
const journal = (more: Partial<Journal> = {}): Journal => ({ id: 7, document_number: withDigest(BASE, "2026-03-10", postings, covered), effective_date: "2026-03-10", postings: structuredClone(postings), ...more }) as unknown as Journal;
const changed = (index: number, more: object) => journal({ postings: postings.map((posting, at) => at === index ? { ...posting, ...more } : posting) as unknown as Journal["postings"] });

describe("the number of a journal", () => {
  it("shows that the journal is the one that was written", () => {
    expect(journal().document_number).toMatch(/^LY:OR-20260310T100000-BUY-EUR-SAP-1 #[0-9a-f]{12}$/);
    expect(baseNumber(journal().document_number!)).toBe(BASE);
    expect(isUnchanged(journal(), covered)).toBe(true);
    // The order of the postings, a deleted one, the title and the confirmation change nothing.
    expect(isUnchanged(journal({ title: "Other", registered: true, postings: [...[...journal().postings!].reverse(), { ...journal().postings![0]!, is_deleted: true }] }), covered)).toBe(true);
  });
  it("lets the owner move the fee to another cost account", () => expect(isUnchanged(changed(1, { accounts_id: 8500 }), covered)).toBe(true));
  it.each([["the amount", changed(0, { amount: 151 })], ["the side", changed(0, { type: "C" })], ["the dimension", changed(0, { accounts_dimensions_id: 6 })], ["the account", changed(0, { accounts_id: 8335 })],
    ["an account that the chart does not know", changed(1, { accounts_id: 4999 })], ["the date", journal({ effective_date: "2026-03-11" })], ["the movement", journal({ document_number: journal().document_number!.replace("SAP", "AMD") })],
    ["a currency without a EUR value", journal({ cl_currencies_id: "USD" })], ["no digest", journal({ document_number: BASE })], ["no postings", journal({ postings: [] })]])("does not fit after a change of %s", (_, other) => expect(isUnchanged(other, covered)).toBe(false));
  it("names what the journal books, with a digest and without", () => {
    const month = `LY:${monthReference("ACC1", "2026-03", [KEY])}`;
    for (const end of ["", " #0123456789ab"]) {
      expect(claimOf(BASE + end)).toEqual({ kind: "movement", key: KEY });
      expect(claimOf(month + end)).toEqual({ kind: "month", account: "ACC1", month: "2026-03", members: [memberHash(KEY)] });
      expect(claimOf("LY-FX:ACC1:USD:2026-03-31" + end)).toEqual({ kind: "valuation", account: "ACC1", day: "2026-03-31" });
    }
    for (const number of ["", "KD-7", "LY:OR-ABC123", "LY:MONTH:ACC1:2026-03"]) expect(claimOf(number)).toBeUndefined();
  });
});
