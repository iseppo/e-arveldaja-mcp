import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { LockBusyError } from "../file-lock.js";
import { isNotFoundHttpError } from "../http-client.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import { mixedEventsMatch } from "./mixed-event-integrity.js";
import type { Journal } from "../types/api.js";
import { monthEnd, monthlySummary, monthlyTitle, type MonthlySummary } from "./monthly-buys.js";
import { canonicalPoolPostings, checkJournalDetail, listedJournalConflicts, type JournalExpectation } from "./journal-evidence.js";
import type { PoolPosting, UsdPoolRecord, UsdPoolStore } from "./usd-pool.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { readConversionFacts, statementConversions, validConversionFacts, type ConversionFacts } from "./conversion-facts.js";
import { isMcpReference } from "./cross-source.js";
import { mixedRefs, mixedTitle, validMixed, type MixedMonth, type MixedSummary } from "./monthly-mixed.js";
import { AVERAGE_COST_TITLE, COST_METHOD_NAMES, methodChangeSchema, type CostBasisSummary, type CostMethod, type MethodChange, type OrderCostBasis, type PositionCheckpoint } from "./cost-basis.js";
import { periodAfter, periodAt, storedPeriods, type CostMethodPeriod } from "./cost-method-periods.js";

/** Unlike a pending reservation, an order's membership survives success and document renames. */
export interface TradeHistoryRow {
  lightyear_account?: string;
  position_checkpoint?: PositionCheckpoint;
  /** Only on rows of v0.64.0, which saved a change of cost method here. Now see cost-method-periods.ts. */
  method_change?: MethodChange;
  /** Cost method of the gains report behind this sale. Missing on older rows. */
  gains_method?: CostMethod;
  /** A cash fund sold at par: no cost was calculated, so the sale says nothing about the method. */
  at_par?: true;
  conversion_reference?: string;
  /** What each claimed conversion is, by its reference here: the other source names it differently. Missing on older rows. */
  conversion_facts?: Record<string, ConversionFacts>;
  reporting_method?: MonthlySummary["reporting_method"];
  reference: string;
  date: string;
  journal_id: number | null;
  kind: "Buy" | "Sell" | "Monthly" | "Mixed" | "Distribution";
  mixed_summary?: MixedSummary;
  cost_basis?: OrderCostBasis;
  ticker: string;
  isin: string;
  monthly_summary?: MonthlySummary;
  postings: PoolPosting[];
}

function validMonthly(row: TradeHistoryRow): boolean {
  const summary = row.monthly_summary;
  if (!summary || !Array.isArray(summary.rows) || !/^[a-f0-9]{64}$/.test(summary.statement_sha256) ||
      summary.document_number !== "LY:" + row.reference || monthEnd(summary.month) !== row.date) return false;
  const { month, reporting_method, complete_statement_confirmed, listed_equities_confirmed, lightyear_account } = summary;
  const replay = monthlySummary(
    { month, reporting_method, complete_statement_confirmed, listed_equities_confirmed,
      ...(summary.transition ? { transition: summary.transition } : {}) }, lightyear_account,
    `AccountStatement-LY-${lightyear_account}-${month}-01_${row.date}.csv`, summary.statement_sha256,
    summary.rows.map((r, row_index) => ({
      row_index, date: r.datetime, reference: r.reference, ticker: r.ticker, isin: r.isin, type: "Buy",
      quantity: r.quantity, ccy: "EUR", price_per_share: r.price_per_share, gross_amount: r.cash_eur,
      fx_rate: 0, fee: r.fee_eur, net_amount: r.consideration_eur, tax_amount: 0,
    })),
  );
  if (summary.transition) {
    if (typeof replay === "string" || !summary.prior_orders_sha256 || !/^[a-f0-9]{64}$/.test(summary.prior_orders_sha256)) return false;
    replay.prior_orders_sha256 = summary.prior_orders_sha256;
  }
  const debit = row.postings.filter(p => p.type === "D").map(p => p.amount_cents).sort();
  const credit = row.postings.filter(p => p.type === "C");
  const expected = [Math.round(summary.cost_basis_eur * 100)];
  if (reporting_method === "efs_fair_value" && summary.fee_eur) expected.push(Math.round(summary.fee_eur * 100));
  return isDeepStrictEqual(summary, replay) && isDeepStrictEqual(debit, expected.sort()) &&
    credit.length === 1 && credit[0]!.amount_cents === Math.round(summary.cash_eur * 100);
}

function validBasis(b: OrderCostBasis, date: string, side: string): boolean {
  const quantity = (q: string) => typeof q === "string" && /^\d{1,15}(?:\.\d{1,9})?$/.test(q) && Number(q) > 0;
  if (!["fifo", "weighted_average"].includes(b.method) || !isStrictDate(b.as_of) || b.as_of >= date ||
      !/^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(b.reconciliation_id) || !quantity(b.quantity) ||
      !Number.isSafeInteger(b.carrying_cents) || b.carrying_cents < 0 || !Array.isArray(b.allocations)) return false;
  if (side === "Buy") return !b.allocations.length && b.carrying_cents > 0;
  return side === "Sell" && b.allocations.length > 0 && b.allocations.every(a =>
    /^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(a.reference) && quantity(a.quantity) &&
    Number.isSafeInteger(a.carrying_cents) && a.carrying_cents >= 0) &&
    b.allocations.reduce((sum, a) => sum + a.carrying_cents, 0) === b.carrying_cents;
}

function historyRefs(row: TradeHistoryRow): string[] {
  return [row.reference, ...(row.conversion_reference ? [row.conversion_reference] : []),
    ...(row.mixed_summary ? mixedRefs(row.mixed_summary) : row.monthly_summary?.rows.map(r => r.reference) ?? [])];
}

/** Order references inside each saved monthly or mixed-month journal, keyed by its reference (`MONTH:<account>:<month>`). */
export function monthlyMembers(rows: readonly TradeHistoryRow[]): Map<string, Set<string>> {
  const members = new Map<string, Set<string>>();
  for (const row of rows) if (row.kind === "Mixed" || row.kind === "Monthly") members.set(row.reference, new Set(historyRefs(row)));
  return members;
}

export interface MonthlyFill { ts: number | null; side: "Buy" | "Sell"; isin: string; quantity: number }

/** Orders inside each saved monthly journal by content, for a source that names them differently. `ts` is the second of the fill. */
export function monthlyFills(rows: readonly TradeHistoryRow[]): Map<string, MonthlyFill[]> {
  return new Map(rows.flatMap((row): Array<[string, MonthlyFill[]]> => {
    if (row.kind === "Monthly") return [[row.reference, (row.monthly_summary?.rows ?? []).map(({ datetime, isin, quantity }) => ({ ts: lightyearTimestampSeconds(datetime), side: "Buy", isin, quantity }))]];
    if (row.kind !== "Mixed") return [];
    return [[row.reference, (row.mixed_summary?.rows ?? []).flatMap(({ tradeType, date, time, isin, quantity }) =>
      tradeType === "Conversion" ? [] : [{ ts: Date.parse(`${date}T${time}Z`) / 1000, side: tradeType, isin, quantity }])]];
  }));
}

function rowCostBasis(row: TradeHistoryRow): OrderCostBasis | undefined {
  return row.cost_basis ?? row.mixed_summary?.rows.find(r => r.cost_basis)?.cost_basis;
}

