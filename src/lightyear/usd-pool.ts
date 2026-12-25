import { compareOrder, eventOrder, statementDayOf, type PoolOrder } from "./pool-order.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { withOwnedFileLock } from "../file-lock.js";
import { getBundleRecordIdentity } from "../accounting-rules.js";
import { createConnectionScopedBundleStore, type ConnectionScopedBundleStore, type ConditionalConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { isNotFoundHttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { checkJournalDetail, listedJournalConflicts, type JournalCheck, type JournalExpectation, type PoolPosting } from "./journal-evidence.js";
import {
  checkStatementCompleteness,
  checkSweeps,
  poolSourceDigest,
  type PoolStatementRow,
  type StatementPoolEvent,
} from "./pool-statement.js";

/**
 * USD cash-equivalent pool (plan WP-C C2, owner Q1/Q3/Q13).
 *
 * All USD held at Lightyear — as cash or as ICSUSSDP units at 1.00 — sits in
 * the broker account/dimension at its EUR carrying value. The pool's carrying
 * value is tracked ONLY from its own event log (USD quantity and booked EUR
 * deltas) starting at an owner-approved opening checkpoint, never from the
 * ledger balance of the broker account (no plug).
 *
 * One pool per {@link PoolKey}, one serialized async lock per pool
 * ({@link withUsdPoolLock}), one shared validator ({@link validateUsdPool}).
 * Every pool-touching execute runs recover → validate → intent → create →
 * readback → commit inside the lock; an intent without a commit blocks the
 * pool until {@link recoverUsdPoolIntents} resolves it (journals are never
 * recreated by recovery).
 */

export interface PoolKey {
  connection_fingerprint: string;
  /** Lightyear account id from the statement file name (e.g. EXAMPLE) or the `lightyear_account` argument. */
  lightyear_account: string;
  broker_account: number;
  broker_dimension_id: number | null;
  currency: "USD";
}

export type UsdPoolEventKind = "distribution_in" | "sell_in" | "buy_relief" | "conversion_out" | "conversion_in" | "revaluation";

export interface UsdPoolCheckpoint {
  record: "checkpoint";
  pool_key: PoolKey;
  kind: "opening" | "revaluation";
  /** End of this day (statement time, UTC). */
  as_of: string;
  ts: number;
  usd_cents: number;
  eur_cents: number;
  /** EUR booked by the revaluation journal (0 for an opening or a journal-free checkpoint). */
  fx_cents: number;
  journal_id: number | null;
  document_number: string | null;
  /** ECB rate string (foreign per EUR) the checkpoint was valued at. */
  rate: string;
  rate_date: string;
  /** Opening checkpoints only: stored through a reviewed plan (owner approval). */
  approved?: true;
  /** Opening checkpoints that start the bookings of the account (start-line.ts). Openings of versions up to 0.64 have none. */
  start_line?: true;
  /** An opening at the EUR value that the earlier records or the owner give this USD, instead of the ECB value of the day. */
  basis?: "carried" | "owner";
  /** Canonical postings of the revaluation journal ([] for an opening or a journal-free checkpoint). */
  postings?: PoolPosting[];
  /** Approved effective date of the revaluation journal; readback, recovery and validation require it. */
  effective_date?: string;
  recorded_at: string;
}

export interface UsdPoolEvent {
  /** Sales booked from a gains report: the cost method the report was exported with. */
  gains_method?: "fifo" | "weighted_average";
  /** Approved title when this event also reserved an individual trade. */
  trade_title?: string;
  /** Shared draft identity for a month. Member timestamps still order the USD ledger. */
  mixed_title?: string;
  mixed_zero_evidence?: ConversionEvidence;
  /** Explicit fee policy of a reviewed buy, retained even on recovered intents. */
  reporting_method?: "efs_micro_abridged_cost" | "efs_fair_value";
  record: "event";
  pool_key: PoolKey;
  ref: string;
  ts: number;
  kind: UsdPoolEventKind;
  usd_cents: number;
  eur_cents: number;
  document_number: string;
  journal_id: number | null;
  /** Net broker-dimension posting the journal must carry (D positive, C negative). */
  journal_broker_net_cents: number;
  state: "intent" | "committed";
  /** Revaluation intents carry the checkpoint they commit. */
  checkpoint?: UsdPoolCheckpoint;
  /** Canonical postings of the approved command ([] for a journal-free event). Required (r2: no legacy records). */
  postings?: PoolPosting[];
  /** Journal-free conversions only: the proof captured at approval (plan §2, r1 #5). */
  source_evidence?: ConversionEvidence;
  evidence_digest?: string;
  /** The entries made by hand that book it, as the owner said. It has no journal of these tools (covered-movements.ts). */
  covered_by?: number[];
  /** Approved effective date of the journal (YYYY-MM-DD); readback, recovery and validation require it. */
  effective_date?: string;
  /** Normalized source rows at logging (poolSourceDigest): a later statement covering the day must reproduce them. */
  source_digest?: string;
  recorded_at: string;
}

export type UsdPoolRecord = UsdPoolEvent | UsdPoolCheckpoint;

export { canonicalPoolPostings, isEurJournal, type PoolPosting } from "./journal-evidence.js";

/** A statement leg of a conversion, as normalized for journal-free evidence (amounts signed as on the statement). */
export interface ConversionLegEvidence {
  ccy: string;
  gross_cents: number;
  fee_cents: number;
  net_cents: number;
  fx_rate: string;
}

export interface ConversionEvidence {
  ref: string;
  ts: number;
  date_string: string;
  /** Both legs, sorted by currency. */
  legs: ConversionLegEvidence[];
  /** Replayed state before a conversion out of the pool. Zero for one into it, which does not depend on the state. */
  state_before: { usd_cents: number; eur_cents: number };
  /** EUR leaving the pool; negative for a conversion into it. */
  relief_eur_cents: number;
  fee_eur_cents: 0;
  fx_eur_cents: 0;
}

/** The validated, replayed history a plan is built on. */
export interface UsdPoolSnapshot {
  pool_key: PoolKey;
  opening: UsdPoolCheckpoint;
  /** Latest verified checkpoint ordered before the requested point. */
  base: UsdPoolCheckpoint;
  /** Committed events after `base` and before the requested point, in order. */
  events: UsdPoolEvent[];
  snapshot_digest: string;
}

export type UsdPoolReviewCode =
  | "usd_pool_unavailable"
  | "usd_pool_account_unknown"
  | "usd_pool_target_mismatch"
  | "usd_pool_checkpoint_missing"
  | "usd_pool_chain_broken"
  | "usd_pool_month_not_effective"
  | "usd_pool_backdated_event"
  | "usd_pool_uncertain_outcome"
  | "usd_pool_event_mismatch"
  | "usd_pool_event_unregistered"
  | "usd_pool_prerequisite_unbooked"
  | "usd_pool_unsupported_event"
  | "usd_pool_sweep_booked"
  | "usd_pool_insufficient"
  | "usd_pool_prerequisite_failed"
  | "usd_pool_validation_unavailable"
  | "usd_pool_checkpoint_after_date"
  | "usd_pool_statement_gap"
  | "usd_pool_quantity_mismatch"
  | "usd_pool_fund_price_not_stable"
  | "usd_pool_opening_replay_unproven"
  | "usd_pool_opening_exists"
  | "usd_pool_opening_day"
  | "usd_pool_before_opening"
  | "usd_pool_row_unplaceable"
  | "usd_pool_source_changed"
  | "usd_pool_source_unbound";

export const USD_POOL_REVIEW_MESSAGES: Record<UsdPoolReviewCode, string> = {
  usd_pool_unavailable: "Cannot check prior Lightyear bookings. Restore the company's rules folder (EARVELDAJA_RULES_DIR, or the .data folder beside EARVELDAJA_RULES_FILE) including its USD history, then preview again. Reconcile existing bookings before proceeding. Never reset history to clear a hold.",
  usd_pool_account_unknown: "The Lightyear account could not be read from the statement file name (AccountStatement-LY-<ACCOUNT>-…); pass lightyear_account.",
  usd_pool_target_mismatch: "This Lightyear account already has a USD pool on another broker account/dimension; nothing is booked to a second pool.",
  usd_pool_checkpoint_missing: "The USD pool has no approved opening checkpoint yet; run book_lightyear_fx_revaluation with mode \"opening\" first.",
  usd_pool_chain_broken: "A journal the USD pool's history depends on was edited, deleted or no longer matches the pool log, so the carrying value cannot be proven.",
  usd_pool_month_not_effective: "These USD movements are booked together at month end. Choose that month-end date or a later date for the USD valuation.",
  usd_pool_backdated_event: "A later buy relief, USD→EUR conversion or checkpoint is already committed in the USD pool; booking this earlier event would change it. Nothing is booked. To go on, book it by hand (create_journal, document_number LY: followed by its reference). Then start the USD pool again after the later movements: run book_lightyear_fx_revaluation with mode \"opening\", the same statement and their last day as as_of.",
  usd_pool_uncertain_outcome: "An earlier pool booking has an uncertain outcome (intent without commit). Check the journal and preview again using the original account and statement.",
  usd_pool_event_mismatch: "The recorded USD pool journal is missing or no longer matches the approved entry.",
  usd_pool_event_unregistered: "A journal logged in the USD pool is still an unregistered draft; confirm it before revaluing.",
  usd_pool_prerequisite_unbooked: "A USD pool event on the statement (a retained USD distribution, a USD sale, a USD purchase or a conversion between EUR and USD) is not logged in the USD pool yet. If it is not booked at all, book it with these tools first. If the detail says it was booked outside the pool log (by hand), it can no longer be logged, and this and every later pool booking is refused: to unblock, keep that hand booking and then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand).",
  usd_pool_unsupported_event: "The statement holds a USD movement without a EUR amount to book (a USD deposit, withdrawal or fee, or a conversion that is not between EUR and USD with both of its rows); it and every later USD booking are held. To unblock: book this movement by hand (create_journal, document_number LY: followed by the reference), then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand).",
  usd_pool_sweep_booked: "A cash-fund sweep row was booked as a journal that moves the broker account; the pool cannot be replayed, and this and every later pool booking is refused. Delete or correct that journal if it is wrong; otherwise then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand).",
  usd_pool_insufficient: "The USD pool holds less USD than this buy or conversion takes from it.",
  usd_pool_prerequisite_failed: "An earlier USD pool command in this plan is not bookable, so later pool commands are not booked either.",
  usd_pool_validation_unavailable: "The USD pool journals could not be read completely; nothing is accepted.",
  usd_pool_checkpoint_after_date: "The USD pool already has a checkpoint after this date; revaluation is never back-dated.",
  usd_pool_statement_gap: "The reading does not cover every day since the last USD pool checkpoint. Use one that starts by the day after it. Or first value the USD at the end of the day before this one starts (book_lightyear_fx_revaluation), with a statement that covers that time.",
  usd_pool_quantity_mismatch: "The replayed USD pool quantity differs from the holding Lightyear shows for this date; nothing is booked.",
  usd_pool_fund_price_not_stable: "An ICSUSSDP row is not priced at exactly 1.00, so its units cannot be valued as USD cash.",
  usd_pool_opening_replay_unproven: "Replaying the statement drives USD cash or ICSUSSDP units negative, so it does not start from an empty USD position.",
  usd_pool_opening_exists: "The USD pool already has an opening, and it is not blocked by a statement row it cannot book before the end of this day (or it holds a record dated after this day), so the opening cannot be replaced. A new opening is accepted only past such a blocking row (an unsupported row, a row without an exact fingerprint, or a USD sale without its capital-gains row — pass capital_gains_file to prove that one) and after every record the pool holds.",
  usd_pool_opening_day: "The USD pool has to start again on another day than as_of.",
  usd_pool_before_opening: "This USD movement is dated on or before the day the USD pool starts, so the starting balance already holds its USD. It is not booked here. If the books do not hold it yet, book it by hand (create_journal, document_number LY: followed by its reference).",
  usd_pool_source_changed: "The statement now shows a USD pool row already logged in the USD pool with another time, role or USD amount than when it was logged; this and every later pool booking is refused until the difference is reviewed.",
  usd_pool_source_unbound: "The statement rows of this USD pool row cannot be fingerprinted exactly (an amount is not a whole number of cents), so a later statement could not be checked against it; it is not booked, and this and every later pool booking is refused — booking it by hand alone does not clear it. To unblock: book this movement by hand (create_journal, document_number LY: followed by the reference), then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand). If that opening reports usd_pool_opening_replay_unproven because the same amount is finer than a cent, the statement cannot be replayed: ask Lightyear for a corrected statement.",
  usd_pool_row_unplaceable: "A USD row of the statement has no valid date and time, so its place in the USD pool's history is unknown; no pool booking or revaluation is made from this statement.",
};

export type UsdPoolFailure = { ok: false; code: UsdPoolReviewCode; detail?: string; deletedCheckpointId?: number; eventJournalIssue?: true };
export type UsdPoolResult<T> = { ok: true; value: T } | UsdPoolFailure;

export function poolCandidateGuidance(candidates: Iterable<number | undefined>): string {
  const ids = [...new Set(candidates)].filter(id => id != null && Number.isSafeInteger(id) && id > 0);
  return ids.length
    ? `Journal ${ids.slice(0, 10).join(", ")} observed during booking or recovery. Use get_journal to reconcile the original IDs against the approved entries. Do not recreate, confirm, or edit history manually.`
    : USD_POOL_REVIEW_MESSAGES.usd_pool_uncertain_outcome;
}

/** Pool references and document numbers may contain arbitrary CSV text. */
export function eventJournalGuidance(id: number): string {
  const source = Number.isSafeInteger(id) && id > 0
    ? `Journal ${id} is recorded in USD pool history. Check it with get_journal against the approved posting.`
    : "The recorded USD pool journal ID is invalid. Stop for manual reconciliation.";
  return `${source} Do not recreate or confirm it, reopen the pool or edit history manually. Reconcile this and all later postings. If history needs repair, preview a verified export from before this event via accounting_data_transfer with lightyear-usd-pool.json in replace_state_stores. Obtain separate owner approval before restoring. Without verified history, stop for manual reconciliation.`;
}

export function deletedCheckpointFailure(id: number): UsdPoolFailure {
  return {
    ok: false, code: "usd_pool_chain_broken", deletedCheckpointId: id,
    detail: `Journal ${id} was deleted. Its checkpoint remains. Reconcile all later postings. Preview a verified export from before that checkpoint via accounting_data_transfer with lightyear-usd-pool.json in replace_state_stores. Obtain separate owner approval before restoring. Without verified history, stop for manual reconciliation. Do not recreate the journal or edit the pool manually.`,
  };
}

export const USD_POOL_STORE_FILE = "lightyear-usd-pool.json";

export function poolKeyId(key: PoolKey): string {
  return JSON.stringify([key.connection_fingerprint, key.lightyear_account, key.broker_account, key.broker_dimension_id, key.currency]);
}

function samePool(a: PoolKey, b: PoolKey): boolean {
  return poolKeyId(a) === poolKeyId(b);
}

export function usdPoolRecordKey(record: UsdPoolRecord): string {
  return record.record === "event"
    ? `e\u0000${poolKeyId(record.pool_key)}\u0000${record.ref}`
    : `c\u0000${poolKeyId(record.pool_key)}\u0000${record.kind}\u0000${record.as_of}`;
}

export type UsdPoolStore = ConnectionScopedBundleStore<UsdPoolRecord> &
  Partial<Pick<ConditionalConnectionScopedBundleStore<UsdPoolRecord>, "upsertIf">> &
  /** In-memory store of a simulation, which must not touch the company's files. */
  { simulated?: true };

/** Call under the pool lock. Only recovery/commit may replace an existing
 * event. The file store checks again against disk inside its bundle lock. */
export function insertPoolEvent(store: UsdPoolStore, event: UsdPoolEvent): boolean {
  const key = usdPoolRecordKey(event);
  const absent = (records: readonly UsdPoolRecord[]) => !records.some(record => usdPoolRecordKey(record) === key)
    && (event.kind === "revaluation" || !statementReferences(records).has(event.ref));
  if (store.upsertIf) return store.upsertIf([event], absent);
  const records = store.read();
  if (!records || !absent(records)) return false;
  store.upsert([event]);
  return true;
}

/** Input is ownership-filtered by the bundle store. LY references belong to
 * the company, balances to a pool. LY-FX revaluations use a separate namespace. */
export function statementReferences(records: readonly UsdPoolRecord[]): Map<string, UsdPoolEvent> {
  const index = new Map<string, UsdPoolEvent>();
  for (const record of records) {
    if (record.record !== "event" || record.kind === "revaluation") continue;
    if (index.get(record.ref)?.state !== "intent") index.set(record.ref, record);
  }
  return index;
}

export { poolConnectionIdentity } from "./connection-identity.js";

export class UsdPoolRebindError extends Error {
  constructor(
    readonly reason: "invalid_pool_key" | "multiple_histories" | "duplicate_record" | "checkpoint_mismatch" | "invalid_trade_title",
    readonly recordIndex: number,
    message: string,
  ) {
    super(message);
    this.name = "UsdPoolRebindError";
  }
}

function validateTradeTitle(record: UsdPoolRecord, index: number): void {
  if (record.record === "event" && record.gains_method !== undefined && (record.kind !== "sell_in" || !["fifo", "weighted_average"].includes(record.gains_method))) {
    throw new UsdPoolRebindError("invalid_trade_title", index, "Invalid cost method of a Lightyear USD sale.");
  }
  if (record.record !== "event" || record.trade_title === undefined) return;
  const kind = record.kind === "buy_relief" ? "Buy" : record.kind === "sell_in" ? "Sell" : undefined;
  if (!kind || record.mixed_title !== undefined || typeof record.trade_title !== "string" ||
      !record.trade_title.startsWith("Lightyear " + kind + ": ") ||
      (record.reporting_method && !record.trade_title.endsWith(" [" + record.reporting_method + "]"))) {
    throw new UsdPoolRebindError("invalid_trade_title", index, "Invalid Lightyear USD trade title.");
  }
}

/** Call only on ownership-filtered rows or after import's company/server checks. */
export function rebindUsdPoolRecords(records: readonly UsdPoolRecord[], identity: string): UsdPoolRecord[] {
  const sources = new Map<string, string>();
  const keys = new Set<string>();
  return records.map((record, index) => {
    const original = record?.pool_key;
    if (!original || typeof original.connection_fingerprint !== "string" || !original.connection_fingerprint ||
        typeof original.lightyear_account !== "string" || !/^[A-Z0-9]{3,32}$/.test(original.lightyear_account) ||
        original.currency !== "USD" || !Number.isSafeInteger(original.broker_account) ||
        (original.broker_dimension_id !== null && !Number.isSafeInteger(original.broker_dimension_id))) {
      throw new UsdPoolRebindError("invalid_pool_key", index, "Invalid Lightyear USD pool key.");
    }
    validateTradeTitle(record, index);
    const pool_key = { ...original, connection_fingerprint: identity };
    const target = poolKeyId(pool_key);
    const previous = sources.get(target);
    if (previous !== undefined && previous !== original.connection_fingerprint) {
      throw new UsdPoolRebindError("multiple_histories", index, "Multiple Lightyear histories map to the same USD pool. Reconcile them before continuing.");
    }
    sources.set(target, original.connection_fingerprint);
    const rebound = { ...record, pool_key };
    if (rebound.record === "event" && rebound.checkpoint !== undefined) {
      if (!rebound.checkpoint?.pool_key || !samePool(rebound.checkpoint.pool_key, original)) {
        throw new UsdPoolRebindError("checkpoint_mismatch", index, "The Lightyear event checkpoint belongs to a different USD pool.");
      }
      rebound.checkpoint = { ...rebound.checkpoint, pool_key };
    }
    const key = usdPoolRecordKey(rebound);
    if (keys.has(key)) throw new UsdPoolRebindError("duplicate_record", index, "Duplicate Lightyear USD pool record. Reconcile the history before continuing.");
    keys.add(key);
    return rebound;
  });
}

const bundleStores = new WeakSet<UsdPoolStore>();

export function createUsdPoolStore(): UsdPoolStore {
  const store = createConnectionScopedBundleStore<UsdPoolRecord>({
    besideRulesFile: true,
    fileName: USD_POOL_STORE_FILE,
    label: "Lightyear USD pool records",
    maxEntries: 4000,
    keyOf: usdPoolRecordKey,
    isHistory: (record, own) => {
      const opening = poolRecordsFor(own, record.pool_key).opening;
      return !!opening && record !== opening && compareOrder(orderOf(record), orderOf(opening)) <= 0;
    },
    normalizeOwn: records => {
      const identity = getBundleRecordIdentity();
      if (identity.stableIdentity.startsWith("company:")) return rebindUsdPoolRecords(records, identity.stableIdentity);
      records.forEach(validateTradeTitle);
      return [...records];
    },
  });
  bundleStores.add(store);
  return store;
}

/**
 * The store as the booking tools see it: records before the start line of their Lightyear account are history, and nothing that
 * is wrong with them may stop a booking. Writes go to the store itself.
 */
export function sinceStart(store: UsdPoolStore): UsdPoolStore {
  const current: UsdPoolStore = { ...store, read: () => {
    const records = store.read(), starts = new Map<string, UsdPoolCheckpoint>(), of = ({ pool_key: key }: UsdPoolRecord) => JSON.stringify([key.connection_fingerprint, key.lightyear_account]);
    for (const record of records?.filter(isStartLine) ?? []) if (record.as_of > (starts.get(of(record))?.as_of ?? "")) starts.set(of(record), record);
    return starts.size ? records!.filter(record => { const start = starts.get(of(record)); return !start || record === start || compareOrder(orderOf(record), orderOf(start)) > 0; }) : records;
  } };
  if (bundleStores.has(store)) bundleStores.add(current);
  return current;
}

/** Process-wide store (bundle-backed). */
export const defaultUsdPoolStore: UsdPoolStore = createUsdPoolStore();

/** Lightyear account id from `AccountStatement-LY-<ACCOUNT>-<from>_<to>_<lang>.csv`. */
export function lightyearAccountFromFileName(name: string | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?AccountStatement-LY-([A-Z0-9]{3,32})(?=-|(?: \(\d+\))?\.csv$)/i.exec(base);
  return match ? match[1]!.toUpperCase() : null;
}

/** Both broker export names occur, with and without the LY- account prefix. */
export function gainsAccountConflict(name: string | undefined, account: string | undefined): boolean {
  if (!name || !account || name.toLowerCase().startsWith("base64:")) return false;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?CapitalGainsStatement-LY-([A-Z0-9]{3,32})(?=-|(?: \(\d+\))?\.csv$)/i.exec(base)
    ?? /^(?:Lightyear)?CapitalGainsStatement-([A-Z0-9]{3,32})-(?=\d{4}(?:[-_.]|$))/i.exec(base);
  return !!match && match[1]!.toUpperCase() !== account.toUpperCase();
}

/** The cost method Lightyear writes at the end of the gains report's name. The content does not show it. */
export function gainsMethodFromFileName(name: string | undefined): "fifo" | "weighted_average" | null {
  const base = name?.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?CapitalGainsStatement-.*,(FIFO|AVERAGE_COST)(?: \(\d+\))?\.csv$/i.exec(base);
  return match ? match[1]!.toUpperCase() === "FIFO" ? "fifo" : "weighted_average" : null;
}

/** Statement period from the file name (`…-YYYY-MM-DD_YYYY-MM-DD_…`). */
export function statementPeriodFromFileName(name: string | undefined): { from: string; to: string } | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})(?:[_.]|$)/.exec(base);
  return match ? { from: match[1]!, to: match[2]! } : null;
}

