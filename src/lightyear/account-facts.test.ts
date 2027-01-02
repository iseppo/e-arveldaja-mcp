import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import type { Journal } from "../types/api.js";
import { accountFacts, beginWrite, endWrite, factsOf, isAccountFact, openWrites, openWritesText, type AccountFact } from "./account-facts.js";
import { coveredAccounts, withDigest } from "./numbers.js";

const SCOPE = { lightyear_account: "ACC1", broker_account: 1120, broker_dimension_id: null }, covered = coveredAccounts([]);
const postings = [{ accounts_id: 1550, type: "D", amount: 150 }, { accounts_id: 1120, type: "C", amount: 150 }] as const;
const number = withDigest("LY:OR-20260310T100000-BUY-EUR-SAP-1", "2026-03-10", postings, covered);
const journal = (more: object = {}) => ({ id: 7, document_number: number, effective_date: "2026-03-10", postings: structuredClone(postings), ...more }) as unknown as Journal;
beforeEach(freshBooks);
afterEach(forgetBooks);

describe("a journal of which nobody knows whether it was made", () => {
  beforeEach(() => beginWrite(SCOPE, number, "2026-03-10"));
  it("stops the bookings until e-arveldaja shows it", () => {
    const { open } = openWrites([], covered);
    expect(open).toMatchObject([{ number, date: "2026-03-10" }]);
    expect(openWritesText(open)).toContain("not_booked");
    expect(openWrites([journal({ is_deleted: true })], covered).open).toHaveLength(1);
    expect(openWrites([journal({ postings: [{ ...postings[0], amount: 151 }, { ...postings[1], amount: 151 }] })], covered).open).toHaveLength(1);
    expect(openWrites([journal()], covered)).toMatchObject({ open: [], done: [{ number }] });
    // Asking changes nothing.
    expect(factsOf("unfinished")).toHaveLength(1);
  });
  it("is given up when the owner says that it is not there", () => {
    expect(openWrites([], covered, ["LY:OTHER"]).open).toHaveLength(1);
    expect(openWrites([], covered, [number])).toMatchObject({ open: [], done: [{ number }] });
  });
  it("is over after a clear answer", () => { endWrite(SCOPE, number); expect(openWrites([], covered).open).toEqual([]); });
});

it("keeps one fact of a kind and name per account, and refuses a damaged one", () => {
  const reading = (covered_through: string, lightyear_account = "ACC1"): AccountFact => ({ ...SCOPE, lightyear_account, kind: "reading", covered_through });
  accountFacts.upsert([reading("2026-03-01"), reading("2026-02-01", "ACC2")]);
  accountFacts.upsert([reading("2026-04-01")]);
  expect(factsOf("reading", SCOPE)).toMatchObject([{ covered_through: "2026-04-01" }]);
  expect(factsOf("reading")).toHaveLength(2);
  accountFacts.upsert([reading("soon")]);
  accountFacts.reset();
  expect(() => accountFacts.read()).toThrow("Invalid Lightyear account facts");
});

it.each([
  [[], false],
  [[{ method: "efs_fair_value", from: "2026-01-01" }], true],
  [[{ method: "cost", from: "2026-01-01" }], false],
  [[{ method: "efs_fair_value", from: "soon" }], false],
  [[{ method: "efs_micro_abridged_cost", from: "2026-01-01", changed_from: "efs_fair_value", reason: "Abridged report" }], true],
  [[{ method: "efs_micro_abridged_cost", from: "2026-01-01", changed_from: "efs_fair_value" }], false],
  [[{ method: "efs_fair_value", from: "2026-01-01" }, { method: "efs_micro_abridged_cost", from: "2026-02-01" }], false],
  [[{ method: "efs_fair_value", from: "2026-02-01" }, { method: "efs_micro_abridged_cost", from: "2026-01-01", changed_from: "efs_fair_value", reason: "Abridged report" }], false],
])("checks the saved treatment of purchase fees %#", (periods, valid) => {
  expect(isAccountFact({ ...SCOPE, kind: "fee_method", periods } as AccountFact)).toBe(valid);
});
