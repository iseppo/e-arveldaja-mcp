import { createMockToolServer, getRegisteredToolHandler, type ToolHandler } from "./accounting-workflow.js";
import { COMPANY, FEE_DIMENSION, LHV_A, LHV_B, WISE, createWorld, renderStatement, type Leg, type World } from "./bank-scenario-world.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import { registerCamtImportTools } from "../tools/camt-import.js";
import { getToolExposureConfig } from "../config.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import { parseMcpResponse, toMcpJson } from "../mcp-json.js";
import { camtPossibleDuplicateRow, camtResultRow, renderCamtImportPayload, renderCamtImportSlim } from "../camt/presenter.js";
import { CAMT_CLIENT_CODE_AMBIGUOUS, CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT } from "../camt/projection.js";
import { CROSS_SOURCE_AMBIGUOUS, CROSS_SOURCE_BALANCE_GATE, CROSS_SOURCE_POSSIBLE_DUPLICATE, PROVISIONAL_DAY } from "../camt/day-reconciliation.js";
import { CAMT_REVIEW_ACKNOWLEDGED, type CamtAckRefusalCode, type CamtAcknowledgeableReviewCode } from "../camt/review-acknowledgement.js";
import type { CamtCreateDescriptor, CamtImportProjection, CamtSkippedRow, CamtStatementMetadata, ParsedCamtEntry } from "../camt/types.js";
import { remapHiddenGranularWorkflowResult } from "../workflow-response.js";
import { renderWiseImportFull, type WiseImportRenderData, type WiseSourceIdentity } from "../wise/presenter.js";
import { WISE_COMMAND_VERSION, type TransactionConfirmPayload, type TransactionCreatePayload, type WiseInvoiceFixCandidate } from "../wise/types.js";
import { FILE_INPUT_IDENTITY_SCHEMA, type FileInputSource } from "../file-input-snapshot.js";
import { buildInterAccountPayload, renderExactMatchPayload } from "../banking/reconciliation/presenter.js";
import type { ExactConfirmDescriptor, InterAccountMatchResult } from "../banking/reconciliation/types.js";
import type { DuplicatePostingSuspect } from "../bank-posting-duplicate-guard.js";
import type { RouteId } from "../../scripts/replay/routes.js";
import { encodeStoreHandle, STORE_HANDLE_BYTES } from "../handle-store-core.js";

/** A synthetic plan handle in the plan store's canonical encoding (a replay route refuses any other form). */
const SYNTHETIC_PLAN_HANDLE = encodeStoreHandle(new Uint8Array(STORE_HANDLE_BYTES).fill(0x3c))!;

// SYNTHETIC base fixtures of the replay routes (scripts/replay/routes.ts):
// real answers of the real tools against FakeRikLedger, decoded the way the
// replay session decodes them (TOON/JSON, sandbox markers removed). Every
// name, IBAN, amount and id is made up. The leaf coverage test
// (src/replay-route-coverage.test.ts) requires every schema path of every
// route to be present and non-empty in at least one fixture; the mutation
// suite (src/replay-mutation.test.ts) mutates every leaf of every fixture.

export interface RouteFixture {
  route: RouteId;
  name: string;
  /** The answer as the replay session decodes it. */
  payload: unknown;
}

/** A tool answer decoded like scripts/replay/session.ts does. */
export function decodeAnswer(response: { content: Array<{ text: string }>; isError?: boolean }): unknown {
  if (response.isError) throw new Error(`tool error: ${response.content[0]?.text.slice(0, 600)}`);
  return desandboxAllStrings(parseMcpResponse(response.content[0]!.text));
}

interface GranularTools {
  importCamt: ToolHandler;
  autoConfirm: ToolHandler;
}

/** The granular constituents (hidden by default) registered on the world's ledger. */
function granularTools(world: World): GranularTools {
  const server = createMockToolServer();
  const context = createTestRuntimeSafetyContext();
  const exposure = { ...getToolExposureConfig(), exposeGranularTools: true };
  registerCamtImportTools(server, world.ledger.api, context, exposure);
  registerBankReconciliationTools(server, world.ledger.api, context, exposure);
  return { importCamt: getRegisteredToolHandler(server, "import_camt053"), autoConfirm: getRegisteredToolHandler(server, "auto_confirm_exact_matches") };
}

const SUPPLIER = { name: "Näidis Tarnija OÜ", iban: "EE382200221020145685" };
const BUYER = { name: "Näidis Ostja OÜ", iban: "EE471000001020145685" };

/**
 * Tool-run fixtures: a CAMT statement with a supplier payment, a receipt and
 * own transfers, imported, re-imported (duplicates) and reconciled; a Wise CSV
 * with the other legs and a card payment with a fee.
 */
