import { normalizeOptionalReference } from "../camt/duplicate-identity.js";
import { summarizeEntries } from "../camt/parser.js";
import { capture, reject } from "../camt/preflight.js";
import { isStrictDate } from "../strict-date.js";
import { instantMs, tallinnDateOf, tallinnLocalTime } from "../settlement-time.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";

export { instantMs, tallinnDateOf, tallinnLocalTime };
import type {
  CamtBalance,
  CamtProvisionalRowOptIn,
  CamtParseResult,
  ImportRejectedField,
  ParsedCamtEntry,
} from "../camt/types.js";

// PURE adapter: the LHV MCP `get_account_statement` result (the `statement`
// object, or the whole `{ statement, success }` answer) → CamtParseResult, so
// the rows go through the CAMT import pipeline unchanged. No MCP, HTTP,
// filesystem, audit or environment module. `today` (Europe/Tallinn) is
// injected by the caller.

/** The bank-input format name of an LHV MCP statement. */
export const LHV_JSON_FORMAT = "lhv_json" as const;

/** The account currency this adapter supports (non-EUR LHV sub-accounts are out of scope). */
const LHV_ACCOUNT_CURRENCY = "EUR";

export interface LhvStatementPeriod {
  readonly from: string;
  readonly to: string;
  /**
   * Owner opt-in for a range ending today: the accountsTransactionId values
   * (bare or as `LHVT<id>`) of today's outgoing booked rows to create now
   * instead of holding them until tomorrow. Bound into the plan.
   */
  readonly provisional_row_ids?: readonly string[];
}

/** At most this many rows of today may be listed in `provisional_row_ids`. */
export const LHV_PROVISIONAL_ROW_IDS_MAX = 10;
/** One `provisional_row_ids` value: an accountsTransactionId, bare or as the bank reference `LHVT<id>`. */
export const LHV_PROVISIONAL_ROW_ID_PATTERN = /^(?:LHVT)?[1-9]\d{0,17}$/;

/** The bank references (`LHVT<id>`) of `provisional_row_ids`, sorted, without repeats. */
export function lhvProvisionalRowReferences(ids: readonly string[] | undefined): string[] {
  return [...new Set((ids ?? []).map(id => id.startsWith("LHVT") ? id : `LHVT${id}`))].sort();
}

export type LhvStatementRefusalCode =
  | "statement_period_required"
  | "statement_period_invalid"
  | "statement_period_not_applicable"
  | "provisional_row_ids_not_applicable"
  | "provisional_row_ids_invalid"
  | "lhv_statement_has_more"
  | "lhv_statement_row_outside_period"
  | "lhv_statement_duplicate_transaction_id"
  | "lhv_statement_unbalanced";

/** A whole-statement refusal: nothing is projected and no plan handle is issued. */
export class LhvStatementRefusedError extends Error {
  constructor(readonly code: LhvStatementRefusalCode, message: string) {
    super(message);
    this.name = "LhvStatementRefusedError";
  }
}

export type LhvStatementPreflightResult =
  | { ok: true; source: "lhv_json"; value: CamtParseResult }
  | { ok: false; source: "lhv_json"; rejected_fields: ImportRejectedField[] };

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

/** The statement object of an LHV MCP answer: `{ statement: {...} }` or the statement itself. */
function statementObject(parsed: unknown): JsonRecord | undefined {
  const root = asRecord(parsed);
  if (!root) return undefined;
  const inner = asRecord(root.statement);
  const candidate = inner ?? root;
  return typeof candidate.iban === "string" && Array.isArray(candidate.transactions) && typeof candidate.hasMore === "boolean"
    ? candidate
    : undefined;
}

/**
 * Strict content probe: the text is a JSON object shaped like an LHV MCP
 * statement (an `iban` string, a `transactions` array and a `hasMore` boolean,
 * at the top level or under `statement`). Returns the statement IBAN, else
 * undefined. Never throws.
 */
export function probeLhvStatementJson(text: string): { iban: string } | undefined {
  const trimmed = text.replace(/^﻿/, "").trimStart();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const statement = statementObject(JSON.parse(trimmed));
    return statement ? { iban: statement.iban as string } : undefined;
  } catch {
    return undefined;
  }
}

/** Cents of a JSON money number with at most two decimals, else undefined. */
function moneyCents(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const cents = Math.round(value * 100);
  return Math.abs(cents - value * 100) < 1e-6 && Number.isSafeInteger(cents) ? cents : undefined;
}