const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();
/** Code that already holds the lock runs at once. */
function locked<T>(digest: string, fn: () => Promise<T>): Promise<T> {
  const held = heldLocks.getStore();
  if (held?.has(digest)) return fn();
  const lockDir = process.env.EARVELDAJA_LOCK_DIR ?? resolve(tmpdir(), "e-arveldaja-mcp-locks");
  return withOwnedFileLock(resolve(lockDir, `${digest}.lock`), () => heldLocks.run(new Set([...held ?? [], digest]), fn), { timeoutMs: 30_000, pollMs: 25 });
}

/** Both import and booking must take this lock BEFORE any pool or bundle lock.
 * The identity is the company stamp (server + registry code) for verified keys. */
export function withUsdHistoryLock<T>(identity: string, fn: () => Promise<T>): Promise<T> {
  return locked(createHash("sha256").update(`usd-history\u0000${identity}`).digest("hex"), fn);
}

/**
 * Serialize one pool across processes. The store's read cache is dropped once the
 * lock is held: another process may have committed records since this one last
 * read, and recovery, frontier checks and snapshot comparison must see them.
 */
export async function withUsdPoolLock<T>(key: PoolKey, store: UsdPoolStore, fn: () => Promise<T>): Promise<T> {
  if (store.simulated) return fn();
  const run = () => locked(createHash("sha256").update(`usd-pool\u0000${poolKeyId(key)}`).digest("hex"), () => {
    store.reset();
    return fn();
  });
  return bundleStores.has(store) ? withUsdHistoryLock(key.connection_fingerprint, run) : run();
}