export async function toolRunFixtures(): Promise<RouteFixture[]> {
  const world = createWorld([LHV_A, LHV_B, WISE]);
  world.ledger.addClient(SUPPLIER.name);
  const granular = granularTools(world);
  const out: RouteFixture[] = [];
  const legsA: Leg[] = [
    { id: 1, bank: LHV_A, date: "2026-03-02", amount: -12, counterparty: SUPPLIER, text: "Arve 2026-17 kaubad" },
    { id: 2, bank: LHV_A, date: "2026-03-03", amount: 50, counterparty: BUYER, text: "Arve nr 9 tasumine" },
    { id: 3, bank: LHV_A, date: "2026-03-04", amount: -100, counterparty: { name: COMPANY, iban: LHV_B.iban }, text: "Oma kontode vaheline" },
    { id: 4, bank: LHV_A, date: "2026-03-05", amount: -30.5, counterparty: { name: COMPANY, iban: WISE.iban }, text: "Wise täiendamine" },
  ];
  const statementA = renderStatement(world, LHV_A, legsA, { from: "2026-03-01", to: "2026-03-06" });
  const camtArgs = { file_path: statementA.file, accounts_dimensions_id: LHV_A.dimensionId, detail: "full" };
  const firstDry = decodeAnswer(await world.camt({ mode: "dry_run", ...camtArgs }));
  out.push({ route: "process_camt053/dry_run", name: "camt first import", payload: firstDry });
  out.push({ route: "import_camt053", name: "camt first import (granular)", payload: decodeAnswer(await granular.importCamt({ ...camtArgs })) });
  const planHandle = ((firstDry as { result: { plan_handle?: string } }).result).plan_handle;
  decodeAnswer(await world.camt({ mode: "execute", ...camtArgs, plan_handle: planHandle }));
  out.push({ route: "process_camt053/dry_run", name: "camt re-import (duplicates)", payload: decodeAnswer(await world.camt({ mode: "dry_run", ...camtArgs })) });
  out.push({ route: "import_camt053", name: "camt re-import (granular)", payload: decodeAnswer(await granular.importCamt({ ...camtArgs })) });

  const legsB: Leg[] = [{ id: 5, bank: LHV_B, date: "2026-03-04", amount: 100, counterparty: { name: COMPANY, iban: LHV_A.iban }, text: "Oma kontode vaheline" }];
  const statementB = renderStatement(world, LHV_B, legsB, { from: "2026-03-01", to: "2026-03-06" });
  const argsB = { file_path: statementB.file, accounts_dimensions_id: LHV_B.dimensionId, detail: "full" };
  const dryB = decodeAnswer(await world.camt({ mode: "dry_run", ...argsB })) as { result: { plan_handle?: string } };
  decodeAnswer(await world.camt({ mode: "execute", ...argsB, plan_handle: dryB.result.plan_handle }));

  const legsW: Leg[] = [
    { id: 6, bank: WISE, date: "2026-03-05", amount: 30.5, counterparty: { name: COMPANY, iban: LHV_A.iban }, text: "Wise täiendamine" },
    { id: 7, bank: WISE, date: "2026-03-06", amount: -8.4, fee: 0.6, counterparty: { name: "Näidis Kohvik" }, text: "Kohvik", wisePrefix: "CARD_TRANSACTION" },
  ];
  const wiseFile = renderStatement(world, WISE, legsW, { from: "2026-03-01", to: "2026-03-06" }).file;
  const wiseArgs = { file_path: wiseFile, accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: FEE_DIMENSION };
  out.push({ route: "import_wise_transactions", name: "wise first import", payload: decodeAnswer(await world.wise(wiseArgs)) });

  out.push({ route: "reconcile_inter_account_transfers", name: "inter-account pairs", payload: decodeAnswer(await world.recon({})) });
  out.push({ route: "reconcile_bank_transactions/inter_account_dry_run", name: "inter-account pairs (merged)", payload: decodeAnswer(await world.reconBank({ mode: "inter_account_dry_run" })) });
  out.push({ route: "reconcile_bank_transactions/dry_run_auto_confirm", name: "exact matches (merged)", payload: decodeAnswer(await world.reconBank({ mode: "dry_run_auto_confirm" })) });
  out.push({ route: "auto_confirm_exact_matches", name: "exact matches (granular)", payload: decodeAnswer(await granular.autoConfirm({})) });
  out.push(...await exactMatchToolRuns());
  return out;
}

// --- Presenter fixtures ------------------------------------------------------
//
// Real presenter outputs for leaves no small ledger scenario reaches (rare
// holds, acknowledgements, balance-check shapes): the exported presenter
// renders a typed projection, and the answer goes through the same JSON and
// sandbox path as a tool answer. The process_camt053 and
// reconcile_bank_transactions fixtures wrap such an answer exactly as the
// merged tool does (camt-import.ts: result = remapHiddenGranularWorkflowResult
// of the delegated answer; bank-reconciliation.ts: the delegated answer as
// `result`), with the wrapper fields of a tool-run fixture of the same route.

