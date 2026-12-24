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
import { journalReservations, pendingJournals } from "./journal-reservations.js";
import type { PoolPosting, UsdPoolRecord, UsdPoolStore } from "./usd-pool.js";
import { mixedRefs, mixedTitle, validMixed, type MixedMonth, type MixedSummary } from "./monthly-mixed.js";
import { AVERAGE_COST_TITLE, COST_METHOD_NAMES, earlierGainsMethodSchema, methodChangeSchema, type CostBasisSummary, type CostMethod, type EarlierGainsMethod, type MethodChange, type OrderCostBasis, type PositionCheckpoint } from "./cost-basis.js";

/** A sale booked without a recorded cost method. */
export interface EarlierSale { reference: string; date: string; journal_id: number | null }

/** Unlike a pending reservation, an order's membership survives success and document renames. */
export interface TradeHistoryRow {
  lightyear_account?: string;
  position_checkpoint?: PositionCheckpoint;
  /** Owner-confirmed change of cost method, saved with the first journal booked under the new one. */
  method_change?: MethodChange;
  /** Last day of the old method. Rows without it use the opening day of their cost_basis. */
  method_change_as_of?: string;
  /** Cost method of the broker gains report behind this sale. Missing on older rows, which count as FIFO. */
  gains_method?: CostMethod;
  /** A cash fund sold at par: no cost was calculated, so the sale says nothing about the method. */
  at_par?: true;
  /** Owner's statement about older sales without gains_method, saved with the next trade booked. */
  earlier_gains_method?: EarlierGainsMethod;
  /** Exactly the sales that statement covers, as approved. */
  earlier_gains_sales?: EarlierSale[];
  conversion_reference?: string;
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
          (rowCostBasis(row)?.method ?? row.gains_method ?? row.method_change.from) === row.method_change.from)) ||
        (row.gains_method !== undefined && (!["fifo", "weighted_average"].includes(row.gains_method) || !["Sell", "Mixed"].includes(row.kind) || rowCostBasis(row) !== undefined)) ||
        (row.method_change_as_of !== undefined && (!row.method_change || !isStrictDate(row.method_change_as_of) || row.method_change_as_of >= row.date)) ||
        (row.at_par !== undefined && (row.at_par !== true || !["Sell", "Mixed"].includes(row.kind) || row.gains_method !== undefined || rowCostBasis(row) !== undefined)) ||
        ((row.earlier_gains_method !== undefined || row.earlier_gains_sales !== undefined) && (!earlierGainsMethodSchema.safeParse(row.earlier_gains_method).success ||
          !isStrictDate(row.earlier_gains_method!.through) || !Array.isArray(row.earlier_gains_sales) || !row.earlier_gains_sales.length ||
          row.earlier_gains_sales.some(sale => typeof sale?.reference !== "string" || !isStrictDate(sale.date) || sale.date > row.earlier_gains_method!.through))) ||
        (row.conversion_reference !== undefined && (typeof row.conversion_reference !== "string" ||
          !row.conversion_reference.trim() || row.kind === "Monthly" || row.kind === "Mixed")) ||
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
  /** Owner-confirmed change of cost method, saved with the first journal booked under the new one. */
  method_change?: MethodChange;
  /** Last day of the old method. Rows without it use the opening day of their cost_basis. */
  method_change_as_of?: string;
  /** Cost method of the broker gains report behind this sale. Missing on older rows, which count as FIFO. */
  gains_method?: CostMethod;
  /** A cash fund sold at par: no cost was calculated, so the sale says nothing about the method. */
  at_par?: true;
  /** Owner's statement about older sales without gains_method, saved with the next trade booked. */
  earlier_gains_method?: EarlierGainsMethod;
  /** Exactly the sales that statement covers, as approved. */
  earlier_gains_sales?: EarlierSale[];
  conversion_reference?: string;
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

