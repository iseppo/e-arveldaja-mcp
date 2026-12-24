import { z } from "zod";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { todayInTallinn } from "../local-date.js";
import { parseStrictMonth } from "../strict-date.js";
import { MAX_UNTRUSTED_TEXT_CHARS } from "../mcp-json.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { PlanRecord } from "../plan-store.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, tradeConversionAmountCcy } from "./fx.js";
import { canonicalPoolPostings, type PoolPosting } from "./journal-evidence.js";
import { monthEnd, type MonthlySummary } from "./monthly-buys.js";
import { extractTrades, lightyearFundingTickers, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import { extractDistributions } from "./distribution-extraction.js";
import type { LyPosting, PendingPoolEvent } from "./projection-types.js";
import type { TradeCommand, TradesProjection } from "./trade-projection.js";
import { validStatementOrder, type OrderCostBasis } from "./cost-basis.js";

export const monthlyMixedSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  complete_statement_confirmed: z.literal(true),
  balances_and_fees_reconciled: z.literal(true),
  reconciliation_id: z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,47}$/),
}).strict();

type Side = [account: number, dimension: number | null, side: "D" | "C", cents: number];
type Member = {
  reference: string; date: string; time: string; tradeType: "Buy" | "Sell" | "Conversion";
  ticker: string; isin: string; quantity: number; ccy: string; fee: number;
  conversion_reference?: string;
  postings: Side[];
  cost_basis?: OrderCostBasis;
  pool?: { usd_cents: number; eur_cents: number; source_digest: string; valuation_sha256: string;
    ecb?: { rate: string; date: string } };
};
export type MixedSummary = z.infer<typeof monthlyMixedSchema> & {
  source?: "lightyear_mcp"; account_digest?: string;
  lightyear_account: string; statement_sha256: string; document_number: string;
  reporting_method: MonthlySummary["reporting_method"];
  rows: Member[]; separate_csv_records: number[];
  posting_columns: string;
};
export type MixedMonth = { summary: MixedSummary; events: PendingPoolEvent[] };

export function mixedTitle(summary: MixedSummary): string {
  const hash = createHash("sha256").update(canonicalPlanJson(summary)).digest("hex").slice(0, 24);
  return `Lightyear ${summary.month} trades (${summary.rows.length}) ${summary.reporting_method} ${hash}`;
}

export function mixedRefs(summary: MixedSummary): string[] {
  return summary.rows.flatMap(row => row.conversion_reference ? [row.reference, row.conversion_reference] : [row.reference]);
}

/** Rebuild each side separately. Netting would hide turnover, fees and realised losses. */
function aggregate(members: Member[]): LyPosting[] | null {
  const totals = new Map<string, Side>();
  for (const row of members) {
    let balance = 0;
    if (!row.postings.length && (row.tradeType !== "Conversion" || !row.pool)) return null;
    for (const [id, dimension, type, cents] of row.postings) {
      if (!Number.isSafeInteger(id) || id <= 0 || (dimension !== null && !Number.isSafeInteger(dimension)) ||
          !["D", "C"].includes(type) || !Number.isSafeInteger(cents) || cents <= 0) return null;
      const key = JSON.stringify([id, dimension, type]);
      const total = (totals.get(key)?.[3] ?? 0) + cents;
      if (!Number.isSafeInteger(total) || moneyToSafeCents(total / 100) !== total) return null;
      totals.set(key, [id, dimension, type, total]);
      balance += type === "D" ? cents : -cents;
      if (!Number.isSafeInteger(balance)) return null;
    }
    if (balance !== 0) return null;
  }
  return totals.size ? [...totals.values()].map(([accounts_id, dimension, type, cents]) => ({
    accounts_id, ...(dimension !== null ? { accounts_dimensions_id: dimension } : {}), type, amount: cents / 100,
  })) : null;
}