/** A presenter answer as the replay session decodes a tool answer. */
function wire(payload: unknown): unknown {
  return decodeAnswer({ content: [{ text: toMcpJson(payload) }] });
}

const entry = (overrides: Partial<ParsedCamtEntry>): ParsedCamtEntry => ({
  date: "2026-03-02", amount: 12, currency: "EUR", direction: "DBIT", counterparty_name: SUPPLIER.name, counterparty_iban: SUPPLIER.iban,
  description: "Arve 2026-17 kaubad", reference_number: "1234561", bank_reference: "SYNTH-REF-1", duplicate: false, duplicate_transaction_ids: [],
  ...overrides,
});

const descriptor = (overrides: Partial<CamtCreateDescriptor> & { entry: ParsedCamtEntry }): CamtCreateDescriptor => ({
  payload: { accounts_dimensions_id: 101, amount: overrides.entry.amount, date: overrides.entry.date, type: "C" } as CamtCreateDescriptor["payload"],
  clientResolution: { clients_id: 7, match_type: "exact_name", matched_client_name: SUPPLIER.name },
  possibleDuplicateMatches: [],
  batchDuplicateKey: `${overrides.entry.date}|${overrides.entry.amount}`,
  ...overrides,
});

const acknowledgement = (review_code: CamtAcknowledgeableReviewCode, refused?: CamtAckRefusalCode) => ({
  accounts_dimensions_id: 101, movement_identity: "a".repeat(64), review_code, journal_ids: [501], date: "2026-03-04", amount: 100, direction: "DBIT" as const,
  statement_digest: "b".repeat(64), ...(refused !== undefined ? { refused } : {}),
});

function camtProjection(skipped: CamtSkippedRow[], metadata: Partial<CamtStatementMetadata> = {}): CamtImportProjection {
  const statementMetadata: CamtStatementMetadata = {
    source: "lhv_mcp", provisional_day: "2026-03-06",
    provisional_row_opt_in: { requested: ["LHVT11", "LHVT12"], created: ["LHVT11"], held: [{ bank_reference: "LHVT12", reason: "cross_source_possible_duplicate" }] },
    statement_id: "SYNTH-STMT-1", iban: "EE387700771000000001", currency: "EUR", bank_bic: "LHVBEE22", bank_name: "Synthetic Bank",
    period: { from: "2026-03-01", to: "2026-03-06" },
    opening_balance: { amount: 1000, currency: "EUR", direction: "CRDT", date: "2026-03-01" },
    closing_balance: { amount: 907.5, currency: "EUR", direction: "CRDT", date: "2026-03-06" },
    incomplete_day: { date: "2026-03-06", created_at: "2026-03-06T10:00:00Z", incomplete_from: "2026-03-06", reason: "early_creation", message: "The statement was saved before the day ended." },
    ...metadata,
  };
  return {
    parsed: { statement_metadata: statementMetadata, entries: [], summary: { entry_count: 0, credit_count: 0, credit_total: 0, debit_count: 0, debit_total: 0, duplicate_count: 0 } },
    statementMetadata, descriptors: [], skipped, crossSourceMode: true, repeatedBankReferences: new Set(),
    totalStatementEntries: 12, eligibleEntries: 11, filteredOut: 1,
    unusedTransferLegAcknowledgements: [{ movement_identity: "c".repeat(64), journal_id: 777, refused: "transfer_leg_ack_not_held" }],
  };
}

function camtPresenterAnswers(): unknown[] {
  return camtRenderInputs().map(renderCamtImportPayload);
}

/** The same imports rendered as the slim (default detail) envelope: another route's shape, for the detail swap. */
export function camtSlimAnswers(): unknown[] {
  return camtRenderInputs().map(input => wire(renderCamtImportSlim(input)));
}

