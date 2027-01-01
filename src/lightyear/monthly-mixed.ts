import { createHash } from "node:crypto";
import { z } from "zod";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { PlanRecord } from "../plan-store.js";
import { addUtcDays } from "../date-utils.js";
import { parseStrictMonth } from "../strict-date.js";
import { methodTitle, type ReportingMethod } from "./cost-basis.js";
import { CASH_FUND_BY_CURRENCY, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { isPosting } from "./journal-evidence.js";
import type { LightyearActivity } from "./mcp-activity.js";
import { MONTH_NUMBER, monthReference } from "./movement-key.js";
import type { LyPosting } from "./projection-types.js";
import type { Run } from "./run.js";
import { purchaseFees, type TradeCommand, type TradesProjection } from "./trade-projection.js";

export const monthlyMixedSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  complete_statement_confirmed: z.literal(true),
  balances_and_fees_reconciled: z.literal(true),
  reconciliation_id: z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,47}$/),
}).strict();

export function monthEnd(month: string): string {
  const d = new Date(month + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}

/** Only after rechecking the complete MCP history through the reviewed cutoff.
 * The retained overlap alone can miss earlier orders in a long month. */
export function neutralTradePrefix(rows: readonly AccountStatementRow[], through: string, savings: ReadonlyMap<string, string>) {
  const first = through.slice(0, 7) + "-01", symbols = [...savings.values()];
  return rows.every(row => {
    const day = parseLightyearDate(row.date);
    if (day < first || day > through) return true;
    if (row.type === "Conversion") return false;
    if (row.type !== "Buy" && row.type !== "Sell") return true;
    return (row.ccy === "EUR" || row.ccy === "USD") && row.ticker === CASH_FUND_BY_CURRENCY[row.ccy] &&
      !symbols.includes("") && symbols.filter(symbol => symbol === row.ticker).length === 1 &&
      row.price_per_share === 1 && row.quantity > 0 && row.quantity === row.gross_amount && row.quantity === row.net_amount &&
      row.fee === 0 && row.tax_amount === 0;
  });
}

/** One movement of a monthly entry, as the owner reads it. */
export type MonthRow = { reference: string; date: string; type: string; ticker: string; isin: string; quantity?: number; eur_amount: number; cost_basis?: number; gain_loss?: number; usd?: number; postings: string[] };
export const MONTH_PAGE = 40;

/** Each side by itself. Netting would hide turnover, fees and realised losses. */
function totals(commands: readonly TradeCommand[]): LyPosting[] | undefined {
  const sums = new Map<string, { posting: LyPosting; cents: number }>();
  for (const { postings } of commands) for (const posting of postings) {
    const key = JSON.stringify([posting.accounts_id, posting.accounts_dimensions_id ?? null, posting.type]), cents = (sums.get(key)?.cents ?? 0) + Math.round(posting.amount * 100);
    if (moneyToSafeCents(cents / 100) !== cents) return undefined;
    sums.set(key, { posting, cents });
  }
  return [...sums.values()].map(({ posting, cents }) => ({ ...posting, amount: cents / 100 }));
}

/** Rebuild the exact list approved for the month, before any grouping or ledger comparison. */
export function monthlyEvidence(commands: readonly TradeCommand[], source: Run["rows"], account: string, month: string, reporting_method: ReportingMethod) {
  const reference = monthReference(account, month, commands.map(command => command.reference)), postings = totals(commands);
  if (!postings) return "The amounts of the month are too large to add up exactly. Book it with one entry per trade.";
  const orders = new Map(source.filter(row => row.type === "Buy" || row.type === "Sell").map(row => [row.reference, row]));
  for (const command of commands) {
    const order = orders.get(command.reference);
    if (!order) continue;
    if (order.ccy === "EUR" && ![0, 1].includes(order.fx_rate)) return `${wrapUntrustedOcr(order.reference)}: an EUR trade cannot have a foreign exchange rate.`;
    if (!order.isin.trim()) return `${wrapUntrustedOcr(order.reference)}: the ISIN of the security is missing.`;
  }
  const rows = commands.map((command): MonthRow => ({
    reference: command.reference, date: command.date, type: command.tradeType, ticker: command.ticker, isin: command.isin ?? "", eur_amount: command.resultRow.eur_amount,
    ...(orders.has(command.reference) ? { quantity: orders.get(command.reference)!.quantity } : {}),
    ...(command.resultRow.cost_basis === undefined ? {} : { cost_basis: command.resultRow.cost_basis }), ...(command.resultRow.gain_loss === undefined ? {} : { gain_loss: command.resultRow.gain_loss }), ...(command.resultRow.pool ? { usd: command.resultRow.pool.pool_usd } : {}),
    postings: command.postings.map(posting => `${posting.type} ${posting.accounts_id}${posting.accounts_dimensions_id === undefined ? "" : `/${posting.accounts_dimensions_id}`} ${posting.amount.toFixed(2)}`),
  }));
  const details_sha256 = createHash("sha256").update(canonicalPlanJson(rows)).digest("hex"), sells = commands.filter(command => command.tradeType === "Sell"), gains_method = sells.find(command => command.gains_method)?.gains_method;
  const method = commands.find(command => command.cost_basis)?.cost_basis?.method ?? gains_method;
  const title = `Lightyear ${month} trades (${rows.length}) ${reporting_method} ${details_sha256.slice(0, 24)}${method ? methodTitle(method) : ""}`;
  return { reference, postings, rows, details_sha256, sells, gains_method, title };
}

/**
 * Makes one entry of all trades and conversions of a month. Every one of them has to be ready to book, because the entry says that
 * it books the whole month. Returns why it cannot be made. The owner approves the totals and a digest of the full list.
 */
export function groupMonth(projection: TradesProjection, options: unknown, run: Run, reporting_method: ReportingMethod | undefined, activity?: LightyearActivity): string | undefined {
  const parsed = monthlyMixedSchema.safeParse(options);
  if (!parsed.success || !reporting_method || !parseStrictMonth(parsed.data.month)) return "Confirm the closed month, account, reporting method and reconciliation first.";
  const { month } = parsed.data, date = monthEnd(month), account = run.scope.lightyear_account;
  if (`${month}-01` <= run.since) {
    const review = run.start.historical_review;
    // openRun already checked the full ledger, lots and original activity digest.
    if (run.since >= date || !review?.closed_period || review.as_of !== run.since ||
        !activity || activity.cached || !activity.reconciled || !activity.evidence.eligible_for_mixed_draft ||
        activity.period.from !== month + "-01" || activity.period.to !== date || activity.evidence.account_digest !== review.account_digest ||
        run.startIssue || run.odd.length || run.outdated.length ||
        !neutralTradePrefix(activity.rows, run.since, activity.savingsInstruments(run.since)))
      return `The month has to begin after the start line (${run.since}). For a mid-month start, use save_lightyear_booking_frequency to set per_trade from ${month}-01 and monthly from ${addUtcDays(date, 1)}. Then book the rest of ${month} without monthly_mixed, from a reading that ends on ${date}: with MCP set through to that day, with CSV export the statement up to that day and give statement_exported_on when the owner confirms the day of the export. A reading that goes on into the next month is refused.`;
  }
  if (date > run.covered) return `Everything up to ${run.covered} is known, but the month ends on ${date}. Repeat with a reading that goes on for at least 7 days after it.`;
  const booked = projection.planned.find(entry => entry.kind === "result" && entry.row.status === "duplicate"), held = projection.planned.find(entry => entry.kind === "result" && entry.row.status === "skipped");
  if (!projection.commands.length && !held) return undefined;
  if (booked?.kind === "result") {
    const remaining = projection.planned.flatMap(entry => entry.kind === "command" ? [entry.command.reference] : entry.row.status === "skipped" ? [entry.row.reference] : []);
    const names = remaining.slice(0, 20).map(key => wrapUntrustedOcr(key)).join(", ");
    return `${wrapUntrustedOcr(booked.row.reference)}: ${booked.row.skip_reason} One entry cannot be made of a month that is partly booked. Still unbooked: ${names}${remaining.length > 20 ? ` and ${remaining.length - 20} more` : ""}. Check the books first. Book missing entries by hand and identify them with own_entries in book_lightyear_distributions.`;
  }
  if (held?.kind === "result") return `${wrapUntrustedOcr(held.row.reference)} (${held.row.type}, ${held.row.date}) cannot be booked yet: ${held.row.skip_reason} One entry has to hold the whole month.`;
  // Corrected timestamps can change every member key without freeing the month.
  // A sparse list can omit the broker target, so check the fetched details too.
  const claimsMonth = (j: Run["journals"][number]) => {
    const [, holder, claimedMonth] = MONTH_NUMBER.exec(j.document_number?.trim().split(/\s/, 1)[0] ?? "") ?? [];
    return !j.is_deleted && claimedMonth === month && (holder?.toUpperCase() === account ||
      j.postings?.some(p => isPosting(p, run.scope.broker_account, run.scope.broker_dimension_id)) ||
      run.evidence?.unread.some(row => row.id === j.id));
  };
  if (run.journals.some(claimsMonth) || run.evidence?.journals.some(claimsMonth))
    return `A monthly journal may already claim ${month}. Check its members before booking anything else.`;
  const evidence = monthlyEvidence(projection.commands, run.rows, account, month, reporting_method);
  if (typeof evidence === "string") return evidence;
  const { reference, postings, rows, details_sha256, sells, gains_method, title } = evidence;
  const inCost = reporting_method === "efs_micro_abridged_cost", goesTo = inCost ? "share_cost" : "expenses";
  // The fee of an exchange that an earlier entry left in expenses is not in the cost of this month's purchase.
  const fee = (kind: "order_fee" | "exchange_fee") => projection.commands.reduce((sum, { resultRow: { purchase_fees } }) => sum + (purchase_fees?.[`${kind}_to`] === goesTo ? Math.round((purchase_fees[`${kind}_eur`] ?? 0) * 100) : 0), 0) / 100;
  const count = (type: string) => rows.filter(row => row.type === type).length;
  const summary = { month, lightyear_account: account, reporting_method, reconciliation_id: parsed.data.reconciliation_id, buys: count("Buy"), sells: count("Sell"), conversions: count("Conversion"), ...purchaseFees(fee("order_fee"), inCost, fee("exchange_fee"), inCost), details_sha256 };
  const command: TradeCommand = {
    ...(gains_method ? { gains_method } : {}),
    // Only cash funds sold at par: nothing in the month shows a cost method.
    ...(sells.length && sells.every(sell => sell.at_par) ? { at_par: true as const } : {}),
    reference, date, title, postings, ticker: "", tradeType: "Mixed", members: rows.map(row => row.reference),
    resultRow: { reference, ticker: "", date, type: "Mixed", eur_amount: postings.filter(posting => posting.type === "D").reduce((sum, posting) => sum + Math.round(posting.amount * 100), 0) / 100, status: "would_create" },
    reviewProjection: stripUndefinedDeep({ reference, date, gains_method, month: summary }) as PlanRecord,
    auditSummary: title, auditDetails: { effective_date: date, ...(gains_method ? { gains_method } : {}), month: summary, rows, postings },
  };
  projection.month = { ...summary, rows };
  projection.commands = [command];
  projection.planned = [...projection.planned.filter(entry => entry.kind === "result"), { kind: "command", command }];
  projection.newEntries = 1;
  return undefined;
}