function sourceText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = stripSandboxMarkers(value);
  return text.trim() ? text : undefined;
}

function shown(value: unknown): unknown {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Validates `statement_period` against today (Europe/Tallinn). */
export function validateLhvStatementPeriod(period: LhvStatementPeriod | undefined, today: string): LhvStatementPeriod {
  if (period === undefined) {
    throw new LhvStatementRefusedError(
      "statement_period_required",
      "An LHV MCP statement needs statement_period { from, to }: the dateFrom and dateTo you passed to get_account_statement.",
    );
  }
  if (!isStrictDate(period.from) || !isStrictDate(period.to) || period.from > period.to || period.to > today) {
    throw new LhvStatementRefusedError(
      "statement_period_invalid",
      `statement_period must satisfy from ≤ to ≤ today (${today}) with real YYYY-MM-DD dates.`,
    );
  }
  const ids = period.provisional_row_ids;
  if (ids !== undefined) {
    if (ids.length === 0 || ids.length > LHV_PROVISIONAL_ROW_IDS_MAX || ids.some(id => !LHV_PROVISIONAL_ROW_ID_PATTERN.test(id))) {
      throw new LhvStatementRefusedError(
        "provisional_row_ids_invalid",
        `statement_period.provisional_row_ids must list 1–${LHV_PROVISIONAL_ROW_IDS_MAX} LHV transaction ids (accountsTransactionId, bare or as LHVT<id>).`,
      );
    }
    if (period.from !== today || period.to !== today) {
      throw new LhvStatementRefusedError(
        "provisional_row_ids_not_applicable",
        `statement_period.provisional_row_ids applies only to a statement of today alone (dateFrom = dateTo = ${today}); this range is ${period.from}..${period.to}. ` +
        "Import the days before today as a closed range without provisional_row_ids, then fetch today alone for the listed rows.",
      );
    }
  }
  return period;
}

interface LhvBalance {
  readonly type: string;
  readonly ms: number;
  readonly cents: number;
  readonly currency: string;
}

function readBalances(statement: JsonRecord, rejected: ImportRejectedField[]): LhvBalance[] {
  const raw = statement.balances;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    capture(rejected, () => reject("lhv:statement", "balances", shown(raw), "balances must be an array"));
    return [];
  }
  const balances: LhvBalance[] = [];
  raw.forEach((item, index) => {
    const rowId = `lhv:balance:${index + 1}`;
    const record = asRecord(item);
    if (!record) {
      capture(rejected, () => reject(rowId, "balance", shown(item), "A balance must be an object"));
      return;
    }
    const type = typeof record.balanceType === "string" ? record.balanceType : undefined;
    const ms = instantMs(typeof record.referenceDtime === "string" ? record.referenceDtime : undefined);
    const cents = moneyCents(record.amount);
    const currency = typeof record.currency === "string" && /^[A-Z]{3}$/.test(record.currency) ? record.currency : undefined;
    if (type === undefined) capture(rejected, () => reject(rowId, "balanceType", shown(record.balanceType), "Missing balance type"));
    if (ms === undefined) capture(rejected, () => reject(rowId, "referenceDtime", shown(record.referenceDtime), "Expected an ISO date-time with an offset"));
    if (cents === undefined) capture(rejected, () => reject(rowId, "amount", shown(record.amount), "Expected a number with at most two decimals"));
    if (currency === undefined) capture(rejected, () => reject(rowId, "currency", shown(record.currency), "Expected a three-letter ISO currency code"));
    if (type !== undefined && ms !== undefined && cents !== undefined && currency !== undefined) {
      balances.push({ type, ms, cents, currency });
    }
  });
  return balances;
}

function camtBalance(balance: LhvBalance, date: string): CamtBalance {
  return {
    amount: Math.abs(balance.cents) / 100,
    currency: balance.currency,
    direction: balance.cents < 0 ? "DBIT" : "CRDT",
    date,
  };
}

