import type { Journal, Posting } from "../types/api.js";
import { replayApplicableFx, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isStrictDate } from "../strict-date.js";
import type { AccountScope } from "./account-facts.js";
import { CostBasisError, units, validStatementOrder } from "./cost-basis.js";
import type { Coverage } from "./coverage.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { dollarExchanges } from "./exchange-fees.js";
import { moneyToSafeCents } from "./fx.js";
import { changedIncomeAmounts } from "./income-deductions.js";
import { balancedEuroPostings, hasCorrectionMarker, isEurJournal, isPosting } from "./journal-evidence.js";
import { movementKey } from "./movement-key.js";
import { baseNumber, claimOf, hasStatementPrefix, isUnchanged } from "./numbers.js";
import { tradeTitle } from "./opening-anomalies.js";
import { extractTrades } from "./trade-extraction.js";
import { extractPoolConversions } from "./trade-valuation.js";
import { usdCentsToEurCents } from "./usd-pool.js";

type Row = AccountStatementRow;
type Link = {
  reference: string;
  timing?: { journal_date: string };
  net_fee_evidence?: { evidence_id: string; fee_cents: number };
  order_evidence?: { isin: string; quantity: string; investment_cents: number };
};
export interface ClosedLedgerContext {
  rows: readonly Row[];
  statement: readonly Row[];
  journals: readonly Journal[];
  scope: AccountScope;
  as_of: string;
  investments: ReadonlySet<number>;
  banks: ReadonlySet<string>;
  income: ReadonlySet<number>;
  profitLoss: ReadonlySet<number>;
  assets: ReadonlySet<number>;
  receiptRates: FrozenFxOutcomes;
  blocking: readonly number[];
  coverage: Pick<Coverage, "of" | "groups" | "journalStates">;
}

export interface ClosedEntry {
  id: number;
  journal: Journal;
  day: string;
  document: string;
  investment: number;
  cash: number;
  /** Withheld tax that a receipt books as a receivable. Only its original document can confirm it. */
  receivable?: number;
}

const signed = (line?: Posting) => line ? (line.type === "D" ? 1 : -1) * Math.round(line.amount * 100) : 0;
export const isTransfer = (row: Row) => row.type === "Deposit" || row.type === "Withdrawal";
const security = (row: Row) => (row.type === "Buy" || row.type === "Sell") && !isCashEquivalentTicker(row.ticker);

/** An unchanged entry that these tools made for this movement. Its digest covers every asset posting. */
export function isToolEntry(context: ClosedLedgerContext, row: Row, { journal }: ClosedEntry) {
  const claim = claimOf(journal.document_number ?? "");
  return claim?.kind === "movement" && claim.key === row.reference && isUnchanged(journal, id => !context.profitLoss.has(id));
}

/** Every active posting on either target matters, including non-cash adjustments.
 * A missing dimension or a linked correction prevents an isolated reading. */
