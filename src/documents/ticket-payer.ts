import type { CompactReviewItem, CompactWarning } from "../operation-outcome.js";
import { readAmountsWithinCents } from "../money-cents.js";
import {
  companyPaidTicketDecision, travelTicketCompanyPaidNote, travelTicketOwnerConfirmedNote, travelTicketPayerReason,
  TRAVEL_TICKET_CODES, TRAVEL_TICKET_PAYER_UNPROVEN, type CompanyPaidTicketDecision, type CompanyPaymentEvidence,
} from "../receipts/company-paid-ticket.js";
import { findTicketExistingBooking, ticketBookingAdvice } from "../receipts/ticket-existing-booking.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Client, PurchaseInvoice } from "../types/api.js";

/** The values the payer proof runs on: the reviewed booking when there is one, else the extraction. */
export interface TicketPayerValues {
  readonly supplierClientId?: number;
  readonly gross?: number;
  readonly currency?: string;
  readonly date?: string;
  readonly invoiceNumber?: string;
}

/** What the ticket prints, compared with reviewed values before a bank row may prove them. */
export interface TicketPrintedValues {
  readonly gross?: number;
  readonly currency?: string;
  readonly date?: string;
}

export interface TicketPayerAssessment {
  readonly blocker?: CompactReviewItem;
  readonly warning?: CompactWarning;
  /** The one company bank row proving it (bound into the plan; create requires the same row again). */
  readonly evidence?: CompanyPaymentEvidence;
  /** Why the payment is not proven (present whenever `evidence` is absent). */
  readonly reason?: string;
}

const UNREADABLE_BANK = "The company's bank transactions could not be read, so its payment could not be checked.";

/** A reviewed value that differs from what the ticket prints (only values the ticket prints are compared). */
function printedDiscrepancy(values: TicketPayerValues, printed: TicketPrintedValues | undefined): string | undefined {
  if (!printed) return undefined;
  const differs: string[] = [];
  if (printed.gross !== undefined && values.gross !== undefined && !readAmountsWithinCents(printed.gross, values.gross, 0)) {
    differs.push(`amount ${values.gross.toFixed(2)} (the ticket prints ${printed.gross.toFixed(2)})`);
  }
  const currency = (code?: string) => (code ?? "EUR").trim().toUpperCase();
  if (printed.currency !== undefined && currency(printed.currency) !== currency(values.currency)) {
    differs.push(`currency ${currency(values.currency)} (the ticket prints ${currency(printed.currency)})`);
  }
  if (printed.date !== undefined && values.date !== undefined && printed.date !== values.date) {
    differs.push(`date ${values.date} (the ticket prints ${printed.date})`);
  }
  return differs.length > 0
    ? `The reviewed ${differs.join(", ")} differs from the ticket, so a bank payment of the reviewed values does not prove this ticket.`
    : undefined;
}

/**
 * The receipt_batch payer rule on one travel ticket, on the values that will be booked. Proof needs the one company
 * bank row (`companyPaidTicketDecision`) and reviewed values equal to what the ticket prints. Without it the ticket
 * is a blocker unless the owner confirmed the company paid it (then a warning). `fresh` re-reads the bank rows and
 * purchase invoices past the caches (create, under the purchase write lock).
 */
export async function assessTicketPayer(
  api: ApiContext,
  input: {
    readonly text: string;
    readonly values: TicketPayerValues;
    readonly printed?: TicketPrintedValues;
    readonly ownerConfirmed: boolean;
    readonly purchaseInvoices: readonly PurchaseInvoice[];
    readonly clients: readonly Client[];
    readonly fresh?: boolean;
  },
): Promise<TicketPayerAssessment> {
  const { values } = input;
  const supplier = values.supplierClientId === undefined ? undefined
    : input.clients.find(client => client.id === values.supplierClientId) ??
      await api.clients.get(values.supplierClientId).catch(() => undefined);
  let decision: CompanyPaidTicketDecision | undefined;
  let reason: string | undefined;
  if (values.gross !== undefined && values.date !== undefined) {
    if (supplier?.id === undefined) {
      decision = { kind: "no_evidence", reason: "supplier_unresolved" };
    } else {
      if (input.fresh) api.transactions.invalidateListCache();
      const bankTransactions = await api.transactions.listAll().catch(() => undefined);
      if (bankTransactions === undefined) reason = UNREADABLE_BANK;
      else {
        decision = companyPaidTicketDecision({
          supplier, purchaseInvoices: input.purchaseInvoices, bankTransactions, consumedTransactionIds: new Set(),
          gross: values.gross, currency: values.currency, date: values.date, documentText: input.text,
          ...(values.invoiceNumber ? { invoiceNumber: values.invoiceNumber } : {}),
        });
      }
    }
  }
  if (decision?.kind === "company_paid") {
    const discrepancy = printedDiscrepancy(values, input.printed);
    if (!discrepancy) {
      return {
        evidence: decision.evidence,
        warning: { code: TRAVEL_TICKET_CODES.companyPayment, message: travelTicketCompanyPaidNote(decision.evidence) },
      };
    }
    reason = discrepancy;
  }
  reason ??= travelTicketPayerReason(decision?.kind === "company_paid" ? undefined : decision);
  if (input.fresh) return { reason };
  const existing = await findTicketExistingBooking(api, {
    ...(supplier ? { supplier } : {}),
    ...(values.invoiceNumber ? { invoiceNumber: values.invoiceNumber } : {}),
    rawText: input.text,
    ...(values.gross !== undefined ? { gross: values.gross } : {}),
    ...(values.currency ? { currency: values.currency } : {}),
    ...(values.date ? { date: values.date } : {}),
    purchaseInvoices: input.purchaseInvoices,
  });
  if (input.ownerConfirmed) {
    const message = `${travelTicketOwnerConfirmedNote(reason)} ${ticketBookingAdvice(existing, "")}`.trim();
    return { reason, warning: { code: TRAVEL_TICKET_CODES.payerConfirmed, message } };
  }
  const ask = "Book it as the company's purchase only after the owner confirms the company paid it (prepare again with the booking fields and " +
    "company_paid_ticket_confirmed=true); if the owner paid it, book it as an owner expense instead.";
  return {
    reason,
    blocker: {
      item_id: TRAVEL_TICKET_CODES.payerUnproven, code: TRAVEL_TICKET_CODES.payerUnproven, severity: "blocker",
      message: `${TRAVEL_TICKET_PAYER_UNPROVEN} ${reason} ${ticketBookingAdvice(existing, ask)}`,
    },
  };
}
