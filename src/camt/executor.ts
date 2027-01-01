import { describeAvailableDimensions } from "../account-validation.js";
import { createHash } from "node:crypto";
import { readsConflictOnState } from "./read-state-conflict.js";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { LockBusyError, withOwnedFileLock } from "../file-lock.js";
import { BookingGuard, companyLedgerLockScope } from "../booking-guard.js";
import { logAudit } from "../audit-log.js";
import { reportProgress } from "../progress.js";
import { normalizeCompanyName } from "../company-name.js";
import { isLiveClient } from "../api/clients.api.js";
import { isNonVoidTransaction } from "../transaction-status.js";
import { createBankTransaction } from "../bank-transaction-create.js";
import { decodeApiResponseCritical } from "../api/critical-codecs.js";
import { canonicalRefNumber } from "../ref-number.js";
import { checkStatementClosingBalance } from "../statement-balance-check.js";
import { EurValuationError } from "../account-postings.js";
import { HttpError } from "../http-client.js";
import { roundMoney } from "../money.js";
import { CROSS_SOURCE_BALANCE_GATE, CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS, dayHoldFor, isCrossSourceSituation } from "./day-reconciliation.js";
import { appendStatementBalance, getStatementBalanceIdentityWarning, readStatementBalances } from "../statement-balance-store.js";
import { PlanStoreError, type PlanRecord } from "../plan-store.js";
import {
  assertFileInputSnapshotIdentity,
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  planBoundFileReference,
  storedSourceBindings,
  type FileInputSnapshot,
  type FileInputSource,
  type SourceReReadFailureReason,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { type ApiContext } from "../tools/crud-tools.js";
import { readCamtReviewAcknowledgements } from "./review-acknowledgement-store.js";
import { type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import {
  buildCamtExecutionPlanInput,
  camtPlanCommandId,
  CAMT_CREATE_CATEGORY,
  CAMT_PLAN_DOMAIN,
  executeCamtCommands,
  type CamtPlanReviewCommand,
} from "../tools/camt-plan.js";
import {
  buildBatchDuplicateKey,
  buildDuplicateLookup,
  buildPossibleDuplicateLookup,
  findDuplicateTransactionIds,
  createCamtIdentityCache,
  findExactKeyOccurrences,
  findLossyIdentityConflicts,
  findPartialLegacyEntries,
  findPossibleDuplicateMatches,
  findPoisonedMarkerHolds,
} from "./duplicate-identity.js";
import { camtIbanOmissionEvidence, isCamtIbanOmissionEligible } from "./iban-omission.js";
import {
  buildCamtJournalCoverageContext,
  classifyCamtJournalCoverage,
  type CamtJournalSnapshot,
} from "./journal-coverage.js";
import { camtDateDay, camtStatementTotals, camtTallinnDay, closeExclusiveMidnight, preflightCamt053Xml } from "./parser.js";
import { centsKey, toCents } from "../money-cents.js";
import {
  LhvStatementRefusedError,
  lhvProvisionalRowReferences,
  preflightLhvStatementJson,
  probeLhvStatementJson,
  tallinnLocalTime,
  type LhvStatementPeriod,
} from "../lhv/statement-adapter.js";
import { todayInTallinn } from "../local-date.js";
import { toUtcDay } from "../date-utils.js";
import {
  applyCrossSourceMatches,
  CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT,
  computeCamtDayHolds,
  computeCamtImportProjection,
  heldRowParty,
  LHV_BOOKED_ROW_MISMATCH,
  LHV_CURRENCY_MISMATCH,
  lhvBookedRowMismatches,
} from "./projection.js";
import { pendingCamtWriteDays, recordPendingCamtWrite, resolveRemovedPendingWrites } from "./pending-writes.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import {
  camtPossibleDuplicateRow,
  camtResultRow,
  type CamtImportExecution,
  type CamtUnwrittenRow,
} from "./presenter.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { Journal } from "../types/api.js";
import { isRecord } from "../record-utils.js";
import { hasRetainedCamtStatement, retainedCamtMovementOccurrences } from "./statement-context.js";
import type {
  CamtStatementMetadata,
  CamtImportProjection,
  CamtCreateDescriptor,
  CamtParseResult,
  CamtPreflightResult,
  CamtSkipInterAccountLegs,
  CamtSkippedRow,
  CamtTransferLegAcknowledgement,
  ClientResolution,
  ClientResolutionCache,
  Client,
  ImportRejectedField,
  ParsedCamtEntry,
  StatementBalanceCheckResult,
  Transaction,
} from "./types.js";

export const CAMT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const CANONICAL_ACCOUNT_IDENTITY_REGEX = /^[A-Z0-9]{1,34}$/;

/**
 * Thrown when a re-read / preflight fails inside an operation. Carries the
 * structured rejected fields so the tool/presenter layer can project them into
 * the sandboxed importPreflightFailure envelope. Not an MCP type; the operation
 * interface still returns OperationOutcome<T>.
 */
export class CamtPreflightRejectedError extends Error {
  constructor(readonly source: "camt" | "wise" | "lhv_json", readonly rejected: ImportRejectedField[]) {
    super("Import preflight failed");
    this.name = "CamtPreflightRejectedError";
  }
}

/** Extensions the CAMT import accepts: CAMT.053 XML and an LHV MCP statement (`json:`, `base64:json:` or a `.json` file). */
export const CAMT_INPUT_EXTENSIONS: readonly string[] = [".xml", ".json"];

export interface BankStatementInputOptions {
  /** Required for an LHV MCP statement (`lhv_json`); refused for a CAMT.053 file. */
  readonly statementPeriod?: LhvStatementPeriod;
  /** Europe/Tallinn today; injectable for tests. */
  readonly today?: string;
}

/**
 * Format detection and parse on ONE captured snapshot: an LHV MCP statement
 * (strict JSON probe) goes through the LHV adapter, anything else through the
 * CAMT.053 parser.
 */
export function preflightBankStatementText(text: string, options: BankStatementInputOptions = {}): CamtPreflightResult {
  if (probeLhvStatementJson(text) !== undefined) {
    return preflightLhvStatementJson(text, options.statementPeriod, options.today ?? todayInTallinn());
  }
  if (options.statementPeriod !== undefined) {
    throw new LhvStatementRefusedError(
      "statement_period_not_applicable",
      "statement_period applies to an LHV MCP statement only; this input is a CAMT.053 file (its period is in the file).",
    );
  }
  return preflightCamt053Xml(text);
}

export async function loadCamt053SnapshotAndPreflight(
  source: FileInputSource,
  runtimeSafetyContext: RuntimeSafetyContext,
  preloadedSnapshot?: FileInputSnapshot,
  planBinding?: unknown,
  options: BankStatementInputOptions = {},
): Promise<{ snapshot: FileInputSnapshot; preflight: CamtPreflightResult }> {
  // ADDITIVE snapshot threading (bank façade): when the caller has already
  // captured the immutable bytes ONCE (under the unified bank_input operation),
  // it hands the frozen snapshot in by identity so this op does NOT read the
  // path a second time. The granular process_camt053 path passes no snapshot and
  // captures internally under camt_input exactly as before — byte-identical.
  const snapshot = preloadedSnapshot ?? await capturePlanBoundFileInputSnapshot(source, planBinding, {
    runtimeSafetyContext,
    operation: FILE_REFERENCE_OPERATIONS.camt,
    allowedExtensions: CAMT_INPUT_EXTENSIONS,
    maxSize: CAMT_MAX_FILE_SIZE,
  });
  const preflight = preflightBankStatementText(snapshot.text(), options);
  return { snapshot, preflight: await withLhvFileSavedEarly(preflight, snapshot.canonicalPath()) };
}

/**
 * An LHV MCP statement carries no generation time. Read from a file, the
 * file's modification time stands in for it: a file saved before the
 * period's last Tallinn day ended may lack that day's later rows, so the day
 * is marked incomplete (the balance gate then creates nothing, and the
 * closing balance is not stored). Inline input has no such time (residual risk).
 */
async function withLhvFileSavedEarly(preflight: CamtPreflightResult, path: string | undefined): Promise<CamtPreflightResult> {
  if (!preflight.ok || preflight.source !== "lhv_json" || path === undefined) return preflight;
  const metadata = preflight.value.statement_metadata;
  const lastDay = metadata.period.to?.slice(0, 10);
  if (lastDay === undefined || metadata.provisional_day !== undefined || metadata.incomplete_day !== undefined) return preflight;
  let savedMs: number;
  try {
    savedMs = (await stat(path)).mtimeMs;
  } catch {
    return preflight;
  }
  const saved = tallinnLocalTime(savedMs);
  if (saved > `${lastDay} 23:59:59.999`) return preflight;
  return {
    ...preflight,
    value: {
      ...preflight.value,
      statement_metadata: {
        ...metadata,
        incomplete_day: {
          date: lastDay,
          created_at: new Date(savedMs).toISOString(),
          reason: "early_creation",
          message: `The LHV statement file was saved at ${saved.slice(0, 19)} Tallinn time, before ${lastDay} ended: rows of that day may be missing. Fetch the statement again after the day has ended.`,
        },
      },
    },
  };
}

export async function ensureAccountDimensionExists(
  api: ApiContext,
  accountsDimensionsId: number,
  options: { fresh?: boolean } = {},
): Promise<void> {
  const dimensions = await api.readonly.getAccountDimensions(options);
  if (!dimensions.some(dimension => dimension.id === accountsDimensionsId && !dimension.is_deleted)) {
    const bankIds = new Set((await api.readonly.getBankAccounts().catch(() => [])).map(bank => bank.accounts_dimensions_id));
    const banks = dimensions.filter(dimension => bankIds.has(dimension.id));
    throw new Error(
      `Account dimension ${accountsDimensionsId} not found. Pass the bank account's dimension ID. ${describeAvailableDimensions(banks.length > 0 ? banks : dimensions)}`
    );
  }
}

export function normalizeAccountIdentity(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9]+$/.test(compact)) return undefined;
  return compact.replace(/[a-z]/g, character =>
    String.fromCharCode(character.charCodeAt(0) - 32));
}

function renderAccountIdentity(value: string): string {
  return CANONICAL_ACCOUNT_IDENTITY_REGEX.test(value)
    ? value
    : wrapUntrustedOcr(value) ?? value;
}

function accountBindingValidationError(message: string): Error {
  return Object.assign(new Error(message), { category: "validation_failed" as const });
}