function camtRenderInputs(): Array<Parameters<typeof renderCamtImportPayload>[0]> {
  const truncated = descriptor({
    entry: entry({ review_note: "Fixed review text.", description: "Arve 2026-17 kaubad ja teenused pikk tekst" }),
    storedDescription: "Arve 2026-17 kaubad", description_truncated: { stored_length: 19, full_length: 41 }, counterparty_iban_omitted: true,
    clientResolution: { match_type: "single_name_match", possible_client: { id: 7, name: `${SUPPLIER.name} Pluss` } },
    inter_account_transfer: { counterparty_dimension_id: 102 },
  });
  const duplicate = descriptor({
    entry: entry({ date: "2026-03-03", amount: 50, direction: "CRDT", counterparty_name: BUYER.name, counterparty_iban: BUYER.iban, bank_reference: "SYNTH-REF-2" }),
    possibleDuplicateMatches: [{
      id: 3001, status: "CONFIRMED", counterparty: BUYER.name, description: "Arve nr 9", ref_number: "1234561", match_reasons: ["same_date_amount"],
      suggested_patch_missing_fields: { ref_number: "1234561", bank_account_name: BUYER.name, description: "Arve nr 9 tasumine" },
      metadata_not_kept: { bank_ref_number: "SYNTH-REF-2", bank_account_no: BUYER.iban },
    }],
  });
  const skipped: CamtSkippedRow[] = [
    { date: "2026-03-04", amount: 100, currency: "EUR", bank_reference: "SYNTH-REF-3", duplicate_transaction_ids: [], reason: "journal review", review_note: "Journal 501 may book this row.",
      journal_ids: [501], review_code: "camt_journal_posting_review", movement_identity: "a".repeat(64), acknowledgement: acknowledgement("camt_journal_posting_review", "camt_ack_journal_mismatch"),
      transfer_leg_acknowledgement: { movement_identity: "a".repeat(64), journal_id: 501, refused: "transfer_leg_ack_journal_mismatch" } },
    { date: "2026-03-04", amount: 20, duplicate_transaction_ids: [3002, 3003], reason: "split", allocation_unverified: true, bank_reference: "SYNTH-REF-4" },
    { date: "2026-03-05", amount: 30, duplicate_transaction_ids: [3004], reason: "unsplit", skip_code: CAMT_CLIENT_CODE_AMBIGUOUS, review_note: "Two clients share the code.",
      registry_code: "12345678", candidate_client_ids: [7, 8], bank_reference: "SYNTH-REF-5" },
    { date: "2026-03-05", amount: 40, duplicate_transaction_ids: [3006], reason: "held", skip_code: CROSS_SOURCE_POSSIBLE_DUPLICATE, direction: "DBIT", counterparty: SUPPLIER.name,
      bank_reference: "SYNTH-REF-6", currency: "EUR" },
    { date: "2026-03-05", amount: 45, duplicate_transaction_ids: [], reason: "quiet", skip_code: CROSS_SOURCE_AMBIGUOUS, quiet_cross_source: true, journal_ids: [502] },
    { date: "2026-03-06", amount: 55, duplicate_transaction_ids: [], reason: "Nothing was created. Provisional close.", owner_sentence_et: "Midagi ei loodud.",
      skip_code: CROSS_SOURCE_BALANCE_GATE, direction: "CRDT" },
    { date: "2026-03-05", amount: 60, duplicate_transaction_ids: [], reason: "acknowledged", skip_code: CAMT_REVIEW_ACKNOWLEDGED, journal_ids: [503],
      acknowledged_review: { review_code: "camt_journal_identity_stale", journal_ids: [503] } },
    { date: "2026-03-06", amount: 70, duplicate_transaction_ids: [], reason: "other side kept", skip_code: CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT, inter_account_transfer: { counterparty_dimension_id: 102 } },
    { date: "2026-03-06", amount: 80, duplicate_transaction_ids: [], reason: "day review", skip_code: PROVISIONAL_DAY, reconciliation: { day: "2026-03-06", unmatched_statement_entries: 1, unmatched_ledger_transaction_ids: [3005] } },
  ];
  const base = {
    mode: "DRY_RUN" as const,
    results: [camtResultRow(truncated, "would_create"), camtResultRow(duplicate, "would_create")],
    possibleDuplicates: [camtPossibleDuplicateRow(duplicate)],
    createdCount: 2, errorCount: 0,
    workflowArgs: { file_path: "/synthetic/statement.json", accounts_dimensions_id: 101, execute: false },
    planHandle: SYNTHETIC_PLAN_HANDLE,
  };
  const check = { dimension_id: 101, statement_closing_balance: 907.5, balance_date: "2026-03-06", booked_balance: 900, unconfirmed_amount: 7.4,
    expected_balance: 907.4, difference: 0.1, within_tolerance: true, tolerance: 0.1, warnings: ["Synthetic warning."], notes: ["Check note."], pending_import_amount: 7.4 };
  return [
    { ...base, projection: camtProjection(skipped), statementBalanceCheck: { check, persisted: false, notes: ["Balance note."] } },
    { ...base, projection: camtProjection(skipped.slice(1), { source: undefined }),
      statementBalanceCheck: { comparisonUnavailable: true, observedClosing: { dimension_id: 101, statement_closing_balance: 907.5, balance_date: "2026-03-06", statement_currency: "USD" }, persisted: false, notes: [] } },
  ];
}

