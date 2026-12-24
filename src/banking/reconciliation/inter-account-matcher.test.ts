import { describe, it, expect } from "vitest";
import type { Journal, Transaction } from "../../types/api.js";
import { buildCamtDescriptionWithMetadata } from "../../camt/duplicate-identity.js";
import {
  counterpartyIbanOf,
  feeDifferingJournalReason,
  feeDifferingTransferJournals,
  hasMirrorPostingEvidence,
  hasUnverifiableCamtMarker,
  inferOneSidedTransfer,
  sourceIbanConflicts,
  journalEurNetCents,
  journalNamesAnotherRowOf,
  journalRegistersRowOn,
  nearbyTransferJournals,
  unverifiedMarkerTransferClaim,
  type InterAccountMatchLookups,
} from "./inter-account-matcher.js";

const WISE_IBAN = "BE08905767222113";

/** A PROJECT row as MCP-CAMT stores it: bank_account_no null, the IBAN only in the signed marker. */
function camtRow(id: number, overrides: { iban?: string; name?: string; amount?: number; date?: string; dim?: number } = {}): Transaction {
  const amount = overrides.amount ?? 600;
  const date = overrides.date ?? "2026-09-26";
  const name = overrides.name ?? "Näide OU";
  const description = buildCamtDescriptionWithMetadata("Näide OU", {
    date, amount, currency: "EUR", direction: "DBIT",
    counterparty_name: name, counterparty_iban: overrides.iban ?? WISE_IBAN, bank_reference: `REF${id}`,
    description: "Näide OU",
  });
  return {
    id, status: "PROJECT", is_deleted: false, type: "C", amount, cl_currencies_id: "EUR", date,
    accounts_dimensions_id: overrides.dim ?? 100, bank_account_name: name, bank_account_no: null,
    bank_ref_number: null, description,
  } as unknown as Transaction;
}

/** Flip one hex character of the marker's sig, keeping it syntactically valid. */
function tamperSig(tx: Transaction): Transaction {
  const description = (tx.description ?? "").replace(/sig=([a-f0-9])/, (_m, c: string) => `sig=${c === "0" ? "1" : "0"}`);
  return { ...tx, description };
}

function lookups(dims: Array<[number, string]>, target?: number, ownIbansWithoutDimension: string[] = []): InterAccountMatchLookups {
  const ownIbanToDimension = new Map<string, Set<number>>();
  const dimensionToIban = new Map<number, string>();
  for (const [dim, iban] of dims) {
    dimensionToIban.set(dim, iban);
    const set = ownIbanToDimension.get(iban) ?? new Set<number>();
    set.add(dim);
    ownIbanToDimension.set(iban, set);
  }
  return {
    ownIbanToDimension, dimensionToIban, ownIbansWithoutDimension: new Set(ownIbansWithoutDimension),
    companyName: "naide", companyLegalName: "Näide OÜ", targetAccountsDimensionsId: target,
  };
}

const THREE_ACCOUNTS: Array<[number, string]> = [[100, "EE123456789012345678"], [300, WISE_IBAN], [400, "EE999999999999999999"]];

describe("self-IBAN fee leg reservation", () => {
  it.each([
    [98.49, "IN", "2026-09-27", true], // 2.01 = 2% of 100.50 exactly
    [98.48, "IN", "2026-09-27", false],
    [99, "OUT", "2026-09-27", false],
    [101, "IN", "2026-09-27", false],
    [99, "IN", "2026-09-28", false],
  ] as const)("checks %s, %s and %s", (amount, direction, date, held) => {
    const iban = THREE_ACCOUNTS[0]![1];
    const source = camtRow(1, { amount: 100.50, iban });
    const other = { ...source, bank_account_no: iban, id: 2, amount, date, accounts_dimensions_id: 300,
      description: `WISE:TRANSFER-1 [source_direction=${direction}]` };
    const conflicts = sourceIbanConflicts([source, other], lookups(THREE_ACCOUNTS), new Map(), 1);
    expect(conflicts[0]?.mirrors.map(m => m.other.id)).toEqual(held ? [2] : []);
  });
});

describe("counterpartyIbanOf", () => {
  it("prefers the direct bank_account_no", () => {
    const tx = { ...camtRow(1), bank_account_no: " ee123456789012345678 " } as Transaction;
    expect(counterpartyIbanOf(tx)).toBe("EE123456789012345678");
  });

  it("strips grouping spaces so a printed IBAN matches the own-account key", () => {
    const tx = { ...camtRow(1), bank_account_no: "EE12 3456 7890 1234 5678" } as Transaction;
    expect(counterpartyIbanOf(tx)).toBe("EE123456789012345678");
  });

  it("uses a checksum-verified CAMT marker IBAN when bank_account_no is empty", () => {
    expect(counterpartyIbanOf(camtRow(1))).toBe(WISE_IBAN);
  });

  it("ignores a marker IBAN whose sig fails the checksum", () => {
    expect(counterpartyIbanOf(tamperSig(camtRow(1)))).toBe("");
  });
});

