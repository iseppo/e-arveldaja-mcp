import { normalizeCompanyName } from "../company-name.js";
import { documentWords, loadDocumentEntries } from "../ee-documents.js";
import { isPayerlessTravelTicket, type ReceiptClassification } from "../tools/receipt-extraction.js";
import { assessTravelTicketWording } from "../travel-ticket-wording.js";
import type { Client } from "../types/api.js";
export { labelledTicketIdentifiers } from "./ticket-references.js";

const nameWords = (text?: string | null) => normalizeCompanyName(text, { stripNonAlphanumeric: true }).split(" ").filter(Boolean);

/**
 * `text` carries the supplier's first two name words in order, legal form removed (a card row reads
 * "Lux Express 2612…" for "AS Lux Express Estonia"; a one-word name needs at least 4 letters).
 */
export function textNamesSupplier(text: string | null | undefined, supplier: Pick<Client, "name">): boolean {
  const key = nameWords(supplier.name).slice(0, 2);
  if (key.length === 0 || key.join(" ").length < 4) return false;
  const words = nameWords(text);
  return words.some((_, start) => key.every((word, offset) => words[start + offset] === word));
}

let ticketMarkerSets: string[][] | undefined;
/** The shipped knowledge's travel-ticket marker sets (an unreadable knowledge base adds none; the generic words stay). */
function knowledgeTicketMarkers(): string[][] {
  if (ticketMarkerSets) return ticketMarkerSets;
  try {
    ticketMarkerSets = loadDocumentEntries().filter(entry => entry.kind === "travel_ticket")
      .map(entry => entry.markers.map(marker => " " + documentWords(marker) + " "));
  } catch {
    ticketMarkerSets = [];
  }
  return ticketMarkerSets;
}

/** Every writer uses the same recognition. Shipped layouts and the payerless classifier may add a hold. */
export function isTravelTicketDocument(text: string | undefined, fileName: string): boolean {
  const wording = assessTravelTicketWording(text ?? "");
  if (wording.outcome !== "ordinary") return true;
  const words = " " + documentWords(text ?? "") + " ";
  if (words.includes(" sõidupilet ") ||
      (words.includes(" pileti nr ") && (words.includes(" reisi kokkuvõte ") || words.includes(" ostukorvi nr ")))) return true;
  if (knowledgeTicketMarkers().some(markers => markers.length > 0 && markers.every(phrase => words.includes(phrase)))) return true;
  return wording.reason === "no_ticket_wording" && isPayerlessTravelTicket(text ?? fileName, fileName);
}

/** Batch classification fallback for tickets without explicit payment or invoice wording. */
export function travelTicketPayerCheck(
  classification: ReceiptClassification,
  text: string | undefined,
  fileName: string,
): "payerless" | "invoice" | "other" | undefined {
  if ((classification === "owner_paid_expense_reimbursement" || classification === "unclassifiable") &&
    isPayerlessTravelTicket(text ?? fileName, fileName)) return "payerless";
  if (!isTravelTicketDocument(text, fileName)) return undefined;
  return classification === "purchase_invoice" ? "invoice" : "other";
}

export const TRAVEL_TICKET_CODES = {
  payerUnproven: "travel_ticket_payer_unproven",
  payerConfirmed: "travel_ticket_payer_confirmed",
  needsPrepare: "travel_ticket_needs_prepare",
  alreadyAttached: "travel_ticket_already_attached",
} as const;

export const TRAVEL_TICKET_PAYER_UNPROVEN = "Travel ticket: no proof yet of who paid it.";

export const TRAVEL_TICKET_PDF_REFUSAL_MESSAGE =
  "Travel ticket: nothing was written. Compare possible bookings and ask the owner who paid. " +
  "Only if the owner confirms the company paid and the ticket still needs booking, use create_purchase_invoice with attach_document " +
  "(or, where process_accounting_document is available, mode='prepare' with company_paid_ticket_confirmed=true). " +
  "If the owner paid, review it as an owner expense.";

export const TRAVEL_TICKET_NEEDS_PREPARE_MESSAGE =
  "Travel ticket: nothing was written. Compare possible bookings and ask the owner who paid. " +
  "If the owner confirms the company paid and the ticket still needs booking, use process_accounting_document " +
  "mode='prepare' without document reading and pass company_paid_ticket_confirmed=true at prepare and create. " +
  "If the owner paid, review it as an owner expense.";

export function travelTicketOwnerConfirmedNote(): string {
  return "Travel ticket: the owner confirmed the company paid it (company_paid_ticket_confirmed=true).";
}