function mapTransaction(item: unknown, index: number, rejected: ImportRejectedField[]): ParsedCamtEntry | undefined {
  const rowId = `lhv:tx:${index + 1}`;
  const row = asRecord(item);
  if (!row) {
    capture(rejected, () => reject(rowId, "transaction", shown(item), "A transaction must be an object"));
    return undefined;
  }
  const rawDirection = row.direction;
  const direction = rawDirection === "DEBIT" ? "DBIT" : rawDirection === "CREDIT" ? "CRDT" : undefined;
  if (!direction) capture(rejected, () => reject(rowId, "direction", shown(rawDirection), "direction must be DEBIT or CREDIT"));
  const settlement = typeof row.settlementDtime === "string" ? row.settlementDtime : undefined;
  const ms = instantMs(settlement);
  if (ms === undefined) capture(rejected, () => reject(rowId, "settlementDtime", shown(row.settlementDtime), "Expected an ISO date-time with an offset and at most 9 fraction digits"));
  const cents = moneyCents(row.amount);
  if (cents === undefined || cents === 0) {
    capture(rejected, () => reject(rowId, "amount", shown(row.amount), "Expected a non-zero number with at most two decimals"));
  } else if (direction && (direction === "DBIT") !== (cents < 0)) {
    capture(rejected, () => reject(rowId, "amount", shown(row.amount), "The amount sign does not match the direction (DEBIT must be negative, CREDIT positive)"));
  }
  const currency = typeof row.currency === "string" && /^[A-Z]{3}$/.test(row.currency) ? row.currency : undefined;
  if (!currency) capture(rejected, () => reject(rowId, "currency", shown(row.currency), "Expected a three-letter ISO currency code"));
  const rawId = row.accountsTransactionId;
  const transactionId = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
    ? String(rawId)
    : typeof rawId === "string" && /^[1-9]\d{0,17}$/.test(rawId) ? rawId : undefined;
  if (!transactionId) capture(rejected, () => reject(rowId, "accountsTransactionId", shown(rawId), "Expected a positive integer transaction id"));
  const rawReference = row.customerReference;
  if (rawReference !== null && rawReference !== undefined && typeof rawReference !== "string") {
    capture(rejected, () => reject(rowId, "customerReference", shown(rawReference), "customerReference must be a string or null"));
  }
  if (row.description !== null && row.description !== undefined && typeof row.description !== "string") {
    capture(rejected, () => reject(rowId, "description", shown(row.description), "description must be a string or null"));
  }
  const paymentData = row.paymentData;
  if (paymentData !== null && paymentData !== undefined && !asRecord(paymentData)) {
    capture(rejected, () => reject(rowId, "paymentData", shown(paymentData), "paymentData must be an object or null"));
  }
  // The counterparty fields are read, never guessed: a wrong type would drop
  // the name or IBAN silently, so it rejects the row.
  for (const role of ["creditor", "debtor"] as const) {
    const rawParty = asRecord(paymentData)?.[role];
    if (rawParty === null || rawParty === undefined) continue;
    const partyRecord = asRecord(rawParty);
    if (!partyRecord) {
      capture(rejected, () => reject(rowId, `paymentData.${role}`, shown(rawParty), `paymentData.${role} must be an object or null`));
      continue;
    }
    for (const field of ["name", "accountNo"] as const) {
      const value = partyRecord[field];
      if (value !== null && value !== undefined && typeof value !== "string") {
        capture(rejected, () => reject(rowId, `paymentData.${role}.${field}`, shown(value), `paymentData.${role}.${field} must be a string or null`));
      }
    }
  }
  if (!direction || ms === undefined || cents === undefined || cents === 0 || (direction === "DBIT") !== (cents < 0) || !currency || !transactionId) {
    return undefined;
  }

  // The counterparty: the creditor of an outgoing row, the debtor of an
  // incoming one. Card rows carry no paymentData (no counterparty).
  const party = asRecord(asRecord(paymentData)?.[direction === "DBIT" ? "creditor" : "debtor"]);
  const counterpartyIban = sourceText(party?.accountNo)?.trim();
  const counterpartyName = sourceText(party?.name)?.trim();
  const description = sourceText(row.description);
  const reference = normalizeOptionalReference(sourceText(rawReference));
  const date = tallinnDateOf(ms);
  const entry: ParsedCamtEntry = {
    date,
    amount: Math.abs(cents) / 100,
    currency,
    direction,
    leg_index: 0,
    source: "lhv",
    settlement_time: settlement!,
    ...(counterpartyName ? { counterparty_name: counterpartyName } : {}),
    ...(counterpartyIban ? { counterparty_iban: counterpartyIban } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(reference !== undefined ? { reference_number: reference } : {}),
    bank_reference: `LHVT${transactionId}`,
    ...(currency !== LHV_ACCOUNT_CURRENCY
      ? {
          hold: {
            code: "lhv_currency_mismatch",
            note: `${rowId} is in ${currency}, not the account currency ${LHV_ACCOUNT_CURRENCY}; it was not created. Book it by hand from the bank statement.`,
          },
        }
      : {}),
    duplicate: false,
    duplicate_transaction_ids: [],
  };
  return entry;
}

/** null, undefined, an empty string, array or object. */
function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  const record = asRecord(value);
  return record !== undefined && Object.keys(record).length === 0;
}