describe("hasUnverifiableCamtMarker", () => {
  it("is false for a verified marker, true for a tampered sig, false for a marker without sig", () => {
    expect(hasUnverifiableCamtMarker(camtRow(1))).toBe(false);
    expect(hasUnverifiableCamtMarker(tamperSig(camtRow(1)))).toBe(true);
    const unsigned = { ...camtRow(1), description: `Näide OU\n[e-arveldaja-mcp:camt br=REF1 iban=${WISE_IBAN} dir=DBIT]` } as Transaction;
    expect(hasUnverifiableCamtMarker(unsigned)).toBe(false);
    expect(hasUnverifiableCamtMarker({ ...camtRow(1), description: "plain" } as Transaction)).toBe(false);
  });
});

describe("inferOneSidedTransfer with a CAMT marker IBAN", () => {
  it("targets the marker IBAN's own account among three accounts", () => {
    const inference = inferOneSidedTransfer(camtRow(1), lookups(THREE_ACCOUNTS), new Map());
    expect(inference.targetDimension).toBe(300);
    expect(inference.reasons).toContain("counterparty_iban_is_own_account");
  });

  it("does not use the IBAN of a tampered marker", () => {
    const inference = inferOneSidedTransfer(tamperSig(camtRow(1)), lookups(THREE_ACCOUNTS), new Map());
    expect(inference.reasons).not.toContain("counterparty_iban_is_own_account");
    expect(inference.targetDimension).toBeUndefined();
  });
});

describe("inferOneSidedTransfer with an own IBAN that cannot be booked", () => {
  const TWO_ACCOUNTS: Array<[number, string]> = [[100, "EE123456789012345678"], [300, WISE_IBAN]];
  const EXTERNAL = "EE471000001020145685";
  /** A plain (non-CAMT) row paying `iban` under the company's own name. */
  function ownNameRow(iban: string | null): Transaction {
    return {
      id: 7, status: "PROJECT", is_deleted: false, type: "C", amount: 60, cl_currencies_id: "EUR", date: "2026-01-21",
      accounts_dimensions_id: 100, bank_account_name: "Näide OÜ", bank_account_no: iban,
    } as unknown as Transaction;
  }

  it("keeps the company-name fallback for an unregistered IBAN (a provider's pooled top-up IBAN looks like this)", () => {
    const inference = inferOneSidedTransfer(ownNameRow(EXTERNAL), lookups(TWO_ACCOUNTS), new Map());
    expect(inference.targetDimension).toBe(300);
    expect(inference.reasons).toContain("counterparty_iban_not_registered");
    expect(inference.unbookableOwnIban).toBeUndefined();
  });

  it("never redirects a source-only IBAN to the sole remaining account", () => {
    const inference = inferOneSidedTransfer(ownNameRow("EE123456789012345678"), lookups(TWO_ACCOUNTS), new Map());
    expect(inference.targetDimension).toBeUndefined();
    expect(inference.selfIban).toBe("EE123456789012345678");
    expect(inference.reasons).not.toContain("counterparty_iban_not_registered");
  });

  it("an unverifiable-marker claim on an own account without a dimension is still a claim (reported for review)", () => {
    const claim = unverifiedMarkerTransferClaim(ownNameRow(EXTERNAL), lookups(TWO_ACCOUNTS, undefined, [EXTERNAL]));
    expect(claim?.unbookableOwnIban).toBe(EXTERNAL);
  });

  it("still infers by name when the row has no counterparty IBAN", () => {
    const inference = inferOneSidedTransfer(ownNameRow(null), lookups(TWO_ACCOUNTS), new Map());
    expect(inference.targetDimension).toBe(300);
    expect(inference.reasons).toEqual(["counterparty_name_matches_company", "only_one_other_account"]);
    expect(inference.unbookableOwnIban).toBeUndefined();
  });

  it("holds a row paying an own account that has no dimension, whatever the name", () => {
    const row = { ...ownNameRow(EXTERNAL), bank_account_name: "Bank" } as Transaction;
    const inference = inferOneSidedTransfer(row, lookups(TWO_ACCOUNTS, undefined, [EXTERNAL]), new Map());
    expect(inference.targetDimension).toBeUndefined();
    expect(inference.reasons).toEqual(["counterparty_iban_own_account_without_dimension"]);
    expect(inference.unbookableOwnIban).toBe(EXTERNAL);
  });

  it("is a plain non-inference for an external IBAN under a third-party name", () => {
    const row = { ...ownNameRow(EXTERNAL), bank_account_name: "Kaupmees AS" } as Transaction;
    expect(inferOneSidedTransfer(row, lookups(TWO_ACCOUNTS), new Map())).toEqual({ confidence: 0, reasons: [] });
  });
});

