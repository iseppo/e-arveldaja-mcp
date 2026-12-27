import { describe, expect, it } from "vitest";
import { findCrossSourceMatches } from "./day-reconciliation.js";
import { buildCamtDescriptionWithMetadata } from "./duplicate-identity.js";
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

it("keeps provisional evidence from either source but excludes consumed, deleted and foreign rows", () => {
  const entry = lhvEntry({ date: "2026-11-02", amount: 0.1 + 0.2, direction: "DBIT", provisional_opt_in: true });
  const row = camtRow({ id: 8, date: "2026-11-01", amount: 0.3, direction: "DBIT", text: "Payment" });
  row.description = buildCamtDescriptionWithMetadata("Payment", {
    date: row.date, amount: row.amount, direction: "DBIT", currency: "EUR", bank_reference: "P8",
  });
  const ledger = [
    { ...row, id: 1 }, { ...row, id: 2, is_deleted: true }, { ...row, id: 3, cl_currencies_id: "USD" },
    { ...row, id: 4, accounts_dimensions_id: 777 }, { ...row, id: 5, amount: 0.31 },
    { ...row, id: undefined }, row, { ...row, id: 7, description: "Manual" },
  ];
  const camt = { ...entry, source: undefined };
  const result = findCrossSourceMatches({ entries: [camt], ledger, dimension: DIMENSION, consumed: new Set([1]) });
  expect(result.ambiguous.get(camt)).toEqual({ kind: "possible_duplicate", ids: [7, 8] });
});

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

describe("findCrossSourceMatches: a twin already matched by its bank reference (owner run 2026-12-17, O-S1)", () => {
  // Two identical payments on one day with different bank references; the
  // first is stored (P1 matched it by reference), the second is new.
  const first = lhvEntry({ date: "2026-12-15", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "Dividendid",
    bank_reference: "LHVT1", duplicate: true, duplicate_transaction_ids: [1] });
  const second = lhvEntry({ date: "2026-12-15", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "Dividendid",
    bank_reference: "LHVT2" });
  const run = (entries: ParsedCamtEntry[], ledger: Transaction[], consumed: number[]) =>
    findCrossSourceMatches({ entries, ledger, dimension: DIMENSION, consumed: new Set(consumed), closingDate: "2026-12-16" });
  const stored = { ...camtRow({ id: 1, date: "2026-12-15", amount: 100, direction: "DBIT", text: "Dividendid", bank_account_name: "Mari Maasikas" }),
    description: "Dividendid\n[e-arveldaja-mcp:camt dir=DBIT br=LHVT1 src=lhv]" } as Transaction;
  /** A confirmed unmarked row of the same movement key (no bank reference: P1 never matches it). */
  const camtTwin = (id: number) => ({ ...camtRow({ id, date: "2026-12-15", amount: 100, direction: "DBIT", text: "Dividendid", bank_account_name: "Mari Maasikas" }),
    description: "Dividendid" } as Transaction);

  it("the stored twin does not hold the new row: it is created", () => {
    const result = run([first, second], [stored], [1]);
    expect(result.matches.has(second)).toBe(false);
    expect(result.ambiguous.has(second)).toBe(false);
  });

  it("an unmatched unmarked row with the key is still an exact match for the new row", () => {
    const result = run([first, second], [stored, camtTwin(2)], [1]);
    expect(result.matches.get(second)).toEqual({ transaction_id: 2, proof: "exact" });
  });

  it("still holds: two unmatched rows of the key for one new row", () => {
    expect(run([first, second], [stored, camtTwin(2), camtTwin(3)], [1]).ambiguous.get(second)?.kind).toBe("key");
  });

  it("still holds: two new rows of the key against one unmatched row", () => {
    const third = { ...second, bank_reference: "LHVT3" } as ParsedCamtEntry;
    const result = run([first, second, third], [stored, camtTwin(2)], [1]);
    expect(result.ambiguous.get(second)?.kind).toBe("key");
    expect(result.ambiguous.get(third)?.kind).toBe("key");
  });

  it("still holds: a row of the key that nothing matched (no bank reference) is a possible duplicate of the new row", () => {
    const unmatched = { ...stored, id: 5 } as Transaction;
    expect(run([second], [unmatched], []).ambiguous.has(second)).toBe(true);
  });
});