export async function assertStatementAccountMatchesDimension(
  api: ApiContext,
  statementIban: string,
  dimensionId: number,
  options: { fresh?: boolean } = {},
): Promise<void> {
  const bankAccounts = await api.readonly.getBankAccounts(options);
  const selectedRows = bankAccounts.filter(account => account.accounts_dimensions_id === dimensionId);
  if (selectedRows.length === 0) {
    throw accountBindingValidationError(`No bank account record is bound to selected dimension ${dimensionId}`);
  }

  const selectedIdentityByNormalized = new Map<string, string>();
  for (const account of selectedRows) {
    for (const identity of [account.iban_code, account.account_no]) {
      const normalized = normalizeAccountIdentity(identity);
      if (normalized !== undefined && !selectedIdentityByNormalized.has(normalized)) {
        selectedIdentityByNormalized.set(normalized, identity!);
      }
    }
  }
  if (selectedIdentityByNormalized.size === 0) {
    throw accountBindingValidationError(
      `Bank account records bound to selected dimension ${dimensionId} have no usable IBAN or account number`,
    );
  }

  const normalizedStatementIdentity = normalizeAccountIdentity(statementIban);
  if (normalizedStatementIdentity === undefined) {
    throw accountBindingValidationError(
      `Statement account ${renderAccountIdentity(statementIban)} is not a valid ASCII account identity`,
    );
  }
  const statementMatchesSelected = selectedIdentityByNormalized.has(normalizedStatementIdentity);
  const matchingDimensions = new Set<number>();
  for (const account of bankAccounts) {
    const matches = [account.iban_code, account.account_no]
      .some(identity => {
        const normalizedIdentity = normalizeAccountIdentity(identity);
        return normalizedIdentity !== undefined && normalizedIdentity === normalizedStatementIdentity;
      });
    if (!matches) continue;

    const ownerDimensionId: unknown = account.accounts_dimensions_id;
    if (typeof ownerDimensionId !== "number" ||
        !Number.isSafeInteger(ownerDimensionId) ||
        ownerDimensionId <= 0) {
      throw accountBindingValidationError(
        "A matching bank-account record has an invalid dimension identifier",
      );
    }
    matchingDimensions.add(ownerDimensionId);
  }

  const owningDimensions = [...matchingDimensions]
    .filter(ownerDimensionId => ownerDimensionId !== dimensionId)
    .sort((left, right) => left - right);

  if (statementMatchesSelected) {
    if (owningDimensions.length === 0) return;
    throw accountBindingValidationError(
      `Statement account ${renderAccountIdentity(statementIban)} matches selected bank dimension ${dimensionId} ` +
      `but is also bound to other bank dimension(s): ${owningDimensions.join(", ")}.`,
    );
  }

  const selectedIdentities = [...selectedIdentityByNormalized.values()]
    .map(renderAccountIdentity)
    .join(", ");
  const ownerNote = owningDimensions.length > 0
    ? ` The statement account is bound to other bank dimension(s): ${owningDimensions.join(", ")}.`
    : "";
  throw accountBindingValidationError(
    `Statement account ${renderAccountIdentity(statementIban)} does not match selected bank dimension ${dimensionId} ` +
    `(configured identities: ${selectedIdentities}).${ownerNote}`,
  );
}

/**
 * The counterparty-name client rule, shared with the Wise importer: among the
 * `findByName` matches, the single one whose normalized name equals the
 * counterparty's (`exact_name`), else the only match (`single_name_match`).
 * A `single_name_match` only contains the counterparty's name ("Prisma" in
 * "Prisma Print OÜ"): a hint for the owner, never identity; no caller books it.
 * A selection whose stored registry code contradicts `regCode` is dropped.
 * `ambiguous` is true when several clients matched and none was selected;
 * `exact_match_count` counts the normalized-name matches.
 */
export function selectClientByName(
  normalizedName: string,
  matches: readonly Client[],
  regCode?: string | null,
): { selected?: Client; match_type?: ClientResolution["match_type"]; ambiguous: boolean; exact_match_count: number } {
  const exactMatches = matches.filter(client => normalizeCompanyName(client.name) === normalizedName);

  let selected: Client | undefined;
  let matchType: ClientResolution["match_type"];
  if (exactMatches.length === 1) {
    selected = exactMatches[0];
    matchType = "exact_name";
  } else if (matches.length === 1) {
    selected = matches[0];
    matchType = "single_name_match";
  }
  // A name match whose stored registry code contradicts the statement's code
  // is a different legal entity. Both lookup tiers use the same comparison.
  const selectedCode = registryKey(selected?.code);
  if (regCode && selectedCode && selectedCode !== registryKey(regCode)) {
    return { ambiguous: false, exact_match_count: exactMatches.length };
  }
  return selected
    ? { selected, match_type: matchType, ambiguous: false, exact_match_count: exactMatches.length }
    : { ambiguous: matches.length > 1, exact_match_count: exactMatches.length };
}

// Ignore formatting spaces, but preserve non-numeric registry prefixes.
function registryKey(code: string | null | undefined): string | undefined {
  return code?.replace(/\s+/g, "").toUpperCase() || undefined;
}

function indexRegistryCodes(rows: readonly Client[]): Map<string, ClientResolution> {
  const index = new Map<string, ClientResolution>();
  for (const row of rows) {
    const key = registryKey(row.code);
    if (!key || row.is_deleted) continue;
    const prior = index.get(key);
    if (!isLiveClient(row)) {
      if (!prior) index.set(key, { match_type: "deactivated_only" });
    } else if (!row.id || !Number.isSafeInteger(row.id) || row.id < 1 ||
      (prior && prior.match_type !== "deactivated_only" && prior.clients_id !== row.id)) {
      const ids = prior?.candidate_client_ids ?? (prior?.clients_id ? [prior.clients_id] : []);
      if (row.id && Number.isSafeInteger(row.id) && row.id > 0) ids.push(row.id);
      index.set(key, { match_type: "ambiguous_code", candidate_client_ids: ids });
    } else {
      index.set(key, { match_type: "reg_code", clients_id: row.id, matched_client_name: row.name });
    }
  }
  return index;
}

async function resolveClientForEntry(
  api: ApiContext,
  entry: ParsedCamtEntry,
  cache: ClientResolutionCache,
): Promise<ClientResolution> {
  const key = registryKey(entry.counterparty_reg_code);
  if (key) cache.byCode ??= indexRegistryCodes(await api.clients.listAll());
  const codeHit = key ? cache.byCode?.get(key) : undefined;
  // COID does not establish a jurisdiction. A possible check-digit separator
  // warrants review, never automatic linkage across differently formatted IDs.
  const alternate = key && /^\d{7}-?\d$/.test(key)
    ? key.includes("-") ? key.replace("-", "") : `${key.slice(0, 7)}-${key.slice(7)}`
    : undefined;
  const similar = alternate ? cache.byCode?.get(alternate) : undefined;
  if (similar && similar.match_type !== "deactivated_only") {
    const ids = [codeHit, similar].flatMap(hit => hit?.candidate_client_ids ?? (hit?.clients_id ? [hit.clients_id] : []));
    return { match_type: "ambiguous_code", candidate_client_ids: ids };
  }
  if (codeHit?.match_type === "reg_code" || codeHit?.match_type === "ambiguous_code") return codeHit;
  const deactivatedCodeHit = codeHit?.match_type === "deactivated_only";
  const unresolved = (): ClientResolution => deactivatedCodeHit ? { match_type: "deactivated_only" } : {};

  const cacheKey = entry.counterparty_name?.trim().replace(/\s+/g, " ").toLowerCase();
  if (!cacheKey) return unresolved();

  const normalizedName = normalizeCompanyName(entry.counterparty_name);
  if (!normalizedName) return unresolved();

  // The registry code is part of the key: the same name with a different
  // statement code can resolve differently (code-conflict rejection below).
  const nameCacheKey = `${cacheKey}|${entry.counterparty_reg_code ?? ""}`;
  const cached = cache.byName.get(nameCacheKey);
  if (cached) return cached;

  const matches = await api.clients.findByName(entry.counterparty_name!);
  const { selected, match_type: matchType } = selectClientByName(
    normalizedName,
    matches.filter(isLiveClient),
    entry.counterparty_reg_code,
  );
  const deactivatedOnly = !selected?.id && (
    deactivatedCodeHit ||
    selectClientByName(normalizedName, matches.filter(client => !isLiveClient(client)), entry.counterparty_reg_code).selected !== undefined
  );

  const resolution: ClientResolution = selected?.id && matchType === "single_name_match"
    ? { match_type: matchType, possible_client: { id: selected.id, name: selected.name } }
    : selected?.id
    ? {
        clients_id: selected.id,
        match_type: matchType,
        matched_client_name: selected.name,
      }
    : deactivatedOnly ? { match_type: "deactivated_only" } : {};

  cache.byName.set(nameCacheKey, resolution);
  return resolution;
}

/** The journal snapshot could not be read or bound to the bank account: refuse, never treat as empty. */
export class CamtJournalSnapshotError extends Error {
  constructor(readonly code: "journal_snapshot_unavailable" | "camt_bank_account_unresolved", message: string) {
    super(message);
    this.name = "CamtJournalSnapshotError";
  }
}

/**
 * Journals (with postings), bank accounts and the dimension's own bank GL
 * account. `freshBankAccounts`: bypass the bank-account cache, so an execute
 * never reuses the ownership evidence its preview saw (the `x=i` decision).
 */
async function loadCamtJournalSnapshot(
  api: ApiContext,
  accountsDimensionsId: number,
  freshBankAccounts = false,
  /** Journals (with postings) already read by the caller: no journal list read here. */
  journalsRead?: (() => Promise<Journal[]>),
): Promise<CamtJournalSnapshot> {
  let dimensions, bankAccounts, journals;
  try {
    [dimensions, bankAccounts, journals] = await Promise.all([
      api.readonly.getAccountDimensions(),
      freshBankAccounts ? api.readonly.getBankAccounts({ fresh: true }) : api.readonly.getBankAccounts(),
      journalsRead !== undefined ? journalsRead() : api.journals.listAllWithPostings(),
    ]);
  } catch (error) {
    throw new CamtJournalSnapshotError(
      "journal_snapshot_unavailable",
      `The journal snapshot needed to rule out already-booked movements could not be read (${(error as Error).message}). Nothing was imported; retry the dry run.`,
    );
  }
  const accountId: unknown = dimensions.find(dimension => dimension.id === accountsDimensionsId && !dimension.is_deleted)?.accounts_id;
  if (typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId <= 0) {
    throw new CamtJournalSnapshotError(
      "camt_bank_account_unresolved",
      `The bank account of dimension ${accountsDimensionsId} could not be resolved, so existing journals cannot be checked. Nothing was imported.`,
    );
  }
  return {
    journals,
    accountId,
    bankAccounts,
    accountDimensions: dimensions,
    interAccountResolver: (snapshot, ownDimensionIds) => BookingGuard.fromSnapshot(api, snapshot, ownDimensionIds),
  };
}

/**
 * The in-process key of §3.10 pending writes: the company's bank account (the
 * statement IBAN) on this API server, not the API credential, so a switch to
 * another credential of the same company still sees the pending days. Without
 * an IBAN it falls back to the credential.
 */