describe("journalEurNetCents", () => {
  const journal = (postings: unknown[], cur?: string) => ({ id: 1, cl_currencies_id: cur, postings } as unknown as Journal);

  it("sums live postings on one dimension, debit positive, preferring base_amount", () => {
    const j = journal([
      { type: "D", amount: 100, accounts_dimensions_id: 5 },
      { type: "C", amount: 30.1, accounts_dimensions_id: 5 },
      { type: "D", amount: 7, base_amount: 6.5, accounts_dimensions_id: 5 },
      { type: "D", amount: 99, is_deleted: true, accounts_dimensions_id: 5 },
      { type: "C", amount: 100, accounts_dimensions_id: 6 },
    ]);
    expect(journalEurNetCents(j, 5)).toBe(10000 - 3010 + 650);
    expect(journalEurNetCents(j, 6)).toBe(-10000);
    expect(journalEurNetCents(j, 7)).toBe(0);
  });

  it("is undefined when a live foreign posting has no EUR base amount", () => {
    expect(journalEurNetCents(journal([{ type: "D", amount: 10, cl_currencies_id: "USD", accounts_dimensions_id: 5 }]), 5)).toBeUndefined();
    expect(journalEurNetCents(journal([{ type: "D", amount: 10, accounts_dimensions_id: 5 }], "USD"), 5)).toBeUndefined();
    expect(journalEurNetCents(journal([{ type: "D", amount: 10, base_amount: 9, cl_currencies_id: "USD", accounts_dimensions_id: 5 }]), 5)).toBe(900);
  });
});

describe("hasMirrorPostingEvidence", () => {
  // PROJECT row 5002: EUR 600 out of dimension 100, marker IBAN = the Wise account (300).
  // Confirmed counterpart 5001: EUR 600 in on 300, booked by journal 9001 as D300/C100.
  const row = camtRow(5002);
  const counterpart = (overrides: Partial<Transaction> = {}): Transaction => ({
    id: 5001, status: "CONFIRMED", is_deleted: false, type: "D", amount: 600, cl_currencies_id: "EUR", date: "2026-09-26",
    accounts_dimensions_id: 300, bank_account_name: "Näide OÜ", bank_account_no: null,
    description: "WISE:TRANSFER-1 top-up [source_direction=IN]", ...overrides,
  } as Transaction);
  const journal = (postings: Array<Partial<Journal["postings"][number]>> = [
    { accounts_dimensions_id: 300, type: "D" }, { accounts_dimensions_id: 100, type: "C" },
  ]): Journal => ({
    id: 9001, effective_date: "2026-09-26", is_deleted: false, registered: true, operation_type: "TRANSACTION", operations_id: 5001,
    postings: postings.map(p => ({ accounts_id: 1020, amount: 600, base_amount: 600, is_deleted: false, ...p })),
  } as Journal);
  const own = lookups(THREE_ACCOUNTS);

  it("accepts the booked mirror, with a signed or an unsigned counterpart", () => {
    expect(hasMirrorPostingEvidence(row, counterpart(), 300, journal(), own)).toBe(true);
    expect(hasMirrorPostingEvidence(row, counterpart({ description: "top-up" }), 300, journal(), own)).toBe(true);
  });

  it("refuses non-EUR or FX-based amounts on either side", () => {
    expect(hasMirrorPostingEvidence(row, counterpart({ cl_currencies_id: "USD" }), 300, journal(), own)).toBe(false);
    expect(hasMirrorPostingEvidence({ ...row, base_amount: 599 }, counterpart(), 300, journal(), own)).toBe(false);
  });

  it("refuses a row without own-origin evidence or without a signed direction", () => {
    expect(hasMirrorPostingEvidence(camtRow(5002, { iban: "EE999999999999999999" }), counterpart(), 300, journal(), own)).toBe(false);
    expect(hasMirrorPostingEvidence({ ...row, description: "Näide OU" }, counterpart(), 300, journal(), own)).toBe(false);
  });

  it("refuses postings that do not book the row's side on its own dimension and the other side on the target", () => {
    expect(hasMirrorPostingEvidence(row, counterpart(), 300, journal([{ accounts_dimensions_id: 300, type: "D" }, { accounts_dimensions_id: 400, type: "C" }]), own)).toBe(false);
    expect(hasMirrorPostingEvidence(row, counterpart(), 300, journal([{ accounts_dimensions_id: 300, type: "D" }, { accounts_dimensions_id: 100, type: "D" }]), own)).toBe(false);
    expect(hasMirrorPostingEvidence(row, counterpart(), 300, journal([{ accounts_dimensions_id: 300, type: "C" }, { accounts_dimensions_id: 100, type: "C" }]), own)).toBe(false);
    expect(hasMirrorPostingEvidence(row, counterpart(), 300, journal([{ accounts_dimensions_id: 300, type: "D" }, { accounts_dimensions_id: 100, type: "C", is_deleted: true }]), own)).toBe(false);
  });

  it("refuses a counterpart signed in the row's own direction", () => {
    expect(hasMirrorPostingEvidence(row, counterpart({ description: "WISE:TRANSFER-1 top-up [source_direction=OUT]" }), 300, journal(), own)).toBe(false);
  });
});