/** Free per-trade claims whose journal RIK proves deleted: a GET answering
 * 404 / 409 "No such object.", or a readback with is_deleted. A read error, a
 * pooled (USD) order and any monthly, mixed, linked, checkpoint or cost_basis row
 * keep their claim, so the history hold still fails closed: a cost_basis row is
 * part of a reconciled position ledger even when the checkpoint sits on a later
 * row of its batch. Returns one note per freed row. */
export async function releaseDeletedTradeClaims(
  commands: readonly TradeClaim[], pool: UsdPoolStore, get: (id: number) => Promise<Journal>, journals: readonly Journal[] = [],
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
    let deleted = false;
    try {
      const journal = await get(row.journal_id);
      deleted = journal?.id === row.journal_id && journal.is_deleted === true;
    } catch (error) {
      deleted = isNotFoundHttpError(error);
    }
    if (!deleted) continue;
    if (declares(row) && !keepDeclaration(row, history, journals, records)) continue;
    // Only the unchanged row may go: a concurrent rebooking keeps its new claim.
    if (!tradeHistory.removeIf([row.reference], own => own.some(saved => isDeepStrictEqual(saved, row)))) continue;
    notes.push(`Released the local Lightyear history row for ${sandboxExternalText("LY:" + row.reference)}: its journal ${row.journal_id} was deleted in e-arveldaja, so the order can be booked again.` + (row.method_change ? " If no other trade uses the changed cost method, the change must be confirmed again." : ""));
  }
  return notes;
}

/** The reason for a change, or the owner's statement, outlives its first journal while another trade rests on it:
 * it moves to the earliest of them. False when it cannot move, so the row has to stay. */
function keepDeclaration(row: TradeHistoryRow, history: readonly TradeHistoryRow[], journals: readonly Journal[], pool: readonly UsdPoolRecord[]): boolean {
  const { method_change, method_change_as_of, earlier_gains_method, earlier_gains_sales } = row;
  const others = history.filter(h => h !== row);
  const from = changeOf(row)?.as_of ?? "";
  const resting = methodEvidence(others, journals.filter(j => j.id !== row.journal_id), pool).filter(e => !e.assumed && e.method === methodOf(row) && e.date > from);
  if (!resting.length) return true;
  const heir = others.filter(h => h.journal_id !== null && !declares(h) && methodOf(h) === methodOf(row) && h.date > from).sort((a, b) => a.date.localeCompare(b.date))[0];
  return !!heir && tradeHistory.upsertIf([{ ...heir,
    ...(method_change ? { method_change, method_change_as_of } : {}),
    ...(earlier_gains_method ? { earlier_gains_method, earlier_gains_sales } : {}),
  }], current => current.some(saved => isDeepStrictEqual(saved, heir)));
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
  investment_account: number, investment_dimension_id?: number, method_change?: MethodChange, method_change_as_of?: string): void {
  if (lightyear_account) for (const command of commands) command.lightyear_account = lightyear_account;
  // The first sale from a gains report carries the change, as the first calculated trade does below.
  const sale = commands.find(c => c.gains_method);
  if (method_change && sale) Object.assign(sale, { method_change, method_change_as_of });
  if (!commands.some(c => c.cost_basis || c.mixed || c.monthly)) return;
  const digest = historyDigest(evidence);
  for (const command of commands) command.prior_orders_sha256 = digest;
  // The first journal carries the change, so a partial run cannot lose it.
  const first = commands.find(c => c.cost_basis || c.mixed?.summary.rows.some(r => r.cost_basis));
  if (method_change && first) Object.assign(first, { method_change, method_change_as_of });
  // Only persist a closing balance once the last security trade is created.
  // Every earlier order remains independently reserved on a partial failure.
  const last = [...commands].reverse().find(c => c.cost_basis || c.mixed?.summary.rows.some(r => r.cost_basis));
  if (summary && last) {
    const { closing_lots: _lots, ...point } = summary;
    last.position_checkpoint = { ...point, ...(lightyear_account ? { lightyear_account } : {}),
      investment_account, investment_dimension_id: investment_dimension_id ?? null };
  }
}