function validCheckpoint(row: TradeHistoryRow, point: PositionCheckpoint): boolean {
  const cost = rowCostBasis(row);
  return !!cost && cost.method === point.method && cost.as_of === point.as_of &&
    cost.reconciliation_id === point.reconciliation_id && isStrictDate(point.through) && point.through >= row.date &&
    /^[a-f0-9]{64}$/.test(point.opening_sha256) && /^[a-f0-9]{64}$/.test(point.closing_sha256) &&
    (point.adjustment_id === undefined || /^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(point.adjustment_id)) &&
    (point.lightyear_account === undefined || /^[A-Z0-9]{3,32}$/.test(point.lightyear_account)) &&
    (row.lightyear_account === undefined || row.lightyear_account === point.lightyear_account) &&
    (point.investment_account === undefined ? point.investment_dimension_id === undefined :
      Number.isSafeInteger(point.investment_account) && point.investment_account > 0 &&
      (point.investment_dimension_id === null || (Number.isSafeInteger(point.investment_dimension_id) && point.investment_dimension_id! > 0)));
}

export function validateTradeHistory(rows: readonly TradeHistoryRow[]): TradeHistoryRow[] {
  const refs = new Set<string>();
  for (const row of rows) {
    if ((row.lightyear_account !== undefined && (!/^[A-Z0-9]{3,32}$/.test(row.lightyear_account) ||
        (row.mixed_summary && row.mixed_summary.lightyear_account !== row.lightyear_account) ||
        (row.monthly_summary && row.monthly_summary.lightyear_account !== row.lightyear_account))) ||
        (row.cost_basis !== undefined && !validBasis(row.cost_basis, row.date, row.kind)) ||
        (row.position_checkpoint !== undefined && !validCheckpoint(row, row.position_checkpoint)) ||
        (row.method_change !== undefined && (!methodChangeSchema.safeParse(row.method_change).success ||
          (rowCostBasis(row)?.method ?? row.method_change.from) === row.method_change.from)) ||
        (row.gains_method !== undefined && (!["fifo", "weighted_average"].includes(row.gains_method) || !["Sell", "Mixed"].includes(row.kind) || rowCostBasis(row) !== undefined)) ||
        (row.at_par !== undefined && (row.at_par !== true || !["Sell", "Mixed"].includes(row.kind) || row.gains_method !== undefined || rowCostBasis(row) !== undefined)) ||
        (row.conversion_reference !== undefined && (typeof row.conversion_reference !== "string" ||
          !row.conversion_reference.trim() || row.kind === "Monthly" || row.kind === "Mixed")) ||
        (row.conversion_facts !== undefined && (typeof row.conversion_facts !== "object" || row.conversion_facts === null ||
          Object.entries(row.conversion_facts).some(([ref, facts]) => !historyRefs(row).includes(ref) || !validConversionFacts(facts)))) ||
        (row.kind === "Distribution" && (!row.conversion_reference || row.reporting_method !== undefined)) ||
        (row.reporting_method !== undefined && (row.kind === "Monthly" || row.kind === "Mixed" ||
        !["efs_micro_abridged_cost", "efs_fair_value"].includes(row.reporting_method) ||
        (row.kind === "Sell" && row.reporting_method === "efs_micro_abridged_cost" && !row.cost_basis))) ||
        !["Buy", "Sell", "Monthly", "Mixed", "Distribution"].includes(row.kind) || typeof row.reference !== "string" || !row.reference ||
        typeof row.ticker !== "string" || typeof row.isin !== "string" || !isStrictDate(row.date) ||
        (row.journal_id !== null && (!Number.isSafeInteger(row.journal_id) || row.journal_id < 1)) ||
        !Array.isArray(row.postings) || !row.postings.length ||
        row.postings.some(p => !Number.isSafeInteger(p.accounts_id) || !["D", "C"].includes(p.type) ||
          !Number.isSafeInteger(p.amount_cents) || (p.accounts_dimensions_id !== null && !Number.isSafeInteger(p.accounts_dimensions_id))) ||
        (row.kind === "Mixed" ? !row.mixed_summary || !validMixed(row.mixed_summary, row.postings) ||
          row.mixed_summary.document_number !== "LY:" + row.reference || monthEnd(row.mixed_summary.month) !== row.date ||
          row.mixed_summary.rows.some(m => m.cost_basis && !validBasis(m.cost_basis, m.date, m.tradeType)) : row.mixed_summary !== undefined) ||
        (row.kind === "Monthly" ? !validMonthly(row) : row.monthly_summary !== undefined || (row.kind !== "Mixed" && /^MONTH:/i.test(row.reference.trim())))) {
      throw new Error("Invalid Lightyear trade history.");
    }
    for (const ref of historyRefs(row)) {
      if (refs.has(ref)) throw new Error("Overlapping Lightyear trade history.");
      refs.add(ref);
    }
  }
  return [...rows];
}

export const tradeHistory = createConnectionScopedBundleStore<TradeHistoryRow>({
  fileName: "lightyear-trade-history.json", label: "Lightyear trade history",
  keyOf: row => row.reference, maxEntries: Number.MAX_SAFE_INTEGER, normalizeOwn: validateTradeHistory,
});

export interface TradeClaim {
  lightyear_account?: string;
  position_checkpoint?: PositionCheckpoint;
  gains_method?: CostMethod;
  at_par?: true;
  conversion_reference?: string;
  conversion_facts?: Record<string, ConversionFacts>;
  prior_orders_sha256?: string;
  mixed?: MixedMonth;
  cost_basis?: OrderCostBasis;
  reporting_method?: MonthlySummary["reporting_method"];
  reference: string;
  date: string;
  tradeType?: string;
  ticker?: string;
  isin?: string;
  monthly?: MonthlySummary;
}

export function orderRefs(command: TradeClaim): Set<string> {
  return new Set([command.reference, ...(command.conversion_reference ? [command.conversion_reference] : []),
    ...(command.mixed ? mixedRefs(command.mixed.summary) : command.monthly?.rows.map(r => r.reference) ?? [])]);
}

/** A failed read proves nothing. */
async function provenDeleted(id: number, get: (id: number) => Promise<Journal>): Promise<boolean> {
  try {
    const journal = await get(id);
    return journal?.id === id && journal.is_deleted === true;
  } catch (error) {
    return isNotFoundHttpError(error);
  }
}

/** Free per-trade claims whose journal RIK proves deleted: a GET answering
 * 404 / 409 "No such object.", or a readback with is_deleted. A read error, a
 * pooled (USD) order and any monthly, mixed, linked, checkpoint or cost_basis row
 * keep their claim, so the history hold still fails closed: a cost_basis row is
 * part of a reconciled position ledger even when the checkpoint sits on a later
 * row of its batch. Returns one note per freed row. */
export async function releaseDeletedTradeClaims(
  commands: readonly TradeClaim[], pool: UsdPoolStore, get: (id: number) => Promise<Journal>,
): Promise<string[]> {
  const creating = new Set(commands.flatMap(command => [...orderRefs(command)]));
  if (!creating.size) return [];
  let history: TradeHistoryRow[] | null;
  let records;
  try {
    tradeHistory.reset();
    history = tradeHistory.read();
    pool.reset();
    records = pool.read();
  } catch {
    return [];
  }
  if (!history || !records) return [];
  const pooled = new Set(records.flatMap(record => record.record === "event" ? [record.ref] : []));
  const notes: string[] = [];
  for (const row of history) {
    if ((row.kind !== "Buy" && row.kind !== "Sell") || row.journal_id === null || row.monthly_summary || row.mixed_summary ||
        row.conversion_reference || row.position_checkpoint || row.cost_basis || pooled.has(row.reference) || !creating.has(row.reference)) continue;
    if (!await provenDeleted(row.journal_id, get)) continue;
    // Only the unchanged row may go: a concurrent rebooking keeps its new claim.
    if (!tradeHistory.removeIf([row.reference], own => own.some(saved => isDeepStrictEqual(saved, row)))) continue;
    notes.push(`Released the local Lightyear history row for ${sandboxExternalText("LY:" + row.reference)}: its journal ${row.journal_id} was deleted in e-arveldaja, so the order can be booked again.`);
  }
  return notes;
}

