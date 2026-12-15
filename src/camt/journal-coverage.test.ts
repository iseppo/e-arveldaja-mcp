import { describe, it, expect } from "vitest";
import { BookingGuard } from "../booking-guard.js";
import type { AccountDimension, BankAccount, Journal, Posting } from "../types/api.js";
import {
  buildCamtJournalCoverageContext,
  classifyCamtJournalCoverage,
  findCamtNativeImportMatch,
  type CamtJournalCoverage,
} from "./journal-coverage.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";
import { computeCamtImportProjection } from "./projection.js";
import { buildCamtDescriptionWithMetadata } from "./duplicate-identity.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";
import { summarizeEntries } from "./parser.js";
import { camtNormalizedArgs, camtPlanFingerprint } from "./executor.js";

// LHV dim 7 and Wise dim 8 are own bank dimensions on 1020; dim 70 is a loan
// sub-account on 1410. Entries are on dim 7.
const LHV = 7;
const WISE = 8;
const LOAN = 70;
const WISE_IBAN = "BE08905767222113";
const bankAccounts: BankAccount[] = [
  { accounts_dimensions_id: LHV, account_name_est: "LHV", account_no: "EE637700771011212909", iban_code: "EE637700771011212909" },
  { accounts_dimensions_id: WISE, account_name_est: "Wise", account_no: WISE_IBAN, iban_code: WISE_IBAN },
] as BankAccount[];
const dimensions = (bankAccountId = 1020): AccountDimension[] => [
  { id: LHV, accounts_id: bankAccountId, title_est: "LHV", is_deleted: false },
  { id: WISE, accounts_id: 1020, title_est: "Wise", is_deleted: false },
  { id: LOAN, accounts_id: 1410, title_est: "Loan", is_deleted: false },
] as AccountDimension[];

const DATE = "2026-09-24";

function entry(o: Partial<ParsedCamtEntry> & Pick<ParsedCamtEntry, "amount" | "direction">): ParsedCamtEntry {
  return { date: DATE, currency: "EUR", duplicate: false, duplicate_transaction_ids: [], ...o };
}

function p(accounts_id: number, accounts_dimensions_id: number | null, type: "D" | "C", amount: number, extra: Partial<Posting> = {}): Posting {
  return { accounts_id, accounts_dimensions_id, type, amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false, ...extra };
}

function journal(id: number, postings: Posting[], o: Partial<Journal> = {}): Journal {
  return { id, effective_date: DATE, registered: true, is_deleted: false, operation_type: "ENTRY", document_number: null, postings, ...o };
}

function classifyAll(
  journals: Journal[],
  entries: ParsedCamtEntry[],
  o: { ledger?: Transaction[]; accountId?: number } = {},
): CamtJournalCoverage[] {
  const accountId = o.accountId ?? 1020;
  const context = buildCamtJournalCoverageContext({
    snapshot: {
      journals,
      accountId,
      bankAccounts,
      accountDimensions: dimensions(accountId),
      interAccountResolver: (snapshot, own) => BookingGuard.fromSnapshot({} as never, snapshot, own),
    },
    dimensionId: LHV,
    entries,
    ledgerTransactions: o.ledger ?? [],
  });
  return entries.filter(e => !e.duplicate).map(e => classifyCamtJournalCoverage(e, context));
}

const classify = (journals: Journal[], e: ParsedCamtEntry, o?: Parameters<typeof classifyAll>[2]) =>
  classifyAll(journals, [e], o)[0]!;

const loanJournal = (doc: string | null, bankAmount = 10500, o: Partial<Journal> = {}) =>
  journal(601, [p(1410, LOAN, "D", 10500), p(1020, LHV, "C", bankAmount)], { document_number: doc, ...o });
const loanEntry = (o: Partial<ParsedCamtEntry> = {}) =>
  entry({ amount: 10500, direction: "DBIT", bank_reference: "REF-LOAN-1", ...o });

const wiseTransfer = (o: Partial<Journal> = {}) =>
  journal(701, [p(1020, LHV, "D", 15), p(1020, WISE, "C", 15)], { operation_type: "TRANSACTION", operations_id: 9800, ...o });
const wiseEntry = (o: Partial<ParsedCamtEntry> = {}) =>
  entry({ amount: 15, direction: "CRDT", counterparty_iban: WISE_IBAN, bank_reference: "LHV-IN-1", ...o });

