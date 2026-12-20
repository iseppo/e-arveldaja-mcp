import type { CompactReviewItem, CompactWarning } from "../operation-outcome.js";
import { readAmountsWithinCents } from "../money-cents.js";
import {
  assessTravelTicketDocument, companyPaidTicketDecision, travelTicketCompanyPaidNote, travelTicketOwnerConfirmedNote, travelTicketPayerReason,
  TRAVEL_TICKET_CODES, TRAVEL_TICKET_NEEDS_PREPARE_MESSAGE, TRAVEL_TICKET_PAYER_UNPROVEN,
  type CompanyPaidTicketDecision, type CompanyPaymentBasis, type CompanyPaymentEvidence, type TravelTicketAssessment,
} from "../receipts/company-paid-ticket.js";
import type { OwnerReceiptHold } from "../receipts/owner-booking.js";
import { withPurchaseDocumentLock } from "./purchase-invoice-lock.js";
import { findTicketExistingBooking, ticketBookingAdvice } from "../receipts/ticket-existing-booking.js";
import { completeReferences, documentTicketReferences } from "../receipts/ticket-references.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Client, PurchaseInvoice, Transaction } from "../types/api.js";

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
  /** How that row proves it, and the complete ticket references it carries (bound into the plan). */
  readonly basis?: CompanyPaymentBasis;
  readonly references?: readonly string[];
  /** Why the payment is not proven (present whenever `evidence` is absent). */
  readonly reason?: string;
}

/** Which writer asks: the guided prepare/create (owner confirmation allowed), the batch, or a document-only writer. */
export type TicketPayerRoute = "guided" | "batch" | "document_only";

/**
 * The one ticket-payer decision for document-backed intake. An ordinary document passes. A ticket passes only when
 * one company bank row proves it on values equal to what it prints (`bank_proven`, with the row and its basis), or,
 * on the guided route alone, when the owner confirmed the company paid it (`owner_confirmed`). Otherwise it is held.
 * Document-only writers (create_purchase_invoice_from_pdf, verified reading) can pass ordinary documents only.
 */
export type TicketPayerDecision =
  | { readonly outcome: "ordinary"; readonly reading: TravelTicketAssessment }
  | { readonly outcome: "held"; readonly reading: TravelTicketAssessment; readonly reason: string; readonly decision?: CompanyPaidTicketDecision }
  | { readonly outcome: "owner_confirmed"; readonly reading: TravelTicketAssessment; readonly reason: string; readonly decision?: CompanyPaidTicketDecision }
  | {
    readonly outcome: "bank_proven"; readonly reading: TravelTicketAssessment; readonly evidence: CompanyPaymentEvidence;
    readonly basis: CompanyPaymentBasis; readonly references: readonly string[];
  };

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

