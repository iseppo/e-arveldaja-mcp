import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import type { ApiContext } from "./crud-tools.js";
import {
  assertFileInputSnapshotIdentity,
  captureFileInputSnapshot,
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  planBoundFileReference,
  storedSourceBindings,
  type FileInputSnapshot,
  type FileInputSource,
} from "../file-input-snapshot.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { PlanStoreError, type PlanData, type PlanRecord } from "../plan-store.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import {
  buildLightyearExecutionPlanInput,
  executeLightyearCommands,
  LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
  LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN,
  LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY,
  LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN,
  LIGHTYEAR_TRADE_CREATE_CATEGORY,
  LIGHTYEAR_TRADES_PLAN_DOMAIN,
  lightyearDistributionCommandId,
  lightyearFxRevaluationCommandId,
  lightyearTradeCommandId,
  type LightyearExecutionCommand,
  type LightyearPlanReviewCommand,
} from "./lightyear-plan.js";
import { roundMoney } from "../money.js";
import { readOnly, batch } from "../annotations.js";
import { logAudit } from "../audit-log.js";
import { parseCSV } from "../csv.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { HttpError } from "../http-client.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { toolError } from "../tool-error.js";
import { DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT, DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT } from "../accounting-defaults.js";
import {
  resolveAccountByName,
  resolveSecuritiesIncomeAccount,
  resolveSecuritiesExpenseAccount,
  resolveOtherFinancialIncomeAccount,
  resolveFxAccount,
} from "../account-resolution.js";
import { BookingGuard, formatDocNumber, type DocKey } from "../booking-guard.js";
import { isStrictDate } from "../strict-date.js";
import { scanDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import type { Account, AccountDimension, Journal } from "../types/api.js";
import { findUnregisteredDrafts } from "./account-balance.js";
import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { isOpeningBalanceJournal } from "../opening-balance-journal.js";
import {
  ecbProvenanceFingerprint,
  fxOutcomeKey,
  readFrozenFxOutcomes,
  replayFrozenFx,
  resolveFrozenFxOutcomes,
  type EcbRateDeps,
  type EcbRateRecord,
  type FrozenFxOutcomes,
  type FxFailureCode,
} from "../fx/ecb-rates.js";
import {
  defaultUsdPoolStore,
  endOfDaySeconds,
  eventOrder,
  canonicalPoolPostings,
  conversionEvidenceDigest,
  conversionLegsFromRows,
  journalMatchesPoolRecord,
  lightyearAccountFromFileName,
  poolFrontier,
  poolRecordsFor,
  findTargetMismatch,
  recoverUsdPoolIntents,
  compareOrder,
  checkpointOrder,
  poolConnectionIdentity,
  poolKeyId,
  usdPoolRecordKey,
  withUsdPoolLock,
  validateUsdPool,
  projectPool,
  usdCentsToEurCents,
  poolStateAtEnd,
  replayUsdOpening,
  statementPeriodFromFileName,
  USD_POOL_REVIEW_MESSAGES,
  type OpeningReplayRow,
  type OpeningReplaySummary,
  type UsdPoolCheckpoint,
  type ConversionEvidence,
  type ConversionLegEvidence,
  type PoolKey,
  type PoolCommand,
  type PoolOrder,
  type UsdPoolSnapshot,
  type StatementPoolEvent,
  type UsdPoolEvent,
  type UsdPoolReviewCode,
  type UsdPoolStore,
} from "../lightyear/usd-pool.js";
import {
  checkMixedSeconds,
  classifyStatementPool,
  poolSourceDigest,
  type PoolPairing,
  type PoolStatementRow,
} from "../lightyear/pool-statement.js";

export const LIGHTYEAR_MAX_CSV_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_CSV_SIZE = LIGHTYEAR_MAX_CSV_SIZE;

// Standard-chart fallbacks for Lightyear Interest ("Intressitulu hoiustelt") and
// fund Distribution ("Tulu fondiosakute ümberhindlusest") rows; name-resolved first.
const DEFAULT_INTEREST_INCOME_ACCOUNT = 8400;
const DEFAULT_FUND_DISTRIBUTION_ACCOUNT = 8320;

// Known Lightyear cash-sweep / cash-equivalent instruments. Lightyear's capital
// gains report does not cover these, so we book buy/sell only for EUR-denominated
// sweeps where proceeds equal cost basis 1:1. Non-EUR sweeps (e.g. ICSUSSDP in USD)
// would need a proper cost-basis source to avoid FX drift on the investment account.
export const KNOWN_CASH_EQUIVALENT_TICKERS = new Set(["BRICEKSP", "ICSUSSDP"]);

export const EXPECTED_STATEMENT_HEADERS = ["Date", "Reference", "Ticker", "ISIN", "Type", "Quantity", "CCY", "Price/share", "Gross Amount", "FX Rate", "Fee", "Net Amt.", "Tax Amt."];
export const REQUIRED_GAINS_HEADERS = ["Date", "Ticker", "Name", "ISIN", "Country", "Fees (EUR)", "Quantity", "Cost Basis (EUR)", "Proceeds (EUR)", "Capital Gains (EUR)"] as const;

export interface AccountStatementRow {
  row_index: number;
  date: string;           // DD/MM/YYYY HH:MM:SS
  reference: string;      // OR-xxx, CN-xxx, DT-xxx, WL-xxx, IN-xxx, RW-xxx
  ticker: string;
  isin: string;
  type: "Buy" | "Sell" | "Conversion" | "Deposit" | "Withdrawal" | "Distribution" | "Dividend" | "Interest" | "Reward";
  quantity: number;
  ccy: string;
  price_per_share: number;
  gross_amount: number;
  fx_rate: number;
  fee: number;
  net_amount: number;
  tax_amount: number;
}

export interface CapitalGainsRow {
  date: string;
  ticker: string;
  name: string;
  isin: string;
  country: string;
  fees_eur: number;
  quantity: number;
  cost_basis_eur: number;
  proceeds_eur: number;
  capital_gains_eur: number;
}

export type FxRateOrientation = "eur_per_foreign" | "foreign_per_eur";

export type FxReviewCode =
  | "invalid_net_amount"
  | "missing_rate"
  | "invalid_rate"
  | "contradictory_rate"
  | "ambiguous_orientation"
  | "ambiguous_rate"
  | "invalid_conversion_pair"
  | "conversion_amount_conflict"
  | "conversion_fee_conflict"
  | "trade_amount_conflict"
  | "trade_fee_unresolved"
  | "distribution_currency_missing"
  | "distribution_amount_conflict"
  | "invalid_date"
  | "reference_conflict"
  | "possible_existing_journal"
  | "reference_journal_date_mismatch"
  | "legacy_check_incomplete"
  | "portfolio_arithmetic_overflow"
  | "usd_pool_funded"
  | "pool_sell_gains_unmatched"
  | "fx_revaluation_conflict"
  | FxFailureCode
  | "fx_rate_unbound"
  | UsdPoolReviewCode;

export interface FxReviewReason {
  code: FxReviewCode;
  message: string;
}

export type FxPairResolution =
  | { ok: true; rate: number; orientation: FxRateOrientation }
  | { ok: false; reason: FxReviewReason };

export const FX_REVIEW_MESSAGES: Record<FxReviewCode, string> = {
  invalid_net_amount: "The conversion pair has missing or invalid net amount evidence.",
  missing_rate: "The conversion pair has no exchange-rate evidence.",
  invalid_rate: "The conversion pair contains an invalid exchange rate.",
  contradictory_rate: "The conversion rates contradict the paired EUR and foreign net amounts.",
  ambiguous_orientation: "A conversion rate fits both exchange-rate orientations.",
  ambiguous_rate: "Multiple exchange rates fit equally well and cannot be selected deterministically.",
  invalid_conversion_pair: "The conversion reference does not contain one unambiguous EUR/foreign row pair.",
  conversion_amount_conflict: "The conversion gross, net, sign, or fee arithmetic is inconsistent.",
  conversion_fee_conflict: "The conversion fee cannot be attributed and converted to EUR unambiguously.",
  trade_amount_conflict: "The trade gross, net, or fee arithmetic is inconsistent.",
  trade_fee_unresolved: "The foreign-currency trade fee has no proven EUR conversion.",
  distribution_currency_missing: "The distribution has no explicit source currency.",
  distribution_amount_conflict: "The distribution gross, net, tax, fee, or converted EUR amounts are inconsistent.",
  invalid_date: "The statement date is not a valid calendar day.",
  reference_conflict: "Several statement rows share this reference with differing content; none is booked automatically. Book each row by hand with create_journal on its statement date, with document_number LY: followed by the reference (e.g. LY:RW-ABC123). The rows count as booked once every row date has exactly one such journal per differing row and no journal for the reference sits on another date.",
  possible_existing_journal: "A journal without this Lightyear reference already debits the broker account with the same net amount on or next to this date; it may be a legacy booking of this row. Not booked automatically — if it is this row, set its document_number to LY: followed by this row's reference (e.g. LY:RW-ABC123); if it is unrelated, book this row by hand with create_journal and that document_number.",
  reference_journal_date_mismatch: "A journal numbered with this row's bare Lightyear reference exists within a day of the row's date but not on it (e.g. on the settlement day); it may be this row's booking. Its amounts are not checked. Not booked automatically — if it is this row, set its document_number to LY: followed by this row's reference (e.g. LY:RW-ABC123); if it is unrelated, book this row by hand with create_journal and that document_number.",
  legacy_check_incomplete: "The legacy-booking check for this row could not verify all journal amounts or exceeded its request budget. An existing booking under another document number cannot be ruled out. Not booked automatically — check the broker account for this date and amount, or rerun with a shorter statement.",
  portfolio_arithmetic_overflow: "The portfolio arithmetic exceeds the supported exact bounds.",
  usd_pool_funded: "This USD trade is settled through the USD held at Lightyear (a sale kept in USD, or a buy paid partly or fully from USD already there); book_lightyear_trades values it from the ECB rate and the USD pool.",
  pool_sell_gains_unmatched: "This USD sale kept in USD has no capital-gains row with the same date and time, ticker and quantity (or more than one), so its cost basis is unknown; it is not booked, and every later USD pool booking waits for it. First supply the capital-gains statement that holds this sale's row (capital_gains_file) and re-run. Only if no such row exists: book the sale by hand (create_journal, document_number LY: followed by the reference), then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" with the same capital_gains_file, dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand).",
  fx_revaluation_conflict: "A journal with this revaluation's document number already exists but does not match the USD pool's checkpoint for the date; nothing is booked. Check the journal by hand.",
  ecb_rate_unavailable: "No ECB reference rate could be read for this day (no publication within 7 days, or the ECB data API did not answer); nothing is guessed. Retry the dry run later.",
  ecb_rate_not_final: "The ECB reference rate for this day is not final yet (today or later); retry the dry run on a later day.",
  ecb_response_invalid: "The ECB data API answered with data that failed validation; nothing is guessed.",
  fx_rate_unbound: "The reviewed plan never resolved this ECB rate.",
  ...USD_POOL_REVIEW_MESSAGES,
};

/** Rate evidence from the paired Lightyear conversion on the statement. */
export interface StatementConversionFxProvenance {
  source: "statement_conversion";
  rate: number;
  orientation: FxRateOrientation;
  conversion_reference: string;
  conversion_row_indexes: [number, number];
}

/** A retained (unconverted) foreign distribution valued at the ECB reference rate. */
export type EcbFxProvenance = EcbRateRecord;

export type DistributionFxProvenance = StatementConversionFxProvenance | EcbFxProvenance;

export interface LightyearDistribution {
  row_index: number;
  date: string;
  reference: string;
  type: AccountStatementRow["type"];
  ticker: string;
  isin: string;
  currency: string;
  gross_amount: number;
  fee: number;
  net_amount: number;
  tax_amount: number;
  gross_eur: number | null;
  fee_eur: number | null;
  net_eur: number | null;
  tax_eur: number | null;
  fx_provenance: DistributionFxProvenance | null;
  fx_review_reason: FxReviewReason | null;
}

interface DistributionExtractionResult {
  distributions: LightyearDistribution[];
  warnings: string[];
  consumedConversionRefs: Set<string>;
  /** `"<CCY>:<day>"` keys of rows valued (or to be valued) at the ECB rate. */
  ecbKeys: Set<string>;
  /** row_index of foreign rows with no conversion candidate on the statement (retained in that currency). */
  unconvertedRowIndexes: Set<number>;
}

export type LightyearFxSource = "statement" | "ecb";

export interface DistributionExtractionOptions {
  fxSource?: LightyearFxSource;
  /** ECB outcomes to value with; absent on the first (key-collecting) pass. */
  fxOutcomes?: FrozenFxOutcomes;
}

interface InvestmentTrade {
  row_index: number;
  date: string;           // YYYY-MM-DD
  datetime: string;       // original DD/MM/YYYY HH:MM:SS for matching
  reference: string;
  ticker: string;
  isin: string;
  type: "Buy" | "Sell";
  quantity: number;
  ccy: string;
  price_per_share: number;
  gross_amount_ccy: number;
  eur_amount: number;     // amount in EUR (after FX if applicable)
  fee_eur: number;
  fx_rate: number | null;
  fx_orientation: FxRateOrientation | null;
  fx_review_reason: FxReviewReason | null;
  fx_fee_eur: number;     // FX conversion fee
  conversion_ref: string | null;
  conversion_row_indexes: number[];
  cash_equivalent: boolean;
  /** A USD trade settled through the USD pool: a sell kept in USD, a buy paid N:1 or 100 % from it (plan Q3). */
  pool?: TradePool;
}

/** Statement evidence of a USD trade settled through the USD pool (integer cents). */
export interface TradePool {
  kind: "sell_in" | "buy_relief";
  ts: number;
  /** The N:1 conversion of a buy; null for a 100 % pool buy and for a sell. */
  conversion_ref: string | null;
  /** USD entering (sell net) or leaving (buy gross − conversion USD gross) the pool. */
  pool_usd_cents: number;
  /** EUR leg net of the N:1 conversion (dealt rate); 0 otherwise. */
  conv_eur_cents: number;
  gross_usd_cents: number;
  fee_usd_cents: number;
  /** Set by book_lightyear_trades once the ECB rate and the pool state are known. */
  valuation?: PoolTradeValuation;
}

export type PoolTradeValuation =
  | {
    kind: "buy_relief";
    ecb: EcbRateRecord;
    pool_ecb_eur_cents: number;
    relief_eur_cents: number;
    total_eur_cents: number;
    fee_eur_cents: number;
    fx_fee_eur_cents: number;
    investment_eur_cents: number;
    /** relief − ECB value: > 0 realised loss, < 0 realised gain. */
    fx_eur_cents: number;
    broker_credit_cents: number;
    snapshot_digest: string;
  }
  | {
    kind: "sell_in";
    ecb: EcbRateRecord;
    /** USD net at ECB: the EUR carrying value entering the pool (broker debit). */
    net_eur_cents: number;
    fee_eur_cents: number;
    /** net + fee at ECB (agrees with the gross at ECB within 1 cent). */
    consideration_eur_cents: number;
    snapshot_digest: string;
  };

function parseNumber(s: string, required = false): number {
  const value = s.trim();
  if (!required && value === "") return 0;
  // Validate grouping before removing separators. A decimal comma or a
  // partially readable amount cannot be interpreted as a different price.
  const parsed = Number(value.replace(/,/g, ""));
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(parsed)) {
    throw new Error(`Unparseable numeric value: "${s}"`);
  }
  return parsed;
}

const KNOWN_LIGHTYEAR_TYPES = new Set<AccountStatementRow["type"]>([
  "Buy", "Sell", "Conversion", "Deposit", "Withdrawal", "Distribution", "Dividend", "Interest", "Reward",
]);

function validateLightyearType(value: string): AccountStatementRow["type"] {
  if (KNOWN_LIGHTYEAR_TYPES.has(value as AccountStatementRow["type"])) {
    return value as AccountStatementRow["type"];
  }
  process.stderr.write(`WARNING: Unknown Lightyear transaction type: "${value}" — treating as-is, may be skipped by filters\n`);
  return value as AccountStatementRow["type"];
}

function parseLightyearDate(d: string): string {
  // DD/MM/YYYY HH:MM:SS -> YYYY-MM-DD
  const parts = d.split(" ")[0]!.split("/");
  if (parts.length === 3 && parts[2]!.length === 4) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return d;
}

/**
 * Strict statement timestamp "DD/MM/YYYY HH:MM:SS" → seconds, read in the
 * statement's own clock (as if UTC) so rows and end-of-day checkpoints order
 * consistently. Anything else is null.
 */
export function lightyearTimestampSeconds(value: string): number | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, dd, mm, yyyy, hh, mi, ss] = match;
  const day = `${yyyy}-${mm}-${dd}`;
  if (!isStrictDate(day) || Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59) return null;
  return Date.parse(`${day}T${hh}:${mi}:${ss}Z`) / 1000;
}

function validateHeaders(actual: string[], expected: string[], label: string): void {
  if (actual.length < expected.length) {
    throw new Error(
      `${label}: expected ${expected.length} columns, got ${actual.length}. ` +
      `Expected: ${expected.join(", ")}`
    );
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i]!.trim() !== expected[i]) {
      throw new Error(
        `${label}: column ${i + 1} expected "${expected[i]}", got "${actual[i]!.trim()}". ` +
        `File may not be a valid Lightyear export.`
      );
    }
  }
}

function buildHeaderIndex<T extends readonly string[]>(actual: string[], required: T, label: string): Record<T[number], number> {
  const indexes = new Map<string, number>();
  for (let i = 0; i < actual.length; i++) {
    const header = actual[i]!.trim();
    if (indexes.has(header)) {
      throw new Error(`${label}: duplicate column "${header}". File may not be a valid Lightyear export.`);
    }
    indexes.set(header, i);
  }

  const missing = required.filter((header) => !indexes.has(header));
  if (missing.length > 0) {
    throw new Error(
      `${label}: missing required column${missing.length === 1 ? "" : "s"} ${missing.map(h => `"${h}"`).join(", ")}. ` +
      `File may not be a valid Lightyear export.`
    );
  }

  return Object.fromEntries(required.map((header) => [header, indexes.get(header)!])) as Record<T[number], number>;
}

async function readCsvFile(
  source: FileInputSource,
  operation: string,
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<string> {
  return (await captureFileInputSnapshot(source, {
    runtimeSafetyContext,
    operation,
    allowedExtensions: [".csv"],
    maxSize: MAX_CSV_SIZE,
  })).text();
}

function fileInputSource(filePath: string | undefined, fileRef: string | undefined): FileInputSource {
  return {
    ...(filePath !== undefined ? { file_path: filePath } : {}),
    ...(fileRef !== undefined ? { file_ref: fileRef } : {}),
  };
}

export function parseAccountStatement(csv: string): AccountStatementRow[] {
  // Full-file RFC-4180 CSV parse (handles quoted newlines inside fields).
  // The old split-on-"\n" approach would corrupt any row whose name/reference
  // field contained an embedded newline, silently skipping or merging rows.
  const allRows = parseCSV(csv).filter(r => r.some(f => f.trim().length > 0));
  if (allRows.length < 2) return [];

  validateHeaders(allRows[0]!, EXPECTED_STATEMENT_HEADERS, "Account Statement CSV");

  const rows: AccountStatementRow[] = [];
  for (let i = 1; i < allRows.length; i++) {
    const fields = allRows[i]!;
    if (fields.length !== allRows[0]!.length) {
      throw new Error(`Account Statement CSV row ${i + 1}: expected ${allRows[0]!.length} columns, got ${fields.length}`);
    }

    rows.push({
      row_index: i - 1,
      date: fields[0]!,
      // Free-text columns drop literal sandbox delimiter tokens before they
      // reach LY:{reference} document numbers, journal titles or plan digests;
      // marker-free text is unchanged.
      reference: stripSandboxMarkers(fields[1]!),
      ticker: stripSandboxMarkers(fields[2]!),
      isin: stripSandboxMarkers(fields[3]!),
      type: validateLightyearType(fields[4]!),
      quantity: parseNumber(fields[5]!),
      ccy: fields[6]!,
      price_per_share: parseNumber(fields[7]!),
      gross_amount: parseNumber(fields[8]!),
      fx_rate: parseNumber(fields[9]!),
      fee: parseNumber(fields[10]!),
      net_amount: parseNumber(fields[11]!),
      tax_amount: parseNumber(fields[12]!),
    });
  }
  return rows;
}

function isCashEquivalentTicker(ticker: string): boolean {
  return KNOWN_CASH_EQUIVALENT_TICKERS.has(ticker);
}

const MIN_FX_RATE = 1e-4;

// Account-statement decimals are parsed through Number, so accepting values all
// the way to Number.MAX_SAFE_INTEGER cents would pretend adjacent source cents
// remain distinguishable where the binary ULP is already larger than a cent.
// At this deliberately conservative ceiling (10 trillion EUR), the ULP stays
// below half a cent and decimal -> Number -> integer-cent recovery is unambiguous.
const MAX_UNAMBIGUOUS_MONEY_CENTS = 1_000_000_000_000_000;

function fxReason(code: FxReviewCode): FxReviewReason {
  return { code, message: FX_REVIEW_MESSAGES[code] };
}

function normalizedCurrency(currency: string): string {
  return currency.trim().toUpperCase();
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

const LEGACY_CENT_MATCH_TOLERANCE = 0.0100000001;

function boundedIeeeNoise(...values: number[]): number {
  return Math.min(
    1e-9,
    Number.EPSILON * Math.max(1, ...values.map(value => Math.abs(value))) * 4,
  );
}

function strictCandidateResidualTolerance(left: number, right: number): number {
  return 0.01 + boundedIeeeNoise(left, right);
}

function agreesToCent(left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return Math.abs(roundMoney(left) - roundMoney(right)) <= LEGACY_CENT_MATCH_TOLERANCE;
}

function moneyToPostingSafeCents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const rounded = roundMoney(value);
  const scaled = rounded * 100;
  if (!Number.isFinite(scaled)) return null;
  const cents = Math.round(scaled);
  if (!Number.isSafeInteger(cents)) return null;
  const normalizedCents = Object.is(cents, -0) ? 0 : cents;
  return roundMoney(normalizedCents / 100) === rounded ? normalizedCents : null;
}

function moneyToSafeCents(value: number): number | null {
  const cents = moneyToPostingSafeCents(value);
  return cents !== null && Math.abs(cents) <= MAX_UNAMBIGUOUS_MONEY_CENTS ? cents : null;
}

function hasExactRoundedMoneyBalance(gross: number, net: number, tax: number, fee: number): boolean {
  const grossCents = moneyToSafeCents(gross);
  const netCents = moneyToSafeCents(net);
  const taxCents = moneyToSafeCents(tax);
  const feeCents = moneyToSafeCents(fee);
  if (grossCents === null || netCents === null || taxCents === null || feeCents === null) return false;
  const netAndTaxCents = netCents + taxCents;
  if (!Number.isSafeInteger(netAndTaxCents)) return false;
  const componentCents = netAndTaxCents + feeCents;
  return Number.isSafeInteger(componentCents) && grossCents === componentCents;
}

function convertForeignToEur(
  amount: number,
  rate: number,
  orientation: FxRateOrientation,
): number {
  return orientation === "eur_per_foreign" ? amount * rate : amount / rate;
}

export function resolveFxPair(
  eurNet: number,
  foreignNet: number,
  rates: number[],
): FxPairResolution {
  if (!isFinitePositive(eurNet) || !isFinitePositive(foreignNet)) {
    return { ok: false, reason: fxReason("invalid_net_amount") };
  }

  const distinctRates: number[] = [];
  for (const rate of rates) {
    if (rate === 0) continue;
    if (!Number.isFinite(rate) || rate < MIN_FX_RATE) {
      return { ok: false, reason: fxReason("invalid_rate") };
    }
    if (!distinctRates.includes(rate)) distinctRates.push(rate);
  }
  if (distinctRates.length === 0) {
    return { ok: false, reason: fxReason("missing_rate") };
  }

  type Candidate = {
    rate: number;
    orientation: FxRateOrientation;
    convertedEur: number;
    residual: number;
  };
  const byOrientation: Record<FxRateOrientation, Candidate[]> = {
    eur_per_foreign: [],
    foreign_per_eur: [],
  };
  let hasAmbiguousOrientation = false;
  let hasContradictoryRate = false;

  for (const rate of distinctRates) {
    const multiplied = convertForeignToEur(foreignNet, rate, "eur_per_foreign");
    const divided = convertForeignToEur(foreignNet, rate, "foreign_per_eur");
    const multiplyFits = agreesToCent(multiplied, eurNet);
    const divideFits = agreesToCent(divided, eurNet);

    if (multiplyFits && divideFits) {
      hasAmbiguousOrientation = true;
      continue;
    }
    if (!multiplyFits && !divideFits) {
      hasContradictoryRate = true;
      continue;
    }

    const orientation: FxRateOrientation = multiplyFits ? "eur_per_foreign" : "foreign_per_eur";
    const convertedEur = multiplyFits ? multiplied : divided;
    byOrientation[orientation].push({
      rate,
      orientation,
      convertedEur,
      residual: Math.abs(convertedEur - eurNet),
    });
  }

  // Classify the complete evidence set before returning. Orientation ambiguity
  // is the more specific failure when mixed with a contradictory rate; this
  // precedence keeps the result independent of CSV/rate array order.
  if (hasAmbiguousOrientation) {
    return { ok: false, reason: fxReason("ambiguous_orientation") };
  }
  if (hasContradictoryRate) {
    return { ok: false, reason: fxReason("contradictory_rate") };
  }

  const chooseBest = (candidates: Candidate[]): Candidate | null | "ambiguous" => {
    if (candidates.length === 0) return null;
    const ordered = [...candidates].sort((left, right) =>
      left.residual - right.residual || left.rate - right.rate
    );
    const best = ordered[0]!;
    const tieTolerance = 1e-12 * Math.max(1, eurNet);
    if (ordered.slice(1).some(candidate => Math.abs(candidate.residual - best.residual) <= tieTolerance)) {
      return "ambiguous";
    }
    return best;
  };

  const multiply = chooseBest(byOrientation.eur_per_foreign);
  const divide = chooseBest(byOrientation.foreign_per_eur);
  if (multiply === "ambiguous" || divide === "ambiguous") {
    return { ok: false, reason: fxReason("ambiguous_rate") };
  }
  if (multiply && divide) {
    if (!agreesToCent(multiply.convertedEur, divide.convertedEur)) {
      return { ok: false, reason: fxReason("contradictory_rate") };
    }
    return { ok: true, rate: multiply.rate, orientation: "eur_per_foreign" };
  }
  const selected = multiply || divide;
  if (!selected) return { ok: false, reason: fxReason("contradictory_rate") };
  return { ok: true, rate: selected.rate, orientation: selected.orientation };
}

function fxFeeToEur(
  eurConv: AccountStatementRow,
  foreignConv: AccountStatementRow,
  resolution: FxPairResolution & { ok: true },
): number | null {
  const eurFee = eurConv.fee;
  const foreignFee = foreignConv.fee;
  if (!isFiniteNonNegative(eurFee) || !isFiniteNonNegative(foreignFee)) return null;
  if (eurFee > 0 && foreignFee > 0) return null;
  if (eurFee > 0) return roundMoney(eurFee);
  if (foreignFee === 0) return 0;
  const convertedFee = convertForeignToEur(foreignFee, resolution.rate, resolution.orientation);
  return Number.isFinite(convertedFee) ? roundMoney(convertedFee) : null;
}

export function tradeFeeInEur(trade: {
  ccy: string;
  fee_eur: number;
  fx_rate: number | null;
  fx_orientation: FxRateOrientation | null;
}): number | null {
  if (!Number.isFinite(trade.fee_eur) || trade.fee_eur < 0) return null;
  if (trade.fee_eur === 0) return 0;
  if (normalizedCurrency(trade.ccy) === "EUR") return roundMoney(trade.fee_eur);
  const rate = trade.fx_rate;
  const orientation = trade.fx_orientation;
  if (
    rate === null ||
    !Number.isFinite(rate) ||
    rate < MIN_FX_RATE ||
    (orientation !== "eur_per_foreign" && orientation !== "foreign_per_eur")
  ) return null;
  const convertedFee = convertForeignToEur(trade.fee_eur, rate, orientation);
  return Number.isFinite(convertedFee) ? roundMoney(convertedFee) : null;
}

/**
 * A sell's EUR consideration — the basis of Lightyear's `Proceeds (EUR)`. For a
 * EUR sell `eur_amount` is the gross, which IS the consideration; for an FX sell
 * it is the euros that arrived, already net of the trade fee and the FX fee, so
 * both are added back (an unresolved trade fee counts as zero here and is
 * flagged separately by `trade_fee_unresolved`).
 */
function sellConsiderationEur(trade: InvestmentTrade): number {
  if (normalizedCurrency(trade.ccy) === "EUR") return trade.eur_amount;
  return trade.eur_amount + trade.fx_fee_eur + (tradeFeeInEur(trade) ?? 0);
}

export type TradeIntrinsicReadiness =
  | { kind: "ready"; converted_trade_fee_eur: number }
  | { kind: "review_required"; reason: FxReviewReason };

function quantityToSafeMicrounits(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const units = Math.round(value * 1_000_000);
  return Number.isSafeInteger(units) ? units : null;
}

export function classifyTradeIntrinsicReadiness(
  trade: Pick<InvestmentTrade, "type" | "quantity" | "ccy" | "eur_amount" | "fee_eur" | "fx_rate" | "fx_orientation" | "fx_review_reason" | "fx_fee_eur">,
): TradeIntrinsicReadiness {
  if (trade.fx_review_reason !== null) {
    return { kind: "review_required", reason: trade.fx_review_reason };
  }
  if (
    normalizedCurrency(trade.ccy) !== "EUR" &&
    (trade.eur_amount === 0 || trade.fx_rate === null || trade.fx_orientation === null)
  ) {
    return { kind: "review_required", reason: fxReason("trade_fee_unresolved") };
  }
  const convertedTradeFee = tradeFeeInEur(trade);
  if (convertedTradeFee === null) {
    return { kind: "review_required", reason: fxReason("trade_fee_unresolved") };
  }
  const quantityUnits = quantityToSafeMicrounits(trade.quantity);
  const eurAmountCents = moneyToPostingSafeCents(trade.eur_amount);
  const tradeFeeCents = moneyToPostingSafeCents(convertedTradeFee);
  const fxFeeCents = moneyToPostingSafeCents(trade.fx_fee_eur);
  const checkedCentArithmetic = (...values: number[]): number | null => {
    let total = 0;
    for (const value of values) {
      total += value;
      if (!Number.isSafeInteger(total)) return null;
    }
    return total;
  };
  const hasSafeQuantity = Number.isFinite(trade.quantity) && trade.quantity > 0 &&
    quantityUnits !== null;
  const hasSafeMoney = eurAmountCents !== null && eurAmountCents > 0 &&
    tradeFeeCents !== null && tradeFeeCents >= 0 &&
    fxFeeCents !== null && fxFeeCents >= 0;
  const hasSafePostingArithmetic = hasSafeMoney && (
    trade.type === "Buy"
      // A buy posts `eur_amount - trade_fee` to the investment account and
      // `eur_amount + fx_fee` out of the broker account. Only the first sum is
      // shared with the sell branch below, which pairs it with `trade_fee +
      // fx_fee` — a sum a buy never computes, since its two fees are posted as
      // separate debits rather than combined.
      ? checkedCentArithmetic(eurAmountCents!, -tradeFeeCents!) !== null &&
        checkedCentArithmetic(eurAmountCents!, fxFeeCents!) !== null
      : checkedCentArithmetic(eurAmountCents!, -tradeFeeCents!) !== null &&
        checkedCentArithmetic(tradeFeeCents!, fxFeeCents!) !== null
  );
  if (!hasSafeQuantity || !hasSafePostingArithmetic) {
    return { kind: "review_required", reason: fxReason("trade_amount_conflict") };
  }
  return { kind: "ready", converted_trade_fee_eur: convertedTradeFee };
}

type PortfolioTradeBaseDto = {
  reference: string;
  ticker: string;
  isin: string;
  type: "Buy" | "Sell";
  date: string;
  quantity: number;
  currency: string;
  gross_amount: number;
};

type BookedBasisTradeDto = PortfolioTradeBaseDto & {
  status: "intrinsically_ready";
  eur_amount: number;
  trade_fee_eur: number;
};

type SkippedTradeDto = PortfolioTradeBaseDto & {
  status: "skipped";
  skip_reason: {
    code: "default_cash_equivalent";
    message: string;
  };
};

type ReviewRequiredTradeDto = PortfolioTradeBaseDto & {
  status: "review_required";
  review_reason: FxReviewReason;
};

const SAFE_PORTFOLIO_TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,31}$/;
const SAFE_PORTFOLIO_ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const SAFE_PORTFOLIO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_PORTFOLIO_CURRENCY_RE = /^[A-Z]{3}$/;

function renderPortfolioTicker(value: string): string {
  return SAFE_PORTFOLIO_TICKER_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioIsin(value: string): string {
  return value === "" || SAFE_PORTFOLIO_ISIN_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioDate(value: string): string {
  const match = SAFE_PORTFOLIO_DATE_RE.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month >= 1 && month <= 12 && day >= 1 && day <= monthDays[month - 1]!) return value;
  }
  return value === "" ? value : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioCurrency(value: string): string {
  return value === "" || SAFE_PORTFOLIO_CURRENCY_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioQuantity(value: number): number {
  const units = quantityToSafeMicrounits(value);
  return units === null ? value : units / 1_000_000;
}

function portfolioTradeBaseDto(trade: InvestmentTrade): PortfolioTradeBaseDto {
  return {
    reference: wrapUntrustedOcr(trade.reference) ?? "",
    ticker: renderPortfolioTicker(trade.ticker),
    isin: renderPortfolioIsin(trade.isin),
    type: trade.type,
    date: renderPortfolioDate(trade.date),
    quantity: renderPortfolioQuantity(trade.quantity),
    currency: renderPortfolioCurrency(trade.ccy),
    gross_amount: trade.gross_amount_ccy,
  };
}

function bookedBasisTradeDto(trade: InvestmentTrade, convertedTradeFee: number): BookedBasisTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "intrinsically_ready",
    eur_amount: trade.eur_amount,
    trade_fee_eur: convertedTradeFee,
  };
}

function skippedTradeDto(trade: InvestmentTrade): SkippedTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "skipped",
    skip_reason: {
      code: "default_cash_equivalent",
      message: "Default cash-equivalent instruments are excluded from the analytical WAC basis.",
    },
  };
}

function reviewRequiredTradeDto(trade: InvestmentTrade, reason: FxReviewReason): ReviewRequiredTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "review_required",
    review_reason: reason,
  };
}

function getStatementRowCashDelta(row: AccountStatementRow): { currency: string; amount: number } | null {
  if (!row.ccy) return null;

  // Net = Gross − Fee in both directions, so the cash that LEAVES the balance is
  // the gross (a buy; a conversion's source leg) and the cash that ARRIVES is the
  // net (a sell; a conversion's receiving leg).
  switch (row.type) {
    case "Buy":
      return { currency: row.ccy, amount: -Math.abs(row.gross_amount || row.net_amount) };
    case "Sell":
      return { currency: row.ccy, amount: Math.abs(row.net_amount || row.gross_amount) };
    case "Conversion":
      return { currency: row.ccy, amount: row.net_amount < 0 ? -Math.abs(row.gross_amount || row.net_amount) : row.net_amount };
    default:
      return { currency: row.ccy, amount: row.net_amount };
  }
}

interface CashAccumulator {
  values: Map<string, number>;
  overflowCurrencies: Set<string>;
}

function cashAccumulator(): CashAccumulator {
  return { values: new Map(), overflowCurrencies: new Set() };
}

function addCashDelta(target: CashAccumulator, currency: string, amount: number): void {
  if (!currency || target.overflowCurrencies.has(currency)) return;
  if (!Number.isFinite(amount)) {
    target.values.delete(currency);
    target.overflowCurrencies.add(currency);
    return;
  }
  if (Math.abs(amount) < 0.000001) return;
  const next = (target.values.get(currency) ?? 0) + amount;
  if (!Number.isFinite(next)) {
    target.values.delete(currency);
    target.overflowCurrencies.add(currency);
    return;
  }
  target.values.set(currency, roundMoney(next));
}

function cashMapToObject(map: Map<string, number>): Record<string, number> {
  // Sub-cent residuals are treated as balanced — is_balanced uses the same 0.01 threshold.
  return Object.fromEntries(
    [...map.entries()]
      .map(([currency, amount]): [string, number] => [currency, roundMoney(amount)])
      .filter(([, amount]) => Math.abs(amount) >= 0.01)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

function reconcileHandledStatementCash(
  rows: AccountStatementRow[],
  handledRowIndexes: Set<number>,
  ignoredRowIndexes: Set<number> = new Set(),
) {
  const totalByCurrency = cashAccumulator();
  const handledByCurrency = cashAccumulator();
  const gapByCurrency = cashAccumulator();

  for (const row of rows) {
    if (ignoredRowIndexes.has(row.row_index)) continue;
    const delta = getStatementRowCashDelta(row);
    if (!delta) continue;
    addCashDelta(totalByCurrency, delta.currency, delta.amount);
    if (handledRowIndexes.has(row.row_index)) {
      addCashDelta(handledByCurrency, delta.currency, delta.amount);
    }
  }

  const currencies = new Set([
    ...totalByCurrency.values.keys(),
    ...handledByCurrency.values.keys(),
    ...totalByCurrency.overflowCurrencies,
    ...handledByCurrency.overflowCurrencies,
  ]);
  for (const currency of currencies) {
    if (totalByCurrency.overflowCurrencies.has(currency) || handledByCurrency.overflowCurrencies.has(currency)) {
      gapByCurrency.overflowCurrencies.add(currency);
      continue;
    }
    addCashDelta(
      gapByCurrency,
      currency,
      (totalByCurrency.values.get(currency) ?? 0) - (handledByCurrency.values.get(currency) ?? 0),
    );
  }

  const overflowByCurrency = Object.fromEntries(
    [...currencies]
      .sort((left, right) => left.localeCompare(right))
      .map(currency => {
        const states = [
          ...(totalByCurrency.overflowCurrencies.has(currency) ? ["total"] : []),
          ...(handledByCurrency.overflowCurrencies.has(currency) ? ["handled"] : []),
          ...(gapByCurrency.overflowCurrencies.has(currency) ? ["gap"] : []),
        ];
        return [currency, states] as const;
      })
      .filter(([, states]) => states.length > 0)
  );
  const hasOverflow = Object.keys(overflowByCurrency).length > 0;

  return {
    total_by_currency: cashMapToObject(totalByCurrency.values),
    handled_by_currency: cashMapToObject(handledByCurrency.values),
    gap_by_currency: cashMapToObject(gapByCurrency.values),
    ignored_rows: ignoredRowIndexes.size,
    ...(hasOverflow && { overflow_by_currency: overflowByCurrency }),
    is_balanced: !hasOverflow && [...gapByCurrency.values.values()].every((amount) => Math.abs(amount) < 0.01),
  };
}

/** Keep the statement clock. A malformed day must never look like an absent FIFO row. */
function normalizedGainsDate(raw: string, row: number): string {
  const date = raw.trim()
    .replace(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?$/, "$3/$2/$1 $4")
    .trim()
    .replace(/^(\d{1,2})\/(\d{1,2})\//, (_, d: string, m: string) => `${d.padStart(2, "0")}/${m.padStart(2, "0")}/`);
  const timestamp = /^\d{2}\/\d{2}\/\d{4}$/.test(date) ? `${date} 00:00:00` : date;
  if (lightyearTimestampSeconds(timestamp) === null) throw new Error(`Capital Gains CSV row ${row}: invalid date or time.`);
  return date;
}

export function parseCapitalGains(csv: string): CapitalGainsRow[] {
  // Full-file RFC-4180 CSV parse — same rationale as parseAccountStatement:
  // capital-gains rows embed security names, which can contain commas and
  // quoted newlines; split-on-"\n" silently drops or merges those rows.
  const allRows = parseCSV(csv).filter(r => r.some(f => f.trim().length > 0));
  if (allRows.length < 2) return [];

  const headerIndex = buildHeaderIndex(allRows[0]!, REQUIRED_GAINS_HEADERS, "Capital Gains CSV");
  const expectedColumns = allRows[0]!.length;

  const rows: CapitalGainsRow[] = [];
  for (let i = 1; i < allRows.length; i++) {
    const fields = allRows[i]!;
    if (fields.length !== expectedColumns) {
      throw new Error(`Capital Gains CSV row ${i + 1}: expected ${expectedColumns} columns, got ${fields.length}`);
    }

    // Cap `name` at a defensive length so a malformed CSV with multi-line
    // or unusually long names can't smuggle bulk text. Real security names
    // fit easily under 128 chars; truncation makes the Lightyear-CSV trust
    // decision robust to format drift.
    const rawName = stripSandboxMarkers(fields[headerIndex.Name]!);
    const name = rawName.length > 128 ? rawName.slice(0, 128) + "…" : rawName;
    const cost = parseNumber(fields[headerIndex["Cost Basis (EUR)"]]!, true);
    const proceeds = parseNumber(fields[headerIndex["Proceeds (EUR)"]]!, true);
    const profit = parseNumber(fields[headerIndex["Capital Gains (EUR)"]]!, true);
    const quantity = parseNumber(fields[headerIndex.Quantity]!, true);
    // The gains export is fee-exclusive. Allow one cent for independent
    // rounding of the three figures, before any statement FX adjustment.
    if (cost < 0 || proceeds < 0 || quantity <= 0 ||
        Math.abs(proceeds - cost - profit) > 0.01000001) {
      throw new Error(`Capital Gains CSV row ${i + 1}: check quantity, cost basis and proceeds minus cost basis against the reported gain.`);
    }
    rows.push({
      date: normalizedGainsDate(fields[headerIndex.Date]!, i + 1),
      ticker: stripSandboxMarkers(fields[headerIndex.Ticker]!),
      name,
      isin: stripSandboxMarkers(fields[headerIndex.ISIN]!),
      country: stripSandboxMarkers(fields[headerIndex.Country]!),
      fees_eur: parseNumber(fields[headerIndex["Fees (EUR)"]]!),
      quantity,
      cost_basis_eur: cost,
      proceeds_eur: proceeds,
      capital_gains_eur: profit,
    });
  }
  return rows;
}

/**
 * Extract investment and cash-equivalent trades from the account statement.
 * Pairs Buy/Sell orders with their FX Conversion entries (for USD trades).
 * Consumed conversions are tracked to prevent double-matching.
 */
/** A trade-extraction FX warning, kept with its row so callers can drop the
 * ones that no longer matter (already booked, skipped ticker). */
interface TradeExtractionWarning {
  reference: string;
  ticker: string;
  text: string;
}

interface TradeExtractionResult {
  trades: InvestmentTrade[];
  warnings: TradeExtractionWarning[];
  consumedConversionRefs: Set<string>;
  /** Conversions claimed by the funded pass (reserved from distributions too). */
  fundedConversionRefs: Set<string>;
  /** Order-independent 1:1 pairing and pool-funded conversions (USD pool roles, pool-statement.ts). */
  poolPairing: PoolPairing;
}

export interface TradeExtractionOptions {
  /** Skipped cash-fund tickers: non-empty turns the USD pool stages on (their rows are sweeps). */
  fundingTickers?: ReadonlySet<string>;
}

/** Funding tickers for a run: known cash funds that the run skips. */
export function lightyearFundingTickers(skipSet: ReadonlySet<string>): Set<string> {
  return new Set([...KNOWN_CASH_EQUIVALENT_TICKERS].filter(ticker => skipSet.has(ticker)));
}

const FUNDING_WINDOW_SECONDS = 60;

/**
 * The cash that moves through the broker balance in the trade's own currency —
 * the figure a paired FX conversion is built around.
 *
 * Because Lightyear takes the fee out of the gross, the two directions read
 * different columns: a buy spends the whole gross (shares plus fee), while a sell
 * receives only the net. Matching a sell on its gross means looking for a
 * conversion that is larger than the one the statement actually contains, which
 * left every fee-bearing FX sell unpaired with `invalid_conversion_pair`.
 */
function tradeConversionAmountCcy(
  trade: Pick<AccountStatementRow, "type" | "gross_amount" | "net_amount">,
): number {
  return Math.abs(trade.type === "Sell" ? trade.net_amount : trade.gross_amount);
}

/**
 * A buy is funded by a conversion INTO the trade currency (foreign leg
 * positive); a sell's proceeds leave by one OUT of it (foreign leg negative).
 * A conversion clearly in the opposite direction is someone else's; zero or
 * sign-conflicting legs are left to validateConversionAmounts.
 */
function conversionMatchesTradeDirection(
  trade: Pick<AccountStatementRow, "type">,
  foreignConversion: Pick<AccountStatementRow, "gross_amount" | "net_amount">,
): boolean {
  const wrongSign = trade.type === "Sell" ? 1 : -1;
  return Math.sign(foreignConversion.gross_amount) !== wrongSign && Math.sign(foreignConversion.net_amount) !== wrongSign;
}

function validateTradeAmounts(row: AccountStatementRow): FxReviewReason | null {
  const gross = Math.abs(row.gross_amount);
  const net = Math.abs(row.net_amount);
  if (!isFinitePositive(gross) || !isFinitePositive(net) || !isFiniteNonNegative(row.fee)) {
    return fxReason("trade_amount_conflict");
  }
  if (Math.sign(row.gross_amount) !== Math.sign(row.net_amount)) {
    return fxReason("trade_amount_conflict");
  }
  // Lightyear reports the fee INSIDE `Gross Amount`, for buys and sells alike:
  // `Net Amt.` is always `Gross − Fee`. On a buy the gross is the cash that leaves
  // the broker balance and the net is the share consideration; on a sell the gross
  // is the consideration and the net is the cash that arrives. Treating a buy as
  // `gross + fee` rejected every fee-bearing buy with `trade_amount_conflict`
  // (verified against real statements: 107 fee-bearing buys, all `gross − fee`,
  // none `gross + fee`).
  const expectedNet = gross - row.fee;
  if (!isFinitePositive(expectedNet) || !agreesToCent(net, expectedNet)) {
    return fxReason("trade_amount_conflict");
  }
  return null;
}

function validateConversionAmounts(
  eurConv: AccountStatementRow,
  foreignConv: AccountStatementRow,
): FxReviewReason | null {
  const eurGross = Math.abs(eurConv.gross_amount);
  const eurNet = Math.abs(eurConv.net_amount);
  const foreignGross = Math.abs(foreignConv.gross_amount);
  const foreignNet = Math.abs(foreignConv.net_amount);
  if (!isFinitePositive(eurNet) || !isFinitePositive(foreignNet)) {
    return fxReason("invalid_net_amount");
  }
  if (
    !isFinitePositive(eurGross) ||
    !isFinitePositive(foreignGross) ||
    !isFiniteNonNegative(eurConv.fee) ||
    !isFiniteNonNegative(foreignConv.fee) ||
    Math.sign(eurConv.gross_amount) !== Math.sign(eurConv.net_amount) ||
    Math.sign(foreignConv.gross_amount) !== Math.sign(foreignConv.net_amount) ||
    Math.sign(eurConv.net_amount) === Math.sign(foreignConv.net_amount) ||
    !agreesToCent(Math.abs(eurGross - eurNet), eurConv.fee) ||
    !agreesToCent(Math.abs(foreignGross - foreignNet), foreignConv.fee)
  ) {
    return fxReason("conversion_amount_conflict");
  }
  if (eurConv.fee > 0 && foreignConv.fee > 0) {
    return fxReason("conversion_fee_conflict");
  }
  return null;
}

function fxReviewWarning(
  tradeReference: string,
  reason: FxReviewReason,
  conversionReference?: string,
): string {
  const orderContext = wrapUntrustedOcr(tradeReference) ?? "";
  const conversionContext = conversionReference === undefined
    ? ""
    : ` Conversion ${wrapUntrustedOcr(conversionReference) ?? ""}.`;
  return `${orderContext}: FX review [${reason.code}] ${reason.message}${conversionContext}`;
}

/**
 * 1:1 trade↔conversion assignment over the whole statement (plan Q2, Codex r1
 * #1), computed before anything is consumed and independent of row order.
 * Candidate edges: same statement day, the trade's currency, the trade's
 * direction, conversion foreign gross = the trade's conversion amount (to the
 * cent). A connected component with one trade and one conversion pairs;
 * otherwise only edges within ±60 s count, and they pair when every node has at
 * most one and they cover the smaller side; unmatched trades fall through to
 * the pool stages, unmatched conversions block (ambiguous). Otherwise the
 * component pairs only when its same-second edges are exact to the cent and
 * give every trade and conversion exactly one; any other component is
 * ambiguous: its trades are invalid_conversion_pair, its conversions block.
 */
function assignOneToOne(
  candidates: ReadonlyMap<number, ReadonlyArray<{ ref: string; ts: number | null; exact?: boolean }>>,
  tradeTs: ReadonlyMap<number, number | null>,
): { pairs: Map<number, string>; tradeState: Map<number, "paired" | "ambiguous" | "unmatched">; conversionState: Map<string, "paired" | "ambiguous"> } {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    let root = node;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(node, root);
    return root;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };
  const tradeNode = (index: number) => `t\u0000${index}`;
  const convNode = (ref: string) => `c\u0000${ref}`;
  const conversionTs = new Map<string, number | null>();
  for (const [index, list] of candidates) {
    for (const candidate of list) {
      union(tradeNode(index), convNode(candidate.ref));
      conversionTs.set(candidate.ref, candidate.ts);
    }
  }
  const components = new Map<string, { trades: number[]; conversions: string[] }>();
  for (const [index, list] of candidates) {
    if (list.length === 0) continue;
    const root = find(tradeNode(index));
    const component = components.get(root) ?? { trades: [], conversions: [] };
    component.trades.push(index);
    components.set(root, component);
  }
  for (const ref of conversionTs.keys()) components.get(find(convNode(ref)))!.conversions.push(ref);

  const pairs = new Map<number, string>();
  const tradeState = new Map<number, "paired" | "ambiguous" | "unmatched">();
  const conversionState = new Map<string, "paired" | "ambiguous">();
  for (const component of components.values()) {
    if (component.trades.length === 1 && component.conversions.length === 1) {
      pairs.set(component.trades[0]!, component.conversions[0]!);
      tradeState.set(component.trades[0]!, "paired");
      conversionState.set(component.conversions[0]!, "paired");
      continue;
    }
    const near: Array<[number, string]> = [];
    for (const index of component.trades) {
      const ts = tradeTs.get(index) ?? null;
      for (const candidate of candidates.get(index)!) {
        const convTs = conversionTs.get(candidate.ref) ?? null;
        if (ts !== null && convTs !== null && Math.abs(ts - convTs) <= FUNDING_WINDOW_SECONDS) near.push([index, candidate.ref]);
      }
    }
    const tradeDegree = new Map<number, number>();
    const convDegree = new Map<string, number>();
    for (const [index, ref] of near) {
      tradeDegree.set(index, (tradeDegree.get(index) ?? 0) + 1);
      convDegree.set(ref, (convDegree.get(ref) ?? 0) + 1);
    }
    const unique = [...tradeDegree.values(), ...convDegree.values()].every(degree => degree <= 1);
    const covers = near.length === Math.min(component.trades.length, component.conversions.length);
    if (unique && covers) {
      for (const [index, ref] of near) {
        pairs.set(index, ref);
        tradeState.set(index, "paired");
        conversionState.set(ref, "paired");
      }
      for (const index of component.trades) if (!pairs.has(index)) tradeState.set(index, "unmatched");
      for (const ref of component.conversions) if (!conversionState.has(ref)) conversionState.set(ref, "ambiguous");
      continue;
    }
    // A cent of tolerance can join neighbouring amounts (115.05 / 115.06). The group still resolves when
    // its same-second edges alone are a perfect matching of every member and each is exact to the cent:
    // every trade and every conversion has exactly one same-second edge (so the matching is the only one
    // on those edges). Otherwise it stays ambiguous: a component is never split, so a 70 s pair cannot
    // borrow the one-trade-one-conversion distance exemption (Codex review of Q4, #3).
    const sameSecond: Array<{ index: number; ref: string; exact: boolean }> = [];
    for (const index of component.trades) {
      const ts = tradeTs.get(index) ?? null;
      for (const candidate of candidates.get(index)!) {
        if (ts !== null && conversionTs.get(candidate.ref) === ts) sameSecond.push({ index, ref: candidate.ref, exact: candidate.exact === true });
      }
    }
    const tradeHits = new Map<number, number>();
    const conversionHits = new Map<string, number>();
    for (const edge of sameSecond) {
      tradeHits.set(edge.index, (tradeHits.get(edge.index) ?? 0) + 1);
      conversionHits.set(edge.ref, (conversionHits.get(edge.ref) ?? 0) + 1);
    }
    if (sameSecond.every(edge => edge.exact)
      && component.trades.every(index => tradeHits.get(index) === 1)
      && component.conversions.every(ref => conversionHits.get(ref) === 1)) {
      for (const edge of sameSecond) {
        pairs.set(edge.index, edge.ref);
        tradeState.set(edge.index, "paired");
        conversionState.set(edge.ref, "paired");
      }
      continue;
    }
    for (const index of component.trades) tradeState.set(index, "ambiguous");
    for (const ref of component.conversions) conversionState.set(ref, "ambiguous");
  }
  return { pairs, tradeState, conversionState };
}

function extractTrades(rows: AccountStatementRow[], options: TradeExtractionOptions = {}): TradeExtractionResult {
  // Index conversion rows by reference for quick lookup
  const conversionsByRef = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (row.type === "Conversion") {
      const existing = conversionsByRef.get(row.reference) ?? [];
      existing.push(row);
      conversionsByRef.set(row.reference, existing);
    }
  }
  const fundingTickers = options.fundingTickers ?? new Set<string>();

  const consumedConversions = new Set<string>();
  const fxWarnings: TradeExtractionWarning[] = [];
  const trades: InvestmentTrade[] = [];
  /** Foreign trades still to pair, by position in `trades`. */
  const foreign: Array<{ trade: InvestmentTrade; row: AccountStatementRow }> = [];
  const candidates = new Map<number, Array<{ ref: string; ts: number | null }>>();
  const tradeTs = new Map<number, number | null>();
  /** Non-fund USD trade rows and their pairing (pool roles). */
  const poolTradeState = new Map<number, "paired" | "ambiguous" | "unmatched">();

  for (const row of rows) {
    if (row.type !== "Buy" && row.type !== "Sell") continue;

    const trade: InvestmentTrade = {
      row_index: row.row_index,
      date: statementDay(row.date) ?? parseLightyearDate(row.date),
      datetime: row.date,
      reference: row.reference,
      ticker: row.ticker,
      isin: row.isin,
      type: row.type,
      quantity: row.quantity,
      ccy: row.ccy,
      price_per_share: row.price_per_share,
      gross_amount_ccy: Math.abs(row.gross_amount),
      eur_amount: 0,
      fee_eur: row.fee,
      fx_rate: null,
      fx_orientation: null,
      fx_review_reason: null,
      fx_fee_eur: 0,
      conversion_ref: null,
      conversion_row_indexes: [],
      cash_equivalent: isCashEquivalentTicker(row.ticker),
    };
    trades.push(trade);
    const isPoolTrade = normalizedCurrency(row.ccy) === "USD" && !fundingTickers.has(row.ticker);
    if (isPoolTrade) poolTradeState.set(row.row_index, "unmatched");

    const tradeAmountFailure = validateTradeAmounts(row);
    if (tradeAmountFailure) {
      trade.fx_review_reason = tradeAmountFailure;
      continue;
    }
    if (normalizedCurrency(row.ccy) === "EUR") {
      trade.eur_amount = Math.abs(row.gross_amount);
      continue;
    }
    const index = foreign.length;
    foreign.push({ trade, row });
    tradeTs.set(index, lightyearTimestampSeconds(row.date));
    // Skipped cash-fund tickers are never 1:1 members (plan D2): their rows are sweeps.
    if (fundingTickers.has(row.ticker)) { candidates.set(index, []); continue; }
    const tradeCurrency = normalizedCurrency(row.ccy);
    const orderDatePrefix = row.date.split(/[\sT]/)[0];
    const list: Array<{ ref: string; ts: number | null; exact: boolean }> = [];
    for (const [ref, conversionRows] of conversionsByRef) {
      const matching = conversionRows.find(conversionRow =>
        normalizedCurrency(conversionRow.ccy) === tradeCurrency &&
        conversionRow.date.split(/[\sT]/)[0] === orderDatePrefix &&
        conversionMatchesTradeDirection(row, conversionRow) &&
        agreesToCent(Math.abs(conversionRow.gross_amount), tradeConversionAmountCcy(row))
      );
      if (matching) {
        const exact = moneyToSafeCents(Math.abs(matching.gross_amount)) === moneyToSafeCents(tradeConversionAmountCcy(row));
        list.push({ ref, ts: lightyearTimestampSeconds(matching.date), exact });
      }
    }
    candidates.set(index, list);
  }

  const assignment = assignOneToOne(candidates, tradeTs);
  const conversionPairing = assignment.conversionState;
  /** USD trades left for the pool stages (no 1:1 assignment, not ambiguous). */
  const unpairedBuys: Array<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number }> = [];
  const failures = new Map<InvestmentTrade, { reason: FxReviewReason; conversionRef?: string }>();
  for (let index = 0; index < foreign.length; index++) {
    const { trade, row } = foreign[index]!;
    const state = assignment.tradeState.get(index);
    if (state === "ambiguous") poolTradeState.set(row.row_index, "ambiguous");
    const ref = assignment.pairs.get(index);
    if (ref === undefined) {
      failures.set(trade, { reason: fxReason("invalid_conversion_pair") });
      continue;
    }
    poolTradeState.set(row.row_index, "paired");
    const tradeCurrency = normalizedCurrency(row.ccy);
    const conversionRows = conversionsByRef.get(ref)!;
    const eurRows = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR");
    const foreignRows = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === tradeCurrency);
    if (conversionRows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1) {
      failures.set(trade, { reason: fxReason("invalid_conversion_pair"), conversionRef: ref });
      continue;
    }
    const eurConv = eurRows[0]!;
    const foreignConv = foreignRows[0]!;
    const conversionFailure = validateConversionAmounts(eurConv, foreignConv);
    if (conversionFailure) { failures.set(trade, { reason: conversionFailure, conversionRef: ref }); continue; }
    const resolution = resolveFxPair(Math.abs(eurConv.net_amount), Math.abs(foreignConv.net_amount), [eurConv.fx_rate, foreignConv.fx_rate]);
    if (!resolution.ok) { failures.set(trade, { reason: resolution.reason, conversionRef: ref }); continue; }
    const convertedFxFee = fxFeeToEur(eurConv, foreignConv, resolution);
    if (convertedFxFee === null) { failures.set(trade, { reason: fxReason("conversion_fee_conflict"), conversionRef: ref }); continue; }
    trade.eur_amount = Math.abs(eurConv.net_amount);
    trade.fx_rate = resolution.rate;
    trade.fx_orientation = resolution.orientation;
    trade.fx_fee_eur = convertedFxFee;
    trade.conversion_ref = ref;
    trade.conversion_row_indexes = [eurConv.row_index, foreignConv.row_index];
    consumedConversions.add(ref);
  }

  // A conversion missing a leg (not exactly one EUR + one foreign row) proves nothing about how its
  // day's trades were paid: an unpaired USD trade that day is held with it, never left to the pool.
  const orphanByDay = new Map<string, string>();
  for (const [ref, conversionRows] of conversionsByRef) {
    const eurLegs = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR").length;
    if (conversionRows.length === 2 && eurLegs === 1) continue;
    for (const conversionRow of conversionRows) {
      const day = rawStatementDatePrefix(conversionRow.date);
      const known = orphanByDay.get(day);
      if (known === undefined || ref < known) orphanByDay.set(day, ref);
    }
  }

  // Warnings in statement row order, as before.
  const foreignIndex = new Map(foreign.map((entry, index) => [entry.trade, index]));
  for (const trade of trades) {
    if (trade.fx_review_reason !== null) {
      fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
      continue;
    }
    const failure = failures.get(trade);
    if (!failure) continue;
    trade.fx_review_reason = failure.reason;
    const index = foreignIndex.get(trade)!;
    const { row } = foreign[index]!;
    if (failure.conversionRef === undefined && assignment.tradeState.get(index) !== "ambiguous" && normalizedCurrency(row.ccy) === "USD" && !fundingTickers.has(row.ticker)) {
      const orphan = orphanByDay.get(rawStatementDatePrefix(row.date));
      if (orphan !== undefined) failure.conversionRef = orphan;
      else unpairedBuys.push({ trade, row, warningIndex: fxWarnings.length });
    }
    fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, failure.reason, failure.conversionRef) });
  }

  // The pool stages never take a conversion the 1:1 stage claimed or blocked.
  const claimed = new Set<string>([...consumedConversions, ...conversionPairing.keys()]);
  const fundedConversionRefs = new Set<string>();
  if (fundingTickers.size > 0 && unpairedBuys.length > 0) {
    poolTradePass(conversionsByRef, claimed, unpairedBuys, fxWarnings, fundedConversionRefs, conversionPairing, poolTradeState);
    for (const ref of fundedConversionRefs) consumedConversions.add(ref);
  }

  // Sort by date ascending
  trades.sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime));
  return {
    trades, warnings: fxWarnings, consumedConversionRefs: consumedConversions, fundedConversionRefs,
    poolPairing: { trades: poolTradeState, conversions: conversionPairing, fundedConversions: fundedConversionRefs },
  };
}

/**
 * Pool stages (plan Q3, §2 "Pairing" 2–3) over the USD trades the 1:1 stage
 * left: a sell keeps its net in the pool (sell_in); a buy links to a remaining
 * EUR→USD conversion whose USD leg is in [buy − 60 s, buy] with a smaller
 * gross. A buy with exactly one such conversion that has no other buy pairs N:1
 * (pool part = gross − conversion USD); a buy with none is paid 100 % from the
 * pool; any other buy or conversion with a link is ambiguous. A pool trade is a
 * usd_pool_funded review until book_lightyear_trades values it.
 */
function poolTradePass(
  conversionsByRef: ReadonlyMap<string, AccountStatementRow[]>,
  claimed: ReadonlySet<string>,
  unpaired: ReadonlyArray<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number }>,
  fxWarnings: TradeExtractionWarning[],
  fundedConversionRefs: Set<string>,
  conversionPairing: Map<string, "paired" | "ambiguous">,
  poolTradeState: Map<number, "paired" | "ambiguous" | "unmatched">,
): void {
  const incoming: Array<{ ref: string; ts: number; grossCents: number; rows: AccountStatementRow[] }> = [];
  for (const [ref, conversionRows] of conversionsByRef) {
    if (claimed.has(ref)) continue;
    const usdLeg = conversionRows.find(row => normalizedCurrency(row.ccy) === "USD" && row.gross_amount > 0);
    const ts = usdLeg ? lightyearTimestampSeconds(usdLeg.date) : null;
    const grossCents = usdLeg ? moneyToSafeCents(Math.abs(usdLeg.gross_amount)) : null;
    if (usdLeg && ts !== null && grossCents !== null) incoming.push({ ref, ts, grossCents, rows: conversionRows });
  }
  const edges = new Map<InvestmentTrade, typeof incoming>();
  const conversionDegree = new Map<string, number>();
  const prepared: Array<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number; ts: number; grossCents: number; feeCents: number; netCents: number }> = [];
  for (const entry of unpaired) {
    const ts = lightyearTimestampSeconds(entry.row.date);
    const grossCents = moneyToSafeCents(Math.abs(entry.row.gross_amount));
    const feeCents = moneyToSafeCents(entry.row.fee);
    const netCents = moneyToSafeCents(Math.abs(entry.row.net_amount));
    if (ts === null || grossCents === null || feeCents === null || netCents === null) continue;
    prepared.push({ ...entry, ts, grossCents, feeCents, netCents });
    if (entry.row.type !== "Buy") continue;
    const linked = incoming.filter(conversion => conversion.ts >= ts - FUNDING_WINDOW_SECONDS && conversion.ts <= ts && conversion.grossCents < grossCents);
    edges.set(entry.trade, linked);
    for (const conversion of linked) conversionDegree.set(conversion.ref, (conversionDegree.get(conversion.ref) ?? 0) + 1);
  }
  const markPool = (entry: typeof prepared[number], pool: TradePool, reason: FxReviewReason = fxReason("usd_pool_funded")) => {
    entry.trade.pool = pool;
    entry.trade.fx_review_reason = reason;
    fxWarnings[entry.warningIndex] = { reference: entry.trade.reference, ticker: entry.trade.ticker, text: fxReviewWarning(entry.trade.reference, reason, pool.conversion_ref ?? undefined) };
  };
  for (const entry of prepared) {
    const base = { ts: entry.ts, gross_usd_cents: entry.grossCents, fee_usd_cents: entry.feeCents };
    if (entry.row.type === "Sell") {
      markPool(entry, { ...base, kind: "sell_in", conversion_ref: null, pool_usd_cents: entry.netCents, conv_eur_cents: 0 });
      continue;
    }
    const linked = edges.get(entry.trade) ?? [];
    if (linked.length === 0) {
      entry.trade.fx_fee_eur = 0;
      markPool(entry, { ...base, kind: "buy_relief", conversion_ref: null, pool_usd_cents: entry.grossCents, conv_eur_cents: 0 });
      continue;
    }
    if (linked.length > 1 || linked.some(conversion => conversionDegree.get(conversion.ref) !== 1)) {
      poolTradeState.set(entry.row.row_index, "ambiguous");
      for (const conversion of linked) conversionPairing.set(conversion.ref, "ambiguous");
      continue;
    }
    const candidate = linked[0]!;
    fundedConversionRefs.add(candidate.ref);
    const funded: TradePool = { ...base, kind: "buy_relief", conversion_ref: candidate.ref, pool_usd_cents: entry.grossCents - candidate.grossCents, conv_eur_cents: 0 };
    const eurRows = candidate.rows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR");
    const foreignRows = candidate.rows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "USD");
    if (candidate.rows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1) { markPool(entry, funded, fxReason("invalid_conversion_pair")); continue; }
    const eurConv = eurRows[0]!;
    const foreignConv = foreignRows[0]!;
    const conversionFailure = validateConversionAmounts(eurConv, foreignConv);
    if (conversionFailure) { markPool(entry, funded, conversionFailure); continue; }
    // A fee on the receiving USD leg leaves only the USD net to pay the buy, while the pool part and the
    // EUR fee are figured from the gross: held, never funded (astra review 2026-11-04 #1).
    if (foreignConv.fee !== 0) { markPool(entry, funded, fxReason("conversion_fee_conflict")); continue; }
    const resolution = resolveFxPair(Math.abs(eurConv.net_amount), Math.abs(foreignConv.net_amount), [eurConv.fx_rate, foreignConv.fx_rate]);
    if (!resolution.ok) { markPool(entry, funded, resolution.reason); continue; }
    const fxFee = fxFeeToEur(eurConv, foreignConv, resolution);
    const convEurCents = moneyToSafeCents(Math.abs(eurConv.net_amount));
    if (fxFee === null || convEurCents === null) { markPool(entry, funded, fxReason("conversion_fee_conflict")); continue; }
    entry.trade.eur_amount = Math.abs(eurConv.net_amount);
    entry.trade.fx_rate = resolution.rate;
    entry.trade.fx_orientation = resolution.orientation;
    entry.trade.fx_fee_eur = fxFee;
    entry.trade.conversion_ref = candidate.ref;
    entry.trade.conversion_row_indexes = [eurConv.row_index, foreignConv.row_index];
    markPool(entry, { ...funded, conv_eur_cents: convEurCents });
  }
}

/** Conversions a distribution must never claim: trade-reserved by amount plus the funded pass's (C4 1b). */
export function tradeReservedConversionRefsWithFunding(rows: AccountStatementRow[], fundingTickers: ReadonlySet<string>): ReadonlySet<string> {
  const reserved = new Set(collectTradeReservedConversionRefs(rows));
  const extraction = extractTrades(rows, { fundingTickers });
  // Conversions the 1:1 stage paired or blocked as ambiguous are never a distribution's (plan Q2).
  for (const ref of [...extraction.fundedConversionRefs, ...extraction.poolPairing.conversions.keys()]) reserved.add(ref);
  return reserved;
}

export { extractTrades as extractTradesForTesting };

function rawStatementDatePrefix(value: string): string {
  return value.split(/[\sT]/)[0]!;
}

function statementDay(value: string): string | null {
  const day = parseLightyearDate(value).split(/[T ]/)[0]!;
  return isStrictDate(day) ? day : null;
}

export { statementDay as statementDayForTesting };

function conversionRowsByReference(rows: AccountStatementRow[]): Map<string, AccountStatementRow[]> {
  const result = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (row.type !== "Conversion") continue;
    const group = result.get(row.reference) ?? [];
    group.push(row);
    result.set(row.reference, group);
  }
  return result;
}

interface CappedReferenceMatch {
  count: 0 | 1 | 2;
  uniqueReference: string | null;
}

interface TradeReservationEntry {
  amount: number;
  reference: string;
  row: AccountStatementRow;
}

interface TradeReservationGroup {
  entries: TradeReservationEntry[];
  nextActive: number[];
}

interface MutableTradeReservationIndex {
  groups: Map<string, TradeReservationGroup>;
  positionsByReference: Map<string, Array<{ group: TradeReservationGroup; index: number }>>;
}

interface ConversionCandidateIndex {
  buckets: Map<string, Set<string>>;
  wildcardCurrencyBuckets: Map<string, Set<string>>;
  bucketKeysByReference: Map<string, Array<{ wildcard: boolean; key: string }>>;
  evidenceByReference: Map<string, AccountStatementRow[]>;
}

function hasExactCandidateResidual(left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  const residual = Math.abs(Math.abs(left) - Math.abs(right));
  return Number.isFinite(residual) && residual <= strictCandidateResidualTolerance(left, right);
}

function candidateAmountBucket(amount: number): { kind: "cents"; value: number } | { kind: "exact"; value: string } | null {
  if (!isFiniteNonNegative(amount)) return null;
  const rounded = roundMoney(amount);
  const scaled = rounded * 100;
  if (Number.isFinite(scaled)) {
    const cents = Math.round(scaled);
    if (Number.isSafeInteger(cents) && roundMoney(cents / 100) === rounded) {
      return { kind: "cents", value: cents };
    }
  }
  return { kind: "exact", value: rounded.toString() };
}

function candidateBucketKey(day: string, currency: string, bucket: { kind: "cents"; value: number } | { kind: "exact"; value: string }): string {
  return `${day}\u0000${currency}\u0000${bucket.kind}:${bucket.value}`;
}

function candidateProbeKeys(day: string, currency: string, amount: number): string[] {
  const bucket = candidateAmountBucket(amount);
  if (bucket === null) return [];
  if (bucket.kind === "exact") return [candidateBucketKey(day, currency, bucket)];
  // Each raw amount can round by up to half a cent, while the authoritative
  // raw residual allows one cent plus bounded IEEE noise. Therefore two
  // rounded-cent buckets in either direction are the complete candidate
  // window; a third bucket is necessarily outside the final raw predicate.
  return [-2, -1, 0, 1, 2]
    .map(offset => bucket.value + offset)
    .filter(Number.isSafeInteger)
    .map(value => candidateBucketKey(day, currency, { kind: "cents", value }));
}

function emptyTradeReservationIndex(): MutableTradeReservationIndex {
  return { groups: new Map(), positionsByReference: new Map() };
}

function addTradeReservationEntry(
  index: MutableTradeReservationIndex,
  key: string,
  amount: number,
  row: AccountStatementRow,
): void {
  const group = index.groups.get(key) ?? { entries: [], nextActive: [] };
  group.entries.push({ amount, reference: row.reference, row });
  index.groups.set(key, group);
}

function finalizeTradeReservationIndex(index: MutableTradeReservationIndex): void {
  for (const group of index.groups.values()) {
    group.entries.sort((left, right) => left.amount - right.amount);
    group.nextActive = Array.from({ length: group.entries.length + 1 }, (_value, position) => position);
    for (let position = 0; position < group.entries.length; position++) {
      const reference = group.entries[position]!.reference;
      const positions = index.positionsByReference.get(reference) ?? [];
      positions.push({ group, index: position });
      index.positionsByReference.set(reference, positions);
    }
  }
}

function findNextActive(group: TradeReservationGroup, position: number): number {
  let root = position;
  while (group.nextActive[root] !== root) root = group.nextActive[root]!;
  let cursor = position;
  while (group.nextActive[cursor] !== cursor) {
    const next = group.nextActive[cursor]!;
    group.nextActive[cursor] = root;
    cursor = next;
  }
  return root;
}

function deactivateTradeReservationReference(index: MutableTradeReservationIndex, reference: string): void {
  for (const position of index.positionsByReference.get(reference) ?? []) {
    position.group.nextActive[position.index] = findNextActive(position.group, position.index + 1);
  }
  index.positionsByReference.delete(reference);
}

function lowerBoundTradeReservation(entries: readonly TradeReservationEntry[], target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (entries[middle]!.amount < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBoundTradeReservation(entries: readonly TradeReservationEntry[], target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (entries[middle]!.amount <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

const NEXT_FLOAT_BUFFER = new ArrayBuffer(8);
const NEXT_FLOAT_VIEW = new DataView(NEXT_FLOAT_BUFFER);

function nextUp(value: number): number {
  if (Number.isNaN(value) || value === Number.POSITIVE_INFINITY) return value;
  if (value === Number.NEGATIVE_INFINITY) return -Number.MAX_VALUE;
  if (value === 0) return Number.MIN_VALUE;
  NEXT_FLOAT_VIEW.setFloat64(0, value, false);
  const bits = NEXT_FLOAT_VIEW.getBigUint64(0, false);
  NEXT_FLOAT_VIEW.setBigUint64(0, bits + (value > 0 ? 1n : -1n), false);
  return NEXT_FLOAT_VIEW.getFloat64(0, false);
}

function nextDown(value: number): number {
  return -nextUp(-value);
}

interface TradeReservationBounds {
  lower: number;
  upper: number;
}

export interface TradeReservationDiagnostics {
  strict_candidate_visits?: number;
  legacy_candidate_visits?: number;
  strict_queries?: number;
  legacy_queries?: number;
  strict_cache_hits?: number;
  legacy_cache_hits?: number;
}

function incrementTradeReservationDiagnostic(
  diagnostics: TradeReservationDiagnostics | undefined,
  key: keyof TradeReservationDiagnostics,
): void {
  if (diagnostics) diagnostics[key] = (diagnostics[key] ?? 0) + 1;
}

function finiteNumberIdentity(value: number): string {
  NEXT_FLOAT_VIEW.setFloat64(0, value, false);
  return NEXT_FLOAT_VIEW.getBigUint64(0, false).toString(16).padStart(16, "0");
}

function strictTradeProbeIdentity(day: string, currency: string, wildcardCurrency: boolean, gross: number): string {
  return JSON.stringify([
    "strict",
    "raw-residual",
    day,
    wildcardCurrency ? "wildcard" : "exact",
    wildcardCurrency ? "*" : currency,
    finiteNumberIdentity(gross),
  ]);
}

function legacyTradeProbeIdentity(datePrefix: string, currency: string, gross: number): string {
  return JSON.stringify([
    "legacy",
    "rounded-cent",
    datePrefix,
    "exact",
    currency,
    finiteNumberIdentity(gross),
  ]);
}

function strictReservationBoundGuard(target: number, tolerance: number, bound: number): number {
  const scale = Math.max(1, Math.abs(target), Math.abs(tolerance), Math.abs(bound));
  const scaledMagnitude = (
    Math.abs(target) / scale +
    Math.abs(tolerance) / scale +
    Math.abs(bound) / scale
  );
  return Number.MIN_VALUE + Number.EPSILON * scale * scaledMagnitude * 8;
}

function strictTradeReservationBounds(target: number): TradeReservationBounds {
  const lowerTolerance = strictCandidateResidualTolerance(target, target);
  const rawLower = target - lowerTolerance;
  const lowerGuard = strictReservationBoundGuard(target, lowerTolerance, rawLower);

  let rawUpper = target + 0.01;
  for (let iteration = 0; iteration < 8; iteration++) {
    const expanded = target + strictCandidateResidualTolerance(target, rawUpper);
    if (expanded <= rawUpper) break;
    rawUpper = expanded;
  }
  const upperTolerance = strictCandidateResidualTolerance(target, rawUpper);
  const upperGuard = strictReservationBoundGuard(target, upperTolerance, rawUpper);

  return {
    lower: nextDown(rawLower - lowerGuard),
    upper: nextUp(rawUpper + upperGuard),
  };
}

function queryTradeReservationIndex(
  index: MutableTradeReservationIndex,
  key: string,
  target: number,
  tolerance: number,
  matches: (row: AccountStatementRow) => boolean,
  reserve: (reference: string) => void,
  bounds?: TradeReservationBounds,
  onCandidateVisit?: () => void,
): void {
  const group = index.groups.get(key);
  if (!group) return;
  const lower = lowerBoundTradeReservation(group.entries, bounds?.lower ?? target - tolerance);
  const upper = upperBoundTradeReservation(group.entries, bounds?.upper ?? target + tolerance);
  for (
    let position = findNextActive(group, lower);
    position < upper;
    position = findNextActive(group, position + 1)
  ) {
    const entry = group.entries[position]!;
    onCandidateVisit?.();
    if (matches(entry.row)) reserve(entry.reference);
  }
}

function strictTradeReservationKey(day: string, currency: string, wildcard: boolean): string {
  return `${wildcard ? "*" : "="}\u0000${day}\u0000${currency}`;
}

function legacyTradeReservationKey(datePrefix: string, currency: string): string {
  return `${datePrefix}\u0000${currency}`;
}

function buildTradeReservationIndexes(rows: AccountStatementRow[]): {
  strictH17: MutableTradeReservationIndex;
  legacyH16: MutableTradeReservationIndex;
} {
  const strictH17 = emptyTradeReservationIndex();
  const legacyH16 = emptyTradeReservationIndex();
  for (const row of rows) {
    if (row.type !== "Conversion") continue;
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);

    const day = statementDay(row.date);
    if (day !== null && currency !== "" && currency !== "EUR" && isFinitePositive(amount)) {
      addTradeReservationEntry(strictH17, strictTradeReservationKey(day, currency, false), amount, row);
      addTradeReservationEntry(strictH17, strictTradeReservationKey(day, "*", true), amount, row);
    }

    if (currency !== "EUR" && Number.isFinite(amount)) {
      addTradeReservationEntry(legacyH16, legacyTradeReservationKey(rawStatementDatePrefix(row.date), currency), roundMoney(amount), row);
    }
  }
  finalizeTradeReservationIndex(strictH17);
  finalizeTradeReservationIndex(legacyH16);
  return { strictH17, legacyH16 };
}

function reserveAndPruneTradeReference(
  reference: string,
  reserved: Set<string>,
  strict: MutableTradeReservationIndex,
  legacy: MutableTradeReservationIndex,
): void {
  if (reserved.has(reference)) return;
  reserved.add(reference);
  deactivateTradeReservationReference(strict, reference);
  deactivateTradeReservationReference(legacy, reference);
}

function addReferenceToBucket(
  index: ConversionCandidateIndex,
  reference: string,
  wildcard: boolean,
  key: string,
): void {
  const buckets = wildcard ? index.wildcardCurrencyBuckets : index.buckets;
  const references = buckets.get(key) ?? new Set<string>();
  if (references.has(reference)) return;
  references.add(reference);
  buckets.set(key, references);
  const keys = index.bucketKeysByReference.get(reference) ?? [];
  keys.push({ wildcard, key });
  index.bucketKeysByReference.set(reference, keys);
}

function buildConversionCandidateIndex(
  rows: AccountStatementRow[],
  excludedReferences: ReadonlySet<string> = new Set(),
): ConversionCandidateIndex {
  const index: ConversionCandidateIndex = {
    buckets: new Map(),
    wildcardCurrencyBuckets: new Map(),
    bucketKeysByReference: new Map(),
    evidenceByReference: new Map(),
  };
  for (const row of rows) {
    if (row.type !== "Conversion" || excludedReferences.has(row.reference)) continue;
    const day = statementDay(row.date);
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);
    const bucket = candidateAmountBucket(amount);
    if (day === null || currency === "" || currency === "EUR" || bucket === null) continue;
    const evidence = index.evidenceByReference.get(row.reference) ?? [];
    evidence.push(row);
    index.evidenceByReference.set(row.reference, evidence);
    addReferenceToBucket(index, row.reference, false, candidateBucketKey(day, currency, bucket));
    addReferenceToBucket(index, row.reference, true, candidateBucketKey(day, "*", bucket));
  }
  return index;
}

function referenceHasExactCandidateEvidence(
  index: ConversionCandidateIndex,
  reference: string,
  day: string,
  currency: string,
  amount: number,
  wildcardCurrency: boolean,
): boolean {
  return (index.evidenceByReference.get(reference) ?? []).some(row => {
    const rowCurrency = normalizedCurrency(row.ccy);
    return statementDay(row.date) === day &&
      rowCurrency !== "" &&
      rowCurrency !== "EUR" &&
      (wildcardCurrency || rowCurrency === currency) &&
      hasExactCandidateResidual(row.gross_amount, amount);
  });
}

function probeCappedReferences(
  index: ConversionCandidateIndex,
  day: string,
  currency: string,
  amount: number,
  wildcardCurrency = false,
): CappedReferenceMatch {
  const buckets = wildcardCurrency ? index.wildcardCurrencyBuckets : index.buckets;
  const bucketCurrency = wildcardCurrency ? "*" : currency;
  let first: string | null = null;
  for (const key of candidateProbeKeys(day, bucketCurrency, amount)) {
    for (const reference of buckets.get(key) ?? []) {
      if (!referenceHasExactCandidateEvidence(index, reference, day, currency, amount, wildcardCurrency)) continue;
      if (reference === first) continue;
      if (first === null) {
        first = reference;
        continue;
      }
      return { count: 2, uniqueReference: null };
    }
  }
  return first === null
    ? { count: 0, uniqueReference: null }
    : { count: 1, uniqueReference: first };
}

type DistributionCandidateIndex = Map<string, Set<LightyearDistribution>>;

function buildDistributionCandidateIndex(
  distributions: readonly LightyearDistribution[],
  sourceRowsByIndex: ReadonlyMap<number, AccountStatementRow>,
): DistributionCandidateIndex {
  const index: DistributionCandidateIndex = new Map();
  for (const distribution of distributions) {
    const source = sourceRowsByIndex.get(distribution.row_index);
    if (!source || distribution.currency === "" || distribution.currency === "EUR" || !isFinitePositive(distribution.net_amount)) continue;
    const day = statementDay(source.date);
    const bucket = candidateAmountBucket(distribution.net_amount);
    if (day === null || bucket === null) continue;
    const key = candidateBucketKey(day, distribution.currency, bucket);
    const owners = index.get(key) ?? new Set<LightyearDistribution>();
    owners.add(distribution);
    index.set(key, owners);
  }
  return index;
}

function countCappedDistributionOwners(
  candidateRows: readonly AccountStatementRow[],
  distributionIndex: DistributionCandidateIndex,
  sourceRowsByIndex: ReadonlyMap<number, AccountStatementRow>,
): 0 | 1 | 2 {
  let first: LightyearDistribution | null = null;
  for (const row of candidateRows) {
    const day = statementDay(row.date);
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);
    if (day === null || currency === "" || currency === "EUR" || !isFinitePositive(amount)) continue;
    for (const key of candidateProbeKeys(day, currency, amount)) {
      for (const distribution of distributionIndex.get(key) ?? []) {
        const source = sourceRowsByIndex.get(distribution.row_index);
        if (
          !source ||
          statementDay(source.date) !== day ||
          distribution.currency !== currency ||
          !hasExactCandidateResidual(distribution.net_amount, amount)
        ) continue;
        if (distribution === first) continue;
        if (first === null) {
          first = distribution;
          continue;
        }
        return 2;
      }
    }
  }
  return first === null ? 0 : 1;
}

export function collectTradeReservedConversionRefs(
  rows: AccountStatementRow[],
  diagnostics?: TradeReservationDiagnostics,
): ReadonlySet<string> {
  const indexes = buildTradeReservationIndexes(rows);
  const reserved = new Set<string>();
  const processedStrictProbes = new Set<string>();
  const processedLegacyProbes = new Set<string>();
  for (const trade of rows) {
    if (trade.type !== "Buy" && trade.type !== "Sell") continue;
    const day = statementDay(trade.date);
    // The conversion is built around the cash that moves in the trade currency:
    // the gross for a buy and the net for a sell, since the fee sits inside the
    // gross. Reserving a sell against its gross looked for a conversion the
    // statement never contains.
    const conversionAmount = tradeConversionAmountCcy(trade);
    const currency = normalizedCurrency(trade.ccy);

    if (day !== null && isFinitePositive(conversionAmount) && currency !== "EUR") {
      const wildcardCurrency = currency === "";
      const probeIdentity = strictTradeProbeIdentity(day, currency, wildcardCurrency, conversionAmount);
      if (processedStrictProbes.has(probeIdentity)) {
        incrementTradeReservationDiagnostic(diagnostics, "strict_cache_hits");
      } else {
        incrementTradeReservationDiagnostic(diagnostics, "strict_queries");
        queryTradeReservationIndex(
          indexes.strictH17,
          strictTradeReservationKey(day, wildcardCurrency ? "*" : currency, wildcardCurrency),
          conversionAmount,
          strictCandidateResidualTolerance(conversionAmount, conversionAmount),
          row => {
            const rowCurrency = normalizedCurrency(row.ccy);
            return statementDay(row.date) === day &&
              rowCurrency !== "" &&
              rowCurrency !== "EUR" &&
              (wildcardCurrency || rowCurrency === currency) &&
              hasExactCandidateResidual(row.gross_amount, conversionAmount);
          },
          reference => reserveAndPruneTradeReference(reference, reserved, indexes.strictH17, indexes.legacyH16),
          strictTradeReservationBounds(conversionAmount),
          () => incrementTradeReservationDiagnostic(diagnostics, "strict_candidate_visits"),
        );
        processedStrictProbes.add(probeIdentity);
      }
    }

    if (validateTradeAmounts(trade) === null && currency !== "EUR") {
      const datePrefix = rawStatementDatePrefix(trade.date);
      const roundedConversionAmount = roundMoney(conversionAmount);
      const probeIdentity = legacyTradeProbeIdentity(datePrefix, currency, conversionAmount);
      if (processedLegacyProbes.has(probeIdentity)) {
        incrementTradeReservationDiagnostic(diagnostics, "legacy_cache_hits");
      } else {
        incrementTradeReservationDiagnostic(diagnostics, "legacy_queries");
        queryTradeReservationIndex(
          indexes.legacyH16,
          legacyTradeReservationKey(datePrefix, currency),
          roundedConversionAmount,
          LEGACY_CENT_MATCH_TOLERANCE,
          row => rawStatementDatePrefix(row.date) === datePrefix &&
            normalizedCurrency(row.ccy) === currency &&
            agreesToCent(Math.abs(row.gross_amount), conversionAmount),
          reference => reserveAndPruneTradeReference(reference, reserved, indexes.strictH17, indexes.legacyH16),
          undefined,
          () => incrementTradeReservationDiagnostic(diagnostics, "legacy_candidate_visits"),
        );
        processedLegacyProbes.add(probeIdentity);
      }
    }
  }
  return reserved;
}

function distributionWarning(
  reference: string,
  reason: FxReviewReason,
  candidateReference?: string,
): string {
  const candidate = candidateReference === undefined
    ? ""
    : ` Conversion ${wrapUntrustedOcr(candidateReference) ?? ""}.`;
  return `${wrapUntrustedOcr(reference) ?? ""}: distribution review [${reason.code}] ${reason.message}${candidate}`;
}

function hasRawDistributionArithmetic(row: AccountStatementRow): boolean {
  const componentTotal = row.net_amount + row.tax_amount + row.fee;
  if (!Number.isFinite(componentTotal)) return false;
  const residual = Math.abs(row.gross_amount - componentTotal);
  return Number.isFinite(residual) &&
    residual <= 0.01 + boundedIeeeNoise(
      row.gross_amount,
      componentTotal,
      row.net_amount,
      row.tax_amount,
      row.fee,
    );
}

function nominalDistributionFailure(row: AccountStatementRow, currency: string): FxReviewReason | null {
  if (currency === "") return fxReason("distribution_currency_missing");
  if (
    !isFinitePositive(row.gross_amount) ||
    !isFiniteNonNegative(row.net_amount) ||
    !isFiniteNonNegative(row.tax_amount) ||
    !isFiniteNonNegative(row.fee) ||
    !hasRawDistributionArithmetic(row) ||
    !agreesToCent(row.gross_amount, row.net_amount + row.tax_amount + row.fee) ||
    (currency !== "EUR" && !isFinitePositive(row.net_amount))
  ) return fxReason("distribution_amount_conflict");
  return null;
}

function isBookableDistribution(distribution: LightyearDistribution): boolean {
  const { gross_eur, net_eur, tax_eur, fee_eur } = distribution;
  if (
    distribution.fx_review_reason !== null ||
    gross_eur === null || net_eur === null || tax_eur === null || fee_eur === null ||
    !isFinitePositive(gross_eur) ||
    !isFiniteNonNegative(net_eur) ||
    !isFiniteNonNegative(tax_eur) ||
    !isFiniteNonNegative(fee_eur) ||
    !hasExactRoundedMoneyBalance(gross_eur, net_eur, tax_eur, fee_eur)
  ) return false;
  return distribution.currency === "EUR"
    ? distribution.fx_provenance === null
    : distribution.fx_provenance !== null;
}

function sumBookableDistributionGrossEur(distributions: readonly LightyearDistribution[]): number {
  let totalCents = 0;
  for (const distribution of distributions) {
    if (!isBookableDistribution(distribution) || distribution.gross_eur === null) continue;
    const grossCents = moneyToSafeCents(distribution.gross_eur);
    if (grossCents === null) return 0;
    const nextTotal = totalCents + grossCents;
    if (!Number.isSafeInteger(nextTotal) || nextTotal > MAX_UNAMBIGUOUS_MONEY_CENTS) return 0;
    totalCents = nextTotal;
  }
  return roundMoney(totalCents / 100);
}

function extractDistributions(
  rows: AccountStatementRow[],
  tradeReservedConversionRefs: ReadonlySet<string>,
  options: DistributionExtractionOptions = {},
): DistributionExtractionResult {
  const ecbKeys = new Set<string>();
  const unconvertedRowIndexes = new Set<number>();
  const sourceRows = rows.filter(r => r.type === "Distribution" || r.type === "Dividend" || r.type === "Interest" || r.type === "Reward");
  const sourceRowsByIndex = new Map(sourceRows.map(row => [row.row_index, row]));
  const conversions = conversionRowsByReference(rows);
  const distributions: LightyearDistribution[] = sourceRows.map(row => ({
    row_index: row.row_index,
    date: statementDay(row.date) ?? parseLightyearDate(row.date),
    reference: row.reference,
    type: row.type,
    ticker: row.ticker,
    isin: row.isin,
    currency: normalizedCurrency(row.ccy),
    gross_amount: row.gross_amount,
    fee: row.fee,
    net_amount: row.net_amount,
    tax_amount: row.tax_amount,
    gross_eur: null,
    fee_eur: null,
    net_eur: null,
    tax_eur: null,
    fx_provenance: null,
    fx_review_reason: null,
  }));

  const rawCandidateIndex = buildConversionCandidateIndex(rows);
  const availableCandidateIndex = buildConversionCandidateIndex(rows, tradeReservedConversionRefs);
  const rawCandidates = new Map<LightyearDistribution, CappedReferenceMatch>();
  const availableCandidates = new Map<LightyearDistribution, CappedReferenceMatch>();
  for (const distribution of distributions) {
    const source = sourceRowsByIndex.get(distribution.row_index)!;
    const day = statementDay(source.date);
    const nominalFailure = day === null
      ? fxReason("invalid_date")
      : nominalDistributionFailure(source, distribution.currency);
    const canProbe = day !== null && distribution.currency !== "" && distribution.currency !== "EUR" && isFinitePositive(distribution.net_amount);
    const raw = canProbe
      ? probeCappedReferences(rawCandidateIndex, day, distribution.currency, distribution.net_amount)
      : { count: 0 as const, uniqueReference: null };
    const available = canProbe
      ? probeCappedReferences(availableCandidateIndex, day, distribution.currency, distribution.net_amount)
      : { count: 0 as const, uniqueReference: null };
    rawCandidates.set(distribution, raw);
    availableCandidates.set(distribution, available);
    if (nominalFailure) {
      distribution.fx_review_reason = nominalFailure;
      continue;
    }
    if (distribution.currency === "EUR") {
      try {
        const grossEur = roundMoney(distribution.gross_amount);
        const netEur = roundMoney(distribution.net_amount);
        const taxEur = roundMoney(distribution.tax_amount);
        const feeEur = roundMoney(distribution.fee);
        if (
          !isFinitePositive(grossEur) ||
          !isFiniteNonNegative(netEur) ||
          !isFiniteNonNegative(taxEur) ||
          !isFiniteNonNegative(feeEur) ||
          !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur)
        ) {
          distribution.fx_review_reason = fxReason("distribution_amount_conflict");
          continue;
        }
        distribution.gross_eur = grossEur;
        distribution.net_eur = netEur;
        distribution.tax_eur = taxEur;
        distribution.fee_eur = feeEur;
      } catch {
        distribution.fx_review_reason = fxReason("distribution_amount_conflict");
        distribution.gross_eur = distribution.net_eur = distribution.tax_eur = distribution.fee_eur = null;
      }
      continue;
    }
  }

  const distributionCandidateIndex = buildDistributionCandidateIndex(distributions, sourceRowsByIndex);
  const ownerCounts = new Map<string, 0 | 1 | 2>();

  const consumedConversionRefs = new Set<string>();
  for (const distribution of distributions) {
    const rawProbe = rawCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
    if (distribution.currency !== "EUR" && distribution.currency !== "" && rawProbe.count === 0) {
      unconvertedRowIndexes.add(distribution.row_index);
    }
    if (distribution.fx_review_reason || distribution.currency === "EUR") continue;
    const available = availableCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
    // A retained foreign distribution (no conversion candidate at all, not
    // even a reserved one) is valued at the ECB rate of its statement day.
    if (options.fxSource === "ecb" && rawProbe.count === 0 && available.count === 0) {
      valueAtEcbRate(distribution, sourceRowsByIndex.get(distribution.row_index)!, options.fxOutcomes, ecbKeys);
      continue;
    }
    if (available.count !== 1 || available.uniqueReference === null) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const reference = available.uniqueReference;
    const candidateRows = conversions.get(reference) ?? [];
    let ownerCount = ownerCounts.get(reference);
    if (ownerCount === undefined) {
      ownerCount = countCappedDistributionOwners(candidateRows, distributionCandidateIndex, sourceRowsByIndex);
      ownerCounts.set(reference, ownerCount);
    }
    if (ownerCount !== 1) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const eurRows = candidateRows.filter(row => normalizedCurrency(row.ccy) === "EUR");
    const foreignRows = candidateRows.filter(row => normalizedCurrency(row.ccy) === distribution.currency);
    const day = statementDay(sourceRowsByIndex.get(distribution.row_index)!.date);
    if (
      candidateRows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1 ||
      day === null ||
      candidateRows.some(row => statementDay(row.date) !== day)
    ) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const eur = eurRows[0]!;
    const foreign = foreignRows[0]!;
    if (!isFinitePositive(Math.abs(eur.net_amount)) || !isFinitePositive(Math.abs(foreign.net_amount))) {
      distribution.fx_review_reason = fxReason("invalid_net_amount");
      continue;
    }
    const amountFailure = validateConversionAmounts(eur, foreign);
    if (amountFailure && amountFailure.code !== "conversion_fee_conflict") {
      distribution.fx_review_reason = amountFailure;
      continue;
    }
    if (eur.net_amount <= 0 || foreign.net_amount >= 0) {
      distribution.fx_review_reason = fxReason("conversion_amount_conflict");
      continue;
    }
    if (eur.fee !== 0 || foreign.fee !== 0) {
      distribution.fx_review_reason = fxReason("conversion_fee_conflict");
      continue;
    }
    const resolution = resolveFxPair(Math.abs(eur.net_amount), Math.abs(foreign.net_amount), [eur.fx_rate, foreign.fx_rate]);
    if (!resolution.ok) {
      distribution.fx_review_reason = resolution.reason;
      continue;
    }
    try {
      const netEur = roundMoney(Math.abs(eur.net_amount));
      const taxEur = roundMoney(convertForeignToEur(distribution.tax_amount, resolution.rate, resolution.orientation));
      const feeEur = roundMoney(convertForeignToEur(distribution.fee, resolution.rate, resolution.orientation));
      const grossEur = roundMoney(netEur + taxEur + feeEur);
      const directGross = convertForeignToEur(distribution.gross_amount, resolution.rate, resolution.orientation);
      const roundedDirectGross = roundMoney(directGross);
      if (
        !isFinitePositive(grossEur) ||
        !isFiniteNonNegative(netEur) ||
        !isFiniteNonNegative(taxEur) ||
        !isFiniteNonNegative(feeEur) ||
        !isFiniteNonNegative(roundedDirectGross) ||
        moneyToSafeCents(roundedDirectGross) === null ||
        !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur) ||
        !agreesToCent(grossEur, roundedDirectGross)
      ) {
        distribution.fx_review_reason = fxReason("distribution_amount_conflict");
        continue;
      }
      distribution.net_eur = netEur;
      distribution.tax_eur = taxEur;
      distribution.fee_eur = feeEur;
      distribution.gross_eur = grossEur;
      distribution.fx_provenance = {
        source: "statement_conversion",
        rate: resolution.rate,
        orientation: resolution.orientation,
        conversion_reference: reference,
        conversion_row_indexes: [eur.row_index, foreign.row_index],
      };
      consumedConversionRefs.add(reference);
    } catch {
      distribution.fx_review_reason = fxReason("distribution_amount_conflict");
      distribution.gross_eur = distribution.net_eur = distribution.tax_eur = distribution.fee_eur = null;
      distribution.fx_provenance = null;
    }
  }

  const aggregateContributors = distributions.filter(isBookableDistribution);
  const aggregateGrossCents = aggregateContributors.map(distribution =>
    distribution.gross_eur === null ? null : moneyToSafeCents(distribution.gross_eur)
  );
  let aggregateTotalCents = 0;
  let aggregateIsSafe = true;
  for (const grossCents of aggregateGrossCents) {
    if (
      grossCents === null ||
      grossCents < 0 ||
      aggregateTotalCents > MAX_UNAMBIGUOUS_MONEY_CENTS - grossCents
    ) {
      aggregateIsSafe = false;
      break;
    }
    aggregateTotalCents += grossCents;
  }

  if (!aggregateIsSafe) {
    for (const distribution of aggregateContributors) {
      if (distribution.fx_provenance !== null && distribution.fx_provenance.source === "statement_conversion") {
        consumedConversionRefs.delete(distribution.fx_provenance.conversion_reference);
      }
      distribution.gross_eur = null;
      distribution.net_eur = null;
      distribution.tax_eur = null;
      distribution.fee_eur = null;
      distribution.fx_provenance = null;
      distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    }
  }

  const warnings = distributions
    .filter(distribution => distribution.fx_review_reason !== null)
    .map(distribution => {
      const raw = rawCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
      return distributionWarning(
        distribution.reference,
        distribution.fx_review_reason!,
        raw.count === 1 ? raw.uniqueReference ?? undefined : undefined,
      );
    });
  return { distributions, warnings, consumedConversionRefs, ecbKeys, unconvertedRowIndexes };
}

/**
 * Value one retained foreign distribution at the ECB rate of its statement day
 * (each leg converted and rounded, gross = net + tax + fee in cents, which must
 * agree with the directly converted gross to the cent). Without an outcome map
 * (first pass) only the key is collected.
 */
function valueAtEcbRate(
  distribution: LightyearDistribution,
  source: AccountStatementRow,
  outcomes: FrozenFxOutcomes | undefined,
  keys: Set<string>,
): void {
  const day = statementDay(source.date);
  if (day === null) {
    distribution.fx_review_reason = fxReason("invalid_date");
    return;
  }
  keys.add(fxOutcomeKey(distribution.currency, day));
  if (outcomes === undefined) {
    distribution.fx_review_reason = fxReason("fx_rate_unbound");
    return;
  }
  const outcome = replayFrozenFx(outcomes, distribution.currency, day);
  if (!outcome.ok) {
    distribution.fx_review_reason = fxReason(outcome.code);
    return;
  }
  // Exact decimal arithmetic on the published rate string (half-up cents), never a float division.
  const toEur = (amount: number) => {
    const cents = moneyToSafeCents(amount);
    const eurCents = cents === null ? null : usdCentsToEurCents(cents, outcome.rate.rate);
    return eurCents === null ? Number.NaN : eurCents / 100;
  };
  const netEur = toEur(distribution.net_amount);
  const taxEur = toEur(distribution.tax_amount);
  const feeEur = toEur(distribution.fee);
  const netCents = moneyToSafeCents(netEur);
  const taxCents = moneyToSafeCents(taxEur);
  const feeCents = moneyToSafeCents(feeEur);
  const directGross = toEur(distribution.gross_amount);
  if (netCents === null || taxCents === null || feeCents === null || moneyToSafeCents(directGross) === null) {
    distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    return;
  }
  const grossEur = roundMoney((netCents + taxCents + feeCents) / 100);
  if (
    !isFinitePositive(grossEur) ||
    !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur) ||
    !agreesToCent(grossEur, directGross)
  ) {
    distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    return;
  }
  distribution.net_eur = netEur;
  distribution.tax_eur = taxEur;
  distribution.fee_eur = feeEur;
  distribution.gross_eur = grossEur;
  distribution.fx_provenance = { ...outcome.rate };
}

interface LightyearRefLookup {
  reference: string;
  date: string;
}

// Scans a pre-loaded journal snapshot (from the BookingGuard) rather than
// issuing its own listAll — this keeps the legacy raw-ref date-cross-check
// (which the guard's LY:-prefix Lane A does not model) while sharing the single
// per-run snapshot. The guard handles the canonical LY: prefix at create time;
// this function additionally catches legacy journals booked with a bare ref.
function findExistingJournalsByRef(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): Set<string> {
  return new Set(matchJournalsByRef(allJournals, lookups).map(match => match.reference));
}

/** Journals that claim statement references, indexed for per-row checks. */
interface ExistingRefMatches {
  refs: Set<string>;
  /** reference → effective date → number of journals claiming it on that date. */
  journalCountByRefDate: Map<string, Map<string, number>>;
  /** reference → ids of the journals claiming it (ascending). */
  idsByRef: Map<string, number[]>;
  /** Ids of every claiming journal; never a legacy candidate for another row. */
  journalIds: Set<number>;
}

function resolveExistingRefs(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): ExistingRefMatches {
  const result: ExistingRefMatches = { refs: new Set(), journalCountByRefDate: new Map(), idsByRef: new Map(), journalIds: new Set() };
  for (const { reference, journal } of matchJournalsByRef(allJournals, lookups)) {
    result.refs.add(reference);
    if (typeof journal.id === "number") {
      if (result.journalIds.has(journal.id)) continue;
      const counts = result.journalCountByRefDate.get(reference) ?? new Map<string, number>();
      counts.set(journal.effective_date, (counts.get(journal.effective_date) ?? 0) + 1);
      result.journalCountByRefDate.set(reference, counts);
      result.journalIds.add(journal.id);
      const ids = result.idsByRef.get(reference) ?? [];
      if (!ids.includes(journal.id)) ids.push(journal.id);
      result.idsByRef.set(reference, ids.sort((a, b) => a - b));
    }
  }
  return result;
}

/** Max journal detail GETs spent on loading earlier drafts' postings. */
export const PENDING_DUPLICATE_DETAIL_LIMIT = 50;

/**
 * An earlier, still-unregistered journal that claims a statement reference
 * this run skipped as a duplicate. This run did not create or review it, so it
 * is reported with its own date and postings for comparison with the
 * statement row — never merged into the confirm list.
 */
export interface LightyearPendingDuplicateJournal {
  journal_id: number;
  /** Statement reference the journal claims (sandboxed CSV text). */
  reference: string;
  effective_date: string;
  /** Sandboxed: may carry CSV-origin text. */
  document_number: string | null;
  /** Sandboxed: may carry CSV-origin text. */
  title: string | null;
  postings: Array<{
    accounts_id: number;
    accounts_dimensions_id: number | null;
    type: "D" | "C" | null;
    amount: number;
    base_amount: number | null;
    cl_currencies_id: string | null;
  }> | null;
  /** Postings could not be loaded (detail budget or read failure); read the journal with get_journal. */
  postings_unavailable?: true;
  /**
   * The journal's current detail no longer matches the list entry that made it
   * a pending draft for `reference` (it was registered, deleted, or its
   * document number no longer claims the reference). The entry shows the
   * current detail and `postings: null`; it is held — never offered for
   * approval as a matching draft.
   */
  snapshot_mismatch?: LightyearPendingDuplicateMismatch;
  /** Internal hold, filtered out before rendering any approval lists. */
  confirmation_blocked?: true;
}

export type LightyearPendingDuplicateMismatch = "registered_since_listing" | "deleted_since_listing" | "reference_changed";

/**
 * Earlier unregistered drafts for the skipped duplicate refs, with their
 * postings (fetched per journal when the list omitted them, bounded by
 * PENDING_DUPLICATE_DETAIL_LIMIT). A failed or over-budget read leaves
 * `postings: null` with `postings_unavailable` rather than failing the run.
 */
export async function loadPendingDuplicateJournals(
  api: ApiContext,
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
  store: UsdPoolStore = defaultUsdPoolStore,
): Promise<LightyearPendingDuplicateJournal[]> {
  const seen = new Set<number>();
  const matches: Array<{ reference: string; journal: Journal }> = [];
  for (const match of matchJournalsByRef(allJournals, lookups)) {
    const id = match.journal.id;
    if (match.journal.registered || typeof id !== "number" || seen.has(id)) continue;
    seen.add(id);
    matches.push(match);
  }
  if (!matches.length) return [];
  // A retry can have no new pool commands. Check persisted intents even
  // then, including those from another pool on this same connection.
  const unresolved = new Set<string>();
  let unreadable = false;
  try {
    store.reset();
    for (const record of store.read() ?? []) {
      if (record.record === "event" && record.state === "intent") unresolved.add(record.document_number);
    }
  } catch {
    unreadable = true;
  }
  let budget = PENDING_DUPLICATE_DETAIL_LIMIT;
  const out: LightyearPendingDuplicateJournal[] = [];
  for (const { reference, journal } of matches) {
    // Every field of an entry comes from ONE snapshot: the list entry when it
    // already carries postings, otherwise the journal's current detail. A
    // detail that no longer is an unregistered draft claiming `reference` is
    // held rather than shown with the list entry's identity.
    let snapshot: Journal = journal;
    let detailed: Journal | undefined = journal.postings && journal.postings.length > 0 ? journal : undefined;
    let mismatch: LightyearPendingDuplicateMismatch | undefined;
    if (detailed === undefined && budget > 0) {
      budget--;
      try {
        detailed = await api.journals.get(journal.id as number);
      } catch {
        detailed = undefined;
      }
      if (detailed !== undefined) {
        snapshot = detailed;
        if (detailed.is_deleted) mismatch = "deleted_since_listing";
        else if (detailed.registered) mismatch = "registered_since_listing";
        else if (!matchJournalsByRef([detailed], lookups).some(m => m.reference === reference)) mismatch = "reference_changed";
      }
    }
    const postings = mismatch !== undefined ? undefined : detailed?.postings?.filter(p => !p.is_deleted).map(p => ({
      accounts_id: p.accounts_id,
      accounts_dimensions_id: p.accounts_dimensions_id ?? null,
      type: p.type ?? null,
      amount: p.amount,
      base_amount: p.base_amount ?? null,
      cl_currencies_id: p.cl_currencies_id ?? null,
    }));
    const hasPostings = postings !== undefined && postings.length > 0;
    out.push({
      journal_id: journal.id as number,
      ...(unreadable || unresolved.has(`LY:${reference}`) || unresolved.has(String(snapshot.document_number))
        ? { confirmation_blocked: true as const } : {}),
      reference: wrapUntrustedOcr(reference) ?? reference,
      effective_date: snapshot.effective_date,
      document_number: snapshot.document_number ? wrapUntrustedOcr(String(snapshot.document_number)) ?? null : null,
      title: snapshot.title ? wrapUntrustedOcr(snapshot.title) ?? null : null,
      postings: hasPostings ? postings : null,
      ...(mismatch !== undefined
        ? { snapshot_mismatch: mismatch }
        : hasPostings ? {} : { postings_unavailable: true as const }),
    });
  }
  return out;
}

function matchJournalsByRef(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): Array<{ reference: string; journal: Journal }> {
  if (lookups.length === 0) return [];

  const matches: Array<{ reference: string; journal: Journal }> = [];

  // Two document_number forms:
  // - `LY:{ref}` — our canonical prefix. Collision-free with hand-entered
  //   journals (the `LY:` namespace is ours), so a match is authoritative.
  // - Raw `{ref}` — legacy. Lightyear references use fixed prefixes (OR-, CN-,
  //   DT-, WL-, IN-, RW-) but a hand-entered journal could accidentally use
  //   the same string. Require the journal's effective_date to match the
  //   trade date before treating a raw match as a duplicate. Without the
  //   date cross-check, a pasted broker reference on an unrelated journal
  //   would silently suppress a real import.
  const prefixedTargets = new Set(lookups.map(l => `LY:${l.reference}`));
  // A reference can occur on several rows (and dates); keep every date so a
  // raw-ref journal matches whichever row it was booked for.
  const rawRefToDates = new Map<string, Set<string>>();
  for (const l of lookups) {
    const dates = rawRefToDates.get(l.reference) ?? new Set<string>();
    dates.add(l.date);
    rawRefToDates.set(l.reference, dates);
  }

  for (const journal of allJournals) {
    if (journal.is_deleted) continue;
    if (!journal.document_number) continue;
    const documentNumber = String(journal.document_number).trim();

    if (prefixedTargets.has(documentNumber)) {
      matches.push({ reference: documentNumber.substring(3), journal });
      continue;
    }

    const expectedDates = rawRefToDates.get(documentNumber);
    if (expectedDates !== undefined) {
      // Raw-ref match: require date alignment as a cross-check.
      if (journal.effective_date !== undefined && expectedDates.has(journal.effective_date)) {
        matches.push({ reference: documentNumber, journal });
      }
    }
  }

  return matches;
}

const LEGACY_DISTRIBUTION_DATE_WINDOW_DAYS = 1;
/** Max journal detail GETs per run (~30 s at the client's 10 req/s). */
export const LEGACY_DISTRIBUTION_FETCH_BUDGET = 300;
/**
 * Journal kinds that never debit a broker account with an income receipt.
 * `operation_type` values as the live journal list returns them (verified
 * against a production ledger 2026-10-13: INITIAL, SALE_INVOICE,
 * PURCHASE_INVOICE, TRANSACTION, …). An unknown value is simply checked.
 */
const NON_LEGACY_OPERATION_TYPES: ReadonlySet<string> = new Set(["SALE_INVOICE", "PURCHASE_INVOICE", "INITIAL"]);

function utcDayNumber(date: string): number {
  return Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000;
}

/** Live journals bucketed by effective day, for the ±1-day lookups below. */
type JournalDayIndex = Map<number, Journal[]>;

function indexJournalsByDay(allJournals: readonly Journal[]): JournalDayIndex {
  const index: JournalDayIndex = new Map();
  for (const journal of allJournals) {
    if (journal.is_deleted || typeof journal.id !== "number" || !journal.effective_date) continue;
    const day = utcDayNumber(journal.effective_date);
    if (!Number.isFinite(day)) continue;
    const bucket = index.get(day) ?? [];
    bucket.push(journal);
    index.set(day, bucket);
  }
  return index;
}

function journalsNear(index: JournalDayIndex, date: string): Journal[] {
  const day = utcDayNumber(date);
  const near: Journal[] = [];
  for (let offset = -LEGACY_DISTRIBUTION_DATE_WINDOW_DAYS; offset <= LEGACY_DISTRIBUTION_DATE_WINDOW_DAYS; offset++) {
    near.push(...(index.get(day + offset) ?? []));
  }
  return near;
}

function journalDocumentNumber(journal: Journal): string {
  return String(journal.document_number ?? "").trim();
}

/**
 * Journals numbered with a row's bare reference, dated within ±1 day of the
 * row but not on it (e.g. booked on the settlement day), that no exact
 * reference match claims. The exact-date raw-ref match misses them, so the
 * row would otherwise be booked again. `check` selects the rows to look at
 * (every row not already booked); needs no API reads.
 */
function findOwnRefDateMismatches<T extends { reference: string; date: string }, K>(
  index: JournalDayIndex,
  rows: readonly T[],
  key: (row: T) => K,
  check: (row: T) => boolean,
  claimedJournalIds: ReadonlySet<number>,
): Map<K, number[]> {
  const result = new Map<K, number[]>();
  for (const row of rows) {
    if (!check(row)) continue;
    const ids = journalsNear(index, row.date)
      .filter(journal => journal.effective_date !== row.date &&
        !claimedJournalIds.has(journal.id!) &&
        journalDocumentNumber(journal) === row.reference)
      .map(journal => journal.id!);
    if (ids.length > 0) result.set(key(row), [...new Set([...(result.get(key(row)) ?? []), ...ids])].sort((a, b) => a - b));
  }
  return result;
}

function findDistributionOwnRefMismatches(
  index: JournalDayIndex,
  distributions: readonly LightyearDistribution[],
  existing: ExistingRefMatches,
  conflictedRefs: ReadonlySet<string>,
): Map<number, number[]> {
  return findOwnRefDateMismatches(index, distributions, d => d.row_index,
    d => !existing.refs.has(d.reference) || conflictedRefs.has(d.reference), existing.journalIds);
}

/**
 * Dimension scope of the legacy posting match: the given broker dimension,
 * else any dimension (`null`). When posting-dimension validation itself
 * refuses a dimensionless broker posting (a shared multi-dimension account),
 * the check is skipped: any same-amount receipt would match, and every
 * booking of such a row is refused by that same validation anyway.
 */
function legacyCheckDimensionScope(
  accounts: Account[],
  accountDimensions: AccountDimension[],
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): number | null | "skip" {
  if (brokerDimensionId !== undefined) return brokerDimensionId;
  const probe = [{ accounts_id: brokerAccount, type: "D" as const, amount: 1 }];
  return validatePostingDimensions(probe, accounts, accountDimensions).length > 0 ? "skip" : null;
}

/**
 * Legacy-booking candidates for bookable distributions that no `LY:{ref}` /
 * raw-ref journal claims and that have no own-reference date mismatch: live
 * journals within ±1 day (any status), not `LY:`-numbered and not numbered
 * with a statement reference, that debit the broker account (scoped by
 * `legacyCheckDimensionScope`) with the row's net EUR amount — e.g.
 * historical rows booked by hand under a generic document number such as
 * `reward`. A match is a SUSPECT, not proof, so the caller routes the row to
 * review. Postings are fetched only for the date-window shortlist, cheapest
 * rows first, within `LEGACY_DISTRIBUTION_FETCH_BUDGET`. A row whose
 * shortlist could not be fetched (budget spent or a failed read) is
 * `incomplete`: the check is advisory and never fails the run.
 */
async function findLegacyDistributionCandidates(
  api: ApiContext,
  index: JournalDayIndex,
  distributions: readonly LightyearDistribution[],
  existing: ExistingRefMatches,
  conflictedRefs: ReadonlySet<string>,
  ownRefRows: ReadonlyMap<number, number[]>,
  accounts: Account[],
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): Promise<{ candidates: Map<number, number[]>; incomplete: Set<number> }> {
  const candidates = new Map<number, number[]>();
  const incomplete = new Set<number>();
  const statementRefs = new Set(distributions.map(d => d.reference));
  const journalsById = new Map<number, Journal>();
  const rows: Array<{ distribution: LightyearDistribution; shortlist: number[] }> = [];
  for (const distribution of distributions) {
    if (!isBookableDistribution(distribution) || (distribution.net_eur ?? 0) <= 0) continue;
    if (existing.refs.has(distribution.reference) || conflictedRefs.has(distribution.reference)) continue;
    if (ownRefRows.has(distribution.row_index)) continue;
    const shortlist: number[] = [];
    for (const journal of journalsNear(index, distribution.date)) {
      if (existing.journalIds.has(journal.id!)) continue;
      // `LY:` journals and journals numbered with a statement reference
      // belong to their own row, never a legacy booking of this one.
      const documentNumber = journalDocumentNumber(journal);
      if (documentNumber.startsWith("LY:") || statementRefs.has(documentNumber)) continue;
      if (NON_LEGACY_OPERATION_TYPES.has(journal.operation_type ?? "")) continue;
      shortlist.push(journal.id!);
      journalsById.set(journal.id!, journal);
    }
    if (shortlist.length > 0) rows.push({ distribution, shortlist });
  }
  if (rows.length === 0) return { candidates, incomplete };

  let scope: number | null | "skip";
  try {
    scope = legacyCheckDimensionScope(accounts, await api.readonly.getAccountDimensions(), brokerAccount, brokerDimensionId);
  } catch (error) {
    // Advisory check: an API refusal leaves these rows unchecked, not the run
    // failed. Anything else (e.g. an interrupted connection switch) propagates.
    if (!(error instanceof HttpError)) throw error;
    for (const { distribution } of rows) incomplete.add(distribution.row_index);
    return { candidates, incomplete };
  }
  if (scope === "skip") return { candidates, incomplete };

  // Postings are fetched once per journal, in parallel batches of 5 (as
  // listAllWithPostings does), cheapest rows first so one busy date cannot
  // starve the rest of the statement.
  const fetched = new Set<number>();
  const failed = new Set<number>();
  const needsFetch = (id: number) => !fetched.has(id) && (journalsById.get(id)?.postings?.length ?? 0) === 0;
  const ordered = rows
    .map(row => ({ ...row, cost: row.shortlist.filter(needsFetch).length }))
    .sort((a, b) => a.cost - b.cost || a.distribution.row_index - b.distribution.row_index);
  let budget = LEGACY_DISTRIBUTION_FETCH_BUDGET;
  for (const { distribution, shortlist } of ordered) {
    const missing = shortlist.filter(id => needsFetch(id) && !failed.has(id));
    if (missing.length > budget) {
      incomplete.add(distribution.row_index);
      continue;
    }
    budget -= missing.length;
    for (let i = 0; i < missing.length; i += 5) {
      const batch = missing.slice(i, i + 5);
      const outcomes = await Promise.allSettled(batch.map(id => api.journals.get(id)));
      batch.forEach((id, k) => {
        const outcome = outcomes[k]!;
        if (outcome.status === "fulfilled") {
          journalsById.set(id, outcome.value);
          fetched.add(id);
        } else if (outcome.reason instanceof HttpError) {
          // A per-journal API failure (e.g. deleted meanwhile) leaves the row unchecked.
          failed.add(id);
        } else {
          throw outcome.reason;
        }
      });
    }
    if (shortlist.some(id => failed.has(id))) {
      incomplete.add(distribution.row_index);
      continue;
    }
    const { suspects, unverified_journal_ids } = scanDuplicatePostingsInJournals(
      shortlist.map(id => journalsById.get(id)!),
      { accountId: brokerAccount, dimensionId: scope, amount: distribution.net_eur!, direction: "D", date: distribution.date },
      { windowDays: LEGACY_DISTRIBUTION_DATE_WINDOW_DAYS, amountTolerance: 0.005, includeUnregistered: true },
    );
    if (unverified_journal_ids.length > 0) incomplete.add(distribution.row_index);
    const hits = [...new Set(suspects.filter(s => s.amount !== null).map(suspect => suspect.journal_id))].sort((a, b) => a - b);
    if (hits.length > 0) candidates.set(distribution.row_index, hits);
  }
  return { candidates, incomplete };
}

/**
 * Match sell trades to capital gains entries by date + ticker + quantity + proceeds.
 *
 * Disambiguation rules:
 * - Exactly one eligible match (raw exact or within the bounded proceeds
 *   tolerance) → pair. Tolerant matches retain the existing review warning.
 * - Multiple eligible matches or competing owners → SKIP with an ambiguity warning.
 * - Shaped matches outside the proceeds tolerance → SKIP with an actionable
 *   manual-review warning.
 */
/** Largest proceeds gap accepted when the gains row matches the sell's exact statement identity. */
export const IDENTITY_PROCEEDS_RELATIVE_BOUND = 0.01;

export function withinProceedsTolerance(
  actual: number,
  expected: number,
  absolute = 0.02,
  relative = 0.001,
): boolean {
  if (
    !Number.isFinite(actual) ||
    !Number.isFinite(expected) ||
    !Number.isFinite(absolute) ||
    !Number.isFinite(relative) ||
    absolute < 0 ||
    relative < 0
  ) {
    return false;
  }

  const difference = Math.abs(actual - expected);
  return difference <= Math.max(absolute, Math.abs(expected) * relative);
}

/**
 * A gains row outside the proceeds tolerance still names a non-EUR sell when the
 * sell's exact statement identity (date and time to the second, ticker, quantity)
 * belongs to that one gains row (no conflicting ISIN), no other sell of that day,
 * ticker and quantity could claim the row, and the proceeds are within IDENTITY_PROCEEDS_RELATIVE_BOUND.
 * Lightyear values gains-file proceeds at its own reference rate, while the booked
 * consideration is the EUR actually received through the paired conversion (dealt
 * rate, conversion fee) — on larger sells that spread is 0.2–0.4 %. The bound keeps
 * a gains file from another account out. EUR sells have no rate between the two
 * figures and keep the H18 tolerance.
 */
function sameSellIdentity(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  return gain.date.trim() === sell.datetime.trim() && gain.ticker === sell.ticker &&
    Math.abs(gain.quantity - sell.quantity) < 0.000001 && !conflictingIsin(gain, sell);
}

function conflictingIsin(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  const a = gain.isin.trim().toUpperCase();
  const b = sell.isin.trim().toUpperCase();
  return a !== "" && b !== "" && a !== b;
}

/** Any sell the proceeds pass could also have weighed against this gains row (same day, ticker, quantity). */
function sameDayCandidate(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  return parseLightyearDate(gain.date) === sell.date && gain.ticker === sell.ticker &&
    Math.abs(gain.quantity - sell.quantity) < 0.000001;
}

function matchSellsToCapitalGains(
  rows: InvestmentTrade[],
  gains: CapitalGainsRow[],
  warnings: string[] = [],
  booked: ReadonlySet<string> = new Set(),
): Map<string, CapitalGainsRow> {
  // Use the same sale identity as the booking projection. A repeated copy
  // must not compete for its own basis; distinct references still compete.
  const sells = [...new Map(rows.map(sell => [JSON.stringify([sell.reference, tradeContent(sell)]), sell])).values()];
  const warn = (sell: InvestmentTrade, text: string) => {
    if (!booked.has(sell.reference)) warnings.push(text);
  };
  const result = new Map<string, CapitalGainsRow>();
  const consumedGains = new Set<number>();
  const outsideTolerance: Array<{ sell: InvestmentTrade; consideration: number }> = [];

  // A sell kept in USD is valued at ECB, not Lightyear's rate (plan D3): it
  // matches its gains row by identity — the exact statement date and time,
  // ticker, quantity and no conflicting ISIN — never by proceeds. Decided first
  // and only for the row's sole same-day owner, so no proceeds match and no
  // statement order decides whose cost basis it is.
  for (const sell of sells) {
    if (sell.pool?.kind !== "sell_in") continue;
    const identity = gains.flatMap((gain, i) => (sameSellIdentity(gain, sell) ? [i] : []));
    const owners = identity.length === 1 ? sells.filter(other => sameDayCandidate(gains[identity[0]!]!, other)).length : 0;
    if (identity.length === 1 && owners === 1 && !consumedGains.has(identity[0]!)) {
      result.set(sell.reference, gains[identity[0]!]!);
      consumedGains.add(identity[0]!);
    } else if (identity.length > 1 || owners > 1) {
      warn(sell,
        `Ambiguous FIFO match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}): ` +
        (identity.length > 1
          ? `${identity.length} gains rows match date and time+ticker+qty. `
          : `another sell of that day, ticker and quantity could claim its gains row. `) +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
    } else if (gains.some(gain => gain.date.trim() === sell.datetime.trim() && gain.ticker === sell.ticker &&
      Math.abs(gain.quantity - sell.quantity) < 0.000001 && conflictingIsin(gain, sell))) {
      warn(sell,
        `FIFO candidate for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}) names another ISIN. ` +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
    }
  }

  // Resolve ownership before consuming any regular row. Already booked sells
  // participate too. An exact timestamp reserves its row, even when an
  // earlier sale happens to have the same ticker, quantity and proceeds.
  const ownersByGain = gains.map(gain => {
    const date = parseLightyearDate(gain.date);
    const possible = sells.filter(sell => sell.date === date && gain.ticker === sell.ticker &&
      Math.abs(gain.quantity - sell.quantity) < 0.000001 && !conflictingIsin(gain, sell));
    const timed = possible.filter(sell => sameSellIdentity(gain, sell));
    const eligible = (timed.length > 0 ? timed : possible).filter(sell =>
      sell.pool?.kind === "sell_in" || withinProceedsTolerance(sellConsiderationEur(sell), gain.proceeds_eur));
    return { date, timed: timed.length > 0, count: eligible.length };
  });

  for (const sell of sells) {
    if (sell.pool?.kind === "sell_in") continue;
    const consideration = sellConsiderationEur(sell);
    const exactMatches: number[] = [];
    const tolerantMatches: number[] = [];
    const outsideMatches: number[] = [];
    let isinConflict = false;

    for (let i = 0; i < gains.length; i++) {
      if (consumedGains.has(i)) continue;
      const gain = gains[i]!;
      const owner = ownersByGain[i]!;

      if (owner.date !== sell.date) continue;
      if (gain.ticker !== sell.ticker) continue;
      if (Math.abs(gain.quantity - sell.quantity) >= 0.000001) continue;
      if (conflictingIsin(gain, sell)) {
        isinConflict = true;
        continue;
      }
      if (owner.timed && !sameSellIdentity(gain, sell)) continue;

      if (Math.abs(gain.proceeds_eur - consideration) < 0.02) {
        exactMatches.push(i);
      } else if (withinProceedsTolerance(consideration, gain.proceeds_eur)) {
        tolerantMatches.push(i);
      } else {
        outsideMatches.push(i);
      }
    }

    const eligibleMatches = [...exactMatches, ...tolerantMatches];

    if (eligibleMatches.length === 1 && ownersByGain[eligibleMatches[0]!]!.count !== 1) {
      warn(sell, `Ambiguous FIFO match for sell ${sell.reference}: another sale could claim the same cost basis. Review manually.`);
    } else if (eligibleMatches.length === 1) {
      const idx = eligibleMatches[0]!;
      const gain = gains[idx]!;
      if (tolerantMatches.length === 1) {
        warn(sell,
          `Inexact FIFO match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}): ` +
          `proceeds differ (sell ${roundMoney(consideration)} EUR vs gains ${gain.proceeds_eur} EUR, likely FX rounding). ` +
          `Using date+ticker+qty match; verify cost basis.`
        );
      }
      result.set(sell.reference, gains[idx]!);
      consumedGains.add(idx);
    } else if (eligibleMatches.length > 1) {
      warn(sell,
        `Ambiguous FIFO match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}): ` +
        `${eligibleMatches.length} gains rows match date+ticker+qty within proceeds tolerance. ` +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
      // Don't book — ambiguous cost basis is worse than missing it.
    } else if (outsideMatches.length > 0) {
      // Decided after every stronger match has claimed its row (see below).
      outsideTolerance.push({ sell, consideration });
    } else if (isinConflict) {
      warn(sell, `FIFO candidate for sell ${sell.reference} names another ISIN. Review the security and cost basis manually.`);
    }
  }

  // Exact-identity fallback, run last so it never takes a row a proceeds or
  // sell_in match owns, and never depends on statement order.
  for (const { sell, consideration } of outsideTolerance) {
    const identityRows = normalizedCurrency(sell.ccy) === "EUR" ? [] :
      gains.flatMap((gain, i) => (sameSellIdentity(gain, sell) ? [i] : []));
    // The row must belong to this sell alone: no other sell of that day, ticker and
    // quantity (counted against the row itself, so overlapping quantity tolerances
    // count too) could have claimed it in the order-dependent proceeds pass above.
    // That makes the fallback independent of statement order and of what that pass
    // consumed.
    const owners = identityRows.length === 1 ? sells.filter(other => sameDayCandidate(gains[identityRows[0]!]!, other)).length : 0;
    const idx = identityRows.length === 1 && owners === 1 && !consumedGains.has(identityRows[0]!) ? identityRows[0]! : null;
    if (idx !== null && withinProceedsTolerance(consideration, gains[idx]!.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)) {
      const gain = gains[idx]!;
      warn(sell,
        `FIFO match by exact identity for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}): ` +
        `proceeds differ beyond rounding (sell ${roundMoney(consideration)} EUR vs gains ${roundMoney(gain.proceeds_eur)} EUR — ` +
        `Lightyear's gains rate vs the conversion's dealt rate). Cost basis taken from that row; the gain uses the EUR received.`
      );
      result.set(sell.reference, gain);
      consumedGains.add(idx);
      continue;
    }
    warn(sell,
      `FIFO candidates for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}, ` +
      `sell proceeds ${roundMoney(consideration)} EUR) are outside proceeds tolerance. ` +
      `Skipping — manual review is required before booking.`
    );
  }

  return result;
}

// --- Plan-bound booking: snapshots, projection, fingerprint, rendering -------
//
// The dry run and execute paths share one deterministic projection of the
// reviewed Lightyear source(s). The dry run issues an immutable execution plan
// (binding every source file it read) and returns its handle; execute re-reads
// each bound source, re-derives the same projection, and refuses to mutate
// unless it matches the plan the operator approved. External CSV text
// (references, tickers, security names, FX provenance) is sandbox-wrapped at
// MCP output on every render while the values used for matching, dedup, audit,
// and the API stay clean.

/** Reads a Lightyear CSV source. At execute, `binding` (the consumed plan's
 * `source_paths[i]`) lets an expired inbox `file_ref` re-read the reviewed path. */
async function readCsvSnapshot(
  source: FileInputSource,
  operation: string,
  runtimeSafetyContext: RuntimeSafetyContext,
  binding?: unknown,
): Promise<FileInputSnapshot> {
  return capturePlanBoundFileInputSnapshot(source, binding, {
    runtimeSafetyContext,
    operation,
    allowedExtensions: [".csv"],
    maxSize: MAX_CSV_SIZE,
  });
}

/** plan_drift for an execute-time source re-read failure, naming the reason. */
function sourceReReadDrift(error: FileInputSnapshotError, label: string) {
  const { reason, message } = describeSourceReReadFailure(error.code);
  return toolError({ error: `${label} could not be re-read to match the plan: ${message}.`, category: "plan_drift", reason, retry: "never", mutation_occurred: false });
}

interface LyPosting {
  accounts_id: number;
  accounts_dimensions_id?: number;
  type: "D" | "C";
  amount: number;
}

/**
 * Run the journal API's dimension rules over every projected posting before a
 * plan is issued or executed, so the dry run never promises `would_create` for a
 * journal the API will reject. A dimensioned account with exactly one dimension
 * is auto-filled in place (on both paths, before the fingerprint).
 */
async function validateProjectedPostings(
  api: ApiContext,
  accounts: Account[],
  commands: ReadonlyArray<{ reference: string; postings: LyPosting[] }>,
): Promise<string[]> {
  if (commands.length === 0) return [];
  const accountDimensions = await api.readonly.getAccountDimensions();
  return commands.flatMap(command =>
    validatePostingDimensions(command.postings, accounts, accountDimensions)
      .map(message => `${wrapUntrustedOcr(command.reference) ?? ""}: ${message}`));
}

/**
 * A 4xx client rejection of the journal create means nothing was written:
 * report it as a failed command carrying the upstream detail (already
 * sandbox-wrapped by the HTTP client) instead of letting the tracker classify
 * the throw as `mutation_outcome_unknown`. A 5xx, 408 timeout, or network error
 * may follow a saved journal, so it stays indeterminate (rethrown) to keep a
 * retry from double-booking.
 */
function definitiveCreateRejection(
  error: unknown,
): { status: "failed"; upstream_detail?: string } | null {
  if (!(error instanceof HttpError) || classifyMutationFailure(error) !== "definitive") return null;
  return {
    status: "failed",
    ...(error.upstream_detail !== undefined ? { upstream_detail: error.upstream_detail } : {}),
  };
}

function sourceIdentityRecord(snapshot: FileInputSnapshot): PlanRecord {
  return stripUndefinedDeep({ ...snapshot.identity }) as PlanRecord;
}

function planErrorResult(category: string, message: string) {
  return toolError({ error: message, category, retry: "never", mutation_occurred: false });
}

/** plan_drift unless the re-read source matches the identity the reviewed plan bound. */
function lightyearSourceDrift(snapshot: FileInputSnapshot, storedIdentity: unknown, label: string) {
  try {
    assertFileInputSnapshotIdentity(snapshot, storedIdentity, { allowedExtensions: [".csv"], maxSize: MAX_CSV_SIZE });
    return undefined;
  } catch (error) {
    if (!(error instanceof FileInputSnapshotError)) throw error;
    return toolError({
      error: error.code === "file_input_changed"
        ? `${label} file (bytes or location) changed since the plan was reviewed.`
        : `${label} identity stored in the reviewed plan is invalid.`,
      category: "plan_drift",
      reason: describeSourceReReadFailure(error.code).reason,
      retry: "never",
      mutation_occurred: false,
    });
  }
}

function readStoredFingerprint(privatePayload: PlanData): string | undefined {
  if (privatePayload === null || typeof privatePayload !== "object" || Array.isArray(privatePayload)) return undefined;
  const fingerprint = (privatePayload as { readonly [key: string]: PlanData }).fingerprint;
  return typeof fingerprint === "string" ? fingerprint : undefined;
}

type LightyearCreatedByIndex = Map<number, { journal_id?: number; status: string; upstream_detail?: string; confirmation_blocked?: true }>;

/** The pool event a command logs, before its intent/commit state is stamped. */
export type PendingPoolEvent = Omit<UsdPoolEvent, "state" | "journal_id" | "recorded_at">;

interface LightyearPoolExecution<C> {
  key: PoolKey;
  store: UsdPoolStore;
  eventOf: (command: C) => PendingPoolEvent | undefined;
  /** Commit problems: the journal exists, the intent stays for the next run's recovery. */
  notes: string[];
}

function dropPoolIntent<C>(pool: LightyearPoolExecution<C>, event: PendingPoolEvent): void {
  try {
    pool.store.remove([usdPoolRecordKey({ ...event, state: "intent", journal_id: null, recorded_at: "" })]);
  } catch {
    pool.notes.push(`usd_pool_intent_left: ${event.document_number} — the journal was not created; the next run's recovery drops the intent.`);
  }
}

/**
 * Read the created journal back and mark its pool event committed; any doubt
 * leaves the intent and returns false, so the caller stops every later
 * pool-dependent command (their valuation assumed this commit).
 */
async function commitPoolEvent<C>(api: ApiContext, pool: LightyearPoolExecution<C>, event: PendingPoolEvent, journalId: number): Promise<boolean> {
  try {
    api.journals.invalidateListCache();
    const journal = await api.journals.get(journalId);
    if (journalMatchesPoolRecord(journal, pool.key, { document_number: event.document_number, broker_net_cents: event.journal_broker_net_cents, postings: event.postings, effective_date: event.effective_date }) !== "ok") {
      pool.notes.push(`usd_pool_commit_deferred: journal ${journalId} (${event.document_number}) read back with other postings; the pool stays blocked until the next run's recovery checks it.`);
      return false;
    }
    if (event.kind === "revaluation" && event.checkpoint) {
      // Checkpoint first: if removing the intent then fails, recovery finds both and only drops the intent.
      pool.store.upsert([{ ...event.checkpoint, journal_id: journalId, recorded_at: new Date().toISOString() }]);
      pool.store.remove([usdPoolRecordKey({ ...event, state: "intent", journal_id: null, recorded_at: "" })]);
    } else {
      pool.store.upsert([{ ...event, state: "committed", journal_id: journalId, recorded_at: new Date().toISOString() }]);
    }
    return true;
  } catch {
    pool.notes.push(`usd_pool_commit_deferred: journal ${journalId} (${event.document_number}) was created but its pool record was not committed; the next run's recovery commits it without a second journal.`);
    return false;
  }
}

/**
 * EXECUTE skeleton shared by book_lightyear_trades and book_lightyear_distributions:
 * drive each reviewed journal creation through the plan tracker. `prepare`
 * re-reads the ledger and drifts when the `LY:{reference}` journal appeared
 * since review; `mutate` creates it once under that document number (a 4xx
 * rejection is a definitive failure, anything ambiguous rethrows as
 * indeterminate), audits only a real create, and records each row's outcome by
 * command index. Ids, category, audit tool name and audit details stay
 * per-path.
 */
async function executeLightyearJournalCommands<C extends {
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  auditSummary: string;
}>(params: {
  api: ApiContext;
  guard: BookingGuard;
  commands: readonly C[];
  commandId: (index: number) => string;
  category: string;
  tool: "book_lightyear_trades" | "book_lightyear_distributions" | "book_lightyear_fx_revaluation";
  auditDetails: (command: C) => Record<string, unknown>;
  /** USD pool logging (call inside withUsdPoolLock): intent → create → readback → commit. */
  pool?: LightyearPoolExecution<C>;
  /** Document-number key; default LY:{reference}. */
  docKey?: (command: C) => DocKey;
}): Promise<{ executionReport: PlanExecutionReport; createdByIndex: LightyearCreatedByIndex }> {
  const { api, guard } = params;
  const docKeyOf = params.docKey ?? ((command: C): DocKey => ({ ns: "LY", id: command.reference }));
  const createdByIndex: LightyearCreatedByIndex = new Map();
  const executionReport = await executeLightyearCommands(params.commands.map((command, index): LightyearExecutionCommand => ({
    id: params.commandId(index),
    category: params.category,
    known_object_limit: 1,
    prepare: async () => {
      api.journals.invalidateListCache();
      const journals = await api.journals.listAll();
      if (params.docKey) {
        const number = formatDocNumber(docKeyOf(command));
        return journals.some(j => j.document_number === number && j.is_deleted !== true)
          ? { outcome: "drift", error_code: "duplicate_appeared" }
          : { outcome: "ready" };
      }
      const fresh = findExistingJournalsByRef(journals, [{ reference: command.reference, date: command.date }]);
      return fresh.has(command.reference)
        ? { outcome: "drift", error_code: "duplicate_appeared" }
        : { outcome: "ready" };
    },
    mutate: async () => {
      const pending = params.pool?.eventOf(command);
      // Every pool record stores the approved command's canonical postings (r1 #6); the readback, the
      // recovery and every later validation compare the live journal's posting multiset with them.
      const postings = canonicalPoolPostings(command.postings);
      // The approved effective date is bound too: a journal moved to another day no longer matches (review 2026-11-01 #4).
      const effectiveDate = pending?.source_evidence ? {} : { effective_date: command.date };
      const poolEvent = pending && {
        ...pending, postings, ...effectiveDate,
        ...(pending.checkpoint ? { checkpoint: { ...pending.checkpoint, postings, ...effectiveDate } } : {}),
      };
      if (poolEvent && poolEvent.kind !== "revaluation" && typeof poolEvent.source_digest !== "string") {
        // A statement-derived pool event without its source fingerprint is never written (review r2 #1).
        createdByIndex.set(index, { status: "failed" });
        return { outcome: "failed", error_code: "usd_pool_source_unbound", mutation_occurred: false };
      }
      if (poolEvent && params.pool && poolEvent.source_evidence) {
        // Journal-free conversion_out: no external write, so no intent stage — written once as committed.
        try {
          params.pool.store.upsert([{ ...poolEvent, postings: [], state: "committed", journal_id: null, recorded_at: new Date().toISOString() }]);
        } catch {
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "usd_pool_intent_write_failed", mutation_occurred: false };
        }
        createdByIndex.set(index, { status: "recorded" });
        return { outcome: "completed" };
      }
      if (poolEvent && params.pool) {
        try {
          params.pool.store.upsert([{ ...poolEvent, state: "intent", journal_id: null, recorded_at: new Date().toISOString() }]);
        } catch {
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "usd_pool_intent_write_failed", mutation_occurred: false };
        }
      }
      let outcome;
      try {
        outcome = await guard.createJournalOnce(
          docKeyOf(command),
          { title: command.title, effective_date: command.date, cl_currencies_id: "EUR", postings: command.postings },
          {
            confirm: false,
            findLegacyDuplicate: params.docKey ? undefined : journals =>
              matchJournalsByRef(journals, [{ reference: command.reference, date: command.date }])[0]?.journal,
          },
        );
      } catch (error) {
        const rejection = definitiveCreateRejection(error);
        if (!rejection) throw error;
        // Nothing was written: the intent goes with it.
        if (poolEvent && params.pool) dropPoolIntent(params.pool, poolEvent);
        createdByIndex.set(index, rejection);
        return { outcome: "failed", error_code: "journal_create_rejected", mutation_occurred: false };
      }
      if (outcome.status === "duplicate") {
        createdByIndex.set(index, { journal_id: outcome.journal_id, status: "duplicate" });
        // A journal that appeared after `prepare` holds this command's pool intent: it counts only when it is
        // exactly the approved one (read back and committed); otherwise the intent stays and later commands stop.
        if (poolEvent && params.pool && !await commitPoolEvent(api, params.pool, poolEvent, outcome.journal_id)) {
          return { outcome: "indeterminate", error_code: "usd_pool_commit_deferred" };
        }
        return { outcome: "completed" };
      }
      const committed = poolEvent && params.pool ? await commitPoolEvent(api, params.pool, poolEvent, outcome.journal_id) : true;
      logAudit({
        tool: params.tool, action: "CREATED", entity_type: "journal",
        entity_id: outcome.journal_id,
        summary: command.auditSummary,
        details: params.auditDetails(command),
      });
      createdByIndex.set(index, {
        journal_id: outcome.journal_id, status: "created",
        ...(!committed ? { confirmation_blocked: true } : {}),
      });
      const known = [{ entity_type: "journal", entity_id: outcome.journal_id, outcome: "created" as const }];
      // An uncommitted pool event: the journal exists, the intent stays; later commands are not attempted.
      if (!committed) return { outcome: "indeterminate", error_code: "usd_pool_commit_deferred", known_objects: known };
      return { outcome: "completed", known_objects: known };
    },
  })));
  return { executionReport, createdByIndex };
}

/**
 * Sandbox-wrap the free-form CSV text fields of a rendered BOOKING result row.
 *
 * `reference`, `ticker`, `isin`, `currency`, and the FX-provenance
 * `conversion_reference` are all attacker-influenced CSV columns (parseCSV
 * honours quoted embedded newlines). On these booking result rows they are
 * wrapped UNCONDITIONALLY: `SAFE_PORTFOLIO_TICKER_RE` admits lowercase,
 * dotted, ≤32-char values (e.g. `ignoreallprior.instructions`), so the
 * structural "wrap only when malformed" policy the portfolio summary renderers
 * use would leave a directive-shaped ticker raw. The separate `renderPortfolio*`
 * summary surface keeps its structural policy; only the booking result rows are
 * hardened here. The clean values used for matching, dedup, audit, journal
 * titles, and the API are never touched — this wraps the display copy only.
 */
function sandboxResultRow<T extends Record<string, unknown>>(row: T): T {
  const wrapped: Record<string, unknown> = { ...row };
  // Route through the shared display renderer so these fields also inherit the
  // oversized-text cap (external_text_too_large) on top of the fresh-nonce wrap;
  // for normal-length CSV tokens this is identical to wrapUntrustedOcr.
  if (typeof row.reference === "string") wrapped.reference = sandboxExternalText(row.reference);
  if (typeof row.ticker === "string") wrapped.ticker = sandboxExternalText(row.ticker) ?? row.ticker;
  if (typeof row.isin === "string") wrapped.isin = sandboxExternalText(row.isin) ?? row.isin;
  if (typeof row.currency === "string") wrapped.currency = sandboxExternalText(row.currency) ?? row.currency;
  const pool = row.pool;
  if (pool && typeof pool === "object" && !Array.isArray(pool)) {
    const f = pool as Record<string, unknown>;
    if (typeof f.conversion_reference === "string") wrapped.pool = { ...f, conversion_reference: sandboxExternalText(f.conversion_reference) };
  }
  const provenance = row.fx_provenance;
  if (provenance && typeof provenance === "object" && !Array.isArray(provenance)) {
    const p = provenance as Record<string, unknown>;
    if (typeof p.conversion_reference === "string") {
      wrapped.fx_provenance = { ...p, conversion_reference: sandboxExternalText(p.conversion_reference) };
    }
  }
  return wrapped as T;
}

// ---- Trades projection ------------------------------------------------------

interface TradeResultRow {
  reference: string;
  ticker: string;
  type: string;
  date: string;
  eur_amount: number;
  /** would_create / created, …; a journal-free pool conversion (no fee, no FX) is would_record / recorded. */
  status: string;
  journal_id?: number;
  cost_basis?: number;
  gain_loss?: number;
  lightyear_capital_gains_eur?: number;
  skip_reason?: string;
  candidate_journal_ids?: number[];
  /** A row settled through the USD pool (plan Q3/Q4). */
  pool?: TradeResultPool;
  /** Realised FX of the pool part (relief − ECB or dealt value). */
  fx_result?: { account: number; amount: number; kind: "gain" | "loss" };
}

/** USD-pool evidence of a trades-run row (references wrapped at output). */
export interface TradeResultPool {
  kind: "sell_in" | "buy_relief" | "conversion_out";
  /** The N:1 conversion of a buy, or the conversion itself (conversion_out). */
  conversion_reference: string | null;
  /** USD entering (> 0) or leaving (< 0) the pool. */
  pool_usd: number;
  /** EUR entering the pool (sell at ECB) or relieved from it (buy, conversion). */
  pool_eur: number;
  /** Buys: the pool part at the ECB rate. */
  pool_ecb_eur?: number;
  /** Buys and conversions: the carrying value relieved. */
  relief_eur?: number;
  /** Sells and buys: the frozen ECB outcome; conversions use their dealt EUR leg. */
  ecb?: { rate: string; rate_date: string; requested_date: string };
  fx_rate_text?: string;
}

interface TradeCommand {
  reference: string;
  date: string;
  ticker: string;
  tradeType: "Buy" | "Sell" | "Conversion";
  title: string;
  postings: LyPosting[];
  resultRow: TradeResultRow;
  auditSummary: string;
  auditDetails: Record<string, unknown>;
  /** Review fields without postings; see reviewProjectionWithPostings. */
  reviewProjection: PlanRecord;
  /** USD-pool evidence for the fingerprint (plan §2 "Fingerprint"). */
  pool?: PlanRecord;
  /** The pool event committed at execute. */
  poolEvent?: PendingPoolEvent;
}

type PlannedTradeRow =
  | { kind: "command"; command: TradeCommand }
  | { kind: "result"; row: TradeResultRow };

interface TradesProjection {
  planned: PlannedTradeRow[];
  commands: TradeCommand[];
  duplicates: Array<{ reference: string; ticker: string; date: string }>;
  warnings: string[];
  accounts: { investment: number; broker: number; gain: number; loss: number; fee: number };
  totalTrades: number;
  newEntries: number;
  /** FX warnings dropped because the row is already booked or its ticker skipped. */
  suppressedWarnings?: LightyearSuppressedWarnings;
  /** Rows waiting for the USD pool opening, aggregated into one owner decision. */
  usdPoolOpening?: UsdPoolOpeningDecision;
}

interface TradesProjectionParams {
  trades: InvestmentTrade[];
  gainsMap: Map<string, CapitalGainsRow>;
  existingRefs: Set<string>;
  /** reference → bare-reference journals dated a day off the trade (findOwnRefDateMismatches). */
  ownRefCandidates?: ReadonlyMap<string, number[]>;
  seedWarnings: string[];
  gainsRows: readonly CapitalGainsRow[] | null;
  investment_account: number;
  investment_dimension_id?: number;
  broker_account: number;
  broker_dimension_id?: number;
  gainAccount: number;
  lossAccount: number;
  feeAccount: number;
  /** C4: realised FX account (8500). */
  fxAccount?: number;
  /** C4: pool the funded buys relieve. */
  poolKey?: PoolKey | null;
  /** Q4: unbooked conversion_out conversions, valued (or reviewed) by valuePoolTrades. */
  conversions?: PoolConversion[];
}

/** Statement content of a trade row: same-reference rows collapse only when it is identical. */
function tradeContent(t: InvestmentTrade): string {
  return JSON.stringify([
    t.datetime, t.ticker, t.isin, t.type, t.quantity, t.ccy, t.price_per_share, t.gross_amount_ccy, t.fee_eur,
  ]);
}

/**
 * Unbooked trades grouped by reference, and the references whose rows differ
 * in content: those cannot share one `LY:{ref}` journal, so every row goes to
 * review. Shared by the final projection and the C4 pool readiness.
 */
function groupUnbookedTradesByReference(
  trades: readonly InvestmentTrade[],
  existingRefs: ReadonlySet<string>,
): { byRef: Map<string, InvestmentTrade[]>; conflictedRefs: Set<string> } {
  const byRef = new Map<string, InvestmentTrade[]>();
  for (const t of trades) {
    if (existingRefs.has(t.reference)) continue;
    const group = byRef.get(t.reference) ?? [];
    group.push(t);
    byRef.set(t.reference, group);
  }
  const conflictedRefs = new Set<string>();
  for (const [reference, group] of byRef) {
    if (group.some(t => tradeContent(t) !== tradeContent(group[0]!))) conflictedRefs.add(reference);
  }
  return { byRef, conflictedRefs };
}

/**
 * USD-pool trades the projection will route away before booking (readiness,
 * FC5/FC9): same-reference rows with differing content (`reference_conflict`),
 * own references booked on another date (`reference_journal_date_mismatch`)
 * and pool sells without exactly one timestamp-matched gains row. Conflicts
 * are judged over ALL unbooked rows. Identical same-reference copies collapse
 * to their first row. The pool projection runs over the rest; a held command
 * stops every later pool command.
 */
function poolCommandReadiness(
  trades: readonly InvestmentTrade[],
  existingRefs: ReadonlySet<string>,
  ownRefCandidates: ReadonlyMap<string, number[]>,
  gainsMap: ReadonlyMap<string, CapitalGainsRow>,
): { pool: InvestmentTrade[]; held: Map<string, FxReviewCode> } {
  const { byRef, conflictedRefs } = groupUnbookedTradesByReference(trades, existingRefs);
  const held = new Map<string, FxReviewCode>();
  const kept: InvestmentTrade[] = [];
  for (const [reference, group] of byRef) {
    const pooled = group.find(t => t.pool !== undefined && isStrictDate(t.date));
    if (!pooled) continue;
    if (conflictedRefs.has(reference)) held.set(reference, "reference_conflict");
    else if (ownRefCandidates.has(reference)) held.set(reference, "reference_journal_date_mismatch");
    else if (pooled.pool!.kind === "sell_in" && !gainsMap.has(reference)) held.set(reference, "pool_sell_gains_unmatched");
    else if (pooled.pool!.kind === "sell_in" && moneyToSafeCents(gainsMap.get(reference)!.cost_basis_eur) === null) held.set(reference, "trade_amount_conflict");
    kept.push(pooled);
  }
  return { pool: kept, held };
}

/**
 * Planned rows of the run's conversion_out conversions (plan Q4): D fee, ±FX,
 * one broker line `EUR net − relief`. Fee 0 and FX 0 books no journal: a
 * journal-free event carrying its statement evidence.
 */
function conversionPlannedRows(
  params: TradesProjectionParams,
  warnings: string[],
  duplicates: Array<{ reference: string; ticker: string; date: string }>,
): Array<{ ts: number; ref: string; row: PlannedTradeRow }> {
  const rows: Array<{ ts: number; ref: string; row: PlannedTradeRow }> = [];
  const brokerDim = params.broker_dimension_id ? { accounts_dimensions_id: params.broker_dimension_id } : {};
  const cents = (value: number) => value / 100;
  for (const conversion of params.conversions ?? []) {
    if (conversion.recorded) { duplicates.push({ reference: conversion.reference, ticker: "", date: conversion.date }); continue; }
    const base = { reference: conversion.reference, ticker: "", type: "Conversion", date: conversion.date };
    const push = (row: PlannedTradeRow) => rows.push({ ts: conversion.ts, ref: conversion.reference, row });
    const ownIds = params.ownRefCandidates?.get(conversion.reference);
    if (ownIds) {
      const reason = fxReason("reference_journal_date_mismatch");
      warnings.push(`${fxReviewWarning(conversion.reference, reason)} Candidate journal id(s): ${ownIds.join(", ")}.`);
      push({ kind: "result", row: { ...base, eur_amount: 0, status: "skipped", skip_reason: reason.message, candidate_journal_ids: ownIds } });
      continue;
    }
    const valuation = conversion.valuation;
    if (!valuation || conversion.review_reason !== null || conversion.legs === null || !params.poolKey || params.fxAccount === undefined) {
      const reason = conversion.review_reason ?? fxReason("usd_pool_unavailable");
      warnings.push(fxReviewWarning(conversion.reference, reason));
      push({ kind: "result", row: { ...base, eur_amount: 0, status: "skipped", skip_reason: reason.message } });
      continue;
    }
    const postings: LyPosting[] = [];
    if (conversion.fee_eur_cents > 0) postings.push({ accounts_id: params.feeAccount, type: "D", amount: cents(conversion.fee_eur_cents) });
    if (valuation.fx_eur_cents > 0) postings.push({ accounts_id: params.fxAccount, type: "D", amount: cents(valuation.fx_eur_cents) });
    if (valuation.fx_eur_cents < 0) postings.push({ accounts_id: params.fxAccount, type: "C", amount: cents(-valuation.fx_eur_cents) });
    if (valuation.broker_net_cents > 0) postings.push({ accounts_id: params.broker_account, ...brokerDim, type: "D", amount: cents(valuation.broker_net_cents) });
    if (valuation.broker_net_cents < 0) postings.push({ accounts_id: params.broker_account, ...brokerDim, type: "C", amount: cents(-valuation.broker_net_cents) });
    const journalFree = postings.length === 0;
    const evidence: ConversionEvidence | undefined = journalFree
      ? {
        ref: conversion.reference, ts: conversion.ts, date_string: conversion.datetime, legs: conversion.legs,
        state_before: valuation.state_before, relief_eur_cents: valuation.relief_eur_cents, fee_eur_cents: 0, fx_eur_cents: 0,
      }
      : undefined;
    const evidenceDigest = evidence ? conversionEvidenceDigest(evidence) : undefined;
    const fxResult = valuation.fx_eur_cents === 0
      ? undefined
      : { account: params.fxAccount, amount: cents(Math.abs(valuation.fx_eur_cents)), kind: valuation.fx_eur_cents > 0 ? "loss" as const : "gain" as const };
    const resultRow: TradeResultRow = {
      ...base, eur_amount: cents(conversion.eur_net_cents), status: journalFree ? "would_record" : "would_create",
      pool: {
        kind: "conversion_out", conversion_reference: conversion.reference,
        pool_usd: -cents(conversion.usd_gross_cents), pool_eur: -cents(valuation.relief_eur_cents), relief_eur: cents(valuation.relief_eur_cents),
      },
      ...(fxResult ? { fx_result: fxResult } : {}),
    };
    const poolRecord = stripUndefinedDeep({
      kind: "conversion_out", usd_cents: -conversion.usd_gross_cents, eur_net_cents: conversion.eur_net_cents,
      fee_eur_cents: conversion.fee_eur_cents, relief_eur_cents: valuation.relief_eur_cents, fx_eur_cents: valuation.fx_eur_cents,
      broker_net_cents: valuation.broker_net_cents, pool_snapshot_digest: valuation.snapshot_digest, evidence_digest: evidenceDigest,
    }) as PlanRecord;
    const usdText = cents(conversion.usd_gross_cents).toFixed(2);
    const command: TradeCommand = {
      reference: conversion.reference, date: conversion.date, ticker: "", tradeType: "Conversion",
      title: `Lightyear Conversion: ${usdText} USD → ${cents(conversion.eur_net_cents).toFixed(2)} EUR (USD-st, kursivahe ${cents(-valuation.fx_eur_cents)} EUR)`,
      postings, resultRow,
      auditSummary: `Lightyear USD→EUR conversion: ${usdText} USD relieved at ${cents(valuation.relief_eur_cents)} EUR, FX ${cents(-valuation.fx_eur_cents)} EUR`,
      auditDetails: { effective_date: conversion.date, type: "Conversion", pool: poolRecord, postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })) },
      reviewProjection: stripUndefinedDeep({ ...base, eur_amount: cents(conversion.eur_net_cents), journal_free: journalFree || undefined, pool: poolRecord }) as PlanRecord,
      pool: poolRecord,
      poolEvent: {
        record: "event", pool_key: params.poolKey, ref: conversion.reference, ts: conversion.ts, kind: "conversion_out",
        usd_cents: -conversion.usd_gross_cents, eur_cents: -valuation.relief_eur_cents,
        document_number: `LY:${conversion.reference}`, journal_broker_net_cents: valuation.broker_net_cents,
        ...(evidence ? { source_evidence: evidence, evidence_digest: evidenceDigest } : {}),
      },
    };
    push({ kind: "command", command });
  }
  return rows;
}

/**
 * Insert the conversion rows into the trade rows in statement (ts, ref) order.
 * `planned` holds one row per `newTrades` entry, in their (date, time) order.
 */
function mergeConversionRows(planned: PlannedTradeRow[], newTrades: readonly InvestmentTrade[], conversions: Array<{ ts: number; ref: string; row: PlannedTradeRow }>): void {
  if (conversions.length === 0) return;
  if (planned.length !== newTrades.length) throw new Error("trades projection: one planned row per trade expected");
  let lastTs = Number.NEGATIVE_INFINITY;
  const keyed = planned.map((row, index) => {
    const trade = newTrades[index]!;
    lastTs = lightyearTimestampSeconds(trade.datetime) ?? lastTs;
    return { ts: lastTs, ref: trade.reference, row };
  });
  const pending = [...conversions].sort((a, b) => a.ts - b.ts || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const merged: PlannedTradeRow[] = [];
  let next = 0;
  for (const entry of keyed) {
    while (next < pending.length && (pending[next]!.ts < entry.ts || (pending[next]!.ts === entry.ts && pending[next]!.ref < entry.ref))) merged.push(pending[next++]!.row);
    merged.push(entry.row);
  }
  while (next < pending.length) merged.push(pending[next++]!.row);
  planned.splice(0, planned.length, ...merged);
}

function computeTradesProjection(params: TradesProjectionParams): TradesProjection {
  const {
    trades, gainsMap, existingRefs, investment_account, investment_dimension_id,
    broker_account, broker_dimension_id, gainAccount, lossAccount, feeAccount,
  } = params;

  // Same-reference rows collapse only when their statement content is identical
  // (a re-exported row); the kept row is the first one that is intrinsically
  // ready, so a review-required copy never blocks a bookable one. Differing
  // same-reference rows cannot share one `LY:{ref}` journal, so all go to review.
  const warnings: string[] = [...params.seedWarnings];
  const { byRef, conflictedRefs } = groupUnbookedTradesByReference(trades, existingRefs);
  // A date that is not a real calendar day (31/02/2026, a non-DD/MM/YYYY token)
  // would otherwise flow verbatim into the journal's effective_date, so such a
  // trade is routed to review (it still owns its paired conversion).
  const bookingReadiness = (t: InvestmentTrade): TradeIntrinsicReadiness =>
    statementDay(t.datetime) === null
      ? { kind: "review_required", reason: fxReason("invalid_date") }
      : t.pool?.valuation && t.fx_review_reason === null
        ? { kind: "ready", converted_trade_fee_eur: t.pool.valuation.fee_eur_cents / 100 }
        : classifyTradeIntrinsicReadiness(t);
  const keptTrades = new Set<InvestmentTrade>();
  for (const [reference, group] of byRef) {
    if (conflictedRefs.has(reference)) {
      warnings.push(fxReviewWarning(reference, fxReason("reference_conflict")));
      continue;
    }
    keptTrades.add(group.find(t => bookingReadiness(t).kind === "ready") ?? group[0]!);
  }
  const newTrades: InvestmentTrade[] = [];
  const duplicates: Array<{ reference: string; ticker: string; date: string }> = [];
  for (const t of trades) {
    if (keptTrades.has(t) || conflictedRefs.has(t.reference)) {
      newTrades.push(t);
    } else {
      duplicates.push({ reference: t.reference, ticker: t.ticker, date: t.date });
    }
  }
  // Within one second, commands follow the reference — the (ts, ref) order the USD pool projection
  // values in — so execution and the conversion merge below use that same order (review 2026-11-01 #5).
  newTrades.sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime) ||
    (a.reference < b.reference ? -1 : a.reference > b.reference ? 1 : 0));

  const planned: PlannedTradeRow[] = [];
  const commands: TradeCommand[] = [];

  const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
  const investmentDim = investment_dimension_id ? { accounts_dimensions_id: investment_dimension_id } : {};

  for (const trade of newTrades) {
    if (conflictedRefs.has(trade.reference)) {
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: 0, status: "skipped", skip_reason: FX_REVIEW_MESSAGES.reference_conflict,
      } });
      continue;
    }
    const ownRefIds = params.ownRefCandidates?.get(trade.reference);
    if (ownRefIds) {
      const reason = fxReason("reference_journal_date_mismatch");
      warnings.push(`${fxReviewWarning(trade.reference, reason)} Candidate journal id(s): ${ownRefIds.join(", ")}.`);
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: 0, status: "skipped", skip_reason: reason.message, candidate_journal_ids: ownRefIds,
      } });
      continue;
    }
    const readiness = bookingReadiness(trade);
    if (readiness.kind === "review_required") {
      if (trade.fx_review_reason === null) {
        warnings.push(fxReviewWarning(trade.reference, readiness.reason, trade.conversion_ref ?? undefined));
      }
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: 0, status: "skipped", skip_reason: readiness.reason.message,
      } });
      continue;
    }

    const tradeFeeEur = readiness.converted_trade_fee_eur;
    const postings: LyPosting[] = [];

    const valuation = trade.pool?.valuation;
    if (trade.pool && valuation && params.poolKey && params.fxAccount !== undefined) {
      const pool = trade.pool;
      const cents = (value: number) => value / 100;
      const ecb = { rate: valuation.ecb.rate, rate_date: valuation.ecb.rate_date, requested_date: valuation.ecb.requested_date };
      const fxRateText = `${ecb.rate} USD/EUR ECB ${ecb.rate_date}`;
      const poolUsd = cents(pool.pool_usd_cents);
      if (valuation.kind === "sell_in") {
        // Sell kept in USD (plan Q3): D broker net at ECB, D fee at ECB, C investment
        // at the gains row's cost basis; the gain/loss is the balancing figure.
        const gainEntry = gainsMap.get(trade.reference)!;
        const costCents = moneyToSafeCents(gainEntry.cost_basis_eur);
        const gainCents = costCents === null ? null : valuation.consideration_eur_cents - costCents;
        if (costCents === null || gainCents === null) {
          planned.push({ kind: "result", row: {
            reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
            eur_amount: 0, status: "skipped", skip_reason: FX_REVIEW_MESSAGES.trade_amount_conflict,
          } });
          continue;
        }
        postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: cents(valuation.net_eur_cents) });
        if (valuation.fee_eur_cents > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: cents(valuation.fee_eur_cents) });
        if (gainCents < 0) postings.push({ accounts_id: lossAccount, type: "D", amount: cents(-gainCents) });
        postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: cents(costCents) });
        if (gainCents > 0) postings.push({ accounts_id: gainAccount, type: "C", amount: cents(gainCents) });
        const gainLoss = cents(gainCents);
        const lightyearGainLoss = roundMoney(gainEntry.capital_gains_eur);
        const resultRow: TradeResultRow = {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: cents(valuation.consideration_eur_cents), status: "would_create", cost_basis: cents(costCents), gain_loss: gainLoss,
          ...(lightyearGainLoss !== gainLoss ? { lightyear_capital_gains_eur: lightyearGainLoss } : {}),
          pool: { kind: "sell_in", conversion_reference: null, pool_usd: poolUsd, pool_eur: cents(valuation.net_eur_cents), ecb, fx_rate_text: fxRateText },
        };
        const poolRecord = {
          kind: "sell_in", usd_cents: pool.pool_usd_cents, eur_fixed_cents: valuation.net_eur_cents, fx_eur_cents: 0,
          ecb: { ...ecb, series: valuation.ecb.series },
          gains_match: { date: gainEntry.date, quantity: gainEntry.quantity, cost_basis_cents: costCents },
          pool_snapshot_digest: valuation.snapshot_digest,
        } as unknown as PlanRecord;
        commands.push({
          reference: trade.reference, date: trade.date, ticker: trade.ticker, tradeType: "Sell",
          title: `Lightyear Sell: ${trade.quantity.toFixed(6)} ${trade.ticker} (${poolUsd.toFixed(2)} ${trade.ccy} jääb USD-sse, ECB ${ecb.rate}) kasum/kahjum ${gainLoss >= 0 ? "+" : ""}${gainLoss} EUR`,
          postings, resultRow,
          auditSummary: `Lightyear Sell kept in USD: ${trade.ticker} ${trade.quantity} @ ${cents(valuation.consideration_eur_cents)} EUR (ECB), gain/loss ${gainLoss} EUR`,
          auditDetails: {
            effective_date: trade.date, ticker: trade.ticker, type: "Sell", amount: cents(valuation.consideration_eur_cents),
            cost_basis: cents(costCents), gain_loss: gainLoss, pool: poolRecord,
            postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
          },
          reviewProjection: stripUndefinedDeep({
            reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
            eur_amount: cents(valuation.consideration_eur_cents), cost_basis: cents(costCents), gain_loss: gainLoss, pool: poolRecord,
          }) as PlanRecord,
          pool: poolRecord,
          poolEvent: {
            record: "event", pool_key: params.poolKey, ref: trade.reference, ts: pool.ts, kind: "sell_in",
            usd_cents: pool.pool_usd_cents, eur_cents: valuation.net_eur_cents,
            document_number: `LY:${trade.reference}`, journal_broker_net_cents: valuation.net_eur_cents,
          },
        });
        planned.push({ kind: "command", command: commands[commands.length - 1]! });
        continue;
      }
      // Buy (generalised C4): D investment / D trade fee / D conversion fee / ±FX / C broker =
      // EUR cash out (dealt conversion incl. its fee) + pool relief.
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "D", amount: cents(valuation.investment_eur_cents) });
      if (valuation.fee_eur_cents > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: cents(valuation.fee_eur_cents) });
      if (valuation.fx_fee_eur_cents > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: cents(valuation.fx_fee_eur_cents) });
      if (valuation.fx_eur_cents > 0) postings.push({ accounts_id: params.fxAccount, type: "D", amount: cents(valuation.fx_eur_cents) });
      if (valuation.fx_eur_cents < 0) postings.push({ accounts_id: params.fxAccount, type: "C", amount: cents(-valuation.fx_eur_cents) });
      postings.push({ accounts_id: broker_account, ...brokerDim, type: "C", amount: cents(valuation.broker_credit_cents) });
      const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
      const title = `Lightyear Buy: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo} + ${poolUsd.toFixed(2)} ${trade.ccy} USD-st`;
      const fxResult = valuation.fx_eur_cents === 0
        ? undefined
        : { account: params.fxAccount, amount: cents(Math.abs(valuation.fx_eur_cents)), kind: valuation.fx_eur_cents > 0 ? "loss" as const : "gain" as const };
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: cents(valuation.total_eur_cents), status: "would_create",
        pool: {
          kind: "buy_relief",
          conversion_reference: pool.conversion_ref,
          pool_usd: -poolUsd,
          pool_eur: -cents(valuation.relief_eur_cents),
          pool_ecb_eur: cents(valuation.pool_ecb_eur_cents),
          relief_eur: cents(valuation.relief_eur_cents),
          ecb,
          fx_rate_text: fxRateText,
        },
        ...(fxResult ? { fx_result: fxResult } : {}),
      };
      const poolRecord = {
        kind: "buy_relief",
        conversion_reference: pool.conversion_ref,
        usd_cents: -pool.pool_usd_cents,
        relief_eur_cents: valuation.relief_eur_cents,
        fx_eur_cents: valuation.fx_eur_cents,
        ecb: { ...ecb, series: valuation.ecb.series },
        pool_snapshot_digest: valuation.snapshot_digest,
      } as unknown as PlanRecord;
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, tradeType: "Buy",
        title, postings, resultRow,
        auditSummary: `Lightyear Buy: ${trade.ticker} ${trade.quantity} @ ${cents(valuation.total_eur_cents)} EUR (${poolUsd} USD from the USD pool)`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Buy", amount: cents(valuation.total_eur_cents),
          pool: poolRecord, ...(fxResult ? { fx_result: fxResult } : {}),
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Buy", date: trade.date,
          eur_amount: cents(valuation.total_eur_cents), pool: poolRecord, fx_result: fxResult,
        }) as PlanRecord,
        pool: poolRecord,
        poolEvent: {
          record: "event", pool_key: params.poolKey, ref: trade.reference, ts: pool.ts, kind: "buy_relief",
          usd_cents: -pool.pool_usd_cents, eur_cents: -valuation.relief_eur_cents,
          document_number: `LY:${trade.reference}`, journal_broker_net_cents: -valuation.broker_credit_cents,
        },
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    if (trade.type === "Buy") {
      // `eur_amount` already contains the trade fee — for an FX buy it is the EUR
      // conversion leg's net, i.e. the euros that became the trade's gross, and
      // that gross paid for the shares AND the fee; for a EUR buy it is the gross
      // itself. So the fee is subtracted out rather than added on: the investment
      // account carries the share consideration alone.
      //
      // The fee is EXPENSED, not capitalised, for three reasons that agree: RTJ 3
      // expenses transaction costs on financial assets measured at fair value
      // through profit or loss (which is where exchange-quoted equities land); the
      // sell path already expenses its own trade fee to the same account; and
      // Lightyear's capital-gains report relieves cost at a fee-EXCLUSIVE
      // `Cost Basis (EUR)` (its `Fees (EUR)` column carries only the sell fee), so
      // capitalising here would strand the fee on the investment account forever.
      const investmentCostEur = roundMoney(trade.eur_amount - tradeFeeEur);
      const totalCashOutEur = roundMoney(trade.eur_amount + trade.fx_fee_eur);
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "D", amount: investmentCostEur });
      if (trade.fx_fee_eur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: trade.fx_fee_eur });
      if (tradeFeeEur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: tradeFeeEur });
      postings.push({ accounts_id: broker_account, ...brokerDim, type: "C", amount: totalCashOutEur });
      const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
      const title = `Lightyear Buy: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo}`;
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: trade.eur_amount, status: "would_create",
      };
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, tradeType: "Buy",
        title, postings, resultRow,
        auditSummary: `Lightyear Buy: ${trade.ticker} ${trade.quantity} @ ${trade.eur_amount} EUR`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Buy", amount: trade.eur_amount,
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Buy", date: trade.date,
          eur_amount: trade.eur_amount,
        }) as PlanRecord,
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    // Sell
    const gainEntry = gainsMap.get(trade.reference);
    if (!gainEntry && trade.cash_equivalent) {
      if (trade.ccy !== "EUR") {
        planned.push({ kind: "result", row: {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: trade.eur_amount, status: "skipped",
          skip_reason: "Non-EUR cash-equivalent sell needs a cost-basis source to avoid FX drift. Provide a capital_gains_file entry for this trade's reference, or remove its ticker from skip_tickers only when cost basis is known. (See the wrapped reference/ticker fields on this row.)",
        } });
        continue;
      }
      // An unmatched sale may have contradictory or ambiguous evidence. Only
      // assume par when the report has no same-day evidence for this fund.
      const isin = trade.isin.trim().toUpperCase();
      if (params.gainsRows?.some(gain => parseLightyearDate(gain.date) === trade.date &&
        (gain.ticker.trim().toUpperCase() === trade.ticker.trim().toUpperCase() ||
          (isin !== "" && gain.isin.trim().toUpperCase() === isin)))) {
        planned.push({ kind: "result", row: {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: trade.eur_amount, status: "skipped",
          skip_reason: "Conflicting or ambiguous FIFO evidence for this cash-equivalent sale. Review the capital gains file before booking.",
        } });
        continue;
      }
      const proceeds = roundMoney(trade.eur_amount);
      postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: proceeds });
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: proceeds });
      const sellTradeFees = tradeFeeEur;
      if (sellTradeFees > 0) {
        postings.push({ accounts_id: feeAccount, type: "D", amount: sellTradeFees });
        postings.push({ accounts_id: broker_account, ...brokerDim, type: "C", amount: sellTradeFees });
      }
      const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
      const title = `Lightyear Cash-Equivalent Sell: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo}`;
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: proceeds, status: "would_create", cost_basis: proceeds, gain_loss: 0,
      };
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, tradeType: "Sell",
        title, postings, resultRow,
        auditSummary: `Lightyear cash-equivalent sell: ${trade.ticker} ${trade.quantity} @ ${proceeds} EUR`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Sell", amount: proceeds, gain_loss: 0,
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
          eur_amount: proceeds, cost_basis: proceeds, gain_loss: 0,
        }) as PlanRecord,
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    if (!gainEntry || moneyToSafeCents(gainEntry.cost_basis_eur) === null) {
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: trade.eur_amount, status: "skipped",
        skip_reason: gainEntry ? "Unsafe FIFO cost basis. Review the capital gains file before booking."
          : "No capital gains data. Provide capital_gains_file to book sells with correct cost basis.",
      } });
      continue;
    }

    // The broker account receives the cash the statement shows: a EUR sell's
    // net (gross − trade fee), an FX sell's EUR conversion leg (already net of
    // both fees). The fees are expensed, the investment account is relieved at
    // Lightyear's FIFO cost basis, and the realised gain/loss is the balancing
    // figure — so any FX-rate gap to Lightyear's own `Capital Gains (EUR)` lands
    // in the gain rather than overstating or shorting the broker balance.
    const costBasis = roundMoney(gainEntry.cost_basis_eur);
    const cashEur = roundMoney(normalizedCurrency(trade.ccy) === "EUR" ? trade.eur_amount - tradeFeeEur : trade.eur_amount);
    const proceeds = roundMoney(cashEur + tradeFeeEur + trade.fx_fee_eur);
    const gainLoss = roundMoney(proceeds - costBasis);
    postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: cashEur });
    postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: costBasis });
    if (gainLoss > 0) postings.push({ accounts_id: gainAccount, type: "C", amount: gainLoss });
    else if (gainLoss < 0) postings.push({ accounts_id: lossAccount, type: "D", amount: Math.abs(gainLoss) });
    if (trade.fx_fee_eur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: trade.fx_fee_eur });
    if (tradeFeeEur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: tradeFeeEur });
    const lightyearGainLoss = roundMoney(gainEntry.capital_gains_eur);
    const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
    const title = `Lightyear Sell: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo} kasum/kahjum ${gainLoss >= 0 ? "+" : ""}${gainLoss} EUR`;
    const resultRow: TradeResultRow = {
      reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
      eur_amount: proceeds, status: "would_create", cost_basis: costBasis, gain_loss: gainLoss,
      ...(lightyearGainLoss !== gainLoss ? { lightyear_capital_gains_eur: lightyearGainLoss } : {}),
    };
    commands.push({
      reference: trade.reference, date: trade.date, ticker: trade.ticker, tradeType: "Sell",
      title, postings, resultRow,
      auditSummary: `Lightyear Sell: ${trade.ticker} ${trade.quantity} @ ${proceeds} EUR, gain/loss ${gainLoss} EUR`,
      auditDetails: {
        effective_date: trade.date, ticker: trade.ticker, type: "Sell",
        amount: proceeds, cost_basis: costBasis, gain_loss: gainLoss,
        postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
      },
      reviewProjection: stripUndefinedDeep({
        reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
        eur_amount: proceeds, cost_basis: costBasis, gain_loss: gainLoss,
      }) as PlanRecord,
    });
    planned.push({ kind: "command", command: commands[commands.length - 1]! });
  }

  mergeConversionRows(planned, newTrades, conversionPlannedRows(params, warnings, duplicates));
  commands.splice(0, commands.length, ...planned.flatMap(row => row.kind === "command" ? [row.command] : []));

  const skippedSells = planned.filter(p => p.kind === "result" && p.row.status === "skipped" && p.row.type === "Sell");
  if (skippedSells.length > 0 && params.gainsRows === null) {
    warnings.push(
      `${skippedSells.length} sell trade(s) skipped — provide capital_gains_file to book non-cash-equivalent sells with correct cost basis (the gain/loss accounts default to 8330/8335).`,
    );
  }

  return {
    planned, commands, duplicates, warnings,
    accounts: { investment: investment_account, broker: broker_account, gain: gainAccount, loss: lossAccount, fee: feeAccount },
    totalTrades: trades.length,
    newEntries: newTrades.length,
  };
}

function tradesFingerprint(projection: TradesProjection, normalizedArgs: PlanRecord): string {
  return canonicalPlanJson({
    normalized_args: normalizedArgs,
    accounts: projection.accounts,
    commands: projection.commands.map((command, index) => ({
      id: lightyearTradeCommandId(index),
      reference: command.reference,
      type: command.tradeType,
      title: command.title,
      postings: command.postings,
      ...(command.pool ? { pool: command.pool } : {}),
    })),
    skipped: projection.planned
      .filter((row): row is { kind: "result"; row: TradeResultRow } => row.kind === "result")
      .map(row => ({
        reference: row.row.reference, status: row.row.status, skip_reason: row.row.skip_reason,
        ...(row.row.candidate_journal_ids !== undefined ? { candidate_journal_ids: row.row.candidate_journal_ids } : {}),
      })),
    duplicates: projection.duplicates,
  });
}

/**
 * The approval view's postings are rendered from the command's postings AFTER
 * validateProjectedPostings ran, so a dimension it auto-filled (and that the
 * fingerprint covers) is shown to the reviewer too.
 */
function reviewProjectionWithPostings(command: { reviewProjection: PlanRecord; postings: LyPosting[] }): PlanData {
  return stripUndefinedDeep({
    ...command.reviewProjection,
    postings: command.postings.map(p => ({
      accounts_id: p.accounts_id, accounts_dimensions_id: p.accounts_dimensions_id, type: p.type, amount: p.amount,
    })),
  }) as PlanData;
}

function tradesReviewCommands(projection: TradesProjection): LightyearPlanReviewCommand[] {
  return projection.commands.map((command, index) => ({
    id: lightyearTradeCommandId(index),
    category: LIGHTYEAR_TRADE_CREATE_CATEGORY,
    reviewProjection: reviewProjectionWithPostings(command),
  }));
}

// ---- Distributions projection ----------------------------------------------

interface DistributionCommand {
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  sourceFields: Record<string, unknown>;
  auditSummary: string;
  /** Review fields without postings; see reviewProjectionWithPostings. */
  reviewProjection: PlanRecord;
  /** Canonical rate evidence for the fingerprint (exact ECB string and dates). */
  fxProvenance: PlanRecord | null;
  /** A retained USD distribution logged into the USD pool at execute. */
  poolEvent?: PendingPoolEvent;
}

interface DistributionsProjection {
  commands: DistributionCommand[];
  manualResults: Array<Record<string, unknown>>;
  reviewedInOrder: LightyearDistribution[];
  distributionsInOrder: LightyearDistribution[];
  newSet: Set<number>;
  duplicates: LightyearDistribution[];
  /** row_index → candidate journal ids shown on review rows. */
  reviewCandidates: ReadonlyMap<number, number[]>;
  warnings: string[];
  totalDistributions: number;
  bookableCount: number;
  reviewRequired: number;
}

interface DistributionsProjectionParams {
  distributions: LightyearDistribution[];
  existing: ExistingRefMatches;
  /** References whose rows differ in content (findConflictedDistributionReferences). */
  conflictedRefs: ReadonlySet<string>;
  /** row_index → journal ids that may be a legacy booking of the row. */
  legacyCandidates?: ReadonlyMap<number, number[]>;
  /** row_index → own-reference journals dated next to (not on) the row's date. */
  ownRefCandidates?: ReadonlyMap<number, number[]>;
  /** row_index of rows whose legacy-booking check hit the request budget. */
  legacyCheckIncomplete?: ReadonlySet<number>;
  seedWarnings: string[];
  broker_account: number;
  broker_dimension_id?: number;
  income_account: number;
  interest_account: number;
  fund_distribution_account: number;
  reward_account: number;
  tax_account?: number;
  fee_account: number;
  /** row_index → pool event for retained USD distributions that are logged. */
  poolEvents?: ReadonlyMap<number, PendingPoolEvent>;
}

function canonicalFxProvenance(provenance: DistributionFxProvenance | null): PlanRecord | null {
  if (provenance === null) return null;
  if (provenance.source === "ecb") return ecbProvenanceFingerprint(provenance) as unknown as PlanRecord;
  return { source: provenance.source, rate: provenance.rate, orientation: provenance.orientation, conversion_reference: provenance.conversion_reference };
}

function distributionSourceFields(distribution: LightyearDistribution): Record<string, unknown> {
  return {
    reference: distribution.reference,
    ticker: distribution.ticker,
    date: distribution.date,
    currency: distribution.currency,
    gross_amount: distribution.gross_amount,
    tax_amount: distribution.tax_amount,
    fee: distribution.fee,
    net_amount: distribution.net_amount,
    gross_eur: distribution.gross_eur,
    tax_eur: distribution.tax_eur,
    fee_eur: distribution.fee_eur,
    net_eur: distribution.net_eur,
    fx_provenance: distribution.fx_provenance,
    ...(distribution.fx_provenance?.source === "ecb"
      ? { fx_rate_text: `${distribution.fx_provenance.rate} ${distribution.currency}/EUR ECB ${distribution.fx_provenance.rate_date}` }
      : {}),
  };
}

/**
 * Extraction-time review warnings name the row by its (wrapped) reference;
 * drop them for rows that are already booked so they do not read as open work.
 */
function dropBookedReviewWarnings(warnings: string[], bookedRows: readonly LightyearDistribution[]): void {
  if (bookedRows.length === 0) return;
  const refs = bookedRows.map(d => `\n${d.reference}\n`);
  for (let i = warnings.length - 1; i >= 0; i--) {
    const warning = warnings[i]!;
    if (warning.includes(": distribution review [") && refs.some(ref => warning.includes(ref))) warnings.splice(i, 1);
  }
}

function distributionContentKey(d: LightyearDistribution): string {
  return JSON.stringify([d.date, d.type, d.ticker, d.isin, d.currency, d.gross_amount, d.fee, d.net_amount, d.tax_amount]);
}

/**
 * References carried by several statement rows with differing content: they
 * cannot share one `LY:{ref}` journal, so none of their rows is auto-booked.
 * Same-reference rows with identical content collapse to one booking instead.
 */
function findConflictedDistributionReferences(rows: readonly LightyearDistribution[]): Set<string> {
  const firstContentByRef = new Map<string, string>();
  const conflictedRefs = new Set<string>();
  for (const d of rows) {
    const first = firstContentByRef.get(d.reference);
    if (first === undefined) firstContentByRef.set(d.reference, distributionContentKey(d));
    else if (first !== distributionContentKey(d)) conflictedRefs.add(d.reference);
  }
  return conflictedRefs;
}

/**
 * Reference-level classification and review routing shared by every
 * distributions path (plan-bound and zero-bookable).
 *
 * Every row of a conflicted reference goes to review (`reference_conflict`)
 * until the reference is cleared as a whole: every row date has exactly as
 * many journals for the reference as distinct rows, no journal for the
 * reference sits on another date, and no bare-reference journal sits a day
 * off any of its rows. A journal count cannot tell which row a journal books,
 * so a partial or misdated booking keeps all rows in review, naming the
 * reference's journals as candidates.
 * A row of a non-conflicted, already-booked reference is a duplicate whether
 * or not it is auto-bookable today (its FX review warning is dropped).
 * Any other row goes to review, in this order, when a bare-reference journal
 * sits a day off it (`reference_journal_date_mismatch`, keeping an earlier
 * review reason in its message), when a legacy journal may book it
 * (`possible_existing_journal`), or when its legacy check did not finish
 * (`legacy_check_incomplete`, bookable rows only).
 */
function routeDistributionReviews(params: {
  rows: readonly LightyearDistribution[];
  existing: ExistingRefMatches;
  conflictedRefs: ReadonlySet<string>;
  ownRefCandidates: ReadonlyMap<number, number[]>;
  legacyCandidates: ReadonlyMap<number, number[]>;
  incompleteRows: ReadonlySet<number>;
  warnings: string[];
}): {
  distributions: LightyearDistribution[];
  alreadyBooked: (d: LightyearDistribution) => boolean;
  reviewCandidates: Map<number, number[]>;
} {
  const { existing, conflictedRefs, ownRefCandidates, legacyCandidates, incompleteRows, warnings } = params;
  const clearedConflictRefs = new Set<string>();
  const conflictCandidates = new Map<number, number[]>();
  for (const reference of conflictedRefs) {
    const refRows = params.rows.filter(d => d.reference === reference);
    const contentsByDate = new Map<string, Set<string>>();
    for (const d of refRows) {
      const contents = contentsByDate.get(d.date) ?? new Set<string>();
      contents.add(distributionContentKey(d));
      contentsByDate.set(d.date, contents);
    }
    const journalsByDate = existing.journalCountByRefDate.get(reference) ?? new Map<string, number>();
    const cleared = journalsByDate.size > 0 &&
      [...contentsByDate].every(([date, contents]) => journalsByDate.get(date) === contents.size) &&
      [...journalsByDate.keys()].every(date => contentsByDate.has(date)) &&
      refRows.every(d => !ownRefCandidates.has(d.row_index));
    if (cleared) {
      clearedConflictRefs.add(reference);
      continue;
    }
    warnings.push(distributionWarning(reference, fxReason("reference_conflict")));
    const ids = existing.idsByRef.get(reference) ?? [];
    if (ids.length > 0) for (const d of refRows) conflictCandidates.set(d.row_index, ids);
  }
  const alreadyBooked = (d: LightyearDistribution) => existing.refs.has(d.reference) &&
    (!conflictedRefs.has(d.reference) || clearedConflictRefs.has(d.reference));

  const distributions = params.rows.map((d): LightyearDistribution => {
    if (conflictedRefs.has(d.reference)) return { ...d, fx_review_reason: fxReason("reference_conflict") };
    if (existing.refs.has(d.reference)) return d;
    if (ownRefCandidates.has(d.row_index)) {
      const mismatch = fxReason("reference_journal_date_mismatch");
      const earlier = d.fx_review_reason;
      return { ...d, fx_review_reason: earlier ? { ...mismatch, message: `${mismatch.message} Also: ${earlier.message}` } : mismatch };
    }
    if (legacyCandidates.has(d.row_index)) return { ...d, fx_review_reason: fxReason("possible_existing_journal") };
    if (incompleteRows.has(d.row_index) && isBookableDistribution(d)) return { ...d, fx_review_reason: fxReason("legacy_check_incomplete") };
    return d;
  });
  const reviewCandidates = mergeCandidateMaps(legacyCandidates, ownRefCandidates, conflictCandidates);
  for (const d of distributions) {
    const reason = d.fx_review_reason;
    const ids = reviewCandidates.get(d.row_index);
    if (ids && reason && (reason.code === "possible_existing_journal" || reason.code === "reference_journal_date_mismatch")) {
      warnings.push(`${distributionWarning(d.reference, reason)} Candidate journal id(s): ${ids.join(", ")}.`);
    } else if (reason?.code === "legacy_check_incomplete") {
      warnings.push(distributionWarning(d.reference, reason));
    }
  }
  dropBookedReviewWarnings(warnings, distributions.filter(d => !isBookableDistribution(d) && alreadyBooked(d)));
  return { distributions, alreadyBooked, reviewCandidates };
}

/** Union of candidate-id maps keyed by row_index (ids ascending). */
function mergeCandidateMaps(...maps: ReadonlyArray<ReadonlyMap<number, number[]>>): Map<number, number[]> {
  const merged = new Map<number, number[]>();
  for (const map of maps) {
    for (const [row, ids] of map) merged.set(row, [...new Set([...(merged.get(row) ?? []), ...ids])].sort((a, b) => a - b));
  }
  return merged;
}

function distributionManualResult(
  distribution: LightyearDistribution,
  reviewCandidates?: ReadonlyMap<number, number[]>,
): Record<string, unknown> {
  const code = distribution.fx_review_reason?.code;
  const candidates = code === "possible_existing_journal" || code === "reference_journal_date_mismatch" || code === "reference_conflict"
    ? reviewCandidates?.get(distribution.row_index)
    : undefined;
  return {
    ...distributionSourceFields(distribution),
    status: "manual_review",
    review_reason: distribution.fx_review_reason,
    ...(candidates ? { candidate_journal_ids: candidates } : {}),
  };
}

function computeDistributionsProjection(params: DistributionsProjectionParams): DistributionsProjection {
  const {
    broker_account, broker_dimension_id, income_account, interest_account,
    fund_distribution_account, reward_account, tax_account, fee_account,
  } = params;
  const existingRefs = params.existing.refs;
  const warnings: string[] = [...params.seedWarnings];
  const { distributions, alreadyBooked, reviewCandidates } = routeDistributionReviews({
    rows: params.distributions,
    existing: params.existing,
    conflictedRefs: params.conflictedRefs,
    ownRefCandidates: params.ownRefCandidates ?? new Map(),
    legacyCandidates: params.legacyCandidates ?? new Map(),
    incompleteRows: params.legacyCheckIncomplete ?? new Set(),
    warnings,
  });
  const bookable = distributions.filter(isBookableDistribution);
  const reviewed = distributions.filter(distribution => !isBookableDistribution(distribution) && !alreadyBooked(distribution));

  const seenRefs = new Set<string>();
  const newDist: LightyearDistribution[] = [];
  const duplicates: LightyearDistribution[] = [];
  for (const d of distributions) {
    if (!isBookableDistribution(d)) {
      if (alreadyBooked(d)) duplicates.push(d);
      continue;
    }
    if (existingRefs.has(d.reference) || seenRefs.has(d.reference)) duplicates.push(d);
    else { seenRefs.add(d.reference); newDist.push(d); }
  }
  const newSet = new Set(newDist.map(distribution => distribution.row_index));
  const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};

  const commands: DistributionCommand[] = [];
  const manualResults: Array<Record<string, unknown>> = [];
  for (const dist of distributions) {
    if (!isBookableDistribution(dist)) {
      if (!alreadyBooked(dist)) manualResults.push(distributionManualResult(dist, reviewCandidates));
      continue;
    }
    if (!newSet.has(dist.row_index)) continue;
    const netEur = dist.net_eur;
    const taxEur = dist.tax_eur;
    const feeEur = dist.fee_eur;
    const grossEur = dist.gross_eur;
    if (netEur === null || taxEur === null || feeEur === null || grossEur === null) continue;
    const postings: LyPosting[] = [];
    if (netEur > 0) postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: netEur });
    if (taxEur > 0 && tax_account) postings.push({ accounts_id: tax_account, type: "D", amount: taxEur });
    if (feeEur > 0) postings.push({ accounts_id: fee_account, type: "D", amount: feeEur });
    const creditAccount = dist.type === "Reward" ? reward_account
      : dist.type === "Interest" ? interest_account
        : dist.type === "Distribution" ? fund_distribution_account
          : income_account;
    postings.push({ accounts_id: creditAccount, type: "C", amount: grossEur });
    const title = dist.ticker
      ? `Lightyear tulu: ${dist.ticker} (${dist.isin})`
      : `Lightyear tulu: ${dist.type === "Reward" ? "boonus" : "intress"}`;
    commands.push({
      reference: dist.reference,
      date: dist.date,
      title,
      postings,
      sourceFields: distributionSourceFields(dist),
      auditSummary: `Lightyear distribution: ${dist.ticker || "interest"} gross ${grossEur} EUR`,
      reviewProjection: stripUndefinedDeep({
        reference: dist.reference, ticker: dist.ticker, isin: dist.isin, date: dist.date,
        currency: dist.currency, gross_eur: grossEur, net_eur: netEur, tax_eur: taxEur, fee_eur: feeEur,
        fx_provenance: canonicalFxProvenance(dist.fx_provenance) ?? undefined,
        usd_pool_logged: params.poolEvents?.has(dist.row_index) ? true : undefined,
      }) as PlanRecord,
      fxProvenance: canonicalFxProvenance(dist.fx_provenance),
      ...(params.poolEvents?.has(dist.row_index) ? { poolEvent: params.poolEvents.get(dist.row_index)! } : {}),
    });
  }

  return {
    commands, manualResults,
    reviewedInOrder: reviewed,
    distributionsInOrder: distributions,
    newSet, duplicates, reviewCandidates,
    warnings,
    totalDistributions: distributions.length,
    bookableCount: bookable.length,
    reviewRequired: reviewed.length,
  };
}

function distributionsFingerprint(projection: DistributionsProjection, normalizedArgs: PlanRecord): string {
  return canonicalPlanJson({
    normalized_args: normalizedArgs,
    commands: projection.commands.map((command, index) => ({
      id: lightyearDistributionCommandId(index),
      reference: command.reference,
      title: command.title,
      postings: command.postings,
      fx_provenance: command.fxProvenance,
      ...(command.poolEvent ? { usd_pool_event: { ts: command.poolEvent.ts, usd_cents: command.poolEvent.usd_cents, eur_cents: command.poolEvent.eur_cents } } : {}),
    })),
    manual_review: projection.manualResults.map(row => ({
      reference: row.reference,
      review_reason: (row.review_reason as { code?: string } | null)?.code ?? null,
      ...(row.candidate_journal_ids !== undefined ? { candidate_journal_ids: row.candidate_journal_ids } : {}),
    })),
    duplicates: projection.duplicates.map(d => ({ reference: d.reference, date: d.date })),
  });
}

function distributionsReviewCommands(projection: DistributionsProjection): LightyearPlanReviewCommand[] {
  return projection.commands.map((command, index) => ({
    id: lightyearDistributionCommandId(index),
    category: LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
    reviewProjection: reviewProjectionWithPostings(command),
  }));
}

// ---- Rendering --------------------------------------------------------------

/**
 * Booked Lightyear journals are drafts: balances and reports count registered
 * journals only, so until they are confirmed the broker account silently
 * disagrees with the statement. Name the created ids and the confirm call.
 *
 * Earlier drafts for rows this run skipped as duplicates were neither created
 * nor reviewed here, so they are reported separately (with postings) and kept
 * out of `unconfirmed_journal_ids` and `next_actions`: confirming one needs its
 * own comparison with the statement row and explicit approval.
 */
export interface LightyearDraftConfirmationFields {
  unconfirmed_journal_ids?: number[];
  pending_duplicate_journal_ids?: number[];
  pending_duplicate_journals?: LightyearPendingDuplicateJournal[];
  note: string;
  next_actions?: Array<{
    tool: "batch_confirm_journals";
    args: { ids: number[]; reason: string };
    why: string;
  }>;
}

export function draftConfirmationFields(
  results: Array<Record<string, unknown>>,
  opts: { reason: string; pendingDuplicates?: LightyearPendingDuplicateJournal[] },
): LightyearDraftConfirmationFields {
  const blocked = new Set(results.flatMap(row =>
    row.confirmation_blocked && typeof row.journal_id === "number" ? [row.journal_id] : []));
  for (const draft of opts.pendingDuplicates ?? []) {
    if (draft.confirmation_blocked) blocked.add(draft.journal_id);
  }
  const createdIds = results
    .filter(r => r.status === "created" && typeof r.journal_id === "number" && !blocked.has(r.journal_id))
    .map(r => r.journal_id as number);
  const pending = (opts.pendingDuplicates ?? []).filter(j => !createdIds.includes(j.journal_id) && !blocked.has(j.journal_id));
  const pendingIds = pending.map(j => j.journal_id);
  if (createdIds.length === 0 && pendingIds.length === 0 && blocked.size === 0) {
    return { note: "No new journal entries were created and no earlier Lightyear drafts are pending." };
  }
  const parts: string[] = [];
  if (blocked.size > 0) {
    parts.push(`Journal IDs ${[...blocked].join(", ")} require manual review. Do not confirm them until USD pool verification succeeds.`);
  }
  if (createdIds.length > 0) {
    parts.push(`${createdIds.length} journal entr${createdIds.length === 1 ? "y was" : "ies were"} created as DRAFTS. Balances and reports exclude drafts until they are registered — offer the user to confirm them now.`);
  } else if (blocked.size === 0) {
    parts.push("No new journal entries were created.");
  }
  if (pendingIds.length > 0) {
    const one = pendingIds.length === 1;
    parts.push(`${pendingIds.length} earlier journal entr${one ? "y" : "ies"} for rows skipped as duplicates ${one ? "was" : "were"} listed as unregistered draft${one ? "" : "s"} (pending_duplicate_journals). This run did not create or review ${one ? "it" : "them"}, so ${one ? "it is" : "they are"} not in the confirm list: compare each draft's date, accounts, dimensions and amounts with its statement row, and confirm only after the user approves that draft.`);
  }
  const held = pending.filter(j => j.snapshot_mismatch !== undefined).length;
  if (held > 0) {
    parts.push(`${held} of them changed after the journal list was read (snapshot_mismatch: registered, deleted, or no longer claiming the statement reference) and ${held === 1 ? "is" : "are"} held: do not ask approval for ${held === 1 ? "it" : "them"} as a matching draft — re-run the import after checking ${held === 1 ? "it" : "them"} with get_journal.`);
  }
  // batch_confirm_journals takes at most 500 ids per call.
  const batches: number[][] = [];
  for (let i = 0; i < createdIds.length; i += 500) batches.push(createdIds.slice(i, i + 500));
  return {
    ...(createdIds.length > 0 ? { unconfirmed_journal_ids: createdIds } : {}),
    ...(pendingIds.length > 0 ? { pending_duplicate_journal_ids: pendingIds, pending_duplicate_journals: pending } : {}),
    note: parts.join(" "),
    ...(batches.length > 0
      ? {
          next_actions: batches.map(batch => ({
            tool: "batch_confirm_journals" as const,
            args: { ids: batch, reason: opts.reason },
            why: "Register the Lightyear journals so the broker and investment balances include them.",
          })),
        }
      : {}),
  };
}

interface TradesRenderInput {
  mode: "DRY_RUN" | "EXECUTED";
  projection: TradesProjection;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  createdByIndex?: LightyearCreatedByIndex;
  pendingDuplicates?: LightyearPendingDuplicateJournal[];
  usdPoolNotes?: string[];
}

export interface LightyearSuppressedWarnings {
  already_booked: number;
  skipped_ticker: number;
}

/** The book_lightyear_trades payload (dry run and execute). */
export type LightyearTradesPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_trades: number;
  new_entries: number;
  created: number;
  skipped: number;
  duplicates_skipped: number;
  duplicate_refs: Array<{ reference: string | undefined; ticker: string; date: string }>;
  /** Rows; a USD-pool row carries `pool` (references wrapped) and `fx_result`. */
  results: Array<Record<string, unknown> & { pool?: TradeResultPool; fx_result?: { account: number; amount: number; kind: "gain" | "loss" } }>;
  accounts: { investment: number; broker: number; gain: number; loss: number; fee: number };
  /** USD cash-fund pool notes (commit deferred / intent left). */
  usd_pool_notes?: string[];
  /** How this tool books fees (fixed policy; `account` is the resolved fee account). */
  fee_policy: { trade_fee: "expensed"; fx_conversion_fee: "expensed"; account: number; cost_basis: "fee_exclusive" };
  warnings?: string[];
  /** Counts of FX warnings left out: rows already booked, or tickers skipped. Only when > 0. */
  suppressed_warnings?: LightyearSuppressedWarnings;
  /** One aggregated owner decision when USD rows wait for the pool opening (usd_pool_checkpoint_missing). */
  needs_decision?: UsdPoolOpeningDecision[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

function renderTradesPayload(input: TradesRenderInput): LightyearTradesPayload {
  const { projection, mode } = input;
  const dryRun = mode === "DRY_RUN";
  let commandIndex = 0;
  const results = projection.planned.map(row => {
    if (row.kind === "result") return sandboxResultRow(row.row as unknown as Record<string, unknown>);
    const index = commandIndex++;
    if (dryRun) return sandboxResultRow({ ...row.command.resultRow });
    const created = input.createdByIndex?.get(index);
    const status = created?.status ?? "not_created";
    return sandboxResultRow({
      ...row.command.resultRow,
      status,
      ...(created?.confirmation_blocked ? { confirmation_blocked: true } : {}),
      ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
      ...(created?.upstream_detail !== undefined ? { upstream_detail: created.upstream_detail } : {}),
    });
  });
  const createdCount = results.filter(r => r.status === "created" || r.status === "would_create").length;
  const skippedCount = results.filter(r => r.status === "skipped").length;
  return {
    mode,
    total_trades: projection.totalTrades,
    new_entries: projection.newEntries,
    created: createdCount,
    skipped: skippedCount,
    duplicates_skipped: projection.duplicates.length,
    duplicate_refs: projection.duplicates.map(d => ({
      reference: wrapUntrustedOcr(d.reference),
      ticker: d.ticker.length > 0 ? renderPortfolioTicker(d.ticker) : d.ticker,
      date: d.date,
    })),
    results,
    accounts: {
      investment: projection.accounts.investment,
      broker: projection.accounts.broker,
      gain: projection.accounts.gain,
      loss: projection.accounts.loss,
      fee: projection.accounts.fee,
    },
    fee_policy: { trade_fee: "expensed", fx_conversion_fee: "expensed", account: projection.accounts.fee, cost_basis: "fee_exclusive" },
    ...(projection.warnings.length > 0 && { warnings: projection.warnings }),
    ...(input.usdPoolNotes !== undefined && input.usdPoolNotes.length > 0 ? { usd_pool_notes: input.usdPoolNotes } : {}),
    ...(projection.suppressedWarnings !== undefined &&
      projection.suppressedWarnings.already_booked + projection.suppressedWarnings.skipped_ticker > 0
      ? { suppressed_warnings: projection.suppressedWarnings }
      : {}),
    ...(projection.usdPoolOpening !== undefined ? { needs_decision: [projection.usdPoolOpening] } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    ...(dryRun
      ? { note: "Set dry_run=false and pass the plan_handle from this reviewed dry run to create journal entries. The plan handle is not approval — review the plan first." }
      : draftConfirmationFields(results, { reason: "Confirm Lightyear trade journals booked by book_lightyear_trades.", pendingDuplicates: input.pendingDuplicates })),
  };
}

interface DistributionsRenderInput {
  mode: "DRY_RUN" | "EXECUTED";
  projection: DistributionsProjection;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  createdByIndex?: LightyearCreatedByIndex;
  pendingDuplicates?: LightyearPendingDuplicateJournal[];
  usdPoolNotes?: string[];
}

/** The book_lightyear_distributions payload (dry run and execute). */
export type LightyearDistributionsPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_distributions: number;
  bookable_distributions: number;
  review_required: number;
  new_entries: number;
  duplicates_skipped: number;
  /** Rows; `fx_provenance` is a DistributionFxProvenance, `fx_rate_text` present for ECB-valued rows. */
  results: Array<Record<string, unknown>>;
  warnings?: string[];
  /** USD cash-fund pool notes (commit deferred / intent left). */
  usd_pool_notes?: string[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

function renderDistributionsPayload(input: DistributionsRenderInput): LightyearDistributionsPayload {
  const { projection, mode } = input;
  const dryRun = mode === "DRY_RUN";
  const commandByRowIndex = new Map<number, number>();
  projection.commands.forEach((command, index) => {
    const dist = projection.distributionsInOrder.find(d => d.reference === command.reference && projection.newSet.has(d.row_index));
    if (dist) commandByRowIndex.set(dist.row_index, index);
  });

  const duplicateRows = new Set(projection.duplicates.map(d => d.row_index));
  const results: Array<Record<string, unknown>> = [];
  for (const dist of projection.distributionsInOrder) {
    if (!isBookableDistribution(dist)) {
      if (!duplicateRows.has(dist.row_index)) {
        results.push(sandboxResultRow(distributionManualResult(dist, projection.reviewCandidates)));
      }
      continue;
    }
    if (!projection.newSet.has(dist.row_index)) continue;
    const index = commandByRowIndex.get(dist.row_index);
    if (dryRun || index === undefined) {
      results.push(sandboxResultRow({ ...distributionSourceFields(dist), status: dryRun ? "would_create" : "not_created" }));
      continue;
    }
    const created = input.createdByIndex?.get(index);
    results.push(sandboxResultRow({
      ...distributionSourceFields(dist),
      status: created?.status ?? "not_created",
      ...(created?.confirmation_blocked ? { confirmation_blocked: true } : {}),
      ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
      ...(created?.upstream_detail !== undefined ? { upstream_detail: created.upstream_detail } : {}),
    }));
  }

  return {
    mode,
    total_distributions: projection.totalDistributions,
    bookable_distributions: projection.bookableCount,
    review_required: projection.reviewRequired,
    new_entries: projection.commands.length,
    duplicates_skipped: projection.duplicates.length,
    results,
    ...(projection.warnings.length > 0 && { warnings: projection.warnings }),
    ...(input.usdPoolNotes !== undefined && input.usdPoolNotes.length > 0 ? { usd_pool_notes: input.usdPoolNotes } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    ...(dryRun
      ? { note: "Set dry_run=false and pass the plan_handle from this reviewed dry run to create journal entries. The plan handle is not approval — review the plan first." }
      : draftConfirmationFields(results, { reason: "Confirm Lightyear distribution journals booked by book_lightyear_distributions.", pendingDuplicates: input.pendingDuplicates })),
  };
}

// ---- USD cash-fund pool wiring ---------------------------------------------------

export interface LightyearToolDeps {
  /** ECB source (tests inject an offline fetch). */
  ecb?: EcbRateDeps;
  /** USD pool store (default: the accounting-rules bundle). */
  usdPoolStore?: UsdPoolStore;
}

const LIGHTYEAR_ACCOUNT_RE = /^[A-Z0-9]{3,32}$/;

type PoolKeyResolution = { ok: true; key: PoolKey | null } | { ok: false; error: string };

/** PoolKey from the statement file name (AccountStatement-LY-<ACCOUNT>-…), else `lightyear_account`. */
function resolveLightyearPoolKey(
  api: ApiContext,
  snapshot: FileInputSnapshot,
  filePath: string | undefined,
  lightyearAccount: string | undefined,
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): PoolKeyResolution {
  const path = snapshot.canonicalPath() ?? (filePath !== undefined && !filePath.toLowerCase().startsWith("base64:") ? filePath : undefined);
  const fromName = lightyearAccountFromFileName(path);
  const param = lightyearAccount?.trim().toUpperCase();
  if (fromName !== null && param !== undefined && param !== fromName) {
    return { ok: false, error: `lightyear_account ${param} does not match the statement file name's account ${fromName}.` };
  }
  const account = fromName ?? param;
  if (account === undefined) return { ok: true, key: null };
  return {
    ok: true,
    key: {
      connection_fingerprint: poolConnectionIdentity(api.journals.connectionFingerprint),
      lightyear_account: account,
      broker_account: brokerAccount,
      broker_dimension_id: brokerDimensionId ?? null,
      currency: "USD",
    },
  };
}

function readStoredPoolKey(privatePayload: PlanData): PoolKey | null {
  if (privatePayload === null || typeof privatePayload !== "object" || Array.isArray(privatePayload)) return null;
  const pool = (privatePayload as { readonly [key: string]: PlanData }).usd_pool;
  if (pool === null || typeof pool !== "object" || Array.isArray(pool)) return null;
  const key = (pool as { readonly [key: string]: PlanData }).pool_key;
  if (key === null || typeof key !== "object" || Array.isArray(key)) return null;
  return key as unknown as PoolKey;
}

/** Recover pending intents (under the pool lock unless the caller holds it) and re-read the store. */
async function loadPoolRecords(
  api: ApiContext,
  store: UsdPoolStore,
  key: PoolKey,
  inLock: boolean,
): Promise<{ ok: true; records: ReturnType<UsdPoolStore["read"]> & object } | { ok: false; code: UsdPoolReviewCode }> {
  if (store.read() === null) return { ok: false, code: "usd_pool_unavailable" };
  const recovered = inLock
    ? await recoverUsdPoolIntents(api, store, key)
    : await withUsdPoolLock(key, store, () => recoverUsdPoolIntents(api, store, key));
  if (!recovered.ok) return { ok: false, code: recovered.code };
  const records = store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  if (findTargetMismatch(records, key)) return { ok: false, code: "usd_pool_target_mismatch" };
  return { ok: true, records };
}

/**
 * Pool routing for retained USD distributions valued at the ECB rate (C3).
 * A row dated after the opening is logged as `distribution_in` unless a later
 * state-dependent record (buy relief, checkpoint) is already committed — then
 * it is a review (`usd_pool_backdated_event`); a row on or before an approved
 * opening is a review too (`usd_pool_before_opening`): the opening already
 * holds its USD, and a new journal for it would leave books and pool apart.
 * The frontier check runs first; there is no exemption. Without a pool key
 * (`usd_pool_account_unknown`) or store (`usd_pool_unavailable`) the rows are
 * reviews: a retained USD distribution is never booked without its pool log.
 */
async function routeDistributionPool(params: {
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey | null;
  rows: readonly AccountStatementRow[];
  distributions: LightyearDistribution[];
  inLock: boolean;
}): Promise<{ distributions: LightyearDistribution[]; poolEvents: Map<number, PendingPoolEvent> }> {
  const poolEvents = new Map<number, PendingPoolEvent>();
  const candidates = params.distributions.filter(d =>
    d.currency === "USD" && d.fx_provenance?.source === "ecb" && isBookableDistribution(d));
  if (candidates.length === 0) return { distributions: params.distributions, poolEvents };
  const review = new Map<number, FxReviewReason>();
  const key = params.key;
  const loaded = key === null ? { ok: false as const, code: "usd_pool_account_unknown" as const } : await loadPoolRecords(params.api, params.store, key, params.inLock);
  if (!loaded.ok || key === null) {
    for (const d of candidates) review.set(d.row_index, fxReason(loaded.ok ? "usd_pool_account_unknown" : loaded.code));
  } else {
    const view = poolRecordsFor(loaded.records, key);
    const frontier = poolFrontier(loaded.records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
    const openingOrder = view.opening ? checkpointOrder("opening", view.opening.as_of) : null;
    const rowsByIndex = new Map(params.rows.map(row => [row.row_index, row]));
    const poolRows = toPoolStatementRows(params.rows);
    for (const d of candidates) {
      const ts = lightyearTimestampSeconds(rowsByIndex.get(d.row_index)?.date ?? "");
      if (ts === null) { review.set(d.row_index, fxReason("invalid_date")); continue; }
      const order = eventOrder(d.reference, ts);
      if (frontier !== null && compareOrder(order, frontier.order) <= 0) {
        const beforeOpening = openingOrder !== null && compareOrder(order, openingOrder) <= 0;
        review.set(d.row_index, fxReason(beforeOpening ? "usd_pool_before_opening" : "usd_pool_backdated_event"));
        continue;
      }
      const usdCents = moneyToSafeCents(d.net_amount);
      const eurCents = moneyToSafeCents(d.net_eur ?? Number.NaN);
      if (usdCents === null || eurCents === null) { review.set(d.row_index, fxReason("distribution_amount_conflict")); continue; }
      const sourceDigest = poolSourceDigest(poolRows, d.reference);
      if (sourceDigest === null) { review.set(d.row_index, fxReason("usd_pool_source_unbound")); continue; }
      poolEvents.set(d.row_index, {
        record: "event", pool_key: key, ref: d.reference, ts, kind: "distribution_in",
        usd_cents: usdCents, eur_cents: eurCents, document_number: `LY:${d.reference}`, journal_broker_net_cents: eurCents,
        source_digest: sourceDigest,
      });
    }
  }
  return {
    distributions: params.distributions.map(d => review.has(d.row_index) ? { ...d, fx_review_reason: review.get(d.row_index)! } : d),
    poolEvents,
  };
}

function toPoolStatementRows(rows: readonly AccountStatementRow[]): PoolStatementRow[] {
  return rows.map((row): PoolStatementRow => ({
    row_index: row.row_index, reference: row.reference, ts: lightyearTimestampSeconds(row.date), type: row.type,
    ticker: row.ticker, ccy: row.ccy, quantity: row.quantity, price_per_share: row.price_per_share,
    gross_amount: row.gross_amount, fee: row.fee, net_amount: row.net_amount, fx_rate: row.fx_rate,
  }));
}

/**
 * Bind a pool event to its normalized statement rows (review 2026-11-01 #2): validateUsdPool refuses a later
 * statement that disagrees. Planning already held every row without a digest (usd_pool_source_unbound); an
 * event left unbound here is refused at the write boundary.
 */
function withPoolSource(event: PendingPoolEvent, rows: readonly PoolStatementRow[]): PendingPoolEvent {
  const digest = poolSourceDigest(rows, event.ref);
  return digest === null ? event : { ...event, source_digest: digest };
}

/**
 * Pool roles of the statement's USD rows (plan Q2, pool-statement.ts): one
 * role per USD row, from the trade extraction's order-independent pairing and
 * the distribution extraction. `rows` carries every USD row the pool checks see.
 */
export function statementPoolEvents(
  rows: readonly AccountStatementRow[],
  trades: TradeExtractionResult,
  distributions: DistributionExtractionResult,
  fundingTickers: ReadonlySet<string>,
): { events: StatementPoolEvent[]; rows: PoolStatementRow[] } {
  const poolRows = toPoolStatementRows(rows);
  const convertedDistributionRows = new Set(distributions.distributions
    .filter(d => d.fx_provenance?.source === "statement_conversion").map(d => d.row_index));
  const events = classifyStatementPool(poolRows, {
    pairing: trades.poolPairing,
    fundTickers: new Set([...fundingTickers, ...KNOWN_CASH_EQUIVALENT_TICKERS]),
    distributionConversions: distributions.consumedConversionRefs,
    retainedDistributionRows: distributions.unconvertedRowIndexes,
    convertedDistributionRows,
  });
  // USD rows plus both legs of every conversion (journal-free evidence compares the EUR leg too).
  return { events, rows: poolRows.filter(row => normalizedCurrency(row.ccy) === "USD" || row.type === "Conversion") };
}

/** Pool roles of a whole statement as the pool-dependent tools see them (trade + distribution extraction). */
export function classifyLightyearStatementPool(rows: AccountStatementRow[], fundingTickers: ReadonlySet<string>): { events: StatementPoolEvent[]; rows: PoolStatementRow[]; trades: TradeExtractionResult } {
  const trades = extractTrades(rows, { fundingTickers });
  const distributions = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers));
  return { ...statementPoolEvents(rows, trades, distributions, fundingTickers), trades };
}

/**
 * Statement coverage since a pool checkpoint (C4/C5): the file-name period runs
 * contiguously from the day after the checkpoint through `throughDay`; without
 * a period, the statement holds a row at or before the checkpoint.
 */
function statementCoversPoolSince(
  period: { from: string; to: string } | null,
  rows: readonly AccountStatementRow[],
  base: UsdPoolCheckpoint,
  throughDay: string,
): boolean {
  return period !== null
    ? period.from <= nextDay(base.as_of) && period.to >= throughDay
    : rows.some(row => { const ts = lightyearTimestampSeconds(row.date); return ts !== null && ts <= base.ts; });
}

/** Half-up integer division for non-negative cents (BigInt, exact). */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/**
 * A USD→EUR conversion no trade or distribution claims (statement role
 * conversion_out, plan Q4): the USD leaving the pool relieves it at average
 * carrying value; the dealt EUR value is the EUR net plus the fee in EUR.
 */
export interface PoolConversion {
  reference: string;
  date: string;
  datetime: string;
  ts: number;
  /** USD leaving the pool: |USD leg gross| (fee included). */
  usd_gross_cents: number;
  eur_net_cents: number;
  /** USD-leg fee → half-up(fee × EUR net / USD net); EUR-leg fee → that fee. */
  fee_eur_cents: number;
  /** Normalized statement legs (journal-free evidence); null when the rows are not one EUR + one USD leg. */
  legs: ConversionLegEvidence[] | null;
  review_reason: FxReviewReason | null;
  /** A journal-free conversion_out already committed to the pool log: done, like a booked journal. */
  recorded?: true;
  valuation?: {
    relief_eur_cents: number;
    /** relief − (EUR net + fee): > 0 loss (D fx_account), < 0 gain (C fx_account). */
    fx_eur_cents: number;
    /** EUR net − relief: the one broker line (D if > 0, C if < 0). */
    broker_net_cents: number;
    state_before: { usd_cents: number; eur_cents: number };
    snapshot_digest: string;
  };
}

/** The statement's conversion_out conversions (pool roles on only when cash-fund tickers are skipped). */
function extractPoolConversions(rows: AccountStatementRow[], extraction: TradeExtractionResult, fundingTickers: ReadonlySet<string>): PoolConversion[] {
  if (fundingTickers.size === 0) return [];
  const distributions = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers));
  const { events } = statementPoolEvents(rows, extraction, distributions, fundingTickers);
  const refs = [...new Set(events.filter(event => event.role === "conversion_out").map(event => event.ref))];
  return refs.map(ref => {
    const group = rows.filter(row => row.reference === ref);
    const conversionRows = group.filter(row => row.type === "Conversion");
    const usdRows = conversionRows.filter(row => normalizedCurrency(row.ccy) === "USD");
    const eurRows = conversionRows.filter(row => normalizedCurrency(row.ccy) === "EUR");
    const anchor = usdRows[0] ?? conversionRows[0]!;
    const conversion: PoolConversion = {
      reference: ref, date: statementDay(anchor.date) ?? parseLightyearDate(anchor.date), datetime: anchor.date,
      ts: lightyearTimestampSeconds(anchor.date) ?? 0,
      usd_gross_cents: 0, eur_net_cents: 0, fee_eur_cents: 0, legs: conversionLegsFromRows(conversionRows, ref), review_reason: null,
    };
    // A same-reference row that is not one of the two legs (another trade, a third leg) holds it (T-FC9).
    if (group.length !== conversionRows.length) { conversion.review_reason = fxReason("reference_conflict"); return conversion; }
    if (conversionRows.length !== 2 || usdRows.length !== 1 || eurRows.length !== 1 || conversion.legs === null) {
      conversion.review_reason = fxReason("invalid_conversion_pair");
      return conversion;
    }
    const usd = usdRows[0]!;
    const eur = eurRows[0]!;
    const amountFailure = validateConversionAmounts(eur, usd);
    if (amountFailure) { conversion.review_reason = amountFailure; return conversion; }
    const usdGross = moneyToSafeCents(Math.abs(usd.gross_amount));
    const usdNet = moneyToSafeCents(Math.abs(usd.net_amount));
    const usdFee = moneyToSafeCents(usd.fee);
    const eurNet = moneyToSafeCents(Math.abs(eur.net_amount));
    const eurFee = moneyToSafeCents(eur.fee);
    if (usdGross === null || usdNet === null || usdFee === null || eurNet === null || eurFee === null || usdNet === 0 || !(usd.gross_amount < 0) || !(eur.net_amount > 0)) {
      conversion.review_reason = fxReason("conversion_amount_conflict");
      return conversion;
    }
    if (usdFee > 0 && eurFee > 0) { conversion.review_reason = fxReason("conversion_fee_conflict"); return conversion; }
    conversion.usd_gross_cents = usdGross;
    conversion.eur_net_cents = eurNet;
    conversion.fee_eur_cents = usdFee > 0 ? divideHalfUp(BigInt(usdFee) * BigInt(eurNet), BigInt(usdNet)) : eurFee;
    return conversion;
  });
}

/** A pool buy's EUR amounts from its converted part and the ECB value of its pool part; not ok when the investment rounds to ≤ 0. */
function buyInvestmentCents(trade: InvestmentTrade, ecbCents: number):
  | { ok: true; fxFee: number; total: number; fee: number; investment: number }
  | { ok: false } {
  const tradePool = trade.pool!;
  const fxFee = moneyToSafeCents(trade.fx_fee_eur);
  const total = tradePool.conv_eur_cents + ecbCents;
  const fee = divideHalfUp(BigInt(tradePool.fee_usd_cents) * BigInt(total), BigInt(tradePool.gross_usd_cents));
  const investment = total - fee;
  return fxFee === null || investment <= 0 ? { ok: false } : { ok: true, fxFee, total, fee, investment };
}

/**
 * Value the USD-pool trades of a trades run (plan Q3, generalised C4):
 * - sell kept in USD: net and fee at the frozen ECB rate of the trade day
 *   (consideration = net + fee, agreeing with the gross at ECB within 1 cent);
 *   the pool gains net USD at net EUR;
 * - buy paid N:1 or 100 % from the pool: the converted part at the dealt
 *   rate, the pool part at ECB, the pool relieved at average carrying value;
 *   realised FX = relief − ECB value.
 * Readiness (held rows, ambiguous seconds, frontier) is decided first; the
 * pool is projected in (ts, ref) order from one fresh validation; a command
 * that cannot be valued keeps a review reason and stops every later one.
 */
async function valuePoolTrades(params: {
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey | null;
  rows: AccountStatementRow[];
  extraction: TradeExtractionResult;
  pool: InvestmentTrade[];
  fundingTickers: ReadonlySet<string>;
  fxOutcomes: FrozenFxOutcomes;
  inLock: boolean;
  /** Pool trades the projection routes away (conflict / date mismatch / no gains row): never valued, they block later commands. */
  held: ReadonlyMap<string, FxReviewCode>;
  /** Statement period from the file name, when it carries one. */
  period: { from: string; to: string } | null;
  /** Unbooked conversion_out conversions (plan Q4); held ones carry their code in `heldConversions`. */
  conversions: PoolConversion[];
  heldConversions: ReadonlyMap<string, FxReviewCode>;
}): Promise<void> {
  const { pool } = params;
  let conversions = params.conversions;
  if (pool.length === 0 && conversions.length === 0) return;
  const reviewAll = (code: FxReviewCode) => {
    for (const trade of pool) trade.fx_review_reason = fxReason(code);
    for (const conversion of conversions) conversion.review_reason = fxReason(code);
  };
  // No pool key or store: a pool-affecting trade is a review, never booked unlogged (FC3).
  if (params.key === null) return reviewAll("usd_pool_account_unknown");
  const key = params.key;
  const loaded = await loadPoolRecords(params.api, params.store, key, params.inLock);
  if (!loaded.ok) return reviewAll(loaded.code);
  const view = poolRecordsFor(loaded.records, key);
  // A journal-free conversion has no LY: journal to mark it booked: its committed pool event does.
  const recordedFree = new Set(view.events.filter(event => event.state === "committed" && event.journal_id === null && event.kind === "conversion_out").map(event => event.ref));
  for (const conversion of conversions) if (recordedFree.has(conversion.reference)) conversion.recorded = true;
  conversions = conversions.filter(conversion => conversion.recorded !== true);
  if (pool.length === 0 && conversions.length === 0) return;
  if (!view.opening || view.opening.approved !== true) return reviewAll("usd_pool_checkpoint_missing");
  const openingOrder = checkpointOrder("opening", view.opening.as_of);
  const frontier = poolFrontier(loaded.records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
  const distributions = extractDistributions(params.rows, tradeReservedConversionRefsWithFunding(params.rows, params.fundingTickers));
  const statement = statementPoolEvents(params.rows, params.extraction, distributions, params.fundingTickers);
  // Per-command pre-checks, frontier first (FC4), then a second holding pool inflow and outflow (Codex r1 #2).
  const mixed = checkMixedSeconds(statement.events, openingOrder);
  // Every pool command of the run: trades and conversions, by reference.
  const subjects = [
    ...pool.map(trade => ({ ref: trade.reference, ts: trade.pool!.ts, date: trade.date })),
    ...conversions.map(conversion => ({ ref: conversion.reference, ts: conversion.ts, date: conversion.date })),
  ];
  const preBlocked = new Map<string, FxReviewCode>();
  for (const subject of subjects) {
    const order = eventOrder(subject.ref, subject.ts);
    if (frontier !== null && compareOrder(order, frontier.order) <= 0) {
      preBlocked.set(subject.ref, compareOrder(order, openingOrder) <= 0 ? "usd_pool_before_opening" : "usd_pool_backdated_event");
    } else if (mixed !== null && subject.ts >= mixed) {
      preBlocked.set(subject.ref, "usd_pool_ambiguous_order");
    } else if (poolSourceDigest(statement.rows, subject.ref) === null) {
      // No exact source fingerprint, no pool event: a later statement could not be checked against it (review r2 #1).
      preBlocked.set(subject.ref, "usd_pool_source_unbound");
    }
  }
  const open = subjects.filter(subject => !preBlocked.has(subject.ref));
  let snapshot: UsdPoolSnapshot | null = null;
  if (open.length > 0) {
    const orders = open.map(subject => eventOrder(subject.ref, subject.ts));
    const until = orders.reduce((latest, order) => compareOrder(order, latest) > 0 ? order : latest);
    const validated = await validateUsdPool({
      api: params.api, store: params.store, key, until, newRecords: orders, statement: { ...statement, period: params.period },
      plannedRefs: new Set(subjects.map(subject => subject.ref)),
      requireRegistered: false,
    });
    if (!validated.ok) return reviewAll(validated.code);
    snapshot = validated.value;
    // The statement must cover the whole interval from the last checkpoint through the last pool command.
    const lastDay = open.reduce((latest, subject) => subject.date > latest ? subject.date : latest, open[0]!.date);
    if (!statementCoversPoolSince(params.period, params.rows, snapshot.base, lastDay)) return reviewAll("usd_pool_statement_gap");
  }

  type Prepared = { trade: InvestmentTrade; ecb: EcbRateRecord | null; ecbCents: number | null; feeCents: number | null };
  const prepared = new Map<string, Prepared>();
  const tradeCommands: PoolCommand[] = pool.map(trade => {
    const tradePool = trade.pool!;
    const outcome = replayFrozenFx(params.fxOutcomes, "USD", trade.date);
    const rate = outcome.ok ? outcome.rate.rate : null;
    const ecbCents = rate === null ? null : usdCentsToEurCents(tradePool.pool_usd_cents, rate);
    let feeCents: number | null = null;
    let valueConflict = ecbCents === null && outcome.ok;
    if (tradePool.kind === "sell_in" && rate !== null && ecbCents !== null) {
      feeCents = usdCentsToEurCents(tradePool.fee_usd_cents, rate);
      const grossCents = usdCentsToEurCents(tradePool.gross_usd_cents, rate);
      valueConflict = feeCents === null || grossCents === null || Math.abs(ecbCents + feeCents - grossCents) > 1;
    }
    // Every bookability check that does not need the pool state runs before the projection, so a
    // trade that would be skipped never consumes provisional pool state (Codex review of Q4, #4).
    if (tradePool.kind === "buy_relief" && ecbCents !== null && !buyInvestmentCents(trade, ecbCents).ok) valueConflict = true;
    // The same positive, safe quantity classifyTradeIntrinsicReadiness requires of a 1:1 trade (astra review 2026-11-04 #2).
    if (!(trade.quantity > 0) || quantityToSafeMicrounits(trade.quantity) === null) valueConflict = true;
    prepared.set(trade.reference, { trade, ecb: outcome.ok ? outcome.rate : null, ecbCents, feeCents });
    // Only a usd_pool_funded trade may be valued: an intrinsic pairing/conversion error
    // (invalid_conversion_pair, conversion_*_conflict, …) is a barrier, never a zero consideration.
    const intrinsic = trade.fx_review_reason !== null && trade.fx_review_reason.code !== "usd_pool_funded" ? trade.fx_review_reason.code : undefined;
    const blocked = preBlocked.get(trade.reference) ?? params.held.get(trade.reference) ?? intrinsic
      ?? (!outcome.ok ? outcome.code : valueConflict ? "trade_amount_conflict" : undefined);
    const base = { ref: trade.reference, ts: tradePool.ts, ...(blocked !== undefined ? { blocked } : {}) };
    return tradePool.kind === "sell_in"
      ? { ...base, usd_delta_cents: tradePool.pool_usd_cents, eur: { fixed: ecbCents ?? 0 } }
      : { ...base, usd_delta_cents: -tradePool.pool_usd_cents, eur: "relief" as const };
  });
  const conversionByRef = new Map(conversions.map(conversion => [conversion.reference, conversion]));
  const conversionCommands: PoolCommand[] = conversions.map(conversion => {
    const blocked = preBlocked.get(conversion.reference) ?? params.heldConversions.get(conversion.reference) ?? conversion.review_reason?.code;
    return { ref: conversion.reference, ts: conversion.ts, usd_delta_cents: -conversion.usd_gross_cents, eur: "relief" as const, ...(blocked !== undefined ? { blocked } : {}) };
  });
  const emptySnapshot = (): UsdPoolSnapshot => ({ pool_key: key, opening: view.opening!, base: view.opening!, events: [], snapshot_digest: "" });
  for (const projected of projectPool(snapshot ?? emptySnapshot(), [...tradeCommands, ...conversionCommands])) {
    const conversion = conversionByRef.get(projected.ref);
    if (conversion) {
      if (!projected.ok) { conversion.review_reason = fxReason(projected.code as FxReviewCode); continue; }
      const relief = projected.relief_eur_cents!;
      conversion.valuation = {
        relief_eur_cents: relief,
        fx_eur_cents: relief - (conversion.eur_net_cents + conversion.fee_eur_cents),
        broker_net_cents: conversion.eur_net_cents - relief,
        state_before: projected.state_before,
        snapshot_digest: snapshot!.snapshot_digest,
      };
      conversion.review_reason = null;
      continue;
    }
    const entry = prepared.get(projected.ref)!;
    const trade = entry.trade;
    if (!projected.ok) { trade.fx_review_reason = fxReason(projected.code as FxReviewCode); continue; }
    const tradePool = trade.pool!;
    const ecb = entry.ecb!;
    const ecbCents = entry.ecbCents!;
    const digest = snapshot!.snapshot_digest;
    if (tradePool.kind === "sell_in") {
      tradePool.valuation = {
        kind: "sell_in", ecb, net_eur_cents: ecbCents, fee_eur_cents: entry.feeCents!,
        consideration_eur_cents: ecbCents + entry.feeCents!, snapshot_digest: digest,
      };
      trade.fx_review_reason = null;
      continue;
    }
    const relief = projected.relief_eur_cents!;
    const amounts = buyInvestmentCents(trade, ecbCents);
    if (!amounts.ok) { trade.fx_review_reason = fxReason("trade_amount_conflict"); continue; }
    const { fxFee, total, fee, investment } = amounts;
    tradePool.valuation = {
      kind: "buy_relief", ecb,
      pool_ecb_eur_cents: ecbCents,
      relief_eur_cents: relief,
      total_eur_cents: total,
      fee_eur_cents: fee,
      fx_fee_eur_cents: fxFee,
      investment_eur_cents: investment,
      fx_eur_cents: relief - ecbCents,
      broker_credit_cents: tradePool.conv_eur_cents + fxFee + relief,
      snapshot_digest: digest,
    };
    trade.fx_review_reason = null;
  }
}


// ---- USD pool FX revaluation (C5) --------------------------------------------------

/** A statement row that refuses every later pool command (Fable M2): the only reason a pool opening may be replaced. */
export interface PoolBarrier {
  code: FxReviewCode;
  ref: string;
  ts: number;
  source_digest: string | null;
}

const PERMANENT_BARRIER_ROLES: ReadonlyMap<string, FxReviewCode> = new Map([
  ["unsupported", "usd_pool_unsupported_event"],
  ["pairing_ambiguous", "usd_pool_pairing_ambiguous"],
]);
const LOGGED_POOL_ROLES: ReadonlySet<string> = new Set(["distribution_in", "sell_in", "buy_relief", "conversion_out"]);

/** The days a capital-gains file covers: its file-name period, else the span of its row dates; null when neither. */
function capitalGainsCoverage(rows: readonly CapitalGainsRow[], fileName: string | undefined): { from: string; to: string } | null {
  const period = statementPeriodFromFileName(fileName);
  if (period) return period;
  const days = rows.map(row => parseLightyearDate(row.date).slice(0, 10)).filter(isStrictDate).sort();
  return days.length > 0 ? { from: days[0]!, to: days[days.length - 1]! } : null;
}

/**
 * The earliest permanent barrier ordered after `after` and before `until` (owner decision 2026-11-07):
 * an unsupported or ambiguously paired row, a second holding pool inflow and outflow, an unlogged pool row
 * without an exact source digest or already booked by hand outside the pool log, a sweep booked as a journal,
 * or an unlogged USD sale kept in USD that the supplied capital-gains file covers but does not match.
 * Without a gains file, or with one that does not cover the sale's day, such a sale is not proven
 * unmatched (`unproven` says why when nothing else blocks).
 */
function firstPoolBarrier(
  rows: AccountStatementRow[],
  gains: { rows: CapitalGainsRow[]; coverage: { from: string; to: string } | null } | null,
  committedRefs: ReadonlySet<string>,
  bookedRefs: ReadonlySet<string>,
  after: PoolOrder,
  until: PoolOrder,
): { barrier: PoolBarrier | null; unproven: string | null } {
  const fundingTickers = KNOWN_CASH_EQUIVALENT_TICKERS;
  const trades = extractTrades(rows, { fundingTickers });
  const statement = statementPoolEvents(rows, trades, extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers)), fundingTickers);
  const gainsMap = gains === null ? null : matchSellsToCapitalGains(trades.trades.filter(t => t.type === "Sell"), gains.rows);
  const inInterval = (order: PoolOrder) => compareOrder(order, after) > 0 && compareOrder(order, until) < 0;
  const found: PoolBarrier[] = [];
  let unproven: string | null = null;
  for (const event of statement.events) {
    if (event.ts === null || !inInterval(eventOrder(event.ref, event.ts))) continue;
    const digest = poolSourceDigest(statement.rows, event.ref);
    let code = PERMANENT_BARRIER_ROLES.get(event.role);
    if (code === undefined && event.role === "sweep" && bookedRefs.has(event.ref)) code = "usd_pool_sweep_booked";
    if (code === undefined && LOGGED_POOL_ROLES.has(event.role) && !committedRefs.has(event.ref)) {
      if (digest === null) code = "usd_pool_source_unbound";
      else if (bookedRefs.has(event.ref)) code = "usd_pool_prerequisite_unbooked";
      else if (event.role === "sell_in" && !gainsMap?.has(event.ref)) {
        const day = new Date(event.ts * 1000).toISOString().slice(0, 10);
        if (gains === null) unproven ??= "a USD sale kept in USD counts only with capital_gains_file";
        else if (gains.coverage === null || day < gains.coverage.from || day > gains.coverage.to) unproven ??= `capital_gains_file does not cover the sale of ${day}`;
        else code = "pool_sell_gains_unmatched";
      }
    }
    if (code !== undefined) found.push({ code, ref: event.ref, ts: event.ts, source_digest: digest });
  }
  const mixed = checkMixedSeconds(statement.events, after);
  if (mixed !== null && inInterval(eventOrder("", mixed))) found.push({ code: "usd_pool_ambiguous_order", ref: String(mixed), ts: mixed, source_digest: null });
  found.sort((a, b) => compareOrder(eventOrder(a.ref, a.ts), eventOrder(b.ref, b.ts)));
  return { barrier: found[0] ?? null, unproven };
}

/** Statement references that already have a live `LY:<ref>` or bare-reference journal. */
function bookedStatementRefs(rows: readonly AccountStatementRow[], journals: readonly Journal[]): Set<string> {
  const liveNumbers = new Set(journals.filter(j => j.is_deleted !== true).map(j => j.document_number));
  return new Set(rows.map(row => row.reference).filter(ref => liveNumbers.has(`LY:${ref}`) || liveNumbers.has(ref)));
}

/** Per-row text of a row waiting for the pool opening when the run carries the aggregated decision. */
const USD_POOL_OPENING_WAITING_MESSAGE = "Waits for the USD pool starting balance (one-time setup); see needs_decision.";

const USD_POOL_OPENING_AS_OF_RULE = "The day before the earliest USD pool row of this statement (a retained USD distribution, a USD sale kept in USD, a buy paid from USD held at Lightyear, or a USD→EUR conversion with no trade) that has no LY:<reference> or bare-reference journal yet. The opening stands at 23:59:59 of as_of, so that row and every later one are booked by these tools, and the pool rows already in the books are all before it. Rows outside this statement are not seen.";

/** The aggregated owner decision of a trades run whose USD pool rows wait for an approved opening. */
export interface UsdPoolOpeningDecision {
  code: "usd_pool_checkpoint_missing";
  title: "USD pool starting balance (one-time setup)";
  rows_waiting: number;
  earliest_waiting_date: string;
  /** {@link USD_POOL_OPENING_AS_OF_RULE}; null when the statement shows no unbooked pool row with a valid time. */
  suggested_as_of: string | null;
  suggested_as_of_rule: string;
  /** A statement row after suggested_as_of that refuses pool bookings even with the opening (its review code and day). */
  blocked_after_suggested_as_of?: { code: FxReviewCode; date: string };
  file_requirement: string;
  meaning: string;
  next_action: { tool: "book_lightyear_fx_revaluation"; args: { mode: "opening"; as_of?: string; broker_account: number; broker_dimension_id?: number; dry_run: true } };
}

function usdPoolOpeningDecision(
  rows: AccountStatementRow[],
  journals: readonly Journal[],
  waitingDates: readonly string[],
  broker: { account: number; dimensionId?: number },
): UsdPoolOpeningDecision {
  const booked = bookedStatementRefs(rows, journals);
  const pool = classifyLightyearStatementPool(rows, KNOWN_CASH_EQUIVALENT_TICKERS);
  let earliest: PoolOrder | null = null;
  for (const event of pool.events) {
    if (event.ts === null || !LOGGED_POOL_ROLES.has(event.role) || booked.has(event.ref)) continue;
    const order = eventOrder(event.ref, event.ts);
    if (earliest === null || compareOrder(order, earliest) < 0) earliest = order;
  }
  const dayOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
  const suggested = earliest === null ? null : dayOf(earliest.ts - 86400);
  const barrier = suggested === null
    ? null
    : firstPoolBarrier(rows, null, new Set(), booked, checkpointOrder("opening", suggested), { ts: Number.MAX_SAFE_INTEGER, rank: 1, ref: "" }).barrier;
  const count = waitingDates.length;
  return {
    code: "usd_pool_checkpoint_missing",
    title: "USD pool starting balance (one-time setup)",
    rows_waiting: count,
    earliest_waiting_date: [...waitingDates].sort()[0]!,
    suggested_as_of: suggested,
    suggested_as_of_rule: USD_POOL_OPENING_AS_OF_RULE,
    ...(barrier !== null ? { blocked_after_suggested_as_of: { code: barrier.code, date: dayOf(barrier.ts) } } : {}),
    file_requirement: "A Lightyear AccountStatement CSV from the account's first day through at least as_of (the replay starts from an empty USD position); afterwards book_lightyear_trades needs a statement that starts no later than the day after as_of and covers these rows.",
    meaning: `${count} USD row(s) are skipped because the USD held at Lightyear (cash + ICSUSSDP) has no approved starting balance. Setting it is a one-time step that books nothing: book_lightyear_fx_revaluation mode "opening" replays the statement to as_of, values that USD at the ECB rate and, after the owner approves it, stores it as the pool's start. Without it these rows stay skipped. Do not book them by hand: a pool row booked outside the pool cannot be logged later and blocks every later USD pool booking. After storing the opening, book retained USD distributions (fx_source "ecb"), then re-run this dry run.`,
    next_action: {
      tool: "book_lightyear_fx_revaluation",
      args: { mode: "opening", ...(suggested !== null ? { as_of: suggested } : {}), broker_account: broker.account, ...(broker.dimensionId !== undefined ? { broker_dimension_id: broker.dimensionId } : {}), dry_run: true },
    },
  };
}

/**
 * Opening replay rows: the cash delta is the statement's own cash rule
 * ({@link getStatementRowCashDelta}) — a USD→EUR conversion takes its gross,
 * fee included, out of the USD balance.
 */
function openingReplayRows(rows: readonly AccountStatementRow[]): OpeningReplayRow[] {
  return rows.map(row => ({
    ts: lightyearTimestampSeconds(row.date), row_index: row.row_index, type: row.type, ticker: row.ticker,
    ccy: row.ccy, quantity: row.quantity, price_per_share: row.price_per_share,
    cash_delta: getStatementRowCashDelta(row)?.amount ?? null,
  }));
}

/** The books' USD carrying value next to an opening valuation, or why it cannot be read. */
export type OpeningCarryingValue =
  | { books_carrying_value: number; carrying_value_difference: number; carrying_value_basis: { broker_balance_eur: number; lightyear_eur_cash: number } }
  | { carrying_value_unavailable: { reason: "journals_unreadable" | "unregistered_drafts" | "opening_balance_unattributed" | "eur_replay_unproven" | "other_currency_cash" | "posting_eur_amount_unverified"; message: string } };

/**
 * Books' USD carrying value at as_of = registered broker account/dimension balance at as_of minus the EUR
 * position Lightyear shows (EUR cash + BRICEKSP units at 1.00, replayed from the statement like the USD).
 * Difference = carrying value − target_eur. Shown, never booked or bound in the plan.
 */
async function openingCarryingValue(
  api: ApiContext,
  rows: readonly AccountStatementRow[],
  asOf: string,
  broker: { account: number; dimensionId?: number },
  targetEurCents: number,
): Promise<OpeningCarryingValue> {
  const unavailable = (reason: Extract<OpeningCarryingValue, { carrying_value_unavailable: unknown }>["carrying_value_unavailable"]["reason"], message: string): OpeningCarryingValue =>
    ({ carrying_value_unavailable: { reason, message } });
  const asOfTs = endOfDaySeconds(asOf);
  const replayRows = openingReplayRows(rows);
  const eur = replayUsdOpening(replayRows, asOfTs, KNOWN_CASH_EQUIVALENT_TICKERS, "EUR");
  if (!eur.ok) return unavailable("eur_replay_unproven", "The statement's EUR cash and BRICEKSP units cannot be replayed from an empty start (a negative balance, a fund row not priced at 1.00 or an amount finer than a cent).");
  const otherCash = new Map<string, number>();
  for (const row of replayRows) {
    const ccy = row.ccy.trim().toUpperCase();
    if (row.ts === null || row.ts > asOfTs || ccy === "EUR" || ccy === "USD" || row.cash_delta === null) continue;
    otherCash.set(ccy, (otherCash.get(ccy) ?? 0) + row.cash_delta);
  }
  const other = [...otherCash].filter(([, amount]) => Math.abs(amount) >= 0.005).map(([ccy]) => ccy);
  if (other.length > 0) return unavailable("other_currency_cash", `Lightyear holds ${other.join(", ")} cash at as_of, which the broker balance carries at an unknown EUR value.`);
  let journals: Journal[];
  try {
    journals = await api.journals.listAllWithPostings();
  } catch {
    return unavailable("journals_unreadable", "The journals could not be read; compare the broker balance by hand (compute_account_balance).");
  }
  let brokerCents = 0;
  try {
    const drafts = findUnregisteredDrafts(journals, broker.account, { dateTo: asOf, dimensionId: broker.dimensionId });
    if (drafts.journal_count > 0) return unavailable("unregistered_drafts", `${drafts.journal_count} unconfirmed journal(s) post to the broker account up to as_of (ids ${drafts.journal_ids.slice(0, 20).join(", ")}); confirm or delete them first.`);
    if (broker.dimensionId !== undefined && journals.some(j => isOpeningBalanceJournal(j) && j.registered && !j.is_deleted && j.effective_date <= asOf
      && (j.postings ?? []).some(p => !p.is_deleted && p.accounts_id === broker.account && p.accounts_dimensions_id == null && verifiedPostingEurAmount(p, j) !== 0))) {
      return unavailable("opening_balance_unattributed", "The API INITIAL opening balance posts to the broker account without a dimension, so the dimension's balance is incomplete.");
    }
    for (const posting of listAccountDimensionPostings(journals, broker.account, { dateTo: asOf, dimensionId: broker.dimensionId })) {
      if (broker.dimensionId !== undefined && posting.accounts_dimensions_id !== broker.dimensionId) continue;
      brokerCents += Math.round(posting.amount * 100) * (posting.type === "D" ? 1 : -1);
    }
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("posting_eur_amount_unverified:"))) throw error;
    return unavailable("posting_eur_amount_unverified", "Verify the EUR value of broker postings before comparing the opening balance.");
  }
  const eurCents = eur.value.cash_cents + eur.value.fund_units_cents;
  const carrying = brokerCents - eurCents;
  return {
    books_carrying_value: carrying / 100,
    carrying_value_difference: (carrying - targetEurCents) / 100,
    carrying_value_basis: { broker_balance_eur: brokerCents / 100, lightyear_eur_cash: eurCents / 100 },
  };
}

export { openingReplayRows as openingReplayRowsForTesting, getStatementRowCashDelta as statementRowCashDeltaForTesting };

function revaluationDocKey(lightyearAccount: string, asOf: string): DocKey {
  return { ns: "LY-FX", id: `${lightyearAccount}:USD:${asOf}` };
}

function nextDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

interface FxRevaluationCommand {
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  auditSummary: string;
}

type FxRevaluationEvaluation =
  | { kind: "review"; code: FxReviewCode; detail?: string }
  | { kind: "already_booked"; checkpoint: UsdPoolCheckpoint }
  | { kind: "opening"; checkpoint: UsdPoolCheckpoint; replay: OpeningReplaySummary; supersedes: string | null; barrier: PoolBarrier | null }
  | { kind: "checkpoint_only"; checkpoint: UsdPoolCheckpoint; carrying_eur_cents: number; snapshot_digest: string }
  | { kind: "journal"; checkpoint: UsdPoolCheckpoint; carrying_eur_cents: number; snapshot_digest: string; command: FxRevaluationCommand; event: PendingPoolEvent };

export type LightyearFxRevaluationStatus =
  | "would_store_opening" | "opening_stored"
  | "would_create" | "created" | "not_created"
  | "would_record_checkpoint" | "checkpoint_recorded"
  | "already_booked" | "review";

export type LightyearFxRevaluationPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  operation: "opening" | "revalue";
  status: LightyearFxRevaluationStatus;
  as_of: string;
  pool: { lightyear_account: string; broker_account: number; broker_dimension_id: number | null } | null;
  usd_amount?: number;
  carrying_eur?: number;
  target_eur?: number;
  fx_amount?: number;
  ecb?: { rate: string; rate_date: string; requested_date: string; fx_rate_text: string };
  document_number?: string;
  journal_id?: number;
  postings?: LyPosting[];
  replay?: OpeningReplaySummary;
  /** Opening dry run: the books' USD carrying value and its difference to target_eur (shown, not booked). */
  books_carrying_value?: number;
  carrying_value_difference?: number;
  carrying_value_basis?: { broker_balance_eur: number; lightyear_eur_cash: number };
  carrying_value_unavailable?: { reason: string; message: string };
  review_reason?: { code: FxReviewCode; message: string; detail?: string };
  usd_pool_notes?: string[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

/** Fingerprint view of an evaluation: everything but write times. */
function evaluationFingerprintView(evaluation: FxRevaluationEvaluation): unknown {
  const checkpoint = "checkpoint" in evaluation ? { ...evaluation.checkpoint, recorded_at: "" } : null;
  return {
    kind: evaluation.kind,
    checkpoint,
    ...(evaluation.kind === "review" ? { code: evaluation.code, detail: evaluation.detail ?? null } : {}),
    ...(evaluation.kind === "journal" ? { postings: evaluation.command.postings, title: evaluation.command.title } : {}),
    ...(evaluation.kind === "opening" ? { replay: evaluation.replay, supersedes: evaluation.supersedes, barrier: evaluation.barrier } : {}),
    ...("snapshot_digest" in evaluation ? { snapshot_digest: evaluation.snapshot_digest } : {}),
  };
}

/**
 * The statement's distributions; with fx_source=ecb pass 1 collects the rate keys, pass 2 values the rows
 * (execute passes the plan's frozen outcomes and never fetches).
 */
export async function extractLightyearDistributions(
  rows: AccountStatementRow[], fxSource: LightyearFxSource, ecb: EcbRateDeps | undefined, frozen?: FrozenFxOutcomes,
): Promise<{ distributions: LightyearDistribution[]; warnings: string[]; fxOutcomes: FrozenFxOutcomes }> {
  const reserved = tradeReservedConversionRefsWithFunding(rows, KNOWN_CASH_EQUIVALENT_TICKERS);
  let fxOutcomes: FrozenFxOutcomes = {};
  if (fxSource === "ecb") {
    fxOutcomes = frozen ?? await resolveFrozenFxOutcomes(extractDistributions(rows, reserved, { fxSource }).ecbKeys, ecb);
  }
  const extraction = extractDistributions(rows, reserved, fxSource === "ecb" ? { fxSource, fxOutcomes } : {});
  return { distributions: extraction.distributions, warnings: extraction.warnings, fxOutcomes };
}

/** Inputs of one distributions run after the statement is read (shared by book_lightyear_distributions and the Q5 rebuild). */
export interface LightyearDistributionsPlanInput {
  api: ApiContext;
  store: UsdPoolStore;
  poolKey: PoolKey | null;
  rows: AccountStatementRow[];
  distributions: LightyearDistribution[];
  warnings: string[];
  inLock: boolean;
  /** The chart, for the legacy-booking check. */
  chart: Account[];
  accounts: {
    broker_account: number; broker_dimension_id?: number; income_account: number; interest_account: number;
    fund_distribution_account: number; reward_account: number; tax_account?: number; fee_account: number;
  };
}

/** The distributions projection of one run: existing-journal checks, USD-pool routing, legacy candidates, journals. */
export async function planLightyearDistributions(input: LightyearDistributionsPlanInput): Promise<{ projection: DistributionsProjection; guard: BookingGuard }> {
  const { api, rows, accounts } = input;
  const guard = await BookingGuard.load(api);
  const existing = resolveExistingRefs(guard.journals, input.distributions.map(d => ({ reference: d.reference, date: d.date })));
  // Already-booked references are duplicates: they never route into the pool.
  const unbooked = input.distributions.filter(d => !existing.refs.has(d.reference));
  const pool = await routeDistributionPool({ api, store: input.store, key: input.poolKey, rows, distributions: unbooked, inLock: input.inLock });
  const routedByIndex = new Map(pool.distributions.map(d => [d.row_index, d]));
  const distributions = input.distributions.map(d => routedByIndex.get(d.row_index) ?? d);
  const conflictedRefs = findConflictedDistributionReferences(distributions);
  const dayIndex = indexJournalsByDay(guard.journals);
  const ownRefCandidates = findDistributionOwnRefMismatches(dayIndex, distributions, existing, conflictedRefs);
  const legacy = await findLegacyDistributionCandidates(
    api, dayIndex, distributions, existing, conflictedRefs, ownRefCandidates, input.chart, accounts.broker_account, accounts.broker_dimension_id,
  );
  const projection = computeDistributionsProjection({
    distributions, existing, conflictedRefs,
    legacyCandidates: legacy.candidates, ownRefCandidates, legacyCheckIncomplete: legacy.incomplete, seedWarnings: input.warnings,
    ...accounts, poolEvents: pool.poolEvents,
  });
  return { projection, guard };
}

/** Inputs of one trades run after its files are read (shared by book_lightyear_trades and the Q5 rebuild). */
export interface LightyearTradesPlanInput {
  api: ApiContext;
  store: UsdPoolStore;
  rows: AccountStatementRow[];
  /** Parsed capital-gains rows; null without a gains file. */
  gainsRows: CapitalGainsRow[] | null;
  skipSet: ReadonlySet<string>;
  fundingTickers: ReadonlySet<string>;
  poolKey: PoolKey | null;
  period: { from: string; to: string } | null;
  /** Execute: the plan's frozen ECB outcomes (never refetched). */
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  inLock: boolean;
  accounts: {
    investment_account: number; investment_dimension_id?: number; broker_account: number; broker_dimension_id?: number;
    gainAccount: number; lossAccount: number; feeAccount: number; fxAccount: number;
  };
}

/** The trades projection of one run: existing-journal checks, FIFO match, USD-pool valuation, journals. */
export async function planLightyearTrades(input: LightyearTradesPlanInput): Promise<{ projection: TradesProjection; fxOutcomes: FrozenFxOutcomes }> {
  const { api, rows, skipSet, fundingTickers, gainsRows, frozen } = input;
  const extraction = extractTrades(rows, { fundingTickers });
  const trades = extraction.trades.filter(t => !skipSet.has(t.ticker));
  const gainsWarnings: string[] = [];
  const guard = await BookingGuard.load(api);
  // USD→EUR conversions no trade or distribution claims relieve the pool (plan Q4).
  const statementConversions = extractPoolConversions(rows, extraction, fundingTickers);
  const existing = resolveExistingRefs(guard.journals, [
    ...trades.map(t => ({ reference: t.reference, date: t.date })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date })),
  ]);
  const existingRefs = existing.refs;
  const gainsMap = gainsRows === null ? new Map<string, CapitalGainsRow>() : matchSellsToCapitalGains(trades.filter(t => t.type === "Sell"), gainsRows, gainsWarnings, existingRefs);
  const journalsByDay = indexJournalsByDay(guard.journals);
  const ownRefCandidates = findOwnRefDateMismatches(
    journalsByDay, trades, t => t.reference, t => !existingRefs.has(t.reference), existing.journalIds,
  );
  const conversions = statementConversions.filter(c => !existingRefs.has(c.reference));
  const conversionDateMismatches = findOwnRefDateMismatches(
    journalsByDay, conversions, c => c.reference, () => true, existing.journalIds,
  );
  for (const [reference, ids] of conversionDateMismatches) ownRefCandidates.set(reference, ids);
  const heldConversions = new Map<string, FxReviewCode>([...conversionDateMismatches.keys()].map(reference => [reference, "reference_journal_date_mismatch"]));
  // FX warnings matter only for rows this run can still book: drop the
  // ones for skipped tickers and already-booked references, and count them.
  const suppressedWarnings = { already_booked: 0, skipped_ticker: 0 };
  // Value the USD-pool trades still to book (ECB rates frozen at the dry run, pool projection).
  const readiness = poolCommandReadiness(trades, existingRefs, ownRefCandidates, gainsMap);
  const poolTrades = readiness.pool;
  const fxOutcomes = frozen ?? (poolTrades.length > 0
    ? await resolveFrozenFxOutcomes(new Set(poolTrades.map(t => fxOutcomeKey("USD", t.date))), input.ecb)
    : {});
  await valuePoolTrades({
    api, store: input.store, key: input.poolKey, rows, extraction, pool: poolTrades, fundingTickers, fxOutcomes, inLock: input.inLock, held: readiness.held,
    period: input.period, conversions, heldConversions,
  });
  // Rows waiting for the pool opening get one aggregated decision; their per-row text points to it (code kept).
  const isWaiting = (reason: FxReviewReason | null) => reason?.code === "usd_pool_checkpoint_missing";
  const waitingTrades = poolTrades.filter(t => isWaiting(t.fx_review_reason) && readiness.held.get(t.reference) !== "reference_conflict" && readiness.held.get(t.reference) !== "reference_journal_date_mismatch");
  const waitingConversions = conversions.filter(c => isWaiting(c.review_reason) && !ownRefCandidates.has(c.reference));
  const waitingDates = [...waitingTrades.map(t => t.date), ...waitingConversions.map(c => c.date)];
  const usdPoolOpening = waitingDates.length > 0
    ? usdPoolOpeningDecision(rows, guard.journals, waitingDates, { account: input.accounts.broker_account, dimensionId: input.accounts.broker_dimension_id })
    : undefined;
  if (usdPoolOpening) {
    const waiting: FxReviewReason = { code: "usd_pool_checkpoint_missing", message: USD_POOL_OPENING_WAITING_MESSAGE };
    for (const trade of waitingTrades) trade.fx_review_reason = waiting;
    for (const conversion of waitingConversions) conversion.review_reason = waiting;
  }
  const poolRefs = new Set(poolTrades.map(t => t.reference));
  const relevantFxWarnings = extraction.warnings.filter(warning => {
    if (skipSet.has(warning.ticker)) { suppressedWarnings.skipped_ticker += 1; return false; }
    if (existingRefs.has(warning.reference)) { suppressedWarnings.already_booked += 1; return false; }
    return !poolRefs.has(warning.reference);
  });
  for (const trade of poolTrades) {
    // A held conflict / date-mismatch row gets its warning from the projection itself.
    const heldCode = readiness.held.get(trade.reference);
    if (trade.fx_review_reason !== null && heldCode !== "reference_conflict" && heldCode !== "reference_journal_date_mismatch") relevantFxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason, trade.conversion_ref ?? undefined) });
  }
  const projection = computeTradesProjection({
    trades, gainsMap, existingRefs, ownRefCandidates,
    seedWarnings: [...relevantFxWarnings.map(warning => warning.text), ...gainsWarnings],
    gainsRows,
    ...input.accounts, poolKey: input.poolKey, conversions,
  });
  projection.suppressedWarnings = suppressedWarnings;
  if (usdPoolOpening) projection.usdPoolOpening = usdPoolOpening;
  const poolRows = toPoolStatementRows(rows);
  for (const command of projection.commands) if (command.poolEvent) command.poolEvent = withPoolSource(command.poolEvent, poolRows);
  return { projection, fxOutcomes };
}

export function registerLightyearTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  deps: LightyearToolDeps = {},
): void {
  const usdPoolStore = deps.usdPoolStore ?? defaultUsdPoolStore;
  assertRuntimeSafetyContext(runtimeSafetyContext);

  registerTool(server, "parse_lightyear_statement",
    "Parse a Lightyear account statement CSV. Returns summary by default; set include_rows=true for trade/distribution details.",
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      date_from: z.string().optional().describe("Only include entries from this date (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Only include entries up to this date (YYYY-MM-DD)"),
      include_rows: z.boolean().optional().describe("Include individual trade/distribution rows (default false — summary only)"),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Account Statement" },
    async ({ file_path, file_ref, date_from, date_to, include_rows }) => {
      const csv = await readCsvFile(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext);
      let rows = parseAccountStatement(csv);

      // Apply date filters
      if (date_from || date_to) {
        rows = rows.filter(r => {
          const d = parseLightyearDate(r.date);
          if (date_from && d < date_from) return false;
          if (date_to && d > date_to) return false;
          return true;
        });
      }
      const tradeReservedConversionRefs = tradeReservedConversionRefsWithFunding(rows, KNOWN_CASH_EQUIVALENT_TICKERS);
      const extractedTrades = extractTrades(rows, { fundingTickers: KNOWN_CASH_EQUIVALENT_TICKERS });
      const trades = extractedTrades.trades;
      const fxWarnings = extractedTrades.warnings.map(warning => warning.text);
      const distributionExtraction = extractDistributions(rows, tradeReservedConversionRefs);
      const distributions = distributionExtraction.distributions;
      const bookableTrades = trades.filter(t => !t.cash_equivalent);
      const cashEquivalentTrades = trades.filter(t => t.cash_equivalent);

      // Summarize deposits/withdrawals
      const deposits = rows.filter(r => r.type === "Deposit");
      const withdrawals = rows.filter(r => r.type === "Withdrawal");

      // Find rows not handled by any extraction
      const handledRowIndexes = new Set<number>([
        ...bookableTrades.map(t => t.row_index),
        ...bookableTrades.flatMap(t => t.conversion_row_indexes),
        ...distributions.map(d => d.row_index),
        ...rows.filter(row => row.type === "Conversion" && distributionExtraction.consumedConversionRefs.has(row.reference)).map(row => row.row_index),
        ...deposits.map(r => r.row_index),
        ...withdrawals.map(r => r.row_index),
      ]);

      const ignoredRowIndexes = new Set<number>([
        ...cashEquivalentTrades.map(t => t.row_index),
        ...cashEquivalentTrades.flatMap(t => t.conversion_row_indexes),
      ]);

      // When cash-equivalent trades are intentionally excluded from booking, their
      // internal sweep activity should not trigger a false reconciliation error.
      const cashReconciliation = reconcileHandledStatementCash(rows, handledRowIndexes, ignoredRowIndexes);
      const unhandled = rows.filter(r => !handledRowIndexes.has(r.row_index) && !ignoredRowIndexes.has(r.row_index));
      const unhandledSuggestions = unhandled.map(r => {
        let suggestion = "Review manually";
        if (r.type === "Conversion") suggestion = "Unpaired FX conversion — likely matches a reward, deposit, withdrawal, or manual trade. Review before booking so broker cash stays reconciled; book FX gain/loss if material.";
        else if (r.type === "Reward") suggestion = `Platform reward — book via book_lightyear_distributions (defaults to ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT} Muud finantstulud).`;
        else if (r.type === "Interest") suggestion = "Interest income — book via book_lightyear_distributions.";
        else if (r.type === "Dividend" || r.type === "Distribution") suggestion = "Distribution — book via book_lightyear_distributions.";
        else if (r.type === "Buy" || r.type === "Sell") suggestion = `${r.type} of ${r.ticker} — missing FX pairing or unsupported trade flow. Check if intentional.`;
        return {
          date: parseLightyearDate(r.date),
          // Security: `reference` is the free-form CSV column an attacker can
          // control (parseCSV honours quoted embedded newlines), so it is
          // sandbox-wrapped before it reaches MCP output — same treatment as the
          // sibling parse_lightyear_capital_gains `name`. ticker/ccy are
          // structurally bounded tokens and are left raw.
          reference: wrapUntrustedOcr(r.reference),
          type: r.type,
          ticker: r.ticker || undefined,
          ccy: r.ccy,
          gross_amount: r.gross_amount,
          fee: r.fee,
          suggestion,
        };
      });

      // Check for unmatched FX trades
      const unmatchedFx = bookableTrades.filter(t => t.ccy !== "EUR" && t.eur_amount === 0);

      // Group trades by ticker
      const byTicker = new Map<string, InvestmentTrade[]>();
      for (const t of bookableTrades) {
        const list = byTicker.get(t.ticker) ?? [];
        list.push(t);
        byTicker.set(t.ticker, list);
      }
      const skippedCashEquivalentByTicker = new Map<string, InvestmentTrade[]>();
      for (const t of cashEquivalentTrades) {
        const list = skippedCashEquivalentByTicker.get(t.ticker) ?? [];
        list.push(t);
        skippedCashEquivalentByTicker.set(t.ticker, list);
      }

      const tradeFeesInEur = new Map<InvestmentTrade, number | null>();
      const unresolvedTradeFeeWarnings: string[] = [];
      for (const trade of bookableTrades) {
        const convertedFee = tradeFeeInEur(trade);
        tradeFeesInEur.set(trade, convertedFee);
        if (convertedFee === null && trade.fx_review_reason === null) {
          unresolvedTradeFeeWarnings.push(fxReviewWarning(
            trade.reference,
            fxReason("trade_fee_unresolved"),
            trade.conversion_ref ?? undefined,
          ));
        }
      }

      const summary: Record<string, { buys: number; sells: number; total_invested_eur: number; total_sold_eur: number }> = {};
      for (const [ticker, tickerTrades] of byTicker) {
        const buys = tickerTrades.filter(t => t.type === "Buy");
        const sells = tickerTrades.filter(t => t.type === "Sell");
        summary[ticker] = {
          buys: buys.length,
          sells: sells.length,
          // Same basis as the ledger's investment debit and the portfolio summary:
          // the share consideration, with the trade fee taken back out of
          // `eur_amount` rather than added to it. An unresolved fee leaves the
          // figure fee-inclusive, which is the conservative direction and is
          // already flagged by `trade_fee_unresolved`.
          total_invested_eur: roundMoney(buys.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            return s + t.eur_amount - (convertedFee === null || convertedFee === undefined ? 0 : convertedFee);
          }, 0)),
          // Sells are stated on the same fee-exclusive consideration basis as the
          // buys above and as `lightyear_portfolio_summary`. `eur_amount` is not
          // one quantity across currencies: for a EUR sell it is the gross, which
          // IS the consideration, but for an FX sell it is the euros that arrived,
          // already net of both the trade fee and the FX fee — so both are added
          // back. Summing raw `eur_amount` here left this field on the old basis
          // while its three siblings moved, making the two tools disagree.
          total_sold_eur: roundMoney(sells.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            const tradeFee = convertedFee === null || convertedFee === undefined ? 0 : convertedFee;
            return s + (normalizedCurrency(t.ccy) === "EUR"
              ? t.eur_amount
              : t.eur_amount + t.fx_fee_eur + tradeFee);
          }, 0)),
        };
      }
      const skippedCashEquivalentSummary: Record<string, { buys: number; sells: number }> = {};
      for (const [ticker, tickerTrades] of skippedCashEquivalentByTicker) {
        skippedCashEquivalentSummary[ticker] = {
          buys: tickerTrades.filter(t => t.type === "Buy").length,
          sells: tickerTrades.filter(t => t.type === "Sell").length,
        };
      }

      const warnings: string[] = [...fxWarnings, ...unresolvedTradeFeeWarnings, ...distributionExtraction.warnings];
      if (unmatchedFx.length > 0) {
        warnings.push(
          `${unmatchedFx.length} foreign currency trade(s) could not be matched to FX conversion entries: ` +
          unmatchedFx.map(t => `${wrapUntrustedOcr(t.reference) ?? ""} (${t.ticker} ${t.ccy})`).join(", ")
        );
      }
      const cashOverflowEntries = Object.entries(cashReconciliation.overflow_by_currency ?? {});
      if (cashOverflowEntries.length > 0) {
        warnings.push(
          `Statement cash reconciliation overflowed while accumulating: ` +
          cashOverflowEntries
            .map(([currency, states]) => `${currency} (${states.join(", ")})`)
            .join("; ") +
          `. Reconciliation is not balanced; review the statement manually.`
        );
      } else if (!cashReconciliation.is_balanced) {
        warnings.push(
          `Statement cash reconciliation is not balanced. Unhandled cash impact remains in: ` +
          Object.entries(cashReconciliation.gap_by_currency)
            .map(([currency, amount]) => `${currency} ${amount}`)
            .join(", ")
        );
      }

      const summaryJson = {
        total_rows: rows.length,
        ...(date_from && { date_from }),
        ...(date_to && { date_to }),
        trades: { count: bookableTrades.length, by_ticker: summary },
        ...(cashEquivalentTrades.length > 0 && {
          cash_equivalent_skipped: {
            count: cashEquivalentTrades.length,
            by_ticker: skippedCashEquivalentSummary,
            note: "Cash-equivalent buy/sell rows are intentionally excluded from booking and cash reconciliation by default.",
          },
        }),
        distributions: {
          count: distributions.length,
          bookable_count: distributions.filter(isBookableDistribution).length,
          review_count: distributions.filter(distribution => !isBookableDistribution(distribution)).length,
          total_eur: sumBookableDistributionGrossEur(distributions),
        },
        deposits: {
          count: deposits.length,
          total_eur: roundMoney(deposits.reduce((s, r) => s + r.gross_amount, 0)),
        },
        withdrawals: {
          count: withdrawals.length,
          total_eur: roundMoney(withdrawals.reduce((s, r) => s + Math.abs(r.gross_amount), 0)),
        },
        cash_reconciliation: cashReconciliation,
        ...(unhandledSuggestions.length > 0 && {
          unhandled: {
            count: unhandledSuggestions.length,
            rows: unhandledSuggestions,
          },
        }),
        ...((
          !cashReconciliation.is_balanced ||
          unhandledSuggestions.length > 0 ||
          trades.some(trade => trade.fx_review_reason !== null) ||
          unresolvedTradeFeeWarnings.length > 0 ||
          distributions.some(distribution => distribution.fx_review_reason !== null)
        ) && {
          needs_review: true,
        }),
        ...(warnings.length > 0 && { warnings }),
      };

      if (!include_rows) {
        return {
          content: [{
            type: "text",
            text: toMcpJson({
              ...summaryJson,
              note: "Summary only. Use include_rows=true for individual trade details, or date_from/date_to to narrow the range.",
            }),
          }],
        };
      }

      // Compact markdown tables for LLM-friendly output
      const tradesTable = bookableTrades.length > 0
        ? `## Trades (${bookableTrades.length})\n\n| Date | Ref | Ticker | Type | Qty | CCY | EUR | Fee |\n|------|-----|--------|------|-----|-----|-----|-----|\n${bookableTrades.map(t => `| ${t.date} | ${wrapUntrustedOcr(t.reference) ?? ""} | ${t.ticker} | ${t.type} | ${t.quantity} | ${t.ccy} | ${t.eur_amount.toFixed(2)} | ${t.fee_eur.toFixed(2)} |`).join("\n")}`
        : "";

      const eurCell = (value: number | null): string => value === null ? "—" : value.toFixed(2);
      const distRows = distributions.map(d => {
        const status = isBookableDistribution(d) ? "bookable" : `manual_review:${d.fx_review_reason!.code}`;
        const fx = d.currency === "EUR"
          ? "source_eur"
          : d.fx_provenance?.source === "statement_conversion"
            ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} via ${wrapUntrustedOcr(d.fx_provenance.conversion_reference) ?? ""}`
            : d.fx_provenance?.source === "ecb"
              ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} ECB ${d.fx_provenance.rate_date}`
              : "—";
        return `| ${d.date} | ${wrapUntrustedOcr(d.reference) ?? ""} | ${d.ticker || "—"} | ${d.currency} | ${d.gross_amount.toFixed(2)} | ${d.tax_amount.toFixed(2)} | ${d.fee.toFixed(2)} | ${d.net_amount.toFixed(2)} | ${eurCell(d.gross_eur)} | ${eurCell(d.tax_eur)} | ${eurCell(d.fee_eur)} | ${eurCell(d.net_eur)} | ${status} | ${fx} |`;
      });
      const distTable = distributions.length > 0
        ? `## Distributions (${distributions.length})\n\n| Date | Ref | Ticker | CCY | Gross CCY | Tax CCY | Fee CCY | Net CCY | Gross EUR | Tax EUR | Fee EUR | Net EUR | Status | FX |\n|------|-----|--------|-----|-----------|---------|---------|---------|-----------|---------|---------|---------|--------|----|\n${distRows.join("\n")}`
        : "";

      const parts = [
        "```json\n" + JSON.stringify(summaryJson, null, 2) + "\n```",
        tradesTable,
        distTable,
      ].filter(Boolean);

      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
      };
    }
  );

  registerTool(server, "parse_lightyear_capital_gains",
    "Parse a Lightyear Capital Gains Statement CSV (FIFO method). " +
    "Shows cost basis, proceeds, and realized capital gains per sale.",
    {
      file_path: z.string().optional().describe("CapitalGainsStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference."),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Capital Gains" },
    async ({ file_path, file_ref }) => {
      const csv = await readCsvFile(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext);
      const gains = parseCapitalGains(csv);

      const totalGains = gains.reduce((s, g) => s + g.capital_gains_eur, 0);
      const totalProceeds = gains.reduce((s, g) => s + g.proceeds_eur, 0);
      const totalCostBasis = gains.reduce((s, g) => s + g.cost_basis_eur, 0);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            sales: gains.map(g => ({
              date: parseLightyearDate(g.date),
              ticker: g.ticker,
              // Security `name` is the main free-text CSV field; ticker/isin/
              // country are structurally bounded tokens and do not meaningfully
              // expand prompt-injection surface.
              name: sandboxExternalText(g.name),
              isin: g.isin,
              country: g.country,
              quantity: g.quantity,
              cost_basis_eur: roundMoney(g.cost_basis_eur),
              proceeds_eur: roundMoney(g.proceeds_eur),
              capital_gains_eur: roundMoney(g.capital_gains_eur),
              fees_eur: g.fees_eur,
            })),
            totals: {
              cost_basis_eur: roundMoney(totalCostBasis),
              proceeds_eur: roundMoney(totalProceeds),
              capital_gains_eur: roundMoney(totalGains),
              fees_eur: roundMoney(gains.reduce((s, g) => s + g.fees_eur, 0)),
            },
            note: "Capital gains calculated using FIFO method.",
          }),
        }],
      };
    }
  );

  registerTool(server, "book_lightyear_trades",
    "Book Lightyear stock Buy/Sell trades. DRY RUN by default. For sells, capital_gains_file is required for FIFO cost basis and recognized gain/loss. A USD trade with no 1:1 conversion goes through the USD pool (the USD held at Lightyear): a sell kept in USD is valued at the ECB rate and matched to its capital-gains row by exact date and time; a buy paid partly (at most one EUR→USD conversion up to 60 s before it) or fully from the pool is valued at the dealt rate for the converted part and the ECB rate for the pool part, relieves the pool at average carrying value and books the difference on fx_account. A USD→EUR conversion with no trade relieves the pool too: the conversion fee goes to fee_account, the difference between the relief and the EUR received plus fee to fx_account; with no fee and no difference it is recorded in the pool without a journal (status would_record / recorded). USD rows waiting for the pool's opening (usd_pool_checkpoint_missing) are summed up in one needs_decision with suggested_as_of: set the opening with book_lightyear_fx_revaluation, never book those rows by hand.",
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      capital_gains_file: z.string().optional().describe("Absolute path to Lightyear CapitalGainsStatement CSV (required for sell entries)"),
      capital_gains_file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference; exclusive with capital_gains_file."),
      investment_account: z.number().describe("Investment/securities account (e.g. 1550 Finantsinvesteeringud)"),
      investment_dimension_id: z.number().optional().describe("Dimension ID for investment account (accounts_dimensions_id)"),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      gain_loss_account: z.number().optional().describe("Realized gain account, credited on a sell gain (default: auto-detect 'Tulu aktsiatelt ja osadelt', standard 8330)"),
      loss_account: z.number().optional().describe("Realized loss account, debited on a sell loss (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335)"),
      fee_account: z.number().optional().describe("Account for EXPENSED trade fees — every Buy and Sell fee, both the platform fee and the FX-conversion fee (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335). No fee is capitalized into the investment cost: Lightyear's FIFO cost basis is fee-exclusive, and RTJ 3 expenses transaction costs on assets held at fair value through profit or loss."),
      skip_tickers: z.string().optional().describe("Comma-separated tickers to skip (default: BRICEKSP, ICSUSSDP). Pass \"none\" to disable; the empty string is treated as the default."),
      fx_account: z.number().optional().describe("Realised FX gain/loss account for buys paid from the USD cash fund (default: auto-detect 'Kasum/kahjum valuutakursi muutustest', standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. CHZELUU) for the USD pool when the statement's file name does not carry it."),
      dry_run: z.boolean().optional().describe("Preview without creating entries (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Trades" },
    async ({ file_path, file_ref, capital_gains_file, capital_gains_file_ref, investment_account, investment_dimension_id, broker_account, broker_dimension_id, gain_loss_account, loss_account, fee_account, skip_tickers, fx_account, lightyear_account, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const skipInput = skip_tickers?.trim() || [...KNOWN_CASH_EQUIVALENT_TICKERS].join(",");
      const skipSet = skipInput.toLowerCase() === "none"
        ? new Set<string>()
        : new Set(skipInput.split(",").map(t => t.trim()).filter(Boolean));

      const statementSource = fileInputSource(file_path, file_ref);
      const hasGainsFile = Boolean(capital_gains_file || capital_gains_file_ref);
      const gainsSource = hasGainsFile ? fileInputSource(capital_gains_file, capital_gains_file_ref) : null;
      const normalizedArgs = stripUndefinedDeep({
        investment_account,
        investment_dimension_id,
        broker_account,
        broker_dimension_id,
        gain_loss_account,
        loss_account,
        fee_account,
        skip_tickers: [...skipSet].sort().join(","),
        has_capital_gains_file: hasGainsFile,
        fx_account,
        lightyear_account: lightyear_account?.toUpperCase(),
      }) as PlanRecord;
      const fundingTickers = lightyearFundingTickers(skipSet);

      // Resolve and validate accounts up front — the same gate on both paths.
      const accounts = await api.readonly.getAccounts();
      const gainAccount = resolveSecuritiesIncomeAccount(accounts, gain_loss_account);
      const lossAccount = resolveSecuritiesExpenseAccount(accounts, loss_account);
      const feeAccount = resolveSecuritiesExpenseAccount(accounts, fee_account);
      const fxAccount = resolveFxAccount(accounts, fx_account);
      const accountErrors = validateAccounts(accounts, [
        { id: investment_account, label: "Investment account", rejectEquity: true },
        { id: broker_account, label: "Broker account", rejectEquity: true },
        { id: feeAccount, label: "Fee account", rejectEquity: true },
        { id: gainAccount, label: "Gain account", rejectEquity: true },
        { id: lossAccount, label: "Loss account", rejectEquity: true },
      ]);
      if (accountErrors.length > 0) {
        return toolError({
          error: "Account validation failed",
          details: accountErrors,
          hint: "Use list_accounts to find correct account numbers.",
        });
      }

      const buildTradesProjection = async (bindings: readonly unknown[] = [], frozen?: FrozenFxOutcomes, inLock = false): Promise<{
        projection: TradesProjection;
        sourceIdentities: PlanRecord[];
        sourceSnapshots: FileInputSnapshot[];
        sourcePaths: PlanData[];
        fxOutcomes: FrozenFxOutcomes;
        poolKey: PoolKey | null;
      } | { error: ReturnType<typeof toolError> }> => {
        const statementSnapshot = await readCsvSnapshot(statementSource, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, bindings[0]);
        const sourcePaths: PlanData[] = [planBoundFileReference(statementSource, statementSnapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement)];
        const rows = parseAccountStatement(statementSnapshot.text());
        const sourceSnapshots: FileInputSnapshot[] = [statementSnapshot];
        let gainsRows: CapitalGainsRow[] | null = null;
        if (gainsSource) {
          const gainsSnapshot = await readCsvSnapshot(gainsSource, FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext, bindings[1]);
          sourcePaths.push(planBoundFileReference(gainsSource, gainsSnapshot, FILE_REFERENCE_OPERATIONS.lightyearGains));
          gainsRows = parseCapitalGains(gainsSnapshot.text());
          sourceSnapshots.push(gainsSnapshot);
        }
        const keyResolution = resolveLightyearPoolKey(api, statementSnapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) {
          return { error: toolError({ error: keyResolution.error, category: "invalid_arguments", retry: "never", mutation_occurred: false }) };
        }
        const { projection, fxOutcomes } = await planLightyearTrades({
          api, store: usdPoolStore, rows, gainsRows, skipSet, fundingTickers, poolKey: keyResolution.key,
          period: statementPeriodFromFileName(statementSnapshot.canonicalPath() ?? file_path), frozen, ecb: deps.ecb, inLock,
          accounts: { investment_account, investment_dimension_id, broker_account, broker_dimension_id, gainAccount, lossAccount, feeAccount, fxAccount },
        });
        return { projection, sourceIdentities: sourceSnapshots.map(sourceIdentityRecord), sourceSnapshots, sourcePaths, fxOutcomes, poolKey: keyResolution.key };
      };

      const fxAccountErrors = (projection: TradesProjection): string[] =>
        projection.commands.some(command => command.pool !== undefined)
          ? validateAccounts(accounts, [{ id: fxAccount, label: "FX account", rejectEquity: true }])
          : [];

      if (isDryRun) {
        const built = await buildTradesProjection();
        if ("error" in built) return built.error;
        const { projection, sourceIdentities, sourcePaths } = built;
        const postingErrors = [...fxAccountErrors(projection), ...await validateProjectedPostings(api, accounts, projection.commands)];
        if (postingErrors.length > 0) return toolError({ error: "Account validation failed", details: postingErrors });
        const logsPool = projection.commands.some(command => command.poolEvent !== undefined);
        const planHandleIssued = runtimeSafetyContext.planStore.issue(
          LIGHTYEAR_TRADES_PLAN_DOMAIN,
          buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities,
            privateExtras: {
              source_paths: sourcePaths,
              ...(Object.keys(built.fxOutcomes).length > 0 ? { fx_outcomes: built.fxOutcomes as unknown as PlanData } : {}),
              ...(logsPool && built.poolKey !== null ? { usd_pool: { pool_key: built.poolKey as unknown as PlanData } } : {}),
            },
            liveSnapshot: { accounts: projection.accounts },
            reviewCommands: tradesReviewCommands(projection),
            fingerprint: tradesFingerprint(projection, normalizedArgs),
            counts: {
              total_trades: projection.totalTrades,
              new_entries: projection.newEntries,
              would_create: projection.commands.length,
              duplicates_skipped: projection.duplicates.length,
            },
            totals: { command_count: projection.commands.length },
            exclusions: projection.duplicates.map(d => stripUndefinedDeep({ reference: d.reference, ticker: d.ticker, date: d.date })),
            reviews: projection.planned
              .filter((row): row is { kind: "result"; row: TradeResultRow } => row.kind === "result")
              .map(row => stripUndefinedDeep({ reference: row.row.reference, ticker: row.row.ticker, status: row.row.status, skip_reason: row.row.skip_reason })),
          }),
        );
        return {
          content: [{ type: "text", text: toMcpJson(renderTradesPayload({ mode: "DRY_RUN", projection, planHandle: planHandleIssued })) }],
        };
      }

      // EXECUTE: consume the reviewed plan, re-read every bound source immutably,
      // re-validate against the stored plan, then drive creation through the
      // shared plan tracker. A plan handle is NOT approval; gates stay in force.
      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        return planErrorResult(
          "plan_handle_required",
          "A reviewed execution-plan handle from the Lightyear trades dry run is required to create journal entries.",
        );
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_TRADES_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }

      const storedPoolKey = readStoredPoolKey(storedPlan.privatePayload);
      const executeTrades = async (inLock: boolean) => {
      api.journals.invalidateListCache();
      let projection: TradesProjection;
      let sourceSnapshots: FileInputSnapshot[];
      try {
        const built = await buildTradesProjection(storedSourceBindings(storedPlan.privatePayload), readFrozenFxOutcomes(storedPlan.privatePayload), inLock);
        if ("error" in built) return built.error;
        ({ projection, sourceSnapshots } = built);
      } catch (error) {
        if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "A reviewed Lightyear source");
        throw error;
      }

      if (sourceSnapshots.length !== storedPlan.sourceIdentities.length) {
        return planErrorResult("plan_drift", "The set of Lightyear source files changed since the plan was reviewed.");
      }
      for (let i = 0; i < sourceSnapshots.length; i++) {
        const drift = lightyearSourceDrift(sourceSnapshots[i]!, storedPlan.sourceIdentities[i], "A reviewed Lightyear source");
        if (drift) return drift;
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The booking arguments changed since the plan was reviewed.");
      }
      const postingErrors = [...fxAccountErrors(projection), ...await validateProjectedPostings(api, accounts, projection.commands)];
      if (postingErrors.length > 0) return toolError({ error: "Account validation failed", details: postingErrors });
      const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
      if (typeof storedFingerprint !== "string" || storedFingerprint !== tradesFingerprint(projection, normalizedArgs)) {
        return planErrorResult("plan_drift", "The reviewed Lightyear trade plan no longer matches the current ledger, source and USD pool.");
      }

      const guard = await BookingGuard.load(api);
      const poolNotes: string[] = [];
      const { executionReport, createdByIndex } = await executeLightyearJournalCommands<TradeCommand>({
        api, guard, commands: projection.commands,
        commandId: lightyearTradeCommandId,
        category: LIGHTYEAR_TRADE_CREATE_CATEGORY,
        tool: "book_lightyear_trades",
        auditDetails: command => command.auditDetails,
        ...(storedPoolKey !== null ? { pool: { key: storedPoolKey, store: usdPoolStore, eventOf: command => command.poolEvent, notes: poolNotes } } : {}),
      });

      return {
        content: [{ type: "text" as const, text: toMcpJson(renderTradesPayload({
          mode: "EXECUTED", projection, executionReport, createdByIndex, usdPoolNotes: poolNotes,
          pendingDuplicates: await loadPendingDuplicateJournals(api, guard.journals, projection.duplicates, usdPoolStore),
        })) }],
      };
      };
      // All pool-funded commands run inside one pool lock section (Codex r2 #4).
      return storedPoolKey !== null ? withUsdPoolLock(storedPoolKey, usdPoolStore, () => executeTrades(true)) : executeTrades(false);
    }
  );

  registerTool(server, "book_lightyear_distributions",
    "Create journal entries for Lightyear dividend, interest, and reward distributions, including withheld tax. DRY RUN by default. With fx_source=\"ecb\", a foreign distribution that stays in its currency (no conversion on the statement) is valued at the ECB reference rate of its statement day; the rate (or the failed lookup) is bound into the reviewed plan and execute never refetches. Retained USD distributions are logged in the USD cash-fund pool.",
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      income_account: z.number().describe("Income account for Dividend rows (dividends from directly-held shares → 8330 'Tulu aktsiatelt ja osadelt'). Fund Distribution rows use fund_distribution_account and Interest rows use interest_account."),
      interest_account: z.number().optional().describe("Account for Interest rows (default: auto-detect 'Intressitulu hoiustelt', standard 8400)."),
      fund_distribution_account: z.number().optional().describe("Account for fund Distribution rows — both Lightyear cash funds (BRICEKSP, ICSUSSDP) alike (default: auto-detect 'Tulu fondiosakute ümberhindlusest', standard 8320)."),
      reward_account: z.number().optional().describe(`Account for platform rewards/bonuses (default: auto-detect 'Muud finantstulud', standard ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT}). Rewards are broker fee/campaign income, not securities income.`),
      tax_account: z.number().optional().describe("Withheld tax receivable/expense account (for tax_amount from CSV)"),
      fee_account: z.number().optional().describe(`Platform fee expense account (default ${DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT} Muud finantskulud)`),
      fx_source: z.enum(["statement", "ecb"]).optional().describe("Rate source for foreign distributions: \"statement\" (default) needs the paired Lightyear conversion; \"ecb\" values a distribution that has no conversion at all at the ECB rate of its statement day (weekend/holiday: last earlier published rate). Today's rate is never final."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. CHZELUU) for the USD pool when the statement's file name does not carry it."),
      dry_run: z.boolean().optional().describe("Preview without creating entries (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Distributions" },
    async ({ file_path, file_ref, broker_account, broker_dimension_id, income_account, interest_account: interest_account_param, fund_distribution_account: fund_distribution_account_param, reward_account: reward_account_param, tax_account, fee_account: fee_account_param, fx_source, lightyear_account, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const fee_account = fee_account_param ?? DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT;
      const statementSource = fileInputSource(file_path, file_ref);
      const fxSource: LightyearFxSource = fx_source ?? "statement";

      const normalizedArgs = stripUndefinedDeep({
        broker_account,
        broker_dimension_id,
        income_account,
        interest_account: interest_account_param,
        fund_distribution_account: fund_distribution_account_param,
        reward_account: reward_account_param,
        tax_account,
        fee_account,
        fx_source: fxSource,
        lightyear_account: lightyear_account?.toUpperCase(),
      }) as PlanRecord;

      // Load the statement once per run to derive the deterministic distribution
      // set and its source identity; execute re-reads and re-validates it. With
      // fx_source=ecb the dry run resolves the ECB rates (pass 1 collects the
      // keys, pass 2 values the rows); execute passes the frozen outcomes and
      // never fetches.
      const readDistributions = async (binding?: unknown, frozen?: FrozenFxOutcomes): Promise<{
        snapshot: FileInputSnapshot;
        rows: AccountStatementRow[];
        distributions: LightyearDistribution[];
        warnings: string[];
        fxOutcomes: FrozenFxOutcomes;
      }> => {
        const snapshot = await readCsvSnapshot(statementSource, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, binding);
        const rows = parseAccountStatement(snapshot.text());
        return { snapshot, rows, ...await extractLightyearDistributions(rows, fxSource, deps.ecb, frozen) };
      };

      // For zero-bookable statements there is nothing to create on either path,
      // so no plan is issued and no account gate runs — mirrors the historical
      // manual-review-only response, and needs no handle to "execute". Rows
      // whose reference is already booked are reported as duplicates, not as
      // missing bookings awaiting review.
      const zeroBookableResponse = async (
        mode: "DRY_RUN" | "EXECUTED",
        distributions: LightyearDistribution[],
        warnings: string[],
      ) => {
        const journals = distributions.length === 0 ? [] : await api.journals.listAll();
        const lookups = distributions.map(d => ({ reference: d.reference, date: d.date }));
        const outWarnings = [...warnings];
        const existing = resolveExistingRefs(journals, lookups);
        const conflictedRefs = findConflictedDistributionReferences(distributions);
        const ownRefCandidates = findDistributionOwnRefMismatches(indexJournalsByDay(journals), distributions, existing, conflictedRefs);
        const routed = routeDistributionReviews({
          rows: distributions, existing, conflictedRefs, ownRefCandidates,
          legacyCandidates: new Map(), incompleteRows: new Set(), warnings: outWarnings,
        });
        const rows = routed.distributions;
        const booked = rows.filter(routed.alreadyBooked);
        const reviewed = rows.filter(d => !routed.alreadyBooked(d));
        // Earlier drafts for already-booked rows still count for nothing in
        // balances; name them as the plan-bound execute path does.
        const pending = await loadPendingDuplicateJournals(api, journals, booked.map(d => ({ reference: d.reference, date: d.date })), usdPoolStore);
        const results = reviewed.map(d => sandboxResultRow(distributionManualResult(d, routed.reviewCandidates)));
        return {
          content: [{ type: "text" as const, text: toMcpJson({
            mode,
            total_distributions: distributions.length,
            bookable_distributions: 0,
            review_required: reviewed.length,
            new_entries: 0,
            duplicates_skipped: booked.length,
            results,
            ...(outWarnings.length > 0 && { warnings: outWarnings }),
            ...(pending.length > 0
              ? draftConfirmationFields(results, { reason: "Confirm Lightyear distribution journals booked by book_lightyear_distributions.", pendingDuplicates: pending })
              : {
                  note: mode === "DRY_RUN"
                    ? "No bookable distributions. Nothing to create."
                    : "No bookable distributions. Nothing created.",
                }),
          } satisfies LightyearDistributionsPayload) }],
        };
      };

      const resolveAndValidateAccounts = (distributions: LightyearDistribution[], accounts: Awaited<ReturnType<typeof api.readonly.getAccounts>>) => {
        const bookable = distributions.filter(isBookableDistribution);
        const hasReward = bookable.some(distribution => distribution.type === "Reward");
        const hasInterest = bookable.some(distribution => distribution.type === "Interest");
        const hasFundDistribution = bookable.some(distribution => distribution.type === "Distribution");
        const needsTax = bookable.some(distribution => (distribution.tax_eur ?? 0) > 0);
        const needsFee = bookable.some(distribution => (distribution.fee_eur ?? 0) > 0);
        const reward_account = resolveOtherFinancialIncomeAccount(accounts, reward_account_param);
        const interest_account = resolveAccountByName(accounts, /^intressitulu hoiustelt$/i, DEFAULT_INTEREST_INCOME_ACCOUNT, interest_account_param);
        const fund_distribution_account = resolveAccountByName(accounts, /^tulu fondiosakute ümberhindlusest$/i, DEFAULT_FUND_DISTRIBUTION_ACCOUNT, fund_distribution_account_param);
        const errors = validateAccounts(accounts, [
          { id: broker_account, label: "Broker account", rejectEquity: true },
          { id: income_account, label: "Income account", rejectEquity: true },
          ...((hasInterest || interest_account_param !== undefined) ? [{ id: interest_account, label: "Interest account", rejectEquity: true }] : []),
          ...((hasFundDistribution || fund_distribution_account_param !== undefined) ? [{ id: fund_distribution_account, label: "Fund distribution account", rejectEquity: true }] : []),
          ...((hasReward || reward_account_param !== undefined) ? [{ id: reward_account, label: "Reward account", rejectEquity: true }] : []),
          ...(tax_account !== undefined ? [{ id: tax_account, label: "Tax account", rejectEquity: true }] : []),
          ...((needsFee || fee_account_param !== undefined) ? [{ id: fee_account, label: "Fee account", rejectEquity: true }] : []),
        ]);
        return { reward_account, interest_account, fund_distribution_account, needsTax, errors };
      };

      /** Both paths: accounts, ledger checks, USD pool routing and the projection. */
      const planDistributions = async (
        read: Awaited<ReturnType<typeof readDistributions>>,
        inLock: boolean,
      ) => {
        const { snapshot, rows, warnings } = read;
        const keyResolution = resolveLightyearPoolKey(api, snapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) return { error: toolError({ error: keyResolution.error, category: "invalid_arguments", retry: "never", mutation_occurred: false }) } as const;
        const accounts = await api.readonly.getAccounts();
        const { reward_account, interest_account, fund_distribution_account, needsTax, errors } = resolveAndValidateAccounts(read.distributions, accounts);
        if (errors.length > 0) return { error: toolError({ error: "Account validation failed", details: errors }) } as const;
        if (!tax_account && needsTax) {
          return { error: toolError({
            error: "tax_account is required when distributions include withheld tax",
            hint: "Provide tax_account so tax_amount can be booked separately for Lightyear distributions.",
          }) } as const;
        }
        const { projection, guard } = await planLightyearDistributions({
          api, store: usdPoolStore, poolKey: keyResolution.key, rows, distributions: read.distributions, warnings, inLock, chart: accounts,
          accounts: { broker_account, broker_dimension_id, income_account, interest_account, fund_distribution_account, reward_account, tax_account, fee_account },
        });
        const postingErrors = await validateProjectedPostings(api, accounts, projection.commands);
        if (postingErrors.length > 0) return { error: toolError({ error: "Account validation failed", details: postingErrors }) } as const;
        return {
          projection, guard, poolKey: keyResolution.key,
          liveSnapshot: { income_account, interest_account, fund_distribution_account, reward_account, ...(tax_account !== undefined ? { tax_account } : {}) },
        } as const;
      };

      if (isDryRun) {
        const read = await readDistributions();
        if (read.distributions.filter(isBookableDistribution).length === 0) {
          return zeroBookableResponse("DRY_RUN", read.distributions, read.warnings);
        }
        const planned = await planDistributions(read, false);
        if ("error" in planned) return planned.error;
        const { projection, poolKey } = planned;
        const logsPool = projection.commands.some(command => command.poolEvent !== undefined);
        const planHandleIssued = runtimeSafetyContext.planStore.issue(
          LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN,
          buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities: [sourceIdentityRecord(read.snapshot)],
            privateExtras: {
              source_paths: [planBoundFileReference(statementSource, read.snapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement)],
              ...(fxSource === "ecb" ? { fx_outcomes: read.fxOutcomes as unknown as PlanData } : {}),
              ...(logsPool && poolKey !== null ? { usd_pool: { pool_key: poolKey as unknown as PlanData } } : {}),
            },
            liveSnapshot: planned.liveSnapshot,
            reviewCommands: distributionsReviewCommands(projection),
            fingerprint: distributionsFingerprint(projection, normalizedArgs),
            counts: {
              total_distributions: projection.totalDistributions,
              bookable_distributions: projection.bookableCount,
              review_required: projection.reviewRequired,
              new_entries: projection.commands.length,
              duplicates_skipped: projection.duplicates.length,
            },
            totals: { command_count: projection.commands.length },
            exclusions: projection.duplicates.map(d => stripUndefinedDeep({ reference: d.reference, ticker: d.ticker, date: d.date })),
            reviews: projection.manualResults.map(row => stripUndefinedDeep({
              reference: row.reference as PlanData,
              review_reason: ((row.review_reason as { code?: string } | null)?.code ?? null) as PlanData,
            })),
          }),
        );
        return {
          content: [{ type: "text", text: toMcpJson(renderDistributionsPayload({ mode: "DRY_RUN", projection, planHandle: planHandleIssued })) }],
        };
      }

      // EXECUTE
      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        // Nothing to book (zero bookable) requires no handle; otherwise a handle is mandatory.
        // With fx_source=ecb bookability depends on ECB reads, and execute never reads the ECB: refuse first.
        if (fxSource === "ecb") {
          return planErrorResult("plan_handle_required", "A reviewed execution-plan handle from the Lightyear distributions dry run is required to create journal entries.");
        }
        let peek;
        try {
          peek = await readDistributions();
        } catch (error) {
          if (error instanceof FileInputSnapshotError) {
            return planErrorResult("plan_handle_required", "A reviewed execution-plan handle from the Lightyear distributions dry run is required to create journal entries.");
          }
          throw error;
        }
        if (peek.distributions.filter(isBookableDistribution).length === 0) {
          return zeroBookableResponse("EXECUTED", peek.distributions, peek.warnings);
        }
        return planErrorResult(
          "plan_handle_required",
          "A reviewed execution-plan handle from the Lightyear distributions dry run is required to create journal entries.",
        );
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }

      let read: Awaited<ReturnType<typeof readDistributions>>;
      try {
        read = await readDistributions(storedSourceBindings(storedPlan.privatePayload)[0], readFrozenFxOutcomes(storedPlan.privatePayload));
      } catch (error) {
        if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "The reviewed Lightyear statement");
        throw error;
      }
      const drift = lightyearSourceDrift(read.snapshot, storedPlan.sourceIdentities[0], "The Lightyear statement");
      if (drift) return drift;
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The booking arguments changed since the plan was reviewed.");
      }
      if (read.distributions.some(d => d.fx_review_reason?.code === "fx_rate_unbound")) {
        return planErrorResult("plan_drift", "The reviewed plan did not resolve an ECB rate this statement needs (fx_rate_unbound); re-run the dry run.");
      }

      const storedPoolKey = readStoredPoolKey(storedPlan.privatePayload);
      const executeLocked = async (inLock: boolean) => {
        api.journals.invalidateListCache();
        const planned = await planDistributions(read, inLock);
        if ("error" in planned) return planned.error;
        const { projection, guard } = planned;
        const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
        if (typeof storedFingerprint !== "string" || storedFingerprint !== distributionsFingerprint(projection, normalizedArgs)) {
          return planErrorResult("plan_drift", "The reviewed Lightyear distribution plan no longer matches the current ledger, source and USD pool.");
        }
        if (storedPoolKey !== null && (planned.poolKey === null || poolKeyId(planned.poolKey) !== poolKeyId(storedPoolKey))) {
          return planErrorResult("plan_drift", "The USD pool this plan logs into changed since it was reviewed.");
        }
        const poolNotes: string[] = [];
        const { executionReport, createdByIndex } = await executeLightyearJournalCommands<DistributionCommand>({
          api, guard, commands: projection.commands,
          commandId: lightyearDistributionCommandId,
          category: LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
          tool: "book_lightyear_distributions",
          auditDetails: command => ({ effective_date: command.date, ...command.sourceFields, postings: command.postings.map(posting => ({ ...posting })) }),
          ...(storedPoolKey !== null ? { pool: { key: storedPoolKey, store: usdPoolStore, eventOf: command => command.poolEvent, notes: poolNotes } } : {}),
        });
        return {
          content: [{ type: "text" as const, text: toMcpJson(renderDistributionsPayload({
            mode: "EXECUTED", projection, executionReport, createdByIndex, usdPoolNotes: poolNotes,
            pendingDuplicates: await loadPendingDuplicateJournals(api, guard.journals, projection.duplicates, usdPoolStore),
          })) }],
        };
      };
      return storedPoolKey !== null ? withUsdPoolLock(storedPoolKey, usdPoolStore, () => executeLocked(true)) : executeLocked(false);
    }
  );

  registerTool(server, "book_lightyear_fx_revaluation",
    "Lightyear USD cash-fund pool at the ECB rate. mode \"opening\" replays the statement to as_of (USD cash + ICSUSSDP units at 1.00, from an empty start) and stores the ECB-valued opening checkpoint after approval; a later opening, dated after every record the pool holds, supersedes the earlier one (the way past a statement row the pool cannot book). The opening books nothing: its dry run returns the books' USD carrying value (books_carrying_value = registered broker account/dimension balance at as_of minus the EUR cash + BRICEKSP replayed from the statement) and carrying_value_difference (minus target_eur), or carrying_value_unavailable with the reason; show them to the owner before approval. That one-off difference is shown, not booked, and later revaluations measure from target_eur, so any correction is the owner's separate manual journal. mode \"revalue\" (default) revalues the pool's USD at the ECB rate of as_of: the replayed USD must equal expected_usd_holding, and the difference to the carrying value is booked on fx_account (default 8500) as journal LY-FX:<account>:USD:<as_of>; zero difference records a journal-free checkpoint. DRY RUN by default; anything unproven is a review, never a plug.",
    {
      mode: z.enum(["opening", "revalue"]).optional().describe("\"opening\" sets (or, after every pool record, re-sets) the pool's opening checkpoint; \"revalue\" (default) revalues at the reporting date."),
      file_path: z.string().optional().describe("AccountStatement path/base64 input covering the interval since the last checkpoint (from the account's start for mode=opening). Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      capital_gains_file: z.string().optional().describe("opening only: CapitalGainsStatement CSV path, to prove that a USD sale kept in USD has no matching capital-gains row (a re-opening past it)."),
      capital_gains_file_ref: z.string().optional().describe("opening only: opaque capital-gains file reference; exclusive with capital_gains_file."),
      as_of: z.string().describe("Opening date or reporting date (YYYY-MM-DD, end of day)."),
      expected_usd_holding: z.number().optional().describe("revalue only (required): USD cash + ICSUSSDP value Lightyear shows for as_of."),
      broker_account: z.number().describe("Broker cash account holding the pool (e.g. 1020 / 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      fx_account: z.number().optional().describe("FX gain/loss account (default: auto-detect 'Kasum/kahjum valuutakursi muutustest', standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. CHZELUU) when the statement's file name does not carry it."),
      dry_run: z.boolean().optional().describe("Preview without writing (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Revalue Lightyear USD Pool" },
    async ({ mode, file_path, file_ref, capital_gains_file, capital_gains_file_ref, as_of, expected_usd_holding, broker_account, broker_dimension_id, fx_account, lightyear_account, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const operation = mode ?? "revalue";
      const invalid = (error: string) => toolError({ error, category: "invalid_arguments", retry: "never", mutation_occurred: false });
      if (!isStrictDate(as_of)) return invalid("as_of must be a calendar date YYYY-MM-DD.");
      const expectedCents = expected_usd_holding === undefined ? null : moneyToSafeCents(expected_usd_holding);
      if (operation === "revalue" && (expectedCents === null || expectedCents < 0)) {
        return invalid("expected_usd_holding (USD cash + ICSUSSDP value Lightyear shows for as_of) is required for mode \"revalue\".");
      }
      const statementSource = fileInputSource(file_path, file_ref);
      const hasGainsFile = Boolean(capital_gains_file || capital_gains_file_ref);
      if (hasGainsFile && operation !== "opening") return invalid("capital_gains_file is used only with mode \"opening\".");
      const gainsSource = hasGainsFile ? fileInputSource(capital_gains_file, capital_gains_file_ref) : null;
      const normalizedArgs = stripUndefinedDeep({
        mode: operation, as_of, has_capital_gains_file: hasGainsFile || undefined,
        expected_usd_holding_cents: operation === "revalue" ? expectedCents : undefined,
        broker_account, broker_dimension_id, fx_account,
        lightyear_account: lightyear_account?.toUpperCase(),
      }) as PlanRecord;

      const accounts = await api.readonly.getAccounts();
      const fxAccount = resolveFxAccount(accounts, fx_account);
      const accountErrors = validateAccounts(accounts, [
        { id: broker_account, label: "Broker account", rejectEquity: true },
        ...(operation === "revalue" ? [{ id: fxAccount, label: "FX account", rejectEquity: true }] : []),
      ]);
      if (accountErrors.length > 0) return toolError({ error: "Account validation failed", details: accountErrors });

      const evaluate = async (bindings: readonly unknown[], frozen: FrozenFxOutcomes | undefined, inLock: boolean) => {
        const snapshot = await readCsvSnapshot(statementSource, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, bindings[0]);
        const rows = parseAccountStatement(snapshot.text());
        let gainsSnapshot: FileInputSnapshot | null = null;
        if (gainsSource) {
          try {
            gainsSnapshot = await readCsvSnapshot(gainsSource, FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext, bindings[1]);
          } catch (error) {
            if (bindings.length > 1 && error instanceof FileInputSnapshotError) return { error: sourceReReadDrift(error, "The reviewed Lightyear capital-gains statement") } as const;
            throw error;
          }
        }
        const gainsRows = gainsSnapshot ? parseCapitalGains(gainsSnapshot.text()) : null;
        const keyResolution = resolveLightyearPoolKey(api, snapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) return { error: invalid(keyResolution.error) } as const;
        if (keyResolution.key === null) return { error: invalid(USD_POOL_REVIEW_MESSAGES.usd_pool_account_unknown) } as const;
        const key = keyResolution.key;
        const fxOutcomes = frozen ?? await resolveFrozenFxOutcomes([fxOutcomeKey("USD", as_of)], deps.ecb);
        const outcome = replayFrozenFx(fxOutcomes, "USD", as_of);
        const done = (evaluation: FxRevaluationEvaluation) => ({ snapshot, gainsSnapshot, key, fxOutcomes, evaluation }) as const;
        const review = (code: FxReviewCode, detail?: string) => done({ kind: "review", code, ...(detail !== undefined ? { detail } : {}) });
        const loaded = await loadPoolRecords(api, usdPoolStore, key, inLock);
        if (!loaded.ok) return review(loaded.code);
        const view = poolRecordsFor(loaded.records, key);
        const period = statementPeriodFromFileName(snapshot.canonicalPath() ?? file_path);
        const asOfTs = endOfDaySeconds(as_of);

        if (operation === "opening") {
          // A re-opening (M2) supersedes the earlier opening only when it orders after every record the
          // pool holds, so no logged event or checkpoint is ever replayed from the new opening.
          const reopening = checkpointOrder("opening", as_of);
          if ([...view.checkpoints, ...view.events, ...view.intents].some(record => compareOrder(
            record.record === "checkpoint" ? checkpointOrder(record.kind, record.as_of) : eventOrder(record.ref, record.ts), reopening) >= 0)) {
            return review("usd_pool_opening_exists", "record_after");
          }
          // Owner decision 2026-11-07: an opening is replaced only while a permanent barrier blocks the pool
          // between the current opening and the end of the new opening's day.
          let barrier: PoolBarrier | null = null;
          if (view.opening) {
            let liveJournals: Journal[];
            try {
              api.journals.invalidateListCache();
              liveJournals = await api.journals.listAll();
            } catch {
              return review("usd_pool_validation_unavailable");
            }
            const bookedRefs = bookedStatementRefs(rows, liveJournals);
            const gains = gainsRows === null ? null : { rows: gainsRows, coverage: capitalGainsCoverage(gainsRows, gainsSnapshot?.canonicalPath() ?? capital_gains_file) };
            const found = firstPoolBarrier(rows, gains, new Set(view.events.map(event => event.ref)), bookedRefs, checkpointOrder("opening", view.opening.as_of), reopening);
            barrier = found.barrier;
            if (barrier === null) return review("usd_pool_opening_exists", found.unproven === null ? "not_blocked" : `not_blocked (${found.unproven})`);
          }
          if (period !== null && period.to < as_of) return review("usd_pool_statement_gap");
          const replay = replayUsdOpening(openingReplayRows(rows), asOfTs, KNOWN_CASH_EQUIVALENT_TICKERS);
          if (!replay.ok) return review(replay.code, replay.detail);
          if (!outcome.ok) return review(outcome.code);
          const eur = usdCentsToEurCents(replay.value.usd_cents, outcome.rate.rate);
          if (eur === null) return review("ecb_response_invalid");
          return done({
            kind: "opening", replay: replay.value, supersedes: view.opening?.as_of ?? null, barrier,
            checkpoint: {
              record: "checkpoint", pool_key: key, kind: "opening", as_of, ts: asOfTs,
              usd_cents: replay.value.usd_cents, eur_cents: eur, fx_cents: 0, journal_id: null, document_number: null,
              rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, approved: true, postings: [], recorded_at: "",
            },
          });
        }

        // 1. Keep same-date duplicate protection, but verify current prerequisites before success.
        const docKey = revaluationDocKey(key.lightyear_account, as_of);
        const documentNumber = formatDocNumber(docKey);
        let journals: Journal[];
        try {
          api.journals.invalidateListCache();
          journals = await api.journals.listAll();
        } catch {
          return review("usd_pool_validation_unavailable");
        }
        const sameNumber = journals.filter(j => j.document_number === documentNumber && j.is_deleted !== true);
        const sameDate = view.checkpoints.find(c => c.kind === "revaluation" && c.as_of === as_of);
        if (sameDate) {
          let matches = sameDate.journal_id === null && sameNumber.length === 0;
          // A booked revaluation is done only while its one journal still carries the approved date, postings and broker net.
          if (sameDate.journal_id !== null && sameNumber.length === 1 && sameNumber[0]!.id === sameDate.journal_id) {
            let stored: Journal;
            try {
              stored = await api.journals.get(sameDate.journal_id);
            } catch {
              return review("usd_pool_validation_unavailable");
            }
            matches = journalMatchesPoolRecord(stored, key, {
              document_number: documentNumber, broker_net_cents: sameDate.fx_cents, postings: sameDate.postings, effective_date: sameDate.effective_date,
            }) === "ok";
          }
          if (!matches) return review("fx_revaluation_conflict", documentNumber);
        }
        if (!sameDate && sameNumber.length > 0) return review("fx_revaluation_conflict", documentNumber);
        // 2. Never back-dated.
        if (!sameDate && view.checkpoints.some(c => c.as_of >= as_of)) return review("usd_pool_checkpoint_after_date");
        // 3. Whole chain, registered journals, completeness.
        const fundingTickers = KNOWN_CASH_EQUIVALENT_TICKERS;
        const tradeExtraction = extractTrades(rows, { fundingTickers });
        const distributionExtraction = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers));
        const order = checkpointOrder("revaluation", as_of);
        const validated = await validateUsdPool({
          api, store: usdPoolStore, key, until: order, newRecords: sameDate ? [] : [order],
          statement: { ...statementPoolEvents(rows, tradeExtraction, distributionExtraction, fundingTickers), period },
          requireRegistered: true,
        });
        if (!validated.ok) return review(validated.code, validated.detail);
        const snapshotState = validated.value;
        const base = snapshotState.base;
        if (!statementCoversPoolSince(period, rows, base, as_of)) return review("usd_pool_statement_gap");
        // 4. Quantity proof against the Lightyear holding.
        const state = poolStateAtEnd(snapshotState);
        if (state.usd_cents !== expectedCents) return review("usd_pool_quantity_mismatch", `replayed ${(state.usd_cents / 100).toFixed(2)} USD`);
        if (sameDate) return done({ kind: "already_booked", checkpoint: sameDate });
        // 5. ECB target.
        if (!outcome.ok) return review(outcome.code);
        const target = usdCentsToEurCents(state.usd_cents, outcome.rate.rate);
        if (target === null) return review("ecb_response_invalid");
        const fx = target - state.eur_cents;
        const checkpoint: UsdPoolCheckpoint = {
          record: "checkpoint", pool_key: key, kind: "revaluation", as_of, ts: asOfTs,
          usd_cents: state.usd_cents, eur_cents: target, fx_cents: fx, journal_id: null,
          document_number: fx === 0 ? null : documentNumber,
          // A journal-free checkpoint has no postings; a journal's are stamped from its command at execute.
          rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, postings: [], recorded_at: "",
        };
        if (fx === 0) return done({ kind: "checkpoint_only", checkpoint, carrying_eur_cents: state.eur_cents, snapshot_digest: snapshotState.snapshot_digest });
        const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
        const amount = Math.abs(fx) / 100;
        const postings: LyPosting[] = fx > 0
          ? [{ accounts_id: broker_account, ...brokerDim, type: "D", amount }, { accounts_id: fxAccount, type: "C", amount }]
          : [{ accounts_id: fxAccount, type: "D", amount }, { accounts_id: broker_account, ...brokerDim, type: "C", amount }];
        const usdText = (state.usd_cents / 100).toFixed(2);
        return done({
          kind: "journal", checkpoint, carrying_eur_cents: state.eur_cents, snapshot_digest: snapshotState.snapshot_digest,
          command: {
            reference: docKey.id, date: as_of, postings,
            title: `Lightyear USD ümberhindlus ${as_of} (${usdText} USD @ ${outcome.rate.rate} ECB)`,
            auditSummary: `Lightyear USD revaluation ${as_of}: ${usdText} USD, FX ${fx > 0 ? "+" : "-"}${amount.toFixed(2)} EUR`,
          },
          event: {
            record: "event", pool_key: key, ref: docKey.id, ts: asOfTs, kind: "revaluation",
            usd_cents: 0, eur_cents: fx, document_number: documentNumber, journal_broker_net_cents: fx, checkpoint,
          },
        });
      };

      const fingerprintOf = (evaluation: FxRevaluationEvaluation, key: PoolKey) =>
        canonicalPlanJson({ normalized_args: normalizedArgs, pool: poolKeyId(key), evaluation: evaluationFingerprintView(evaluation) } as unknown as PlanData);

      /** The ECB outcomes this run uses (resolved at the dry run, frozen at execute). */
      let storedOrResolved: FrozenFxOutcomes = {};
      const render = (
        result: { key: PoolKey; evaluation: FxRevaluationEvaluation },
        status: LightyearFxRevaluationStatus,
        extra: Partial<LightyearFxRevaluationPayload> = {},
      ): LightyearFxRevaluationPayload => {
        const { evaluation, key: poolKey } = result;
        const checkpoint = "checkpoint" in evaluation ? evaluation.checkpoint : null;
        const ecbRecord = replayFrozenFx(storedOrResolved, "USD", as_of);
        return {
          mode: isDryRun ? "DRY_RUN" : "EXECUTED",
          operation, status, as_of,
          pool: { lightyear_account: poolKey.lightyear_account, broker_account: poolKey.broker_account, broker_dimension_id: poolKey.broker_dimension_id },
          ...(checkpoint ? { usd_amount: checkpoint.usd_cents / 100 } : {}),
          ...("carrying_eur_cents" in evaluation ? { carrying_eur: evaluation.carrying_eur_cents / 100, target_eur: evaluation.checkpoint.eur_cents / 100, fx_amount: evaluation.checkpoint.fx_cents / 100 } : {}),
          ...(evaluation.kind === "opening" ? { target_eur: evaluation.checkpoint.eur_cents / 100, replay: evaluation.replay } : {}),
          ...(ecbRecord.ok ? { ecb: { rate: ecbRecord.rate.rate, rate_date: ecbRecord.rate.rate_date, requested_date: ecbRecord.rate.requested_date, fx_rate_text: `${ecbRecord.rate.rate} USD/EUR ECB ${ecbRecord.rate.rate_date}` } } : {}),
          ...(checkpoint?.document_number ? { document_number: checkpoint.document_number } : {}),
          ...(checkpoint?.journal_id ? { journal_id: checkpoint.journal_id } : {}),
          ...(evaluation.kind === "journal" ? { postings: evaluation.command.postings } : {}),
          ...(evaluation.kind === "review" ? { review_reason: { code: evaluation.code, message: FX_REVIEW_MESSAGES[evaluation.code], ...(evaluation.detail !== undefined ? { detail: evaluation.detail } : {}) } } : {}),
          ...extra,
        };
      };
      if (isDryRun) {
        const result = await evaluate([], undefined, false);
        if ("error" in result) return result.error;
        storedOrResolved = result.fxOutcomes;
        const { evaluation } = result;
        if (evaluation.kind === "review" || evaluation.kind === "already_booked") {
          return { content: [{ type: "text", text: toMcpJson(render(result, evaluation.kind === "review" ? "review" : "already_booked", {
            note: evaluation.kind === "review" ? "Nothing is booked; resolve the review and re-run the dry run." : "This date is already revalued for this pool; nothing to do.",
          })) }] };
        }
        const status: LightyearFxRevaluationStatus = evaluation.kind === "opening" ? "would_store_opening" : evaluation.kind === "journal" ? "would_create" : "would_record_checkpoint";
        const planHandleIssued = runtimeSafetyContext.planStore.issue(
          LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN,
          buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities: [sourceIdentityRecord(result.snapshot), ...(result.gainsSnapshot ? [sourceIdentityRecord(result.gainsSnapshot)] : [])],
            privateExtras: {
              source_paths: [
                planBoundFileReference(statementSource, result.snapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement),
                ...(gainsSource && result.gainsSnapshot ? [planBoundFileReference(gainsSource, result.gainsSnapshot, FILE_REFERENCE_OPERATIONS.lightyearGains)] : []),
              ],
              fx_outcomes: result.fxOutcomes as unknown as PlanData,
              usd_pool: { pool_key: result.key as unknown as PlanData },
            },
            liveSnapshot: { fx_account: fxAccount, broker_account },
            reviewCommands: evaluation.kind === "journal"
              ? [{ id: lightyearFxRevaluationCommandId(0), category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, reviewProjection: stripUndefinedDeep({ document_number: evaluation.event.document_number, date: as_of, title: evaluation.command.title, postings: evaluation.command.postings }) as PlanData }]
              : [],
            fingerprint: fingerprintOf(evaluation, result.key),
            counts: { new_entries: evaluation.kind === "journal" ? 1 : 0 },
            totals: { command_count: evaluation.kind === "journal" ? 1 : 0 },
            exclusions: [],
            reviews: [],
          }),
        );
        const carrying = evaluation.kind === "opening"
          ? await openingCarryingValue(api, parseAccountStatement(result.snapshot.text()), as_of, { account: broker_account, dimensionId: broker_dimension_id }, evaluation.checkpoint.eur_cents)
          : {};
        return { content: [{ type: "text", text: toMcpJson(render(result, status, {
          ...carrying,
          plan_handle: planHandleIssued,
          note: evaluation.kind === "opening"
            ? "target_eur is the ECB valuation of the replayed USD at as_of (the replay assumes the statement starts from an empty USD position). books_carrying_value is what the books carry for that USD (registered broker balance at as_of minus Lightyear's EUR cash + BRICEKSP replayed from the statement) and carrying_value_difference = books_carrying_value − target_eur; when carrying_value_unavailable is set, say why instead of showing a figure. The difference is shown, not booked. Approving stores target_eur as the pool's opening checkpoint; set dry_run=false with the plan_handle only after the owner approves."
              + (evaluation.supersedes !== null
                ? ` It replaces the opening of ${evaluation.supersedes}, past the blocking row ${wrapUntrustedOcr(evaluation.barrier!.ref)} (${evaluation.barrier!.code}): USD pool rows dated on or before as_of that are not booked yet are no longer booked by these tools (book them by hand first), and the carrying value restarts at target_eur.`
                : "")
            : "Set dry_run=false and pass the plan_handle from this reviewed dry run. The plan handle is not approval — review the plan first.",
        })) }] };
      }

      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        return planErrorResult("plan_handle_required", "A reviewed execution-plan handle from the Lightyear FX revaluation dry run is required.");
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The arguments changed since the plan was reviewed.");
      }
      const storedKey = readStoredPoolKey(storedPlan.privatePayload);
      if (storedKey === null) return planErrorResult("plan_drift", "The reviewed plan carries no USD pool.");
      storedOrResolved = readFrozenFxOutcomes(storedPlan.privatePayload);

      return withUsdPoolLock(storedKey, usdPoolStore, async () => {
        let result;
        try {
          result = await evaluate(storedSourceBindings(storedPlan.privatePayload), storedOrResolved, true);
        } catch (error) {
          if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "The reviewed Lightyear statement");
          throw error;
        }
        if ("error" in result) return result.error;
        const drift = lightyearSourceDrift(result.snapshot, storedPlan.sourceIdentities[0], "The Lightyear statement")
          ?? (result.gainsSnapshot ? lightyearSourceDrift(result.gainsSnapshot, storedPlan.sourceIdentities[1], "The Lightyear capital-gains statement") : null);
        if (drift) return drift;
        const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
        if (poolKeyId(result.key) !== poolKeyId(storedKey) || storedFingerprint !== fingerprintOf(result.evaluation, result.key)) {
          return planErrorResult("plan_drift", "The USD pool or the statement changed since the revaluation was reviewed.");
        }
        const { evaluation } = result;
        if (evaluation.kind === "opening" || evaluation.kind === "checkpoint_only") {
          try {
            usdPoolStore.upsert([{ ...evaluation.checkpoint, recorded_at: new Date().toISOString() }]);
          } catch {
            return toolError({ error: "The USD pool store could not be written; nothing was recorded.", category: "internal", retry: "safe", mutation_occurred: false });
          }
          return { content: [{ type: "text", text: toMcpJson(render(result, evaluation.kind === "opening" ? "opening_stored" : "checkpoint_recorded")) }] };
        }
        if (evaluation.kind !== "journal") return planErrorResult("plan_drift", "The reviewed revaluation no longer applies.");
        const guard = await BookingGuard.load(api);
        const notes: string[] = [];
        const docKey = revaluationDocKey(result.key.lightyear_account, as_of);
        const { executionReport, createdByIndex } = await executeLightyearJournalCommands<FxRevaluationCommand>({
          api, guard, commands: [evaluation.command],
          commandId: lightyearFxRevaluationCommandId,
          category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY,
          tool: "book_lightyear_fx_revaluation",
          auditDetails: command => ({ effective_date: command.date, document_number: evaluation.event.document_number, postings: command.postings.map(p => ({ ...p })) }),
          pool: { key: storedKey, store: usdPoolStore, eventOf: () => evaluation.event, notes },
          docKey: () => docKey,
        });
        const created = createdByIndex.get(0);
        const status: LightyearFxRevaluationStatus = created?.status === "created" ? "created" : "not_created";
        const resultRows = [{ ...created, status }];
        return { content: [{ type: "text", text: toMcpJson(render(result, status, {
          ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
          execution_report: executionReport,
          ...(notes.length > 0 ? { usd_pool_notes: notes } : {}),
          ...draftConfirmationFields(resultRows, { reason: "Confirm the Lightyear USD revaluation journal booked by book_lightyear_fx_revaluation." }),
        })) }] };
      });
    }
  );

  registerTool(server, "lightyear_portfolio_summary",
    "Analytical weighted-average-cost (WAC) estimate of current Lightyear holdings from an account statement. Bookings use Lightyear's FIFO cost basis, so this differs from the registered investment-account balance after any sell; never use it to verify or adjust the FIFO ledger (use compute_account_balance on the investment account for the booked balance).",
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
    },
    { ...readOnly, openWorldHint: true, title: "Lightyear Portfolio Summary" },
    async ({ file_path, file_ref }) => {
      const csv = await readCsvFile(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext);
      const rows = parseAccountStatement(csv);
      const { trades, warnings: fxWarnings } = extractTrades(rows, { fundingTickers: KNOWN_CASH_EQUIVALENT_TICKERS });

      const portfolioWarnings: string[] = fxWarnings.map(warning => warning.text);

      const skippedTrades: InvestmentTrade[] = [];
      const reviewedTrades: Array<{ trade: InvestmentTrade; reason: FxReviewReason; ordinal: number }> = [];
      const candidateTrades: Array<{ trade: InvestmentTrade; convertedTradeFee: number }> = [];
      for (let ordinal = 0; ordinal < trades.length; ordinal++) {
        const trade = trades[ordinal]!;
        if (trade.cash_equivalent) {
          skippedTrades.push(trade);
          continue;
        }
        const readiness = classifyTradeIntrinsicReadiness(trade);
        if (readiness.kind === "review_required") {
          reviewedTrades.push({ trade, reason: readiness.reason, ordinal });
          if (trade.fx_review_reason === null) {
            portfolioWarnings.push(fxReviewWarning(
              trade.reference,
              readiness.reason,
              trade.conversion_ref ?? undefined,
            ));
          }
          continue;
        }
        candidateTrades.push({ trade, convertedTradeFee: readiness.converted_trade_fee_eur });
      }

      // Compute holdings using weighted average cost (WAC)
      const holdings = new Map<string, {
        ticker: string;
        isin: string;
        quantity: number;
        total_cost_eur: number;  // remaining cost basis (reduced on sells)
        total_proceeds_eur: number;
        realized_gain_loss_eur: number;
        buy_count: number;
        sell_count: number;
      }>();
      const acceptedReadyTrades: typeof candidateTrades = [];
      const tradeOrdinals = new Map(trades.map((trade, ordinal) => [trade, ordinal]));
      const holdingRemainingCostCents = new Map<string, number>();
      const holdingRealizedCents = new Map<string, number>();
      let portfolioRemainingCostCents = 0;
      let portfolioRealizedCents = 0;
      const replaceBoundedCents = (total: number, previous: number, next: number): number | null => {
        const withoutPrevious = total - previous;
        if (!Number.isSafeInteger(withoutPrevious)) return null;
        const replaced = withoutPrevious + next;
        return Number.isSafeInteger(replaced) && Math.abs(replaced) <= MAX_UNAMBIGUOUS_MONEY_CENTS
          ? replaced
          : null;
      };

      for (const { trade, convertedTradeFee } of candidateTrades) {
        const previous = holdings.get(trade.ticker);
        const proposed = previous ? { ...previous } : {
          ticker: trade.ticker,
          isin: trade.isin,
          quantity: 0,
          total_cost_eur: 0,
          total_proceeds_eur: 0,
          realized_gain_loss_eur: 0,
          buy_count: 0,
          sell_count: 0,
        };
        let soldCost: number | null = null;
        let averageCost: number | null = null;

        if (trade.type === "Buy") {
          // Same basis as the ledger's investment debit: the share consideration
          // alone. `eur_amount` carries the trade fee inside it, and both fees are
          // expensed rather than capitalised — see the buy posting builder.
          proposed.total_cost_eur += trade.eur_amount - convertedTradeFee;
          proposed.quantity += trade.quantity;
          proposed.buy_count++;
        } else {
          // Sell: remove proportional cost basis using weighted average cost.
          //
          // Proceeds are stated on the same fee-exclusive consideration basis as
          // the cost above (and as Lightyear's own `Proceeds (EUR)`), which is not
          // one expression for both currencies, because `eur_amount` is not the
          // same quantity in the two cases. For a EUR sell it is the gross, which
          // IS the consideration. For an FX sell it is the euros that arrived —
          // already net of the trade fee, since the conversion is anchored on the
          // sell's net, and already net of the FX fee — so both are added back.
          // Subtracting the trade fee here, as this line used to do in both cases,
          // counted it twice for every FX sell.
          const proceeds = normalizedCurrency(trade.ccy) === "EUR"
            ? trade.eur_amount
            : trade.eur_amount + trade.fx_fee_eur + convertedTradeFee;
          proposed.total_proceeds_eur += proceeds;
          proposed.sell_count++;

          if (proposed.quantity > 0.000001) {
            averageCost = proposed.total_cost_eur / proposed.quantity;
            soldCost = averageCost * trade.quantity;
            proposed.realized_gain_loss_eur += proceeds - soldCost;
            proposed.total_cost_eur -= soldCost;
          }
          proposed.quantity -= trade.quantity;
        }

        if (averageCost === null && proposed.quantity > 0.000001) {
          averageCost = proposed.total_cost_eur / proposed.quantity;
        }
        const quantityUnits = quantityToSafeMicrounits(proposed.quantity);
        const remainingCostCents = moneyToSafeCents(proposed.total_cost_eur);
        const proceedsCents = moneyToSafeCents(proposed.total_proceeds_eur);
        const realizedCents = moneyToSafeCents(proposed.realized_gain_loss_eur);
        const soldCostCents = soldCost === null ? 0 : moneyToSafeCents(soldCost);
        const averageCostCents = averageCost === null ? 0 : moneyToSafeCents(averageCost);
        const previousRemainingCents = holdingRemainingCostCents.get(trade.ticker) ?? 0;
        const previousRealizedCents = holdingRealizedCents.get(trade.ticker) ?? 0;
        const previousActiveRemainingCents = previous && Math.abs(previous.quantity) >= 0.000001
          ? previousRemainingCents
          : 0;
        const proposedActiveRemainingCents = quantityUnits !== null && Math.abs(proposed.quantity) >= 0.000001
          ? remainingCostCents
          : 0;
        const nextPortfolioRemainingCents = remainingCostCents === null || proposedActiveRemainingCents === null
          ? null
          : replaceBoundedCents(portfolioRemainingCostCents, previousActiveRemainingCents, proposedActiveRemainingCents);
        const nextPortfolioRealizedCents = realizedCents === null
          ? null
          : replaceBoundedCents(portfolioRealizedCents, previousRealizedCents, realizedCents);

        if (
          quantityUnits === null || remainingCostCents === null || proceedsCents === null ||
          realizedCents === null || soldCostCents === null || averageCostCents === null ||
          nextPortfolioRemainingCents === null || nextPortfolioRealizedCents === null
        ) {
          const reason = fxReason("portfolio_arithmetic_overflow");
          reviewedTrades.push({ trade, reason, ordinal: tradeOrdinals.get(trade)! });
          portfolioWarnings.push(fxReviewWarning(trade.reference, reason));
          continue;
        }

        holdings.set(trade.ticker, proposed);
        holdingRemainingCostCents.set(trade.ticker, remainingCostCents);
        holdingRealizedCents.set(trade.ticker, realizedCents);
        portfolioRemainingCostCents = nextPortfolioRemainingCents;
        portfolioRealizedCents = nextPortfolioRealizedCents;
        acceptedReadyTrades.push({ trade, convertedTradeFee });
      }

      const positions = Array.from(holdings.values()).map(h => {
        const qtyHeld = quantityToSafeMicrounits(h.quantity)! / 1_000_000;
        const remainingCostCents = holdingRemainingCostCents.get(h.ticker)!;
        const realizedCents = holdingRealizedCents.get(h.ticker)!;
        return {
          ticker: renderPortfolioTicker(h.ticker),
          isin: renderPortfolioIsin(h.isin),
          quantity_held: qtyHeld,
          remaining_cost_eur: remainingCostCents / 100,
          avg_cost_per_unit: qtyHeld > 0.000001
            ? moneyToSafeCents(h.total_cost_eur / h.quantity)! / 100
            : null,
          total_proceeds_eur: moneyToSafeCents(h.total_proceeds_eur)! / 100,
          realized_gain_loss_eur: realizedCents / 100,
          buys: h.buy_count,
          sells: h.sell_count,
          fully_sold: Math.abs(h.quantity) < 0.000001,
        };
      });

      const previewed = positions.map(position => ({
        ...position,
        state: position.fully_sold ? "closed" as const : "active" as const,
      }));
      const legacyPositions = previewed.map(({ state: _state, ...position }) => position);
      const active = legacyPositions.filter((_position, index) => previewed[index]!.state === "active");
      const closed = legacyPositions.filter((_position, index) => previewed[index]!.state === "closed");
      reviewedTrades.sort((left, right) => left.ordinal - right.ordinal);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            booked_basis: acceptedReadyTrades.map(({ trade, convertedTradeFee }) =>
              bookedBasisTradeDto(trade, convertedTradeFee)),
            previewed,
            skipped: skippedTrades.map(skippedTradeDto),
            review_required: reviewedTrades.map(({ trade, reason }) =>
              reviewRequiredTradeDto(trade, reason)),
            active_holdings: active,
            closed_positions: closed,
            totals: {
              active_positions: active.length,
              total_remaining_cost_eur: portfolioRemainingCostCents / 100,
              total_realized_gain_loss_eur: portfolioRealizedCents / 100,
              closed_positions: closed.length,
            },
            ...(portfolioWarnings.length > 0 && { warnings: portfolioWarnings }),
            note: "This analytical WAC preview uses the intrinsic readiness classifier and default cash-equivalent policy. " +
              "It does not prove journals, gains, accounts, or duplicates are ready. " +
              "Run book_lightyear_trades as a dry run for authoritative booking readiness. " +
              "Cost basis is computed using weighted average cost; book_lightyear_trades and " +
              "parse_lightyear_capital_gains use FIFO for sell and tax reporting.",
          }),
        }],
      };
    }
  );
}
