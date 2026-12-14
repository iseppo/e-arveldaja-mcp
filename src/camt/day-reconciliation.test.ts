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

describe("findCrossSourceMatches: one booked row within the window of two entries on different days (review R3-L1)", () => {
  const b = lhvEntry({ date: "2026-11-01", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "rent part 1", settlement_time: "2026-11-01T23:10:00+02:00" });
  const a = lhvEntry({ date: "2026-11-02", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "rent part 2", settlement_time: "2026-11-02T15:00:00+02:00" });
  const run = (entries: ParsedCamtEntry[], ledger: Transaction[]) =>
    findCrossSourceMatches({ entries, ledger, dimension: DIMENSION, consumed: new Set(), closingDate: "2026-11-30" });

  it("holds both entries against the row and absorbs neither quietly", () => {
    // R, booked on 11-02 (the CAMT booking date), is movement B (LHV settlement 11-01); A of 11-02 is missing.
    const r = camtRow({ id: 11, date: "2026-11-02", amount: 100, direction: "DBIT", text: "rent part 1", bank_account_name: "Mari Maasikas" });
    const result = run([b, a], [r]);
    for (const entry of [b, a]) {
      expect(result.matches.has(entry)).toBe(false);
      expect(result.ambiguous.get(entry)).toEqual({ ids: [11], kind: "possible_duplicate" });
    }
  });

  it("a CAMT entry is held only against LHV-source rows", () => {
    const camtB: ParsedCamtEntry = { ...b, source: undefined };
    const camtA: ParsedCamtEntry = { ...a, source: undefined };
    const r = camtRow({ id: 11, date: "2026-11-02", amount: 100, direction: "DBIT", text: "rent part 1", bank_account_name: "Mari Maasikas" });
    expect(run([camtB, camtA], [r]).ambiguous.size).toBe(0);
  });

  it("entries each absorbed by a row of their own day are not held against each other's row", () => {
    const r1 = camtRow({ id: 11, date: "2026-11-01", amount: 100, direction: "DBIT", text: "rent part 1", bank_account_name: "Mari Maasikas" });
    const r2 = camtRow({ id: 12, date: "2026-11-02", amount: 100, direction: "DBIT", text: "rent part 2", bank_account_name: "Mari Maasikas" });
    const result = run([b, a], [r1, r2]);
    expect(result.ambiguous.get(b)).toEqual({ ids: [11], kind: "possible_duplicate", identity_agreed: true });
    expect(result.ambiguous.get(a)).toEqual({ ids: [12], kind: "possible_duplicate", identity_agreed: true });
  });

  it("a lone entry on another day than the row is not held by this rule", () => {
    const r = camtRow({ id: 11, date: "2026-11-02", amount: 100, direction: "DBIT", text: "rent part 1", bank_account_name: "Mari Maasikas" });
    expect(run([b], [r]).ambiguous.has(b)).toBe(false);
  });
});

describe("findCrossSourceMatches: a cross-day claimant already held for opposite replays (review R4)", () => {
  it("keeps the opposite-replay hold and its rows, adding the claimed row", () => {
    const d1 = lhvEntry({ date: "2026-11-01", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "rent part 1" });
    const d2 = lhvEntry({ date: "2026-11-05", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "rent part 2" });
    const c = lhvEntry({ date: "2026-11-01", amount: 50, direction: "CRDT", counterparty_name: "Jaan Tamm", description: "refund" });
    // R: a row the LHV MCP source stored, which both DBIT entries claim across days (the opposite-replay check skips
    // same-source rows); Q: a CAMT-era row only d1 may replay.
    const r = { ...camtRow({ id: 11, date: "2026-11-02", amount: 100, direction: "DBIT", text: "rent", bank_account_name: "Mari Maasikas" }),
      description: "rent\n[e-arveldaja-mcp:camt src=lhv]" } as Transaction;
    const q = camtRow({ id: 12, date: "2026-10-27", amount: 100, direction: "DBIT", text: "rent", bank_account_name: "Mari Maasikas" });
    const s = camtRow({ id: 13, date: "2026-11-01", amount: 50, direction: "CRDT", text: "refund", bank_account_name: "Jaan Tamm" });
    const result = findCrossSourceMatches({ entries: [d1, d2, c], ledger: [r, q, s], dimension: DIMENSION, consumed: new Set(), closingDate: "2026-11-30" });
    expect(result.ambiguous.get(d1)).toEqual({ ids: [11, 12], kind: "opposite_replays" });
    expect(result.ambiguous.get(d2)).toEqual({ ids: [11], kind: "possible_duplicate" });
  });
});