function camtPendingKey(api: ApiContext, statementIban: string | undefined): string {
  const iban = statementIban?.replace(/\s+/g, "").toUpperCase();
  return iban
    ? `iban\0${String(api.journals.apiBaseUrl ?? "")}\0${iban}`
    : `connection\0${String(api.journals.connectionFingerprint ?? "")}`;
}

/**
 * §3 balance gate (cross-source situations): the statement's would-be creates
 * are allowed only when the closing balance equals the expected ledger balance
 * at its date plus their signed sum, to the cent. No closing balance (the range
 * ends today), a non-EUR one or an unreadable ledger is no pass.
 */
export async function crossSourceBalanceGate(
  api: ApiContext,
  loaded: CamtParseResult,
  accountsDimensionsId: number,
  descriptors: readonly CamtCreateDescriptor[],
  /** The ledger read the descriptors were counted against (execute: the fresh read); else the gate reads it. */
  transactions?: readonly Transaction[],
  /** The journal read made after `transactions` (execute: the pre-write re-check); else the gate reads it. */
  journals?: readonly Journal[],
): Promise<{ readonly pass: true } | { readonly pass: false; readonly reason: string; readonly owner_sentence_et?: string }> {
  // A statement generated before its last day ended has a provisional close.
  const incomplete = loaded.statement_metadata.incomplete_day;
  if (incomplete) return provisionalCloseGate(loaded.statement_metadata.source, incomplete);
  const closing = loaded.statement_metadata.closing_balance;
  if (!closing || !closing.date) {
    return { pass: false, reason: "The statement has no closing balance (its range ends today or the bank gave none), so new rows cannot be checked against it. Not created; import a closed period." };
  }
  const { period, currency } = loaded.statement_metadata;
  const from = camtTallinnDay(period.from);
  const end = closing.date;
  if (loaded.partial_page || loaded.ambiguous_close || closing.amount < 0 ||
      (closing.direction !== "DBIT" && closing.direction !== "CRDT") ||
      end >= todayInTallinn() || (period.to !== undefined && camtTallinnDay(closeExclusiveMidnight(period.to, end)) !== end) ||
      loaded.entries.some(entry => entry.date > end || (from !== undefined && entry.date < from))) {
    return { pass: false, reason: "A complete past range with one signed closing balance on its last Tallinn day is required. Not created." };
  }
  // An LHV row in another currency is held (lhv_currency_mismatch) and outside
  // the EUR balance, as in the adapter's own balance check.
  if (closing.currency !== "EUR" || currency !== "EUR" ||
      loaded.entries.some(entry => entry.currency !== "EUR" && entry.hold?.code !== LHV_CURRENCY_MISMATCH)) {
    return { pass: false, reason: "The statement account, entries and closing balance must all be in EUR. Not created." };
  }
  const pendingCents = descriptors.reduce((sum, descriptor) =>
    sum + (descriptor.entry.direction === "CRDT" ? 1 : -1) * Math.round(descriptor.entry.amount * 100), 0);
  try {
    const dimension = (await api.readonly.getAccountDimensions()).find(entry => entry.id === accountsDimensionsId && !entry.is_deleted);
    if (!dimension) return { pass: false, reason: "The bank dimension could not be read, so the balance check cannot run. Not created." };
    const check = await checkStatementClosingBalance(api, {
      dimensionId: accountsDimensionsId,
      accountId: dimension.accounts_id,
      closing: { amount: closing.amount, direction: closing.direction, date: closing.date, currency: "EUR" },
      fallbackDate: closing.date,
      pendingImportAmount: pendingCents / 100,
      ...(transactions !== undefined ? { transactions } : {}),
      ...(journals !== undefined ? { journals } : {}),
    }, { tolerance: 0, strict: true });
    // Strict: a PROJECT row of unknown direction or an opening balance
    // without a dimension leaves the expected balance incomplete: no pass.
    if (check.within_tolerance) return { pass: true };
    // A sub-cent difference is a measured mismatch (within_tolerance false), not an incomplete check.
    if (check.within_tolerance === null && (!Number.isFinite(check.difference) || Math.round(check.difference * 100) === 0)) {
      return { pass: false, reason: "The balance check is incomplete (a draft bank row of unknown direction, or an opening balance without a dimension), so new rows cannot be checked against the closing balance. Not created; compare the period with the bank statement." };
    }
    // Two numbers, each labelled: the books alone against the closing balance
    // (what statement_balance_check reports) and the books with the held rows.
    const books = roundMoney(check.expected_balance - pendingCents / 100);
    const signed = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
    return {
      pass: false,
      reason: `The balance does not reconcile. The books come to ${books.toFixed(2)} on ${check.balance_date} against the statement's closing balance ` +
        `${check.statement_closing_balance.toFixed(2)}: books minus statement ${signed(roundMoney(books - check.statement_closing_balance))}. ` +
        `With the ${descriptors.length} new row(s) held here (net ${signed(pendingCents / 100)}) the books would come to ${check.expected_balance.toFixed(2)}, ` +
        `which would differ by ${signed(check.difference)}. ` +
        "Nothing new was created: a row the books already hold may be in the list, or one is missing. Compare the period with the bank statement.",
    };
  } catch (error) {
    return { pass: false, reason: `The balance check could not run (${(error as Error).message}). Not created.` };
  }
}

/**
 * The gate's answer for a statement saved before its last day ended (item 7,
 * live 2026-12-19): nothing is created, why this statement is gated, and the
 * two ways out.
 */
function provisionalCloseGate(
  source: CamtStatementMetadata["source"],
  incomplete: NonNullable<CamtStatementMetadata["incomplete_day"]>,
): { readonly pass: false; readonly reason: string; readonly owner_sentence_et: string } {
  const { date } = incomplete;
  const lhv = source === "lhv_mcp";
  const file = lhv ? "This LHV MCP statement" : "This CAMT file";
  const saved = incomplete.reason === "early_creation"
    ? `${file} was saved${incomplete.created_at !== undefined ? ` on ${incomplete.created_at},` : ""} before ${date} ended`
    : incomplete.reason === "invalid_creation_time"
      ? `${file}'s creation time cannot be verified, so ${date} may not have ended when it was saved`
      : `${file} does not cover ${date} to its end`;
  const lead = `Nothing was created. ${saved}, so its closing balance is provisional and later transactions of that day may be missing. ` +
    (lhv
      ? "New LHV MCP rows can only be created against a final closing balance. "
      : `LHV MCP rows are booked on this account within ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days of this statement, so new rows can only be created against a final closing balance. `);
  const exit = lhv
    ? `Way out: after ${date} has ended, fetch the same dates again through LHV MCP (get_account_statement with balances, a complete past range ending yesterday) and preview it with process_bank_input.`
    : "Ways out: fetch the same dates through LHV MCP (get_account_statement with balances, a complete past range ending yesterday, " +
      `starting at least ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days before the first missing row) and preview it with process_bank_input; ` +
      `or download a new CAMT statement after ${date} has ended and preview that.`;
  const owner_sentence_et = lhv
    ? `Midagi ei loodud: see LHV MCP väljavõte salvestati enne, kui ${date} lõppes, seega selle lõppsaldo on esialgne. ` +
      `Pärast ${date} lõppu too samad päevad LHV MCP kaudu uuesti (lõpeb eilsega) ja vaata need process_bank_input eelvaates üle.`
    : `Midagi ei loodud: see CAMT-fail salvestati enne, kui ${date} lõppes, seega selle lõppsaldo on esialgne, ` +
      `ja kontol on ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} päeva sees LHV MCP kaudu tulnud ridu, mistõttu saab uusi ridu luua ainult lõpliku lõppsaldo vastu. ` +
      `Edasi: too samad päevad LHV MCP kaudu (vahemik lõpeb eilsega ja algab vähemalt ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} päeva enne esimest puuduvat rida) ` +
      `ja vaata need process_bank_input eelvaates üle, või laadi pärast ${date} lõppu alla uus CAMT-väljavõte.`;
  return { pass: false, reason: lead + exit, owner_sentence_et };
}

/** Moves every create of a projection that failed the balance gate to review. */
function applyCrossSourceBalanceGate(projection: CamtImportProjection, reason: string, ownerSentenceEt?: string): CamtImportProjection {
  return {
    ...projection,
    descriptors: [],
    skipped: [
      ...projection.skipped,
      ...projection.descriptors.map((descriptor): CamtSkippedRow => ({
        date: descriptor.entry.date,
        amount: descriptor.entry.amount,
        bank_reference: descriptor.entry.bank_reference,
        ...heldRowParty(descriptor.entry),
        duplicate_transaction_ids: [],
        reason,
        ...(ownerSentenceEt !== undefined ? { owner_sentence_et: ownerSentenceEt } : {}),
        skip_code: CROSS_SOURCE_BALANCE_GATE,
      })),
    ],
  };
}

/**
 * Fetch the ledger and drive the pure projection, injecting the api-backed
 * client resolver and progress reporter. The api I/O lives here (adapter
 * layer); the shape-building stays pure in projection.ts.
 */
export async function buildImportProjection(
  api: ApiContext,
  loaded: CamtParseResult,
  accountsDimensionsId: number,
  dateFrom: string | undefined,
  dateTo: string | undefined,
  freshBankAccounts = false,
  skipInterAccountLegs: CamtSkipInterAccountLegs = "none",
  /** The statement's own digest (B3b): it must be retained by an inbox scan, and is left out of the counts. */
  statementDigest?: string,
  /** acknowledged_transfer_legs (owner, this run only). */
  transferLegAcknowledgements: readonly CamtTransferLegAcknowledgement[] = [],
  /** Execute: receives the whole-ledger reads the projection made, for the run's pre-write re-checks. */
  readsOut?: { ledger?: readonly Transaction[]; journals?: readonly Journal[] },
): Promise<CamtImportProjection> {
  const ledgerTransactions = (await api.transactions.listAll()).filter(isNonVoidTransaction);
  const journalCoverage = await loadCamtJournalSnapshot(api, accountsDimensionsId, freshBankAccounts);
  if (readsOut !== undefined) {
    readsOut.ledger = ledgerTransactions;
    readsOut.journals = journalCoverage.journals;
  }
  const pendingKey = camtPendingKey(api, loaded.statement_metadata.iban);
  await resolveRemovedPendingWrites(api, pendingKey, accountsDimensionsId, ledgerTransactions);
  const pendingDays = pendingCamtWriteDays(pendingKey, accountsDimensionsId, ledgerTransactions);
  const projection = await computeCamtImportProjection({
    pendingDays,
    loaded,
    accountsDimensionsId,
    dateFrom,
    dateTo,
    ledgerTransactions,
    journalCoverage,
    resolveClient: (entry, cache) => resolveClientForEntry(api, entry, cache),
    reportProgress: (index, total) => reportProgress(index, total),
    reviewAcknowledgements: readCamtReviewAcknowledgements(),
    skipInterAccountLegs,
    transferLegAcknowledgements,
    ...(statementDigest !== undefined ? { statementDigest } : {}),
    ...(hasRetainedCamtStatement(statementDigest)
      ? { otherStatementOccurrences: (identity: string) => retainedCamtMovementOccurrences(identity, statementDigest) }
      : {}),
  });
  // A row of today the owner listed (provisional_row_ids) is outside the gate:
  // today has no closing balance yet; tomorrow's closed import checks the day.
  const gated = projection.descriptors.filter(descriptor => !isProvisionalOptInCreate(descriptor, loaded));
  if (!projection.crossSourceMode || gated.length === 0) return projection;
  const gate = await crossSourceBalanceGate(api, loaded, accountsDimensionsId, gated);
  if (gate.pass) return projection;
  const held = applyCrossSourceBalanceGate({ ...projection, descriptors: gated }, gate.reason, gate.owner_sentence_et);
  return { ...held, descriptors: projection.descriptors.filter(descriptor => !gated.includes(descriptor)) };
}