function orderOf(record: UsdPoolRecord): PoolOrder {
  return record.record === "checkpoint"
    ? { ts: record.ts, rank: 2, ref: `${record.kind}:${record.as_of}` }
    : eventOrder(record.ref, record.ts, record.usd_cents);
}

/**
 * The append-only history frontier: the latest committed STATE-DEPENDENT record
 * (buy relief, conversion out or checkpoint). USD arriving has a EUR value of its
 * own and does not advance it.
 */
export function poolFrontier(records: readonly UsdPoolRecord[]): { order: PoolOrder; record: UsdPoolRecord } | null {
  let best: { order: PoolOrder; record: UsdPoolRecord } | null = null;
  for (const record of records) {
    if (record.record === "event" && (record.state !== "committed" || record.kind === "distribution_in" || record.kind === "sell_in" || record.kind === "conversion_in")) continue;
    const order = orderOf(record);
    if (best === null || compareOrder(order, best.order) > 0) best = { order, record };
  }
  return best;
}

export interface PoolRecordsView {
  events: UsdPoolEvent[];
  checkpoints: UsdPoolCheckpoint[];
  intents: UsdPoolEvent[];
  opening: UsdPoolCheckpoint | undefined;
}

/** An opening that the owner confirmed as the start of the bookings (start-line.ts). */
export const isStartLine = (record: UsdPoolRecord): record is UsdPoolCheckpoint =>
  record.record === "checkpoint" && record.kind === "opening" && record.approved === true && record.start_line === true;

