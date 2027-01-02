import type { PurchaseInvoice, SaleInvoice, Transaction, TransactionDistribution } from "../types/api.js";
import { DUPLICATE_SCAN_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import { bankTransactionDirection, signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { extractCamtDescriptionMetadata, isTrustedCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import { hasCamtMarkerLine, wiseSnapshotMarker } from "../ledger-markers/description-codec.js";
import { orderReferencesFromNotes } from "../order-reference-note.js";
import { invoiceDeletionClear } from "../purchase-invoice-status.js";

export type InvoiceTable = "sale_invoices" | "purchase_invoices";
export interface MaterialInvalid { readonly field: string; readonly reason: string; readonly value_repr: string }
export interface MaterialItem {
  readonly accounts_id: number | null; readonly accounts_dimensions_id: number | null;
  readonly relation_table: string | null; readonly relation_id: number | null;
  readonly amount: number | null; readonly base_amount: number | null;
  readonly currency_rate: number | null; readonly cl_currencies_id: string | null;
  readonly clients_id: number | null; readonly item_number: string | null;
  readonly item_type: string | null; readonly item_date: string | null; readonly item_sum: number | null;
}
export interface BankDirectionProof {
  readonly source: "camt_checksum" | "wise_importer_marker" | "none";
  readonly marker_present: boolean; readonly verified: boolean; readonly poisoned: boolean;
  readonly source_direction: "CRDT" | "DBIT" | "IN" | "OUT" | null;
  readonly bank_reference: string | null; readonly bank_reference_hash: string | null;
  readonly counterparty_iban: string | null; readonly instruction_id: string | null;
  readonly signature: string | null; readonly iban_omitted: boolean; readonly wise_source_id: string | null;
}
export interface BankTransactionMaterialSnapshot {
  readonly contract: "bank_transaction_material_v1";
  readonly id: number | null; readonly date: string | null; readonly type: string | null;
  readonly accounts_id: number | null; readonly accounts_dimensions_id: number | null;
  readonly bank_accounts_id: number | null; readonly clients_id: number | null;
  readonly amount: number | null; readonly base_amount: number | null; readonly currency_rate: number | null;
  readonly cl_currencies_id: string | null; readonly bank_code: string | null; readonly bank_subtype: string | null;
  readonly bank_account_no: string | null; readonly bank_account_name: string | null;
  readonly ref_number: string | null; readonly bank_ref_number: string | null;
  readonly description: string | null; readonly operation_type: string | null;
  readonly status: string | null; readonly is_deleted: boolean;
  readonly items: readonly MaterialItem[];
  readonly trusted_direction: "incoming" | "outgoing" | "unknown";
  readonly direction_proof: BankDirectionProof;
  readonly invalid: readonly MaterialInvalid[];
}
export interface LinkedInvoiceMaterialSnapshot {
  readonly contract: "linked_invoice_material_v1"; readonly table: InvoiceTable; readonly id: number;
  readonly clients_id: number | null; readonly client_name: string | null;
  readonly number: string | null; readonly number_prefix: string | null; readonly number_suffix: string | null;
  readonly bank_ref_number: string | null; readonly bank_account_no: string | null;
  readonly create_date: string | null; readonly journal_date: string | null;
  readonly status: string | null; readonly payment_status: string | null;
  readonly transactions: readonly number[] | null;
  readonly settlements: readonly number[] | null;
  readonly gross_price: number | null; readonly base_gross_price: number | null;
  readonly cl_currencies_id: string | null; readonly currency_rate: number | null;
  readonly ledger_accounts_id: number | null; readonly ledger_accounts_dimensions_id: number | null;
  readonly sale_invoice_type: string | null; readonly credit_sale_invoices_id: number | null;
  readonly credit_invoice_payment_type: string | null; readonly payment_type: string | null;
  readonly paid_in_cash: boolean | null;
  /** Purchases: the sorted distinct canonical order / cart references in the
   * notes (`[]` when none), which the document-reference confirm rule relies
   * on. Sales: null. Always present, so an added reference is a change. */
  readonly order_references: readonly string[] | null;
  readonly invalid: readonly MaterialInvalid[];
}
export type ExpectedLinkedInvoices = Readonly<Partial<Record<`${InvoiceTable}:${number}`, LinkedInvoiceMaterialSnapshot>>>;
export interface BankMaterialTransitions {
  readonly client?: { readonly from: number | null; readonly to: number };
  readonly status?: { readonly from: string; readonly to: string };
  readonly items?: { readonly from: readonly MaterialItem[]; readonly to: readonly MaterialItem[] };
}
export type BankMaterialComparison = { readonly ok: true; readonly snapshot: BankTransactionMaterialSnapshot }
  | { readonly ok: false; readonly changedFields: readonly string[]; readonly reason: string };

// Normalize only known transport decoration. Absent material is compared as
// absent, never as a wildcard or an invented account/currency default.
function normalizer(invalid: MaterialInvalid[]) {
  function bad(field: string, value: unknown, reason: string): null {
    invalid.push({ field, reason, value_repr: typeof value === "number" ? String(value) : typeof value });
    return null;
  }
  function text(value: unknown, field: string): string | null {
    if (value == null) return null;
    return typeof value === "string" ? stripSandboxMarkers(value) : bad(field, value, "wrong_type");
  }
  function number(value: unknown, field: string, id = false): number | null {
    if (value == null) return null;
    if (typeof value !== "number" || !Number.isFinite(value)) return bad(field, value, "nonfinite_or_wrong_type");
    return id && (!Number.isSafeInteger(value) || value <= 0) ? bad(field, value, "invalid_id") : value;
  }
  function currency(value: unknown, field: string): string | null {
    const raw = text(value, field);
    if (raw === null) return null;
    const normalized = raw.trim().toUpperCase();
    return /^[A-Z]{3}$/.test(normalized) ? normalized : bad(field, value, "invalid_currency");
  }
  function date(value: unknown, field: string): string | null {
    const raw = text(value, field);
    if (raw === null) return null;
    const time = /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(raw) ? Date.parse(raw) : NaN;
    if (!Number.isFinite(time)) return bad(field, value, "invalid_date");
    const day = new Date(time).toISOString().slice(0, 10);
    if (raw.length === 10 && raw !== day) return bad(field, value, "invalid_date");
    return day;
  }
  function boolean(value: unknown, field: string): boolean | null {
    if (value == null) return null;
    return typeof value === "boolean" ? value : bad(field, value, "wrong_type");
  }
  return { bad, text, number, currency, date, boolean };
}

export function snapshotBankTransaction(tx: Transaction): BankTransactionMaterialSnapshot {
  const invalid: MaterialInvalid[] = [];
  const n = normalizer(invalid);
  const description = n.text(tx.description, "description");
  const cleanTx = { ...tx, description };
  const marker = extractCamtDescriptionMetadata(description);
  const camtPresent = hasCamtMarkerLine(description);
  const verified = camtPresent && isTrustedCamtDescriptionMetadata(cleanTx, marker);
  if (camtPresent && !verified) n.bad("direction_proof", description, "unverified_camt_marker");
  for (const field of ["amount", "base_amount", "currency_rate"] as const) {
    if (tx[field] != null && (typeof tx[field] !== "number" || !Number.isFinite(tx[field]) || tx[field] <= 0)) n.bad(field, tx[field], "nonpositive_or_invalid");
  }
  const wise = !camtPresent ? wiseSnapshotMarker(description) : undefined;
  const type = n.text(tx.type, "type");
  // A verified marker without `dir=` was signed over the stored type, so that type is its direction.
  const camtDirection = marker.source_direction ?? (type === "D" ? "CRDT" : "DBIT");
  const direction = camtPresent ? !verified ? "unknown" : camtDirection === "CRDT" ? "incoming" : "outgoing"
    : wise ? wise.direction.toUpperCase() === "IN" ? "incoming" : "outgoing"
      : signedBankTransactionDirection(cleanTx) === undefined ? bankTransactionDirection({ type }) : "unknown";
  const items: MaterialItem[] = [];
  if (tx.items != null && !Array.isArray(tx.items)) n.bad("items", tx.items, "wrong_type");
  for (const [index, row] of (Array.isArray(tx.items) ? tx.items : []).entries()) {
    if (row == null || typeof row !== "object") { n.bad(`items.${index}`, row, "wrong_type"); continue; }
    const prefix = `items.${index}.`;
    items.push({
      accounts_id: n.number(row.accounts_id, prefix + "accounts_id", true),
      accounts_dimensions_id: n.number(row.accounts_dimensions_id, prefix + "accounts_dimensions_id", true),
      relation_table: n.text(row.relation_table, prefix + "relation_table"), relation_id: n.number(row.relation_id, prefix + "relation_id", true),
      amount: n.number(row.amount, prefix + "amount"), base_amount: n.number(row.base_amount, prefix + "base_amount"),
      currency_rate: n.number(row.currency_rate, prefix + "currency_rate"), cl_currencies_id: n.currency(row.cl_currencies_id, prefix + "cl_currencies_id"),
      clients_id: n.number(row.clients_id, prefix + "clients_id", true), item_number: n.text(row.item_number, prefix + "item_number"),
      item_type: n.text(row.item_type, prefix + "item_type"), item_date: n.date(row.item_date, prefix + "item_date"), item_sum: n.number(row.item_sum, prefix + "item_sum"),
    });
  }
  items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    contract: "bank_transaction_material_v1", id: n.number(tx.id, "id", true), date: n.date(tx.date, "date"), type,
    accounts_id: n.number(tx.accounts_id, "accounts_id", true), accounts_dimensions_id: n.number(tx.accounts_dimensions_id, "accounts_dimensions_id", true),
    bank_accounts_id: n.number(tx.bank_accounts_id, "bank_accounts_id", true), clients_id: n.number(tx.clients_id, "clients_id", true),
    amount: n.number(tx.amount, "amount"), base_amount: n.number(tx.base_amount, "base_amount"), currency_rate: n.number(tx.currency_rate, "currency_rate"),
    cl_currencies_id: n.currency(tx.cl_currencies_id, "cl_currencies_id"), bank_code: n.text(tx.bank_code, "bank_code"), bank_subtype: n.text(tx.bank_subtype, "bank_subtype"),
    bank_account_no: n.text(tx.bank_account_no, "bank_account_no"), bank_account_name: n.text(tx.bank_account_name, "bank_account_name"),
    ref_number: n.text(tx.ref_number, "ref_number"), bank_ref_number: n.text(tx.bank_ref_number, "bank_ref_number"),
    description, operation_type: n.text(tx.operation_type, "operation_type"), status: n.text(tx.status, "status"), is_deleted: n.boolean(tx.is_deleted, "is_deleted") ?? false,
    items, trusted_direction: direction,
    direction_proof: { source: camtPresent ? "camt_checksum" : wise ? "wise_importer_marker" : "none",
      marker_present: camtPresent || !!wise, verified, poisoned: marker.poisoned === true,
      source_direction: marker.source_direction ?? (wise?.direction.toUpperCase() as "IN" | "OUT" | undefined) ?? null,
      bank_reference: marker.bank_ref_number ?? null, bank_reference_hash: marker.bank_ref_hash ?? null,
      counterparty_iban: marker.bank_account_no ?? null, instruction_id: marker.instruction_id ?? null,
      signature: marker.entry_sig ?? null, iban_omitted: marker.iban_omitted === true, wise_source_id: wise?.sourceId ?? null },
    invalid,
  };
}

export function compareBankTransactionMaterial(approved: BankTransactionMaterialSnapshot, fresh: Transaction, allowed: BankMaterialTransitions = {}): BankMaterialComparison {
  const snapshot = snapshotBankTransaction(fresh);
  const expected = { ...approved };
  if (allowed.client && approved.clients_id === allowed.client.from) expected.clients_id = allowed.client.to;
  if (allowed.status && approved.status === allowed.status.from) expected.status = allowed.status.to;
  if (allowed.items && JSON.stringify(approved.items) === JSON.stringify(allowed.items.from)) expected.items = allowed.items.to;
  const changedFields = (Object.keys(expected) as Array<keyof BankTransactionMaterialSnapshot>)
    .filter(key => JSON.stringify(expected[key]) !== JSON.stringify(snapshot[key]));
  if (approved.invalid.length || snapshot.invalid.length) changedFields.push("invalid");
  return changedFields.length ? { ok: false, changedFields: [...new Set(changedFields)], reason: "transaction_material_changed" } : { ok: true, snapshot };
}

export function snapshotLinkedInvoice(table: InvoiceTable, invoice: SaleInvoice | PurchaseInvoice): LinkedInvoiceMaterialSnapshot {
  const invalid: MaterialInvalid[] = [];
  const n = normalizer(invalid);
  const row = invoice as unknown as Record<string, unknown>;
  const sale = table === "sale_invoices";
  if (!invoiceDeletionClear(invoice)) n.bad("is_deleted", invoice.is_deleted, invoice.is_deleted === true ? "deleted" : "wrong_type");
  function links(field: "transactions" | "settlements"): number[] | null {
    const ids = invoice[field];
    if (ids == null) return null;
    if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
      return n.bad(field, ids, "invalid_links");
    }
    return [...ids].sort((a, b) => a - b);
  }
  return {
    contract: "linked_invoice_material_v1", table, id: n.number(invoice.id, "id", true) ?? 0,
    clients_id: n.number(invoice.clients_id, "clients_id", true), client_name: n.text(invoice.client_name, "client_name"),
    number: n.text(row.number, "number"), number_prefix: n.text(sale ? row.number_prefix : null, "number_prefix"), number_suffix: n.text(sale ? row.number_suffix : null, "number_suffix"),
    bank_ref_number: n.text(invoice.bank_ref_number, "bank_ref_number"), bank_account_no: n.text(sale ? null : row.bank_account_no, "bank_account_no"),
    create_date: n.date(invoice.create_date, "create_date"), journal_date: n.date(invoice.journal_date, "journal_date"),
    status: n.text(invoice.status, "status"), payment_status: n.text(invoice.payment_status, "payment_status"),
    transactions: links("transactions"), settlements: links("settlements"),
    gross_price: n.number(invoice.gross_price, "gross_price"), base_gross_price: n.number(invoice.base_gross_price, "base_gross_price"),
    cl_currencies_id: n.currency(invoice.cl_currencies_id, "cl_currencies_id"), currency_rate: n.number(invoice.currency_rate, "currency_rate"),
    ledger_accounts_id: n.number(row[sale ? "receivable_accounts_id" : "liability_accounts_id"], "ledger_accounts_id", true),
    ledger_accounts_dimensions_id: n.number(row[sale ? "receivable_accounts_dimensions_id" : "liability_accounts_dimensions_id"], "ledger_accounts_dimensions_id", true),
    sale_invoice_type: n.text(sale ? row.sale_invoice_type : null, "sale_invoice_type"), credit_sale_invoices_id: n.number(sale ? row.credit_sale_invoices_id : null, "credit_sale_invoices_id", true),
    credit_invoice_payment_type: n.text(sale ? row.credit_invoice_payment_type : null, "credit_invoice_payment_type"), payment_type: n.text(sale ? null : row.payment_type, "payment_type"),
    paid_in_cash: n.boolean(invoice.paid_in_cash, "paid_in_cash"),
    order_references: sale ? null : [...new Set(orderReferencesFromNotes(n.text(row.notes, "notes")))].sort(),
    invalid,
  };
}

export function changedLinkedInvoiceFields(expected: LinkedInvoiceMaterialSnapshot, fresh: SaleInvoice | PurchaseInvoice): string[] {
  const actual = snapshotLinkedInvoice(expected.table, fresh);
  const fields = (Object.keys(actual) as Array<keyof LinkedInvoiceMaterialSnapshot>).filter(key => JSON.stringify(expected[key]) !== JSON.stringify(actual[key]));
  if (expected.invalid.length || actual.invalid.length || expected.id <= 0) fields.push("invalid");
  return [...new Set(fields)];
}

/** `changed_fields` entry of a row whose stored type contradicts its signed marker (`storedTypeContradictsMarker`). */
export const DIRECTION_TYPE_CONFLICT = "direction_type_conflict";
export const DIRECTION_TYPE_CONFLICT_REASON = "the bank statement marker and the direction stored in e-arveldaja disagree (money in or money out), so it would be booked the wrong way round";
export const DIRECTION_TYPE_CONFLICT_NEXT_ACTION = "Check the row against the bank statement. If the statement direction is right, delete this unconfirmed row with the owner's approval (delete_transaction on the standard or full profile, or in e-arveldaja) and import that statement again, which stores the right direction. Do not reconcile between the two steps: the other side of an own transfer could then be booked twice.";

/** `changed_fields` entry and skip code of a row whose stored type would book the bank side backwards for the invoice (`storedTypeReversesInvoice`). */
export const INVOICE_DIRECTION_CONFLICT = "invoice_direction_conflict";

export function invoiceDirectionConflictText(kind: "sale_invoice" | "purchase_invoice"): { reason: string; nextAction: string } {
  const sale = kind === "sale_invoice";
  const [stored, right] = sale ? ["C", "D"] : ["D", "C"];
  return {
    reason: sale
      ? "the row is stored as money out (type C) but a customer pays a sale invoice with money in, so the bank side would be booked the wrong way round"
      : "the row is stored as money in (type D) but a purchase invoice is paid with money out, so the bank side would be booked the wrong way round",
    nextAction: `Check the row against the bank statement. If the money ${sale ? "came in" : "went out"}, the stored type ${stored} is wrong`
      + `${sale ? " (a row entered without a type, or an incoming row stored by version 0.22.0 of these tools)" : ""}: with the owner's approval delete this unconfirmed row, `
      + `then import that statement again, or create a hand-entered row again with type "${right}" (delete_transaction and create_transaction on the standard or full profile, or both in e-arveldaja). `
      + (sale
        ? "If the money really went out, it does not pay this invoice: a refund to the customer (for a credit note or a double payment) is booked by confirming the row to the receivables account, usually 1210, with the customer as its client."
        : "If the money really came in, it does not pay this invoice: a refund from the supplier (for a credit invoice or a double payment) is booked by confirming the row to the payables account, usually 2310, with the supplier as its client."),
  };
}

/** RIK lists an invoice's payments and credit notes but not what is left open. */
const PARTLY_PAID_SALE_NEXT_ACTION = "e-arveldaja does not report how much of the invoice is still open, so the rest cannot be confirmed against it with these tools, and a new review will not change that. "
  + "Keep the unconfirmed bank row: the owner checks the remaining open balance, links the payment to the invoice in the e-arveldaja web interface and confirms it there. "
  + "Confirming the row to the receivables or payables account instead leaves the invoice partly paid.";

/** The rest of a EUR purchase invoice can be confirmed directly; reviewed and automatic confirms never do it. */
export const PARTLY_SETTLED_NEXT_ACTION = "For a EUR purchase invoice, show the payment to the owner and after approval confirm the row against the invoice with confirm_transaction: "
  + "it works out the open amount from the linked payments and refuses when they do not prove it. If it refuses, and for every other invoice, keep the unconfirmed bank row: "
  + "the owner checks the remaining open balance, links the payment to the invoice in the e-arveldaja web interface and confirms it there. "
  + "Confirming the row to the receivables or payables account instead leaves the invoice partly paid.";

/** Shown after a further payment: what the proven open amount cannot see. */
export const openAmountFromLinksWarning = (): string => "The invoice was already partly paid, and its open amount was worked out from the linked payments only. "
  + "A credit, write-off or payment booked by a manual journal on the payables account is not seen: check the supplier's balance on that account. "
  + `The same bank payment entered twice is looked for only within ${DUPLICATE_SCAN_WINDOW_DAYS} days of this row.`;

/** What to do with a bank row that matches a sale credit note, by the row's stored type: only money out can be a refund. */
export function saleCreditNoteNextAction(type: string | null | undefined): string {
  const refund = "confirm the row to the receivables account, usually 1210, with the customer as its client";
  const received = `find the invoice the customer paid and confirm the row against it; if it pays no open invoice, ${refund}`;
  if (type === "D") return `The row is stored as money in, so it is not a refund of this credit note. Check the bank statement, then ${received}.`;
  if (type === "C") return `The row is stored as money out. If the bank statement shows a refund to the customer, ${refund}.`;
  return `Check the bank statement. For a refund paid to the customer, ${refund}. For money that came in, ${received}.`;
}

/** Why the invoice itself takes no (further) allocation here, with a route that works; undefined = only the amount does not fit. */
export interface InvoiceAllocationBar { readonly reason: string; readonly nextAction: string; readonly journalIds?: readonly number[] }

export function invoiceAllocationBar(invoice: LinkedInvoiceMaterialSnapshot, bankType: string | null): InvoiceAllocationBar | undefined {
  if ((invoice.gross_price ?? 0) < 0) {
    return invoice.table === "sale_invoices"
      ? { reason: "the invoice is a credit note, and a bank row cannot be linked to one here", nextAction: saleCreditNoteNextAction(bankType) }
      : {
        reason: "the invoice is a supplier's credit invoice, and a bank row cannot be linked to one here",
        nextAction: "Keep the unconfirmed bank row: the owner links the refund to the credit invoice in the e-arveldaja web interface and confirms it there. "
          + "Confirming the row to the payables account, usually 2310, with the supplier as its client books the money too, but leaves the credit invoice open.",
      };
  }
  return invoice.payment_status === "PARTIALLY_PAID" || (invoice.payment_status !== "PAID" && (invoice.transactions?.length || invoice.settlements?.length))
    ? { reason: "the invoice already has a payment, a settlement or a credit note", nextAction: invoice.table === "sale_invoices" ? PARTLY_PAID_SALE_NEXT_ACTION : PARTLY_SETTLED_NEXT_ACTION } : undefined;
}

const LINK_IN_WEB = "Keep the unconfirmed bank row: the owner checks the invoice's payments and remaining open balance in the e-arveldaja web interface and links the payment there.";

/** A direct confirm's refusal on a partly paid purchase invoice; `paidCents` is null when the earlier payments are not proven. */
export function partlyPaidBar(invoice: LinkedInvoiceMaterialSnapshot, paidCents: number | null, rows: readonly TransactionDistribution[]): InvoiceAllocationBar {
  if (paidCents === null) {
    return { reason: "the invoice already has a payment, a settlement or a credit note, and its bank rows do not prove how much is still open", nextAction: LINK_IN_WEB };
  }
  const openCents = Math.round((invoice.gross_price ?? 0) * 100) - paidCents;
  const asked = rows.reduce((sum, row) => row.related_table === invoice.table && row.related_id === invoice.id ? sum + Math.round(row.amount * 100) : sum, 0);
  if (asked <= openCents) {
    return {
      reason: "the invoice's EUR totals or currency rate do not agree, or an allocated amount is not a positive number of whole cents",
      nextAction: "Check the invoice's total, EUR total and currency rate in e-arveldaja, and the allocated amounts, before confirming again.",
    };
  }
  const open = (openCents / 100).toFixed(2);
  return {
    reason: `the invoice already has a payment, and only ${open} EUR of it is still open`,
    nextAction: `Check the amount against the bank statement. Allocate at most ${open} EUR to this invoice and the rest of the bank row to what it really paid.`,
  };
}

/** The bank row looks like a payment that is already linked to the invoice. */
export function duplicatePaymentBar(paymentId: number): InvoiceAllocationBar {
  return {
    reason: `it looks like the same bank payment as transaction ${paymentId}, which is already confirmed (same bank reference, or same account and amount within a few days)`,
    nextAction: `Compare both rows with the bank statement. If the payment is there once, show both rows to the owner and delete the unconfirmed duplicate only after the owner approves. If it is there twice, keep the row: the owner links it to the invoice in the e-arveldaja web interface.`,
  };
}

/** Hand-made or other journals already take the payment's amount from the bank account. */
export function duplicatePostingBar(journalIds: readonly number[]): InvoiceAllocationBar {
  const ids = journalIds.join(", ");
  return {
    reason: `${journalIds.length > 1 ? "journals" : "journal"} ${ids} already ${journalIds.length > 1 ? "take" : "takes"} the same amount from the same bank account within a few days`,
    nextAction: `Compare the bank row and the journals with the bank statement and show them to the owner. If it is the same payment, do not confirm the row: it would leave the bank twice. `
      + `Either the journal or the unconfirmed row is the one to keep; remove the other only after the owner approves. If the statement shows separate payments and the owner approves, retry with acknowledged_duplicate_journal_ids: [${ids}].`,
    journalIds,
  };
}

/** Something the open amount of a partly paid invoice depends on could not be read. */
export function unreadableBar(what: string): InvoiceAllocationBar {
  return {
    reason: `${what} could not be read, so the invoice's open amount is not proven`,
    nextAction: `Confirm again later. If it still cannot be read: ${LINK_IN_WEB}`,
  };
}

/** A deterministic refusal BEFORE register; a prior own client write may remain. */
export class TransactionMaterialDriftError extends Error {
  readonly category = "transaction_material_drift";
  readonly register_attempted = false;
  readonly automatic_retry_forbidden = true;
  readonly fresh_preview_required = true;
  readonly mutation_occurred: boolean;
  readonly mutation_may_have_occurred: boolean;
  readonly known_objects: readonly { entity_type: "transaction"; entity_id: number; outcome: "updated" }[];
  readonly client_update: { from: number | null; to: number; outcome: "updated" } | null;
  readonly observed_status?: "PROJECT" | "CONFIRMED" | "VOID" | "UNKNOWN";
  readonly next_action?: string;
  readonly conflicting_journal_ids?: readonly number[];
  constructor(readonly transaction_id: number, readonly changed_fields: readonly string[], readonly invoice_key: `${InvoiceTable}:${number}` | null = null, transition?: { from: number | null; to: number }, observed?: Transaction, bar?: InvoiceAllocationBar) {
    const refusal = changed_fields.includes(DIRECTION_TYPE_CONFLICT) ? { reason: DIRECTION_TYPE_CONFLICT_REASON, nextAction: DIRECTION_TYPE_CONFLICT_NEXT_ACTION }
      : changed_fields.includes(INVOICE_DIRECTION_CONFLICT) ? invoiceDirectionConflictText(invoice_key?.startsWith("sale_invoices:") ? "sale_invoice" : "purchase_invoice")
      : bar !== undefined ? bar
      : changed_fields.includes("open_balance_unproven") ? {
        reason: "the allocation does not fit the invoice's proven open amount",
        nextAction: "The allocation exceeds the proven unpaid amount or the remaining balance is unknown. Check the currency, invoice total, payments and settlements in e-arveldaja before allocating.",
      } : undefined;
    super(refusal
      ? `Transaction ${transaction_id} was not confirmed: ${refusal.reason}.`
      : `Transaction ${transaction_id} material changed before registration; obtain a fresh review.`);
    this.name = "TransactionMaterialDriftError";
    if (refusal) this.next_action = refusal.nextAction;
    if (bar?.journalIds) this.conflicting_journal_ids = bar.journalIds;
    if (changed_fields.includes("negative_distribution_row")) {
      this.next_action = "A negative distribution row next to a purchase or sale invoice is allowed only for the reviewed exchange-difference settlement of a foreign-currency purchase invoice, "
        + "which bank reconciliation books itself (reconcile_bank_transactions, mode dry_run_auto_confirm then execute_auto_confirm, rule foreign_amount_exact; "
        + "transaction_ids limits it to this payment). Otherwise confirm with positive rows only.";
    }
    if (observed) {
      const status = observed.id === transaction_id && !observed.is_deleted ? observed.status : undefined;
      this.observed_status = status === "PROJECT" || status === "CONFIRMED" || status === "VOID" ? status : "UNKNOWN";
    }
    this.mutation_occurred = this.mutation_may_have_occurred = transition !== undefined;
    this.known_objects = transition ? [{ entity_type: "transaction", entity_id: transaction_id, outcome: "updated" }] : [];
    this.client_update = transition ? { ...transition, outcome: "updated" } : null;
  }
}