export const POOL_HISTORY_UNAVAILABLE = "Lightyear USD pool history is unavailable. Restore the company history and repeat the preview.";
const overlap = "A Lightyear order or month overlaps an earlier booking or unresolved attempt. Reconcile the original statement, journal and saved history. Do not book a partial month.";
const missing = "Lightyear trade history is incomplete. Restore the original company's rules bundle and reconcile monthly journals before booking.";
const sale = "A sale may depend on the carrying value of a previous purchase. Reconcile the archived investment detail and subsequent valuations manually before booking a sale. The fee-exclusive gains file alone is insufficient.";
const policy = "The proposed fee treatment conflicts with earlier trades. Reconcile the company's reporting method and prior carrying values before continuing. Use the same explicit cost method for subsequent purchases under the micro abridged method.";

/** A missing or malformed ISIN cannot rule out a ticker change. */
function affectedSale(month: MonthlySummary, trade: { date: string; isin?: string; ticker?: string }): boolean {
  const isin = trade.isin?.trim().toUpperCase() ?? "";
  const ticker = trade.ticker?.trim().toUpperCase() ?? "";
  return trade.date >= month.month + "-01" && (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin) ||
    month.rows.some(row => row.isin === isin || row.ticker === ticker));
}

const transitionHold = "Before switching, reconcile the previous month-end cash, positions, carrying values and fees. Provide the approved reconciliation ID in monthly_eur_buys.transition. Resolve changed, missing or unregistered earlier orders first.";
const isOrder = (number: string) => /^(?:LY:)?OR-/i.test(number);
const reportingSuffix = / \[(?:efs_micro_abridged_cost|efs_fair_value)\]$/;

/** Fill sparse individual orders without changing the guard's shared list.
 * The cutover journal itself always requires fresh detail. */
export async function transitionEvidence(
  journals: readonly Journal[], monthly: MonthlySummary | undefined, get: (id: number) => Promise<Journal>,
  verifyHistory = false,
): Promise<readonly Journal[] | null> {
  if (!monthly && !verifyHistory) return journals;
  const result = [...journals];
  try {
    for (let i = 0; i < result.length; i++) {
      const listed = result[i]!;
      if (listed.is_deleted) continue;
      const number = String(listed.document_number ?? "").trim();
      const priorGroup = monthly && number.startsWith("LY:MONTH:" + monthly.lightyear_account + ":") && number < monthly.document_number;
      const needsDetail = verifyHistory && (/^LY:MONTH:/i.test(number) || isOrder(number));
      if (!needsDetail && !priorGroup && (!monthly || !isOrder(number) || listed.effective_date?.slice(0, 7) >= monthly.month || listed.postings?.length)) continue;
      if (!listed.id) return null;
      const detail = await get(listed.id);
      if (detail?.id !== listed.id || !detail.postings?.length || (listed.title != null && listed.title !== detail.title)) return null;
      const expected: JournalExpectation = {
        journal_id: listed.id, document_number: number, effective_date: listed.effective_date?.slice(0, 10),
        postings: canonicalPoolPostings(detail.postings, detail), broker: null,
        registration: detail.registered === true ? "registered" : "draft",
      };
      if (listedJournalConflicts(listed, expected) || checkJournalDetail(detail, expected) !== "ok") return null;
      result[i] = detail;
    }
    return result;
  } catch {
    return null;
  }
}

/** Bind the observable order list to the approved cut-off. The owner's separate
 * reconciliation covers the holdings, prior valuations and any correcting entries. */
