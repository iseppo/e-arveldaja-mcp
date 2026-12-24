import { verifiedPostingEurAmount } from "../../account-postings.js";
import { exactCents } from "../../money-cents.js";
import { gatherMonthEndScan } from "../../tools/financial-statements.js";
import { yearChecks } from "./registry.js";
import type { YearLedger } from "./types.js";

interface Draft { text: string; cents?: number }

// Lists can carry decimal strings. An unreadable or unconverted amount must
// be named as unknown, never dropped and never abort the report.
function draftCents(amount: unknown, currency?: string | null, base?: unknown): number | undefined {
  const value = base ?? ((currency || "EUR").toUpperCase() === "EUR" ? amount : undefined);
  if (value == null || value === "") return;
  try { return Math.abs(exactCents(Number(value))); } catch { return; }
}

const eur = (cents: number) => (cents / 100).toFixed(2) + " EUR";

/** Unknown amounts first, then the largest. The rest keeps its total, so a
 * long list of small drafts cannot conceal a large one. */
function pendingText(rows: Draft[]) {
  const sorted = [...rows].sort((a, b) => (b.cents ?? Infinity) === (a.cents ?? Infinity) ? 0
    : (b.cents ?? Infinity) - (a.cents ?? Infinity));
  const shown = sorted.slice(0, 5).map(r => `${r.text} (${r.cents == null ? "summa teadmata" : eur(r.cents)})`);
  const rest = sorted.slice(5);
  const unknown = rest.filter(r => r.cents == null).length;
  const more = !rest.length ? "" : ` ja veel ${rest.length}` + (unknown === rest.length ? ", summad teadmata"
    : `, kokku ${eur(rest.reduce((sum, r) => sum + (r.cents ?? 0), 0))}` + (unknown ? `, lisaks ${unknown} teadmata summaga` : ""));
  return `Kinnitamata on ${shown.join(", ")}${more}.`;
}

/** Separate booked amounts (required for calculations) from drafts (listed as
 * pending, never part of the arithmetic). Use the same account roles as the checks. */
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
  const waiting = new Map<number, Draft[]>();
  const invalidEur = new Set<number>();
  const blocked = new Set<number>();
  function gap(check: number, reason: string) {
    const list = gaps.get(check) ?? [];
    list.push(reason);
    gaps.set(check, list);
  }
  function draft(text: string, cents: number | undefined, accounts: (number | null | undefined)[], source: keyof YearLedger) {
    const add = (check: number) => {
      const entries = waiting.get(check) ?? [];
      entries.push({ text, cents });
      waiting.set(check, entries);
    };
    for (const check of checks) {
      if ((source !== "journals" && check.sources.includes(source)) ||
        accounts.some(a => a != null && check.accounts.has(a))) add(check.id);
    }
  }
  for (const j of scan.unconfirmedJournals) {
    const rows = j.postings.filter(p => !p.is_deleted);
    const side = (type: "D" | "C") => rows.filter(p => p.type === type)
      .reduce((sum, p) => sum + exactCents(verifiedPostingEurAmount(p, j)), 0);
    let cents: number | undefined;
    try { if (rows.length) cents = Math.max(side("D"), side("C")); } catch { /* shown as unknown */ }
    draft(`Kanne ${j.id}`, cents, rows.map(p => p.accounts_id), "journals");
  }
  for (const i of scan.unconfirmedSales) draft(`Müügiarve ${i.id}`, draftCents(i.gross_price, i.cl_currencies_id, i.base_gross_price),
    [i.receivable_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.sale_accounts_id, p.vat_accounts_id])], "sales");
  for (const i of scan.unconfirmedPurchases) draft(`Ostuarve ${i.id}`, draftCents(i.gross_price, i.cl_currencies_id, i.base_gross_price),
    [i.liability_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.purchase_accounts_id, p.vat_accounts_id])], "purchases");
  for (const t of scan.unconfirmedTransactions) draft(`Pangatehing ${t.id}`, draftCents(t.amount, t.cl_currencies_id, t.base_amount),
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
  const pending = new Map<number, string>();
  for (const [check, entries] of waiting) {
    pending.set(check, pendingText(entries));
  }
  const invalid = new Map(checks.map(c => [c.id, c.isolate ? c.invalid : invalidEur]));
  return { drafts, gaps, pending, blocked, invalid, overflow: !Number.isSafeInteger(magnitude * 2) };
}