function wiseRenderData(source: FileInputSource, sourceIdentity: WiseSourceIdentity): WiseImportRenderData {
  const base = {
    version: WISE_COMMAND_VERSION as typeof WISE_COMMAND_VERSION, row_index: 0, row_key: "row:0", identity_hash: "d".repeat(64), wise_id: "TRANSFER-1", date: "2026-03-02",
    transaction_type: "D" as const, source_direction: "OUT" as const, booked_amount: 12, booked_currency: "USD", source_amount: 12, source_currency: "USD",
    target_amount: 12, target_currency: "USD", exchange_rate: 1, exchange_rate_orientation: "source_to_target" as const, wise_dimension_id: 103, depends_on: null,
  };
  const fx = { source: "ecb" as const, rate: "1.08", rate_date: "2026-03-02", requested_date: "2026-03-02", series: "EXR.D.USD.EUR.SP00.A", eur_amount: 11.11 };
  const createPayload = { accounts_dimensions_id: 103, type: "D", amount: 12, cl_currencies_id: "USD", currency_rate: 1.08, date: "2026-03-02",
    bank_account_name: SUPPLIER.name, ref_number: "1234561", description: "Card payment", clients_id: 7 } as TransactionCreatePayload;
  const distribution = [{ related_table: "accounts", related_id: 8610, amount: 0.5 }] as unknown as TransactionConfirmPayload;
  const review = {
    wise_id: "TRANSFER-2", code: "wise_transfer_journal_ambiguous" as const, reason: "Two journals may book this transfer.", source_verified: true, target_verified: false,
    approval_required: true, candidate_journal_ids: [601, 602], candidates: [{ journal_id: 601, counterpart_transaction_id: 4001, label_source: "counterpart_bank_ref" as const }],
    journal_id: 601, fee_held_journal_ids: [603], ledger_transaction_ids: [4002], counterpart_candidate_dimension_ids: [101, 102], evidence_transaction_ids: [4003],
    required_acknowledgement_ids: [601], uncertain_journal_ids: [602], fee_leg_journal_ids: [603],
    unbooked_fee: { wise_id: "FEE:TRANSFER-2", amount: 0.4, currency: "EUR", document_number: "WISE-FEE-TRANSFER-2" }, unacknowledged_journal_ids: [602],
  };
  const invoice = { row_index: 0, wise_id: "CARD-1", date: "2026-03-02", supplier_name: SUPPLIER.name, target_amount: 12, target_currency: "USD", source_amount_eur: 11.11,
    wise_currency_rate: 1.08, invoice_id: 901, invoice_number: "INV-9", invoice_currency: "USD", invoice_gross: 12, current_base_gross: 12, current_currency_rate: 1,
    category: "eur_legacy_autofix" as const, proposed_action: "Set the invoice currency rate.", current_object_state: {} as WiseInvoiceFixCandidate["current_object_state"] };
  return {
    mode: "DRY_RUN", executeRequested: false, source, sourceIdentity, accountsDimensionsId: 103, totalCsvRows: 9, eligibleCount: 8,
    skippedJarCount: 1, skippedJarRows: [{ wise_id: "JAR-1", reason: "Jar transfer", amount: 5, date: "2026-03-01" }],
    created: [
      { wise_id: "CARD-1", date: "2026-03-02", type: "D", source_direction: "OUT", amount: 12, description: "Card payment", status: "would_create", booked_currency: "USD",
        currency_rate: "1.08", currency_rate_date: "2026-03-02", eur_amount: 11.11, clients_id: 7, client_match: "exact_name", matched_client_name: SUPPLIER.name },
      { wise_id: "TRANSFER-3", date: "2026-03-03", type: "C", source_direction: "IN", amount: 20, description: "Transfer", status: "would_create",
        counterpart_dimension_id: 101, counterpart_basis: "evidence", client_ambiguous: true },
    ],
    skipped: [
      { wise_id: "TRANSFER-2", reason: "Held for review (wise_transfer_journal_ambiguous): not imported", kind: "held" },
      { wise_id: "ODD-1", reason: "Unsupported Wise direction \"NEUTRAL\"", kind: "unsupported_direction" },
      { wise_id: "LONG-1", reason: "Wise ID is too long.", kind: "error" },
      { wise_id: "OLD-1", reason: "Already imported (wise_untagged_ledger_unique): confirmed transaction 4004", kind: "already_imported", record_id: 4004,
        auto_match: { code: "wise_untagged_ledger_unique", transaction_id: 4004 } },
      { wise_id: "OLD-2", reason: "Already journalized by journal 604", kind: "already_journalized", record_id: 604,
        auto_match: { code: "wise_transfer_journal_unique_legacy", journal_id: 604 } },
    ],
    commands: [
      { ...base, wise_id: "CARD-1", action: "main_create", create_payload: createPayload, fx },
      { ...base, wise_id: "FEE:CARD-1", row_key: "row:0:fee", depends_on: "row:0:main", action: "fee_create_and_confirm", posting_account_id: 8610, posting_dimension_id: 0,
        create_payload: createPayload, confirmation_distribution: distribution, wise_client_id: 8, fx },
      { ...base, wise_id: "TRANSFER-3", row_key: "row:1", transaction_type: "C", source_direction: "IN", booked_currency: "EUR", source_currency: "EUR", target_currency: "EUR",
        action: "inter_account", counterpart_dimension_id: 101, flow_source_dimension_id: 101, flow_target_dimension_id: 103, posting_account_id: 1020,
        posting_dimension_id: 101, ownership_basis: "verified_endpoints", client_update: { clients_id: 9 }, confirmation_distribution: distribution },
    ],
    alreadyJournalized: [{ row_index: 4, row_key: "row:4", wise_id: "OLD-2", date: "2026-03-01", booked_amount: 30, booked_currency: "EUR", source_direction: "OUT",
      ownership_basis: "operator_approved", existing_journal_id: 604, current_journal_state: {} }],
    approvedCommandDigest: "e".repeat(64), planHandle: SYNTHETIC_PLAN_HANDLE, autoDetectedInterAccountDimId: 101, hasHintedRows: true,
    interAccountResults: [], ownershipReviews: [review],
    invoiceFixCandidates: [{ ...invoice, proposed_correction: { gross_price: 11.11 }, result: "advisory" }, { ...invoice, wise_id: "CARD-2", result: "ambiguous_skipped" }],
    foreignInvoiceNotes: [{ row_index: 0, wise_id: "CARD-1", invoice_id: 902, invoice_number: "INV-10", invoice_currency: "USD", invoice_gross: 12, source_amount_eur: 11.11,
      message: "Foreign invoice note." }],
    acknowledgedHolds: [{ wise_id: "TRANSFER-4", journal_ids: [605] }],
    transfersTreatedAsPayments: [{ wise_id: "TRANSFER-5", basis: "owner" }],
    transferCounterpart: { unresolved_row_count: 1, conflict_row_count: 1, candidates: [{ accounts_dimensions_id: 101, label: "LHV" }] },
    args: { feeAccountDimensionsId: 104, feeAccountRelationId: 105, interAccountDimensionId: 101, confirmOwnTransferIds: ["TRANSFER-3"],
      notOwnTransferIds: ["TRANSFER-5"], journalizedTransferIds: [{ wise_id: "OLD-2", journal_id: 604 }], acknowledgedJournalHolds: [{ wise_id: "TRANSFER-4", journal_ids: [605] }],
      counterpartOverrides: [{ wise_id: "TRANSFER-3", dimension_id: 101 }], dateFrom: "2026-03-01", dateTo: "2026-03-31", skipJarTransfers: true },
  };
}

