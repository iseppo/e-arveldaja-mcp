import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { assertBoundaryReached, type BoundaryProbe, type BoundaryReach } from "../__fixtures__/boundary-mutation.js";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, createWorld, LHV_A, LHV_B, type Leg } from "../__fixtures__/bank-scenario-world.js";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { findDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import { fxInvoiceDateProblem } from "../banking/reconciliation/fx-settlement.js";
import { BookingGuard, interAccountLaneBDates } from "../booking-guard.js";
import { camtMovementIdentity } from "../camt/duplicate-identity.js";
import { buildCamtJournalCoverageContext, classifyCamtJournalCoverage, interAccountCoverageIsExclusive } from "../camt/journal-coverage.js";
import { applyTransferLegAcknowledgements, CAMT_JOURNAL_TRANSFER_LEG_REVIEW } from "../camt/projection.js";
import type { CamtSkippedRow, ParsedCamtEntry } from "../camt/types.js";
import { businessDaysApart } from "../date-utils.js";
import { matchesPurchaseAmountDate } from "../documents/duplicate-evidence.js";
import { EVIDENCE_POLICIES, type EvidencePolicyName } from "../ledger-evidence/windows.js";
import { crossSourceDistributionHolds, crossSourceTradeCheck } from "../lightyear/cross-source.js";
import { findOwnRefDateMismatches, indexJournalsByDay } from "../lightyear/journal-matching.js";
import type { TradeCommand } from "../lightyear/trade-projection.js";
import { parseMcpResponse } from "../mcp-json.js";
import { findAttachedInvoice, newAttachmentCheckBudget } from "../receipts/already-booked.js";
import { receiptAttachmentDigestStore, sha256OfBase64 } from "../receipts/attachment-digest-store.js";
import { companyPaidTicketDecision } from "../receipts/company-paid-ticket.js";
import { ownerPurchaseHold } from "../receipts/owner-booking.js";
import { registerAnalyzeUnconfirmedTools } from "../tools/analyze-unconfirmed.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { registerTransactionTools } from "../tools/crud/transactions.js";
import type { AccountDimension, BankAccount, Client, Journal, Posting, PurchaseInvoice, Transaction } from "../types/api.js";
import { decideWiseInvoiceFixes } from "../wise/invoice-decisions.js";
import { preflightWiseCsv } from "../wise/preflight.js";
import { buildWiseSideJournalIndex, wiseLegEvidence } from "../wise/projection.js";

// Evidence-checks plan S8: module-level boundary probes for the policies the
// bank gap sweep cannot reach (BOUNDARY_REGISTRY in __fixtures__/boundary-
// mutation.ts). Each policy is moved one unit wider and one unit narrower
// through assertBoundaryReached: some probe's decision must change, and the
// moved run must read the policy's export. Each probe returns the decision
// only (a code, an id list, a boolean), never prose that merely quotes the
// window. Also here: the proof of the one exemption (transfer_leg_calendar_bound).

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const windows = vi.hoisted(() => ({ overrides: new Map<string, number>(), reads: new Set<string>() }));
vi.mock("../ledger-evidence/windows.js", async importOriginal =>
  (await import("../__fixtures__/boundary-mutation.js")).trackedWindows(await importOriginal(), windows));

const reached = (policy: EvidencePolicyName, probes: readonly BoundaryProbe[]): Promise<BoundaryReach> =>
  assertBoundaryReached(EVIDENCE_POLICIES, windows, policy, probes);
/** A probe at `at` units from the reference, built for one direction of the move. */
const at = <T>(direction: "widen" | "narrow", id: string, run: () => T | Promise<T>): BoundaryProbe<T> => ({ id, direction, run });
const both = (reach: BoundaryReach) => {
  expect(reach.widened.to).toBeGreaterThan(reach.value);
  expect(reach.narrowed === "floor" ? reach.value : reach.narrowed.to).toBeLessThanOrEqual(reach.value);
};

// --- CAMT journal coverage (fixtures as in camt/journal-coverage.test.ts) ---
const LHV = 7;
const WISE = 8;
const LOAN = 70;
const WISE_IBAN = "BE08905767222113";
const camtBankAccounts = [
  { accounts_dimensions_id: LHV, account_name_est: "LHV", account_no: "EE637700771011212909", iban_code: "EE637700771011212909" },
  { accounts_dimensions_id: WISE, account_name_est: "Wise", account_no: WISE_IBAN, iban_code: WISE_IBAN },
] as BankAccount[];
const camtDimensions = [
  { id: LHV, accounts_id: 1020, title_est: "LHV", is_deleted: false },
  { id: WISE, accounts_id: 1020, title_est: "Wise", is_deleted: false },
  { id: LOAN, accounts_id: 1410, title_est: "Loan", is_deleted: false },
] as AccountDimension[];
const CAMT_DATE = "2026-09-24";
const camtEntry = (o: Partial<ParsedCamtEntry> & Pick<ParsedCamtEntry, "amount" | "direction">): ParsedCamtEntry =>
  ({ date: CAMT_DATE, currency: "EUR", duplicate: false, duplicate_transaction_ids: [], ...o });
const p = (accounts_id: number, accounts_dimensions_id: number | null, type: "D" | "C", amount: number): Posting =>
  ({ accounts_id, accounts_dimensions_id, type, amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false });
const camtJournal = (id: number, postings: Posting[], o: Partial<Journal> = {}): Journal =>
  ({ id, effective_date: CAMT_DATE, registered: true, is_deleted: false, operation_type: "ENTRY", document_number: null, postings, ...o });
const coverageContext = (journals: Journal[], entries: ParsedCamtEntry[]) => buildCamtJournalCoverageContext({
  snapshot: {
    journals, accountId: 1020, bankAccounts: camtBankAccounts, accountDimensions: camtDimensions,
    interAccountResolver: (snapshot, own) => BookingGuard.fromSnapshot({} as never, snapshot, own),
  },
  dimensionId: LHV,
  entries,
  ledgerTransactions: [],
});

describe("S8 module-level boundary probes", () => {
  it("camt_identity_marker: a journal carrying the row's own bank reference is identity only within ±3 days", async () => {
    // A loan payment's own reference on a journal `gap` days after the row.
    const identity = (gap: number) => () => {
      const journal = camtJournal(601, [p(1410, LOAN, "D", 10500), p(1020, LHV, "C", 10500)],
        { document_number: "BANK:REF-LOAN-1", effective_date: addDays(CAMT_DATE, gap) });
      const entry = camtEntry({ amount: 10500, direction: "DBIT", bank_reference: "REF-LOAN-1" });
      const coverage = classifyCamtJournalCoverage(entry, coverageContext([journal], [entry]));
      return coverage.kind === "review" ? `review ${coverage.code}` : coverage.kind;
    };
    expect(identity(3)()).toBe("identity");
    expect(identity(4)()).toBe("review camt_journal_identity_stale");
    both(await reached("camt_identity_marker", [at("widen", "journal +4", identity(4)), at("narrow", "journal +3", identity(3))]));
  });

  it("camt_own_transfer_settlement: a same-amount entry within ±3 days keeps the Wise transfer journal from being exclusive", async () => {
    // A Wise → LHV transfer row and its registered transfer journal (same day),
    // and an unrelated same-amount, same-direction entry `gap` days later.
    const exclusive = (gap: number) => () => {
      const journal = camtJournal(701, [p(1020, LHV, "D", 15), p(1020, WISE, "C", 15)],
        { operation_type: "TRANSACTION", operations_id: 9800, effective_date: "2026-01-23" });
      const transfer = camtEntry({ amount: 15, direction: "CRDT", counterparty_iban: WISE_IBAN, bank_reference: "LHV-IN-1", date: "2026-01-23" });
      const other = camtEntry({ amount: 15, direction: "CRDT", bank_reference: "LHV-IN-2", date: addDays("2026-01-23", gap) });
      return interAccountCoverageIsExclusive(transfer, 701, coverageContext([journal], [transfer, other]), { from: "2026-01-01", to: "2026-12-31" });
    };
    expect(exclusive(3)()).toBe(false);
    expect(exclusive(4)()).toBe(true);
    both(await reached("camt_own_transfer_settlement", [at("widen", "other entry +4", exclusive(4)), at("narrow", "other entry +3", exclusive(3))]));
  });

  it("transfer_leg_ack_filter_neighbour: a filtered-out same-amount entry within 14 days refuses the acknowledgement", async () => {
    const ackEntry = (o: Partial<ParsedCamtEntry> = {}): ParsedCamtEntry =>
      ({ date: "2026-01-26", amount: 500, direction: "CRDT", currency: "EUR", bank_reference: "REF1", duplicate: false, duplicate_transaction_ids: [], ...o });
    const acknowledged = (gap: number) => () => {
      const held = ackEntry();
      const skipped: CamtSkippedRow[] = [{
        date: held.date, amount: held.amount, duplicate_transaction_ids: [], journal_ids: [701], reason: "held",
        review_code: CAMT_JOURNAL_TRANSFER_LEG_REVIEW, review_note: "held", movement_identity: camtMovementIdentity(held),
      }];
      applyTransferLegAcknowledgements(skipped, [held], [ackEntry({ bank_reference: "REF2", date: addDays(held.date, gap) })],
        [{ movement_identity: camtMovementIdentity(held), journal_id: 701 }]);
      return skipped[0]!.transfer_leg_acknowledgement?.refused ?? skipped[0]!.skip_code;
    };
    expect(acknowledged(14)()).toBe("transfer_leg_ack_date_filter_neighbour");
    expect(acknowledged(15)()).toBe("camt_transfer_leg_acknowledged");
    both(await reached("transfer_leg_ack_filter_neighbour", [at("widen", "neighbour +15", acknowledged(15)), at("narrow", "neighbour +14", acknowledged(14))]));
  });

  it("bank_posting_amount_tolerance: a bank posting within EUR 0.01 of the row is a duplicate suspect", async () => {
    const suspects = (amount: number) => () => findDuplicatePostingsInJournals(
      [{ id: 1, effective_date: "2024-06-15", registered: true, is_deleted: false, postings: [{ accounts_id: 1020, type: "C", amount, accounts_dimensions_id: 5001, is_deleted: false }] } as Journal],
      { accountId: 1020, dimensionId: 5001, amount: 100, direction: "C", date: "2024-06-15" },
    ).map(suspect => suspect.journal_id);
    expect(suspects(100.01)()).toEqual([1]);
    expect(suspects(100.02)()).toEqual([]);
    both(await reached("bank_posting_amount_tolerance", [at("widen", "posting 100.02", suspects(100.02)), at("narrow", "posting 100.01", suspects(100.01))]));
  });

  it("wise_side_journal: a Wise-side journal within ±1 day of the leg is certain evidence", async () => {
    const WISE_DIM = 8;
    const evidence = (gap: number) => () => wiseLegEvidence(
      buildWiseSideJournalIndex([{ id: 9, registered: true, is_deleted: false, effective_date: addDays("2026-01-23", gap),
        postings: [{ accounts_id: 1020, accounts_dimensions_id: WISE_DIM, type: "D", amount: 45, base_amount: 45, cl_currencies_id: "EUR", is_deleted: false }] } as Journal], WISE_DIM),
      { date: "2026-01-23", direction: "IN", currency: "EUR", amounts: [45] },
      () => false,
    );
    expect(evidence(1)()).toEqual({ certain: [9], uncertain: [] });
    expect(evidence(2)()).toEqual({ certain: [], uncertain: [] });
    both(await reached("wise_side_journal", [at("widen", "journal +2", evidence(2)), at("narrow", "journal +1", evidence(1))]));
  });

  it("wise_invoice_payment: an unpaid invoice of the payee within ±5 days of a Wise payment is a fix candidate", async () => {
    const HEADER = `ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note`;
    const preflight = preflightWiseCsv(`${HEADER}\nCARD_TRANSACTION-9001,COMPLETED,OUT,"2026-07-05 10:00:00","2026-07-05 10:00:01",0.00,EUR,,,"Test OÜ",8.00,EUR,"Hoster",8.00,EUR,1.0000000000000000,,,"Test Person","Software",\n`);
    if (!preflight.ok) throw new Error(JSON.stringify(preflight.rejected_fields));
    const fixes = (gap: number) => () => decideWiseInvoiceFixes(preflight.rows, [{
      id: 1, number: "A", client_name: "Hoster", create_date: addDays("2026-07-05", gap), status: "CONFIRMED", payment_status: "UNPAID",
      cl_currencies_id: "EUR", gross_price: 8.05,
    } as PurchaseInvoice]).fixes.map(fix => fix.invoice_id);
    expect(fixes(5)()).toEqual([1]);
    expect(fixes(6)()).toEqual([]);
    both(await reached("wise_invoice_payment", [at("widen", "invoice +6", fixes(6)), at("narrow", "invoice +5", fixes(5))]));
  });

  it("purchase_prepayment: a purchase invoice may be dated up to 5 days after the payment", async () => {
    const problem = (gap: number) => () => fxInvoiceDateProblem(addDays("2026-12-03", gap), "2026-12-03") === undefined ? "accepted" : "review";
    expect(problem(5)()).toBe("accepted");
    expect(problem(6)()).toBe("review");
    both(await reached("purchase_prepayment", [at("widen", "invoice 6 days after", problem(6)), at("narrow", "invoice 5 days after", problem(5))]));
  });

  it("purchase_invoice_same_amount: a same-amount purchase invoice within ±7 days is a duplicate candidate", async () => {
    const match = (gap: number) => () => matchesPurchaseAmountDate(-20, addDays("2026-03-10", gap), -20, "2026-03-10");
    expect(match(7)()).toBe(true);
    expect(match(8)()).toBe(false);
    both(await reached("purchase_invoice_same_amount", [at("widen", "invoice +8", match(8)), at("narrow", "invoice +7", match(7))]));
  });

  it("purchase_invoice_same_amount_gross: gross within EUR 0.02 is the same amount", async () => {
    const match = (gross: number) => () => matchesPurchaseAmountDate(gross, undefined, 1);
    expect(match(1.02)()).toBe(true);
    expect(match(1.03)()).toBe(false);
    both(await reached("purchase_invoice_same_amount_gross", [at("widen", "gross 1.03", match(1.03)), at("narrow", "gross 1.02", match(1.02))]));
  });

  // GROSS-FLOAT (S8 finding, fixed 2026-12-16 on the owner's decision): the
  // tolerance is decided in integer cents, so an exact EUR 0.02 difference is
  // the same amount for every pair of amounts. Before, the raw float difference
  // decided: 20.02 vs 20 matched but 1.02 vs 1 (0.020000000000000018) did not.
  const GROSS_CASES: Array<[number, number, boolean]> = Array.from({ length: 2000 }, (_, i) => i * 0.37)
    .flatMap(base => [[base + 0.02, base, true], [base, base + 0.02, true], [base - 0.02, base, true], [base + 0.03, base, false], [base, base - 0.03, false]] as Array<[number, number, boolean]>);
  const toCentsGross = (value: number) => Math.round(value * 100);
  it("GROSS-FLOAT: an exact EUR 0.02 difference is the same amount for every base, EUR 0.03 never is", () => {
    expect(matchesPurchaseAmountDate(1.02, undefined, 1)).toBe(true);
    expect(matchesPurchaseAmountDate(20.02, undefined, 20)).toBe(true);
    expect(matchesPurchaseAmountDate(1.03, undefined, 1)).toBe(false);
    expect(matchesPurchaseAmountDate(20.03, undefined, 20)).toBe(false);
    // Inputs are whole cents (as the ledger stores them); a base drawn as i × 0.37 carries float noise.
    const exact = GROSS_CASES.filter(([gross, candidate, same]) => Math.abs(toCentsGross(gross) - toCentsGross(candidate)) === (same ? 2 : 3));
    expect(exact.length).toBe(GROSS_CASES.length);
    expect(exact.filter(([gross, candidate, same]) => matchesPurchaseAmountDate(gross, undefined, candidate) !== same)).toEqual([]);
  });

  it("GROSS-FLOAT: the cases kill a comparison that falls back to floats", () => {
    // The mutant: the comparison before the fix.
    const floatCompare = (gross: number, candidate: number) => Math.abs(gross - candidate) <= EVIDENCE_POLICIES.purchase_invoice_same_amount_gross.value;
    const killedBy = GROSS_CASES.filter(([gross, candidate, same]) => floatCompare(gross, candidate) !== same);
    expect(killedBy.length).toBeGreaterThan(0);
    expect(floatCompare(1.02, 1)).toBe(false);
  });

  // --- Lightyear (fixtures as in lightyear/cross-source.test.ts and journal-matching.test.ts) ---
  const command = (reference: string, date: string, title: string, brokerCents: number) => ({
    reference, date, title, ticker: "SAP", tradeType: "Buy",
    postings: [{ accounts_id: 1120, type: "C", amount: brokerCents / 100 }, { accounts_id: 1550, type: "D", amount: brokerCents / 100 }],
  }) as unknown as TradeCommand;
  const unusedApi = { journals: { get: vi.fn(async () => { throw new Error("unused"); }) } } as unknown as ApiContext;
  const csvJournal = (id: number, date: string, title: string, brokerCents: number, number = `LY:OR-CSV${id}`): Journal => ({
    id, document_number: number, effective_date: date, title,
    postings: [{ accounts_id: 1120, type: brokerCents < 0 ? "C" : "D", amount: Math.abs(brokerCents) / 100 }, { accounts_id: 1550, type: brokerCents < 0 ? "D" : "C", amount: Math.abs(brokerCents) / 100 }] });

  it("lightyear_legacy_distribution: an own reference on a journal ±1 day away is found", async () => {
    const found = (gap: number) => () => [...findOwnRefDateMismatches(
      indexJournalsByDay([{ id: 504, document_number: "OR-ABC123", effective_date: "2026-11-13", is_deleted: false, registered: true, postings: [] } as Journal]),
      [{ reference: "OR-ABC123", date: addDays("2026-11-13", -gap) }], row => row.reference, () => true, new Set<number>(),
    ).entries()];
    expect(found(1)()).toEqual([["OR-ABC123", [504]]]);
    expect(found(2)()).toEqual([]);
    both(await reached("lightyear_legacy_distribution", [at("widen", "journal 2 days off", found(2)), at("narrow", "journal 1 day off", found(1))]));
  });

  it("lightyear_cross_source_trade: an other-source trade journal ±1 day away holds the trade", async () => {
    const held = (gap: number) => async () => {
      const outcome = await crossSourceTradeCheck({ api: unusedApi, target: { broker_account: 1120 },
        commands: [command("OR-MCP-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)],
        journals: [csvJournal(3, addDays("2026-03-10", gap), "SAP purchase", -10100)] });
      return { holds: [...outcome.holds.keys()], duplicates: [...outcome.duplicates.keys()] };
    };
    expect(await held(1)()).toEqual({ holds: ["OR-MCP-A"], duplicates: [] });
    expect(await held(2)()).toEqual({ holds: [], duplicates: [] });
    both(await reached("lightyear_cross_source_trade", [at("widen", "journal +2", held(2)), at("narrow", "journal +1", held(1))]));
  });

  it("lightyear_cross_source_income_month: the income month is padded by 1 day on each side", async () => {
    const held = (date: string) => async () => [...(await crossSourceDistributionHolds({ api: unusedApi, target: { broker_account: 1120 },
      rows: [{ row_index: 0, reference: "IN-MCP-ABC", date: "2026-03-20", net_eur: 8.5, bookable: true, type: "Dividend", ticker: "SAP", isin: "DE0007164600" }],
      journals: [csvJournal(11, date, "Lightyear tulu: AMD (US0079031078)", 850, "LY:IN-CSV11")] })).entries()];
    expect(await held("2026-02-28")()).toEqual([[0, [11]]]);
    expect(await held("2026-02-27")()).toEqual([]);
    expect(await held("2026-04-01")()).toEqual([[0, [11]]]);
    expect(await held("2026-04-02")()).toEqual([]);
    both(await reached("lightyear_cross_source_income_month", [
      at("widen", "income 2 days before the month", held("2026-02-27")), at("widen", "income 2 days after the month", held("2026-04-02")),
      at("narrow", "income 1 day before the month", held("2026-02-28")), at("narrow", "income 1 day after the month", held("2026-04-01")),
    ]));
  });

  // --- Tools on the scenario fake ledger ---
  const TEXT = "Oma kontode vaheline ülekanne";
  const payloadOf = (response: { content: Array<{ text: string }> }) => parseMcpResponse(response.content[0]!.text);
  /** A world with one PROJECT row (a CAMT import) on LHV A paying `payee`, and a hand-booked journal of it (to LHV B, or an expense) `gap` days later. */
  async function draftBesideJournal(gap: number, payee: "own" | "supplier" = "own", amount = 120) {
    const world = createWorld([LHV_A, LHV_B]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const leg: Leg = { id: 1, bank: LHV_A, date: "2026-03-20", amount: -amount, text: payee === "own" ? TEXT : "Arve 77",
      counterparty: payee === "own" ? { name: "Test OÜ", iban: LHV_B.iban } : { name: "Acme OÜ", iban: "EE382200221020145685" } };
    // A ScenarioRun only to import the statement through the real CAMT tool; nothing here is checked by it.
    await new ScenarioRun(world, `draft beside journal +${gap}`).importStatement(LHV_A, [leg], { from: leg.date, to: leg.date });
    const draft = world.ledger.liveTransactions().find(row => row.status === "PROJECT");
    if (!draft) throw new Error("the CAMT import created no draft");
    const journal = world.ledger.seedManualJournal({ date: addDays(leg.date, gap), postings: [
      payee === "own" ? { accounts_id: 1020, accounts_dimensions_id: LHV_B.dimensionId, type: "D", amount } : { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount },
      { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount },
    ] });
    // The journal is entered outside the API (by hand in e-arveldaja): drop the lists the import cached.
    world.ledger.api.journals.invalidateListCache();
    world.ledger.api.transactions.invalidateListCache();
    return { world, draft, journal };
  }

  it("confirm_transaction_lane_b_gap: confirm_transaction finds an inter-account journal within ±1 day (block_on_duplicate)", async () => {
    const lanes = (gap: number) => async () => {
      const { world, draft, journal } = await draftBesideJournal(gap);
      const server = createMockToolServer();
      registerTransactionTools(server, world.ledger.api, createTestRuntimeSafetyContext());
      const response = await getRegisteredToolHandler(server, "confirm_transaction")({ id: draft.id, block_on_duplicate: true,
        distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: LHV_B.dimensionId, amount: 120 }] });
      const payload = payloadOf(response) as { existing_inter_account_journal_ids?: number[] };
      return (payload.existing_inter_account_journal_ids ?? []).map(id => id === journal ? "the hand-booked journal" : id);
    };
    expect(await lanes(1)()).toEqual(["the hand-booked journal"]);
    expect(await lanes(2)()).toEqual([]);
    both(await reached("confirm_transaction_lane_b_gap", [at("widen", "journal +2", lanes(2)), at("narrow", "journal +1", lanes(1))]));
  });

  it("unconfirmed_duplicate: analyze_unconfirmed_transactions flags a bank-side journal within ±1 day of a payment as a likely duplicate", async () => {
    const suggestion = (gap: number) => async () => {
      const { world, journal } = await draftBesideJournal(gap, "supplier");
      const server = createMockToolServer();
      registerAnalyzeUnconfirmedTools(server, world.ledger.api);
      const payload = payloadOf(await getRegisteredToolHandler(server, "analyze_unconfirmed_transactions")({})) as
        { suggestions: Array<{ suggested_action: string; duplicate_journal_id?: number }> };
      return payload.suggestions.map(row => `${row.suggested_action}${row.duplicate_journal_id === journal ? " of the hand-booked journal" : ""}`);
    };
    const one = await suggestion(1)();
    const two = await suggestion(2)();
    expect(one).not.toEqual(two);
    expect(one.join()).toContain("of the hand-booked journal");
    both(await reached("unconfirmed_duplicate", [at("widen", "journal +2", suggestion(2)), at("narrow", "journal +1", suggestion(1))]));
  });

  it("reconcile_max_date_gap_cap: reconcile_inter_account_transfers accepts max_date_gap 31 and refuses 32", async () => {
    const gap = (value: number) => async () => {
      const world = createWorld([LHV_A, LHV_B]);
      try {
        await world.recon({ max_date_gap: value });
        return "accepted";
      } catch (error) {
        return `refused: ${String(error)}`.includes("max_date_gap must be an integer between 0 and") ? "refused" : `threw ${String(error)}`;
      }
    };
    expect(await gap(31)()).toBe("accepted");
    expect(await gap(32)()).toBe("refused");
    expect(await gap(-1)()).toBe("refused");
    both(await reached("reconcile_max_date_gap_cap", [at("widen", "max_date_gap 32", gap(32)), at("narrow", "max_date_gap 31", gap(31))]));
  });

  it("the registered max_date_gap input schema of both reconcile tools accepts 31 and refuses 32", () => {
    const server = createMockToolServer();
    registerBankReconciliationTools(server, createWorld([LHV_A, LHV_B]).ledger.api, createTestRuntimeSafetyContext());
    const calls = (server.registerTool as unknown as { mock: { calls: Array<[string, { inputSchema?: Record<string, z.ZodTypeAny> }]> } }).mock.calls;
    const withGap = calls.filter(([, options]) => options.inputSchema?.max_date_gap !== undefined);
    expect(withGap.map(([name]) => name).sort()).toEqual(["reconcile_bank_transactions", "reconcile_inter_account_transfers"]);
    for (const [name, options] of withGap) {
      const gap = options.inputSchema!.max_date_gap!;
      expect(gap.safeParse(31).success, name).toBe(true);
      expect(gap.safeParse(32).success, name).toBe(false);
      expect(gap.safeParse(0).success, name).toBe(true);
      expect(gap.safeParse(-1).success, name).toBe(false);
    }
  });

  // --- Receipts (a fresh rules dir per run: the attachment digest store lives there) ---
  const RECEIPT = Buffer.from("%PDF receipt").toString("base64");
  const OTHER = Buffer.from("%PDF other").toString("base64");
  async function withRulesDir<T>(body: () => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "s8-receipts-"));
    const previous = process.env.EARVELDAJA_RULES_DIR;
    process.env.EARVELDAJA_RULES_DIR = dir;
    receiptAttachmentDigestStore.reset();
    try {
      return await body();
    } finally {
      if (previous === undefined) delete process.env.EARVELDAJA_RULES_DIR;
      else process.env.EARVELDAJA_RULES_DIR = previous;
      receiptAttachmentDigestStore.reset();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const purchase = (id: number, gross: number, create_date: string) =>
    ({ id, number: `N-${id}`, clients_id: 7, client_name: "Supplier", status: "CONFIRMED", gross_price: gross, base_document_files_id: 9000 + id, create_date }) as PurchaseInvoice;
  const invoicesApi = (invoices: PurchaseInvoice[], attachedId: number) => ({ purchaseInvoices: {
    invalidateListCache: () => {}, listAll: async () => invoices,
    get: async (id: number) => invoices.find(invoice => invoice.id === id),
    getDocument: async (id: number) => ({ contents: id === attachedId ? RECEIPT : OTHER }),
  } }) as unknown as ApiContext;

  it("receipt_same_gross: the backfill hashes same-gross purchase invoices dated within ±7 days of the receipt", async () => {
    const attached = (gap: number) => () => withRulesDir(async () => {
      const invoice = purchase(5, 124, addDays("2026-03-10", gap));
      const hit = await findAttachedInvoice(invoicesApi([invoice], 5), [invoice], sha256OfBase64(RECEIPT), undefined,
        { backfill: true, budget: newAttachmentCheckBudget(), grossAndDate: { gross: 124, date: "2026-03-10" } });
      return hit.kind === "attached" ? hit.invoice.invoice_id : null;
    });
    expect(await attached(7)()).toBe(5);
    expect(await attached(8)()).toBeNull();
    both(await reached("receipt_same_gross", [at("widen", "invoice +8", attached(8)), at("narrow", "invoice +7", attached(7))]));
  });

  it("receipt_company_payment: a company payment dated within ±7 days of a payerless ticket proves the company paid it", async () => {
    const paid = (gap: number) => () => companyPaidTicketDecision({
      supplier: { id: 7, name: "Näidis Buss AS" } as Client,
      purchaseInvoices: [{ id: 2, clients_id: 7, status: "CONFIRMED" }] as PurchaseInvoice[],
      bankTransactions: [{ id: 41, status: "PROJECT", amount: 14.4, cl_currencies_id: "EUR", date: addDays("2026-12-01", gap),
        bank_account_name: "Näidis Buss", description: "[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" } as Transaction],
      consumedTransactionIds: new Set(), gross: 14.4, currency: "EUR", date: "2026-12-01",
    }).kind;
    expect(paid(-7)()).toBe("company_paid");
    expect(paid(8)()).toBe("no_evidence");
    both(await reached("receipt_company_payment", [at("widen", "payment +8", paid(8)), at("narrow", "payment -7", paid(-7))]));
  });

  // The window only orders the candidates (a likely match first); every
  // attached invoice is still checked up to MAX_ATTACHMENT_CHECKS (20). With
  // 20 other attached invoices the order decides whether the matching one is
  // read before the cap: the probe needs 21.
  it("receipt_attachment_priority: a same-amount invoice within 7 days of the receipt is checked first", async () => {
    const hold = (gap: number) => () => withRulesDir(async () => {
      const invoices = [...Array.from({ length: 20 }, (_, i) => purchase(i + 1, 999, "2026-03-01")), purchase(21, 124, addDays("2026-06-10", gap))];
      const result = await ownerPurchaseHold(invoicesApi(invoices, 21), sha256OfBase64(RECEIPT), { document_number: null, total: 124, journal_date: "2026-06-10" });
      return result?.code ?? null;
    });
    expect(await hold(7)()).toBe("owner_receipt_already_attached");
    expect(await hold(8)()).toBe("owner_purchase_check_unavailable");
    both(await reached("receipt_attachment_priority", [at("widen", "invoice +8", hold(8)), at("narrow", "invoice +7", hold(7))]));
  });

  // --- The exemption: transfer_leg_calendar_bound ---
  // The Lane B transfer-leg window takes dates beyond maxGapDays up to the
  // calendar bound, but only those within WIDE_PAIR_MAX_BUSINESS_DAYS (2)
  // business days. Over every start date of two years the farthest calendar
  // distance within 2 business days is 4 (Thu → Mon, Fri → Tue); the bound (7)
  // decides nothing until it drops below that. Moving it anywhere in 4..14
  // leaves every date window unchanged; moving it to 3 drops the 4-day dates.
  it("transfer_leg_calendar_bound is dominated by the business-day rule", () => {
    const starts = Array.from({ length: 731 }, (_, i) => addDays("2025-01-01", i));
    const dominating = Math.max(...starts.flatMap(start => Array.from({ length: 15 }, (_, gap) => gap)
      .filter(gap => businessDaysApart(start, addDays(start, gap)) <= EVIDENCE_POLICIES.transfer_leg_business_days.value)));
    expect(dominating).toBe(4);
    expect(EVIDENCE_POLICIES.transfer_leg_calendar_bound.value).toBeGreaterThanOrEqual(dominating);
    const windowsAt = (bound: number | undefined) => {
      if (bound === undefined) windows.overrides.delete("TRANSFER_LEG_WINDOW_CALENDAR_DAYS");
      else windows.overrides.set("TRANSFER_LEG_WINDOW_CALENDAR_DAYS", bound);
      windows.reads.clear();
      try {
        const all = starts.flatMap(date => [0, 1].map(maxGapDays =>
          interAccountLaneBDates(new Map(), { sourceDim: 1, targetDim: 2, amount: 50, date, maxGapDays, transferLegWindow: true })));
        expect(windows.reads.has("TRANSFER_LEG_WINDOW_CALENDAR_DAYS")).toBe(true);
        return JSON.stringify(all);
      } finally {
        windows.overrides.clear();
      }
    };
    const table = windowsAt(undefined);
    for (const bound of [dominating, 5, 6, 8, 14]) expect(windowsAt(bound), `bound ${bound}`).toBe(table);
    expect(windowsAt(dominating - 1)).not.toBe(table);
  });
});
