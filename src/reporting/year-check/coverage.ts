import { verifiedPostingEurAmount } from "../../account-postings.js";
import { exactCents } from "../../money-cents.js";
import { gatherMonthEndScan } from "../../tools/financial-statements.js";
import { readsLaterClosing } from "./closing.js";
import { dividendAccountIds, hasDividendActivity } from "./dividends.js";
import { equityAccountIds } from "./equity.js";
import { invoiceAccountIds } from "./invoices.js";
import type { YearLedger } from "./types.js";

/** Separate booked amounts (required for calculations) from drafts (a gap,
 * never part of the arithmetic). Use the same account roles as the checks. */
export function yearCoverage(data: YearLedger) {
  const scan = gatherMonthEndScan({
    journals: data.journals, transactions: data.transactions ?? [],
    saleInvoices: data.sales?.filter(i => i.status === "PROJECT") ?? [],
    purchaseInvoices: data.purchases?.filter(i => i.status === "PROJECT") ?? [],
    dateFrom: data.period.from, dateTo: data.end,
  });
  const drafts = {
    journals: scan.unconfirmedJournals.length,
    transactions: data.transactions && scan.unconfirmedTransactions.length,
    sales: data.sales && scan.unconfirmedSales.length,
    purchases: data.purchases && scan.unconfirmedPurchases.length,
  };
  const controls = invoiceAccountIds(data);
  const dividends = dividendAccountIds(data, data.end);
  const equity = equityAccountIds(data, data.end);
  const gaps = new Map<number, string[]>();
  const pending = new Map<number, string[]>();
  const invalidEur = new Set<number>();
  const invoiceGaps = new Set<number>();
  const blocked = new Set<number>();
  function gap(check: number, reason: string) {
    const list = gaps.get(check) ?? [];
    list.push(reason);
    gaps.set(check, list);
  }
  function draft(label: string, id: number | undefined, accounts: (number | null | undefined)[], invoice = false) {
    const add = (check: number) => {
      const entries = pending.get(check) ?? [];
      entries.push(label + " " + (id ?? ""));
      pending.set(check, entries);
    };
    const touches = (roles: Set<number>) => accounts.some(a => a != null && roles.has(a));
    if (invoice || touches(controls)) add(5);
    if (accounts.some(a => a != null)) add(7);
    if (touches(dividends)) add(9);
    if (touches(equity)) add(11);
  }
  for (const j of scan.unconfirmedJournals) draft("Kanne", j.id, j.postings.filter(p => !p.is_deleted).map(p => p.accounts_id));
  for (const i of scan.unconfirmedSales) draft("Müügiarve", i.id,
    [i.receivable_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.sale_accounts_id, p.vat_accounts_id])], true);
  for (const i of scan.unconfirmedPurchases) draft("Ostuarve", i.id,
    [i.liability_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.purchase_accounts_id, p.vat_accounts_id])], true);
  for (const t of scan.unconfirmedTransactions) draft("Pangatehing", t.id,
    [t.accounts_id, ...(t.items ?? []).map(p => p.accounts_id)]);

  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const active = new Set<number>();
  let distribution: boolean | undefined;
  for (const j of data.journals) {
    if (j.registered && !j.is_deleted && j.effective_date <= data.end) {
      for (const p of j.postings) if (!p.is_deleted) active.add(p.accounts_id);
    }
  }
  let magnitude = 0;
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date > data.asOf) continue;
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      try {
        magnitude += Math.abs(exactCents(verifiedPostingEurAmount(p, j)));
      } catch {
        const account = chart.get(p.accounts_id);
        const reason = `Kande ${j.id} eurosummat ei saanud sendi täpsusega kontrollida.`;
        invalidEur.add(j.id!);
        // Check 5 can continue for other parties.
        if (controls.has(p.accounts_id)) {
          invoiceGaps.add(j.id!);
          if (j.effective_date <= data.end) gap(5, reason);
        }
        if (j.effective_date <= data.end || (account && readsLaterClosing(data, j, account, active))) {
          blocked.add(7);
          gap(7, reason);
        }
        const inPeriod = j.effective_date >= data.period.from && j.effective_date <= data.end && j.operation_type !== "INITIAL";
        const dividendRoles = inPeriod ? dividends : dividendAccountIds(data, j.effective_date, j.operation_type === "INITIAL");
        if (dividendRoles.has(p.accounts_id) && (inPeriod || (distribution ??= hasDividendActivity(data)))) {
          blocked.add(9);
          gap(9, reason);
        }
        if (j.effective_date <= data.end ? equity.has(p.accounts_id)
          : active.has(p.accounts_id) && equityAccountIds(data, j.effective_date).has(p.accounts_id)) {
          blocked.add(11);
          gap(11, reason);
        }
      }
    }
  }
  for (const [check, entries] of pending) {
    const rest = entries.length > 5 ? ` ja veel ${entries.length - 5}` : "";
    gap(check, `Kinnitamata on ${entries.slice(0, 5).join(", ")}${rest}.`);
  }
  return { drafts, gaps, blocked, invalidEur, invoiceGaps, overflow: !Number.isSafeInteger(magnitude * 2) };
}