function wisePresenterAnswers(): unknown[] {
  const local: WiseSourceIdentity = { schema: FILE_INPUT_IDENTITY_SCHEMA, source_kind: "local_path", locator_sha256: "1".repeat(64), digest_sha256: "2".repeat(64),
    size_bytes: 2048, extension: ".csv" };
  const reviewed: WiseSourceIdentity = { source_kind: "wise_mcp_reviewed", digest_sha256: "3".repeat(64), profile_id: 11, balance_id: 12, rows_sha256: "4".repeat(64) };
  return [
    renderWiseImportFull(wiseRenderData({ file_ref: "synthetic-file-ref" }, local)),
    renderWiseImportFull(wiseRenderData({ file_path: "base64:AAAA" }, local)),
    renderWiseImportFull(wiseRenderData({}, reviewed)),
  ].map(decodeAnswer);
}

function exactPresenterAnswer(): unknown {
  const suspect: DuplicatePostingSuspect = { journal_id: 701, journal_title: "Käsitsi kanne", document_number: "K-1", operation_type: "MANUAL", date: "2026-03-03",
    amount: 50, type: "D", dimension_id: 100, day_distance: 0, distinct_source_reference: true };
  const confirm: ExactConfirmDescriptor = {
    transactionId: 1001, date: "2026-03-03", amount: 50, currency: "EUR", clientsId: 7, invoiceType: "sale_invoice", invoiceTable: "sale_invoices", invoiceId: 11,
    invoiceNumber: "ARV-9", invoiceClientsId: 7, confidence: 95, autoConfirmRule: "document_reference_exact", matchedDocumentReference: "ARV-9",
    fxDifference: { invoiceAmount: 49, accountsId: 8500, amount: 1, direction: "loss", distributionAmount: 1, foreignCurrency: "USD", foreignAmount: 53 },
    clientReassignment: { from: 7, to: 9, payerName: "RAHANDUSMINISTEERIUM", invoiceClientName: "Näidisamet" },
    clientResolution: "unchanged", needsClientUpdate: false, accountsDimensionsId: 100, direction: "D", baseAmount: 50, possibleDuplicatePostings: [suspect],
  };
  return wire(renderExactMatchPayload({
    mode: "DRY_RUN",
    planHandle: SYNTHETIC_PLAN_HANDLE,
    projection: {
      totalUnconfirmed: 4, confirms: [confirm], skipped: [{ transaction_id: 1002, reason: "Below the confidence threshold." }, { transaction_id: 1005, reason: "salary_payment: this row carries salary evidence." }],
      thirdPartyPayerReviews: [{ transaction_id: 1003, date: "2026-03-04", amount: 20, currency: "EUR", invoice_type: "purchase_invoice", invoice_id: 12, invoice_number: "OST-1",
        transaction_clients_id: 8, invoice_clients_id: 9, confidence: 95, reason: "third_party_payer", next_action: "Ask the owner who paid." }],
      paymentTextNotes: [{ transaction_id: 1001, message: "The text also names voided invoice ARV-8." }],
      blockedDuplicateSuspects: [{ transaction_id: 1004, reason: "A journal may already book this payment.", conflicting_journal_ids: [701], suspects: [suspect] }],
      duplicateScanNote: "Duplicate scan covered 14 days.",
    },
  }));
}