describe("feeDifferingJournalReason", () => {
  const waiting = (amount: number) => ({ id: 8, amount, date: "2026-09-07", accounts_dimensions_id: 300 }) as unknown as Transaction;
  const moved = (amount: number, side: "D" | "C", extra: Record<string, unknown> = {}) => ({
    id: 900, registered: true, operation_type: "ENTRY", postings: [
      { accounts_dimensions_id: 300, type: side, amount }, { accounts_dimensions_id: 100, type: side === "D" ? "C" : "D", amount },
    ], ...extra,
  }) as unknown as Journal;
  const reason = (row: number, journal: Journal) => feeDifferingJournalReason(waiting(row), row, "B", "A", [900], [journal]);
  const registers = { operation_type: "TRANSACTION", operations_id: 7 };

  it("names the outgoing row to confirm with the fee split, whichever side was booked first", () => {
    expect(reason(97, moved(100, "D", registers))).toContain(
      "invalidate_transaction 7, confirm outgoing row 7 with 97.00 to the other bank account and 3.00 to the fee account, then delete incoming row 8");
    expect(reason(100, moved(97, "C", registers))).toContain(
      "invalidate_transaction 7, confirm outgoing row 8 with 97.00 to the other bank account and 3.00 to the fee account, then delete incoming row 7");
  });

  it("corrects a journal made by hand", () => {
    expect(reason(97, moved(100, "D"))).toContain("invalidate_journal, change its postings to 100.00 out, 97.00 in and 3.00 to the fee account, confirm_journal, then delete draft row 8");
  });
});