/** The values of a row's status fields that mean booked. The LHV MCP transactions carry no status field today. */
const BOOKED_STATUSES: ReadonlySet<unknown> = new Set(["BOOKED", "BOOK"]);

/**
 * `provisional_row_ids`: flags each listed row of today that is booked (a
 * `transactions` row; a status field, if the bank ever sends one, must say
 * booked; no non-empty reservation or authorisation field), outgoing, in EUR
 * and not a split leg. The bank reference is unique
 * in the statement (checked before). Every other listed id is returned as held
 * with its reason; the projection applies the ledger checks.
 */
function markProvisionalOptIn(
  entries: ParsedCamtEntry[],
  rawRows: ReadonlyMap<ParsedCamtEntry, JsonRecord>,
  references: readonly string[],
  today: string,
): CamtProvisionalRowOptIn {
  const held: Array<{ bank_reference: string; reason: string }> = [];
  for (const reference of references) {
    const index = entries.findIndex(entry => entry.bank_reference === reference);
    const entry = entries[index];
    const refuse = (why: string) => held.push({ bank_reference: reference, reason: `${reference} was listed in provisional_row_ids but ${why} Not created.` });
    if (entry === undefined) {
      refuse("is not a booked transaction of this statement (a pending card reservation is never created).");
      continue;
    }
    const raw = rawRows.get(entry) ?? {};
    const unbooked = Object.keys(raw).some(key => /status/i.test(key) && !BOOKED_STATUSES.has(raw[key]));
    const reserved = Object.keys(raw).some(key => /reserv|authori[sz]/i.test(key) && !isEmptyValue(raw[key]));
    if (entry.date !== today) refuse(`is dated ${entry.date}, not today (${today}); only today's rows can be listed.`);
    else if (entry.direction !== "DBIT") refuse("is an incoming payment; only an outgoing payment of today can be created before the day ends.");
    else if (entry.currency !== LHV_ACCOUNT_CURRENCY) refuse(`is in ${entry.currency}, not ${LHV_ACCOUNT_CURRENCY}.`);
    else if (entry.hold !== undefined) refuse("is held for review.");
    else if (unbooked) refuse("carries a status other than booked (pending or unknown).");
    else if (reserved) refuse("carries reservation or authorisation data (it may still be pending).");
    else if (entry.leg_count !== undefined) refuse("is part of a split entry.");
    else entries[index] = { ...entry, provisional_opt_in: true };
  }
  return { requested: references, held };
}

/**
 * Validates an LHV MCP statement and maps it to a CamtParseResult. Malformed
 * rows are accumulated as rejected fields (like the CAMT preflight); the
 * whole-statement refusals (period, hasMore, a row outside the period, the
 * closed-range balance gate) throw LhvStatementRefusedError.
 */
