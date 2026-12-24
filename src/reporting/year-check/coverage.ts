import { verifiedPostingEurAmount } from "../../account-postings.js";
import { exactCents } from "../../money-cents.js";
import { gatherMonthEndScan } from "../../tools/financial-statements.js";
import { yearChecks } from "./registry.js";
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
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const active = new Set<number>();
  for (const j of data.journals) {
    if (j.registered && !j.is_deleted && j.effective_date <= data.end) {
      for (const p of j.postings) if (!p.is_deleted) active.add(p.accounts_id);
    }
  }
  const checks = yearChecks.map(c => ({ ...c, ...c.reads(data, active), invalid: new Set<number>() }));
  const gaps = new Map<number, string[]>();
  const pending = new Map<number, string[]>();
  const invalidEur = new Set<number>();
  const blocked = new Set<number>();
  function gap(check: number, reason: string) {
    const list = gaps.get(check) ?? [];
    list.push(reason);
    gaps.set(check, list);
  }
  function draft(label: string, id: number | undefined, accounts: (number | null | undefined)[], source: keyof YearLedger) {
    const add = (check: number) => {
      const entries = pending.get(check) ?? [];
      entries.push(label + " " + (id ?? ""));
      pending.set(check, entries);
    };
    for (const check of checks) {
      if ((source !== "journals" && check.sources.includes(source)) ||
        accounts.some(a => a != null && check.accounts.has(a))) add(check.id);
    }
  }
  for (const j of scan.unconfirmedJournals) draft("Kanne", j.id, j.postings.filter(p => !p.is_deleted).map(p => p.accounts_id), "journals");
  for (const i of scan.unconfirmedSales) draft("Müügiarve", i.id,
    [i.receivable_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.sale_accounts_id, p.vat_accounts_id])], "sales");
  for (const i of scan.unconfirmedPurchases) draft("Ostuarve", i.id,
    [i.liability_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.purchase_accounts_id, p.vat_accounts_id])], "purchases");
  for (const t of scan.unconfirmedTransactions) draft("Pangatehing", t.id,
    [t.accounts_id, ...(t.items ?? []).map(p => p.accounts_id)], "transactions");

  const opening = data.incompleteOpening;
  if (opening) {
    for (const check of checks) {
      if (check.opening && (!opening.accounts.length || opening.accounts.some(id => check.accounts.has(id)))) {
        gap(check.id, `Algbilansi kanne ${opening.journalId} on kustutatud, tühi või kinnitamata.`);
        blocked.add(check.id);
      }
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
        for (const check of checks) {
          if (!account || !(check.valuation?.(j, account) ??
            (j.effective_date <= data.end && check.accounts.has(account.id)))) continue;
          check.invalid.add(j.id!);
          if (!check.isolate) blocked.add(check.id);
          if (!check.isolate || j.effective_date <= data.end) gap(check.id, reason);
        }
      }
    }
  }
  for (const [check, entries] of pending) {
    const rest = entries.length > 5 ? ` ja veel ${entries.length - 5}` : "";
    gap(check, `Kinnitamata on ${entries.slice(0, 5).join(", ")}${rest}.`);
  }
  const invalid = new Map(checks.map(c => [c.id, c.isolate ? c.invalid : invalidEur]));
  return { drafts, gaps, blocked, invalid, overflow: !Number.isSafeInteger(magnitude * 2) };
}