export function poolRecordsFor(records: readonly UsdPoolRecord[], key: PoolKey): PoolRecordsView {
  const own = records.filter(record => samePool(record.pool_key, key));
  const events = own.filter((r): r is UsdPoolEvent => r.record === "event");
  const checkpoints = own.filter((r): r is UsdPoolCheckpoint => r.record === "checkpoint")
    .sort((a, b) => compareOrder(orderOf(a), orderOf(b)));
  return {
    events: events.filter(e => e.state === "committed").sort((a, b) => compareOrder(orderOf(a), orderOf(b))),
    checkpoints,
    intents: events.filter(e => e.state === "intent"),
    // A later start line supersedes an earlier one.
    opening: checkpoints.filter(isStartLine).at(-1),
  };
}

/** A pool for the same Lightyear account on another broker target. */
export function findTargetMismatch(records: readonly UsdPoolRecord[], key: PoolKey): boolean {
  return records.some(record =>
    record.pool_key.connection_fingerprint === key.connection_fingerprint &&
    record.pool_key.lightyear_account === key.lightyear_account &&
    record.pool_key.currency === key.currency &&
    !samePool(record.pool_key, key));
}

// ---- money ---------------------------------------------------------------------

/** Round-half-up (away from zero) of numerator / denominator, exact in BigInt. */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("division by zero");
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

/** EUR cents of `usdCents` at an ECB rate string (foreign per EUR), half-up — exact decimal arithmetic. */
export function usdCentsToEurCents(usdCents: number, rate: string): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(rate);
  if (!match || !Number.isSafeInteger(usdCents)) return null;
  const fraction = match[2] ?? "";
  const scaled = BigInt(`${match[1]}${fraction}`);
  if (scaled === 0n) return null;
  const scale = 10n ** BigInt(fraction.length);
  const result = divideRoundHalfUp(BigInt(usdCents) * scale, scaled);
  const asNumber = Number(result);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

/**
 * Relief at average carrying value: carrying × spend / held (half-up cents);
 * spending the whole holding relieves the whole carrying value.
 */
export function relieveCents(state: { usd_cents: number; eur_cents: number }, spendUsdCents: number): UsdPoolResult<number> {
  if (!Number.isSafeInteger(spendUsdCents) || spendUsdCents <= 0) return { ok: false, code: "usd_pool_insufficient" };
  if (spendUsdCents > state.usd_cents) return { ok: false, code: "usd_pool_insufficient" };
  if (spendUsdCents === state.usd_cents) return { ok: true, value: state.eur_cents };
  const relief = Number(divideRoundHalfUp(BigInt(spendUsdCents) * BigInt(state.eur_cents), BigInt(state.usd_cents)));
  return Number.isSafeInteger(relief) ? { ok: true, value: relief } : { ok: false, code: "usd_pool_insufficient" };
}

// ---- journal-free evidence --------------------------------------------------------

export function conversionEvidenceDigest(evidence: ConversionEvidence): string {
  return createHash("sha256").update(JSON.stringify([
    evidence.ref, evidence.ts, evidence.date_string,
    evidence.legs.map(leg => [leg.ccy, leg.gross_cents, leg.fee_cents, leg.net_cents, leg.fx_rate]),
    [evidence.state_before.usd_cents, evidence.state_before.eur_cents],
    evidence.relief_eur_cents, evidence.fee_eur_cents, evidence.fx_eur_cents,
  ])).digest("hex");
}

/** Without the rate: the two sources print it with other decimals, and the amounts show it. */
function sameLegs(a: readonly ConversionLegEvidence[], b: readonly ConversionLegEvidence[]): boolean {
  const view = (legs: readonly ConversionLegEvidence[]) => JSON.stringify(legs.map(leg =>
    [leg.ccy, leg.gross_cents, leg.fee_cents, leg.net_cents]));
  return view(a) === view(b);
}

/** Statement legs of one conversion reference, normalized like {@link ConversionEvidence.legs}; null when not a clean 2-leg EUR/USD pair. */
export function conversionLegsFromRows(
  rows: ReadonlyArray<Pick<PoolStatementRow, "type" | "reference" | "ccy" | "gross_amount" | "fee" | "net_amount" | "fx_rate">>,
  ref: string,
): ConversionLegEvidence[] | null {
  const group = rows.filter(row => row.type === "Conversion" && row.reference === ref);
  const legs: ConversionLegEvidence[] = [];
  for (const row of group) {
    const gross = Math.round(row.gross_amount * 100);
    const fee = Math.round(row.fee * 100);
    const net = Math.round(row.net_amount * 100);
    if (![gross, fee, net].every(Number.isSafeInteger)) return null;
    legs.push({ ccy: row.ccy.trim().toUpperCase(), gross_cents: gross, fee_cents: fee, net_cents: net, fx_rate: String(row.fx_rate) });
  }
  legs.sort((a, b) => (a.ccy < b.ccy ? -1 : a.ccy > b.ccy ? 1 : 0));
  return legs.length === 2 && legs[0]!.ccy === "EUR" && legs[1]!.ccy === "USD" ? legs : null;
}

/**
 * The journal-free conversion evidence contract (plan §2, conditions 1–6),
 * checked against the replayed state before the event. `statementCovers` says
 * whether this run's statement covers the event's day (condition 4).
 */
function journalFreeEventProven(
  event: UsdPoolEvent,
  replayed: { usd_cents: number; eur_cents: number },
  statement: { rows: readonly PoolStatementRow[]; covers: (ts: number) => boolean },
  liveNumbers: ReadonlySet<string | null | undefined>,
): boolean {
  const evidence = event.source_evidence, out = event.kind === "conversion_out";
  if ((!out && event.kind !== "conversion_in") || !evidence || typeof event.evidence_digest !== "string") return false;
  // 1. digest
  if (conversionEvidenceDigest(evidence) !== event.evidence_digest) return false;
  // 2. leg arithmetic: no fee, and the EUR leg is exactly what the pool gives or gets
  const eurLeg = evidence.legs.find(leg => leg.ccy === "EUR");
  const usdLeg = evidence.legs.find(leg => leg.ccy === "USD");
  if (evidence.legs.length !== 2 || !eurLeg || !usdLeg) return false;
  if (!evidence.legs.every(leg => leg.fee_cents === 0 && leg.gross_cents === leg.net_cents)) return false;
  if (out ? usdLeg.net_cents >= 0 : usdLeg.net_cents <= 0) return false;
  if (eurLeg.net_cents !== evidence.relief_eur_cents || evidence.fee_eur_cents !== 0 || evidence.fx_eur_cents !== 0) return false;
  // 3. state before = the replay, and its relief recomputes
  if (out) {
    if (evidence.state_before.usd_cents !== replayed.usd_cents || evidence.state_before.eur_cents !== replayed.eur_cents) return false;
    const relief = relieveCents(evidence.state_before, -usdLeg.net_cents);
    if (!relief.ok || relief.value !== evidence.relief_eur_cents) return false;
  } else if (evidence.relief_eur_cents >= 0) return false;
  // 4. the statement, when it covers the day, still shows the same legs
  if (statement.covers(evidence.ts)) {
    const legs = conversionLegsFromRows(statement.rows, evidence.ref);
    if (!legs || !sameLegs(legs, evidence.legs)) return false;
  }
  // 5. no journal books it
  if (liveNumbers.has(`LY:${evidence.ref}`)) return false;
  // 6. the event applies exactly the deltas the evidence implies
  return event.ref === evidence.ref && event.ts === evidence.ts && event.document_number === `LY:${evidence.ref}`
    && event.usd_cents === usdLeg.net_cents && event.eur_cents === -evidence.relief_eur_cents
    && event.journal_broker_net_cents === 0 && event.journal_id === null
    && Array.isArray(event.postings) && event.postings.length === 0;
}