export function validMixed(summary: MixedSummary, postings: PoolPosting[]): boolean {
  const { month, lightyear_account, reporting_method, reconciliation_id, complete_statement_confirmed, balances_and_fees_reconciled } = summary;
  if (!monthlyMixedSchema.safeParse({ month, reconciliation_id, complete_statement_confirmed, balances_and_fees_reconciled }).success ||
      !parseStrictMonth(month) || !/^[A-Z0-9]{3,32}$/.test(lightyear_account) || !/^[a-f0-9]{64}$/.test(summary.statement_sha256) ||
      !["efs_micro_abridged_cost", "efs_fair_value"].includes(reporting_method) ||
      summary.document_number !== "LY:MONTH:" + lightyear_account + ":" + month || !Array.isArray(summary.rows)) return false;
  if (summary.source === undefined ? summary.account_digest !== undefined :
    summary.source !== "lightyear_mcp" || !/^[a-f0-9]{64}$/.test(summary.account_digest ?? "")) return false;
  for (const r of summary.rows) {
    if (summary.source && (r.pool || r.tradeType === "Conversion" ||
        (r.ccy === "USD" ? !r.conversion_reference : r.ccy !== "EUR" || r.conversion_reference))) return false;
    const ts = lightyearTimestampSeconds(r.date.split("-").reverse().join("/") + " " + r.time);
    if (ts === null || r.date.slice(0, 7) !== month || !["Buy", "Sell", "Conversion"].includes(r.tradeType) ||
        (r.conversion_reference && !/^CN-[A-Z0-9-]{1,60}$/.test(r.conversion_reference)) ||
        (r.pool && (!/^[a-f0-9]{64}$/.test(r.pool.source_digest) || !/^[a-f0-9]{64}$/.test(r.pool.valuation_sha256) ||
          !Number.isSafeInteger(r.pool.usd_cents) || !Number.isSafeInteger(r.pool.eur_cents))) ||
        (r.tradeType === "Conversion" ? !r.pool || !/^CN-[A-Z0-9-]{1,60}$/.test(r.reference) :
          !/^OR-[A-Z0-9-]{1,60}$/.test(r.reference) || !/^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/.test(r.ticker) ||
          !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(r.isin) || !(r.quantity > 0) ||
          (r.tradeType === "Sell" && reporting_method === "efs_micro_abridged_cost" && !r.cost_basis))) return false;
  }
  const refs = mixedRefs(summary);
  const rebuilt = aggregate(summary.rows);
  return !!rebuilt && refs.length === new Set(refs).size && isDeepStrictEqual(canonicalPoolPostings(rebuilt), postings);
}

const unsafe = "Every trade and related conversion must be present exactly once and ready to book. Review held, duplicate or unsupported rows in the original statement before grouping.";

