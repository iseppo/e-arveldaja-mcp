import { expect } from "vitest";
import { input, settled, start, tool, type Books } from "./lightyear-books.js";
import { random } from "./lightyear-moves.js";
import { seeds } from "./lightyear-seeds.js";
import { twinOrder, type Twin } from "./lightyear-twin.js";
import { BANK_JOURNAL, poolOpening } from "./lightyear-pool-harness.js";
import type { Journal } from "../types/api.js";

export const mar = "2026-03-31", apr = "2026-04-30", may = "2026-05-31", jun = "2026-06-30";
export const basis = { method: "fifo", as_of: "2026-02-28", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB", lots: [] };
export const at = (day: string) => day + "T09:00:00Z";
export const reading = (rows: Twin[], through = apr, source: "mcp" | "csv" = "mcp") => input({ from: source === "csv" ? "2026-02-15" : "2026-03-01", through, source }, [], rows);
export const order = (day: string, symbol: "SAP" | "AMD", price: number, side: "Buy" | "Sell" = "Buy") => twinOrder(at(day), side, symbol, 1, price);
export const buy = (day: string, dollars: number) => order(day, "AMD", dollars);
export const value = (as_of: string, dollars: number) => ({ mode: "revalue", as_of, expected_usd_holding: dollars });
export const monthly = (month: string, rows: Twin[]) => ({ ...input({ source: "mcp", from: "2026-03-01", through: may, month }, [], rows),
  monthly_mixed: { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: basis.reconciliation_id, month } });
export const posting = (accounts_id: number, amount: number, dimension?: number) => ({
  accounts_id, amount: Math.abs(amount), type: amount < 0 ? "C" : "D", ...(dimension ? { accounts_dimensions_id: dimension } : {}),
});
export const hand = (id: number, effective_date: string, ...postings: ReturnType<typeof posting>[]) => ({
  id, effective_date, postings, document_number: "K-" + id, registered: true, is_deleted: false, operation_type: "ENTRY",
} as unknown as Journal);

// Integer cents and independently specified journal counts. Only observed balances come from replay.
export function history(seed: number, openingUsd: number, openingEur: number, entries: Journal[] = [], brokerDimension?: number) {
  let books: Books = { ...start("fifo", openingUsd, entries), opening: poolOpening(openingUsd, openingEur, "1.25", basis.as_of, { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: brokerDimension ?? null }) };
  const ledger = () => books.env!.ledger;
  const live = () => [...ledger().values()].filter(j => !j.is_deleted && j.id !== BANK_JOURNAL.id);
  let context = "", micro = false;
  return {
    ledger, live,
    async call(args: Record<string, unknown>, name: "trades" | "distributions" | "revaluation" = "trades", assign?: Record<number, string[]>) {
      const env = tool(name, books);
      if (name === "trades") micro = args.reporting_method === "efs_micro_abridged_cost";
      for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
      if (args.investment_dimension_id || brokerDimension) {
        const target = brokerDimension ? 1120 : 1550;
        (await env.api.readonly.getAccounts()).find((a: { id: number }) => a.id === target)!.allows_dimensions = true;
        env.api.readonly.getAccountDimensions.mockResolvedValue([...(await env.api.readonly.getAccountDimensions()),
          ...[33, 34].map(id => ({ accounts_id: target, id, is_deleted: false, title_est: "Investment " + id }))]);
      }
      const data = { ...(brokerDimension ? { broker_dimension_id: brokerDimension } : {}), ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}), ...args };
      let dry = (await env.run({ ...data, dry_run: true })).payload;
      if (assign) {
        const own_entries = dry.needs_decision?.filter(q => q.journal_id && assign[q.journal_id]).map(q => ({
          journal_id: q.journal_id, question_id: q.question_id, books: assign[q.journal_id!],
        }));
        expect(own_entries, JSON.stringify(dry)).toHaveLength(Object.keys(assign).length);
        Object.assign(data, { own_entries });
        dry = (await env.run({ ...data, dry_run: true })).payload;
      }
      const result = dry.plan_handle ? (await env.run({ ...data, dry_run: false, plan_handle: dry.plan_handle })).payload : dry;
      books = { ...books, env };
      context = JSON.stringify({ seed, dry, result });
      return { result, dry, text: context, created: env.created };
    },
    async check(count: number, cash: number, usd: number, eur: number, lots: number[], dimension?: number, otherBroker = 0) {
      const lines = live().flatMap(j => j.postings!);
      const total = (account: number) => lines.reduce((s, p) => p.accounts_id === account && (account !== 1120 || !brokerDimension || p.accounts_dimensions_id === brokerDimension) && (account !== 1550 || !dimension || p.accounts_dimensions_id === dimension)
        ? s + Math.round(p.amount! * 100) * (p.type === "D" ? 1 : -1) : s, 0);
      expect(live(), context).toHaveLength(count);
      expect(new Set(live().map(j => j.document_number)).size, context).toBe(count);
      expect(total(1120) + openingEur, context).toBe(cash + eur);
      expect(total(1550) - otherBroker, context).toBe(lots.reduce((a, b) => a + b, 0));
      const actual = await settled(books.env!, [], brokerDimension, micro);
      expect(actual.held, context).toEqual({ usd, eur });
      if (!dimension) expect((actual.positions ?? []).map(l => l.carrying_cents), context).toEqual(lots);
    },
  };
}

export const generate = (seed: number) => {
  const rng = random(seed), pick = (min: number, span: number) => min + Math.floor(rng() * span);
  const day = (month: number) => "2026-0" + month + "-" + pick(12, 16);
  return { pick, day, cost: 10 * pick(2, 20), source: seed % 2 ? "csv" as const : "mcp" as const };
};
export const purchaseKey = (day: string) => "OR-" + day.replaceAll("-", "") + "T090000-BUY-USD-AMD-1";
export const trials = seeds.length;