export function priorOrdersDigest(journals: readonly Journal[], through: string): string {
  const rows = journals.filter(j => !j.is_deleted && isOrder(String(j.document_number ?? "").trim()) &&
    j.effective_date?.slice(0, 10) <= through).map(j => canonicalPlanJson({
      id: j.id ?? null, number: j.document_number, date: j.effective_date,
      registered: j.registered ?? null, currency: j.cl_currencies_id ?? null, rate: j.currency_rate ?? null, postings: j.postings ?? null,
    })).sort();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** Include monthly groups as well as ordinary orders, even those before durable local history. */
function historyDigest(journals: readonly Journal[], created?: ReadonlySet<number>): string {
  const contents = journals.filter(j => !j.is_deleted && !created?.has(j.id ?? 0) &&
    /^(?:(?:LY:)?OR-|LY:MONTH:)/i.test(j.document_number?.trim() ?? "")).map(j => canonicalPlanJson({
      id: j.id ?? null, title: j.title ?? null, document_number: j.document_number, date: j.effective_date,
      registered: j.registered ?? null, postings: canonicalPoolPostings(j.postings ?? [], j),
    })).sort();
  return createHash("sha256").update(JSON.stringify(contents)).digest("hex");
}

export function bindPriorHistory(commands: TradeClaim[], evidence: readonly Journal[],
  summary: CostBasisSummary | undefined, lightyear_account: string | undefined,
  investment_account: number, investment_dimension_id?: number): void {
  if (lightyear_account) for (const command of commands) command.lightyear_account = lightyear_account;
  if (!commands.some(c => c.cost_basis || c.mixed || c.monthly)) return;
  const digest = historyDigest(evidence);
  for (const command of commands) command.prior_orders_sha256 = digest;
  // Only persist a closing balance once the last security trade is created.
  // Every earlier order remains independently reserved on a partial failure.
  const last = [...commands].reverse().find(c => c.cost_basis || c.mixed?.summary.rows.some(r => r.cost_basis));
  if (summary && last) {
    const { closing_lots: _lots, ...point } = summary;
    last.position_checkpoint = { ...point, ...(lightyear_account ? { lightyear_account } : {}),
      investment_account, investment_dimension_id: investment_dimension_id ?? null };
  }
}

const mismatch = "Opening positions or investment ledger differ from the last recorded closing lots. Compare the registered holdings, accounts, dimensions, amounts and fees. For a documented adjustment or account transfer supply a new reconciliation_id and a separate adjustment_id. " +
  "After a change of source between the CSV and Lightyear MCP the FIFO lots name the same orders differently: if quantities and amounts agree, confirm this with the owner, then repeat with a new reconciliation_id and a separate adjustment_id, and confirm the opening holdings again when asked.";

/** A trade that shows the company's cost method. Without `method` it used the broker's cost and nothing says which. */
interface MethodEvidence {
  reference: string; date: string; sale: boolean; method?: CostMethod;
  /** False for an unfinished attempt whose journal is not in the books. */
  booked: boolean;
  journal_id?: number | null;
}

/** The periods to save before the first journal, and the unfinished attempts without a journal that an owner's statement sets aside. */
export interface CostMethodPlan {
  periods: CostMethodPeriod[];
  /** The periods an owner's decision changes, so that an older approval cannot undo a newer one. */
  before?: CostMethodPeriod[];
  unfinished?: string[];
}

/** The owner's decisions about the method in one plan. */
export interface MethodDecision {
  /** The method used until now (`earlier_gains_method`). */
  stated?: CostMethod;
  /** `from` is the first day of the new financial year. */
  change?: { method: CostMethod; from: string; confirmed: MethodChange };
  /** During execution the approved periods are already saved. */
  saved?: boolean;
}

/**
 * Every trade that shows a cost method, over all the company's Lightyear
 * accounts and including unfinished attempts: a calculated cost_basis, a gains
 * report's method as saved or as the title says, and a sale at the broker's
 * cost without either, also when only its journal or USD pool record shows it.
 * A cash fund sold at par, as saved or as its own registered journal says, had
 * no cost calculated and counts for nothing, like a trade whose journal is deleted.
 * A replacement of that journal speaks for itself, or keeps the row's method when its title shows none.
 * A plain title says FIFO only if the deleted sale was recorded with FIFO; otherwise the method is unknown.
 */
function methodEvidence(rows: readonly TradeHistoryRow[], journals: readonly Journal[], pool: readonly UsdPoolRecord[]): MethodEvidence[] {
  const showsMethod = (title: string) => title.startsWith("Lightyear Sell: ") && !reportingSuffix.test(title);
  const deleted = new Set(journals.filter(j => j.is_deleted).map(j => j.id ?? null));
  const silent = new Set(journals.filter(j => !j.is_deleted && !showsMethod(j.title ?? "") && !j.title?.startsWith("Lightyear Cash-Equivalent Sell: ")).map(j => j.document_number?.trim()));
  const gone = rows.filter(h => deleted.has(h.journal_id) && !silent.has("LY:" + h.reference));
  const goneRefs = new Set(gone.flatMap(historyRefs));
  const history = rows.filter(h => !gone.includes(h));
  const goneFifo = new Set([
    ...gone.filter(h => (h.gains_method ?? h.cost_basis?.method) === "fifo").map(h => h.reference),
    ...pool.flatMap(e => e.record === "event" && e.kind === "sell_in" && e.gains_method === "fifo" && deleted.has(e.journal_id) ? [e.ref] : []),
  ]);
  const known = new Set(history.flatMap(historyRefs));
  const ids = new Set(history.map(h => h.journal_id));
  const listed = new Set(journals.filter(j => !j.is_deleted).map(j => j.document_number?.trim()));
  const atPar = new Set(journals.filter(j => j.registered === true && !j.is_deleted && j.title?.startsWith("Lightyear Cash-Equivalent Sell: ")).map(j => j.id));
  const undated = "an unknown date"; // sorts after every date
  const found = new Map<string, MethodEvidence>();
  for (const h of history) for (const r of h.mixed_summary?.rows ?? [{ ...h, tradeType: h.kind }]) {
    const sale = r.tradeType === "Sell";
    if (!r.cost_basis && (!sale || h.at_par || (h.journal_id && atPar.has(h.journal_id)))) continue;
    found.set(r.reference, { reference: r.reference, date: r.date, sale, method: r.cost_basis?.method ?? h.gains_method, journal_id: h.journal_id, booked: h.journal_id !== null || listed.has("LY:" + h.reference) });
  }
  for (const j of journals) {
    const number = String(j.document_number ?? "").trim();
    const reference = number.replace(/^LY:/i, "");
    const title = j.title ?? "";
    if (!j.is_deleted && (isOrder(number) || /^LY:\S/i.test(number)) && !ids.has(j.id ?? null) && !known.has(reference) && showsMethod(title)) {
      const method = title.includes(AVERAGE_COST_TITLE) ? "weighted_average" : goneFifo.has(reference) ? "fifo" : undefined;
      found.set(reference, { reference, date: j.effective_date?.slice(0, 10) || undated, sale: true, booked: true, ...(method ? { method } : {}) });
    }
  }
  for (const e of pool) {
    if (e.record !== "event" || e.kind !== "sell_in" || known.has(e.ref) || goneRefs.has(e.ref) || deleted.has(e.journal_id) || (found.has(e.ref) && !e.gains_method)) continue;
    found.set(e.ref, { reference: e.ref, date: e.effective_date ?? undated, sale: true, method: e.gains_method, journal_id: e.journal_id, booked: e.journal_id !== null || listed.has(e.document_number ?? "LY:" + e.ref) });
  }
  return [...found.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** The journal list, in which a trade's journal that RIK proves deleted is marked as deleted. */
export async function withDeletedJournals(journals: readonly Journal[], pool: UsdPoolStore, get: (id: number) => Promise<Journal>): Promise<readonly Journal[]> {
  const listed = new Set(journals.map(j => j.id));
  let evidence: MethodEvidence[];
  try {
    tradeHistory.reset();
    pool.reset();
    evidence = methodEvidence(tradeHistory.read() ?? [], journals, pool.read() ?? []);
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    return journals; // planCostMethod refuses the unreadable history
  }
  const deleted: Journal[] = [];
  for (const id of new Set(evidence.flatMap(e => e.journal_id && !listed.has(e.journal_id) ? [e.journal_id] : []))) {
    if (await provenDeleted(id, get)) deleted.push({ id, is_deleted: true } as Journal);
  }
  return deleted.length ? [...journals, ...deleted] : journals;
}

/**
 * What the trades show when no period is saved. Those with a recorded method
 * decide, the latest day first. Without any, the broker's cost means FIFO. An
 * earlier such sale is superseded. One on the same day or later contradicts
 * weighted average (`conflict`), as do two methods on one day.
 */
function recordedMethod(evidence: readonly MethodEvidence[]): { methods: CostMethod[]; date: string; conflict?: string } | undefined {
  const brokerDate = evidence.filter(e => !e.method).at(-1)?.date;
  const date = evidence.filter(e => e.method).at(-1)?.date;
  if (!date) return brokerDate ? { methods: ["fifo"], date: brokerDate } : undefined;
  const methods = [...new Set(evidence.flatMap(e => e.method && e.date === date ? [e.method] : []))].sort();
  const conflict = methods.length > 1 ? date : methods[0] !== "fifo" && brokerDate && brokerDate >= date ? brokerDate : undefined;
  return { methods, date, ...(conflict ? { conflict } : {}) };
}

/** A booked trade that records another method than the company's on its day. */
const contradicts = (periods: readonly CostMethodPeriod[], e: MethodEvidence) =>
  e.booked && !!e.method && e.date > (periods[0]?.mixed_until ?? "") && periodAt(periods, e.date)!.method !== e.method;

/** The saved periods, else those of the older records: v0.64.0 kept a change on its first trade. */
function currentPeriods(history: readonly TradeHistoryRow[], evidence: readonly MethodEvidence[], used: CostMethod | undefined, stored = storedPeriods()): CostMethodPeriod[] {
  if (stored.length) return stored;
  const changes = history.flatMap(row => {
    const basis = rowCostBasis(row);
    return row.method_change && basis ? [{ from: row.method_change.from, period: periodAfter(basis.as_of, basis.method, row.method_change) }] : [];
  }).sort((a, b) => a.period.from!.localeCompare(b.period.from!));
  const methods = changes.length ? [changes[0]!.from] : recordedMethod(evidence)?.methods;
  if (!methods) return [];
  const first: CostMethodPeriod = { method: used && methods.includes(used) ? used : methods[0]!, from: null };
  const periods = [first, ...changes.map(change => change.period)];
  const mixed_until = evidence.filter(e => isStrictDate(e.date) && contradicts(periods, e)).at(-1)?.date;
  return mixed_until ? [{ ...first, mixed_until }, ...periods.slice(1)] : periods;
}

const names = (method: CostMethod) => COST_METHOD_NAMES[method];

/** For an import: the first trade that these periods would give another method than `own`, the periods it was booked under. */
export function tradeAgainstPeriods(periods: readonly CostMethodPeriod[], history: readonly TradeHistoryRow[], pool: readonly UsdPoolRecord[], own: CostMethodPeriod[]): string | undefined {
  if (!periods.length) return;
  const evidence = methodEvidence(history, [], pool);
  const used = currentPeriods(history, evidence, undefined, own);
  const other = evidence.map(e => ({ ...e, method: e.method ?? periodAt(used, e.date)?.method })).find(e => contradicts(periods, e));
  return other && `The trade ${sandboxExternalText("LY:" + other.reference)} of ${other.date} is booked with ${names(other.method!)}, but the cost method for that day would be ${names(periodAt(periods, other.date)!.method)}.`;
}

/**
 * The one rule: each trade uses the method of the company's period containing
 * its day. Returns the periods to save before the first journal, or the hold.
 */
export function planCostMethod(commands: readonly TradeClaim[], journals: readonly Journal[], pool: UsdPoolStore, decision: MethodDecision = {}): CostMethodPlan | { hold: string } {
  const mixed = commands.find(c => c.mixed)?.mixed;
  const members: readonly TradeClaim[] = mixed?.summary.rows ?? commands;
  const point = commands.find(c => c.position_checkpoint)?.position_checkpoint;
  const trades = commands.some(c => c.mixed && c.at_par) ? [] : members.filter(m => m.cost_basis || (m.tradeType === "Sell" && !m.at_par));
  const basis = trades.find(t => t.cost_basis)?.cost_basis;
  const method = basis?.method ?? commands.find(c => c.gains_method)?.gains_method ?? (trades.length ? "fifo" : undefined);
  const { stated, change, saved } = decision;
  if (!method && !stated && !change) return { periods: [] };
  let evidence: MethodEvidence[];
  let periods: CostMethodPeriod[];
  let known: boolean;
  try {
    pool.reset();
    const history = tradeHistory.read() ?? [];
    evidence = methodEvidence(history, journals, pool.read() ?? []);
    periods = currentPeriods(history, evidence, change?.confirmed.from ?? method);
    known = storedPeriods().length > 0;
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    return { hold: POOL_HISTORY_UNAVAILABLE };
  }
  const before = periods;
  const last = periods.at(-1);
  let unfinished: string[] = [];
  if (stated && !saved && last?.method !== stated) {
    // An attempt without a journal binds nobody: its order stays held on its own.
    // Trades since a change in the same plan are the change's own to check.
    const against = evidence.filter(e => e.booked && e.method && e.method !== stated && e.date >= (last?.from ?? "") && !(change && e.date >= change.from)).at(-1);
    if (against) return { hold: `earlier_gains_method says ${names(stated)}, but the trade ${sandboxExternalText("LY:" + against.reference)} (${against.date}) is recorded with ${names(against.method!)}. ` +
      `Only a method that no booked trade uses can be corrected. Continue with ${names(against.method!)}, or change the method at the start of a financial year.` };
    periods = last?.from ? periods.slice(0, -1) : [{ method: stated, from: null }];
    unfinished = evidence.filter(e => !e.booked && e.method && e.method !== stated).map(e => e.reference);
    evidence = evidence.filter(e => e.booked);
  }
  /** How the owner can correct a period that rests on no recorded trade. */
  const correction = (period: CostMethodPeriod | undefined) => {
    if (!period || evidence.some(e => e.booked && e.method === period.method && e.date >= (period.from ?? ""))) return "";
    const unmarked = evidence.filter(e => !e.method).at(-1);
    const attempts = evidence.filter(e => !e.booked && e.method === period.method).map(e => sandboxExternalText("LY:" + e.reference));
    return (unmarked && !known ? ` Sales booked earlier from Lightyear's gains report without a recorded method count as FIFO (latest ${unmarked.date}).` : ` No booked trade is recorded with ${names(period.method)}.`) +
      (attempts.length ? ` The books have no journal for the unfinished ${attempts.slice(0, 5).join(", ")}: check that first.` : "") +
      " If the owner confirms that the company has used the other method until now, say so once with earlier_gains_method.";
  };
  if (change) {
    const { from, confirmed } = change;
    const to = change.method;
    if (confirmed.from === to) return { hold: `The method change names ${names(to)} as both the old and the new method.` };
    // Sales without a recorded method were booked with the old one.
    const old = evidence.find(e => e.date >= from && (e.method ?? confirmed.from) !== to);
    if (old) return { hold: `The method cannot change from ${names(confirmed.from)} to ${names(to)} on ${from}: the trade of ${old.date} is already recorded with ${names(old.method ?? confirmed.from)}. ` +
      `One method applies to all securities and Lightyear accounts of a company for the whole financial year. Continue with ${names(old.method ?? confirmed.from)}.` + correction(periods.at(-1)) };
    if (!saved) {
      let current = periods.at(-1);
      // The owner moves the saved change to the proven first day of the financial year.
      if (current?.from && current.method === to && from !== current.from && from > (periods.at(-2)!.from ?? "")) {
        const { from: day } = current;
        const late = evidence.find(e => e.date >= day && e.date < from && (e.method ?? to) === to);
        if (late) return { hold: `The change to ${names(to)} cannot move from ${day} to ${from}: the trade ${sandboxExternalText("LY:" + late.reference)} of ${late.date} counts as ${names(to)}. Continue without method_change if ${day} is right. Otherwise: ` +
          (late.booked ? `correct the trades booked with ${names(to)} before ${from} first (a draft can be deleted in e-arveldaja), then repeat the change.`
            : `the books have no journal for that unfinished attempt, so check it first. If no trade is booked with ${names(to)}, take the change back with earlier_gains_method (${names(confirmed.from)}), then give the change again from ${from}.`) };
        periods = periods.slice(0, -1);
        current = periods.at(-1);
      }
      if (current && (current.method !== confirmed.from || (current.from ?? "") >= from)) {
        return { hold: `The method change goes from ${names(confirmed.from)} to ${names(to)} on ${from}, but the company already uses ${names(current.method)}${current.from ? ` since ${current.from}` : ""}. Continue without method_change, or correct it.` + correction(current) };
      }
      periods = [...(current ? periods : [{ method: confirmed.from, from: null }]),
        { method: to, from, reason: confirmed.reason, comparatives_considered: confirmed.comparatives_considered }];
    }
  }
  const other = periods.length ? evidence.find(e => contradicts(periods, e)) : undefined;
  if (other) return { hold: `The trade ${sandboxExternalText("LY:" + other.reference)} of ${other.date} is booked with ${names(other.method!)}, but the company's saved method for that day is ${names(periodAt(periods, other.date)!.method)}. ` +
    "One method applies to all securities and Lightyear accounts of a company for the whole financial year. Check the entry with the owner before booking anything else. " +
    `Delete a mistaken draft in e-arveldaja and repeat the preview. If ${names(other.method!)} is the company's method and no trade is booked with another, the owner can say so with earlier_gains_method. ` +
    `If the company changed to it at the start of that financial year, give the change again (capital_gains_method_change or cost_basis.method_change).` };
  const plan = () => ({ periods, ...(stated || change ? { before } : {}), ...(unfinished.length ? { unfinished } : {}) });
  if (!method) return plan();
  if (!periods.length) periods = [{ method, from: null }];
  for (const { date } of trades) {
    const period = periodAt(periods, date)!;
    if (period.method === method) continue;
    const next = periods[periods.indexOf(period) + 1];
    return { hold: `This plan uses ${names(method)}, but the company's trades of ${date} are recorded with ${names(period.method)}. ` + (next
      ? `The company changed to ${names(next.method)} only on ${next.from}, the start of a financial year. Book earlier trades with ${names(period.method)}, in a separate statement.`
      : `One method applies to all securities and Lightyear accounts of a company and cannot change within a financial year. Continue with ${names(period.method)}. ` +
        "Only at the start of a financial year can the owner change it for a documented reason (RTJ 1 p 69-73): opening as_of = the last day of the previous financial year, with cost_basis.method_change, or a statement from the first day of the year with capital_gains_method_change." + correction(period)) };
  }
  const start = periodAt(periods, trades.at(-1)?.date ?? "")?.from ?? "";
  const recorded = recordedMethod(evidence.filter(e => e.booked && e.date >= start));
  if (recorded?.conflict && !stated && (point ? !point.adjustment_id : !basis && !known)) {
    return { hold: `The books contradict themselves: the trades of ${recorded.date} are recorded with ${recorded.methods.map(names).join(" and ")}, but a sale of ${recorded.conflict} has a FIFO cost and no recorded change of method. ` +
      "Check that sale with the owner. Correct its cost to the company's method with a documented entry, then repeat with the corrected opening lots, a new reconciliation_id and an adjustment_id naming that correction. " +
      "If it was booked from a gains report exported with average cost, the owner can say so once with earlier_gains_method." };
  }
  return plan();
}

/** Booked sales which this report would value with another method. The duplicate stays skipped. */
export function duplicateMethodWarnings(duplicates: readonly { reference: string }[], journals: readonly Journal[], pool: UsdPoolStore, method: CostMethod): string[] {
  const refs = new Set(duplicates.map(d => d.reference));
  if (!refs.size) return [];
  const history = tradeHistory.read() ?? [];
  const evidence = methodEvidence(history, journals, pool.read() ?? []);
  const periods = currentPeriods(history, evidence, undefined);
  const other = evidence.filter(e => e.sale && refs.has(e.reference) && (e.method ?? periodAt(periods, e.date)?.method) !== method);
  return other.length ? [`${other.length} sale(s) in this statement are already booked with ${names(method === "fifo" ? "weighted_average" : "fifo")}` +
    `${other.some(e => !e.method) ? " (assumed, because no method was saved)" : ""}, but the gains file uses ${names(method)}: ` +
    `${other.slice(0, 10).map(e => sandboxExternalText("LY:" + e.reference)).join(", ")}${other.length > 10 ? ", …" : ""}. They were not booked again. Check with the owner which report is the company's.`] : [];
}

function samePortfolio(a?: string, b?: string): boolean {
  // An old row without the broker identifier cannot disprove overlap.
  return !a || !b || a === b;
}

function checkContinuity(point: PositionCheckpoint, history: TradeHistoryRow[], journals: readonly Journal[], created?: ReadonlySet<number>): string | undefined {
  const points = history.flatMap(row => row.position_checkpoint ? [row.position_checkpoint] : []);
  const prior = points.filter(p => samePortfolio(p.lightyear_account, point.lightyear_account))
    .sort((a, b) => b.through.localeCompare(a.through))[0];
  if (!prior) return;
  if (prior.through > point.as_of) return mismatch;
  if (point.adjustment_id && (point.adjustment_id === point.reconciliation_id ||
      points.some(p => p.adjustment_id === point.adjustment_id || p.reconciliation_id === point.adjustment_id))) return mismatch;
  // Older versions allowed intermediate purchases without a position checkpoint.
  // The same gap can occur after a partial execution. Do not silently roll
  // forward the stale lots even when the owner copied their exact digest.
  const intervening = journals.some(j => !j.is_deleted && !created?.has(j.id ?? 0) &&
    j.effective_date?.slice(0, 10) > prior.through && j.effective_date.slice(0, 10) <= point.as_of &&
    /^(?:(?:LY:)?OR-|LY:MONTH:)/i.test(j.document_number?.trim() ?? ""));
  if ((intervening || prior.method !== point.method || prior.closing_sha256 !== point.opening_sha256 ||
       prior.investment_account !== point.investment_account || prior.investment_dimension_id !== point.investment_dimension_id) &&
      (!point.adjustment_id || points.some(p => p.reconciliation_id === point.reconciliation_id))) return mismatch;
}

/** Preview and execute, including a final check under the shared company history lock. */
export function tradeHistoryHold(
  commands: readonly TradeClaim[], journals: readonly Journal[], pool: UsdPoolStore,
  review?: { duplicates: readonly { reference: string }[]; reporting_method?: TradeClaim["reporting_method"]; created?: ReadonlySet<number>; decision?: MethodDecision },
): string | undefined {
  const duplicates = new Set(review?.duplicates.map(d => d.reference));
  const bound = commands.find(c => c.prior_orders_sha256)?.prior_orders_sha256;
  if (bound && historyDigest(journals, review?.created) !== bound) return transitionHold;
  if (!commands.length && !duplicates.size) return undefined;
  const conflicts = (ref: string, method: TradeClaim["reporting_method"]) =>
    duplicates.has(ref) && (method ?? "efs_fair_value") !== (review?.reporting_method ?? "efs_fair_value");
  let history;
  try {
    tradeHistory.reset();
    history = tradeHistory.read();
  } catch {
    return missing;
  }
  if (!history) return missing;
  const groups = history.filter(h => h.monthly_summary);
  const mixed = commands.find(c => c.mixed)?.mixed?.summary;
  const mixedHistory = history.filter(h => h.mixed_summary);
  // MCP and CSV can give the same conversion different references. A linked
  // conversion cannot be shared with another source in an MCP-booked month.
  const mcpMonth = mixed?.source === "lightyear_mcp" ? mixed.month : undefined;
  // Income keeps its own conversion: both are named by MCP, so the month's journal shows that it does not hold it.
  const separate = (conversion: string, month: MixedSummary) => isMcpReference(conversion) && !mixedRefs(month).includes(conversion);
  for (const h of history) {
    const saved = h.mixed_summary;
    if (mcpMonth && h.conversion_reference && h.date.startsWith(mcpMonth) && !(h.kind === "Distribution" && separate(h.conversion_reference, mixed!))) return overlap;
    if (saved?.source !== "lightyear_mcp") continue;
    if (mcpMonth && mixed && (mixed.lightyear_account === saved.lightyear_account) !==
        (mixed.account_digest === saved.account_digest)) {
      return "The selected Lightyear MCP account does not match the saved account identity. Check the broker account and previous reconciliation.";
    }
    if (commands.some(c => (c.conversion_reference || c.tradeType === "Conversion") && c.date.startsWith(saved.month) &&
        !(!c.tradeType && c.conversion_reference && separate(c.conversion_reference, saved)))) return overlap;
  }
  const known = new Map([...groups, ...mixedHistory].map(h => [h.reference, h.journal_id]));
  const members: TradeClaim[] = mixed ? mixed.rows.map(r => ({ ...r, reporting_method: mixed.reporting_method })) : [...commands];
  const basis = members.find(c => c.cost_basis)?.cost_basis;
  const afterOpening = (id: number | null | undefined, date: string | undefined) =>
    !review?.created?.has(id ?? 0) && (!date || (basis && date > basis.as_of) || (mixed && date >= mixed.month + "-01"));
  const monthly = commands.find(c => c.monthly)?.monthly;
  const point = commands.find(c => c.position_checkpoint)?.position_checkpoint;
  const plan = planCostMethod(commands, journals, pool, review?.decision);
  if ("hold" in plan) return plan.hold;
  if (point && checkContinuity(point, history, journals, review?.created)) return mismatch;
  if (members.some(m => (m.tradeType === "Buy" || m.tradeType === "Sell") && !m.cost_basis) &&
      history.some(h => h.position_checkpoint && samePortfolio(h.position_checkpoint.lightyear_account, commands[0]?.lightyear_account))) {
    return "Continue the recorded FIFO or weighted-average ledger with cost_basis, including on purchases. Use the previous closing lots and reconcile any intervening changes.";
  }
  if (monthly?.transition && groups.some(h => h.monthly_summary?.lightyear_account === monthly.lightyear_account)) return transitionHold;
  const priorSwitch = groups.find(h => h.monthly_summary?.transition &&
    h.monthly_summary.lightyear_account === monthly?.lightyear_account)?.monthly_summary;
  const cutover = monthly?.transition ? monthly : priorSwitch;
  const through = cutover?.transition?.through;
  if (monthly && through) {
    if (monthly.month <= through.slice(0, 7) || (monthly.transition && priorSwitch) ||
        priorOrdersDigest(journals, through) !== cutover?.prior_orders_sha256) return transitionHold;
    if (priorSwitch) {
      const saved = groups.find(h => h.monthly_summary === priorSwitch)!;
      const entries = journals.filter(j => !j.is_deleted && j.document_number === priorSwitch.document_number);
      if (entries.length !== 1 || entries[0]!.title !== monthlyTitle(priorSwitch) || checkJournalDetail(entries[0]!, {
        journal_id: saved.journal_id, document_number: priorSwitch.document_number, effective_date: saved.date,
        postings: saved.postings, broker: null, registration: "registered",
      }) !== "ok") return transitionHold;
    }
  }
  const cost = monthly?.reporting_method === "efs_micro_abridged_cost";
  const refs = new Set(monthly?.rows.map(r => r.reference));
  const creating = new Set<string>();
  const linked = new Set<string>();
  for (const command of commands) {
    if (command.conversion_reference) {
      if (command.reference === command.conversion_reference) return overlap;
      linked.add(command.conversion_reference);
    }
    for (const ref of orderRefs(command)) {
      if (creating.has(ref)) return overlap;
      creating.add(ref);
    }
  }
  const methods = new Map(history.filter(h => (h.kind === "Buy" || h.kind === "Sell") && h.journal_id).map(h => [h.journal_id, h.reporting_method]));
  const claimed = history.filter(h => historyRefs(h).some(ref => creating.has(ref)));
  if (claimed.length) {
    return overlap + " Already recorded: " + claimed.map(h => sandboxExternalText("LY:" + h.reference) +
      (h.journal_id === null ? " (no journal id: unresolved attempt)" : " (journal " + h.journal_id + ")")).join(", ") +
      ". Check each journal with get_journal. Only a per-trade journal that e-arveldaja reports deleted frees its order on the next preview; a failed read keeps the hold.";
  }
  for (const h of history) {
    if (h.kind === "Distribution") continue;
    if (h.kind === "Sell" && h.cost_basis && !review?.created?.has(h.journal_id ?? 0) && members.some(m => m.tradeType === "Buy" &&
        (m.monthly ? affectedSale(m.monthly, h) : m.date <= h.date &&
         (!m.isin || !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(m.isin) || m.isin === h.isin)))) {
      return "An earlier or same-day purchase may change the disposal booked on " + h.date +
        " (journal " + (h.journal_id ?? "pending") + "). Reconcile the order of trades and recalculate the affected sales before booking.";
    }
    if (mixed || basis || monthly && (h.kind === "Monthly" || h.kind === "Mixed")) {
      if (monthly && h.date >= monthly.month + "-01") return overlap;
      if (afterOpening(h.journal_id, h.date)) return overlap;
      if (!h.journal_id || !journals.some(j => j.id === h.journal_id && checkJournalDetail(j, {
        journal_id: h.journal_id, document_number: "LY:" + h.reference, effective_date: h.date,
        ...(h.monthly_summary ? { title: monthlyTitle(h.monthly_summary) } : {}),
        ...(h.mixed_summary ? { title: mixedTitle(h.mixed_summary) } : {}),
        postings: h.postings, broker: null, registration: review?.created?.has(h.journal_id!) ? "draft" : "registered",
      }) === "ok")) return transitionHold;
    }
    if (h.cost_basis && !basis && members.some(m => m.tradeType === "Sell")) return policy;
  }
  for (const h of mixedHistory) {
    const saved = h.mixed_summary!;
    const j = journals.find(j => j.id === h.journal_id && !j.is_deleted);
    if (!j || listedJournalConflicts(j, { journal_id: h.journal_id, document_number: saved.document_number,
      effective_date: h.date, title: mixedTitle(saved), postings: h.postings, registration: "either", broker: null })) return missing;
    if (monthly && (monthly.reporting_method !== saved.reporting_method || monthly.month <= saved.month)) return policy;
    for (const c of members) {
      if (!c.tradeType) continue;
      if (c.date.slice(0, 7) <= saved.month) return overlap;
      if ((c.monthly?.reporting_method ?? c.reporting_method ?? "efs_fair_value") !== saved.reporting_method && c.tradeType !== "Conversion") return policy;
      if (!basis && c.tradeType === "Sell" && saved.rows.some(m => m.cost_basis)) return policy;
    }
  }
  for (const j of journals) {
    if (j.is_deleted) continue;
    const number = String(j.document_number ?? "").trim();
    const explicit = /^Lightyear (?:Buy|Sell): .* \[(efs_micro_abridged_cost|efs_fair_value)\]$/.exec(j.title ?? "");
    if (explicit && (!j.id || methods.get(j.id) !== explicit[1])) return missing;
    if (/^LY:MONTH:/i.test(number) && (!j.id || known.get(number.slice(3)) !== j.id)) return missing;
    if (/^Lightyear \d{4}-\d{2} (?:EUR buys|trades) /.test(j.title ?? "") && !/^LY:MONTH:/.test(number)) return missing;
    if ((mixed ? creating : linked).has(number.replace(/^LY:/i, ""))) return overlap;
    if (mcpMonth && /^(?:LY:)?CN-/i.test(number) && (!j.effective_date || j.effective_date.startsWith(mcpMonth))) return overlap;
    if ((mixed || basis) && isOrder(number) && (afterOpening(j.id, j.effective_date?.slice(0, 10)) ||
        (!review?.created?.has(j.id ?? 0) && j.registered !== true))) return overlap;
    if (monthly && isOrder(number)) {
      const date = j.effective_date?.slice(0, 10);
      if (!date || !isStrictDate(date) || date >= monthly.month + "-01") return overlap;
      if (!through || date > through || j.registered !== true || !j.id) return transitionHold;
    }
    if (monthly && refs.has(number.replace(/^LY:/i, ""))) return overlap;
  }
  // Check method across both stores. Pool intents can predate journal creation,
  // and a recovered pool journal may have no individual history row.
  const orders = members.filter(c => !c.monthly && (c.tradeType === "Buy" || c.tradeType === "Sell"));
  const micro = "efs_micro_abridged_cost";
  if (orders.some(c => c.tradeType === "Sell" && c.reporting_method === micro && !c.cost_basis)) return sale;
  const signedThrough = groups.map(g => g.monthly_summary?.transition?.through ?? "").sort().at(-1) ?? "";
  const checkPrior = (kind: string, method: TradeHistoryRow["reporting_method"], date: string | undefined) => {
    if (kind !== "Buy" && kind !== "Sell") return;
    if (method !== undefined && method !== micro && method !== "efs_fair_value") return missing;
    for (const command of orders) {
      if (command.cost_basis) {
        if (method && method !== command.reporting_method) return policy;
        continue;
      }
      if (command.tradeType === "Sell" && method === micro) return sale;
      if (command.tradeType !== "Buy") continue;
      if (method === micro && command.reporting_method !== micro) return policy;
      if (command.reporting_method !== micro || (!method && date && date <= signedThrough)) continue;
      if (kind === "Sell") {
        if (!date || date >= command.date) return sale;
        continue;
      }
      if (method !== micro) return policy;
    }
  };
  for (const row of history) {
    if (row.kind === "Buy" && conflicts(row.reference, row.reporting_method)) return policy;
    const hold = checkPrior(row.kind, row.reporting_method, row.date);
    if (hold) return hold;
  }
  if (monthly || mixed || orders.length || duplicates.size || linked.size) {
    try {
      pool.reset();
      const records = pool.read();
      // Duplicate-only previews already isolate unverified drafts when the
      // pool is unavailable. Preserve their journal IDs for reconciliation.
      if (!records && (monthly || mixed || orders.length || linked.size)) return POOL_HISTORY_UNAVAILABLE;
      if (!mixedEventsMatch(records ?? [], history)) return missing;
      for (const event of records ?? []) {
        if (event.record !== "event") continue;
        if (mcpMonth && ["conversion_out", "buy_relief", "sell_in"].includes(event.kind) &&
            new Date(event.ts * 1000).toISOString().startsWith(mcpMonth)) return overlap;
        if ((mixed ? creating : linked).has(event.ref)) return overlap;
        if (event.kind === "buy_relief" && conflicts(event.ref, event.reporting_method)) return policy;
        if (event.kind === "buy_relief" || event.kind === "sell_in") {
          const hold = checkPrior(event.kind === "buy_relief" ? "Buy" : "Sell", event.reporting_method, event.effective_date);
          if (hold) return hold;
        }
        if (!monthly) continue;
        if (refs.has(event.ref) || event.ref === monthly.document_number.slice(3)) return overlap;
        if (event.kind === "buy_relief" && (cost !== (event.reporting_method === micro))) return policy;
        if (event.kind === "sell_in" && (!event.effective_date || event.effective_date >= monthly.month + "-01")) return sale;
      }
    } catch (error) {
      if (error instanceof LockBusyError) throw error;
      return POOL_HISTORY_UNAVAILABLE;
    }
  }
  if (monthly) {
    for (const h of history) {
      if (h.kind === "Distribution" || h.kind === "Mixed") continue;
      if (h.monthly_summary && h.monthly_summary.reporting_method !== monthly.reporting_method) return policy;
      if (h.kind !== "Monthly" && h.date < monthly.month + "-01" &&
          (!through || h.date > through || !h.journal_id || !journals.some(j => j.id === h.journal_id &&
            j.document_number === "LY:" + h.reference && j.effective_date?.slice(0, 10) === h.date &&
            !j.is_deleted && j.registered === true))) return transitionHold;
      if (h.reporting_method !== undefined && h.reporting_method !== monthly.reporting_method) return policy;
      if (cost && h.kind === "Buy" && h.reporting_method !== micro && (!through || h.date > through)) return policy;
      if (refs.has(h.reference.trim()) || (h.kind !== "Monthly" && h.date.slice(0, 7) === monthly.month)) return overlap;
      if (h.kind === "Sell" && affectedSale(monthly, h)) return sale;
    }
  }
  for (const command of members) {
    if (!command.monthly && /^MONTH:/i.test(command.reference.trim())) return overlap;
    for (const group of groups) {
      const summary = group.monthly_summary!;
      if (summary.transition && command.tradeType && command.date <= summary.transition.through) return transitionHold;
      if (!command.monthly && command.tradeType === "Buy" &&
          (command.reporting_method ?? "efs_fair_value") !== summary.reporting_method) return policy;
      if (command.cost_basis && command.reporting_method !== summary.reporting_method) return policy;
      if (command.tradeType === "Sell" && summary.reporting_method === micro && !command.cost_basis) return sale;
      if (command.reference === group.reference ||
          summary.rows.some(r => refs.has(r.reference) || command.reference.trim() === r.reference) ||
          (command.tradeType === "Buy" && !command.monthly && command.date.slice(0, 7) === summary.month)) return overlap;
      if (command.tradeType === "Sell" && !command.cost_basis && affectedSale(summary, command)) return sale;
    }
  }
  return undefined;
}

/** Save with each command what its conversions are, so that the other source recognises them later. */
export function bindConversionFacts(commands: readonly TradeClaim[], rows: readonly AccountStatementRow[]): void {
  const facts = new Map(statementConversions(rows).map(conversion => [conversion.reference, conversion.facts]));
  for (const command of commands) {
    const own = [...orderRefs(command)].flatMap(reference => facts.has(reference) ? [[reference, facts.get(reference)!] as const] : []);
    if (own.length) command.conversion_facts = Object.fromEntries(own);
  }
}

/**
 * Last safety net directly before a write, whatever the pairing decided: the conversion of this command is already claimed
 * under the other source's name. A claim saved without facts counts when its own entry moved the same EUR that day.
 * Two references of one source are two conversions, also when they are equal.
 */
export function conversionBookedElsewhere(command: TradeClaim, history: readonly TradeHistoryRow[], records: readonly UsdPoolRecord[]): string | undefined {
  for (const [reference, facts] of Object.entries(command.conversion_facts ?? {})) {
    const { ts, eur, usd } = readConversionFacts(facts);
    const on = (date: string) => new Date(ts * 1000).toISOString().startsWith(date);
    const other = (name: string) => isMcpReference(name) !== isMcpReference(reference);
    const moved = (postings: ReadonlyArray<{ type: string; amount_cents: number }>) =>
      postings.some(posting => posting.type === (eur > 0 ? "D" : "C") && posting.amount_cents === Math.abs(eur));
    const claim = history.find(row => Object.entries(row.conversion_facts ?? {}).some(([name, saved]) => other(name) && saved === facts) ||
      (!row.conversion_facts && (row.mixed_summary
        ? row.mixed_summary.rows.some(member => member.conversion_reference && other(member.conversion_reference) && on(member.date) && moved(member.postings.map(([, , type, amount_cents]) => ({ type, amount_cents }))))
        : !!row.conversion_reference && other(row.conversion_reference) && on(row.date) && moved(row.postings))));
    const event = claim ? undefined : records.find(record => record.record === "event" && record.kind === "conversion_out" && other(record.ref) && record.ts === ts && record.usd_cents === usd);
    const found = claim ?? (event?.record === "event" ? { reference: event.ref, journal_id: event.journal_id } : undefined);
    if (found) return `The currency conversion of ${command.date} that ${sandboxExternalText("LY:" + command.reference)} would use is already booked with ${sandboxExternalText("LY:" + found.reference)} (${
      found.journal_id === null ? "no journal id" : "journal " + found.journal_id}). The two Lightyear sources name it differently. Nothing is booked. Compare the two with the owner.`;
  }
  return undefined;
}

/** Reserve before POST. USD-funded trades already have a durable pool intent. */
export function reserveTrade(command: TradeClaim, postings: PoolPosting[]): TradeHistoryRow | undefined {
  const kind = command.tradeType ?? (command.conversion_reference ? "Distribution" : undefined);
  if (kind !== "Buy" && kind !== "Sell" && kind !== "Mixed" && kind !== "Distribution") return undefined;
  const row: TradeHistoryRow = {
    kind: command.monthly ? "Monthly" : kind, reference: command.reference, date: command.date,
    ...(command.lightyear_account ? { lightyear_account: command.lightyear_account } : {}),
    ...(command.position_checkpoint ? { position_checkpoint: command.position_checkpoint } : {}),
    ...(command.gains_method ? { gains_method: command.gains_method } : {}),
    ...(command.at_par ? { at_par: command.at_par } : {}),
    ...(command.conversion_reference ? { conversion_reference: command.conversion_reference } : {}),
    ...(command.conversion_facts ? { conversion_facts: command.conversion_facts } : {}),
    isin: command.isin ?? "", ticker: command.ticker ?? "", journal_id: null, postings,
    ...(command.monthly ? { monthly_summary: command.monthly } : {}),
    ...(command.mixed ? { mixed_summary: command.mixed.summary } : {}),
    ...(command.cost_basis ? { cost_basis: command.cost_basis } : {}),
    ...(command.reporting_method ? { reporting_method: command.reporting_method } : {}),
  };
  validateTradeHistory([row]);
  const refs = orderRefs(command);
  const saved = tradeHistory.upsertIf([row], records => !records.some(h =>
    historyRefs(h).some(ref => refs.has(ref))));
  if (!saved) throw new Error("Existing Lightyear order claim.");
  return row;
}