/** Group only after individual commands have passed valuation, account and dimension validation. */
export function groupMonthlyMixed(
  projection: TradesProjection, options: unknown, account: string | undefined, path: string | undefined,
  digest: string, rows: AccountStatementRow[], reporting_method: MonthlySummary["reporting_method"] | undefined,
  mcp?: { from: string; to: string; account_digest: string },
): string | undefined {
  const parsed = monthlyMixedSchema.safeParse(options);
  if (!parsed.success || !reporting_method || !account || !parseStrictMonth(parsed.data.month) ||
      parsed.data.month >= todayInTallinn().slice(0, 7)) return "Confirm the closed month, account, reporting method and reconciliation first.";
  const { month } = parsed.data;
  const date = monthEnd(month);
  const filename = path?.split(/[\\/]/).pop() ?? "";
  const match = /^AccountStatement-LY-([A-Z0-9]{3,32})-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})(?:_[a-z]{2})?\.csv$/i.exec(filename);
  if (mcp) {
    if (path !== undefined || mcp.from !== month + "-01" || mcp.to !== date || !/^[a-f0-9]{64}$/.test(mcp.account_digest)) {
      return "Fetch the complete calendar month for the selected Lightyear account.";
    }
  } else if (match?.[1]?.toUpperCase() !== account || match[2] !== month + "-01" || match[3] !== date) {
    return "Provide the matching original account statement for exactly one full calendar month.";
  }
  if (!projection.commands.length || projection.duplicates.length || projection.planned.some(r => r.kind !== "command")) return unsafe;
  const fundingTickers = lightyearFundingTickers(KNOWN_CASH_EQUIVALENT_TICKERS);
  const trades = extractTrades(rows, { fundingTickers }).trades;
  const distributed = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers)).consumedConversionRefs;
  const byRef = new Map<string, AccountStatementRow>();
  const conversions = new Map<string, AccountStatementRow[]>();
  const separate_csv_records: number[] = [];
  for (const row of rows) {
    const number = row.row_index + (mcp ? 1 : 2);
    if (mcp && row.ccy !== "EUR" && (row.ccy !== "USD" || KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker) ||
        !["Buy", "Sell", "Conversion"].includes(row.type))) return unsafe;
    if (lightyearTimestampSeconds(row.date) === null || parseLightyearDate(row.date).slice(0, 7) !== month) return unsafe;
    if (row.type === "Buy" || row.type === "Sell") {
      if (KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker)) separate_csv_records.push(number);
      else if (!validStatementOrder(row)) return `Check price, quantity, fee, tax and cash amounts on ${mcp ? "activity" : "statement"} row ${number}.`;
      else if (byRef.has(row.reference)) return unsafe;
      else byRef.set(row.reference, row);
    } else if (row.type === "Conversion" && !distributed.has(row.reference)) {
      const legs = conversions.get(row.reference) ?? [];
      legs.push(row);
      conversions.set(row.reference, legs);
    } else if (["Deposit", "Withdrawal", "Distribution", "Reward", "Interest", "Dividend", "Conversion"].includes(row.type)) {
      separate_csv_records.push(number);
    } else return unsafe;
  }
  const members: Member[] = [], events: PendingPoolEvent[] = [];
  for (const command of projection.commands) {
    const { reference, tradeType, poolEvent, cost_basis } = command;
    if (mcp && (poolEvent || command.pool || tradeType === "Conversion")) return unsafe;
    if (tradeType === "Mixed" || command.monthly || command.mixed) return unsafe;
    const conversion = tradeType === "Conversion";
    const linked = conversion ? reference : trades.find(t => t.reference === reference)?.conversion_ref;
    const legs = linked ? conversions.get(linked) : undefined;
    if (linked && (!legs || legs.length !== 2 || legs[0]!.date !== legs[1]!.date || !conversions.delete(linked))) return unsafe;
    const row = conversion ? legs?.find(r => r.ccy === "USD") : byRef.get(reference);
    if (mcp && row?.ccy === "USD") {
      const usd = legs?.find(r => r.ccy === "USD");
      if (!usd || !legs?.some(r => r.ccy === "EUR") ||
          moneyToSafeCents(Math.abs(usd.gross_amount)) !== moneyToSafeCents(tradeConversionAmountCcy(row))) return unsafe;
    }
    if (!row || command.date !== parseLightyearDate(row.date) || row.type !== tradeType ||
        (!conversion && (!byRef.delete(reference) || command.reporting_method !== reporting_method)) ||
        command.postings.some(p => { const c = moneyToSafeCents(p.amount); return c === null || c / 100 !== p.amount; })) return unsafe;
    if (poolEvent) {
      if (!poolEvent.source_digest || !command.pool || poolEvent.pool_key.lightyear_account !== account || poolEvent.ref !== reference) return unsafe;
      events.push(poolEvent);
    }
    members.push({
      reference, tradeType, date: command.date, time: row.date.slice(-8), quantity: row.quantity,
      ticker: conversion ? "" : row.ticker, isin: conversion ? "" : row.isin, ccy: row.ccy, fee: row.fee,
      ...(linked && !conversion ? { conversion_reference: linked } : {}),
      postings: canonicalPoolPostings(command.postings).map(p => [p.accounts_id, p.accounts_dimensions_id, p.type, p.amount_cents]),
      ...(cost_basis ? { cost_basis } : {}),
      ...(poolEvent ? { pool: { usd_cents: poolEvent.usd_cents, eur_cents: poolEvent.eur_cents,
        source_digest: poolEvent.source_digest!, valuation_sha256: createHash("sha256").update(canonicalPlanJson(command.pool)).digest("hex"),
        ...(command.resultRow.pool?.ecb ? { ecb: { rate: command.resultRow.pool.ecb.rate, date: command.resultRow.pool.ecb.rate_date } } : {}),
      } } : {}),
    });
  }
  if (byRef.size || conversions.size) return unsafe;
  const reference = "MONTH:" + account + ":" + month;
  const summary: MixedSummary = {
    ...parsed.data, lightyear_account: account, statement_sha256: digest, document_number: "LY:" + reference,
    ...(mcp ? { source: "lightyear_mcp" as const, account_digest: mcp.account_digest } : {}),
    reporting_method, rows: members, separate_csv_records,
    posting_columns: "Account, dimension, D/C, EUR cents. " + (mcp
      ? "separate_csv_records lists normalized Lightyear activity row numbers starting at 1. Each conversion occupies two rows."
      : "Separate CSV record numbers include the header as 1."),
  };
  const postings = aggregate(members);
  if (!postings || !validMixed(summary, canonicalPoolPostings(postings))) return unsafe;
  // One review command is wrapped as one text field, so put repeated labels in a header.
  const review = {
    ...summary, columns: ["reference", "date", "time", "tradeType", "ticker", "isin", "quantity", "ccy", "fee",
      "conversion_reference", "postings", "cost_basis", "pool_change_USD_EUR_cents", "ecb"],
    rows: summary.rows.map(m => [m.reference, m.date, m.time, m.tradeType, m.ticker, m.isin, m.quantity,
      m.ccy, m.fee, m.conversion_reference ?? null, m.postings, m.cost_basis ?? null,
      m.pool ? [m.pool.usd_cents, m.pool.eur_cents] : null, m.pool?.ecb ?? null]),
  };
  if (JSON.stringify({ review, postings }).length + 512 > MAX_UNTRUSTED_TEXT_CHARS) return "The complete breakdown is too large for one approval. Review individual entries instead.";
  const title = mixedTitle(summary);
  const gains_method = projection.commands.find(c => c.gains_method)?.gains_method;
  const sells = projection.commands.filter(c => c.tradeType === "Sell");
  const command: TradeCommand = {
    ...(gains_method ? { gains_method } : {}),
    // Only cash funds sold at par: nothing in the month shows a cost method.
    ...(sells.length && sells.every(c => c.at_par) ? { at_par: true as const } : {}),
    reference, date, title, postings, ticker: "", tradeType: "Mixed", mixed: { summary, events },
    resultRow: { reference, ticker: "", date, type: "Mixed", eur_amount: postings.filter(p => p.type === "D").reduce((n,p) => n + Math.round(p.amount * 100), 0) / 100, status: "would_create" },
    reviewProjection: stripUndefinedDeep({ reference, date, gains_method, mixed_summary: review }) as PlanRecord,
    auditSummary: title, auditDetails: { effective_date: date, ...(gains_method ? { gains_method } : {}), mixed_summary: summary, postings },
  };
  projection.commands = [command];
  projection.planned = [{ kind: "command", command }];
  projection.newEntries = 1;
  return undefined;
}