export function closedLedger(context: ClosedLedgerContext, target: { investment_account: number; investment_dimension_id?: number }) {
  const { journals, scope, as_of, investments } = context;
  const { investment_account: asset, investment_dimension_id: dimension } = target;
  const entries = new Map<number, ClosedEntry>(), ids = new Set<number>();
  const corrected = new Set(journals.flatMap(j => !j.is_deleted && j.parent_id ? [j.parent_id] : []));
  for (const journal of journals) {
    if (journal.is_deleted) continue;
    const day = journal.effective_date?.slice(0, 10), id = journal.id;
    if (!isStrictDate(day) || !id || id < 0 || !Number.isSafeInteger(id) || ids.has(id) || !journal.postings?.length)
      throw new CostBasisError("Check missing or duplicate journal IDs, dates and postings in the closed period.");
    ids.add(id);
    if (day > as_of) continue;
    const lines = journal.postings.filter(p => !p.is_deleted);
    if (lines.some(p => (p.accounts_id === asset || p.accounts_id === scope.broker_account) &&
        (p.accounts_dimensions_id == null) !== ((p.accounts_id === asset ? dimension : scope.broker_dimension_id) == null)))
      throw new CostBasisError("A posting lacks an attributable broker or investment dimension. Check journal " + id + ".");
    const broker = lines.filter(p => isPosting(p, scope.broker_account, scope.broker_dimension_id));
    const selected = lines.filter(p => isPosting(p, asset, dimension));
    if (!broker.length && !selected.length) continue;
    const counterparts = lines.filter(p => !broker.includes(p) && !selected.includes(p) && !context.profitLoss.has(p.accounts_id));
    const [asset_line] = counterparts;
    const isReceivable = counterparts.length === 1 && !selected.length && broker[0]?.type === "D" && asset_line!.type === "D" &&
      context.assets.has(asset_line!.accounts_id) && asset_line!.accounts_id !== scope.broker_account &&
      ![...context.banks].some(key => key.startsWith(asset_line!.accounts_id + "/")) &&
      lines.every(p => p.type === "D" || context.income.has(p.accounts_id));
    if (journal.registered !== true || hasCorrectionMarker(journal) || corrected.has(id) ||
        !isEurJournal(journal) || !balancedEuroPostings(lines) || lines.some(p => !p.amount) ||
        selected.length > 1 || broker.length > 1 || lines.some(p => investments.has(p.accounts_id) && !selected.includes(p)) ||
        (journal.operation_type === "ENTRY" && counterparts.length && !isReceivable))
      throw new CostBasisError("Check registration, currency, correction links and all counterpart accounts of journal " + id + ".");
    entries.set(id, { id, day, journal, document: baseNumber(journal.document_number ?? "").replace(/^LY:/i, "").toUpperCase(),
      cash: signed(broker[0]), investment: signed(selected[0]),
      ...(journal.operation_type === "ENTRY" && isReceivable ? { receivable: signed(asset_line) } : {}) });
  }
  return entries;
}

/** MCP supplies the fresh movements but omits their printed document numbers.
 * Use the CSV only to recover identities that agree on all monetary fields. */
export function statementIdentities(context: ClosedLedgerContext, wanted: ReadonlySet<string>) {
  const live = new Map<string, Row | null>();
  for (const row of context.rows) live.set(row.reference, live.has(row.reference) ? null : row);
  const documents = new Map<string, Row>(), numbers = new Map<string, string>();
  for (const row of context.statement) {
    if (parseLightyearDate(row.date) > context.as_of) continue;
    const doc = row.broker_reference ?? "";
    if (!security(row) && !wanted.has(doc)) continue;
    const actual = live.get(row.reference);
    if (!actual || !/^(?:OR|IN|DD|RW|DT|WL)-[A-Z0-9]+$/.test(doc) || documents.has(doc) || numbers.has(row.reference) ||
        row.reference !== movementKey(actual) || row.type !== actual.type || row.isin !== actual.isin ||
        (!security(row) && !(row.type === "Dividend" && doc.startsWith("DD-")) && doc.slice(0, 3) !== row.reference.slice(0, 3)) ||
        row.gross_amount !== actual.gross_amount || row.net_amount !== actual.net_amount || row.fee !== actual.fee ||
        row.tax_amount !== actual.tax_amount || (security(row) && (!doc.startsWith("OR-") || !validStatementOrder(row) ||
          units(row.quantity_text ?? String(row.quantity)) !== units(actual.quantity_text ?? String(actual.quantity)))))
      throw new CostBasisError("Check original document numbers, quantities, deductions and dates against the fresh activity. Each order must appear once in both sources.");
    documents.set(doc, actual);
    numbers.set(actual.reference, doc);
  }
  if (context.rows.some(row => security(row) && !numbers.has(row.reference)))
    throw new CostBasisError("The original Account Statement must include every securities order up to the reviewed close.");
  return { documents, numbers };
}