describe("classifyCamtJournalCoverage", () => {
  it("does not accept an exact reference when nominal amounts inherit a foreign journal currency", () => {
    const usd = journal(604, [p(1020, LHV, "C", 10500, { base_amount: undefined, cl_currencies_id: undefined })],
      { cl_currencies_id: "USD", document_number: "BANK:REF-LOAN-1" });
    expect(classify([usd], loanEntry())).toEqual({ kind: "review", code: "camt_journal_inconsistent_amounts", journal_ids: [604] });
  });

  it("holds only affected entries when a foreign bank posting has no EUR valuation", () => {
    const usd = journal(603, [p(1020, LHV, "C", 50, { base_amount: undefined, cl_currencies_id: "USD" })]);
    expect(classifyAll([usd, loanJournal(null)], [loanEntry(), entry({ amount: 100, direction: "CRDT" })]))
      .toEqual([{ kind: "review", code: "camt_journal_inconsistent_amounts", journal_ids: [601, 603] }, { kind: "none" }]);
  });

  it("1: BANK:-labelled ENTRY journal crediting the bank dimension → identity skip", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1")], loanEntry())).toEqual({ kind: "identity", journal_ids: [601] });
  });

  it("1b: a label whose source cannot be told never proves an LHV MCP entry: review, not identity", () => {
    expect(classify([loanJournal("BANK:LHVT42")], loanEntry({ bank_reference: "LHVT42", source: "lhv" })))
      .toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [601] });
    expect(classify([loanJournal("BANK:LHVT42")], loanEntry({ bank_reference: "LHVT42" }))).toEqual({ kind: "identity", journal_ids: [601] });
  });

  it("2: bare reference document number → identity skip", () => {
    expect(classify([loanJournal("REF-LOAN-1")], loanEntry())).toEqual({ kind: "identity", journal_ids: [601] });
  });

  it("3: bank posting of another amount → review", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10000)], loanEntry()).kind).toBe("review");
  });

  it("4: unregistered journal → review", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10500, { registered: false })], loanEntry()).kind).toBe("review");
  });

  it("5: deleted journal → none", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10500, { is_deleted: true })], loanEntry())).toEqual({ kind: "none" });
  });

  it("6: Lane B: ref-less TRANSACTION journal of a Wise transaction → inter_account skip", () => {
    expect(classify([wiseTransfer()], wiseEntry())).toEqual({ kind: "inter_account", journal_ids: [701] });
  });

  it("6b: Lane B matches a statement IBAN printed with grouping spaces", () => {
    expect(classify([wiseTransfer()], wiseEntry({ counterparty_iban: "be08 9057 6722 2113" })))
      .toEqual({ kind: "inter_account", journal_ids: [701] });
  });

  it("7a: Lane B beyond ±1 day but within 2 business days (journal Fri, entry Mon / Tue) → review naming it; 3 business days → none", () => {
    const friday = wiseTransfer({ effective_date: "2026-01-23" });
    const held = { kind: "review", code: "camt_journal_transfer_leg_review", journal_ids: [701] };
    expect(classify([friday], wiseEntry({ date: "2026-01-26" }))).toEqual(held);
    expect(classify([friday], wiseEntry({ date: "2026-01-27" }))).toEqual(held);
    expect(classify([friday], wiseEntry({ date: "2026-01-28" }))).toEqual({ kind: "none" });
  });

  it("7b: Lane B within 2 business days still needs the amount and both dimensions", () => {
    const friday = wiseTransfer({ effective_date: "2026-01-23" });
    expect(classify([friday], wiseEntry({ date: "2026-01-26", amount: 16 }))).toEqual({ kind: "none" });
    expect(classify([friday], wiseEntry({ date: "2026-01-26", counterparty_iban: undefined }))).toEqual({ kind: "none" });
  });

  it("7c: two journals 1 and 2 business days away → review, never a pick", () => {
    const journals = [wiseTransfer({ effective_date: "2026-01-23" }), wiseTransfer({ id: 702, operations_id: 9801, effective_date: "2026-01-22" })];
    expect(classify(journals, wiseEntry({ date: "2026-01-26" })))
      .toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [701, 702] });
  });

  it("7: Lane B with the entry dated one day later → skip", () => {
    expect(classify([wiseTransfer()], wiseEntry({ date: "2026-09-25" }))).toEqual({ kind: "inter_account", journal_ids: [701] });
  });

  it("8: two same-date entries competing for one journal both stay in review", () => {
    const [first, second] = classifyAll([wiseTransfer()], [wiseEntry(), wiseEntry({ bank_reference: "LHV-IN-2" })]);
    expect(first).toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [701] });
    expect(second!.kind).toBe("review");
  });

  it.each([false, true])("B1: adjacent same-amount transfers each use their exact-date journal (reversed=%s)", reversed => {
    const rows = [wiseEntry(), wiseEntry({ date: "2026-09-25", bank_reference: "LHV-IN-2" })];
    const journals = [wiseTransfer(), wiseTransfer({ id: 702, effective_date: "2026-09-25", operations_id: 9801 })];
    if (reversed) { rows.reverse(); journals.reverse(); }
    expect(classifyAll(journals, rows)).toEqual(rows.map(row => ({
      kind: "inter_account", journal_ids: [row.date === DATE ? 701 : 702],
    })));
  });

  it("B1: exact-date claims take priority over an earlier row's nearest-date match", () => {
    const rows = [wiseEntry({ date: "2026-09-23" }), wiseEntry({ bank_reference: "LHV-IN-2" })];
    expect(classifyAll([wiseTransfer()], rows)).toEqual([
      { kind: "review", code: "camt_journal_conflict", journal_ids: [701] },
      { kind: "inter_account", journal_ids: [701] },
    ]);
  });

  it("B1: two equally near journals for one row stay in review", () => {
    expect(classify([
      wiseTransfer({ effective_date: "2026-09-23" }),
      wiseTransfer({ id: 702, effective_date: "2026-09-25", operations_id: 9801 }),
    ], wiseEntry())).toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [701, 702] });
  });

  it("B1: one row prefers its exact-date journal over a further candidate", () => {
    expect(classify([
      wiseTransfer(), wiseTransfer({ id: 702, effective_date: "2026-09-25", operations_id: 9801 }),
    ], wiseEntry())).toEqual({ kind: "inter_account", journal_ids: [701] });
  });

  it("B1: an unrelated posting suspect still holds a uniquely assigned own transfer", () => {
    const extra = journal(702, [p(1020, LHV, "D", 15), p(1410, LOAN, "C", 15)]);
    expect(classify([wiseTransfer(), extra], wiseEntry()))
      .toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [701, 702] });
  });

  it("B1: two same-date rows and two same-date journals have no unique assignment", () => {
    const results = classifyAll([wiseTransfer(), wiseTransfer({ id: 702, operations_id: 9801 })],
      [wiseEntry(), wiseEntry({ bank_reference: "LHV-IN-2" })]);
    expect(results).toEqual([
      { kind: "review", code: "camt_journal_conflict", journal_ids: [701, 702] },
      { kind: "review", code: "camt_journal_conflict", journal_ids: [701, 702] },
    ]);
  });

  it("9: labelled inter-account journal (WISE-NATIVE-REF) → review", () => {
    expect(classify([wiseTransfer({ document_number: "WISE-NATIVE-REF" })], wiseEntry()))
      .toMatchObject({ kind: "review", code: "camt_journal_conflict" });
  });

  it("10: direction mismatch (the 28606862 shape) → review", () => {
    expect(classify([wiseTransfer()], wiseEntry({ direction: "DBIT" })).kind).toBe("review");
  });

  it("11: name only, no IBAN → posting-scan review", () => {
    expect(classify([wiseTransfer()], wiseEntry({ counterparty_iban: undefined })))
      .toEqual({ kind: "review", code: "camt_journal_posting_review", journal_ids: [701] });
  });

  const ridango = (date = "2026-06-20") => journal(28424939, [p(5610, null, "D", 10.35), p(1510, null, "D", 2.48), p(1020, LHV, "C", 12.83)],
    { document_number: "RIDANGO-2026-06-50244476", effective_date: date });
  const ridangoEntry = () => entry({ amount: 12.83, direction: "DBIT", date: "2026-06-20", bank_reference: "PILET-1" });

  it("12: RIDANGO multi-leg shape → review", () => {
    expect(classify([ridango()], ridangoEntry())).toMatchObject({ kind: "review", code: "camt_journal_posting_review" });
  });

  it("13: as 12, posting 3 days off → none", () => {
    expect(classify([ridango("2026-06-23")], ridangoEntry())).toEqual({ kind: "none" });
  });

  it("14: USD entry whose bank reference labels a journal → review camt_journal_inconsistent_amounts (C7)", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1")], loanEntry({ currency: "USD" })))
      .toEqual({ kind: "review", code: "camt_journal_inconsistent_amounts", journal_ids: [601] });
  });

  it("14b: USD entry, journal labelled with another reference → none", () => {
    expect(classify([loanJournal("BANK:REF-OTHER-9")], loanEntry({ currency: "USD" }))).toEqual({ kind: "none" });
  });

  it("14c: USD entry without a bank reference → none", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1")], loanEntry({ currency: "USD", bank_reference: undefined }))).toEqual({ kind: "none" });
  });

  const tx = (id: number, o: Partial<Transaction> = {}): Transaction => ({
    id, status: "CONFIRMED", accounts_dimensions_id: LHV, type: "C", amount: 100, cl_currencies_id: "EUR", date: DATE,
    bank_ref_number: null, bank_account_no: null, ref_number: null, bank_account_name: "Payee", description: "Payment", ...o,
  }) as Transaction;
  const txJournal = (doc: string | null) =>
    journal(601, [p(1020, LHV, "C", 100), p(2310, null, "D", 100)], { operation_type: "TRANSACTION", operations_id: 801, document_number: doc });
  const outgoing = (ref: string) => entry({ amount: 100, direction: "DBIT", bank_reference: ref });

  it("15: confirmed same-dimension transaction with no identity, journal BANK:R → identity skip (not excluded)", () => {
    expect(classify([txJournal("BANK:R")], outgoing("R"), { ledger: [tx(801)] })).toEqual({ kind: "identity", journal_ids: [601] });
  });

  it("16: journal of a same-dimension transaction that matched ANOTHER statement entry → excluded → none", () => {
    const matched = { ...outgoing("R2"), duplicate: true, duplicate_transaction_ids: [801] };
    const [coverage] = classifyAll([txJournal(null)], [outgoing("R"), matched], { ledger: [tx(801, { bank_ref_number: "R2" })] });
    expect(coverage).toEqual({ kind: "none" });
  });

  it("A1: journal BANK:R whose source transaction carries identity R2 (matching no statement entry) → conflict review, not excluded", () => {
    expect(classify([txJournal("BANK:R")], outgoing("R"), { ledger: [tx(801, { bank_ref_number: "R2" })] }))
      .toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [601] });
  });

  it("excludes only a verified registration of a distinct signed CAMT reference", () => {
    const incoming = entry({ amount: 100, direction: "CRDT", bank_reference: "NEXT" });
    const credit = withSignedCamtMarker(tx(801, { bank_ref_number: "R2" }), "CRDT", "R2");
    const registration = journal(601, [p(1020, LHV, "D", 100), p(1210, null, "C", 100)],
      { operation_type: "TRANSACTION", operations_id: 801, document_number: null });
    expect(classify([registration], incoming, { ledger: [{ ...credit, type: "C" }] })).toEqual({ kind: "none" });
    const signed = withSignedCamtMarker(tx(801, { bank_ref_number: "R2" }), "DBIT", "R2");
    expect(classify([registration], incoming, { ledger: [signed] }).kind).toBe("review");
    expect(classify([txJournal(null)], outgoing("R"), { ledger: [signed] })).toEqual({ kind: "none" });
    expect(classify([txJournal(null)], outgoing("R"), { ledger: [{ ...signed, amount: 99 }] }).kind).toBe("review");
    expect(classify([txJournal("BANK:R")], outgoing("R"), { ledger: [signed] }).kind).toBe("review");
  });

  it("A1: a same-dimension transaction journal with a differing identity but no matched entry is kept in the posting scan", () => {
    expect(classify([txJournal(null)], outgoing("R"), { ledger: [tx(801, { bank_ref_number: "R2" })] }))
      .toEqual({ kind: "review", code: "camt_journal_posting_review", journal_ids: [601] });
  });

  it.each([["R first", false], ["BANK:R first", true]])("one journal never covers two entries whose references alias it (%s)", (_name, reversed) => {
    const entries = [outgoing("R"), outgoing("BANK:R")];
    const coverages = classifyAll([journal(601, [p(1020, LHV, "C", 100), p(5000, null, "D", 100)], { document_number: "BANK:R" })],
      reversed ? entries.reverse() : entries);
    expect(coverages.map(c => c.kind)).toEqual(["review", "review"]);
  });

  it.each([["R first", false], ["R2 first", true]])("A1: a contradictory journal is not hidden because its transaction matched another entry (%s)", (_name, reversed) => {
    const matched = { ...outgoing("R2"), duplicate: true, duplicate_transaction_ids: [801] };
    const entries = [outgoing("R"), matched];
    const [coverage] = classifyAll([txJournal("BANK:R")], reversed ? entries.reverse() : entries, { ledger: [tx(801, { bank_ref_number: "R2" })] });
    expect(coverage).toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [601] });
  });

  it("A1: the journal of a matched transaction carrying that transaction's own reference stays excluded", () => {
    const matched = { ...outgoing("R2"), duplicate: true, duplicate_transaction_ids: [801] };
    const [coverage] = classifyAll([txJournal("BANK:R2")], [outgoing("R"), matched], { ledger: [tx(801, { bank_ref_number: "R2" })] });
    expect(coverage).toEqual({ kind: "none" });
  });

  it("17: offsetting bank postings (net 0) → review", () => {
    const offsetting = journal(601, [p(1020, LHV, "D", 10500), p(1020, LHV, "C", 10500)], { document_number: "BANK:REF-LOAN-1" });
    expect(classify([offsetting], loanEntry()).kind).toBe("review");
  });

  it("18: the only bank posting is deleted → review", () => {
    const deletedPosting = journal(601, [p(1410, LOAN, "D", 10500), p(1020, LHV, "C", 10500, { is_deleted: true })], { document_number: "BANK:REF-LOAN-1" });
    expect(classify([deletedPosting], loanEntry()).kind).toBe("review");
  });

  it("19: matching reference on a stale journal → review camt_journal_identity_stale", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10500, { effective_date: "2025-01-10" })], loanEntry()))
      .toMatchObject({ kind: "review", code: "camt_journal_identity_stale" });
  });

  it("19b: identity window is ±3 days", () => {
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10500, { effective_date: "2026-09-27" })], loanEntry()).kind).toBe("identity");
    expect(classify([loanJournal("BANK:REF-LOAN-1", 10500, { effective_date: "2026-09-28" })], loanEntry()))
      .toMatchObject({ kind: "review", code: "camt_journal_identity_stale" });
  });

  it("20: non-1020 bank account → identity skip on 1030/7; a posting on 1020/7 does not count", () => {
    const on1030 = journal(601, [p(1410, LOAN, "D", 10500), p(1030, LHV, "C", 10500)], { document_number: "BANK:REF-LOAN-1" });
    expect(classify([on1030], loanEntry(), { accountId: 1030 })).toEqual({ kind: "identity", journal_ids: [601] });
    expect(classify([loanJournal("BANK:REF-LOAN-1")], loanEntry(), { accountId: 1030 }).kind).toBe("review");
  });

  it("21: identity journal plus a second ENTRY posting the same amount → review camt_journal_conflict", () => {
    const second = journal(602, [p(5000, null, "D", 10500), p(1020, LHV, "C", 10500)], { document_number: "OTHER-DOC" });
    expect(classify([loanJournal("BANK:REF-LOAN-1"), second], loanEntry()))
      .toEqual({ kind: "review", code: "camt_journal_conflict", journal_ids: [601, 602] });
  });

  it("22: bank posting whose base_amount differs from amount → review camt_journal_inconsistent_amounts", () => {
    const mixed = journal(601, [p(1410, LOAN, "D", 10500), p(1020, LHV, "C", 10500, { base_amount: 10400 })], { document_number: "BANK:REF-LOAN-1" });
    expect(classify([mixed], loanEntry())).toMatchObject({ kind: "review", code: "camt_journal_inconsistent_amounts" });
  });

  it("22b: non-EUR bank posting → review camt_journal_inconsistent_amounts", () => {
    const usd = journal(601, [p(1410, LOAN, "D", 10500), p(1020, LHV, "C", 10500, { cl_currencies_id: "USD" })], { document_number: "BANK:REF-LOAN-1" });
    expect(classify([usd], loanEntry())).toMatchObject({ kind: "review", code: "camt_journal_inconsistent_amounts" });
  });

  it("a reference repeated in the file never takes the identity channel", () => {
    const coverages = classifyAll([loanJournal("BANK:REF-LOAN-1")], [loanEntry(), loanEntry({ amount: 1 })]);
    expect(coverages[0]!.kind).toBe("review");
  });

  it("a Lane B match is still checked against the signed net on this dimension", () => {
    // Fee-deducted transfer: 15.00 left Wise, 14.50 arrived on LHV.
    const feeDeducted = journal(701, [p(1020, LHV, "D", 14.5), p(1020, WISE, "C", 15), p(8610, null, "D", 0.5)],
      { operation_type: "TRANSACTION", operations_id: 9800 });
    expect(classify([feeDeducted], wiseEntry({ amount: 14.5 }))).toEqual({ kind: "inter_account", journal_ids: [701] });
  });
});