function interPresenterAnswer(): unknown {
  const match: InterAccountMatchResult = {
    totalUnconfirmed: 9, invoiceInfo: { invoice_company_name: COMPANY },
    dimensionToIban: new Map([[100, LHV_A.iban], [110, LHV_B.iban]]), dimensionToTitle: new Map([[100, LHV_A.name], [110, LHV_B.name]]), dimensionToAccountsId: new Map([[100, 1020]]),
    matchedPairs: [{ outgoing_transaction_id: 1, incoming_transaction_id: 2, amount: 100, date_out: "2026-03-04", date_in: "2026-03-04", from_account: LHV_A.name, to_account: LHV_B.name,
      from_dimension_id: 100, to_dimension_id: 110, description_out: "Oma kontode vaheline", description_in: "Oma kontode vaheline", confidence: 90, match_reasons: ["same_amount"],
      status: "would_confirm", incoming_action: "would_confirm", outgoing_action: "would_delete_duplicate", kept_side: "incoming" }],
    matchedOneSided: [{ transaction_id: 3, type: "C", amount: 30.5, currency: "EUR", amount_eur: 30.5, date: "2026-03-05", source_account: LHV_A.name, source_dimension_id: 100,
      target_account: WISE.name, target_dimension_id: 200, description: "Wise täiendamine", counterparty_name: COMPANY, confidence: 85, match_reasons: ["own_iban"], status: "would_confirm" }],
    ambiguousPairs: [{ outgoing_transaction_id: 4, amount: 40, date_out: "2026-03-05", from_dimension_id: 100, candidate_incoming_transaction_ids: [5, 6],
      candidate_incoming_dimension_ids: [110, 200], confidence: 70, code: "direction_unresolved", reason: "Two incoming rows match." }],
    skippedAlreadyHandled: [{ transaction_id: 7, amount: 15, date: "2026-03-02", currency: "EUR", amount_eur: 15, source_account: LHV_A.name, source_dimension_id: 100,
      target_account: LHV_B.name, target_dimension_id: 110, existing_journal_id: 702, reason: "Journal 702 books it.",
      mirror_proposal: { counterpart_transaction_id: 8, journal_id: 702, evidence: ["same_amount_date"] },
      next_action: { tool: "reconcile_bank_transactions", args: { mode: "inter_account_dry_run", max_date_gap: 3, target_accounts_dimensions_id: 110, keep_side: "incoming", delete_proposed_mirrors: true },
        approval_required: false } }],
    ambiguousRefless: [{ transaction_ids: [9, 10], amount: 25, date: "2026-03-06", currency: "EUR", amount_eur: 25, source_account: LHV_A.name, target_account: LHV_B.name,
      reason: "No reference ties the rows.", code: "transfer_leg_outside_date_gap" }],
    crossCurrencyPairs: [{ transaction_ids: [11, 12], amount_out: 100, amount_in: 108, date: "2026-03-06", source_account: LHV_A.name, target_account: WISE.name, reason: "Currencies differ." }],
    errors: [{ transaction_ids: [13], code: "account_not_bank_bindable", reason: "The account is not a bank account." }],
    confirmActions: [], mirrorDeleteActions: [{} as NonNullable<InterAccountMatchResult["mirrorDeleteActions"]>[number]],
    companyClientsId: null, normalizedArgs: {}, fingerprint: "f".repeat(64), warnings: ["No name-based own-origin evidence."],
  };
  return wire(buildInterAccountPayload({ mode: "DRY_RUN", match, planHandle: SYNTHETIC_PLAN_HANDLE }));
}

/**
 * Exact matches as the tools answer them: the fake ledger has no invoice store, so this world's API
 * object serves one unpaid sale invoice that the CAMT row's text names (instance patch, fixture-local).
 */
