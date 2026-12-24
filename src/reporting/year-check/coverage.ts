import { verifiedPostingEurAmount } from "../../account-postings.js";
import { positiveEurAmount } from "../../banking/eur-amount-proof.js";
import { signedByInvoiceType } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { hasWrongSaleInvoiceType } from "../../sales/credit-note.js";
import { gatherMonthEndScan } from "../../tools/financial-statements.js";
import { yearChecks } from "./registry.js";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import type { YearLedger } from "./types.js";

interface Draft { text: string; cents?: number }

// Lists can carry decimal strings. An unreadable, unconverted or contradictory
// amount is named as unknown, never dropped, and never aborts the report.
function invoiceCents(i: PurchaseInvoice | SaleInvoice): number | undefined {
  // RIK books the old credit note spelling as an ordinary sale: the sign is uncertain.
  if ("sale_invoice_type" in i && hasWrongSaleInvoiceType(i)) return;
  const read = (value: unknown) => {
    if (value == null) return;
    if (typeof value === "string" && !/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error("unreadable amount");
    return exactCents(typeof value === "string" ? Number(value) : value as number);
  };
  try {
    const gross = read(i.gross_price), base = read(i.base_gross_price);
    const euro = !i.cl_currencies_id || i.cl_currencies_id.toUpperCase() === "EUR";
    if (gross != null && base != null && (euro ? gross !== base : Math.sign(gross) !== Math.sign(base))) return;
    const cents = base ?? (euro ? gross : undefined);
    return cents == null || !("sale_invoice_type" in i) ? cents : signedByInvoiceType(cents, i);
  } catch { return; }
}

function transactionCents(t: Transaction): number | undefined {
  try {
    const proof = positiveEurAmount(t);
    return proof.ok ? exactCents(proof.value) : undefined;
  } catch { return; }
}

function journalCents(j: Journal): number | undefined {
  const rows = j.postings.filter(p => !p.is_deleted);
  if (!rows.length || rows.some(p => p.type !== "D" && p.type !== "C")) return;
  try {
    const side = (type: "D" | "C") => rows.filter(p => p.type === type)
      .reduce((sum, p) => sum + Math.abs(exactCents(verifiedPostingEurAmount(p, j))), 0);
    return Math.max(side("D"), side("C"));
  } catch { return; }
}

const eur = (cents: number) => (cents / 100).toFixed(2) + " EUR";

/** The largest known amounts and the unknown ones have separate limits, so
 * neither unreadable nor small drafts can conceal a large one. */
function pendingText(rows: Draft[]) {
  const known = rows.filter(r => r.cents != null).sort((a, b) => Math.abs(b.cents!) - Math.abs(a.cents!));
  const unknown = rows.filter(r => r.cents == null);
  const parts = [...known.slice(0, 5).map(r => `${r.text} (${eur(r.cents!)})`),
    ...unknown.slice(0, 5).map(r => `${r.text} (summa teadmata)`)];
  if (known.length > 5) parts.push(`veel ${known.length - 5}, igaüks kuni ${eur(Math.abs(known[5].cents!))}`);
  if (unknown.length > 5) parts.push(`veel ${unknown.length - 5} teadmata summaga`);
  return `Kinnitamata on ${parts.join(", ")}.`;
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
        accounts.some(a => a != null && check.accounts.has(a)) ||
        // An entry without rows belongs to no account. Closing reads them all.
        (source === "journals" && !accounts.length && check.id === 7)) add(check.id);
    }
  }
  for (const j of scan.unconfirmedJournals) {
    const rows = j.postings.filter(p => !p.is_deleted);
    draft(`Kanne ${j.id}`, journalCents(j), rows.map(p => p.accounts_id), "journals");
  }
  for (const i of scan.unconfirmedSales) draft(`Müügiarve ${i.id}`, invoiceCents(i),
    [i.receivable_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.sale_accounts_id, p.vat_accounts_id])], "sales");
  for (const i of scan.unconfirmedPurchases) draft(`Ostuarve ${i.id}`, invoiceCents(i),
    [i.liability_accounts_id, i.cash_accounts_id, ...(i.items ?? []).flatMap(p => [p.purchase_accounts_id, p.vat_accounts_id])], "purchases");
  for (const t of scan.unconfirmedTransactions) draft(`Pangatehing ${t.id}`, transactionCents(t),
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