describe("journal coverage through the projection (Codex round 2)", () => {
  // tx801 is R2's row as the API reads it back: no direct bank reference, a
  // description cut to the cap, so only F3 recovers its identity. Its journal
  // carries R's reference and books 100 of the statement's 200.
  const base = {
    date: "2026-02-04", amount: 100, currency: "EUR", direction: "DBIT" as const, counterparty_name: "Supplier",
    counterparty_iban: "EE471000001020145685", description: "Long payment description ".repeat(12),
    duplicate: false, duplicate_transaction_ids: [] as number[],
  };
  const r = { ...base, bank_reference: "R" };
  const r2 = { ...base, bank_reference: "R2" };
  const tx801 = {
    id: 801, status: "CONFIRMED", accounts_dimensions_id: 7, type: "C", amount: 100, cl_currencies_id: "EUR", date: base.date,
    description: buildCamtDescriptionWithMetadata(r2.description, r2), bank_ref_number: null, bank_account_no: null,
    bank_account_name: "Supplier", ref_number: null,
  } as Transaction;
  const journal601 = journal(601, [p(1020, 7, "C", 100), p(5000, null, "D", 100)],
    { operation_type: "TRANSACTION", operations_id: 801, document_number: "BANK:R", effective_date: base.date });

  it.each([["R first", [r, r2]], ["R2 first", [r2, r]]])("an F3-recovered source identity contradicting the journal gives review (%s)", async (_name, entries) => {
    const projection = await computeCamtImportProjection({
      loaded: { entries, summary: summarizeEntries(entries), statement_metadata: { iban: "EE000", period: {} } },
      accountsDimensionsId: 7, dateFrom: undefined, dateTo: undefined, ledgerTransactions: [tx801],
      journalCoverage: { journals: [journal601], accountId: 1020, bankAccounts: [], accountDimensions: [],
        interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
      resolveClient: async () => ({}), reportProgress: async () => {},
    });
    expect(tx801.description!.length).toBe(150);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped.find(row => row.bank_reference === "R2")?.duplicate_transaction_ids).toEqual([801]);
    expect(projection.skipped.find(row => row.bank_reference === "R")).toMatchObject({ review_code: "camt_journal_conflict", journal_ids: [601] });
    // Review rows carry the opaque leg identity; plain duplicate skips do not.
    expect(projection.skipped.find(row => row.bank_reference === "R")!.movement_identity).toMatch(/^[0-9a-f]{64}$/);
    expect(projection.skipped.find(row => row.bank_reference === "R2")!.movement_identity).toBeUndefined();
  });

  it("C7: a USD entry whose bank reference labels a registered journal is held, not imported", async () => {
    const usd = { ...base, currency: "USD", bank_reference: "PAY123" };
    const labelled = journal(602, [p(1020, 7, "C", 100, { cl_currencies_id: "USD", base_amount: 92 }), p(5000, null, "D", 100, { cl_currencies_id: "USD", base_amount: 92 })],
      { document_number: "BANK:PAY123", effective_date: base.date });
    const projection = await computeCamtImportProjection({
      loaded: { entries: [usd], summary: summarizeEntries([usd]), statement_metadata: { iban: "EE000", period: {} } },
      accountsDimensionsId: 7, dateFrom: undefined, dateTo: undefined, ledgerTransactions: [],
      journalCoverage: { journals: [labelled], accountId: 1020, bankAccounts: [], accountDimensions: [],
        interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
      resolveClient: async () => ({}), reportProgress: async () => {},
    });
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toHaveLength(1);
    expect(projection.skipped[0]).toMatchObject({ review_code: "camt_journal_inconsistent_amounts", journal_ids: [602] });
  });
});

describe("a matched duplicate's registration journal (Codex live round 3, finding 8)", () => {
  // Live shape: an incoming 15.00 statement entry already imported as a row
  // read back with type "C" and its bank reference; an old release confirmed it
  // with a journal that CREDITS the statement account (booked as outgoing).
  const DIM = 7;
  const incoming: ParsedCamtEntry = {
    date: "2026-07-19", amount: 15, currency: "EUR", direction: "CRDT", counterparty_name: "Payer OU",
    counterparty_iban: "EE471000001020145685", description: "Arve 15", bank_reference: "LIVE-REF-15",
    duplicate: false, duplicate_transaction_ids: [],
  };
  const row = (status: string): Transaction => ({
    id: 9100, status, accounts_dimensions_id: DIM, type: "C", amount: 15, cl_currencies_id: "EUR", date: incoming.date,
    description: buildCamtDescriptionWithMetadata(incoming.description, incoming), bank_ref_number: "LIVE-REF-15",
    bank_account_no: null, bank_account_name: "Payer OU", ref_number: null, clients_id: 31,
  }) as Transaction;
  const registration = (cash: "D" | "C", amount: number, o: Partial<Journal> = {}) =>
    journal(9200, [p(1020, DIM, cash, amount), p(1210, null, cash === "D" ? "C" : "D", amount)],
      { operation_type: "TRANSACTION", operations_id: 9100, effective_date: incoming.date, ...o });
  const project = (ledger: Transaction[], journals: Journal[], statementEntry = incoming) => computeCamtImportProjection({
    loaded: { entries: [statementEntry], summary: summarizeEntries([statementEntry]), statement_metadata: { iban: "EE000", period: {} } },
    accountsDimensionsId: DIM, dateFrom: undefined, dateTo: undefined, ledgerTransactions: ledger,
    journalCoverage: { journals, accountId: 1020, bankAccounts: [], accountDimensions: [],
      interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
    resolveClient: async () => ({}), reportProgress: async () => {},
  });
  const plainSkip = { duplicate_transaction_ids: [9100], reason: "Existing transaction matched by bank reference" };

  it("a correct journal (debits the statement account 15.00) → plain duplicate skip", async () => {
    const projection = await project([row("CONFIRMED")], [registration("D", 15)]);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toEqual([{ date: incoming.date, amount: 15, bank_reference: "LIVE-REF-15", ...plainSkip }]);
  });

  it.each([
    ["an inverted journal (credits the statement account)", registration("C", 15)],
    ["an amount-off journal (debits 14.00)", registration("D", 14)],
    ["a non-EUR bank posting", journal(9200, [p(1020, DIM, "D", 15, { cl_currencies_id: "USD" }), p(1210, null, "C", 15)],
      { operation_type: "TRANSACTION", operations_id: 9100, effective_date: incoming.date })],
  ])("%s → review camt_duplicate_journal_conflict, never a create", async (_name, wrong) => {
    const projection = await project([row("CONFIRMED")], [wrong]);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toHaveLength(1);
    expect(projection.skipped[0]).toMatchObject({
      duplicate_transaction_ids: [9100], journal_ids: [9200], review_code: "camt_duplicate_journal_conflict",
      movement_identity: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(projection.skipped[0]!.review_note).toMatch(/transaction 9100.*journal 9200 does not book 15 EUR into this bank account/);
  });

  it("a confirmed row with no live registered journal → review (deleted or unregistered journals do not count)", async () => {
    for (const journals of [[], [registration("D", 15, { is_deleted: true })], [registration("D", 15, { registered: false })]]) {
      const projection = await project([row("CONFIRMED")], journals);
      expect(projection.descriptors).toHaveLength(0);
      expect(projection.skipped[0]).toMatchObject({ review_code: "camt_duplicate_journal_conflict", journal_ids: [] });
      expect(projection.skipped[0]!.review_note).toMatch(/transaction 9100 has no registered journal/);
    }
  });

  it("an unknown-status row is checked like a confirmed one (fail closed)", async () => {
    const projection = await project([{ ...row("CONFIRMED"), status: undefined } as unknown as Transaction], []);
    expect(projection.skipped[0]).toMatchObject({ review_code: "camt_duplicate_journal_conflict" });
  });

  it("a PROJECT duplicate has no journal to check → plain duplicate skip", async () => {
    const projection = await project([row("PROJECT")], []);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toEqual([{ date: incoming.date, amount: 15, bank_reference: "LIVE-REF-15", ...plainSkip }]);
  });

  describe("a foreign-currency statement entry is checked for direction only", () => {
    const usd: ParsedCamtEntry = { ...incoming, amount: 100, currency: "USD", bank_reference: "LIVE-REF-USD" };
    const usdRow = { ...row("CONFIRMED"), amount: 100, cl_currencies_id: "USD", bank_ref_number: "LIVE-REF-USD",
      description: buildCamtDescriptionWithMetadata(usd.description, usd) } as Transaction;
    const usdRegistration = (cash: "D" | "C") =>
      journal(9200, [p(1020, DIM, cash, 100, { cl_currencies_id: "USD", base_amount: 90 }),
        p(1210, null, cash === "D" ? "C" : "D", 100, { cl_currencies_id: "USD", base_amount: 90 })],
      { operation_type: "TRANSACTION", operations_id: 9100, effective_date: incoming.date });

    it("a same-direction booking (D bank 100 USD, base 90 EUR) → plain duplicate skip", async () => {
      const projection = await project([usdRow], [usdRegistration("D")], usd);
      expect(projection.descriptors).toHaveLength(0);
      expect(projection.skipped).toEqual([{ date: incoming.date, amount: 100, bank_reference: "LIVE-REF-USD", ...plainSkip }]);
    });

    it("a wrong-direction booking → review camt_duplicate_journal_conflict", async () => {
      const projection = await project([usdRow], [usdRegistration("C")], usd);
      expect(projection.descriptors).toHaveLength(0);
      expect(projection.skipped[0]).toMatchObject({ review_code: "camt_duplicate_journal_conflict", journal_ids: [9200] });
    });

    it("no registration journal → review camt_duplicate_journal_conflict", async () => {
      const projection = await project([usdRow], [], usd);
      expect(projection.skipped[0]).toMatchObject({ review_code: "camt_duplicate_journal_conflict", journal_ids: [] });
    });
  });

  it("the review reaches the plan fingerprint, so a journal change between dry run and execute is caught", async () => {
    const args = camtNormalizedArgs(DIM, undefined, undefined);
    const covered = camtPlanFingerprint(await project([row("CONFIRMED")], [registration("D", 15)]), args);
    const inverted = camtPlanFingerprint(await project([row("CONFIRMED")], [registration("C", 15)]), args);
    expect(inverted).not.toBe(covered);
    expect(camtPlanFingerprint(await project([row("CONFIRMED")], [registration("C", 15)]), args)).toBe(inverted);
  });
});

describe("a row e-arveldaja's own bank import created (camt_native_import_match)", () => {
  // Live shape: the native LHV import stores a plain description, no marker,
  // bank_ref_number null (the API drops it) and type "C" on every row; its
  // registration journal is an operation_type TRANSACTION journal.
  const DIM = 7;
  const outgoing: ParsedCamtEntry = {
    date: "2026-03-11", amount: 42.5, currency: "EUR", direction: "DBIT", counterparty_name: "Näidis Teenus OÜ",
    counterparty_iban: "EE471000001020145685", description: "Arve 2026-17", bank_reference: "STMT-REF-4250",
    duplicate: false, duplicate_transaction_ids: [],
  };
  const native = (o: Partial<Transaction> = {}): Transaction => ({
    id: 9300, status: "CONFIRMED", accounts_dimensions_id: DIM, type: "C", amount: 42.5, cl_currencies_id: "EUR",
    date: outgoing.date, description: "Arve 2026-17", bank_ref_number: null, bank_account_no: null,
    bank_account_name: "  näidis   teenus oü ", ref_number: null, clients_id: 31, is_deleted: false, ...o,
  }) as Transaction;
  const registration = (cash: "D" | "C", amount: number, o: Partial<Journal> = {}) =>
    journal(9400, [p(1020, DIM, cash, amount), p(2310, null, cash === "D" ? "C" : "D", amount)],
      { operation_type: "TRANSACTION", operations_id: 9300, effective_date: outgoing.date, ...o });
  const project = (ledger: Transaction[], journals: Journal[], entries: ParsedCamtEntry[] = [outgoing]) => computeCamtImportProjection({
    loaded: { entries, summary: summarizeEntries(entries), statement_metadata: { iban: "EE000", period: {} } },
    accountsDimensionsId: DIM, dateFrom: undefined, dateTo: undefined, ledgerTransactions: ledger,
    journalCoverage: { journals, accountId: 1020, bankAccounts: [], accountDimensions: [],
      interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
    resolveClient: async () => ({}), reportProgress: async () => {},
  });
  const nativeSkip = {
    date: outgoing.date, amount: 42.5, bank_reference: "STMT-REF-4250", duplicate_transaction_ids: [9300], journal_ids: [9400],
    reason: "Already imported by e-arveldaja's bank import as transaction 9300 (camt_native_import_match)",
    skip_code: "camt_native_import_match",
  };
  // Positive control for every `descriptors` toHaveLength(0) below: with no
  // ledger row and no journal the same statement entry IS projected as a create,
  // so an empty descriptor list means the coverage check withheld it.
  it("with no matching ledger row or journal the entry is projected as a create (positive control)", async () => {
    const projection = await project([], []);
    expect(projection.descriptors).toHaveLength(1);
    expect(projection.skipped).toEqual([]);
  });

  const expectReview = (projection: Awaited<ReturnType<typeof project>>, journalIds = [9400]) => {
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped[0]).toMatchObject({ review_code: "camt_journal_posting_review", journal_ids: journalIds });
    expect(projection.skipped[0]!.skip_code).toBeUndefined();
  };

  it("a unique same-day same-amount entry, exact bank net, same counterparty name → already imported, not review", async () => {
    const projection = await project([native()], [registration("C", 42.5)]);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toEqual([nativeSkip]);
  });

  it("an equal IBAN proves the counterparty even when the names differ", async () => {
    const projection = await project([native({ bank_account_no: "EE47 1000 0010 2014 5685", bank_account_name: "Other Name" })],
      [registration("C", 42.5)]);
    expect(projection.skipped).toEqual([nativeSkip]);
  });

  it("an incoming entry on a debit registration journal → already imported", async () => {
    const incoming = { ...outgoing, direction: "CRDT" as const };
    const projection = await project([native()], [registration("D", 42.5)], [incoming]);
    expect(projection.skipped).toEqual([nativeSkip]);
  });

  it("two same-day same-amount same-direction entries → both stay review", async () => {
    const second = { ...outgoing, bank_reference: "STMT-REF-4251" };
    const projection = await project([native()], [registration("C", 42.5)], [outgoing, second]);
    expect(projection.skipped).toHaveLength(2);
    for (const row of projection.skipped) expect(row).toMatchObject({ review_code: "camt_journal_posting_review" });
  });

  it.each([
    ["the counterparty name differs", [native({ bank_account_name: "Teine Firma OÜ" })], [registration("C", 42.5)], [9400]],
    ["a different legal form is another party", [native({ bank_account_name: "Näidis Teenus AS" })], [registration("C", 42.5)], [9400]],
    ["the transaction has neither name nor IBAN", [native({ bank_account_name: null })], [registration("C", 42.5)], [9400]],
    ["both IBANs present but different", [native({ bank_account_no: "EE382200221020145685" })], [registration("C", 42.5)], [9400]],
    ["the journal's bank net is 1 cent off", [native()], [registration("C", 42.49)], [9400]],
    ["the transaction amount is 1 cent off", [native({ amount: 42.49 })], [registration("C", 42.5)], [9400]],
    ["the transaction is on another date", [native({ date: "2026-03-10" })], [registration("C", 42.5, { effective_date: "2026-03-10" })], [9400]],
    ["the transaction is a PROJECT row", [native({ status: "PROJECT" })], [registration("C", 42.5)], [9400]],
    ["the transaction status is unknown", [native({ status: undefined })], [registration("C", 42.5)], [9400]],
    ["the transaction carries another stored bank reference", [native({ bank_ref_number: "OTHER-REF" })], [registration("C", 42.5)], [9400]],
    ["the journal is a manual ENTRY", [native()], [registration("C", 42.5, { operation_type: "ENTRY" })], [9400]],
    ["the transaction is not on this dimension", [native({ accounts_dimensions_id: 8 })], [registration("C", 42.5)], [9400]],
    ["a second ledger row shares date and amount", [native(), native({ id: 9301, bank_account_name: "Muu" })], [registration("C", 42.5)], [9400]],
  ])("%s → stays review", async (_name, ledger, journals, journalIds) => {
    expectReview(await project(ledger as Transaction[], journals as Journal[]), journalIds as number[]);
  });

  it("an inverted registration journal (debits the bank for an outgoing entry) → direction review, never created or skipped", async () => {
    const projection = await project([native()], [registration("D", 42.5)]);
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped).toHaveLength(1);
    expect(projection.skipped[0]).toMatchObject({
      review_code: "camt_journal_direction_conflict", journal_ids: [9400], movement_identity: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(projection.skipped[0]!.skip_code).toBeUndefined();
    expect(projection.skipped[0]!.review_note).toContain("does not prove that it is the same statement movement");
    expect(projection.skipped[0]!.review_note).toContain("Only if the same movement is proved");
    expect(projection.skipped[0]!.review_note).toContain("after the owner approves");
  });

  it("a distinct incoming payment of the same date and amount stays a suspect, with preservation and inline creation guidance", async () => {
    const projection = await project(
      [native({ bank_account_name: "Different Customer OÜ", bank_account_no: "EE382200221020145685" })],
      [registration("D", 42.5)],
    );
    expect(projection.descriptors).toHaveLength(0);
    expect(projection.skipped[0]).toMatchObject({
      review_code: "camt_journal_direction_conflict", journal_ids: [9400],
      reason: "An existing confirmed transaction's journal has the opposite bank direction; movement identity needs review",
    });
    expect(projection.skipped[0]!.review_note).toContain("Compare the statement reference and counterparty");
    expect(projection.skipped[0]!.review_note).toContain("preserve the existing transaction");
    expect(projection.skipped[0]!.review_note).toContain("offer inline creation of the missing statement row after the owner approves");
    expect(projection.skipped[0]!.review_note).not.toContain("that row is booked wrongly");
  });

  it.each([
    ["a PROJECT row", [native({ status: "PROJECT" })], [registration("D", 42.5)]],
    ["another date", [native({ date: "2026-03-10" })], [registration("D", 42.5, { effective_date: "2026-03-10" })]],
    ["another amount", [native({ amount: 42.49 })], [registration("D", 42.49)]],
    ["a journal debiting another bank amount", [native()], [registration("D", 10)]],
    ["a manual ENTRY journal", [native()], [registration("D", 42.5, { operation_type: "ENTRY" })]],
    // Live 2026-10-26: a same-day, same-amount movement the other way, with its own bank reference.
    ["a row carrying another bank reference", [native({ bank_ref_number: "OTHER-REF" })], [registration("D", 42.5)]],
  ])("an inverted journal of %s is no direction conflict → created", async (_name, ledger, journals) => {
    const projection = await project(ledger as Transaction[], journals as Journal[]);
    expect(projection.skipped).toEqual([]);
    expect(projection.descriptors).toHaveLength(1);
  });

  it("the inverted-journal review reaches the plan fingerprint", async () => {
    const args = camtNormalizedArgs(DIM, undefined, undefined);
    const review = camtPlanFingerprint(await project([native()], [registration("D", 42.5)]), args);
    const create = camtPlanFingerprint(await project([native({ status: "PROJECT" })], [registration("D", 42.5)]), args);
    expect(review).not.toBe(create);
  });

  it("contradictory payment references (entry 202618, row 202617) → stays review", async () => {
    expectReview(await project([native({ ref_number: "202617" })], [registration("C", 42.5)],
      [{ ...outgoing, reference_number: "202618" }]));
  });

  it("equal payment references (after whitespace/case normalisation) → already imported", async () => {
    const projection = await project([native({ ref_number: " rf18 5390 " })], [registration("C", 42.5)],
      [{ ...outgoing, reference_number: "RF185390" }]);
    expect(projection.skipped).toEqual([nativeSkip]);
  });

  it("a row without a payment reference against an entry with one → already imported", async () => {
    const projection = await project([native({ ref_number: null })], [registration("C", 42.5)],
      [{ ...outgoing, reference_number: "202618" }]);
    expect(projection.skipped).toEqual([nativeSkip]);
  });

  it("a journal whose bank legs net to zero (a credit leg the scan hits, plus an offsetting debit) → stays review", async () => {
    const twoLegs = journal(9400, [p(1020, DIM, "C", 42.5), p(1020, DIM, "D", 42.5)],
      { operation_type: "TRANSACTION", operations_id: 9300, effective_date: outgoing.date });
    expectReview(await project([native()], [twoLegs]));
  });

  it("a transaction another entry already matched by bank reference → this entry is not native-matched again", async () => {
    // The row also matches a different-day entry through its stored reference.
    const claimed = native({ bank_ref_number: "STMT-REF-OTHER" });
    const other: ParsedCamtEntry = { ...outgoing, date: "2026-03-12", bank_reference: "STMT-REF-OTHER" };
    const projection = await project([claimed], [registration("C", 42.5)], [outgoing, other]);
    expect(projection.skipped.find(row => row.bank_reference === "STMT-REF-OTHER")).toMatchObject({ duplicate_transaction_ids: [9300] });
    // `skipped.find(...)?.skip_code` alone was undefined whether or not the entry
    // was matched (it is not in skipped at all), so pin where it actually goes:
    // its journal belongs to the claimed row and is excluded from the posting
    // scan, so it is projected as a create carrying the possible-duplicate advisory.
    expect(projection.skipped.find(row => row.bank_reference === "STMT-REF-4250")).toBeUndefined();
    expect(projection.descriptors.map(descriptor => descriptor.entry.bank_reference)).toEqual(["STMT-REF-4250"]);
    expect(projection.descriptors[0]!.possibleDuplicateMatches.map(match => match.id)).toEqual([9300]);
  });

  it("a reference-less transaction another entry matched (e.g. by its description marker) is not matched again", () => {
    const other: ParsedCamtEntry = { ...outgoing, date: "2026-03-12", bank_reference: "STMT-REF-OTHER", duplicate: true, duplicate_transaction_ids: [9300] };
    const context = (entries: ParsedCamtEntry[]) => buildCamtJournalCoverageContext({
      snapshot: { journals: [registration("C", 42.5)], accountId: 1020, bankAccounts: [], accountDimensions: [],
        interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
      dimensionId: DIM, entries, ledgerTransactions: [native()],
    });
    const review = { kind: "review" as const, code: "camt_journal_posting_review" as const, journal_ids: [9400] };
    expect(findCamtNativeImportMatch(outgoing, review, context([outgoing]))).toEqual({ transaction_id: 9300, journal_id: 9400 });
    expect(findCamtNativeImportMatch(outgoing, review, context([outgoing, other]))).toBeUndefined();
  });

  it("a non-EUR entry is never auto-skipped", async () => {
    const usd = { ...outgoing, currency: "USD" };
    const projection = await project([native({ cl_currencies_id: "USD" })], [registration("C", 42.5)], [usd]);
    expect(projection.skipped.some(row => row.skip_code !== undefined)).toBe(false);
  });

  it("the native-match skip reaches the plan fingerprint", async () => {
    const args = camtNormalizedArgs(DIM, undefined, undefined);
    const skipped = camtPlanFingerprint(await project([native()], [registration("C", 42.5)]), args);
    const review = camtPlanFingerprint(await project([native({ bank_account_name: "Teine" })], [registration("C", 42.5)]), args);
    expect(skipped).not.toBe(review);
    expect(camtPlanFingerprint(await project([native()], [registration("C", 42.5)]), args)).toBe(skipped);
  });

  // L1 (live 2026-10-31): three natively imported LHV rows stayed a posting
  // review although their journals book them. Each had a same-day,
  // same-amount movement the OTHER way on the statement (900 in from the
  // broker + 900 out to a loan; 300 / 100 loan repayments in + 300 / 100 out),
  // and the twin check counted the outgoing row as a twin of the incoming one.
  describe("a same-day same-amount movement the other way is no twin (L1)", () => {
    const LIGHTYEAR_DIM = 11;
    const LOAN_DIM = 70;
    const incoming: ParsedCamtEntry = {
      date: "2026-09-14", amount: 900, currency: "EUR", direction: "CRDT", counterparty_name: "Näidis Maakler AS",
      counterparty_iban: "DE89370400440532013000", description: "WL-TEST0001", reference_number: "E2ETESTREF0001",
      bank_reference: "STMT-IN-900", duplicate: false, duplicate_transaction_ids: [],
    };
    const outgoingTwin: ParsedCamtEntry = {
      ...incoming, direction: "DBIT", counterparty_name: "Näidis Laenaja OÜ", counterparty_iban: "EE382200221020145685",
      description: "laen", reference_number: undefined, bank_reference: "STMT-OUT-900",
    };
    const row = (id: number, from: ParsedCamtEntry, o: Partial<Transaction> = {}): Transaction => ({
      id, status: "CONFIRMED", accounts_dimensions_id: DIM, type: "C", amount: from.amount, cl_currencies_id: "EUR",
      date: from.date, description: from.description, bank_ref_number: null, bank_account_no: from.counterparty_iban,
      bank_account_name: from.counterparty_name, ref_number: from.reference_number ?? null, is_deleted: false, ...o,
    }) as Transaction;
    const booked = (id: number, transactionId: number, bank: "D" | "C", other: Posting, o: Partial<Journal> = {}) =>
      journal(id, [p(1020, DIM, bank, 900), other],
        { operation_type: "TRANSACTION", operations_id: transactionId, effective_date: incoming.date, ...o });
    // The 900 shape: the incoming leg is booked as an own-account transfer (C on the broker's bank dimension).
    const inJournal = booked(9500, 9310, "D", p(1020, LIGHTYEAR_DIM, "C", 900));
    const outJournal = booked(9501, 9311, "C", p(1410, LOAN_DIM, "D", 900));

    it("the 900 in / 900 out shape: both rows are recognised as already imported", async () => {
      const projection = await project([row(9310, incoming), row(9311, outgoingTwin)], [inJournal, outJournal], [incoming, outgoingTwin]);
      expect(projection.descriptors).toHaveLength(0);
      expect(projection.skipped.map(item => [item.bank_reference, item.skip_code, item.duplicate_transaction_ids])).toEqual([
        ["STMT-IN-900", "camt_native_import_match", [9310]],
        ["STMT-OUT-900", "camt_native_import_match", [9311]],
      ]);
    });

    it("the loan-repayment shape (no payment reference, D bank / C loan): already imported", async () => {
      const repayment: ParsedCamtEntry = { ...incoming, amount: 300, date: "2026-09-30", reference_number: undefined,
        counterparty_iban: "EE471000001020145685", counterparty_name: "Näidis Laenaja OÜ", description: "laen tagasi", bank_reference: "STMT-IN-300" };
      const payout: ParsedCamtEntry = { ...repayment, direction: "DBIT", counterparty_iban: "DE89370400440532013000",
        counterparty_name: "Näidis Maakler AS", description: "LY-TEST", bank_reference: "STMT-OUT-300" };
      const repaymentJournal = journal(9502, [p(1020, DIM, "D", 300), p(1410, LOAN_DIM, "C", 300)],
        { operation_type: "TRANSACTION", operations_id: 9312, effective_date: repayment.date });
      const payoutJournal = journal(9503, [p(1020, DIM, "C", 300), p(1020, LIGHTYEAR_DIM, "D", 300)],
        { operation_type: "TRANSACTION", operations_id: 9313, effective_date: repayment.date });
      const projection = await project([row(9312, repayment), row(9313, payout)], [repaymentJournal, payoutJournal], [repayment, payout]);
      expect(projection.skipped.map(item => item.skip_code)).toEqual(["camt_native_import_match", "camt_native_import_match"]);
    });

    it("an opposite row with a checksum-verified outgoing CAMT marker and no journal yet is no twin", async () => {
      const signedOut = withSignedCamtMarker(row(9311, outgoingTwin, { status: "PROJECT" }), "DBIT");
      const projection = await project([row(9310, incoming), signedOut], [inJournal], [incoming]);
      expect(projection.skipped).toEqual([expect.objectContaining({ bank_reference: "STMT-IN-900", skip_code: "camt_native_import_match" })]);
    });

    it("a same-direction PROJECT twin with a corrupted opposite CAMT marker still counts as a twin → review", async () => {
      const signed = withSignedCamtMarker(row(9311, incoming, { status: "PROJECT", bank_account_name: "Muu" }), "DBIT");
      // Flip one hex digit of the signature: the marker no longer verifies.
      const corrupted = { ...signed, description: signed.description!.replace(/((?:sig|s)=)([0-9a-f])/, (_m, key: string, first: string) => `${key}${first === "0" ? "1" : "0"}`) };
      expect(corrupted.description).not.toBe(signed.description);
      const projection = await project([row(9310, incoming), corrupted], [inJournal], [incoming]);
      expect(projection.skipped.find(item => item.bank_reference === "STMT-IN-900")).toMatchObject({ review_code: "camt_journal_posting_review" });
      expect(projection.skipped.some(item => item.skip_code === "camt_native_import_match")).toBe(false);
    });

    it.each([
      ["has no registration journal and no marker", [row(9311, outgoingTwin, { status: "PROJECT" })], [inJournal]],
      ["has a draft (unregistered) journal only", [row(9311, outgoingTwin)], [inJournal, { ...outJournal, registered: false }]],
      ["is booked in the SAME direction", [row(9311, outgoingTwin)], [inJournal, booked(9501, 9311, "D", p(1410, LOAN_DIM, "C", 900))]],
      ["has two registration journals", [row(9311, outgoingTwin)], [inJournal, outJournal, { ...outJournal, id: 9504 }]],
      ["carries a signed INCOMING marker", [row(9311, outgoingTwin, { description: "WISE:TEST-2 [source_direction=IN]" })], [inJournal, outJournal]],
      ["carries only an unverified (Wise) outgoing marker", [row(9311, outgoingTwin, { status: "PROJECT", description: "WISE:TEST-1 laen [source_direction=OUT]" })], [inJournal]],
    ])("a same-day same-amount row that %s still counts as a twin → review", async (_name, twins, journals) => {
      const projection = await project([row(9310, incoming), ...twins as Transaction[]], journals as Journal[], [incoming]);
      expect(projection.skipped.find(item => item.bank_reference === "STMT-IN-900")).toMatchObject({ review_code: "camt_journal_posting_review" });
      expect(projection.skipped.some(item => item.skip_code === "camt_native_import_match")).toBe(false);
    });

    it("two same-direction ledger rows plus an opposite one → still review (the true twin hold stays)", async () => {
      const ledger = [row(9310, incoming), row(9314, incoming, { bank_account_name: "Muu" }), row(9311, outgoingTwin)];
      const projection = await project(ledger, [inJournal, outJournal], [incoming]);
      expect(projection.skipped[0]).toMatchObject({ review_code: "camt_journal_posting_review" });
    });
  });
});