const mismatch = "Opening positions or investment ledger differ from the last recorded closing lots. Compare the registered holdings, accounts, dimensions, amounts and fees. For a documented adjustment or account transfer supply a new reconciliation_id and a separate adjustment_id.";

interface RecordedMethod { methods: CostMethod[]; date: string; conflict?: string; assumed?: string }
/** `assumed`: the broker's cost without a recorded method, which counts as FIFO. */
interface MethodEvidence extends EarlierSale { method: CostMethod; assumed: boolean }
/** `as_of`: the last day of the old method, the last day of a financial year. */
interface RecordedChange { from: CostMethod; to: CostMethod; as_of: string }

const saleKey = (sale: EarlierSale) => sale.reference + "|" + sale.date;
const methodOf = (row: TradeHistoryRow) => rowCostBasis(row)?.method ?? row.gains_method;

function changeOf(row: TradeHistoryRow): RecordedChange | undefined {
  const as_of = row.method_change_as_of ?? rowCostBasis(row)?.as_of;
  const to = methodOf(row);
  return row.method_change && as_of && to ? { from: row.method_change.from, to, as_of } : undefined;
}

/**
 * Every trade of the company that shows a cost method, over all its Lightyear
 * accounts: a calculated cost_basis, a sale from a gains report whose method was
 * saved or stands in its title, and a sale at the broker's cost without either,
 * also when only its journal or USD pool record shows it. The last kind is FIFO
 * unless the owner's saved statement names exactly that sale. A cash fund sold
 * at par, as saved or as its own registered journal says, counts for nothing.
 */
function methodEvidence(history: readonly TradeHistoryRow[], journals: readonly Journal[], pool: readonly UsdPoolRecord[],
  stated: readonly EarlierSale[] = []): MethodEvidence[] {
  const known = new Set(history.flatMap(historyRefs));
  const ids = new Set(history.map(h => h.journal_id));
  const atPar = new Set(journals.filter(j => j.registered === true && !j.is_deleted && j.title?.startsWith("Lightyear Cash-Equivalent Sell: ")).map(j => j.id));
  const covered = new Set([...stated, ...history.flatMap(h => h.earlier_gains_sales ?? [])].map(saleKey));
  const undated = "an unknown date"; // sorts after every date
  const found: MethodEvidence[] = [];
  const add = (sale: EarlierSale, method: CostMethod | undefined) => found.push({ ...sale, method: method ?? (covered.has(saleKey(sale)) ? "weighted_average" : "fifo"),
    assumed: method === undefined && !covered.has(saleKey(sale)) });
  for (const h of history) for (const r of h.mixed_summary?.rows ?? [{ ...h, tradeType: h.kind }]) {
    const sale = { reference: r.reference, date: r.date, journal_id: h.journal_id };
    if (r.cost_basis) add(sale, r.cost_basis.method);
    else if (r.tradeType === "Sell" && !h.at_par && !(h.journal_id && atPar.has(h.journal_id))) add(sale, h.gains_method);
  }
  for (const j of journals) {
    const number = String(j.document_number ?? "").trim();
    const reference = number.replace(/^LY:/i, "");
    const title = j.title ?? "";
    if (!j.is_deleted && (isOrder(number) || /^LY:\S/i.test(number)) && !ids.has(j.id ?? null) && !known.has(reference) &&
        title.startsWith("Lightyear Sell: ") && !reportingSuffix.test(title)) {
      add({ reference, date: j.effective_date?.slice(0, 10) || undated, journal_id: j.id ?? null }, title.endsWith(AVERAGE_COST_TITLE) ? "weighted_average" : undefined);
    }
  }
  const listed = new Set(found.map(sale => sale.reference));
  for (const e of pool) {
    if (e.record !== "event" || e.kind !== "sell_in" || e.state !== "committed" || known.has(e.ref)) continue;
    // The record of a USD sale names the method that its journal's title may not show.
    if (listed.has(e.ref) && !e.gains_method) continue;
    if (e.gains_method) for (let i = found.length; i--;) if (found[i]!.reference === e.ref) found.splice(i, 1);
    add({ reference: e.ref, date: e.effective_date ?? undated, journal_id: e.journal_id }, e.gains_method);
  }
  return found;
}

