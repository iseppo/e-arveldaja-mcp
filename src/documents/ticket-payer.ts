import type { CompactReviewItem, CompactWarning } from "../operation-outcome.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { PlanRecord } from "../plan-store.js";
import { travelTicketOwnerConfirmedNote, TRAVEL_TICKET_CODES, TRAVEL_TICKET_PAYER_UNPROVEN } from "../receipts/company-paid-ticket.js";
import type { OwnerReceiptHold } from "../receipts/owner-booking.js";
import { currentAttachmentState } from "../receipts/already-booked.js";
import {
  findTicketExistingBooking, ticketBookingAdvice, ticketFileAlreadyAttachedSentence, type TicketExistingBookingInput,
} from "../receipts/ticket-existing-booking.js";
import { printedTicketReferences } from "../receipts/ticket-references.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { withPurchaseDocumentLock } from "./purchase-invoice-lock.js";

/** At most this many listed purchase invoices are downloaded to compare their attachment with this file. */
const MAX_TICKET_ATTACHMENT_CHECKS = 3;

/**
 * Only the owner's statement establishes the payer. Search results are for comparison in either case. A listed purchase
 * invoice whose current attachment has this file's exact bytes (a fresh byte comparison, as for ordinary documents)
 * means there is nothing to book: a blocker without the payer question. Nothing else is treated as proof.
 */
export async function assessTicketPayer(
  api: ApiContext,
  input: TicketExistingBookingInput,
  ownerConfirmed: boolean,
  sourceSha256?: string,
): Promise<{ blocker?: CompactReviewItem; warning?: CompactWarning }> {
  const existing = await findTicketExistingBooking(api, input);
  if (sourceSha256) {
    const listed = existing.candidates.filter(candidate => candidate.kind === "purchase_invoice")
      .slice(0, MAX_TICKET_ATTACHMENT_CHECKS);
    for (const candidate of listed) {
      if (await currentAttachmentState(api, candidate.id, sourceSha256) !== "this_file") continue;
      return {
        blocker: {
          item_id: TRAVEL_TICKET_CODES.alreadyAttached, code: TRAVEL_TICKET_CODES.alreadyAttached, severity: "blocker",
          message: `${ticketFileAlreadyAttachedSentence(candidate.id)} There is nothing to book: do not book it or attach it again.`,
        },
      };
    }
  }
  if (ownerConfirmed) {
    const message = `${travelTicketOwnerConfirmedNote()} ${ticketBookingAdvice(existing, "")}`.trim();
    return { warning: { code: TRAVEL_TICKET_CODES.payerConfirmed, message } };
  }
  const ask = "Ask the owner who paid. Only if the company paid and the ticket still needs booking, " +
    "prepare again with the reviewed booking fields and company_paid_ticket_confirmed=true. If the owner paid, review it as an owner expense.";
  return {
    blocker: {
      item_id: TRAVEL_TICKET_CODES.payerUnproven, code: TRAVEL_TICKET_CODES.payerUnproven, severity: "blocker",
      message: `${TRAVEL_TICKET_PAYER_UNPROVEN} ${ticketBookingAdvice(existing, ask)}`,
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

export interface TicketPrintedValues {
  readonly gross?: number;
  readonly currency?: string;
  readonly date?: string;
}

/** Private plan data for a confirmed ticket. Bind the printed fields independently of the reviewed booking. */
export function ticketPayerBinding(text: string | undefined, invoiceNumber: string | undefined, printed: TicketPrintedValues): PlanRecord {
  return {
    travel_ticket: true,
    owner_confirmed: true,
    printed: { ...printed },
    document_references: printedTicketReferences(text, invoiceNumber),
  };
}

/** A missing ticket on either pass, legacy proof or changed reading requires a new review. */
export function ticketPlanDrift(binding: unknown, fresh: PlanRecord | undefined, ownerConfirmed: boolean): string | undefined {
  if (binding === undefined && fresh === undefined) return undefined;
  if (ownerConfirmed && fresh && canonicalPlanJson(binding) === canonicalPlanJson(fresh)) return undefined;
  return "The travel ticket, its printed fields or the owner's confirmation no longer match the reviewed plan. " +
    "Nothing was written. Re-run mode='prepare' and review again.";
}