/** The entry of an exchange into dollars that holds its fee as the cost of the purchase right after it, by purchase. */
export function exchangeFeeEntries({ rows }: ClosedLedgerContext, entries: Iterable<ClosedEntry>) {
  const { linked } = dollarExchanges(extractTrades([...rows]).trades, extractPoolConversions([...rows])), found = new Map<string, ClosedEntry>();
  const links = new Map(linked.map(link => [link.conversion.reference, link]));
  for (const entry of entries) {
    const claim = claimOf(entry.journal.document_number ?? ""), link = claim?.kind === "movement" ? links.get(claim.key) : undefined;
    if (link && entry.investment > 0 && entry.investment <= -entry.cash && -entry.cash === link.conversion.fee_eur_cents && entry.day === link.conversion.date &&
        entry.journal.operation_type === "ENTRY" && !found.has(link.purchase.reference)) found.set(link.purchase.reference, entry);
  }
  return found;
}

/** A bank posting can lack a required dimension. It still cannot be used to
 * explain a trade, receipt or correction on the broker account. */
function otherBank(context: ClosedLedgerContext, entry: ClosedEntry) {
  const { scope, banks } = context;
  return entry.journal.postings.some(p => !p.is_deleted && !isPosting(p, scope.broker_account, scope.broker_dimension_id) &&
    (p.accounts_id === scope.broker_account || [...banks].some(key => key.startsWith(p.accounts_id + "/"))));
}

/** The exception for combined cash funds is narrow. Some old entries named
 * both savings funds and copied an order number from a separate trade. */
export function fundAggregate(entry: ClosedEntry) {
  const words = entry.journal.title?.trim().toUpperCase().split(/\s+/) ?? [];
  const funds = words.filter(w => isCashEquivalentTicker(w));
  return entry.investment !== 0 && entry.investment === -entry.cash &&
    entry.journal.postings.filter(p => !p.is_deleted).length === 2 &&
    new Set(funds).size === KNOWN_CASH_EQUIVALENT_TICKERS.size &&
    words.every(w => isCashEquivalentTicker(w) || ["AKTSIAD", "JA", "AND", "BUY", "OST", "SELL", "MÜÜK"].includes(w));
}

export function isAdjustment({ journal, document, day }: ClosedEntry) {
  return /(?:^|\s)(?:adjustment|correction|korrigeerimine|parandus)[.!]?$/i.test(journal.title?.trim() ?? "") ||
    document === "FIFO-CORR-" + day.replaceAll("-", "");
}

export function checkOffset(context: ClosedLedgerContext, entry: ClosedEntry) {
  const { journal, document, id } = entry;
  if (journal.operation_type !== "ENTRY" || otherBank(context, entry) || claimOf(journal.document_number ?? "") ||
      context.coverage.groups.some(g => g.ids.includes(id)) ||
      (!fundAggregate(entry) && (!isAdjustment(entry) || hasStatementPrefix(document) || context.blocking.includes(id))))
    throw new CostBasisError("Use identified adjustments or combined cash-fund entries only. Check offset journal " + id + ".");
}

/** A fully posted receipt credits income for the sum of the independently
 * rounded broker, tax and fee debits, including for USD. */
