import { saleInvoiceNumber } from "../banking/reconciliation/document-reference.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { SaleInvoice } from "../types/api.js";

export const INVOICE_NUMBER_REQUIRED = "invoice_number_required";

export interface SaleInvoiceNumber { readonly number_prefix?: string; readonly number_suffix: string }

/** RIK refuses a sale invoice without number_suffix (409, live 2026-12-22): it does not number invoices itself. */
export function hasInvoiceNumber(header: { readonly number_suffix?: unknown }): boolean {
  return String(header.number_suffix ?? "").trim() !== "";
}

/** RIK refuses a number_suffix that is not numeric ("Invoice number (...) must be numeric!", 409, live 2027-01-02). */
export function invoiceNumberNotNumeric(header: { readonly number_suffix?: unknown }): boolean {
  return hasInvoiceNumber(header) && !/^\d+$/.test(String(header.number_suffix).trim());
}

type NumberRow = Pick<SaleInvoice, "number"> & { readonly number_prefix?: string | null; readonly number_suffix?: string | null };

/** Numeric suffixes in use with exactly this prefix, drafts and VOID included. "31K" (a credit note) is not one. */
function usedSuffixes(rows: readonly NumberRow[], prefix: string): string[] {
  return rows.filter(row => (row.number_prefix ?? "") === prefix && /^\d+$/.test(row.number_suffix ?? "")).map(row => row.number_suffix!);
}

/** Someone else took this proposed number, or a later one of the same prefix, since it was proposed. */
export function invoiceNumberPassed(rows: readonly NumberRow[], number: SaleInvoiceNumber): boolean {
  const prefix = number.number_prefix ?? "";
  return rows.some(row => row.number === saleInvoiceNumber(number)) ||
    usedSuffixes(rows, prefix).some(suffix => BigInt(suffix) >= BigInt(number.number_suffix));
}

export type NextInvoiceNumbers =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly number_prefix: string; readonly suffix: (offset: number) => string };

const SUPPLY = "Give number_suffix (and number_prefix).";

/**
 * The next free numbers after the highest used one; gaps are never filled. `rows` must be a fresh list of all
 * sale invoices. The prefix is the given one, else that of the one active default invoice series.
 */
export async function nextInvoiceNumbers(api: ApiContext, rows: readonly NumberRow[], givenPrefix?: unknown): Promise<NextInvoiceNumbers> {
  const series = await api.readonly.getInvoiceSeries({ fresh: true });
  const given = typeof givenPrefix === "string" && givenPrefix.trim() !== "" ? givenPrefix : undefined;
  const defaults = series.filter(row => row.is_active && row.is_default);
  if (given === undefined && defaults.length !== 1) {
    return { ok: false, error: `No invoice number could be proposed: e-arveldaja has ${defaults.length === 0 ? "no" : "more than one"} active default invoice series. ${SUPPLY}` };
  }
  const prefix = given ?? defaults[0]!.number_prefix ?? "";
  // The highest value; of equal values the one with more zeros in front.
  const highest = usedSuffixes(rows, prefix).reduce<string | undefined>((best, suffix) =>
    best === undefined || BigInt(suffix) > BigInt(best) || (BigInt(suffix) === BigInt(best) && suffix.length > best.length) ? suffix : best, undefined);
  const matching = series.filter(row => (row.number_prefix ?? "") === prefix);
  const start = given === undefined ? defaults[0]!.number_start_value : (matching.find(row => row.is_active) ?? matching[0])?.number_start_value;
  if (highest === undefined && !(Number.isSafeInteger(start) && start! >= 0)) {
    return { ok: false, error: `No invoice number could be proposed: no invoice and no invoice series has the number prefix "${prefix}". ${SUPPLY}` };
  }
  const first = highest === undefined ? BigInt(start!) : BigInt(highest) + 1n;
  const width = highest?.startsWith("0") ? highest.length : 0;
  const suffix = (offset: number) => String(first + BigInt(offset)).padStart(width, "0");
  if (rows.some(row => row.number === prefix + suffix(0))) {
    return { ok: false, error: `No invoice number could be proposed: the next number ${prefix}${suffix(0)} is already used. ${SUPPLY}` };
  }
  return { ok: true, number_prefix: prefix, suffix };
}

/** A proposed number from a series of another year (prefix "2025_" on a 2026 invoice). */
export function invoiceNumberYearWarnings(prefix: string, createDate: unknown): string[] {
  const years: readonly string[] = prefix.match(/(?<!\d)20\d{2}(?!\d)/g) ?? [];
  const year = String(createDate ?? "").slice(0, 4);
  return years.length > 0 && !years.includes(year)
    ? [`The proposed number has the prefix ${prefix}, but the invoice date is in ${year}: the default invoice series is for another year. Set the right default invoice series in e-arveldaja or give the number.`]
    : [];
}

/** The saved invoice must carry the number that was sent. A credit note gets its own (original's number + K). */
export function invoiceNumberReadbackWarnings(
  sent: { readonly number: SaleInvoiceNumber; readonly credit?: unknown }, saved: SaleInvoice | undefined,
): string[] {
  const number = saleInvoiceNumber(sent.number);
  return !sent.credit && saved?.number && saved.number !== number
    ? [`The invoice reads back with the number ${saved.number}, not ${number}. Check the number before confirming.`]
    : [];
}
