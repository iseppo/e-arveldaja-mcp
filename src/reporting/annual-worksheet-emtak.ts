import type { ApiContext } from "../tools/crud-tools.js";
import type { SaleInvoice, Journal } from "../types/api.js";
import { signedByInvoiceType } from "../money.js";
import { hasWrongSaleInvoiceType } from "../sales/credit-note.js";
import { toCents } from "../money-cents.js";
import type { WorksheetInput } from "./annual-worksheet-input.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { isSetupModeError } from "../server/setup-mode.js";
import { HttpError } from "../http-client.js";

function checkInterruption(error: unknown) {
  if (error instanceof ConnectionSwitchInterruptedError || isSetupModeError(error)) throw error;
}

async function readDetails(api: ApiContext, input: NonNullable<WorksheetInput["emtak"]>, sales: SaleInvoice[]) {
  const pending = sales.filter(i => !i.items?.length && i.id);
  const limit = input.coverage === "complete" ? pending.length : Math.min(pending.length, input.detail_limit ?? 30);
  const found = new Map<SaleInvoice, NonNullable<SaleInvoice["items"]>>();
  let read = 0, stopped = false;
  const keys = ["id", "status", "clients_id", "journal_date", "sale_invoice_type", "credit_sale_invoices_id",
    "cl_currencies_id", "net_price", "base_net_price"] as const;
  for (let i = 0; i < limit && !stopped; i += 5) {
    await Promise.all(pending.slice(i, Math.min(i+5, limit)).map(async header => {
      read++;
      try {
        const detail = await api.saleInvoices.get(header.id!);
        if (detail && !detail.is_deleted && keys.every(k => detail[k] === header[k]) &&
          Array.isArray(detail.items) && detail.items.length && detail.items.every(item => item && typeof item === "object")) {
          found.set(header, detail.items);
        }
      } catch (error) {
        checkInterruption(error);
        // A missing or invalid record is local. Stop the batch loop on a
        // shared outage, authentication failure or rate limit.
        if (!(error instanceof HttpError && [400, 404, 409, 410, 422].includes(Number(error.status)))) stopped = true;
      }
    }));
  }
  const present = sales.filter(i => i.items?.length).length;
  return { found, stopped, coverage: { requested: input.coverage ?? "sample", invoice_count: sales.length,
    present, fetched: found.size, detail_reads: read, pending: pending.length - read,
    unavailable: sales.length - present - found.size - (pending.length - read), stopped } };
}

/** Compare only assigned revenue. A missing code on either side is not zero. */
export function compareActivities(groups: { code: string; eur: number }[],
  supplied: NonNullable<WorksheetInput["rik"]>["emtak"]) {
  if (!supplied) return null;
  const entries = new Map(groups.map(g => [g.code, g.eur]));
  const form = new Map(supplied.map(g => [g.code, g.amount]));
  const codes = [...new Set([...entries.keys(), ...form.keys()])].sort();
  const differences = codes.flatMap(code => {
    const assigned = entries.get(code);
    const filed = form.get(code);
    const cents = assigned == null ? null : toCents(assigned);
    const rounded = cents == null ? null : Math.sign(cents) * Math.round(Math.abs(cents) / 100);
    if (rounded === filed) return [];
    return [{ code, assigned_eur: assigned ?? null, rounded_eur: rounded, supplied_eur: filed ?? null,
      difference_eur: rounded == null || filed == null ? null : filed - rounded }];
  });
  return { codes: codes.length, matching: codes.length - differences.length, differences,
    scope_et: "Ainult kinnitatud tootejaotusega read. Vaata eraldi jaotamata tulu, muid kandeid ja puuduvaid arveridu. Puuduv kood ei tähenda nulli." };
}