function receiptMatches(context: ClosedLedgerContext, row: Row, entry: ClosedEntry, date: string, netFee: Link["net_fee_evidence"]) {
  const cents = (value: number) => {
    const amount = moneyToSafeCents(value);
    return amount !== null && amount >= 0 && amount / 100 === value ? amount : null;
  };
  const net = cents(row.net_amount), gross = cents(row.gross_amount), tax = cents(row.tax_amount), fee = cents(row.fee);
  if (!net || !gross || tax === null || fee === null || gross !== net + tax + fee) return false;
  const { scope, receiptRates, income, profitLoss } = context;
  const rate = replayApplicableFx(receiptRates, row.ccy, date);
  const expected = row.ccy === "EUR" ? net : row.ccy === "USD" && rate.ok ? usdCentsToEurCents(net, rate.rate.rate) : undefined;
  if (entry.cash <= 0 || entry.cash !== expected) return false;
  const lines = entry.journal.postings.filter(p => !p.is_deleted);
  for (const p of lines) {
    if (isPosting(p, scope.broker_account, scope.broker_dimension_id)) continue;
    if (entry.receivable !== undefined && !profitLoss.has(p.accounts_id)) {
      if (!tax || entry.receivable !== (row.ccy === "EUR" ? tax : rate.ok ? usdCentsToEurCents(tax, rate.rate.rate) : undefined)) return false;
      continue;
    }
    if (!profitLoss.has(p.accounts_id) || p.accounts_id === 8500 || income.has(p.accounts_id) !== (p.type === "C")) return false;
  }
  const changed = changedIncomeAmounts(entry.journal, { reference: row.reference, kind: "income", date, gross,
    incomeParts: { tax, fee }, ...(row.ccy === "USD" ? { usd: net } : { eur: net }) }, scope, receiptRates);
  if (changed === false) return !netFee;
  // Only the cash can be linked when the sole income credit equals the
  // broker debit. The unposted fee stays visible for separate review.
  if (tax || !fee || lines.length !== 2) return false;
  if (!netFee) throw new CostBasisError("Journal " + entry.id + " records only net income. Check the original fee and supply links[].net_fee_evidence with evidence_id and fee_cents in the original currency to link cash only. The fee remains unresolved.");
  return netFee.fee_cents === fee;
}

/** A link supplies evidence for the opening only. A contrary assignment in
 * the books must be resolved separately, even with owner-reviewed offsets. */
export function checkLink(context: ClosedLedgerContext, row: Row, entry: ClosedEntry, link: Link) {
  const { timing, reference, order_evidence, net_fee_evidence } = link;
  const date = parseLightyearDate(row.date), shifted = entry.day !== date && entry.day !== row.booked_on;
  if (net_fee_evidence && !["Dividend", "Distribution", "Interest", "Reward"].includes(row.type))
    throw new CostBasisError("Use net_fee_evidence only for an untaxed receipt posted at net. Check journal " + entry.id + ".");
  if (shifted ? timing?.journal_date !== entry.day : !!timing)
    throw new CostBasisError("Document each posting date that differs from both execution and settlement. Check journal " + entry.id + ".");
  if (isTransfer(row)) {
    if (order_evidence || entry.journal.operation_type !== "TRANSACTION" || entry.investment ||
        row.ccy !== "EUR" || entry.cash !== Math.round(row.net_amount * 100))
      throw new CostBasisError("Link an original EUR transfer to a single bank transaction with the same signed cash. Check journal " + entry.id + ".");
    // Both bank legs and every transfer, including unlinked ones, are checked together.
    return;
  }
  const state = context.coverage.of(row.reference);
  const assigned = context.coverage.groups.filter(g => g.ids.includes(entry.id));
  if (context.coverage.journalStates.get(entry.id) === "excluded" ||
      (state.state === "disputed" && !state.proximityOnly) ||
      (state.state === "booked" && (state.ids.length !== 1 || state.ids[0] !== entry.id)) ||
      assigned.some(g => g.ids.length !== 1 || g.keys.length !== 1 || g.keys[0] !== row.reference))
    throw new CostBasisError("Check conflicting movement assignments for journal " + entry.id + ".");
  if (entry.journal.operation_type !== "ENTRY" || !entry.cash || otherBank(context, entry) || fundAggregate(entry))
    throw new CostBasisError("Use a single broker entry without another bank leg. Check journal " + entry.id + ".");
  if (!security(row)) {
    const title = entry.journal.title?.toUpperCase() ?? "", words = title.split(/[^A-Z0-9]+/);
    const symbols = title.split(/[^A-Z0-9._+:/-]+/);
    const instrument = (row.ticker && symbols.includes(row.ticker)) || (row.isin && symbols.includes(row.isin));
    const identified = row.type === "Distribution" ? instrument || (isCashEquivalentTicker(row.ticker) && words.includes("MMF")) :
      row.type === "Interest" ? words.some(w => /^(INTEREST|INTRESS|INTRESSID)$/.test(w)) && !words.includes("MMF") :
      row.type === "Dividend" ? instrument && words.some(w => /^DIVIDEND(S|ID)?$/.test(w)) :
      row.type === "Reward" && words.includes("REWARD");
    const ambiguous = context.rows.some(other => other !== row && row.type === other.type && row.ccy === other.ccy &&
      row.net_amount === other.net_amount && row.ticker === other.ticker && parseLightyearDate(other.date) === date);
    if (order_evidence || !identified || !words.includes(row.ccy) || (ambiguous && entry.document !== reference) ||
        entry.investment || (shifted && entry.day.slice(0, 7) !== date.slice(0, 7)) ||
        !receiptMatches(context, row, entry, date, net_fee_evidence))
      throw new CostBasisError("Check receipt type, instrument, currency, date, gross income, deductions and net cash on journal " + entry.id + ".");
    return;
  }
  if (!entry.investment || Math.sign(entry.investment) === Math.sign(entry.cash) ||
      (row.type === "Buy" && (entry.investment < 0 || (row.ccy === "EUR" &&
        (entry.cash !== -Math.round(row.gross_amount * 100) ||
          ![row.gross_amount, row.net_amount].some(v => Math.round(v * 100) === entry.investment))))) ||
      (row.type === "Sell" && (row.ccy === "EUR" ? Math.abs(entry.cash) !== Math.round(row.net_amount * 100) : entry.cash < 0))) {
    throw new CostBasisError("Check trade direction, investment cost, fees and broker cash on journal " + entry.id + ".");
  }
  // An old title or even a reused number can disagree with the original
  // order. Require a separate schedule for these cases and for USD costs,
  // whose historical EUR amounts cannot be recovered from today's FX rate.
  const title = orderTitle(entry);
  const agrees = title && title.buy === (entry.investment > 0) && title.ticker === row.ticker &&
    title.units && printedUnitsAgree(row, title.units);
  const needsSchedule = !agrees || row.ccy === "USD" || !entry.document || entry.document === row.isin ||
    (row.type === "Buy" && entry.document !== reference);
  if (order_evidence ? (order_evidence.isin !== row.isin || order_evidence.investment_cents !== entry.investment ||
        units(order_evidence.quantity) !== units(row.quantity_text ?? String(row.quantity))) : needsSchedule)
    throw new CostBasisError("Supply the order schedule in links[].order_evidence with exact ISIN, quantity and signed registered EUR investment cents for journal " + entry.id + ".");
}

