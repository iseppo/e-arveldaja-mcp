import { decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { isSaleCreditNote, saleInvoiceTypeKey } from "../money.js";
import { totalWithAbsoluteDiscount, type ApiContext } from "../tools/crud/shared.js";
import type { SaleInvoice, SaleInvoiceItem } from "../types/api.js";
import { hasInvoiceNumber, invoiceNumberNotNumeric, INVOICE_NUMBER_REQUIRED, invoiceNumberYearWarnings, nextInvoiceNumbers, type SaleInvoiceNumber } from "./invoice-number.js";
import { INVOICE_TEMPLATE_REQUIRED, resolveInvoiceTemplate, type DefaultInvoiceTemplate } from "./invoice-template.js";

// Rules for creating a sale credit note, live-verified 2026-12-22 (cent drafts; also VAT, a discount and a part of the quantity):
// RIK books only the type "CREDIT-INVOICE" with its original invoice and
// negative lines as a credit note (C 1210 / D revenue). It stores the spelling
// "CREDIT_INVOICE" verbatim and books it as an ordinary sale.
export const SALE_CREDIT_NOTE_TYPE = "CREDIT-INVOICE";

interface Refusal { readonly ok: false; readonly category: string; readonly error: string }
const refuse = (category: string, error: string): Refusal => ({ ok: false, category, error: `${error} Nothing was sent.` });

/** What a reviewed credit note credits; bound into the guided plan. Canonical JSON: no undefined. */
export type SaleCreditNote = {
  sale_invoice_type: typeof SALE_CREDIT_NOTE_TYPE;
  credits_invoice_id: number;
  credits_invoice_number: string | null;
  original_gross_price: number | null;
  currency: string;
  /** Credit notes the original already has: another one may credit the same sale twice. */
  earlier_credit_note_ids: number[];
  net_price: number;
};

const currencyOf = (value: unknown): string => String(value || "EUR").trim().toUpperCase();

/** Lines of a credit note: negative amount, non-negative unit price. A wrong sign is refused, never flipped. */
export function creditNoteLines(items: readonly SaleInvoiceItem[]): Refusal | { readonly ok: true; readonly items: SaleInvoiceItem[]; readonly net_price: number } {
  const problems: string[] = [];
  const lines = items.map((item, index) => {
    const at = `Item ${index + 1}`;
    const price = item.unit_net_price;
    if (!(item.amount < 0)) problems.push(`${at}: amount must be negative (for example -1), got ${item.amount}.`);
    if (typeof price !== "number" || price < 0) problems.push(`${at}: unit_net_price must be given and must not be negative.`);
    const positive = (["discount_amount", "base_total_net_price", "vat_amount"] as const).filter(field => Number(item[field] ?? 0) > 0);
    if (positive.length > 0) problems.push(`${at}: ${positive.join(", ")} must not be positive.`);
    const total = totalWithAbsoluteDiscount(item.amount, price ?? 0, item.discount_amount ?? 0);
    if (item.total_net_price != null && item.total_net_price !== total) {
      problems.push(`${at}: total_net_price ${item.total_net_price} does not match amount and unit_net_price (${total}).`);
    }
    return { ...item, total_net_price: total };
  });
  const net = lines.reduce((sum, item) => sum + Math.round(100 * item.total_net_price), 0) / 100;
  if (problems.length === 0 && !(net < 0)) problems.push("The credit note total must be negative.");
  if (problems.length > 0) {
    return refuse("credit_note_lines_invalid", `The lines of a credit note need a negative amount and a non-negative unit_net_price. ${problems.join(" ")}`);
  }
  return { ok: true, items: lines, net_price: net };
}

function numberFields(header: Readonly<Record<string, unknown>>): SaleInvoiceNumber {
  return { ...(header.number_prefix != null ? { number_prefix: String(header.number_prefix) } : {}), number_suffix: String(header.number_suffix) };
}

/**
 * The type, number and template to send for a new sale invoice and, for a credit note, its checked lines and original.
 * Every create route calls this before its write. `rows` is a fresh list of all sale invoices, read here when needed otherwise.
 */
export async function resolveSaleInvoiceCreate(
  api: ApiContext, header: Readonly<Record<string, unknown>>, items: SaleInvoiceItem[], rows?: readonly SaleInvoice[],
): Promise<Refusal | ResolvedKind & { readonly cl_templates_id: number; readonly filledTemplate?: DefaultInvoiceTemplate }> {
  if (invoiceNumberNotNumeric(header)) {
    return refuse("invoice_number_not_numeric", "e-arveldaja accepts only digits in number_suffix. Put any letters before the number into number_prefix, or leave number_suffix out to get the next free number (a credit note takes the original's number + K).");
  }
  const kind = await resolveTypeAndNumber(api, header, items, rows);
  if (!kind.ok) return kind;
  const template = await resolveInvoiceTemplate(api, header.cl_templates_id);
  if (!template.ok) return refuse(INVOICE_TEMPLATE_REQUIRED, template.error);
  return { ...kind, cl_templates_id: template.id as number, ...(template.filled ? { filledTemplate: template.filled } : {}) };
}

type ResolvedKind = {
  readonly ok: true; readonly sale_invoice_type: string; readonly items: SaleInvoiceItem[]; readonly number: SaleInvoiceNumber;
  /** The caller gave no number: `number` is the next free one. */
  readonly proposed?: { readonly warnings: string[] };
  readonly credit?: SaleCreditNote;
};

async function resolveTypeAndNumber(
  api: ApiContext, header: Readonly<Record<string, unknown>>, items: SaleInvoiceItem[], rows?: readonly SaleInvoice[],
): Promise<Refusal | ResolvedKind> {
  const given = header.sale_invoice_type;
  const originalGiven = header.credit_sale_invoices_id != null && header.credit_sale_invoices_id !== "";
  const omitted = given == null || (typeof given === "string" && given.trim() === "");
  const key = omitted ? (originalGiven ? "CREDIT_INVOICE" : "INVOICE") : typeof given === "string" ? saleInvoiceTypeKey(given) : "";
  if (key !== "INVOICE" && key !== "CREDIT_INVOICE") {
    return refuse("sale_invoice_type_invalid", `sale_invoice_type must be INVOICE or ${SALE_CREDIT_NOTE_TYPE}.`);
  }
  if (key === "INVOICE") {
    if (originalGiven) {
      return refuse("credit_note_type_conflict", `credit_sale_invoices_id is only for a credit note, but sale_invoice_type is INVOICE. For a credit note use sale_invoice_type ${SALE_CREDIT_NOTE_TYPE}; for an ordinary invoice leave out credit_sale_invoices_id.`);
    }
    if (!hasInvoiceNumber(header)) {
      if (!rows) {
        api.saleInvoices.invalidateListCache();
        rows = await api.saleInvoices.listAll();
      }
      const next = await nextInvoiceNumbers(api, rows, header.number_prefix);
      if (!next.ok) return refuse(INVOICE_NUMBER_REQUIRED, next.error);
      const number = { number_prefix: next.number_prefix, number_suffix: next.suffix(0) };
      return { ok: true, sale_invoice_type: "INVOICE", items, number, proposed: { warnings: invoiceNumberYearWarnings(next.number_prefix, header.create_date) } };
    }
    return { ok: true, sale_invoice_type: "INVOICE", items, number: numberFields(header) };
  }
  if (!originalGiven) {
    return refuse("credit_note_original_required", "A credit note must name the invoice it credits: give credit_sale_invoices_id, the ID of the confirmed original sales invoice.");
  }
  const originalId = Number(header.credit_sale_invoices_id);
  if (!Number.isSafeInteger(originalId) || originalId <= 0) {
    return refuse("credit_note_original_invalid", "credit_sale_invoices_id must be the ID of the confirmed original sales invoice.");
  }
  const positiveTotals = Object.keys(header).filter(field => /^(base_)?(net|gross|vat\d+(_exception)?)_price$/.test(field) && Number(header[field]) > 0);
  if (positiveTotals.length > 0) {
    return refuse("credit_note_lines_invalid", `The totals of a credit note are negative, but ${positiveTotals.join(", ")} is positive. Leave the totals out or give them as negative.`);
  }
  const lines = creditNoteLines(items);
  if (!lines.ok) return lines;

  let original: SaleInvoice;
  try {
    api.saleInvoices.invalidateListCache();
    original = await api.saleInvoices.get(originalId);
  } catch {
    return refuse("credit_note_original_unavailable", `Sales invoice ${originalId} (credit_sale_invoices_id) could not be read. Check the ID and try again.`);
  }
  const problems: string[] = [];
  if (original?.id !== originalId || original.is_deleted) problems.push("it does not exist");
  else {
    const { status } = decodeInvoiceStatusCritical(original);
    if (status !== "CONFIRMED") problems.push(`it is not confirmed (status ${status ?? "unknown"})`);
    if (saleInvoiceTypeKey(original.sale_invoice_type) !== "INVOICE" || isSaleCreditNote(original)) problems.push("it is not an ordinary sales invoice");
    if (header.clients_id == null || Number(header.clients_id) !== original.clients_id) problems.push("it belongs to another customer");
    if (currencyOf(header.cl_currencies_id) !== currencyOf(original.cl_currencies_id)) problems.push(`its currency is ${currencyOf(original.cl_currencies_id)}, not ${currencyOf(header.cl_currencies_id)}`);
  }
  if (problems.length > 0) {
    return refuse("credit_note_original_invalid", `Sales invoice ${originalId} cannot be credited: ${problems.join("; ")}. credit_sale_invoices_id must be a confirmed ordinary invoice of the same customer in the same currency.`);
  }
  const numbered = hasInvoiceNumber(header) ? header : original as unknown as Readonly<Record<string, unknown>>;
  if (!hasInvoiceNumber(numbered)) {
    return refuse(INVOICE_NUMBER_REQUIRED, `Sales invoice ${originalId} has no number that the credit note could take. Give number_suffix.`);
  }
  return {
    // RIK stores the original's number + "K" whatever number is sent, but it refuses an empty one.
    ok: true, sale_invoice_type: SALE_CREDIT_NOTE_TYPE, items: lines.items, number: numberFields(numbered),
    credit: {
      sale_invoice_type: SALE_CREDIT_NOTE_TYPE,
      credits_invoice_id: originalId,
      credits_invoice_number: original.number ?? null,
      original_gross_price: original.gross_price ?? null,
      currency: currencyOf(original.cl_currencies_id),
      earlier_credit_note_ids: original.credit_invoices ?? [],
      net_price: lines.net_price,
    },
  };
}

/** Before approval (guided) or in the create answer (direct): the original already has a credit note. */
export function earlierCreditNoteWarnings(credit: SaleCreditNote | undefined): string[] {
  return credit?.earlier_credit_note_ids.length
    ? [`Sales invoice ${credit.credits_invoice_id} already has credit note(s) ${credit.earlier_credit_note_ids.join(", ")}. Check that the same sale is not credited twice.`]
    : [];
}

/** The saved draft must be the reviewed credit note: same type, original and net total. */
export function creditNoteReadbackWarnings(credit: SaleCreditNote | undefined, saved: SaleInvoice | undefined): string[] {
  if (!credit || !saved) return [];
  const differs = [
    ...(saved.sale_invoice_type !== credit.sale_invoice_type ? ["type"] : []),
    ...(saved.credit_sale_invoices_id !== credit.credits_invoice_id ? ["original invoice"] : []),
    ...(saved.net_price !== credit.net_price ? ["net total"] : []),
  ];
  return differs.length > 0
    ? [`The saved credit note reads back with a different ${differs.join(", ")} than requested (net total should be ${credit.net_price.toFixed(2)} ${credit.currency}). Check the draft and do not confirm it before it is right.`]
    : [];
}

/** Why a draft must not be confirmed: RIK would book its stored type as an ordinary sale. */
export function saleTypeConfirmRefusal(invoice: Pick<SaleInvoice, "id" | "sale_invoice_type">): Refusal | undefined {
  return hasWrongSaleInvoiceType(invoice)
    ? { ok: false, category: "credit_note_books_as_sale",
        error: `Draft ${invoice.id} has a type that is neither INVOICE nor ${SALE_CREDIT_NOTE_TYPE} (for example CREDIT_INVOICE). e-arveldaja books it as an ordinary sale, not as a credit note. Nothing was confirmed. Delete the draft and create it again: a credit note with credit_sale_invoices_id (the original invoice) and negative amounts, an ordinary invoice with type INVOICE.` }
    : undefined;
}

/** Any stored type but INVOICE and CREDIT-INVOICE: RIK stores it verbatim and books a sale. Earlier versions accepted any text. */
export function hasWrongSaleInvoiceType(invoice: { sale_invoice_type?: string | null }): boolean {
  return !["", "INVOICE", SALE_CREDIT_NOTE_TYPE].includes(invoice.sale_invoice_type?.trim().toUpperCase() ?? "");
}

/**
 * A draft edit must not turn an invoice into a credit note or back, nor move a credit note to another original,
 * customer or currency. Returns the checked lines when a credit note's items are sent.
 */
export function checkSaleCreditUpdate(
  current: SaleInvoice, data: Readonly<Record<string, unknown>>, items: SaleInvoiceItem[] | undefined,
): Refusal | { readonly ok: true; readonly items?: SaleInvoiceItem[] } {
  const credit = current.sale_invoice_type === SALE_CREDIT_NOTE_TYPE;
  const fixed = ["sale_invoice_type", "credit_sale_invoices_id", ...(credit ? ["clients_id", "cl_currencies_id"] : [])];
  // A missing stored type is an ordinary invoice.
  const stored: Record<string, unknown> = { ...current, sale_invoice_type: current.sale_invoice_type || "INVOICE" };
  const changed = fixed.filter(field => Object.hasOwn(data, field) && String(data[field] ?? "") !== String(stored[field] ?? ""));
  if (changed.length > 0) {
    return refuse("credit_note_fields_immutable", `${changed.join(", ")} cannot be changed on a ${credit ? "credit note" : "sales invoice"} draft. Delete the draft and create it again${credit ? "" : "; a credit note needs credit_sale_invoices_id and negative amounts"}.`);
  }
  if (!items) return { ok: true };
  return credit ? creditNoteLines(items) : { ok: true, items };
}