// ---- journals -------------------------------------------------------------------

/** So many of the newest journals are read again one by one, and everything after the last valuation. For older ones the list has to agree. */
const DETAILED_JOURNALS = 500;

class JournalReader {
  private readonly cache = new Map<number, Journal | null>();
  private readonly listed = new Map<string, Journal | null>();

  constructor(private readonly api: ApiContext, journals: readonly Journal[]) {
    for (const journal of journals) {
      const number = journal.document_number?.trim();
      if (!number || journal.is_deleted === true) continue;
      // null preserves ambiguity even when a third matching row appears.
      this.listed.set(number, this.listed.has(number) ? null : journal);
    }
  }

  /** Whether the list alone shows the journal unchanged: id, number, date, title, currency and registration. */
  isListed(expected: JournalExpectation): boolean {
    const listed = expected.document_number && this.listed.get(expected.document_number);
    return !!listed && listed.registered !== undefined && !listedJournalConflicts(listed, expected);
  }

  agreesWithList(expected: JournalExpectation, detail: Journal): boolean {
    const listed = expected.document_number && this.listed.get(expected.document_number);
    return !!listed && !listedJournalConflicts(listed, expected) &&
      (listed.registered === undefined || listed.registered === detail.registered);
  }

  /** null = the journal is gone (404). Throws on an unavailable read. */
  async get(id: number): Promise<Journal | null> {
    if (this.cache.has(id)) return this.cache.get(id)!;
    let journal: Journal | null;
    try {
      journal = await this.api.journals.get(id);
    } catch (error) {
      if (isNotFoundHttpError(error)) journal = null;
      else throw error;
    }
    this.cache.set(id, journal ?? null);
    return journal ?? null;
  }
}

export function eventExpectation(event: Omit<UsdPoolEvent, "state" | "journal_id" | "recorded_at">, journalId: number | null, registration: JournalExpectation["registration"]): JournalExpectation {
  return {
    journal_id: journalId, document_number: event.document_number, effective_date: event.effective_date,
    title: event.mixed_title ?? event.trade_title,
    postings: event.postings, broker: { key: event.pool_key, netCents: event.journal_broker_net_cents }, registration,
  };
}

export function conflictsWithLoggedEvent(event: UsdPoolEvent, journal: Journal, source: "list" | "detail"): boolean {
  const expected = eventExpectation(event, event.journal_id, "either");
  return source === "list" ? listedJournalConflicts(journal, expected) : checkJournalDetail(journal, expected) !== "ok";
}

async function checkLoggedJournal(reader: JournalReader, expected: JournalExpectation): Promise<JournalCheck> {
  if (expected.journal_id === null) return "mismatch";
  const journal = await reader.get(expected.journal_id);
  if (!journal) return "mismatch";
  const check = checkJournalDetail(journal, expected);
  return check === "ok" && !reader.agreesWithList(expected, journal) ? "mismatch" : check;
}

/** A new opening removes earlier events from future replay. Verify every
 * active monthly journal before allowing that boundary to move. */
async function checkCheckpointJournal(
  reader: JournalReader, key: PoolKey, record: UsdPoolCheckpoint, requireRegistered: boolean,
): Promise<UsdPoolFailure | null> {
  if (record.journal_id === null) return null;
  const original = await reader.get(record.journal_id);
  if (original?.id === record.journal_id && original.is_deleted === true && original.document_number === record.document_number) {
    return deletedCheckpointFailure(record.journal_id);
  }
  const check = await checkLoggedJournal(reader, {
    journal_id: record.journal_id, document_number: record.document_number, broker: { key, netCents: record.fx_cents },
    postings: record.postings, effective_date: record.effective_date, registration: requireRegistered ? "registered" : "either",
  });
  if (check === "unregistered") return { ok: false, code: "usd_pool_event_unregistered", detail: record.document_number ?? undefined };
  if (check !== "ok" || record.fx_cents === 0) return { ok: false, code: "usd_pool_chain_broken", detail: record.document_number ?? undefined };
  return null;
}

/** Distributions can precede an opening and do not replay carrying value. Still
 * check the active revaluations even when a prior run cleared the last intent. */
export async function checkDistributionCheckpoints(
  api: ApiContext, key: PoolKey, view: PoolRecordsView, journals: readonly Journal[],
): Promise<UsdPoolFailure | null> {
  const reader = new JournalReader(api, journals);
  try {
    for (const record of view.checkpoints) {
      if (record.kind !== "revaluation" || (view.opening && compareOrder(orderOf(record), orderOf(view.opening)) <= 0)) continue;
      const failure = await checkCheckpointJournal(reader, key, record, false);
      if (failure) return failure;
    }
    return null;
  } catch {
    return { ok: false, code: "usd_pool_validation_unavailable" };
  }
}

// ---- recovery -------------------------------------------------------------------

/** Revaluation intents occupy an event key but commit a checkpoint key.
 * The only legitimate overlap is the crash window after writing the exact
 * checkpoint and before removing its intent. Preserve that journal binding. */
export function revaluationRecoveryTargets(
  records: readonly UsdPoolRecord[], previous: readonly UsdPoolRecord[] = [],
): Map<string, UsdPoolCheckpoint> | null {
  const pending = new Map<string, UsdPoolCheckpoint>();
  const committed = new Map<string, UsdPoolCheckpoint>();
  for (const row of records) {
    if (row.record !== "event" || row.state !== "intent" || row.kind !== "revaluation") continue;
    const cp = row.checkpoint;
    if (!cp || cp.record !== "checkpoint" || cp.kind !== "revaluation" || !samePool(cp.pool_key, row.pool_key)) return null;
    const key = usdPoolRecordKey(cp);
    if (pending.has(key)) return null;
    pending.set(key, cp);
  }
  if (!pending.size) return committed;
  for (const row of records) {
    if (row.record !== "checkpoint") continue;
    const key = usdPoolRecordKey(row);
    const cp = pending.get(key);
    if (!cp) continue;
    if (committed.has(key) || !row.journal_id || (cp.journal_id != null && cp.journal_id !== row.journal_id)
        || !isDeepStrictEqual({ ...cp, journal_id: row.journal_id, recorded_at: row.recorded_at }, row)) return null;
    committed.set(key, row);
  }
  // An incoming intent cannot replace a local checkpoint with an unchecked
  // future write. The replacement must carry the matching checkpoint too.
  for (const row of previous) {
    if (row.record !== "checkpoint") continue;
    const key = usdPoolRecordKey(row);
    if (!pending.has(key)) continue;
    const kept = committed.get(key);
    if (!kept || !isDeepStrictEqual({ ...row, recorded_at: kept.recorded_at }, kept)) return null;
  }
  return committed;
}

/**
 * Resolve intents left by a crash/timeout between intent and commit: a live
 * journal with the intent's document number and postings → committed (no new
 * journal). An absent number may mean a rename or a stale list. Only a
 * definitive create rejection can release a reservation without a journal.
 * Read-only on the API. Call inside {@link withUsdPoolLock}.
 */