// Andmesild line codes are not returned by the REST API. Current product codes
// are suggestions only. Do not mix them into the owner-confirmed subtotals.
export async function revenueReview(api: ApiContext, input: NonNullable<WorksheetInput["emtak"]>,
  sales: SaleInvoice[], journals: Journal[], revenueAccounts: Set<number>, revenue: number,
  supplied?: NonNullable<WorksheetInput["rik"]>["emtak"]) {
  const confirmed = new Map(input.products?.map(p => [p.product_id, p.code]));
  const hints = new Map<number, string>();
  let productStatus = "not_needed";
  const invoiceAmounts = new Map<number, number>();
  let other = 0, otherCount = 0, otherAbsolute = 0;
  for (const journal of journals) {
    let counted = false;
    for (const p of journal.postings) {
      if (p.is_deleted || !revenueAccounts.has(p.accounts_id)) continue;
      const n = (p.type === "C" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, journal));
      const id = journal.operations_id;
      if (journal.operation_type === "SALE_INVOICE" && id) invoiceAmounts.set(id, (invoiceAmounts.get(id) ?? 0) + n);
      else {
        other += n;
        otherAbsolute += Math.abs(n);
        if (!counted) otherCount++;
        counted = true;
      }
    }
  }
  const lines: { invoice_id: number; product_id: number; eur: number; code: string | null; product_hint: string | null }[] = [];
  const gaps: { invoice_id: number | null; reason: string }[] = [];
  const groups = new Map<string, number>();
  const { found, coverage, stopped } = await readDetails(api, input, sales);
  let unclassified = 0, classified = 0, unclassifiedCount = 0, unclassifiedAbsolute = 0;
  const seen = new Set<number>();
  for (const header of sales) {
    const id = header.id;
    if (!id || seen.has(id)) { gaps.push({ invoice_id: id ?? null, reason: "missing_or_duplicate_id" }); continue; }
    seen.add(id);
    const items = header.items?.length ? header.items : found.get(header);
    if (!items?.length) { gaps.push({ invoice_id: id, reason: "missing_lines" }); continue; }
    const euro = (header.cl_currencies_id || "EUR").toUpperCase() === "EUR";
    const net = header.base_net_price ?? (euro ? header.net_price : undefined);
    const amounts = items.map(i => i.base_total_net_price ?? (euro ? i.total_net_price : undefined));
    if (net == null || !Number.isFinite(net) || amounts.some(n => !Number.isFinite(n))) {
      gaps.push({ invoice_id: id, reason: "missing_eur" }); continue;
    }
    const signed = toCents(hasWrongSaleInvoiceType(header) ? net : signedByInvoiceType(net, header));
    const direction = net > 0 && signed < 0 ? -1 : 1;
    const cents = amounts.map(n => direction * toCents(n!));
    if (cents.reduce((a,b) => a+b, 0) !== signed || invoiceAmounts.get(id) !== signed ||
      items.some(i => i.sale_accounts_id && !revenueAccounts.has(i.sale_accounts_id))) {
      gaps.push({ invoice_id: id, reason: "reconcile_lines_header_and_revenue" }); continue;
    }
    for (const [index, item] of items.entries()) {
      const code = confirmed.get(item.products_id) ?? null;
      const n = cents[index];
      if (!code && stopped) productStatus = "skipped_after_read_failure";
      if (!code && productStatus === "not_needed" && !stopped) {
        try {
          const products = await api.products.listAll();
          for (const p of products) {
            if (p.id && !p.is_deleted && p.emtak_code && /^\d{4,5}$/.test(p.emtak_code)) hints.set(p.id, p.emtak_code);
          }
          productStatus = "current_hints_only";
        } catch (error) { checkInterruption(error); productStatus = "unavailable"; }
      }
      if (code) { groups.set(code, (groups.get(code) ?? 0) + n); classified += n; }
      else { unclassified += n; unclassifiedCount++; unclassifiedAbsolute += Math.abs(n); }
      lines.push({ invoice_id: id, product_id: item.products_id, eur: n / 100, code, product_hint: hints.get(item.products_id) ?? null });
    }
  }
  for (const id of invoiceAmounts.keys()) if (!seen.has(id)) gaps.push({ invoice_id: id, reason: "ledger_without_invoice" });
  const assigned = [...groups].map(([code,n]) => ({ code, eur: n / 100 })).sort((a,b) => b.eur - a.eur);
  return { status: "review", revenue_eur: revenue, classified_eur: classified / 100,
    unclassified_lines_eur: unclassified / 100, other_journals_eur: other / 100,
    unclassified_line_count: unclassifiedCount, unclassified_absolute_eur: unclassifiedAbsolute / 100,
    other_journal_count: otherCount, other_absolute_eur: otherAbsolute / 100,
    unexplained_eur: (toCents(revenue) - classified - unclassified - other) / 100,
    groups: assigned, comparison: compareActivities(assigned, supplied),
    coverage, line_count: lines.length, lines: lines.slice(0, 200), detail_reads: coverage.detail_reads, product_status: productStatus,
    gap_count: gaps.length, gaps: gaps.slice(0, 100), truncated: lines.length > 200 || gaps.length > 100,
    guidance: "Kontrolli jaotust RIKi vormil. Tänane tootekood ei tõenda Andmesilla ajaloolist liigitust. Nulltulu korral täpsusta, kas tegevus toimus.",
    source: "https://abiinfo.rik.ee/majandusaasta-aruannete-esitamine/5-aruande-koostamine/511-muugitulu-jaotuse-taitmine-ariuhing" };
}