/** The sales without a recorded method through a day, for the owner's statement about them. */
export function salesWithoutMethod(journals: readonly Journal[], pool: UsdPoolStore, through: string): EarlierSale[] {
  return methodEvidence(tradeHistory.read() ?? [], journals, pool.read() ?? [])
    .filter(sale => sale.assumed && sale.date <= through)
    .map(({ reference, date, journal_id }) => ({ reference, date, journal_id }))
    .sort((a, b) => saleKey(a).localeCompare(saleKey(b)));
}

/** Booked orders which this report would value with another method. The duplicate stays skipped. */
export function duplicateMethodWarnings(duplicates: readonly { reference: string }[], journals: readonly Journal[], pool: UsdPoolStore, method: CostMethod): string[] {
  const refs = new Set(duplicates.map(d => d.reference));
  if (!refs.size) return [];
  const other = methodEvidence(tradeHistory.read() ?? [], journals, pool.read() ?? []).filter(sale => refs.has(sale.reference) && sale.method !== method);
  return other.length ? [`${other.length} sale(s) in this statement are already booked with ${COST_METHOD_NAMES[other[0]!.method]}` +
    `${other.some(sale => sale.assumed) ? " (assumed, because no method was saved)" : ""}, but the gains file uses ${COST_METHOD_NAMES[method]}: ` +
    `${other.slice(0, 10).map(sale => sandboxExternalText("LY:" + sale.reference)).join(", ")}${other.length > 10 ? ", …" : ""}. They were not booked again. Check with the owner which report is the company's.`] : [];
}

/**
 * The method that a set of trades shows. Trades with a recorded method decide,
 * the latest day first. Without any, a sale without one means FIFO (`assumed`).
 * An earlier such sale is superseded. One on the same day or later contradicts
 * weighted average (`conflict`), as do two methods on one day.
 */
function recordedMethod(evidence: readonly MethodEvidence[]): RecordedMethod | undefined {
  const brokerDate = evidence.filter(e => e.assumed).map(e => e.date).sort().at(-1);
  const date = evidence.filter(e => !e.assumed).map(e => e.date).sort().at(-1);
  if (!date) return brokerDate ? { methods: ["fifo"], date: brokerDate, assumed: brokerDate } : undefined;
  const methods = [...new Set(evidence.filter(e => !e.assumed && e.date === date).map(e => e.method))].sort();
  const conflict = methods.length > 1 ? date : methods[0] !== "fifo" && brokerDate && brokerDate >= date ? brokerDate : undefined;
  return { methods, date, ...(conflict ? { conflict, ...(methods.length === 1 ? { assumed: conflict } : {}) } : {}) };
}

interface MethodPlan {
  method: CostMethod; dates: readonly string[]; change?: MethodChange; as_of?: string;
  /** The plan's closing checkpoint, present in the preview and on the last command of an execution. */
  point?: PositionCheckpoint; brokerCost: boolean;
}

/**
 * One rule for every plan: each trade uses the method valid on its own day. A
 * recorded change divides the company's trades into periods. Within a period
 * the recorded trades decide, and before a change its old method.
 */