describe("feeDifferingTransferJournals", () => {
  const DAY = "2026-09-07";
  type Leg = [dim: number, type: "D" | "C", amount: number, extra?: Record<string, unknown>];
  /** A journal moving money from account 100 to account 300, seen from 300. */
  const journal = (legs: Leg[], extra: Partial<Journal> = {}): Journal => ({
    id: 900, registered: true, is_deleted: false, effective_date: DAY, operation_type: "ENTRY", cl_currencies_id: "EUR",
    postings: legs.map(([dim, type, amount, posting], index) => ({ id: index + 1, accounts_dimensions_id: dim, type, amount, is_deleted: false, ...posting })),
    ...extra,
  }) as unknown as Journal;
  const moved = (amount: number, extra?: Partial<Journal>) => journal([[100, "C", amount], [300, "D", amount]], extra);
  const find = (journals: Journal[], amount: number, overrides: Partial<Parameters<typeof feeDifferingTransferJournals>[1]> = {}, transactions: Transaction[] = []) =>
    feeDifferingTransferJournals(journals, {
      dimensionId: 300, targetDim: 100, amountsEur: [amount], date: DAY, direction: "incoming", maxGap: 1, ...overrides,
    }, journalRegistersRowOn(overrides.dimensionId ?? 300, transactions));
  const outgoing = { dimensionId: 100, targetDim: 300, direction: "outgoing" as const };

  it.each([
    ["exactly 5 EUR on a small transfer", 50, 45, true],
    ["one cent over 5 EUR", 50, 44.99, false],
    ["exactly 5 % of a larger transfer", 1000, 950, true],
    ["one cent over 5 %", 1000, 949.99, false],
    ["10 cents", 100, 99.9, true],
    ["9 cents, no fee", 100, 99.91, false],
    ["the same amount (the exact check decides)", 100, 100, false],
    ["more than the journal moved", 100, 103, false],
  ])("incoming: %s", (_case, booked, amount, held) => {
    expect(find([moved(booked)], amount)).toEqual(held ? [900] : []);
  });

  it("outgoing: only a row larger than the journal", () => {
    expect(find([moved(97)], 100, outgoing)).toEqual([900]);
    expect(find([moved(100)], 97, outgoing)).toEqual([]);
  });

  it.each([["2026-09-14", true], ["2026-08-31", true], ["2026-09-15", false], ["2026-08-30", false]])("a journal dated %s", (effective_date, held) => {
    expect(find([moved(100, { effective_date })], 97)).toEqual(held ? [900] : []);
  });

  it("a wider max_date_gap widens the search", () => {
    expect(find([moved(100, { effective_date: "2026-09-17" })], 97, { maxGap: 10 })).toEqual([900]);
  });

  it.each([
    ["a journal the other way", [[100, "D", 100], [300, "C", 100]] as Leg[], {}],
    ["a journal that already carries the fee", [[100, "C", 100], [300, "D", 98], [500, "D", 2]] as Leg[], {}],
    ["a transfer with a third account", [[400, "C", 100], [300, "D", 100]] as Leg[], {}],
    ["a foreign posting without an EUR base", [[100, "C", 100, { cl_currencies_id: "USD" }], [300, "D", 100]] as Leg[], {}],
    ["an unregistered journal", [[100, "C", 100], [300, "D", 100]] as Leg[], { registered: false }],
    ["a deleted journal", [[100, "C", 100], [300, "D", 100]] as Leg[], { is_deleted: true }],
  ])("%s is no evidence", (_case, legs, extra) => {
    expect(find([journal(legs, extra)], 97)).toEqual([]);
  });

  it("an unsigned row is held on a journal either way, as a fee can explain it", () => {
    expect(find([moved(100)], 97, { direction: undefined })).toEqual([900]);
    expect(find([journal([[100, "D", 97], [300, "C", 97]])], 100, { direction: undefined })).toEqual([900]);
  });

  it("a journal registering a row of the row's own account is another movement", () => {
    const registration = moved(100, { operation_type: "TRANSACTION", operations_id: 7 } as Partial<Journal>);
    const row = (dim: number) => [{ id: 7, accounts_dimensions_id: dim, is_deleted: false } as unknown as Transaction];
    expect(find([registration], 97, {}, row(300))).toEqual([]);
    expect(find([registration], 97, {}, row(100))).toEqual([900]);
  });
});

describe("nearbyTransferJournals", () => {
  const row = { id: 8, amount: 97, date: "2026-09-10", accounts_dimensions_id: 300, status: "PROJECT", type: "D",
    description: "WISE:TRANSFER-1 [source_direction=IN]" } as unknown as Transaction;
  const journal = (effective_date: string, extra: Record<string, unknown> = {}, inc: "D" | "C" = "D") => ({
    id: 900, registered: true, effective_date, document_number: null, postings: [
      { accounts_dimensions_id: 100, type: inc === "D" ? "C" : "D", amount: 100 }, { accounts_dimensions_id: 300, type: inc, amount: 97 },
      { accounts_dimensions_id: 500, type: "D", amount: 3 },
    ], ...extra,
  }) as unknown as Journal;
  const find = (candidate: Journal, booksOther: (journal: Journal) => boolean = () => false) => nearbyTransferJournals([candidate], row, 100, 97, booksOther);

  it.each([["2026-09-03", [900]], ["2026-09-17", [900]], ["2026-09-02", []], ["2026-09-18", []]])("a fee-carrying journal dated %s", (date, ids) => {
    expect(find(journal(date))).toEqual(ids);
  });

  it("leaves out the other direction, drafts, deleted journals and another movement's booking", () => {
    expect(find(journal(row.date, {}, "C"))).toEqual([]);
    expect(find(journal(row.date, { registered: false }))).toEqual([]);
    expect(find(journal(row.date, { is_deleted: true }))).toEqual([]);
    expect(find(journal(row.date), () => true)).toEqual([]);
  });

  it("a document number naming another live row of the account is that row's booking", () => {
    const other = { ...row, id: 9, bank_ref_number: "REF-9" } as Transaction;
    const labelled = journal(row.date, { document_number: "REF-9" });
    expect(journalNamesAnotherRowOf(row, [row, other])(labelled)).toBe(true);
    expect(journalNamesAnotherRowOf(row, [row, { ...other, status: "VOID" }])(labelled)).toBe(false);
    expect(journalNamesAnotherRowOf(row, [row, { ...other, accounts_dimensions_id: 100 }])(labelled)).toBe(false);
    expect(journalNamesAnotherRowOf(other, [row, other])(labelled)).toBe(false);
  });
});