export function preflightLhvStatementJson(
  text: string,
  period: LhvStatementPeriod | undefined,
  today: string,
): LhvStatementPreflightResult {
  const validPeriod = validateLhvStatementPeriod(period, today);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error("The LHV statement is not valid JSON.");
  }
  const statement = statementObject(parsed);
  if (!statement) throw new Error("The JSON is not an LHV MCP statement (expected iban, transactions and hasMore).");
  if (statement.hasMore !== false) {
    throw new LhvStatementRefusedError(
      "lhv_statement_has_more",
      "The LHV statement says hasMore=true: some rows of the range are missing. Fetch shorter date ranges (limit 10000) until hasMore is false, and import each one.",
    );
  }
  const rejected: ImportRejectedField[] = [];
  const iban = (statement.iban as string).trim();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/.test(iban)) {
    capture(rejected, () => reject("lhv:statement", "iban", iban, "Expected an IBAN"));
  }
  const entries: ParsedCamtEntry[] = [];
  const rawRows = new Map<ParsedCamtEntry, JsonRecord>();
  (statement.transactions as unknown[]).forEach((item, index) => {
    const entry = mapTransaction(item, index, rejected);
    if (entry) {
      entries.push(entry);
      rawRows.set(entry, item as JsonRecord);
    }
  });
  const balances = readBalances(statement, rejected);
  if (rejected.length > 0) return { ok: false, source: "lhv_json", rejected_fields: rejected };

  // One accountsTransactionId is one movement: two rows carrying it (equal or
  // not) cannot both be booked, and which one is right cannot be told.
  const seenIds = new Set<string>();
  const repeatedIds = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.bank_reference!)) repeatedIds.add(entry.bank_reference!);
    seenIds.add(entry.bank_reference!);
  }
  if (repeatedIds.size > 0) {
    throw new LhvStatementRefusedError(
      "lhv_statement_duplicate_transaction_id",
      `The LHV statement carries ${repeatedIds.size} accountsTransactionId value(s) on more than one row. Fetch the statement again and pass it unchanged.`,
    );
  }

  const outside = entries.filter(entry => entry.date < validPeriod.from || entry.date > validPeriod.to).length;
  if (outside > 0) {
    throw new LhvStatementRefusedError(
      "lhv_statement_row_outside_period",
      `${outside} row(s) of the LHV statement fall outside statement_period ${validPeriod.from}..${validPeriod.to}. Pass the dateFrom and dateTo the statement was fetched with.`,
    );
  }

  // Balance gate (closed range): the statement must carry its EUR opening and
  // closing balances at the expected reference times, and opening + the signed
  // booked EUR rows must equal the closing balance. This catches a row dropped
  // in the model-mediated handover. A range ending today is provisional. A
  // multi-currency account lists a balance per currency: only the EUR ones
  // count, and a row in another currency is outside the EUR sum (it is held as
  // lhv_currency_mismatch, never created).
  const provisional = validPeriod.to === today;
  const starting = balances.filter(balance => balance.type === "STARTING_BALANCE" && balance.currency === LHV_ACCOUNT_CURRENCY);
  const final = balances.filter(balance => balance.type === "FINAL_BALANCE" && balance.currency === LHV_ACCOUNT_CURRENCY);
  if (!provisional) {
    const unbalanced = (detail: string) => new LhvStatementRefusedError(
      "lhv_statement_unbalanced",
      `The LHV statement for ${validPeriod.from}..${validPeriod.to} cannot be proven complete: ${detail} ` +
      "Fetch it again with includeBalances: true and pass the whole statement unchanged.",
    );
    if (starting.length !== 1 || final.length !== 1) throw unbalanced("it must carry exactly one EUR STARTING_BALANCE and one EUR FINAL_BALANCE.");
    const [open, close] = [starting[0]!, final[0]!];
    if (tallinnLocalTime(open.ms) !== `${validPeriod.from} 00:00:00.000`) throw unbalanced("the STARTING_BALANCE is not taken at the start of the first day.");
    if (tallinnLocalTime(close.ms) !== `${validPeriod.to} 23:59:59.999`) throw unbalanced("the FINAL_BALANCE is not taken at the end of the last day.");
    const movement = entries.filter(entry => entry.currency === LHV_ACCOUNT_CURRENCY)
      .reduce((sum, entry) => sum + (entry.direction === "CRDT" ? 1 : -1) * Math.round(entry.amount * 100), 0);
    if (open.cents + movement !== close.cents) {
      throw unbalanced(`opening balance + booked EUR rows ≠ closing balance (difference ${((close.cents - open.cents - movement) / 100).toFixed(2)} EUR).`);
    }
  }

  const optIn = provisional && validPeriod.provisional_row_ids !== undefined
    ? markProvisionalOptIn(entries, rawRows, lhvProvisionalRowReferences(validPeriod.provisional_row_ids), today)
    : undefined;

  return {
    ok: true,
    source: "lhv_json",
    value: {
      statement_metadata: {
        source: "lhv_mcp",
        iban,
        currency: LHV_ACCOUNT_CURRENCY,
        bank_name: "LHV",
        period: { from: validPeriod.from, to: validPeriod.to },
        ...(provisional ? { provisional_day: validPeriod.to } : {}),
        ...(optIn !== undefined ? { provisional_row_opt_in: optIn } : {}),
        ...(starting.length === 1 ? { opening_balance: camtBalance(starting[0]!, validPeriod.from) } : {}),
        ...(!provisional && final.length === 1 ? { closing_balance: camtBalance(final[0]!, validPeriod.to) } : {}),
      },
      entries,
      summary: summarizeEntries(entries),
    },
  };
}