/** The decision on one document (see `TicketPayerDecision`). `fresh` re-reads the bank rows past the cache. */
export async function decideTicketPayer(
  api: Pick<ApiContext, "transactions" | "clients">,
  input: {
    readonly reading: TravelTicketAssessment;
    readonly route: TicketPayerRoute;
    readonly text: string;
    readonly values: TicketPayerValues;
    readonly printed?: TicketPrintedValues;
    readonly ownerConfirmed?: boolean;
    readonly purchaseInvoices: readonly PurchaseInvoice[];
    readonly clients: readonly Client[];
    /** The bank rows in the writer's scope (the batch's account and dates); read from the API when absent. */
    readonly bankTransactions?: readonly Transaction[];
    readonly consumedTransactionIds?: ReadonlySet<number>;
    readonly fresh?: boolean;
  },
): Promise<TicketPayerDecision & { readonly supplier?: Client }> {
  const { reading, values } = input;
  if (!reading.isTicket) return { outcome: "ordinary", reading };
  if (input.route === "document_only") return { outcome: "held", reading, reason: TRAVEL_TICKET_NEEDS_PREPARE_MESSAGE };
  const supplier = values.supplierClientId === undefined ? undefined
    : input.clients.find(client => client.id === values.supplierClientId) ??
      await api.clients.get(values.supplierClientId).catch(() => undefined);
  let decision: CompanyPaidTicketDecision | undefined;
  let reason: string | undefined;
  if (values.gross !== undefined && values.date !== undefined) {
    if (supplier?.id === undefined) {
      decision = { kind: "no_evidence", reason: "supplier_unresolved" };
    } else {
      let bankTransactions = input.bankTransactions;
      if (bankTransactions === undefined) {
        if (input.fresh) api.transactions.invalidateListCache();
        bankTransactions = await api.transactions.listAll().catch(() => undefined);
      }
      if (bankTransactions === undefined) reason = UNREADABLE_BANK;
      else {
        decision = companyPaidTicketDecision({
          supplier, purchaseInvoices: input.purchaseInvoices, bankTransactions,
          consumedTransactionIds: input.consumedTransactionIds ?? new Set(),
          gross: values.gross, currency: values.currency, date: values.date, documentText: input.text,
          ...(values.invoiceNumber ? { invoiceNumber: values.invoiceNumber } : {}),
        });
      }
    }
  }
  const withSupplier = supplier ? { supplier } : {};
  if (decision?.kind === "company_paid") {
    const discrepancy = printedDiscrepancy(values, input.printed);
    if (!discrepancy) {
      return { outcome: "bank_proven", reading, evidence: decision.evidence, basis: decision.basis, references: decision.references, ...withSupplier };
    }
    reason = discrepancy;
  }
  reason ??= travelTicketPayerReason(decision?.kind === "company_paid" ? undefined : decision);
  const withDecision = decision ? { decision } : {};
  if (input.ownerConfirmed && input.route === "guided") return { outcome: "owner_confirmed", reading, reason, ...withDecision, ...withSupplier };
  return { outcome: "held", reading, reason, ...withDecision, ...withSupplier };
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
    readonly fileName: string;
    readonly values: TicketPayerValues;
    readonly printed?: TicketPrintedValues;
    readonly ownerConfirmed: boolean;
    readonly purchaseInvoices: readonly PurchaseInvoice[];
    readonly clients: readonly Client[];
    readonly fresh?: boolean;
  },
): Promise<TicketPayerAssessment> {
  const reading = assessTravelTicketDocument(input.text, input.fileName);
  const decided = await decideTicketPayer(api, { ...input, reading, route: "guided" });
  if (decided.outcome === "ordinary") return {};
  if (decided.outcome === "bank_proven") {
    return {
      evidence: decided.evidence, basis: decided.basis, references: decided.references,
      warning: { code: TRAVEL_TICKET_CODES.companyPayment, message: travelTicketCompanyPaidNote(decided.evidence) },
    };
  }
  const { reason } = decided;
  if (input.fresh) return { reason };
  const { values } = input;
  const existing = await findTicketExistingBooking(api, {
    ...(decided.supplier ? { supplier: decided.supplier } : {}),
    ...(values.invoiceNumber ? { invoiceNumber: values.invoiceNumber } : {}),
    rawText: input.text,
    ...(values.gross !== undefined ? { gross: values.gross } : {}),
    ...(values.currency ? { currency: values.currency } : {}),
    ...(values.date ? { date: values.date } : {}),
    purchaseInvoices: input.purchaseInvoices,
  });
  if (decided.outcome === "owner_confirmed") {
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

/** What a step of a create returns: stop with a result, or go on. */
export type CreateStep<T, C> = { readonly stop: T } | { readonly context: C };

/**
 * The one create boundary for document-backed purchase intake: the existing purchase document lock (FIFO with owner
 * expenses, unchanged for attachments), then in order the owner-expense hold, the caller's read-only preflight
 * (source, plan and page checks), the required ticket decision, and only on its success the write (which keeps its
 * duplicate checks, VAT, upload and readback in their existing order). `cleanup` runs once the preflight succeeded,
 * whatever follows. The FIFO is taken once.
 */
export function withTicketCheckedCreate<T, C>(
  api: ApiContext,
  digest: string,
  steps: {
    readonly ownerHold: (hold: OwnerReceiptHold) => T;
    readonly preflight: () => Promise<CreateStep<T, C>>;
    readonly ticket: (context: C) => Promise<{ readonly stop: T } | { readonly pass: true }>;
    readonly write: (context: C) => Promise<T>;
    readonly cleanup?: (context: C) => Promise<void>;
  },
): Promise<T> {
  return withPurchaseDocumentLock(api, digest, async hold => {
    if (hold) return steps.ownerHold(hold);
    const pre = await steps.preflight();
    if ("stop" in pre) return pre.stop;
    try {
      const ticket = await steps.ticket(pre.context);
      if ("stop" in ticket) return ticket.stop;
      return await steps.write(pre.context);
    } finally {
      await steps.cleanup?.(pre.context);
    }
  });
}

/**
 * The material printed fields of one reading of the ticket: the amount, currency and date it prints and the complete
 * ticket, basket and order numbers (keys) it prints, with the booking number only when printed complete. Bound at
 * review and read again from the fresh parse at create; other OCR text is not part of it.
 */
export interface TicketDocumentReading {
  readonly printed: TicketPrintedValues;
  readonly references: readonly string[];
}

export function ticketDocumentReading(text: string | undefined, invoiceNumber: string | undefined, printed: TicketPrintedValues): TicketDocumentReading {
  const references = [...new Set(completeReferences(documentTicketReferences(text, invoiceNumber)).map(reference => reference.key))].sort();
  return {
    printed: {
      ...(printed.gross !== undefined ? { gross: printed.gross } : {}),
      ...(printed.currency !== undefined ? { currency: printed.currency.trim().toUpperCase() } : {}),
      ...(printed.date !== undefined ? { date: printed.date } : {}),
    },
    references,
  };
}

/**
 * What a guided plan binds for a ticket (private plan payload, tickets only): that it is a ticket, and either the
 * owner's confirmation or the proving row with its basis, the normalized ticket references it carries, and the
 * document reading it was proven on (printed values and printed references). Never raw OCR or bank text.
 */
export function ticketPayerBinding(
  assessment: TicketPayerAssessment,
  document: TicketDocumentReading,
  ownerConfirmed: boolean,
): Record<string, unknown> {
  if (!assessment.evidence) return { travel_ticket: true, owner_confirmed: ownerConfirmed };
  return {
    travel_ticket: true,
    company_payment_transaction_id: assessment.evidence.transaction_id,
    proof_basis: assessment.basis,
    references: [...(assessment.references ?? [])],
    printed: { ...document.printed },
    document_references: [...document.references],
  };
}

const printedKey = (printed: TicketPrintedValues) =>
  JSON.stringify([printed.gross === undefined ? null : Math.round(printed.gross * 100), printed.currency ?? null, printed.date ?? null]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REVIEW_AGAIN = " Nothing was written. Re-run mode='prepare' and review again.";

/**
 * Why the fresh decision at create no longer matches what the plan bound (undefined: it matches). A lost or newly
 * detected ticket, a missing or legacy bank basis, another row, another basis or other references, and (given the
 * fresh reading) another printed amount, currency, date or printed ticket/basket number all need a fresh review before
 * anything is written.
 */
export function ticketPlanDrift(
  binding: Record<string, unknown> | undefined,
  decided: TicketPayerDecision,
  fresh?: TicketDocumentReading,
): string | undefined {
  if (binding === undefined) {
    return decided.outcome === "ordinary" ? undefined
      : "Travel ticket: this document reads as a travel ticket now, but the review did not read it as one, so who paid it was not checked." + REVIEW_AGAIN;
  }
  if (decided.outcome === "ordinary") {
    return "Travel ticket: the review read this document as a travel ticket, but it reads differently now, so who paid it cannot be checked the same way." + REVIEW_AGAIN;
  }
  const bound = typeof binding.company_payment_transaction_id === "number" ? binding.company_payment_transaction_id : undefined;
  if (bound === undefined) return "Travel ticket: the reviewed plan carries no company bank payment proving who paid it." + REVIEW_AGAIN;
  const basis = binding.proof_basis;
  const references = Array.isArray(binding.references) && binding.references.every(entry => typeof entry === "string")
    ? binding.references as string[] : undefined;
  if ((basis !== "ticket_reference" && basis !== "supplier_only") || references === undefined) {
    return "Travel ticket: the reviewed plan does not record how the bank payment proved it (a plan from an earlier version)." + REVIEW_AGAIN;
  }
  if (decided.outcome !== "bank_proven" || decided.evidence.transaction_id !== bound) {
    const now = decided.outcome === "bank_proven" ? `Bank transaction ${decided.evidence.transaction_id} fits it now instead.` : decided.reason;
    return `Travel ticket: bank transaction ${bound}, which proved at review that the company paid it, no longer proves it. ${now}` + REVIEW_AGAIN;
  }
  if (decided.basis !== basis || decided.references.join(",") !== [...references].sort().join(",")) {
    return `Travel ticket: bank transaction ${bound} still fits, but no longer for the same reason (the ticket or basket number it names, ` +
      "or the supplier alone, changed)." + REVIEW_AGAIN;
  }
  if (fresh !== undefined) {
    const boundPrinted = isPlainRecord(binding.printed) ? binding.printed as TicketPrintedValues : undefined;
    const boundReferences = Array.isArray(binding.document_references) && binding.document_references.every(entry => typeof entry === "string")
      ? binding.document_references as string[] : undefined;
    if (boundPrinted === undefined || boundReferences === undefined) {
      return "Travel ticket: the reviewed plan does not record what the ticket printed (a plan from an earlier version)." + REVIEW_AGAIN;
    }
    if (printedKey(boundPrinted) !== printedKey(fresh.printed) || boundReferences.join(",") !== fresh.references.join(",")) {
      return "Travel ticket: the ticket reads differently now (its amount, currency, date or ticket or basket number), " +
        `so bank transaction ${bound} no longer proves what was reviewed.` + REVIEW_AGAIN;
    }
  }
  return undefined;
}