function methodHold(plan: MethodPlan, evidence: readonly MethodEvidence[], changes: readonly RecordedChange[]): string | undefined {
  const { method, change, as_of, point, brokerCost } = plan;
  if (change?.from === method) return `The method change names ${COST_METHOD_NAMES[method]} as both the old and the new method.`;
  if (change && as_of) {
    const old = evidence.filter(e => e.date > as_of && e.method !== method).sort((a, b) => a.date.localeCompare(b.date))[0];
    if (old) return `The method cannot change from ${COST_METHOD_NAMES[change.from]} to ${COST_METHOD_NAMES[method]} after ${as_of}: a trade of ${old.date} is already recorded with ${COST_METHOD_NAMES[old.method]}. ` +
      `One method applies to all securities and Lightyear accounts of a company for the whole financial year. Continue with ${COST_METHOD_NAMES[old.method]}.` + assumedNote(old.assumed ? old.date : undefined);
    const later = evidence.find(e => e.date > as_of && !e.assumed)?.date ?? changes.find(c => c.as_of >= as_of)?.as_of;
    if (later) return `The change to ${COST_METHOD_NAMES[method]} after ${as_of} is already recorded (${later}). Continue without method_change, or correct it.`;
  }
  const checked = new Set<string>();
  for (const date of change && as_of ? [as_of] : plan.dates) {
    const current = changes.filter(c => c.as_of < date).at(-1);
    const next = changes.find(c => c.as_of >= date);
    const period = `${current?.as_of}|${next?.as_of}`;
    if (checked.has(period)) continue;
    checked.add(period);
    const recorded = recordedMethod(evidence.filter(e => (!current || e.date > current.as_of) && (!next || e.date <= next.as_of))) ??
      (next ? { methods: [next.from], date: next.as_of } : current ? { methods: [current.to], date: current.as_of } : undefined);
    const hold = recorded && periodHold(change?.from ?? method, method, change, point, recorded, brokerCost, next);
    if (hold) return hold;
  }
  return undefined;
}

const assumedNote = (date: string | undefined) => date ? ` Sales booked earlier from Lightyear's gains report without a recorded method count as FIFO (latest ${date}). ` +
  "If the owner confirms those reports were exported with average cost, say so once with earlier_gains_method." : "";

function periodHold(expected: CostMethod, method: CostMethod, change: MethodChange | undefined, point: PositionCheckpoint | undefined,
  recorded: RecordedMethod, brokerCost: boolean, next: RecordedChange | undefined): string | undefined {
  const name = recorded.methods.map(m => COST_METHOD_NAMES[m]).join(" and ");
  const conflict = recorded.conflict && ` The books contradict themselves: the trades of ${recorded.date} are recorded with ${name}, but a sale of ${recorded.conflict} has ${recorded.assumed ? "a FIFO cost" : "another cost"} and no recorded change of method. ` +
    "Check that sale with the owner. Correct its cost to the company's method with a documented entry, then repeat with the corrected opening lots, a new reconciliation_id and an adjustment_id naming that correction.";
  const earlier = assumedNote(recorded.assumed);
  if (recorded.methods.includes(expected)) return conflict && (point ? !point.adjustment_id : brokerCost) ? conflict.trim() + earlier : undefined;
  if (change) return `The method change goes from ${COST_METHOD_NAMES[change.from]} to ${COST_METHOD_NAMES[method]}, but the company's latest trade (${recorded.date}) is already recorded with ${name}. ` +
    "Continue without method_change, or correct it." + (conflict ?? "") + earlier;
  return `This plan uses ${COST_METHOD_NAMES[method]}, but the company's securities are recorded with ${name} (latest trade ${recorded.date}). ` +
    (next ? `The company changed to ${COST_METHOD_NAMES[next.to]} only after ${next.as_of}, the end of a financial year. Book earlier trades with ${name}, in a separate statement.`
      : `One method applies to all securities and Lightyear accounts of a company and cannot change within a financial year. Continue with ${name}. ` +
        "Only at the start of a financial year can the owner change it for a documented reason (RTJ 1 p 69-73): opening as_of = the last day of the previous financial year, with cost_basis.method_change, or a statement from the first day of the year with capital_gains_method_change.") + (conflict ?? "") + earlier;
}