/** A create of a row listed in provisional_row_ids, on the statement's provisional day. */
function isProvisionalOptInCreate(descriptor: CamtCreateDescriptor, loaded: CamtParseResult): boolean {
  return descriptor.entry.provisional_opt_in === true && descriptor.entry.date === loaded.statement_metadata.provisional_day;
}

// --- Plan input (planner) ----------------------------------------------------

export function camtNormalizedArgs(
  accountsDimensionsId: number,
  dateFrom: string | undefined,
  dateTo: string | undefined,
  skipInterAccountLegs: CamtSkipInterAccountLegs = "none",
  statementPeriod?: LhvStatementPeriod,
  transferLegAcknowledgements: readonly CamtTransferLegAcknowledgement[] = [],
): PlanRecord {
  return stripUndefinedDeep({
    accounts_dimensions_id: accountsDimensionsId,
    date_from: dateFrom,
    date_to: dateTo,
    // Bound only when set, so a default plan's arguments are unchanged.
    skip_inter_account_legs: skipInterAccountLegs === "none" ? undefined : skipInterAccountLegs,
    statement_period: statementPeriod === undefined ? undefined : {
      from: statementPeriod.from,
      to: statementPeriod.to,
      // Bound only when set (a plan without the opt-in keeps its arguments).
      provisional_row_ids: statementPeriod.provisional_row_ids === undefined ? undefined : lhvProvisionalRowReferences(statementPeriod.provisional_row_ids),
    },
    // Bound only when set, in a canonical order.
    acknowledged_transfer_legs: transferLegAcknowledgements.length === 0 ? undefined : canonicalTransferLegAcknowledgements(transferLegAcknowledgements),
  }) as PlanRecord;
}

/** acknowledged_transfer_legs sorted by movement identity, then journal: the plan-bound form. */
export function canonicalTransferLegAcknowledgements(
  acknowledgements: readonly CamtTransferLegAcknowledgement[],
): CamtTransferLegAcknowledgement[] {
  return acknowledgements
    .map(ack => ({ movement_identity: ack.movement_identity, journal_id: ack.journal_id }))
    .sort((left, right) => left.movement_identity.localeCompare(right.movement_identity) || left.journal_id - right.journal_id);
}

/** #11: the advisory closing-balance note for own-transfer legs this import leaves out. */
export function interAccountSkipNote(projection: CamtImportProjection): string | undefined {
  const legs = projection.skipped.filter(row => row.skip_code === CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT);
  if (legs.length === 0) return undefined;
  const totals = new Map<string, number>();
  for (const row of legs) {
    const currency = row.currency ?? projection.statementMetadata.currency ?? "(unknown currency)";
    totals.set(currency, (totals.get(currency) ?? 0) + toCents(row.amount));
  }
  const amounts = [...totals].map(([currency, cents]) => `${(cents / 100).toFixed(2)} ${currency}`).join(", ");
  return `${legs.length} own-account transfer leg(s) totalling ${amounts} were left out (skip_inter_account_legs), ` +
    "so this account's balance stays off by that amount until the other account's statement is imported and its legs are reconciled.";
}

function withInterAccountSkipNote<T extends { notes: string[] }>(check: T | undefined, projection: CamtImportProjection): T | undefined {
  const note = interAccountSkipNote(projection);
  return check && note ? { ...check, notes: [...check.notes, note] } : check;
}

export function camtPlanFingerprint(projection: CamtImportProjection, normalizedArgs: PlanRecord): string {
  return canonicalPlanJson({
    normalized_args: normalizedArgs,
    statement_iban: projection.statementMetadata.iban,
    commands: projection.descriptors.map((descriptor, index) => ({
      id: camtPlanCommandId(index),
      payload: descriptor.payload,
    })),
    skipped: projection.skipped.map(row => ({
      bank_reference: row.bank_reference,
      date: row.date,
      amount: row.amount,
      reason: row.reason,
      duplicate_transaction_ids: row.duplicate_transaction_ids,
      journal_ids: row.journal_ids,
      review_code: row.review_code,
      skip_code: row.skip_code,
      registry_code: row.registry_code,
      candidate_client_ids: row.candidate_client_ids,
      acknowledged_review: row.acknowledged_review,
    })),
    possible_duplicates: projection.descriptors.map((descriptor, index) => ({
      id: camtPlanCommandId(index),
      matches: descriptor.possibleDuplicateMatches.map(({ id, status, match_reasons }) => ({ id, status, match_reasons })),
    })),
  });
}

function camtReviewCommands(projection: CamtImportProjection): CamtPlanReviewCommand[] {
  return projection.descriptors.map((descriptor, index) => ({
    id: camtPlanCommandId(index),
    category: CAMT_CREATE_CATEGORY,
    reviewProjection: stripUndefinedDeep({
      date: descriptor.entry.date,
      amount: descriptor.entry.amount,
      currency: descriptor.entry.currency,
      direction: descriptor.entry.direction,
      counterparty_name: descriptor.entry.counterparty_name,
      bank_reference: descriptor.entry.bank_reference,
      ref_number: canonicalRefNumber(descriptor.entry.reference_number).value,
      review_note: descriptor.entry.review_note,
      accounts_dimensions_id: descriptor.payload.accounts_dimensions_id,
      clients_id: descriptor.payload.clients_id,
      client_match: descriptor.clientResolution.match_type,
      possible_client: descriptor.clientResolution.possible_client,
    }),
  }));
}

export function issueCamtPlan(
  runtimeSafetyContext: RuntimeSafetyContext,
  snapshot: FileInputSnapshot,
  projection: CamtImportProjection,
  normalizedArgs: PlanRecord,
  source?: FileInputSource,
  sourceOperation: string = FILE_REFERENCE_OPERATIONS.camt,
): string {
  const possibleDuplicateCount = projection.descriptors.filter(d => d.possibleDuplicateMatches.length > 0).length;
  const planInput = buildCamtExecutionPlanInput({
    normalizedArgs,
    sourceIdentity: stripUndefinedDeep({ ...snapshot.identity }) as PlanRecord,
    statementIban: projection.statementMetadata.iban,
    sourcePaths: [source !== undefined ? planBoundFileReference(source, snapshot, sourceOperation) : null],
    reviewCommands: camtReviewCommands(projection),
    fingerprint: camtPlanFingerprint(projection, normalizedArgs),
    counts: {
      total_statement_entries: projection.totalStatementEntries,
      eligible_entries: projection.eligibleEntries,
      filtered_out: projection.filteredOut,
      would_create: projection.descriptors.length,
      skipped: projection.skipped.length,
      possible_duplicates: possibleDuplicateCount,
    },
    totals: camtStatementTotals(projection.parsed.entries),
    exclusions: projection.skipped.map(row => stripUndefinedDeep({
      date: row.date,
      amount: row.amount,
      bank_reference: row.bank_reference,
      reason: row.reason,
      duplicate_transaction_ids: row.duplicate_transaction_ids,
      journal_ids: row.journal_ids,
      review_code: row.review_code,
      skip_code: row.skip_code,
      registry_code: row.registry_code,
      candidate_client_ids: row.candidate_client_ids,
    })),
    reviews: projection.descriptors
      .filter(d => d.possibleDuplicateMatches.length > 0)
      .map(d => stripUndefinedDeep({
        date: d.entry.date,
        amount: d.entry.amount,
        existing_transaction_ids: d.possibleDuplicateMatches.map(match => match.id),
        matches: d.possibleDuplicateMatches.map(({ id, status, match_reasons }) => ({ id, status, match_reasons })),
      })),
  });
  return runtimeSafetyContext.planStore.issue(CAMT_PLAN_DOMAIN, planInput);
}

// --- Closing-balance tripwire ------------------------------------------------

/**
 * Run the advisory closing-balance tripwire for a CAMT statement bound to a
 * bank dimension. Reconciles the statement's CLBD against the ledger and, when
 * `persist` is set (execute mode only), records the closing balance to the
 * statement-balance history. In single-file rules mode the store is
 * unavailable, so the comparison still runs but persistence is skipped with a
 * note. Returns undefined when no usable balance/date anchor is available.
 *
 * FAIL-SAFE: this is an advisory sub-check and must never fail the host import.
 * On execute the persist runs AFTER transactions are already created, so a
 * throw here would report a failure for work that succeeded. Both the
 * comparison and the persist are therefore wrapped so any error degrades to a
 * note instead of propagating.
 */