function orderTitle(entry: ClosedEntry) {
  const text = entry.journal.title?.trim() ?? "";
  return tradeTitle(text) ?? tradeTitle(text.match(/^Lightyear (?:Buy|Sell): \d+(?:\.\d+)? [A-Z0-9._-]+(?=\s)/i)?.[0] ?? "");
}

/** A surviving purchase needs its own original document or the unchanged entry
 * that these tools made for the same order. Historical titles
 * often print fewer decimals than the statement. Compare at printed precision. */
export function checkSurvivingPurchase(context: ClosedLedgerContext, row: Row, doc: string, entry: ClosedEntry) {
  const title = orderTitle(entry);
  if ((entry.document !== doc && !isToolEntry(context, row, entry)) || (entry.day !== parseLightyearDate(row.date) && entry.day !== row.booked_on) ||
      (title && (!title.buy || title.ticker !== row.ticker || (title.units && !printedUnitsAgree(row, title.units)))))
    throw new CostBasisError("A surviving FIFO lot needs the original purchase document, date and security. Check journal " + entry.id + ".");
}

function printedUnitsAgree(row: Row, printed: string) {
  const places = printed.split(".")[1]?.length ?? 0;
  if (places > 9) return false;
  if (!places) return units(printed) === units(row.quantity_text ?? String(row.quantity));
  const quantum = 10n ** BigInt(9 - places);
  return ((units(row.quantity_text ?? String(row.quantity)) + quantum / 2n) / quantum) * quantum === units(printed);
}