const declares = (row: TradeHistoryRow) => !!(row.method_change || row.earlier_gains_method);

/** Orders that carry a change or the owner's statement and whose journal is not verified yet. */
function unverifiedDeclarations(history: readonly TradeHistoryRow[], pool: readonly UsdPoolRecord[]): TradeHistoryRow[] {
  const rows = history.filter(declares);
  if (!rows.length) return [];
  const pending = new Set([...pendingJournals(new Set(rows.map(row => row.reference))).map(row => row.reference),
    ...pool.flatMap(e => e.record === "event" && e.state === "intent" ? [e.ref] : [])]);
  return rows.filter(row => row.journal_id === null || historyRefs(row).some(ref => pending.has(ref)));
}

/** Preview only: an unfinished create that carries a declaration is settled once exactly its approved journal exists. */
export async function verifyDeclarations(journals: readonly Journal[], pool: UsdPoolStore, get: (id: number) => Promise<Journal>): Promise<void> {
  let rows: TradeHistoryRow[];
  try { rows = unverifiedDeclarations(tradeHistory.read() ?? [], pool.read() ?? []); } catch { return; }
  for (const row of rows) {
    const listed = journals.filter(j => !j.is_deleted && j.document_number?.trim() === "LY:" + row.reference);
    // A USD sale is settled by the recovery of its pool record.
    if (listed.length !== 1 || !listed[0]!.id || (row.journal_id !== null && row.journal_id !== listed[0]!.id) ||
        pool.read()?.some(e => e.record === "event" && historyRefs(row).includes(e.ref))) continue;
    const expected: JournalExpectation = { journal_id: listed[0]!.id, document_number: "LY:" + row.reference, effective_date: row.date, postings: row.postings, broker: null, registration: "either" };
    try {
      if (listedJournalConflicts(listed[0]!, expected) || checkJournalDetail(await get(expected.journal_id!), expected) !== "ok") continue;
    } catch { continue; }
    if (tradeHistory.upsertIf([{ ...row, journal_id: expected.journal_id }], current => current.some(saved => isDeepStrictEqual(saved, row)))) {
      journalReservations.remove([row.reference]);
    }
  }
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
  review?: { duplicates: readonly { reference: string }[]; reporting_method?: TradeClaim["reporting_method"]; created?: ReadonlySet<number> },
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
  for (const h of history) {
    const saved = h.mixed_summary;
    if (mcpMonth && h.conversion_reference && h.date.startsWith(mcpMonth)) return overlap;
    if (saved?.source !== "lightyear_mcp") continue;
    if (mcpMonth && mixed && (mixed.lightyear_account === saved.lightyear_account) !==
        (mixed.account_digest === saved.account_digest)) {
      return "The selected Lightyear MCP account does not match the saved account identity. Check the broker account and previous reconciliation.";
    }
    if (commands.some(c => (c.conversion_reference || c.tradeType === "Conversion") && c.date.startsWith(saved.month))) return overlap;
  }
  const known = new Map([...groups, ...mixedHistory].map(h => [h.reference, h.journal_id]));
  const members: TradeClaim[] = mixed ? mixed.rows.map(r => ({ ...r, reporting_method: mixed.reporting_method })) : [...commands];
  const basis = members.find(c => c.cost_basis)?.cost_basis;
  const afterOpening = (id: number | null | undefined, date: string | undefined) =>
    !review?.created?.has(id ?? 0) && (!date || (basis && date > basis.as_of) || (mixed && date >= mixed.month + "-01"));
  const monthly = commands.find(c => c.monthly)?.monthly;
  const sales = commands.some(c => c.gains_method || c.at_par) ? [] : members.filter(m => m.tradeType === "Sell");
  const method = basis?.method ?? commands.find(c => c.gains_method)?.gains_method ?? (sales.length ? "fifo" : undefined);
  const statement = commands.find(c => c.earlier_gains_method);
  const point = commands.find(c => c.position_checkpoint)?.position_checkpoint;
  if (method || statement) {
    let records: readonly UsdPoolRecord[];
    let unverified: TradeHistoryRow[];
    try {
      pool.reset();
      records = pool.read() ?? [];
      unverified = unverifiedDeclarations(history, records);
    } catch (error) {
      if (error instanceof LockBusyError) throw error;
      return POOL_HISTORY_UNAVAILABLE;
    }
    if (unverified.length) {
      return `The ${unverified[0]!.method_change ? "change of cost method" : "owner's statement about earlier sales"} was saved with ${sandboxExternalText("LY:" + unverified[0]!.reference)} (${unverified[0]!.date}), but that journal is not verified. ` +
        "No further trade that depends on the method can be booked before that. Find the journal in e-arveldaja by this number and compare its date and postings with the approved plan. If it exists, preview the original statement again. " +
        "If it does not, create it once with that number, date and postings after the owner approves, then repeat the preview.";
    }
    if (statement) {
      const latest = methodEvidence(history, journals, records).filter(sale => sale.assumed).map(sale => sale.date).sort().at(-1);
      const { through } = statement.earlier_gains_method!;
      if (!latest || !recordedMethod(methodEvidence(history, journals, records))?.assumed) return "earlier_gains_method is not needed: the company's recorded method does not rest on sales without one. Repeat the preview without it.";
      if (through > latest) return `earlier_gains_method.through must be no later than ${latest}, the latest sale without a recorded cost method.`;
      if (!isDeepStrictEqual(statement.earlier_gains_sales, salesWithoutMethod(journals, pool, through))) {
        return "The earlier sales covered by earlier_gains_method changed after the preview. Repeat the preview and show the owner the new list.";
      }
    }
    const changes = history.flatMap(row => changeOf(row) ?? []).sort((a, b) => a.as_of.localeCompare(b.as_of));
    const carrier = commands.find(c => c.method_change);
    const as_of = carrier && (carrier.method_change_as_of ?? basis?.as_of);
    const hold = method && methodHold({
      method, dates: members.filter(m => m.cost_basis || m.tradeType === "Sell").map(m => m.date).sort(),
      change: carrier?.method_change, as_of, point, brokerCost: !basis,
    }, methodEvidence(history, journals, records, statement?.earlier_gains_sales), changes);
    if (hold) return hold;
  }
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

/** Reserve before POST. USD-funded trades already have a durable pool intent. */
export function reserveTrade(command: TradeClaim, postings: PoolPosting[]): TradeHistoryRow | undefined {
  const kind = command.tradeType ?? (command.conversion_reference ? "Distribution" : undefined);
  if (kind !== "Buy" && kind !== "Sell" && kind !== "Mixed" && kind !== "Distribution") return undefined;
  const row: TradeHistoryRow = {
    kind: command.monthly ? "Monthly" : kind, reference: command.reference, date: command.date,
    ...(command.lightyear_account ? { lightyear_account: command.lightyear_account } : {}),
    ...(command.position_checkpoint ? { position_checkpoint: command.position_checkpoint } : {}),
    ...(command.method_change ? { method_change: command.method_change } : {}),
    ...(command.gains_method ? { gains_method: command.gains_method } : {}),
    ...(command.method_change_as_of ? { method_change_as_of: command.method_change_as_of } : {}),
    ...(command.at_par ? { at_par: command.at_par } : {}),
    ...(command.earlier_gains_method ? { earlier_gains_method: command.earlier_gains_method, earlier_gains_sales: command.earlier_gains_sales } : {}),
    ...(command.conversion_reference ? { conversion_reference: command.conversion_reference } : {}),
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