export async function runStatementBalanceCheck(
  api: ApiContext,
  statement: CamtStatementMetadata,
  accountsDimensionsId: number,
  persist: boolean,
  isExecute: boolean,
  /** Dry run: signed sum of the would-create entries, so the tripwire can fire before execute. */
  pendingImportAmount?: number,
  /** The import's date_to. A statement cut short by it is not recorded as imported through its closing date. */
  dateTo?: string,
): Promise<StatementBalanceCheckResult | undefined> {
  if (statement.incomplete_day) {
    return { persisted: false, comparisonUnavailable: true, notes: [statement.incomplete_day.message] };
  }
  const closing = statement.closing_balance;
  if (!closing) return undefined;
  const balanceDate = closing.date ?? camtDateDay(statement.period.to);
  if (!balanceDate) return undefined;   // no anchor date → cannot reconcile

  const currency = closing.currency ?? "EUR";
  // The statement is authoritative for its own currency. Its observed close
  // can be saved without claiming the EUR ledger agrees with it.
  let observedClosing: StatementBalanceCheckResult["observedClosing"];
  let comparisonUnavailable = false;
  const notes: string[] = [];
  let check: StatementBalanceCheckResult["check"];
  try {
    // The bank GL account backing this dimension (e.g. 1020). The dimension
    // binding was validated upstream; this is a defensive re-read.
    const dimensions = await api.readonly.getAccountDimensions();
    const dimension = dimensions.find(entry => entry.id === accountsDimensionsId && !entry.is_deleted);
    if (!dimension) return { persisted: false, comparisonUnavailable: true, notes: ["Check the bank dimension before reconciling this statement."] };
    const direction = closing.direction === "DBIT" ? "DBIT" : closing.direction === "CRDT" ? "CRDT" : undefined;
    observedClosing = {
      dimension_id: accountsDimensionsId,
      statement_currency: currency,
      statement_closing_balance: roundMoney(direction === "DBIT" ? -Math.abs(closing.amount) : closing.amount),
      balance_date: balanceDate,
    };
    if (currency !== "EUR") {
      notes.push(`FX reconciliation skipped. The statement closes in ${currency} and the ledger is in EUR.`);
    } else {
      check = await checkStatementClosingBalance(api, {
        dimensionId: accountsDimensionsId,
        accountId: dimension.accounts_id,
        closing: { amount: closing.amount, currency, date: balanceDate, ...(direction ? { direction } : {}) },
        fallbackDate: balanceDate,
        ...(!isExecute && pendingImportAmount !== undefined ? { pendingImportAmount } : {}),
      });
      comparisonUnavailable = check.within_tolerance === null;
    }
  } catch (error) {
    comparisonUnavailable = true;
    if (error instanceof EurValuationError) {
      notes.push(`Closing balance unverified. ${error.detail} Check the EUR valuation before reconciling.`);
    } else {
      const cause = error instanceof HttpError
        ? Number.isInteger(error.status) ? `HTTP ${error.status}` : "network error"
        : error instanceof Error && /^(?:Pagination page |Data exceeds \d+ pages |[^:\n]+: (?:pagination timed out|item count \(\d+\) exceeds limit))/.test(error.message)
          ? "incomplete pagination" : "ledger read or validation failure";
      notes.push(`Closing balance unverified (${cause}). Check that the full ledger can be read, then repeat the comparison.`);
    }
  }

  // Dry-run suppression: the dry run reconciles BEFORE the statement's own
  // entries are booked (execute reconciles AFTER), so the expected balance
  // excludes those rows and an out-of-tolerance comparison is expected — not a
  // real discrepancy. Suppress the tolerance warning on dry-run and replace it
  // with an explicit deferral note; all numeric figures are retained. On
  // execute the warning fires as-is when genuinely out of tolerance.
  // With the would-create entries projected in, the dry-run comparison IS the
  // post-import comparison, so the tolerance warning fires as-is.
  if (!isExecute && check?.pending_import_amount !== undefined) {
    notes.push(
      "Dry-run projection: the expected balance includes the entries this import would create " +
      `(net ${check.pending_import_amount?.toFixed(2)}).`,
    );
  } else if (!isExecute && check && check.warnings.length > 0) {
    check.warnings = [];
    notes.push(
      "Closing-balance reconciliation is deferred until execute: the statement's own entries " +
      "are not yet booked, so a dry-run comparison is expected to differ.",
    );
  }

  let persisted = false;
  const observation = check ?? observedClosing;
  if (persist && observation && dateTo !== undefined && observation.balance_date > dateTo) {
    // Rows after date_to were not imported: recording the closing date would
    // make the next suggested fetch start after rows that are still missing.
    notes.push(`The closing balance of ${observation.balance_date} was not stored: date_to ${dateTo} left later rows out of this import.`);
  } else if (persist && observation) {
    try {
      const history = readStatementBalances();
      // Records written by another connection sharing this bundle are ignored;
      // say so, since the persisted history the operator sees is partial.
      const identityWarning = getStatementBalanceIdentityWarning();
      if (identityWarning) (check?.warnings ?? notes).push(identityWarning);
      if (history === null) {
        notes.push(
          "Statement-balance history is not persisted in single-file rules mode (EARVELDAJA_RULES_FILE); " +
          "the closing balance was not stored.",
        );
      } else {
        appendStatementBalance({
          dimensionId: accountsDimensionsId,
          date: observation.balance_date,
          closingBalance: observation.statement_closing_balance,
          currency,
          source: "camt",
          recordedAt: new Date().toISOString(),
        });
        persisted = true;
      }
    } catch (error) {
      notes.push(`closing-balance history could not be persisted: ${(error as Error).message}`);
    }
  }

  return { check, ...(!check && observedClosing ? { observedClosing } : {}),
    ...(comparisonUnavailable ? { comparisonUnavailable: true } : {}), persisted, notes };
}

// --- Execute path ------------------------------------------------------------

export interface CamtExecuteInput {
  readonly source: FileInputSource;
  readonly accountsDimensionsId: number;
  readonly dateFrom: string | undefined;
  readonly dateTo: string | undefined;
  readonly planHandle: string | undefined;
  readonly skipInterAccountLegs?: CamtSkipInterAccountLegs;
  /** LHV MCP statement only: the fetched range; bound into the plan. */
  readonly statementPeriod?: LhvStatementPeriod;
  /** acknowledged_transfer_legs (owner, this run only); bound into the plan. */
  readonly transferLegAcknowledgements?: readonly CamtTransferLegAcknowledgement[];
  /** ADDITIVE: pre-captured immutable snapshot (bank façade). When present the
   * execute path uses it as its single immutable re-read instead of capturing
   * under camt_input, so a bank_input file_ref never re-resolves. */
  readonly snapshot?: FileInputSnapshot;
}

type CamtExecuteResult =
  | { readonly ok: true; readonly execution: CamtImportExecution }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly reason?: SourceReReadFailureReason };

/**
 * The CAMT row lock of one company + bank dimension (in-process waiters share
 * the file lock). `free` is idempotent.
 */
function camtRowLock(lockScope: string, accountsDimensionsId: number) {
  const rowLockPath = resolvePath(
    process.env.EARVELDAJA_LOCK_DIR ?? resolvePath(tmpdir(), "e-arveldaja-mcp-locks"),
    `${createHash("sha256").update(`${lockScope}\0camt\0${accountsDimensionsId}`).digest("hex")}.lock`,
  );
  let releaseRowLock: (() => Promise<void>) | undefined;
  return {
    held: () => releaseRowLock !== undefined,
    acquire: async () => {
      releaseRowLock = await new Promise<() => Promise<void>>((acquired, failed) => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const done = withOwnedFileLock(rowLockPath, async () => {
          acquired(async () => { release(); await done.catch(() => undefined); });
          await held;
        }, { timeoutMs: 30_000, pollMs: 25 });
        done.catch(failed);
      });
    },
    free: async () => {
      const release = releaseRowLock;
      releaseRowLock = undefined;
      await release?.();
    },
  };
}
type CamtRowLock = ReturnType<typeof camtRowLock>;

/**
 * EXECUTE: consume the reviewed plan ONCE, re-read the source immutably, and
 * re-validate source digest / arguments / scope / ledger fingerprint before the
 * first write. Execute the frozen command set through the shared tracker
 * (indeterminate mutation stops at known_object_limit:1), audit each created
 * row, then run the fail-safe closing-balance tripwire (persist on execute).
 */
export async function executeCamtImport(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: CamtExecuteInput,
): Promise<CamtExecuteResult> {
  const { accountsDimensionsId, planHandle } = input;

  // A plan handle is NOT human approval; the stop gates below stay in force.
  if (typeof planHandle !== "string" || planHandle.length === 0) {
    return {
      ok: false,
      code: "plan_handle_required",
      message: "A reviewed execution-plan handle from the CAMT dry run is required to import transactions.",
    };
  }
  // Rows are serialized per company (not per credential) + bank dimension, so
  // two API keys of one company cannot both pass a row's duplicate recheck.
  // The identity lookup and the lock come before the plan is consumed: when
  // either fails, nothing was written and the reviewed plan stays usable.
  let lockScope: string;
  try {
    lockScope = await companyLedgerLockScope(api);
  } catch (error) {
    return { ok: false, code: "company_identity_unavailable", message: (error as Error).message };
  }
  const rowLock = camtRowLock(lockScope, accountsDimensionsId);
  try {
    await rowLock.acquire();
  } catch (error) {
    if (error instanceof LockBusyError) {
      return { ok: false, code: "execution_lock_busy", message: "Another import of this bank account is still running. Nothing was written and the plan was not used." };
    }
    throw error;
  }
  try {
    return await executeLockedCamtImport(api, runtimeSafetyContext, input, planHandle, rowLock);
  } finally {
    await rowLock.free();
  }
}

/**
 * O-S4: the pre-write re-check reads the books again only within this many
 * days of the statement's own dates (entries, period, closing day). Most
 * ledger rules of the import look at most 14 days away from a statement date
 * (settlement window 7, bank-posting scan 7, a left-out neighbour 14), but
 * some match on any date (a bank reference on a journal, the bank-reference
 * duplicate check, `lhv_booked_row_mismatch`). The rest of the ledger comes
 * from the run's one whole read before the plan check, updated with the
 * run's own rows. Residual: a concurrent write by someone else dated more
 * than this margin from every statement date is not re-checked before the
 * write (it is seen only if it existed at the whole read).
 */
export const CAMT_RECHECK_MARGIN_DAYS = 35;

