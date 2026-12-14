import { wrapUntrustedOcr } from "../mcp-json.js";
import { isStrictDate } from "../strict-date.js";
import type { WiseForeignInvoiceNote, WiseInvoiceFixCandidate } from "./types.js";
import type { WiseInvoiceDecision } from "./invoice-decisions.js";

export function ambiguousInvoiceMessage(fix: WiseInvoiceFixCandidate | WiseInvoiceDecision): string {
  const number = wrapUntrustedOcr(fix.current_object_state.number ?? fix.invoice_number) ?? "";
  const date = fix.current_object_state.create_date;
  const invoiceDate = date && isStrictDate(date) ? `, dated ${date}` : "";
  return `Ambiguous match for invoice ID ${fix.invoice_id} (${number}, ${fix.invoice_gross.toFixed(2)} ${fix.invoice_currency}${invoiceDate}). Payment date ${fix.date}. The payment or invoice has multiple possible matches. Ask the owner to match the payment manually. No correction is proposed.`;
}

export function presentWiseInvoiceDecision(fix: WiseInvoiceDecision): WiseInvoiceFixCandidate {
  const invoice_number = wrapUntrustedOcr(fix.invoice_number) ?? fix.invoice_number;
  if (fix.result === "ambiguous_skipped") {
    const { proposed_correction: _unused, ...candidate } = fix;
    return { ...candidate, invoice_number, proposed_action: ambiguousInvoiceMessage(fix) };
  }
  const number = fix.invoice_number ? `ID ${fix.invoice_id} ${wrapUntrustedOcr(fix.invoice_number)}` : `ID ${fix.invoice_id}`;
  const proposed_action = `Advisory, not applied: legacy EUR booking for invoice ${number}: gross_price ${fix.invoice_gross.toFixed(2)} → ${fix.source_amount_eur.toFixed(2)} EUR (Wise actual settlement, diff ${fix.difference.toFixed(2)}).`;
  return { ...fix, invoice_number, proposed_action };
}

/** The invoice keeps its ECB rate; reconciliation books the exchange difference. */
export function presentWiseForeignInvoiceNote(note: WiseForeignInvoiceNote): WiseForeignInvoiceNote {
  const invoice_number = wrapUntrustedOcr(note.invoice_number) ?? note.invoice_number;
  const number = note.invoice_number ? `ID ${note.invoice_id} ${invoice_number}` : `ID ${note.invoice_id}`;
  const base = note.current_base_gross !== undefined ? ` and its EUR base ${note.current_base_gross.toFixed(2)}` : "";
  return {
    ...note,
    invoice_number,
    message: `Wise payment ${note.wise_id} of ${note.source_amount_eur.toFixed(2)} EUR matches the ${note.invoice_gross.toFixed(2)} ${note.invoice_currency} of purchase invoice ${number}. `
      + `The invoice keeps its ECB rate${base}; nothing on it is changed. Once the row is imported, reconcile_bank_transactions books the difference `
      + "to the EUR paid as exchange difference (rule foreign_amount_exact).",
  };
}