export async function recoverUsdPoolIntents(
  api: ApiContext, store: UsdPoolStore, key: PoolKey,
  /** A duplicate-only preview may verify just its listed journals, never drop an absent attempt. */
  duplicateCandidates?: ReadonlyMap<string, Journal>,
  trades?: {
    rows: ReadonlyMap<string, { journal_id: number | null }>;
    matches: (event: UsdPoolEvent, journals: readonly Journal[]) => Journal[];
    bind: (event: UsdPoolEvent, journal: Journal, listed: Journal, first?: Journal) => boolean;
  },
): Promise<UsdPoolResult<{ committed: number; dropped: number }>> {
  const records = store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  const { intents, checkpoints, events } = poolRecordsFor(records, key);
  // Older recovery could commit the pool alone. Reverify the original ID
  // through the same list and detail checks before completing its trade.
  if (trades?.rows.size) for (const event of events) {
    if (!event.mixed_title && event.journal_id != null && trades.rows.get(event.ref)?.journal_id === null &&
        (event.kind === "buy_relief" || event.kind === "sell_in")) intents.push(event);
  }
  if (intents.length === 0) return { ok: true, value: { committed: 0, dropped: 0 } };
  // An interrupted readback can leave only the trade bound. A subsequent
  // list must never replace that ID, even temporarily in the pool store.
  const isIndividual = (event: UsdPoolEvent) => !event.mixed_title &&
    (event.kind === "buy_relief" || event.kind === "sell_in");
  const originalId = (event: UsdPoolEvent) => event.journal_id ??
    (isIndividual(event) ? trades?.rows.get(event.ref)?.journal_id : undefined);
  const candidates = new Set<number>();
  for (const event of intents) {
    const journal_id = originalId(event);
    if (journal_id != null && Number.isSafeInteger(journal_id) && journal_id > 0) candidates.add(journal_id);
  }
  const uncertain = (): UsdPoolFailure => {
    const ids = [...candidates];
    return {
      ok: false, code: "usd_pool_uncertain_outcome",
      ...(ids.length ? {
        eventJournalIssue: true as const,
        detail: poolCandidateGuidance(ids),
      } : {}),
    };
  };
  // A monthly number can cover different orders on a revised statement.
  // Never infer its ID from the number alone or resolve only some members.
  if (intents.some(e => e.mixed_title && (e.journal_id === null || duplicateCandidates))) return uncertain();
  const committed = revaluationRecoveryTargets([...intents, ...checkpoints]);
  if (!committed) return uncertain();
  let journals: Journal[];
  try {
    // A duplicate preview already saw a unique candidate. Preserve its ID
    // under the pool lock even if the second list fails or the number moves.
    if (duplicateCandidates) {
      const bindings = intents.flatMap(intent => {
        const id = duplicateCandidates.get(intent.document_number)?.id;
        if (intent.kind === "revaluation" || originalId(intent) != null || id === undefined ||
            !Number.isSafeInteger(id) || id <= 0) return [];
        candidates.add(id);
        return [{ ...intent, journal_id: id }];
      });
      if (bindings.length) store.upsert(bindings);
    }
    api.journals.invalidateListCache();
    journals = await api.journals.listAll();
  } catch {
    return uncertain();
  }
  const reader = new JournalReader(api, journals);
  const upserts: UsdPoolRecord[] = [];
  const removals: string[] = [];
  let recovered = 0;
  let dropped = 0;
  let unresolved = false;
  let deletedCheckpointId: number | undefined;
  for (const intent of intents) {
    if (duplicateCandidates && (intent.kind === "revaluation" || !duplicateCandidates.has(intent.document_number))) continue;
    const existing = intent.kind === "revaluation" && intent.checkpoint
      ? committed.get(usdPoolRecordKey(intent.checkpoint)) : undefined;
    const individual = isIndividual(intent) && trades;
    const matches = individual ? individual.matches(intent, journals)
      : journals.filter(j => j.document_number?.trim() === intent.document_number && j.is_deleted !== true);
    if (individual) for (const { id } of matches) {
      if (id != null && Number.isSafeInteger(id) && id > 0) candidates.add(id);
    }
    const pinned = originalId(intent);
    if (matches.some(row => row.document_number?.trim() !== intent.document_number) ||
        (pinned != null && (existing && existing.journal_id !== pinned ||
        matches.some(row => row.id !== pinned)))) {
      unresolved = true;
      continue;
    }
    const first = duplicateCandidates?.get(intent.document_number);
    if (first && (matches.length !== 1 || first.id !== matches[0]?.id)) {
      unresolved = true;
      continue;
    }
    if (matches.length === 0) {
      if (!existing) {
        unresolved = true;
        continue;
      } else {
        // The checkpoint already owns this attempt. Only positive deletion
        // evidence releases its redundant intent for reviewed history repair.
        // Keep the checkpoint: the broken chain must still block booking.
        const id = existing.journal_id!;
        const original = await reader.get(id).catch(() => null);
        if (original?.id !== id || original.is_deleted !== true ||
            original.document_number !== intent.document_number || existing.document_number !== intent.document_number ||
            existing.effective_date !== intent.effective_date || existing.fx_cents !== intent.journal_broker_net_cents ||
            !isDeepStrictEqual(existing.postings, intent.postings)) {
          unresolved = true;
          continue;
        }
        deletedCheckpointId = id;
      }
      removals.push(usdPoolRecordKey(intent));
      dropped++;
      continue;
    }
    if (matches.length !== 1 || matches[0]!.id == null) { unresolved = true; continue; }
    // A journal exists: committing needs the approved effective date (a pre-fix intent has none; it stays, review r2 #2).
    if (typeof intent.effective_date !== "string"
      || (intent.kind === "revaluation" && intent.checkpoint?.effective_date !== intent.effective_date)) { unresolved = true; continue; }
    const journalId = intent.journal_id ?? matches[0]!.id!;
    if (!Number.isSafeInteger(journalId) || journalId <= 0 ||
        (existing && existing.journal_id !== journalId) ||
        (intent.checkpoint?.journal_id != null && intent.checkpoint.journal_id !== journalId)) {
      unresolved = true;
      continue;
    }
    let check: JournalCheck;
    try {
      if (!duplicateCandidates && intent.journal_id == null && !existing) {
        // This may be the first sighting after a crash. Bind before GET so
        // a read failure followed by a rename cannot transfer the intent.
        candidates.add(journalId);
        store.upsert([{ ...intent, journal_id: journalId }]);
      }
      const expected = eventExpectation(intent, journalId, "either");
      if ((first && listedJournalConflicts(first, expected)) || listedJournalConflicts(matches[0]!, expected)) {
        unresolved = true;
        continue;
      }
      check = await checkLoggedJournal(reader, expected);
      if (check === "ok" && individual) {
        const detail = await reader.get(journalId);
        if (!detail || !individual.bind(intent, detail, matches[0]!, first)) check = "mismatch";
      }
    } catch {
      unresolved = true;
      continue;
    }
    if (check !== "ok") { unresolved = true; continue; }
    if (intent.kind === "revaluation") {
      if (!intent.checkpoint || (existing && existing.journal_id !== journalId)
          || (intent.checkpoint.journal_id != null && intent.checkpoint.journal_id !== journalId)) {
        unresolved = true;
        continue;
      }
      removals.push(usdPoolRecordKey(intent));
      if (!existing) upserts.push({ ...intent.checkpoint, journal_id: journalId });
    } else if (intent.state === "intent") {
      upserts.push({ ...intent, state: "committed", journal_id: journalId });
    }
    recovered++;
  }
  // Commits and checkpoints first: if removing an intent then fails, the next
  // recovery finds both and only drops the intent again (never neither).
  try {
    if (upserts.length > 0) store.upsert(upserts);
    if (removals.length > 0) store.remove(removals);
  } catch {
    return uncertain();
  }
  if (unresolved) return uncertain();
  if (deletedCheckpointId !== undefined) return deletedCheckpointFailure(deletedCheckpointId);
  return { ok: true, value: { committed: recovered, dropped } };
}

// ---- validation -----------------------------------------------------------------

export type { StatementPoolEvent } from "./pool-statement.js";

