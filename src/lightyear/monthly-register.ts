import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { MAX_UNTRUSTED_TEXT_CHARS } from "../mcp-json.js";
import { isStrictDate } from "../strict-date.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents } from "./fx.js";
import type { TradesProjection } from "./trade-projection.js";

type AccountTotal = { accounts_id: number; accounts_dimensions_id?: number; debit: number; credit: number };
type Flow = "deposits" | "withdrawals" | "distributions" | "conversion_legs" | "cash_sweeps" | "excluded_trades" | "manual_review";
type Month = {
  month: string;
  planned_postings_eur: AccountTotal[];
  events: { result_index: number; status: string; journal_id?: number; confirmation_blocked?: true }[];
  duplicate_indexes: number[];
  other_flows: Partial<Record<Flow, number[]>>;
};
export type MonthlyRegister = {
  statement_sha256: string;
  reporting_method: "efs_micro_abridged_cost" | "efs_fair_value";
  months: Month[];
};

function flow(row: AccountStatementRow, skipped: ReadonlySet<string>): Flow | undefined {
  switch (row.type) {
    case "Deposit": return "deposits";
    case "Withdrawal": return "withdrawals";
    case "Distribution": case "Dividend": case "Reward": case "Interest": return "distributions";
    case "Conversion": return "conversion_legs";
    case "Buy": case "Sell":
      if (!skipped.has(row.ticker)) return undefined;
      return KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker) ? "cash_sweeps" : "excluded_trades";
    default: return "manual_review";
  }
}

/** Inputs are the final, dimension-validated commands. Never revalue, net or regroup writes. */
export function buildMonthlyRegister(
  projection: TradesProjection, rows: AccountStatementRow[], skipped: ReadonlySet<string>,
  statement_sha256: string, reporting_method: MonthlyRegister["reporting_method"],
  period: { from: string; to: string } | null,
): MonthlyRegister | string {
  const months = new Map<string, Month>();
  const get = (date: string): Month => {
    const month = date.slice(0, 7);
    if (!months.has(month)) months.set(month, { month, planned_postings_eur: [], events: [], duplicate_indexes: [], other_flows: {} });
    return months.get(month)!;
  };
  if (!rows.length || (period && (!isStrictDate(period.from) || !isStrictDate(period.to)))) return "Check the statement and its date range.";
  for (const row of rows) {
    const date = parseLightyearDate(row.date);
    if (!isStrictDate(date) || (period && (date < period.from || date > period.to))) {
      return "Every statement row needs a valid date within the export period.";
    }
    const group = get(date);
    const category = flow(row, skipped);
    if (category) (group.other_flows[category] ??= []).push(row.row_index + 2);
  }
  projection.duplicates.forEach((row, i) => get(row.date).duplicate_indexes.push(i));
  const unsafe = "Cannot reconcile monthly EUR postings in exact cents. Review the individual entries.";
  for (const [result_index, entry] of projection.planned.entries()) {
    const row = entry.kind === "result" ? entry.row : entry.command.resultRow;
    const group = get(row.date);
    group.events.push({ result_index, status: row.status });
    if (entry.kind === "result") continue;
    let balance = 0;
    for (const posting of entry.command.postings) {
      const { accounts_id, accounts_dimensions_id, amount, type } = posting;
      let total = group.planned_postings_eur.find(t => t.accounts_id === accounts_id && t.accounts_dimensions_id === accounts_dimensions_id);
      if (!total) {
        total = { accounts_id, ...(accounts_dimensions_id !== undefined ? { accounts_dimensions_id } : {}), debit: 0, credit: 0 };
        group.planned_postings_eur.push(total);
      }
      const cents = moneyToSafeCents(amount);
      if (cents === null || cents < 0 || cents / 100 !== amount) return unsafe;
      const side = type === "D" ? "debit" : "credit";
      total[side] += cents;
      balance += type === "D" ? cents : -cents;
      if (!Number.isSafeInteger(balance) || moneyToSafeCents(total[side] / 100) !== total[side]) return unsafe;
    }
    if (balance !== 0) return unsafe;
  }
  const register = { statement_sha256, reporting_method, months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)) };
  for (const month of register.months) for (const total of month.planned_postings_eur) {
    total.debit /= 100;
    total.credit /= 100;
  }
  if (JSON.stringify(register).length + 1024 > MAX_UNTRUSTED_TEXT_CHARS) {
    return "The register exceeds one plan review. Use a shorter period (mcp_activity from/through, or shorter original exports) that preserves the USD pool history.";
  }
  return register;
}

export function registerDigest(register: MonthlyRegister): string {
  return createHash("sha256").update(canonicalPlanJson(register)).digest("hex");
}

export function renderMonthlyRegister(register: MonthlyRegister, results: Record<string, unknown>[]) {
  return {
    ...register,
    note: "Totals cover planned individual trade postings only, even after partial execution. Zero-based indexes point to results and duplicate_refs. Other flows list nonempty CSV record numbers (header = 1). Reconcile transfers and cash sweeps, review distributions with book_lightyear_distributions. Conversion legs may already be included in an event. Do not post the totals again.",
    months: register.months.map(month => ({
      ...month,
      events: month.events.map(({ result_index }) => {
        const result = results[result_index]!;
        return { result_index, status: String(result.status),
          ...(typeof result.journal_id === "number" ? { journal_id: result.journal_id } : {}),
          ...(result.confirmation_blocked ? { confirmation_blocked: true as const } : {}) };
      }),
    })),
  };
}
