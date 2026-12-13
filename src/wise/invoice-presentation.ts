import { wrapUntrustedOcr } from "../mcp-json.js";
import type { WiseInvoiceFixCandidate } from "./types.js";
import type { WiseInvoiceDecision } from "./invoice-decisions.js";

/** Prepare a shared display candidate once. Autopilot keeps the original advice even
 * when the full presenter replaces it with the manual-resolution message. */
export function presentWiseInvoiceDecision(fix: WiseInvoiceDecision): WiseInvoiceFixCandidate {
  const invoice_number = wrapUntrustedOcr(fix.invoice_number) ?? fix.invoice_number;
  const number = wrapUntrustedOcr(fix.invoice_number) ?? "";
  const proposed_action = fix.category === "foreign_currency_lock"
    ? `Advisory, not applied: lock invoice ${number} to Wise rate: base_gross_price ${(fix.current_base_gross ?? 0).toFixed(2)} → ${fix.proposed_correction.base_gross_price.toFixed(2)} EUR, currency_rate → ${fix.wise_currency_rate}.`
    : `Advisory, not applied: legacy EUR booking ${number}: gross_price ${fix.invoice_gross.toFixed(2)} → ${fix.source_amount_eur.toFixed(2)} EUR (Wise actual settlement, diff ${fix.difference.toFixed(2)}).`;
  return { ...fix, invoice_number, proposed_action };
}