export interface ValidateUsdPoolParams {
  verifyMixedHistory?: (records: readonly UsdPoolRecord[]) => boolean;
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey;
  /** Replay and completeness run over records ordered strictly before this point. */
  until: PoolOrder;
  /** Every new record this run would add; each must order after the frontier. */
  newRecords: readonly PoolOrder[];
  /**
   * The statement's USD rows and their roles (classifyStatementPool). `period`
   * (from the file name) says which days it covers; without it, the span of its rows.
   */
  statement: { events: readonly StatementPoolEvent[]; rows: readonly PoolStatementRow[]; period?: { from: string; to: string } | null };
  /** Refs this plan books, or holds together with everything after them. */
  plannedRefs?: ReadonlySet<string>;
  requireRegistered: boolean;
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function checkpointDigestFields(c: UsdPoolCheckpoint) {
  return [c.kind, c.as_of, c.usd_cents, c.eur_cents, c.fx_cents, c.journal_id, c.document_number, c.rate, c.rate_date, c.effective_date ?? null];
}

function eventDigestFields(e: UsdPoolEvent) {
  return [e.kind, e.ref, e.ts, e.usd_cents, e.eur_cents, e.journal_id, e.document_number, e.journal_broker_net_cents, e.postings ?? null, e.evidence_digest ?? null, e.source_digest ?? null, e.effective_date ?? null];
}

function statementCoverage(statement: ValidateUsdPoolParams["statement"]): (ts: number) => boolean {
  if (statement.period) {
    const { from, to } = statement.period;
    return ts => statementDayOf(ts) >= from && statementDayOf(ts) <= to;
  }
  const days = statement.rows.flatMap(row => row.ts === null ? [] : [statementDayOf(row.ts)]).sort();
  if (days.length === 0) return () => false;
  return ts => statementDayOf(ts) >= days[0]! && statementDayOf(ts) <= days[days.length - 1]!;
}

/** Opening/zero-FX checkpoints are verified by recomputation with their stored rate. */
function checkpointValueRecomputes(checkpoint: UsdPoolCheckpoint): boolean {
  return usdCentsToEurCents(checkpoint.usd_cents, checkpoint.rate) === checkpoint.eur_cents;
}

/**
 * Shared validator (C4 with requireRegistered=false, C5 with true):
 * 0. the whole chain from the approved opening is re-verified against ONE
 *    fresh journal read (cache invalidated first) and replayed; every stored
 *    checkpoint must equal the replay (else usd_pool_chain_broken), and every
 *    new record must order after the state-dependent frontier
 *    (usd_pool_backdated_event);
 * 1. no intents (usd_pool_uncertain_outcome);
 * 2. events after the latest checkpoint: live, same number and broker net
 *    (usd_pool_event_mismatch), registered when required;
 * 3. completeness against the statement (pool-statement.ts: unplaceable rows,
 *    unsupported rows, sweeps at 1.00 and
 *    unbooked, every pool-logged role committed or planned).
 * Call inside {@link withUsdPoolLock} after {@link recoverUsdPoolIntents}.
 */
export async function validateUsdPool(params: ValidateUsdPoolParams): Promise<UsdPoolResult<UsdPoolSnapshot>> {
  const { api, key, until, requireRegistered } = params;
  const records = params.store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  if (findTargetMismatch(records, key)) return { ok: false, code: "usd_pool_target_mismatch" };
  const view = poolRecordsFor(records, key);
  if (view.intents.length > 0) return { ok: false, code: "usd_pool_uncertain_outcome" };
  if (params.verifyMixedHistory ? !params.verifyMixedHistory(records) :
      records.some(e => e.record === "event" && (e.mixed_title || e.mixed_zero_evidence || /^LY:MONTH:/i.test(e.document_number)))) {
    return { ok: false, code: "usd_pool_chain_broken", detail: "Reconcile the monthly trade history and USD movements together." };
  }
  const opening = view.opening;
  if (!opening || opening.approved !== true) return { ok: false, code: "usd_pool_checkpoint_missing" };

  const frontier = poolFrontier(records.filter(record => samePool(record.pool_key, key)));
  for (const order of params.newRecords) {
    if (frontier && compareOrder(order, frontier.order) <= 0) {
      if (compareOrder(order, orderOf(opening)) <= 0) return { ok: false, code: "usd_pool_before_opening" };
      return { ok: false, code: "usd_pool_backdated_event", detail: frontier.record.record === "event" ? frontier.record.document_number : frontier.record.document_number ?? `${frontier.record.kind}:${frontier.record.as_of}` };
    }
  }

  // One fresh snapshot for the whole validation.
  let liveJournals: Journal[];
  try {
    api.journals.invalidateListCache();
    liveJournals = await api.journals.listAll();
  } catch {
    return { ok: false, code: "usd_pool_validation_unavailable" };
  }
  const reader = new JournalReader(api, liveJournals);

  if ((opening.basis === undefined && !checkpointValueRecomputes(opening)) || !Array.isArray(opening.postings) || opening.postings.length !== 0) {
    return { ok: false, code: "usd_pool_chain_broken", detail: `opening:${opening.as_of}` };
  }
  const liveNumbers = new Set(liveJournals.filter(j => j.is_deleted !== true).map(j => j.document_number));
  const covers = statementCoverage(params.statement);
  const openingOrder = orderOf(opening);
  const chain: UsdPoolRecord[] = [
    ...view.events,
    ...view.checkpoints.filter(c => c.kind === "revaluation"),
  ].filter(record => compareOrder(orderOf(record), openingOrder) > 0 && compareOrder(orderOf(record), until) < 0)
    .sort((a, b) => compareOrder(orderOf(a), orderOf(b)));
  const lastCheckpointIndex = chain.reduce((last, record, index) => record.record === "checkpoint" ? index : last, -1);

  // A valuation proves what stands before it, so a long history needs no reading of all its journals.
  const detailedFrom = Math.min(lastCheckpointIndex, chain.length - DETAILED_JOURNALS);

  let usd = opening.usd_cents;
  let eur = opening.eur_cents;
  let base = opening;
  let eventsSinceBase: UsdPoolEvent[] = [];
  let latestMonthlyDate = "";
  try {
    for (let index = 0; index < chain.length; index++) {
      const record = chain[index]!;
      if (record.record === "event" && record.mixed_title && record.effective_date && record.effective_date > latestMonthlyDate) {
        latestMonthlyDate = record.effective_date;
      }
      if (latestMonthlyDate && until.rank === 2 && latestMonthlyDate > statementDayOf(until.ts)) {
        return { ok: false, code: "usd_pool_month_not_effective", detail: latestMonthlyDate };
      }
      if (record.record === "checkpoint" && latestMonthlyDate > record.as_of) {
        return { ok: false, code: "usd_pool_chain_broken", detail: "Check the valuation dated before the monthly journal " + latestMonthlyDate + "." };
      }
      if (record.record === "event") {
        // Every statement-derived event carries its source rows' digest; there is no legacy exception (review r2 #1).
        if (record.kind !== "revaluation" && typeof record.source_digest !== "string") {
          return { ok: false, code: "usd_pool_chain_broken", detail: record.document_number };
        }
        if (record.covered_by) {
          // Its entries and the owner's answer were checked when the run started (deleted-entries.ts).
          usd += record.usd_cents;
          eur += record.eur_cents;
          eventsSinceBase.push(record);
          continue;
        }
        if (record.journal_id === null || record.source_evidence !== undefined) {
          // A journal-free conversion stands only on its evidence; evidence never rides on a journal-backed event.
          if (!journalFreeEventProven(record, { usd_cents: usd, eur_cents: eur }, { rows: params.statement.rows, covers }, liveNumbers)) {
            return { ok: false, code: "usd_pool_chain_broken", detail: record.document_number };
          }
          usd += record.usd_cents;
          eur += record.eur_cents;
          eventsSinceBase.push(record);
          continue;
        }
        if (record.mixed_zero_evidence && (!record.mixed_title || !journalFreeEventProven({
          ...record, document_number: "LY:" + record.ref, journal_id: null, postings: [], journal_broker_net_cents: 0,
          source_evidence: record.mixed_zero_evidence,
        }, { usd_cents: usd, eur_cents: eur }, { rows: params.statement.rows, covers }, liveNumbers))) {
          return { ok: false, code: "usd_pool_chain_broken", detail: record.document_number };
        }
        const expected = eventExpectation(record, record.journal_id, requireRegistered ? "registered" : "either");
        const check = index < detailedFrom && reader.isListed(expected) ? "ok" : await checkLoggedJournal(reader, expected);
        if (check === "postings" || check === "mismatch") {
          return {
            ok: false, code: check === "postings" || index < lastCheckpointIndex ? "usd_pool_chain_broken" : "usd_pool_event_mismatch",
            eventJournalIssue: true, detail: eventJournalGuidance(record.journal_id),
          };
        }
        if (check === "unregistered") return { ok: false, code: "usd_pool_event_unregistered", detail: record.document_number };
        usd += record.usd_cents;
        eur += record.eur_cents;
        eventsSinceBase.push(record);
        continue;
      }
      if (record.journal_id !== null) {
        const failure = await checkCheckpointJournal(reader, key, record, requireRegistered);
        if (failure) return failure;
      } else if (record.fx_cents !== 0 || !checkpointValueRecomputes(record) || !Array.isArray(record.postings) || record.postings.length !== 0) {
        return { ok: false, code: "usd_pool_chain_broken", detail: `revaluation:${record.as_of}` };
      }
      if (record.usd_cents !== usd || record.eur_cents !== eur + record.fx_cents) {
        return { ok: false, code: "usd_pool_chain_broken", detail: `revaluation:${record.as_of}` };
      }
      usd = record.usd_cents;
      eur = record.eur_cents;
      base = record;
      eventsSinceBase = [];
    }
  } catch {
    return { ok: false, code: "usd_pool_validation_unavailable" };
  }

  // Every logged event the statement covers still shows its time, role and USD amounts (review 2026-11-01 #2).
  for (const event of view.events) {
    if (compareOrder(orderOf(event), openingOrder) <= 0 || !covers(event.ts)) continue;
    const own = params.statement.events.filter(row => row.ref === event.ref);
    if (own.length === 0 || own.some(row => row.ts !== event.ts || row.role !== event.kind)
      || (event.kind !== "revaluation" && poolSourceDigest(params.statement.rows, event.ref) !== event.source_digest)) {
      return { ok: false, code: "usd_pool_source_changed", detail: event.document_number };
    }
  }

  // Completeness: every statement pool row since the opening and before `until`.
  const interval = { after: openingOrder, until };
  const { events, rows } = params.statement;
  const bookedRefs = new Set(events.filter(event => liveNumbers.has(`LY:${event.ref}`) || liveNumbers.has(event.ref)).map(event => event.ref));
  const complete = checkStatementCompleteness(events, {
    interval, committedRefs: new Set(view.events.map(e => e.ref)), plannedRefs: params.plannedRefs ?? new Set(), bookedRefs,
  });
  if (!complete.ok) return complete;
  const sweeps = checkSweeps(events, rows, interval);
  if (!sweeps.ok) return sweeps;

  const snapshot_digest = digestOf({
    pool: poolKeyId(key),
    opening: checkpointDigestFields(opening),
    chain: chain.map(record => record.record === "event" ? eventDigestFields(record) : checkpointDigestFields(record)),
  });
  return { ok: true, value: { pool_key: key, opening, base, events: eventsSinceBase, snapshot_digest } };
}

/** Pool state at `order`: the base checkpoint plus committed events before it. */
export function poolStateBefore(snapshot: UsdPoolSnapshot, order: PoolOrder): { usd_cents: number; eur_cents: number } {
  let usd = snapshot.base.usd_cents;
  let eur = snapshot.base.eur_cents;
  for (const event of snapshot.events) {
    if (compareOrder(orderOf(event), order) >= 0) break;
    usd += event.usd_cents;
    eur += event.eur_cents;
  }
  return { usd_cents: usd, eur_cents: eur };
}

/** Pool state after every validated record (the snapshot's end). */
export function poolStateAtEnd(snapshot: UsdPoolSnapshot): { usd_cents: number; eur_cents: number } {
  return poolStateBefore(snapshot, { ts: Number.MAX_SAFE_INTEGER, rank: 2, ref: "￿" });
}

// ---- provisional projection -------------------------------------------------------

/**
 * One pool command of a plan: an inflow adds a fixed EUR value (a sale or income
 * at ECB, a conversion at its EUR amount), an outflow relieves at average carrying value
 * (buy_relief, conversion_out).
 */
export interface PoolCommand {
  ref: string;
  ts: number;
  /** USD entering (> 0) or leaving (< 0) the pool. */
  usd_delta_cents: number;
  eur: { fixed: number } | "relief";
  /** A failure decided before the pool (ECB outcome, review row). */
  blocked?: string;
}

export type ProjectedPoolCommand =
  | { ref: string; ok: true; eur_delta_cents: number; relief_eur_cents: number | null; state_before: { usd_cents: number; eur_cents: number } }
  /** `first`: the held row that this one waits for. */
  | { ref: string; ok: false; code: string; first?: string };

/**
 * Walk the plan's pool commands in the pool's order ({@link compareOrder}); each one starts from the
 * provisional state the previous one left (committed events before it plus
 * this plan's earlier commands). The first failing command stops every later
 * one (usd_pool_prerequisite_failed); a command blocked on its own keeps its code.
 */
export function projectPool(snapshot: UsdPoolSnapshot, commands: readonly PoolCommand[]): ProjectedPoolCommand[] {
  const ordered = [...commands].sort((a, b) => compareOrder(eventOrder(a.ref, a.ts, a.usd_delta_cents), eventOrder(b.ref, b.ts, b.usd_delta_cents)));
  const out: ProjectedPoolCommand[] = [];
  let plannedUsd = 0;
  let plannedEur = 0;
  let failed: string | undefined;
  for (const command of ordered) {
    if (command.blocked !== undefined) {
      failed ??= command.ref;
      out.push({ ref: command.ref, ok: false, code: command.blocked });
      continue;
    }
    // What comes in has its own EUR value, whatever is missing before it.
    if (failed !== undefined && command.eur === "relief") { out.push({ ref: command.ref, ok: false, code: "usd_pool_prerequisite_failed", first: failed }); continue; }
    const committed = poolStateBefore(snapshot, eventOrder(command.ref, command.ts, command.usd_delta_cents));
    const state = { usd_cents: committed.usd_cents + plannedUsd, eur_cents: committed.eur_cents + plannedEur };
    let eurDelta: number;
    let relief: number | null = null;
    if (command.eur === "relief") {
      const relieved = relieveCents(state, -command.usd_delta_cents);
      if (!relieved.ok) {
        failed = command.ref;
        out.push({ ref: command.ref, ok: false, code: relieved.code });
        continue;
      }
      relief = relieved.value;
      eurDelta = -relief;
    } else {
      if (!Number.isSafeInteger(command.usd_delta_cents) || command.usd_delta_cents <= 0 || !Number.isSafeInteger(command.eur.fixed)) {
        failed = command.ref;
        out.push({ ref: command.ref, ok: false, code: "trade_amount_conflict" });
        continue;
      }
      eurDelta = command.eur.fixed;
    }
    plannedUsd += command.usd_delta_cents;
    plannedEur += eurDelta;
    out.push({ ref: command.ref, ok: true, eur_delta_cents: eurDelta, relief_eur_cents: relief, state_before: state });
  }
  return out;
}

// ---- opening replay ---------------------------------------------------------------

export interface OpeningReplayRow {
  ts: number | null;
  row_index: number;
  type: string;
  ticker: string;
  ccy: string;
  quantity: number;
  price_per_share: number;
  /** Cash delta of the row in its own currency (Lightyear Net = Gross − Fee convention). */
  cash_delta: number | null;
}

export interface OpeningReplaySummary {
  usd_cents: number;
  cash_cents: number;
  fund_units_cents: number;
  rows_replayed: number;
  first_row_ts: number | null;
  last_row_ts: number | null;
}

function exactCents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(cents - value * 100) < 1e-6 ? cents : null;
}