async function exactMatchToolRuns(): Promise<RouteFixture[]> {
  const world = createWorld([LHV_A]);
  const buyer = world.ledger.addClient(BUYER.name);
  const legs: Leg[] = [
    { id: 21, bank: LHV_A, date: "2026-03-03", amount: 50, counterparty: BUYER, text: "Arve ARV-9 tasumine" },
    { id: 22, bank: LHV_A, date: "2026-03-04", amount: 75, counterparty: BUYER, text: "Arve ARV-10 tasumine" },
  ];
  const statement = renderStatement(world, LHV_A, legs, { from: "2026-03-01", to: "2026-03-06" });
  const args = { file_path: statement.file, accounts_dimensions_id: LHV_A.dimensionId };
  const dry = decodeAnswer(await world.camt({ mode: "dry_run", ...args })) as { result: { plan_handle?: string } };
  decodeAnswer(await world.camt({ mode: "execute", ...args, plan_handle: dry.result.plan_handle }));
  const sales = [
    { id: 11, status: "CONFIRMED", payment_status: "NOT_PAID", number: "ARV-9", clients_id: buyer, client_name: BUYER.name, gross_price: 50, cl_currencies_id: "EUR", create_date: "2026-03-01" },
    { id: 12, status: "CONFIRMED", payment_status: "NOT_PAID", number: "ARV-10", clients_id: null, client_name: null, gross_price: 75, cl_currencies_id: "EUR", create_date: "2026-03-01" },
  ];
  const invoices = world.ledger.api.saleInvoices as unknown as { listAll: () => Promise<unknown[]>; get: (id: number) => Promise<unknown> };
  invoices.listAll = async () => structuredClone(sales);
  invoices.get = async (id: number) => structuredClone(sales.find(sale => sale.id === id));
  const granular = granularTools(world);
  return [
    { route: "reconcile_bank_transactions/dry_run_auto_confirm", name: "exact match by invoice number (merged)", payload: decodeAnswer(await world.reconBank({ mode: "dry_run_auto_confirm" })) },
    { route: "auto_confirm_exact_matches", name: "exact match by invoice number (granular)", payload: decodeAnswer(await granular.autoConfirm({})) },
  ];
}

/**
 * The wrapper fields of a tool-run fixture of `route`, around another delegated answer. The wrapper's own
 * workflow echoes the plan handle of the answer it wrapped; they are renamed to the new answer's handle, and the
 * delegated file is the one the new answer names, as the producer would have issued them (the echo links of routes.ts).
 */
function rewrap(toolRuns: readonly RouteFixture[], route: RouteId, result: unknown): unknown {
  const wrapper = toolRuns.find(fixture => fixture.route === route)?.payload as Record<string, unknown> | undefined;
  if (wrapper === undefined) throw new Error(`no tool-run fixture of ${route} to wrap`);
  const issued = (wrapper.result as { plan_handle?: unknown } | undefined)?.plan_handle;
  const handle = (result as { plan_handle?: unknown }).plan_handle;
  const workflow = typeof issued === "string" && typeof handle === "string" && wrapper.workflow !== undefined
    ? JSON.parse(JSON.stringify(wrapper.workflow).split(JSON.stringify(issued)).join(JSON.stringify(handle))) as unknown
    : wrapper.workflow;
  // The delegated call read the file the wrapped answer names (its next call's file_path or source_documents).
  const answerWorkflow = (result as { workflow?: { available_actions?: Array<{ args?: { file_path?: unknown; source_documents?: unknown } }> } }).workflow;
  const named = (answerWorkflow?.available_actions ?? []).flatMap(action =>
    [action.args?.file_path, ...Array.isArray(action.args?.source_documents) ? action.args.source_documents as unknown[] : []]).find(value => typeof value === "string");
  const delegated = wrapper.delegated_args as Record<string, unknown> | undefined;
  const delegatedArgs = delegated?.file_path !== undefined && named !== undefined ? { delegated_args: { ...delegated, file_path: named } } : {};
  return wire({ ...wrapper, ...workflow !== undefined ? { workflow } : {}, ...delegatedArgs, result });
}

export function presenterFixtures(toolRuns: readonly RouteFixture[]): RouteFixture[] {
  const out: RouteFixture[] = [];
  camtPresenterAnswers().forEach((answer, index) => {
    out.push({ route: "import_camt053", name: `camt presenter ${index + 1}`, payload: wire(answer) });
    out.push({ route: "process_camt053/dry_run", name: `camt presenter ${index + 1} (merged)`,
      payload: rewrap(toolRuns, "process_camt053/dry_run", remapHiddenGranularWorkflowResult(answer)) });
  });
  wisePresenterAnswers().forEach((payload, index) => out.push({ route: "import_wise_transactions", name: `wise presenter ${index + 1}`, payload }));
  const exact = exactPresenterAnswer();
  out.push({ route: "auto_confirm_exact_matches", name: "exact presenter", payload: exact });
  out.push({ route: "reconcile_bank_transactions/dry_run_auto_confirm", name: "exact presenter (merged)", payload: rewrap(toolRuns, "reconcile_bank_transactions/dry_run_auto_confirm", exact) });
  const inter = interPresenterAnswer();
  out.push({ route: "reconcile_inter_account_transfers", name: "inter presenter", payload: inter });
  out.push({ route: "reconcile_bank_transactions/inter_account_dry_run", name: "inter presenter (merged)", payload: rewrap(toolRuns, "reconcile_bank_transactions/inter_account_dry_run", inter) });
  return out;
}