describe("findCrossSourceMatches: a twin released by its sibling's bank-reference match (Astra high B1, B2)", () => {
  const twin = (fields: Partial<ParsedCamtEntry>) => lhvEntry({ date: "2026-11-01", amount: 100, direction: "DBIT", counterparty_name: "Mari Maasikas", description: "rent", ...fields });
  const stored = { ...camtRow({ id: 1, date: "2026-11-01", amount: 100, direction: "DBIT", text: "rent", bank_account_name: "Mari Maasikas" }),
    description: "rent\n[e-arveldaja-mcp:camt src=lhv]" } as Transaction;
  const run = (entries: ParsedCamtEntry[], ledger: Transaction[]) =>
    findCrossSourceMatches({ entries, ledger, dimension: DIMENSION, consumed: new Set([1]), closingDate: "2026-11-30", openingDate: "2026-11-01" });

  it("a residual row inside the period holds the released twin as a visible key review naming it", () => {
    const a = twin({ bank_reference: "LHVT1", duplicate: true, duplicate_transaction_ids: [1] });
    const b = twin({ bank_reference: "LHVT2" });
    const later = camtRow({ id: 13, date: "2026-11-02", amount: 100, direction: "DBIT", text: "RENT", bank_account_name: "Mari Maasikas" });
    const result = run([a, b], [stored, later]);
    expect(result.ambiguous.get(b)).toEqual({ ids: [13], kind: "key", released_twin: true });
    expect(result.residual.has(b)).toBe(false);
    // Without the residual row the twin is left to the balance gate, as O-S1 intended.
    const clean = run([a, b], [stored]);
    expect(clean.ambiguous.has(b)).toBe(false);
    expect(clean.residual.has(b)).toBe(false);
  });

  it("an existing possible-duplicate review keeps its kind and gains the residual row", () => {
    const a = twin({ bank_reference: "LHVT1", duplicate: true, duplicate_transaction_ids: [1] });
    const b = twin({ bank_reference: "LHVT2" });
    const sameDay = camtRow({ id: 12, date: "2026-11-01", amount: 100, direction: "DBIT", text: "RENT NOV", bank_account_name: "Mari Maasikas" });
    const later = camtRow({ id: 13, date: "2026-11-03", amount: 100, direction: "DBIT", text: "RENT", bank_account_name: "Mari Maasikas" });
    expect(run([a, b], [stored, sameDay, later]).ambiguous.get(b)).toEqual({ ids: [12, 13], kind: "possible_duplicate" });
  });

  it("B2: an entry that is not a twin and has a residual row inside the period is left to the gate, flagged residual", () => {
    const lone = twin({ bank_reference: "LHVT3" });
    const later = camtRow({ id: 13, date: "2026-11-02", amount: 100, direction: "DBIT", text: "RENT", bank_account_name: "Mari Maasikas" });
    const result = findCrossSourceMatches({ entries: [lone], ledger: [later], dimension: DIMENSION, consumed: new Set(), closingDate: "2026-11-30", openingDate: "2026-11-01" });
    expect(result.ambiguous.has(lone)).toBe(false);
    expect(result.residual.has(lone)).toBe(true);
    const other = camtRow({ id: 14, date: "2026-11-02", amount: 100.01, direction: "DBIT", text: "RENT", bank_account_name: "Mari Maasikas" });
    expect(findCrossSourceMatches({ entries: [lone], ledger: [other], dimension: DIMENSION, consumed: new Set(), closingDate: "2026-11-30" }).residual.size).toBe(0);
  });
});
