import { wrapUntrustedOcr } from "../mcp-json.js";
import { isStrictDate } from "../strict-date.js";
import type { WiseInvoiceFixCandidate } from "./types.js";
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
  const proposed_action = fix.category === "foreign_currency_lock"
    ? `Advisory, not applied: lock invoice ${number} to Wise rate: base_gross_price ${fix.current_base_gross?.toFixed(2) ?? "unavailable"} → ${fix.proposed_correction.base_gross_price.toFixed(2)} EUR, currency_rate → ${fix.wise_currency_rate}.`
    : `Advisory, not applied: legacy EUR booking for invoice ${number}: gross_price ${fix.invoice_gross.toFixed(2)} → ${fix.source_amount_eur.toFixed(2)} EUR (Wise actual settlement, diff ${fix.difference.toFixed(2)}).`;
  return { ...fix, invoice_number, proposed_action };
}