/**
 * Opening USD position at `untilTs` (owner Q13): USD cash from every USD row
 * plus cash-fund units valued at exactly 1.00, replayed from the statement's
 * first row on the assumption that it starts from an empty USD position. USD
 * cash or units going negative at any timestamp disproves that assumption.
 */
export function replayUsdOpening(
  rows: readonly OpeningReplayRow[],
  untilTs: number,
  fundTickers: ReadonlySet<string>,
  /** The same replay for another currency's cash + fund units (the opening's EUR position). */
  currency = "USD",
): UsdPoolResult<OpeningReplaySummary> {
  const relevant = rows.filter(row => row.ccy.trim().toUpperCase() === currency);
  if (relevant.some(row => row.ts === null)) return { ok: false, code: "usd_pool_opening_replay_unproven", detail: "invalid_timestamp" };
  const ordered = relevant.filter(row => row.ts! <= untilTs).sort((a, b) => a.ts! - b.ts! || a.row_index - b.row_index);
  let cash = 0;
  let units = 0;
  for (let index = 0; index < ordered.length;) {
    const ts = ordered[index]!.ts!;
    // Rows sharing one timestamp settle together; only the end of the second is checked.
    for (; index < ordered.length && ordered[index]!.ts === ts; index++) {
      const row = ordered[index]!;
      if (fundTickers.has(row.ticker) && (row.type === "Buy" || row.type === "Sell")) {
        if (row.price_per_share !== 1) return { ok: false, code: "usd_pool_fund_price_not_stable", detail: String(row.row_index) };
        const qty = exactCents(Math.abs(row.quantity));
        if (qty === null) return { ok: false, code: "usd_pool_opening_replay_unproven", detail: String(row.row_index) };
        units += row.type === "Buy" ? qty : -qty;
      }
      if (row.cash_delta !== null) {
        const delta = exactCents(row.cash_delta);
        if (delta === null) return { ok: false, code: "usd_pool_opening_replay_unproven", detail: String(row.row_index) };
        cash += delta;
      }
    }
    if (cash < 0 || units < 0) return { ok: false, code: "usd_pool_opening_replay_unproven", detail: String(ts) };
  }
  return {
    ok: true,
    value: {
      usd_cents: cash + units,
      cash_cents: cash,
      fund_units_cents: units,
      rows_replayed: ordered.length,
      first_row_ts: ordered[0]?.ts ?? null,
      last_row_ts: ordered[ordered.length - 1]?.ts ?? null,
    },
  };
}