/** Astra r2 B2: a whole re-read did not list a record a window read of the run had listed. */
const CAMT_LEDGER_READS_DISAGREE = "ledger_reads_disagree";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
function shiftIsoDay(day: string, days: number): string {
  const shifted = new Date(toUtcDay(day) + days * 86_400_000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

/** The date range the pre-write re-check reads again; undefined (read everything) when the statement has no dates. */
export function camtRecheckWindow(loaded: {
  readonly entries: readonly { readonly date: string }[];
  readonly statement_metadata: Pick<CamtParseResult["statement_metadata"], "period" | "closing_balance">;
}): { start_date: string; end_date: string } | undefined {
  const { period, closing_balance: closing } = loaded.statement_metadata;
  const days = [...loaded.entries.map(entry => entry.date), period.from?.slice(0, 10), period.to?.slice(0, 10), closing?.date]
    .filter((day): day is string => typeof day === "string" && ISO_DAY.test(day) && Number.isFinite(toUtcDay(day)))
    .sort();
  if (days.length === 0) return undefined;
  return { start_date: shiftIsoDay(days[0]!, -CAMT_RECHECK_MARGIN_DAYS), end_date: shiftIsoDay(days[days.length - 1]!, CAMT_RECHECK_MARGIN_DAYS) };
}

/**
 * The whole read with the window replaced by a fresh read of it. A record the
 * fresh read no longer lists in the window keeps its earlier copy (fail
 * closed: it may still book a movement); a fresh record outside the window
 * (a server ignoring the range) is not used.
 */
export function mergeRecheckWindow<T extends { id?: number }>(
  whole: readonly T[],
  fresh: readonly T[],
  inWindow: (record: T) => boolean,
): T[] {
  const freshInWindow = fresh.filter(inWindow);
  const freshById = new Map(freshInWindow.flatMap(record => record.id !== undefined ? [[record.id, record] as const] : []));
  // The whole read's order is kept (later checks compare candidate lists in order); new records follow.
  const merged = whole.map(record => record.id !== undefined ? freshById.get(record.id) ?? record : record);
  const wholeIds = new Set(whole.flatMap(record => record.id !== undefined ? [record.id] : []));
  return [...merged, ...freshInWindow.filter(record => record.id === undefined || !wholeIds.has(record.id))];
}

const transactionReadState = (row: Transaction) => `${row.status ?? ""}|${row.is_deleted === true}`;
const journalReadState = (journal: Journal) => `${journal.registered === true}|${journal.is_deleted === true}`;

/** Why a row of the plan was not written, by the stop code (the balance gate keeps its own measured reason). */
const CAMT_STOP_REASONS: Readonly<Record<string, string>> = {
  duplicate_appeared: "A row with this movement's bank reference appeared in the books after the preview.",
  poisoned_marker_appeared: "A stored row with a contradictory import marker for this movement appeared after the preview.",
  [LHV_BOOKED_ROW_MISMATCH]: "A stored LHV row took this movement's bank reference with another amount, currency or date after the preview.",
  partial_legacy_appeared: "An older aggregate row of this movement's group appeared in the books after the preview.",
  changed_since_preview: "The books changed after the preview: this movement is now matched, ambiguous or on a held day.",
  possible_duplicate_changed: "The possible duplicates of this movement changed after the preview.",
  camt_iban_ownership_changed: "The counterparty IBAN is now one of the company's own bank accounts.",
  journal_coverage_appeared: "A journal that may book this movement appeared after the preview.",
  camt_lossy_identity_ambiguous: "Another statement row now shares this movement's shortened identity.",
  journal_snapshot_unavailable: "The journals could not be read before this write.",
  [CAMT_LEDGER_READS_DISAGREE]: "The whole ledger read before this write did not list a row or journal the date-range read had just listed: the lists disagree, so the closing balance cannot rule out a replay. Nothing was written for this row; run a fresh dry run.",
  camt_bank_account_unresolved: "The bank account of the dimension could not be resolved before this write.",
  preparation_failed: "The check before this write failed.",
  mutation_outcome_unknown: "The create was sent but ended without a confirmed outcome: the row may exist. Do not create it by hand. No created id came back, so the days within the settlement window stay held for the rest of this server session, even once a matching row is listed; check the ledger and settle it before a new session and a fresh dry run.",
  mutation_result_invalid: "The create was sent but its answer could not be read: the row may exist. Do not create it by hand. No usable created id came back, so the days within the settlement window stay held for the rest of this server session, even once a matching row is listed; check the ledger and settle it before a new session and a fresh dry run.",
  mutation_rejected: "The API rejected the create: nothing was written for this row. Correct the cause and run a fresh dry run.",
  mutation_result_limit_exceeded: "The create answer named more objects than expected; check the books before anything else.",
};

/** The rows of a run that were not written, with the stop code and reason (O-S3). */
function camtUnwrittenRows(
  descriptors: readonly CamtCreateDescriptor[],
  report: PlanExecutionReport,
  stopReasons: ReadonlyMap<number, string>,
): CamtUnwrittenRow[] {
  const partitions = report.command_partitions;
  const byId = new Map<string, { status: CamtUnwrittenRow["status"]; code: string }>();
  const stopCode = report.stop_reason?.code;
  // A command not attempted carries the code that stopped the run.
  for (const item of partitions.failed) byId.set(item.command_id, { status: "failed", code: item.code ?? stopCode ?? item.category });
  for (const item of partitions.indeterminate) byId.set(item.command_id, { status: "indeterminate", code: item.code ?? stopCode ?? item.category });
  for (const item of partitions.not_attempted) byId.set(item.command_id, { status: "not_attempted", code: stopCode ?? item.category });
  return descriptors.flatMap((descriptor, index) => {
    const commandId = camtPlanCommandId(index);
    const state = byId.get(commandId);
    if (state === undefined) return [];
    const reason = state.status === "not_attempted"
      ? `Not attempted: the run stopped at an earlier row (${state.code}); nothing was sent for this row.`
      : stopReasons.get(index) ?? CAMT_STOP_REASONS[state.code] ?? `Not written (${state.code}).`;
    return [{
      command_id: commandId,
      date: descriptor.entry.date,
      amount: descriptor.entry.amount,
      direction: descriptor.entry.direction,
      ...(descriptor.entry.bank_reference !== undefined ? { bank_reference: descriptor.entry.bank_reference } : {}),
      status: state.status,
      code: state.code,
      reason,
    }];
  });
}

/** executeCamtImport after the row lock is taken; the lock is released when the commands end. */
async function executeLockedCamtImport(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: CamtExecuteInput,
  planHandle: string,
  rowLock: CamtRowLock,
): Promise<CamtExecuteResult> {
  const { source, accountsDimensionsId, dateFrom, dateTo } = input;
  const preloadedSnapshot = input.snapshot;
  const skipInterAccountLegs = input.skipInterAccountLegs ?? "none";
  const transferLegAcknowledgements = input.transferLegAcknowledgements ?? [];
  const normalizedArgs = camtNormalizedArgs(accountsDimensionsId, dateFrom, dateTo, skipInterAccountLegs, input.statementPeriod, transferLegAcknowledgements);
  let storedPlan;
  try {
    storedPlan = runtimeSafetyContext.planStore.consume(planHandle, CAMT_PLAN_DOMAIN);
  } catch (error) {
    if (error instanceof PlanStoreError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }

  // One immutable read of the reviewed source, reused for the digest check
  // and the re-parse.
  let snapshot: FileInputSnapshot;
  let preflight: CamtPreflightResult;
  try {
    ({ snapshot, preflight } = await loadCamt053SnapshotAndPreflight(
      source, runtimeSafetyContext, preloadedSnapshot, storedSourceBindings(storedPlan.privatePayload)[0],
      input.statementPeriod !== undefined ? { statementPeriod: input.statementPeriod } : {},
    ));
  } catch (error) {
    if (error instanceof LhvStatementRefusedError) return { ok: false, code: error.code, message: error.message };
    if (error instanceof FileInputSnapshotError) {
      const { reason, message } = describeSourceReReadFailure(error.code);
      return { ok: false, code: "plan_drift", reason, message: `The CAMT source could not be re-read to match the reviewed plan: ${message}.` };
    }
    throw error;
  }
  if (!preflight.ok) throw new CamtPreflightRejectedError(preflight.source, preflight.rejected_fields);
  const loaded = preflight.value;

  try {
    assertFileInputSnapshotIdentity(snapshot, storedPlan.sourceIdentities[0], {
      allowedExtensions: CAMT_INPUT_EXTENSIONS,
      maxSize: CAMT_MAX_FILE_SIZE,
    });
  } catch (error) {
    if (!(error instanceof FileInputSnapshotError)) throw error;
    return {
      ok: false,
      code: "plan_drift",
      reason: describeSourceReReadFailure(error.code).reason,
      message: error.code === "file_input_changed"
        ? "The CAMT source file (bytes or location) changed since the plan was reviewed."
        : "The reviewed CAMT plan's source identity is invalid.",
    };
  }
  if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
    return { ok: false, code: "plan_drift", message: "The import arguments changed since the plan was reviewed." };
  }

  // Fresh reads: the bank-account binding may have changed since the preview.
  await ensureAccountDimensionExists(api, accountsDimensionsId, { fresh: true });
  await assertStatementAccountMatchesDimension(api, loaded.statement_metadata.iban, accountsDimensionsId, { fresh: true });

  let projection: CamtImportProjection;
  /** The run's one whole-ledger read (O-S4): the pre-write re-checks read only the window again. */
  const wholeReads: { ledger?: readonly Transaction[]; journals?: readonly Journal[] } = {};
  try {
    api.transactions.invalidateListCache();
    api.journals.invalidateListCache();
    api.clients.invalidateListCache();
    // Uncached bank accounts: a changed `x=i` decision changes a stored
    // description, which the fingerprint compare below reports as plan_drift.
    projection = await buildImportProjection(api, loaded, accountsDimensionsId, dateFrom, dateTo, true, skipInterAccountLegs, snapshot.identity.digest_sha256, transferLegAcknowledgements, wholeReads);
  } catch (error) {
    if (error instanceof CamtJournalSnapshotError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
  const storedFingerprint = isRecord(storedPlan.privatePayload)
    ? storedPlan.privatePayload.fingerprint
    : undefined;
  if (typeof storedFingerprint !== "string" ||
    storedFingerprint !== camtPlanFingerprint(projection, normalizedArgs)) {
    return { ok: false, code: "plan_drift", message: "The reviewed CAMT plan no longer matches the current ledger and source." };
  }

  const createdApiIdByIndex = new Map<number, number>();
  const completedIndices = new Set<number>();
  // The statement does not change during the run: its keys are rendered once, not before every write.
  const identityCache = createCamtIdentityCache();
  const exactKeyOccurrences = findExactKeyOccurrences(projection.parsed.entries, accountsDimensionsId, identityCache);
  // The duplicate rechecks and the creates run under one lock per company +
  // bank dimension (in-process queue plus file lock), taken before the plan
  // was consumed and held to the end of the run. A concurrent execute of the
  // same statement then reads the ledger only after this run's creates
  // landed, instead of both passing on the same ledger.
  // §3.6: an UNCACHED ledger and journal read under the lock before EVERY
  // write: a row or journal booked elsewhere (UI, another process, an earlier
  // import whose row became visible only now) since the plan review blocks its
  // row. The rows this run created are merged in, so a row the API does not
  // list yet still counts.
  interface FreshRunState {
    readonly possible: ReturnType<typeof buildPossibleDuplicateLookup>;
    readonly lookup: ReturnType<typeof buildDuplicateLookup>;
    /** The fresh ledger without this run's own rows. */
    readonly external: readonly Transaction[];
    readonly lossyKeys: ReadonlySet<string>;
    readonly partial: ReadonlySet<ParsedCamtEntry>;
    readonly coverageContext: ReturnType<typeof buildCamtJournalCoverageContext>;
    readonly bankAccounts: CamtJournalSnapshot["bankAccounts"];
    /** §3.6: entries whose day or cross-source decision differs on the fresh ledger. */
    readonly changedSincePreview: ReadonlySet<ParsedCamtEntry>;
    readonly crossSourceMode: boolean;
    /** Entries whose create relies on the closing balance to rule out a replay (Astra high B2). */
    readonly residualOverlap: ReadonlySet<ParsedCamtEntry>;
  }
  /** The measured reason of a stop, by command index (the balance gate's text). */
  const stopReasons = new Map<number, string>();
  const createdThisRun: Transaction[] = [];
  /** The descriptors of createdThisRun, in the same order. */
  const createdDescriptors: CamtCreateDescriptor[] = [];
  /** createdThisRun rows the latest fresh read did not list (an unknown id counts as unlisted). */
  let unlistedCreated: CamtCreateDescriptor[] = [];
  /** The latest fresh read: the balance gate counts unlistedCreated against this same read. */
  let latestListed: Transaction[] = [];
  /** Tags this run's pending records: they do not hold its own later rows. */
  const runToken = {};
  const recheckWindow = camtRecheckWindow(loaded);
  const inRecheckWindow = (day: string | undefined) =>
    recheckWindow !== undefined && day !== undefined && day >= recheckWindow.start_date && day <= recheckWindow.end_date;
  /** The latest journal read of the re-check (whole read merged with the window), for the balance gate. */
  let latestJournals: readonly Journal[] | undefined;
  /**
   * Astra r2 B2: the ids a window read of this run listed. The merged reads
   * become the run's whole read after every refresh, so a lagging whole list
   * cannot drop a record a window read saw; a whole read that does not list
   * one stops the write (the lists disagree).
   */
  const windowSeenTransactionIds = new Set<number>();
  const windowSeenJournalIds = new Set<number>();
  const unlistedWindowSeen = (seen: ReadonlySet<number>, fresh: readonly { id?: number }[], own: ReadonlySet<number | undefined> = new Set()) => {
    const freshIds = new Set(fresh.map(record => record.id));
    return [...seen].some(id => !freshIds.has(id) && !own.has(id));
  };
  /**
   * `whole` (Astra high B2): read the whole ledger and journal lists again,
   * not only the window, and make them the run's whole read. Used before a
   * create that relies on the closing balance to rule out a replay: a row
   * outside the window (a late older posting) changes the opening balance the
   * gate compares. A record the whole read no longer lists keeps its earlier copy.
   */
  const loadFreshRunState = async (options: { readonly whole?: boolean } = {}): Promise<FreshRunState | { readonly error_code: string }> => {
    const whole = options.whole === true;
    api.transactions.invalidateListCache();
    // O-S4: within the statement window a fresh read; outside it the run's
    // whole read (no row of it can match or hold a statement row).
    let merged: Transaction[];
    if (recheckWindow !== undefined && wholeReads.ledger !== undefined) {
      const fresh = whole ? await api.transactions.listAll() : await api.transactions.listAll(recheckWindow);
      if (whole) {
        if (unlistedWindowSeen(windowSeenTransactionIds, fresh, new Set(createdThisRun.map(row => row.id)))) {
          return { error_code: CAMT_LEDGER_READS_DISAGREE };
        }
      } else {
        for (const row of fresh) if (row.id !== undefined && inRecheckWindow(row.date)) windowSeenTransactionIds.add(row.id);
      }
      // Astra final B1: a record both reads list with another status stops the run.
      if (readsConflictOnState(wholeReads.ledger, whole ? fresh : fresh.filter(row => inRecheckWindow(row.date)), transactionReadState, new Set(createdThisRun.map(row => row.id)))) {
        return { error_code: CAMT_LEDGER_READS_DISAGREE };
      }
      merged = mergeRecheckWindow(wholeReads.ledger, fresh, whole ? () => true : row => inRecheckWindow(row.date));
      wholeReads.ledger = merged;
    } else {
      merged = await api.transactions.listAll();
    }
    const listed = merged.filter(isNonVoidTransaction);
    latestListed = listed;
    const listedIds = new Set(listed.map(row => row.id));
    // A create without a usable id (-1) is listed when a row of its payload
    // (dimension, date, cents, description) is, one listed row per create.
    const knownIds = new Set(createdThisRun.map(row => row.id).filter(id => id !== -1));
    const claimed = new Set<number>();
    const listedAs = createdThisRun.map(row => {
      if (row.id !== -1) return listedIds.has(row.id) ? row.id : undefined;
      const twin = listed.find(other => other.id !== undefined && !knownIds.has(other.id) && !claimed.has(other.id) &&
        other.accounts_dimensions_id === row.accounts_dimensions_id && other.date === row.date &&
        centsKey(other.amount) === centsKey(row.amount) && (other.description ?? null) === (row.description ?? null));
      if (twin?.id !== undefined) claimed.add(twin.id);
      return twin?.id;
    });
    const ledger = [...listed, ...createdThisRun.filter((_, i) => listedAs[i] === undefined)];
    unlistedCreated = createdDescriptors.filter((_, i) => listedAs[i] === undefined);
    const lookup = buildDuplicateLookup(ledger, accountsDimensionsId);
    const entries = projection.parsed.entries;
    const lossyKeys = findLossyIdentityConflicts(entries, lookup, accountsDimensionsId, identityCache);
    const freshEntries = entries.map(entry => {
      const ids = findDuplicateTransactionIds(
        entry, lookup, projection.repeatedBankReferences, accountsDimensionsId,
        exactKeyOccurrences.get(buildBatchDuplicateKey(entry)),
        identityCache,
      );
      return { ...entry, duplicate: ids.length > 0, duplicate_transaction_ids: ids };
    });
    // The rows this run created belong to their own entries: possible
    // duplicates are compared against the ledger as the preview saw it,
    // apart from them (a run's identical second leg is not its own duplicate).
    const ownIds = new Set([...createdThisRun.map(row => row.id), ...claimed]);
    const external = ledger.filter(row => !ownIds.has(row.id));
    const possible = buildPossibleDuplicateLookup(external, accountsDimensionsId);
    const partialFresh = findPartialLegacyEntries(freshEntries, lookup, accountsDimensionsId, possible, identityCache);
    const partial = new Set(entries.filter((_, index) => partialFresh.has(freshEntries[index]!)));
    api.journals.invalidateListCache();
    let snapshot: CamtJournalSnapshot;
    let journalsDisagree = false;
    try {
      // Read after the transactions (the balance gate's order, O-S2).
      const wholeJournals = wholeReads.journals;
      snapshot = await loadCamtJournalSnapshot(
        api, accountsDimensionsId, projection.descriptors.some(descriptor => descriptor.counterparty_iban_omitted === true),
        recheckWindow !== undefined && wholeJournals !== undefined
          ? async () => {
            const fresh = whole ? await api.journals.listAllWithPostings() : await api.journals.listAllWithPostings(recheckWindow);
            if (whole) journalsDisagree = unlistedWindowSeen(windowSeenJournalIds, fresh);
            else for (const journal of fresh) if (journal.id !== undefined && inRecheckWindow(journal.effective_date)) windowSeenJournalIds.add(journal.id);
            if (readsConflictOnState(wholeJournals, whole ? fresh : fresh.filter(journal => inRecheckWindow(journal.effective_date)), journalReadState)) journalsDisagree = true;
            return mergeRecheckWindow(wholeJournals, fresh, whole ? () => true : journal => inRecheckWindow(journal.effective_date));
          }
          : undefined,
      );
      latestJournals = snapshot.journals;
      if (wholeJournals !== undefined) wholeReads.journals = snapshot.journals;
    } catch (error) {
      if (error instanceof CamtJournalSnapshotError) return { error_code: error.code };
      throw error;
    }
    if (journalsDisagree) return { error_code: CAMT_LEDGER_READS_DISAGREE };
    const coverageContext = buildCamtJournalCoverageContext({
      snapshot,
      dimensionId: accountsDimensionsId,
      entries,
      ledgerTransactions: ledger,
    });
    // §3.6: the cross-source matching and the day rule again, on the fresh
    // ledger, before every create. A descriptor of the preview whose entry is
    // now matched, ambiguous or on a held day is not written. The rows this
    // run created belong to their own entries, so they are left out here: the
    // preview's decision is redone on the ledger as it now is apart from them.
    const externalLookup = buildDuplicateLookup(external, accountsDimensionsId);
    const externalEntries = entries.map(entry => {
      const ids = findDuplicateTransactionIds(
        entry, externalLookup, projection.repeatedBankReferences, accountsDimensionsId,
        exactKeyOccurrences.get(buildBatchDuplicateKey(entry)),
        identityCache,
      );
      return { ...entry, duplicate: ids.length > 0, duplicate_transaction_ids: ids };
    });
    const freshParsed = { ...projection.parsed, entries: externalEntries };
    // LHV MCP rows that appeared in range since the preview make it cross-source too.
    const crossSourceMode = projection.crossSourceMode ||
      isCrossSourceSituation(entries, external, accountsDimensionsId, projection.statementMetadata.period);
    const crossSource = applyCrossSourceMatches(freshParsed, external, accountsDimensionsId, crossSourceMode);
    await resolveRemovedPendingWrites(api, camtPendingKey(api, loaded.statement_metadata.iban), accountsDimensionsId, listed, { excludeRun: runToken });
    const dayHolds = computeCamtDayHolds({
      parsed: crossSource.parsed,
      entries: crossSource.parsed.entries.filter(entry => (!dateFrom || entry.date >= dateFrom) && (!dateTo || entry.date <= dateTo)),
      pendingDays: pendingCamtWriteDays(camtPendingKey(api, loaded.statement_metadata.iban), accountsDimensionsId, listed, { excludeRun: runToken }),
    });
    const changedSincePreview = new Set<ParsedCamtEntry>();
    const residualOverlap = new Set<ParsedCamtEntry>();
    crossSource.parsed.entries.forEach((freshEntry, index) => {
      if (crossSource.residual.has(freshEntry)) residualOverlap.add(entries[index]!);
      // dayHoldFor: the provisional day does not hold a row listed in
      // provisional_row_ids; a possible-duplicate change of such a row is
      // caught by the possible_duplicate_changed check below.
      if (crossSource.proofs.has(freshEntry) || crossSource.ambiguous.has(freshEntry) || dayHoldFor(dayHolds.get(freshEntry.date), freshEntry) !== undefined) {
        changedSincePreview.add(entries[index]!);
      }
    });
    return { lookup, external, possible, lossyKeys, partial, coverageContext, bankAccounts: snapshot.bankAccounts, changedSincePreview, crossSourceMode, residualOverlap };
  };
  const executionReport = await executeCamtCommands({
    count: projection.descriptors.length,
    prepareIndex: async index => {
      if (!rowLock.held()) await rowLock.acquire();
      const descriptor = projection.descriptors[index]!;
      let fresh = await loadFreshRunState();
      if ("error_code" in fresh) return { outcome: "drift", error_code: fresh.error_code };
      // Astra high B2: a create the balance gate must clear of a plausible
      // replay is checked against the whole ledger read again (once), also
      // when the candidate first appeared in the window read.
      if (fresh.crossSourceMode && fresh.residualOverlap.has(descriptor.entry) && recheckWindow !== undefined &&
          !isProvisionalOptInCreate(descriptor, loaded)) {
        fresh = await loadFreshRunState({ whole: true });
        if ("error_code" in fresh) return { outcome: "drift", error_code: fresh.error_code };
      }
      const { lookup, lossyKeys, partial, coverageContext, bankAccounts, changedSincePreview, crossSourceMode } = fresh;
      // The projection's holds, on the fresh ledger: a lossy key now shared
      // by competing entries, and a stored row with a poisoned marker.
      if (lossyKeys.has(descriptor.batchDuplicateKey)) {
        return { outcome: "drift", error_code: "camt_lossy_identity_ambiguous" };
      }
      const duplicateIds = findDuplicateTransactionIds(
        descriptor.entry, lookup, projection.repeatedBankReferences, accountsDimensionsId,
        exactKeyOccurrences.get(buildBatchDuplicateKey(descriptor.entry)),
        identityCache,
      );
      if (duplicateIds.length > 0) return { outcome: "drift", error_code: "duplicate_appeared" };
      if (findPoisonedMarkerHolds(descriptor.entry, lookup).length > 0) {
        return { outcome: "drift", error_code: "poisoned_marker_appeared" };
      }
      // A stored LHV row that took this row's bank reference with another
      // amount, currency or date since the preview (as the projection holds it).
      if (lhvBookedRowMismatches(descriptor.entry, fresh.external, accountsDimensionsId).length > 0) {
        return { outcome: "drift", error_code: LHV_BOOKED_ROW_MISMATCH };
      }
      // The group-level partial-legacy check: an old aggregate row of this
      // entry's split group may have appeared too.
      if (partial.has(descriptor.entry)) {
        return { outcome: "drift", error_code: "partial_legacy_appeared" };
      }
      // §3.6: the day holds and the cross-source matching on the fresh ledger
      // (after the specific identity checks above, which keep their own codes;
      // before the possible-duplicate comparison, which a row of the other
      // source would also change).
      if (changedSincePreview.has(descriptor.entry)) return { outcome: "drift", error_code: "changed_since_preview" };
      // Reference-less charges have no exact key. Compare the same candidates
      // reviewed in the preview, using only rows present before this run.
      const matches = findPossibleDuplicateMatches(descriptor.entry, fresh.possible);
      const current = matches.length >= (descriptor.refLessOccurrence ?? 1) ? matches : [];
      if (current.length !== descriptor.possibleDuplicateMatches.length ||
          current.some((row, i) => row.id !== descriptor.possibleDuplicateMatches[i]?.id ||
            row.status !== descriptor.possibleDuplicateMatches[i]?.status ||
            row.match_reasons.join("|") !== descriptor.possibleDuplicateMatches[i]?.match_reasons.join("|"))) {
        return { outcome: "drift", error_code: "possible_duplicate_changed" };
      }
      // An `x=i` row needs fresh proof that its counterparty is still not an
      // own account (one may have been added since the projection).
      if (
        descriptor.counterparty_iban_omitted &&
        !isCamtIbanOmissionEligible(
          camtIbanOmissionEvidence(bankAccounts, projection.statementMetadata.iban),
          descriptor.entry.counterparty_iban,
        )
      ) {
        return { outcome: "drift", error_code: "camt_iban_ownership_changed" };
      }
      // A journal booked elsewhere since the review (manual entry, the other
      // side of an own transfer).
      const coverage = classifyCamtJournalCoverage(descriptor.entry, coverageContext);
      if (coverage.kind !== "none") return { outcome: "drift", error_code: "journal_coverage_appeared" };
      // §3 balance gate, under the lock before every write: the fresh books
      // (rows this run created included) plus the rows still to create must
      // equal the closing balance. A row of this plan not created stops it.
      // A row listed in provisional_row_ids is outside the gate (today has no
      // closing balance); the next closed import of its day checks it.
      if (crossSourceMode && !isProvisionalOptInCreate(descriptor, loaded)) {
        // Rows this run created that the API does not list yet are still pending
        // in the books the gate reads.
        const gate = await crossSourceBalanceGate(api, loaded, accountsDimensionsId,
          [...unlistedCreated, ...projection.descriptors.slice(index)].filter(other => !isProvisionalOptInCreate(other, loaded)), latestListed, latestJournals);
        if (!gate.pass) {
          stopReasons.set(index, gate.reason);
          return { outcome: "drift", error_code: CROSS_SOURCE_BALANCE_GATE };
        }
      }
      return { outcome: "ready" };
    },
    mutateIndex: async index => {
      const descriptor = projection.descriptors[index]!;
      const direction = descriptor.entry.direction === "CRDT" ? "incoming" : "outgoing";
      let response: Awaited<ReturnType<typeof createBankTransaction>>;
      try {
        response = await createBankTransaction(api, descriptor.payload, direction);
      } catch (error) {
        // A definitive rejection (HTTP 4xx other than 408) wrote nothing: a
        // failed command, not an unknown outcome (N3).
        if (classifyMutationFailure(error) === "definitive") {
          const status = error instanceof HttpError ? error.status : undefined;
          stopReasons.set(index, `The API rejected the create${status !== undefined ? ` (HTTP ${status})` : ""}: nothing was written for this row. Correct the cause and run a fresh dry run.`);
          return { outcome: "failed", error_code: "mutation_rejected", mutation_occurred: false };
        }
        // §3.10: the row may still land; hold its day in this process until a
        // fresh read shows it. Recorded before the row lock is released.
        recordPendingCamtWrite({
          key: camtPendingKey(api, loaded.statement_metadata.iban),
          dimension: accountsDimensionsId,
          date: descriptor.entry.date,
          amount: descriptor.entry.amount,
          description: descriptor.payload.description,
        });
        throw error;
      }
      let createdId: ReturnType<typeof decodeApiResponseCritical>["created_object_id"];
      try {
        createdId = decodeApiResponseCritical(response).created_object_id;
      } catch (error) {
        // The POST succeeded but its answer does not decode: the row may
        // exist, so its day is pending exactly like an indeterminate write.
        recordPendingCamtWrite({
          key: camtPendingKey(api, loaded.statement_metadata.iban),
          dimension: accountsDimensionsId,
          date: descriptor.entry.date,
          amount: descriptor.entry.amount,
          description: descriptor.payload.description,
        });
        throw error;
      }
      logAudit({
        tool: "import_camt053", action: "IMPORTED", entity_type: "transaction",
        entity_id: createdId,
        summary: `Imported ${descriptor.entry.source === "lhv" ? "LHV MCP" : "CAMT"} transaction ${descriptor.entry.amount} ${descriptor.entry.currency} on ${descriptor.entry.date}`,
        details: { date: descriptor.entry.date, amount: descriptor.entry.amount, type: direction === "incoming" ? "D" : "C", source_direction: descriptor.entry.direction, description: descriptor.entry.description, counterparty: descriptor.entry.counterparty_name, bank_reference: descriptor.entry.bank_reference },
      });
      completedIndices.add(index);
      // The row exists now whether or not a usable id came back; -1 stands in
      // for an unknown id (the lookup only needs a truthy id to hold a key).
      const knownId = typeof createdId === "number" && Number.isSafeInteger(createdId) && createdId > 0 ? createdId : -1;
      // Merged into every later fresh read of this run, so a later row sees it
      // even before the API lists it.
      createdThisRun.push({ ...descriptor.payload, id: knownId, status: "PROJECT", accounts_dimensions_id: accountsDimensionsId } as Transaction);
      createdDescriptors.push(descriptor);
      // §3.10 beyond this run: until a fresh list read shows the row (by id, or
      // by payload when no usable id came back), a later import in this process
      // treats its day as pending; the API list can lag the POST.
      recordPendingCamtWrite({
        key: camtPendingKey(api, loaded.statement_metadata.iban),
        dimension: accountsDimensionsId,
        date: descriptor.entry.date,
        amount: descriptor.entry.amount,
        description: descriptor.payload.description,
        ...(knownId > 0 ? { transactionId: knownId } : {}),
        run: runToken,
      });
      if (typeof createdId === "number" && Number.isSafeInteger(createdId) && createdId > 0) {
        createdApiIdByIndex.set(index, createdId);
        return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: createdId, outcome: "created" }] };
      }
      return { outcome: "completed" };
    },
  }).finally(rowLock.free);

  const createdIndices = [...completedIndices].sort((left, right) => left - right);
  const results = createdIndices.map(index =>
    camtResultRow(projection.descriptors[index]!, "created", createdApiIdByIndex.get(index)));
  const possibleDuplicates = createdIndices
    .filter(index => projection.descriptors[index]!.possibleDuplicateMatches.length > 0)
    .map(index => camtPossibleDuplicateRow(projection.descriptors[index]!, createdApiIdByIndex.get(index)));

  // Run after the mutations so the freshly-imported (still PROJECT) rows are
  // reflected in the expected balance, and persist the closing balance.
  const statementBalanceCheck = withInterAccountSkipNote(await runStatementBalanceCheck(
    api, loaded.statement_metadata, accountsDimensionsId,
    executionReport.status === "completed" && completedIndices.size > 0,
    true,
    undefined,
    dateTo,
  ), projection);

  const unwritten = camtUnwrittenRows(projection.descriptors, executionReport, stopReasons);
  // provisional_row_ids: report as created only the listed rows this run wrote,
  // and each other listed row by what happened to its command (astra r2 N3).
  const unwrittenStatus = new Map(unwritten.flatMap(row => row.bank_reference !== undefined ? [[row.bank_reference, row.status] as const] : []));
  const optInNotCreatedReason = (reference: string): string => {
    switch (unwrittenStatus.get(reference)) {
      case "indeterminate":
        return `${reference} was listed in provisional_row_ids and approved; its create was sent but the outcome is unknown: the row may exist. Do not create it by hand; check the ledger before a new session and a fresh dry run.`;
      case "not_attempted":
        return `${reference} was listed in provisional_row_ids and approved but this run did not send it (not attempted): nothing was written for it.`;
      case "failed":
        return `${reference} was listed in provisional_row_ids and approved but this run did not create it: a check stopped it or the API rejected it, and nothing was written for it.`;
      default:
        return `${reference} was listed in provisional_row_ids and approved but is not among the rows this run created; see the execution report.`;
    }
  };
  const optIn = projection.statementMetadata.provisional_row_opt_in;
  const writtenOptIn = createdIndices.map(index => projection.descriptors[index]!)
    .filter(descriptor => isProvisionalOptInCreate(descriptor, loaded)).map(descriptor => descriptor.entry.bank_reference!);
  const reportedProjection = optIn === undefined ? projection : {
    ...projection,
    statementMetadata: {
      ...projection.statementMetadata,
      provisional_row_opt_in: {
        ...optIn,
        created: writtenOptIn,
        held: [
          ...optIn.held,
          ...(optIn.created ?? []).filter(reference => !writtenOptIn.includes(reference)).map(reference => ({
            bank_reference: reference,
            reason: optInNotCreatedReason(reference),
          })),
        ],
      },
    },
  };

  return {
    ok: true,
    execution: {
      projection: reportedProjection,
      results,
      possibleDuplicates,
      createdCount: completedIndices.size,
      errorCount: projection.descriptors.length - completedIndices.size,
      workflowArgs: {},
      executionReport,
      unwritten,
      ...(statementBalanceCheck ? { statementBalanceCheck } : {}),
    },
  };
}

// Re-exports used by the operation facade.
