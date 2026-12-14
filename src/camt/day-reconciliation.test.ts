import { describe, expect, it } from "vitest";
import { findCrossSourceMatches } from "./day-reconciliation.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";

// All data is SYNTHETIC.
const DIMENSION = 7;
const lhvEntry = (fields: Partial<ParsedCamtEntry> & { date: string; amount: number; direction: "CRDT" | "DBIT" }): ParsedCamtEntry =>
  ({ currency: "EUR", source: "lhv", duplicate: false, duplicate_transaction_ids: [], ...fields }) as unknown as ParsedCamtEntry;
const camtRow = (fields: Partial<Transaction> & { id: number; date: string; amount: number; text: string; direction: "CRDT" | "DBIT" }): Transaction => {
  const { text, direction, ...rest } = fields;
  return { accounts_dimensions_id: DIMENSION, cl_currencies_id: "EUR", status: "CONFIRMED", is_deleted: false, type: "C",
    description: `${text}\n[source_direction=${direction}]`, ...rest } as Transaction;
};
const outcomes = (entries: ParsedCamtEntry[], ledger: Transaction[]) => {
  const result = findCrossSourceMatches({ entries, ledger, dimension: DIMENSION, consumed: new Set(), closingDate: "2026-12-31" });
  return entries.map(entry => result.matches.has(entry) ? "match" : (result.ambiguous.get(entry)?.kind ?? "create"));
};

describe("findCrossSourceMatches: rows another review names (review R2-L1)", () => {
  it("A unit: an after-close candidate list on another day does not un-hold a same-key booked row", () => {
    const alice = lhvEntry({ date: "2026-12-28", amount: 500, direction: "CRDT", counterparty_name: "Alice", description: "Alice gift" });
    const bob = lhvEntry({ date: "2026-12-22", amount: 500, direction: "CRDT", counterparty_name: "Bob Smith", description: "Bob invoice 7 LHV text" });
    const january = camtRow({ id: 1, date: "2027-01-04", amount: 500, direction: "CRDT", text: "January receipt", bank_account_name: "Carol" });
    const bobBooked = camtRow({ id: 2, date: "2026-12-22", amount: 500, direction: "CRDT", text: "BOB INV 7", bank_account_name: "Bob Smith" });
    expect(outcomes([bob], [january, bobBooked])).toEqual(["possible_duplicate"]);
    expect(outcomes([alice, bob], [january, bobBooked])).toEqual(["after_close", "possible_duplicate"]);
  });
});
