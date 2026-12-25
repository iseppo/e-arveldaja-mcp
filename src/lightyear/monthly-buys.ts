import { monthReference, ORDER_REFERENCE } from "./movement-key.js";
import { z } from "zod";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, matchesOrderPrice, moneyToSafeCents } from "./fx.js";
import { todayInTallinn } from "../local-date.js";
import { parseStrictMonth } from "../strict-date.js";
import type { TradeCommand, TradesProjection } from "./trade-projection.js";
import type { LyPosting } from "./projection-types.js";
import { MAX_UNTRUSTED_TEXT_CHARS } from "../mcp-json.js";

export const monthlyBuysSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]),
  complete_statement_confirmed: z.literal(true),
  listed_equities_confirmed: z.literal(true),
  transition: z.object({
    through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reconciliation_id: z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,47}$/),
    balances_and_fees_reconciled: z.literal(true),
  }).strict().optional().describe("First switch from individual trades only. Supply the previous month-end, reconciliation record ID and explicit sign-off on cash, positions, carrying values and fees. Never use to change accounting policy."),
}).strict();

type MonthlyBuy = {
  date: string; datetime: string; reference: string; ticker: string; isin: string;
  quantity: number; price_per_share: number; consideration_eur: number; fee_eur: number;
  cash_eur: number; cost_basis_eur: number;
};

export type MonthlySummary = z.infer<typeof monthlyBuysSchema> & {
  prior_orders_sha256?: string;
  lightyear_account: string; statement_sha256: string; document_number: string;
  rows: MonthlyBuy[]; consideration_eur: number; fee_eur: number; cash_eur: number; cost_basis_eur: number;
};

export function monthEnd(month: string): string {
  const d = new Date(month + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}

function exactCents(amount: number): number | null {
  const cents = moneyToSafeCents(amount);
  return cents !== null && cents / 100 === amount ? cents : null;
}

/** Validate the entire unfiltered export before ordinary skipping, deduplication or FX valuation. */
export function monthlySummary(
  options: unknown, account: string | undefined, path: string | undefined, digest: string, rows: AccountStatementRow[],
): MonthlySummary | string {
  const policy = monthlyBuysSchema.safeParse(options);
  if (!policy.success || !parseStrictMonth(policy.data.month) || policy.data.month >= todayInTallinn().slice(0, 7)) {
    return "Confirm a complete, closed calendar month, listed equities and the applicable EFS reporting method.";
  }
  const { month, reporting_method } = policy.data;
  const transition = policy.data.transition;
  if (transition) {
    const previous = new Date(month + "-01T00:00:00Z");
    previous.setUTCDate(0);
    if (transition.through !== previous.toISOString().slice(0, 10)) return "Reconcile through the last day before the first monthly period.";
  }
  const filename = path?.split(/[\\/]/).pop() ?? "";
  const parts = /^AccountStatement-LY-([A-Z0-9]{3,32})-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})(?:_[a-z]{2})?\.csv$/i.exec(filename);
  if (!account || parts?.[1]?.toUpperCase() !== account || parts[2]! > month + "-01" || parts[3]! < monthEnd(month)) {
    return "Provide lightyear_account and the matching original AccountStatement-LY file that covers the whole requested month.";
  }
  const buys: MonthlyBuy[] = [];
  const refs = new Set<string>();
  const capitalize = reporting_method === "efs_micro_abridged_cost";
  let total = 0, fees = 0;
  for (const row of rows) {
    const { reference, ticker, isin, quantity, price_per_share } = row;
    const date = parseLightyearDate(row.date);
    const cash = exactCents(row.gross_amount), net = exactCents(row.net_amount), fee = exactCents(row.fee);
    if (row.type !== "Buy" || row.ccy !== "EUR" || ![0, 1].includes(row.fx_rate) || row.tax_amount !== 0 ||
        lightyearTimestampSeconds(row.date) === null || date.slice(0, 7) !== month || row.date.trim() !== row.date ||
        !ORDER_REFERENCE.test(reference) || refs.has(reference) ||
        !/^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/.test(ticker) || !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin) ||
        KNOWN_CASH_EQUIVALENT_TICKERS.has(ticker) || !(quantity > 0) || !(price_per_share > 0) ||
        cash === null || net === null || fee === null || net <= 0 || fee < 0 || cash !== net + fee ||
        !matchesOrderPrice(quantity, price_per_share, net / 100)) {
      return "Monthly booking requires only direct EUR equity buys with unique order references, timestamps, ISINs, quantities, prices and reconciled cents. Review the complete statement without filtering it.";
    }
    refs.add(reference);
    buys.push({
      reference, ticker, isin, date, datetime: row.date, quantity, price_per_share,
      cash_eur: cash / 100, consideration_eur: net / 100, fee_eur: fee / 100, cost_basis_eur: (capitalize ? cash : net) / 100,
    });
    total += cash;
    fees += fee;
  }
  if (!buys.length || exactCents(total / 100) !== total) return "No safe monthly total can be calculated.";
  const summary: MonthlySummary = {
    ...policy.data, lightyear_account: account, statement_sha256: digest, document_number: `LY:${monthReference(account, month, buys.map(buy => buy.reference))}`,
    rows: buys, cash_eur: total / 100, fee_eur: fees / 100, consideration_eur: (total - fees) / 100,
    cost_basis_eur: (capitalize ? total : total - fees) / 100,
  };
  // The approval page wraps one entire command as a single external-text field.
  if (JSON.stringify(summary).length + 1024 > MAX_UNTRUSTED_TEXT_CHARS) return "The full monthly breakdown cannot fit in one review command. Review the statement manually.";
  return summary;
}

export function monthlyTitle(summary: MonthlySummary): string {
  return `Lightyear ${summary.month} EUR buys (${summary.rows.length}) ${summary.reporting_method} ${summary.statement_sha256.slice(0, 16)}`;
}

/** Keep all per-row holds and veto the entire group if even one order could not be posted. */
export function groupMonthlyBuys(projection: TradesProjection, summary: MonthlySummary): string | undefined {
  const { accounts, commands, duplicates } = projection;
  if (duplicates.length || commands.length !== summary.rows.length || commands.some(c => c.tradeType !== "Buy" || c.poolEvent)) {
    return "At least one order already exists or requires review. No partial monthly journal is allowed.";
  }
  const expense = summary.reporting_method === "efs_fair_value" && summary.fee_eur > 0;
  if (accounts.investment === accounts.broker || (expense && [accounts.investment, accounts.broker].includes(accounts.fee))) {
    return "Use distinct investment, broker and expense accounts.";
  }
  const first = commands[0]!.postings;
  const postings: LyPosting[] = [
    { ...first[0]!, amount: summary.cost_basis_eur },
    ...(expense ? [{ accounts_id: accounts.fee, type: "D" as const, amount: summary.fee_eur }] : []),
    { ...first[first.length - 1]!, amount: summary.cash_eur },
  ];
  const date = monthEnd(summary.month);
  const reference = summary.document_number.slice(3);
  const title = monthlyTitle(summary);
  const resultRow = { reference, ticker: "", date, type: "Monthly", eur_amount: summary.cash_eur, cost_basis: summary.cost_basis_eur, status: "would_create" };
  const command: TradeCommand = {
    reference, date, title, postings, ticker: "", tradeType: "Buy", resultRow, monthly: summary,
    reviewProjection: { reference, date, monthly_summary: summary }, auditSummary: title,
    auditDetails: { effective_date: date, monthly_summary: summary, postings },
  };
  projection.commands = [command];
  projection.planned = [{ kind: "command", command }];
  projection.newEntries = 1;
  return undefined;
}
