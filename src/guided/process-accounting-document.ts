import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SAVE_INPUT_VAT_RULE_HINT } from "../receipts/saved-supplier-rule.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { recommendVision, visionOptions, visionImages, visionPreview, visionFailure, type VisionRequest } from "../vision-review.js";
import { isStrictDate } from "../strict-date.js";
import { INPUT_VAT_TREATMENTS } from "../estonian-tax-rules.js";
import { batch, create as createAnnotation } from "../annotations.js";
import { capUntrustedText, MAX_UNTRUSTED_TEXT_CHARS, toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { type ApiContext, coerceId, jsonObjectArrayInput } from "../tools/crud-tools.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import {
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  fileInputSnapshotRetry,
  type FileInputSnapshot,
  type FileInputSource,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { createAccountingDocumentOperations } from "../documents/operations.js";
import { failureResponsePayload } from "../operation-outcome.js";
import { formatDuplicatePostingWarnings } from "../bank-posting-duplicate-guard.js";
import { formatJournalReferenceWarnings } from "../journal-reference-scan.js";
import { TRAVEL_TICKET_CODES } from "../receipts/company-paid-ticket.js";
import { ticketAdviceListsMatches } from "../receipts/ticket-existing-booking.js";
import type { AccountingDocumentPreview } from "../documents/types.js";
import { textForProfile } from "../tool-profile.js";
import type { Resolution } from "../resolution/types.js";
import type { SupplierRef } from "../resolution/supplier-default-resolution.js";
import type { Elicitor } from "../elicitation.js";
import { documentReadingEnabled } from "../config.js";
import { jsonObjectInput } from "../tools/crud/shared.js";
import { JSON_OUTPUT_FORMAT, PROOF_QUESTIONS, READING_INSTRUCTIONS } from "../document-reading-check.js";
import { createReadingDocumentOperations, type VerifyDocumentResult } from "../documents/reading-operations.js";
import type { BlankLeaderProof } from "../documents/lost-value-ocr.js";
import type { ReadingCard } from "../document-reading-card.js";
import { desandboxText } from "../external-text-renderer.js";
import { einvoiceSupplierSignal, einvoiceSupplierWarning } from "../documents/einvoice-supplier.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";

// GUIDED FAÇADE. `process_accounting_document` unifies the single-document
// purchase-invoice booking flow (extract → validate → resolve supplier → check
// duplicates → suggest booking → create → confirm) behind ONE guided-visible
// tool over the typed AccountingDocumentOperations. It captures the immutable
// source ONCE under the receipt_input operation and threads the snapshot by
// identity. It calls NO MCP handler, never parses an MCP response, and never
// surfaces a delegated granular tool name/args. Untrusted OCR / supplier text is
// OCR-sandbox-wrapped at THIS boundary (F-RESOLVER-FACADE-WRAP); the typed op and
// resolvers stay unwrapped. The compact preview carries NO raw OCR.

const INVOICE_DOCUMENT_MAX_FILE_SIZE = 50 * 1024 * 1024;
const INVOICE_DOCUMENT_EXTENSIONS = [".pdf", ".jpg", ".jpeg", ".png"];

function textResult(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: toMcpJson(payload) }],
  };
}

// F-RESOLVER-FACADE-WRAP: the pure resolver returns a question / choice labels
// embedding supplier text; wrap them HERE, at the façade boundary.
function supplierNeedsInput(resolution: Exclude<Resolution<SupplierRef>, { status: "resolved" }>) {
  if (resolution.status === "ambiguous") {
    return {
      status: "needs_input" as const,
      category: "supplier_resolution_required",
      question: wrapUntrustedOcr(resolution.question),
      choices: resolution.choices.map(choice => ({ id: choice.id, label: wrapUntrustedOcr(choice.label) })),
    };
  }
  return {
    status: "needs_input" as const,
    category: "supplier_resolution_required",
    question: wrapUntrustedOcr(resolution.question),
  };
}

/** The mode='prepare' payload (legacy path). */
export type ProcessAccountingDocumentPreviewPayload = ReturnType<typeof renderPreview>;

// The compact default has no raw OCR. Optional extraction evidence uses the
// same source snapshot, size cap and nonce sandbox as the granular reader.
function renderPreview(preview: AccountingDocumentPreview) {
  const source = preview.sourceText === undefined ? undefined : capUntrustedText(preview.sourceText);
  const fields = preview.extraction.fields as Record<string, unknown>;
  const supplier = preview.supplierResolution.status === "resolved"
    ? {
        status: "resolved" as const,
        client_id: preview.supplierResolution.value.client.id,
        name: wrapUntrustedOcr(preview.supplierResolution.value.client.name ?? undefined),
        match_type: preview.supplierResolution.value.match_type,
      }
    : supplierNeedsInput(preview.supplierResolution);

  const duplicate = preview.duplicate as {
    candidate_duplicate_risk?: boolean;
    candidate_invoice_number_matches?: { count?: number };
    candidate_same_amount_date_matches?: { count?: number };
    candidate_invalidated_matches?: { count?: number };
  };

  const proposedBooking = preview.proposedBooking
    ? {
        supplier_id: preview.proposedBooking.supplier_id,
        tax_notes: preview.proposedBooking.tax_notes,
        dimension_notes: preview.proposedBooking.dimension_notes,
        history_notes: preview.proposedBooking.history_notes.map(note => wrapUntrustedOcr(note)),
        past_invoices: preview.proposedBooking.past_invoices.map(inv => ({
          ...inv,
          items: inv.items?.map(item => ({ ...item, custom_title: wrapUntrustedOcr(item.custom_title ?? undefined) })),
        })),
      }
    : undefined;

  // P0-1: three-state status. An extraction-only preview (no bound booking) is
  // "extracted" — it carries NO plan handle and is NOT create approval; only a
  // prepare that bound the final booking fields is "ready_for_approval".
  const status = supplier.status === "needs_input" || preview.blockers.length > 0
    ? "needs_input"
    : (preview.planHandle !== undefined ? "ready_for_approval" : "extracted");

  // Render the bound canonical booking model for operator review, wrapping the
  // untrusted OCR-origin strings (supplier name, notes, item titles) HERE at
  // the façade boundary (F-RESOLVER-FACADE-WRAP).
  const bp = preview.bookingProjection as Record<string, unknown> | undefined;
  const bookingReview = bp
    ? {
        ...bp,
        ...(typeof bp.supplier_name === "string" ? { supplier_name: wrapUntrustedOcr(bp.supplier_name) } : {}),
        ...(typeof bp.notes === "string" ? { notes: wrapUntrustedOcr(bp.notes) } : {}),
        ...(Array.isArray(bp.items)
          ? {
              items: bp.items.map(item => (item && typeof item === "object"
                ? {
                    ...(item as Record<string, unknown>),
                    ...(typeof (item as Record<string, unknown>).custom_title === "string"
                      ? { custom_title: wrapUntrustedOcr((item as Record<string, unknown>).custom_title as string) }
                      : {}),
                  }
                : item)),
            }
          : {}),
      }
    : undefined;

  return {
    summary: {
      status,
      ...(preview.planHandle !== undefined ? { plan_handle: preview.planHandle } : {}),
      ...(bookingReview !== undefined ? { booking_review: bookingReview } : {}),
      supplier,
      ...(source ? { advanced_detail: {
        raw_text: wrapUntrustedOcr(source.text) ?? "",
        ...(source.truncated ? { raw_text_truncated: true, raw_text_length: source.original_length } : {}),
      } } : {}),
      extraction: {
        source_sha256: preview.extraction.source_sha256,
        page_count: preview.extraction.page_count,
        ...(preview.extraction.min_ocr_confidence !== undefined ? { min_ocr_confidence: preview.extraction.min_ocr_confidence } : {}),
        ...(preview.extraction.partial_ocr_failure ? { partial_ocr_failure: true } : {}),
        confidence_signals: preview.extraction.confidence_signals,
        ...(preview.extraction.document_knowledge ? { document_knowledge: preview.extraction.document_knowledge } : {}),
        ...(preview.extraction.document_knowledge_unavailable
          ? { document_knowledge_unavailable: preview.extraction.document_knowledge_unavailable } : {}),
        supplier_name: wrapUntrustedOcr((fields.supplier_name as string | undefined) ?? undefined),
        description: wrapUntrustedOcr((fields.description as string | undefined) ?? undefined),
        supplier_reg_code: fields.supplier_reg_code,
        supplier_vat_no: fields.supplier_vat_no,
        supplier_iban: fields.supplier_iban,
        invoice_number: fields.invoice_number,
        invoice_date: fields.invoice_date,
        due_date: fields.due_date,
        ref_number: fields.ref_number,
        total_net: fields.total_net,
        total_vat: fields.total_vat,
        total_gross: fields.total_gross,
        currency: fields.currency,
        ...(preview.orderReferenceNote !== undefined ? { order_reference_note: wrapUntrustedOcr(preview.orderReferenceNote) } : {}),
        // Extraction notes (e.g. the business register naming another company
        // for the printed registry code) can carry document or register text:
        // capped and sandbox-wrapped, like every other output site.
        ...(Array.isArray(fields.extraction_notes) && fields.extraction_notes.length > 0
          ? {
              extraction_notes: (fields.extraction_notes as string[]).map(note =>
                wrapUntrustedOcr(capUntrustedText(note, MAX_UNTRUSTED_TEXT_CHARS).text) ?? ""),
            }
          : {}),
        warnings: preview.extraction.warnings,
        // Compact extraction-quality evidence only (no raw OCR text / no
        // raw-text field references). Full text is only on the advanced path.
        extraction_quality: {
          recommended_manual_review: preview.extraction.llm_fallback.recommended,
          confidence: preview.extraction.llm_fallback.confidence,
          missing_required_fields: preview.extraction.llm_fallback.missing_required_fields,
        },
      },
      vat_validation: preview.vatValidation,
      duplicate: {
        candidate_duplicate_risk: Boolean(duplicate.candidate_duplicate_risk),
        candidate_invoice_number_matches: duplicate.candidate_invoice_number_matches?.count ?? 0,
        candidate_same_amount_date_matches: duplicate.candidate_same_amount_date_matches?.count ?? 0,
        candidate_invalidated_matches: duplicate.candidate_invalidated_matches?.count ?? 0,
      },
      ...(proposedBooking ? { proposed_booking: proposedBooking } : {}),
      ...(preview.possibleDuplicatePostings && preview.possibleDuplicatePostings.length > 0
        ? {
            possible_duplicate_postings: preview.possibleDuplicatePostings.map(s => ({
              journal_id: s.journal_id,
              journal_title: wrapUntrustedOcr(s.journal_title) ?? "",
              date: s.date,
              amount: s.amount,
              dimension_id: s.dimension_id,
            })),
          }
        : {}),
      blockers: preview.blockers,
      warnings: preview.warnings,
      next_step: status === "ready_for_approval"
        ? "Review booking_review. One explicit approval can cover draft creation, upload and confirmation. Call mode='create' with plan_handle, the same file, source_sha256 and identical approved booking fields (changes cause plan_drift). Confirm only within approval. Recheck changed effects or new warnings/duplicates with the owner."
        : status === "extracted"
          ? "Extraction only, no approval. item_count counts supplied items, not printed lines. " +
            (source?.truncated ? "Text truncated. Verify the full document before proceeding. "
              : source ? "Check the document text against the extracted values. "
              : "For printed lines or references, repeat prepare with include_source_text=true. ") +
            "For a booking plan, repeat prepare with the file and reviewed supplier_client_id, invoice_number, invoice_date, journal_date, term_days, items, exact totals and payment details."
          : preview.blockers.some(blocker => blocker.code === TRAVEL_TICKET_CODES.alreadyAttached)
            ? "This exact file is already attached to the purchase invoice the blocker names. There is nothing to book: do not book it or attach it again."
          : preview.blockers.some(blocker => blocker.code === TRAVEL_TICKET_CODES.payerUnproven)
            ? "Ask the owner who paid this travel ticket. " +
              (preview.blockers.some(blocker => blocker.code === TRAVEL_TICKET_CODES.payerUnproven && ticketAdviceListsMatches(blocker.message))
                ? "Compare the possible matches before proceeding. " : "") +
              "If the owner confirms the company paid and the ticket still needs booking, repeat mode='prepare' with the reviewed booking fields and company_paid_ticket_confirmed=true. If the owner paid, review it as an owner expense."
          : preview.blockers.some(blocker => blocker.code === "supplier_identifier_ambiguous")
            ? "Resolve the flagged items (supplier/validation) before booking. supplier_identifier_ambiguous: when the operator confirms the supplier is the client whose registry code or VAT number this document prints, call mode='prepare' again with the final booking fields and that client's supplier_client_id — it acknowledges the contested identifier (recorded in booking_review.supplier_identifier_acknowledged). A client matching none of the printed identifiers keeps the blocker."
            : "Resolve the flagged items (supplier/validation) before booking." +
              (preview.supplierResolution.status === "not_found" ? textForProfile(
                " If the supplier is not in e-arveldaja yet, this profile cannot create it: use the e-arveldaja UI or the standard profile, then prepare again.") : ""),
    },
    mutation_occurred: false,
  };
}

interface DocArgs {
  include_source_text?: boolean;
  vision?: VisionRequest;
  mode?: "prepare" | "create" | "confirm" | "read" | "verify";
  document_reading?: unknown;
  proof?: unknown;
  owner_answers?: unknown;
  release_indeterminate?: string;
  item_title?: string;
  file_ref?: string;
  file_path?: string;
  plan_handle?: string;
  source_sha256?: string;
  invoice_id?: number;
  supplier_client_id?: number;
  invoice_number?: string;
  invoice_date?: string;
  journal_date?: string;
  term_days?: number;
  items?: unknown;
  vat_price?: number;
  gross_price?: number;
  liability_accounts_id?: number;
  notes?: string;
  ref_number?: string;
  bank_account_no?: string;
  currency?: string;
  currency_rate?: number;
  base_net_price?: number;
  base_vat_price?: number;
  base_gross_price?: number;
  block_on_duplicate?: boolean;
  allow_duplicate_invoice_number?: boolean;
  company_paid_ticket_confirmed?: boolean;
  acknowledged_duplicate_invoice_ids?: number[];
}

export interface ProcessAccountingDocumentDeps {
  /** Capability-aware elicitor. Absent (tests) ⇒ text needs_input only. */
  elicit?: Elicitor;
  /** P2 D: the verified-draft reading modes; default EARVELDAJA_DOCUMENT_READING. */
  documentReading?: boolean;
  /** Signature-line proof on the packet build (tests); default `blankLeaderLines` on liteparse. */
  blankLeaderProof?: BlankLeaderProof;
}

const LEGACY_DESCRIPTION = "Unified single-document purchase-invoice entry point. Prepare a PDF/JPG/PNG to check supplier, totals and duplicates (include_source_text=true for printed lines and references). Extraction alone never approves creation. Repeat prepare with reviewed booking fields and items for a plan_handle. After explicit approval, create with that handle, source_sha256, the same file and identical booking fields. Confirm with confirm_plan only if approved. Recheck changed effects or new warnings/duplicates with the owner.";

const READING_DESCRIPTION = " Verified reading (you read the document yourself): (a) mode='read' with the file → the text packet, reading instructions and proof questions; (b) mode='verify' with the file, document_reading and proof → the server checks every value against the printed text and returns a review card and, when nothing blocks, the create plan_handle; (c) after the owner's approval, mode='create' with that plan_handle, the same file and owner_answers (one answer per card row) → a DRAFT and a confirm_plan; (d) mode='confirm' with confirm_plan registers the draft only if it is unchanged since create.";

// Booking arguments the reading path never takes: the reading supplies the values,
// and currency conversions are refused (EUR documents only).
const READING_REFUSED_ARGS = [
  "supplier_client_id", "invoice_number", "invoice_date", "vat_price", "gross_price", "currency", "currency_rate",
  "base_net_price", "base_vat_price", "base_gross_price", "bank_account_no", "ref_number", "notes", "allow_duplicate_invoice_number",
  "company_paid_ticket_confirmed",
] as const;

// mode='create' on a verified reading: the booking was bound at verify; a booking argument here is refused.
const READING_CREATE_REFUSED_ARGS = ["items", "journal_date", "term_days", "liability_accounts_id", "block_on_duplicate", "document_reading", "proof", "release_indeterminate"] as const;

// Reading values come from a client reading of untrusted document text: every string is wrapped at this boundary.
function renderReadingValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === "string" && key !== "doc_type" && key !== "currency" && !key.endsWith("_date") ? wrapUntrustedOcr(value) : value]));
}

const wrapText = (value: unknown) => (typeof value === "string" ? wrapUntrustedOcr(value) : value);

// booking_review keys whose strings are server-made codes, dates or digests; every other string in it (supplier
// name, file name, item titles from the supplier's history, number, notes, bank account) is external text, wrapped.
const BOOKING_REVIEW_SAFE_KEYS: ReadonlySet<string> = new Set(["currency", "invoice_date", "journal_date", "source_sha256", "vat_rate_dropdown", "commands"]);
function wrapBookingReview(value: unknown, key?: string): unknown {
  if (key === "decision_notes") {
    const notes = value as NonNullable<VerifyDocumentResult["bookingNotes"]>;
    return {
      tax_notes: notes.tax_notes.map(note => ({ ...note, title: wrapUntrustedOcr(note.title), detail: wrapUntrustedOcr(note.detail) })),
      dimension_notes: notes.dimension_notes.map(note => wrapUntrustedOcr(note)),
      history_notes: notes.history_notes.map(note => wrapUntrustedOcr(note)),
    };
  }
  if (key !== undefined && BOOKING_REVIEW_SAFE_KEYS.has(key)) return value;
  if (typeof value === "string") return wrapUntrustedOcr(value);
  if (Array.isArray(value)) return value.map((entry) => wrapBookingReview(entry));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([entryKey, entry]) => [entryKey, wrapBookingReview(entry, entryKey)]));
  }
  return value;
}

// Card lines, printed tokens and reading strings are document text: every one is wrapped here.
function renderCard(card: ReadingCard) {
  return {
    look_here: {
      gross: { value: card.look_here.gross.value, ...(card.look_here.gross.line !== undefined ? { line: wrapUntrustedOcr(card.look_here.gross.line) } : {}) },
      supplier: {
        client_id: card.look_here.supplier.client_id,
        name: wrapUntrustedOcr(card.look_here.supplier.name),
        ...(card.look_here.supplier.line !== undefined ? { line: wrapUntrustedOcr(card.look_here.supplier.line) } : {}),
      },
    },
    rows: card.rows.map((row) => {
      switch (row.kind) {
        case "question":
          return { ...row, options: row.options.map((option) => ({ ...option, ...(option.value !== undefined ? { value: wrapText(option.value) } : {}) })), ...(row.line !== undefined ? { line: wrapUntrustedOcr(row.line) } : {}) };
        case "buyer_question":
          return { ...row, lines: row.lines.map((line) => wrapUntrustedOcr(line)) };
        case "field_review":
          return { ...row, value: wrapText(row.value), printed_token: wrapUntrustedOcr(row.printed_token), line: wrapUntrustedOcr(row.line) };
        default:
          return row;
      }
    }),
    minor_notes: card.minor_notes,
    answer_format: "owner_answers maps every row id to one answer: a question → {\"choice\": \"<option id>\"} (no default; an option with stop ends the card, nothing is written); a typed row → {\"value\": <the value typed from the PDF>}; a field_review row → {\"confirm\": true} when the PDF shows exactly printed_token, else {\"value\": <typed value>}.",
  };
}

/** mode='read' when the packet is readable. */
export interface ReadToReadPayload {
  status: "ready_to_read";
  source_sha256: string;
  packet_digest: string;
  packet_holds: string[];
  packet: string;
  reading_instructions: string;
  proof_questions: string;
  next_step: string;
  mutation_occurred: false;
}

/** Step 0: the date was lost, so verify shows the booking basis; create books on the typed date and returns the booking. */
export const BOOKING_AFTER_TYPED_DATE_NOTE =
  "The document's date was lost from the text, so the booking is computed when the owner types it. The VAT rate, the journal date and the payment term follow from that date; for a non-VAT company so does the non-VAT form. For a VAT-registered company the VAT account, VAT dimension and VAT article are the ones shown here (from the supplier's template or the items); one shown as null is filled from the purchase-article defaults for the rate in force on the typed date. Create holds when anything shown here differs, and returns the computed booking as booking_computed_at_create; review it before confirm.";

/** Verified reading: the e-invoice advisory goes before the owner's approval of the create. */
const EINVOICE_BEFORE_APPROVAL_STEP = "First show einvoice_supplier.owner_sentence_et to the owner and ask whether this invoice is waiting in the e-arveldaja e-invoice inbox; if it is, do not create it here (accept the e-invoice in the e-arveldaja web UI).";

function renderVerify(result: VerifyDocumentResult) {
  const einvoiceSupplier = einvoiceSupplierSignal(result.einvoiceInvoiceIds);
  return {
    ...(einvoiceSupplier ? { einvoice_supplier: einvoiceSupplier, warnings: [einvoiceSupplierWarning(einvoiceSupplier)] } : {}),
    status: result.status,
    source_sha256: result.sourceSha256,
    packet_digest: result.packetDigest,
    holds: result.holds,
    ...(result.values ? { values: renderReadingValues(result.values as unknown as Record<string, unknown>) } : {}),
    ...(result.supplier ? { supplier: { client_id: result.supplier.clientId, name: wrapUntrustedOcr(result.supplier.name) } } : {}),
    ...(result.booking ? { booking_review: wrapBookingReview({ ...result.booking, ...(result.bookingNotes ? { decision_notes: result.bookingNotes } : {}) } as unknown as Record<string, unknown>) } : {}),
    ...(result.bookingBasis ? {
      booking_after_typed_date: {
        ...(wrapBookingReview({ ...result.bookingBasis, ...(result.bookingNotes ? { decision_notes: result.bookingNotes } : {}) }) as Record<string, unknown>),
        note: BOOKING_AFTER_TYPED_DATE_NOTE,
      },
    } : {}),
    ...(result.payableAccount ? { payable_account: result.payableAccount } : {}),
    ...(result.dimensionChoiceRequired ? { dimension_choice_required: result.dimensionChoiceRequired } : {}),
    ...(result.inputVatChoiceRequired ? { input_vat_choice_required: true } : {}),
    ...(result.bookingItemsRequired ? { booking_items_required: true } : {}),
    ...(result.itemTitleRequired ? { item_title_required: true, ...(result.itemTitleReason ? { item_title_required_reason: result.itemTitleReason } : {}) } : {}),
    ...(result.paymentReferenceNote !== undefined ? { payment_reference_note: result.paymentReferenceNote } : {}),
    ...(result.inputVatNote !== undefined ? { input_vat_note: result.inputVatNote } : {}),
    ...(result.card ? { card: renderCard(result.card) } : {}),
    ...(result.indeterminateMarker ? { indeterminate_marker: result.indeterminateMarker } : {}),
    ...(result.releasedMarker ? { released_marker: result.releasedMarker } : {}),
    ...(result.planHandle ? { plan_handle: result.planHandle } : {}),
    next_step: result.status === "ready"
      ? (einvoiceSupplier ? `${EINVOICE_BEFORE_APPROVAL_STEP} ` : "") + (result.inputVatNote !== undefined ? "Show input_vat_note to the owner. " : "") + "Review all booking_review.decision_notes with the card and exact booking model. Show the payable account (payable_account); when payable_account.departs_from_history is true, name the history account and get the owner's explicit choice before approval. Show look_here and every card row to the operator and ask each question. After explicit approval, call mode='create' with this plan_handle, the same file and owner_answers for every row (an empty object when there are no rows)."
      : result.releasedMarker
        ? "The marker is released. Call mode='verify' again with the same file and objects, without release_indeterminate: the duplicate scans re-run uncached before a plan_handle is issued."
      : result.indeterminateMarker
        ? "An earlier create of a matching document may still complete. Check e-arveldaja: when the invoice is not there, the owner may release the marker by calling mode='verify' again with release_indeterminate set to indeterminate_marker; when it is there, nothing more is needed."
        : result.inputVatChoiceRequired
        ? "The document charges VAT, and its treatment is not settled: the supplier's previous invoice has no VAT deduction and its record does not show whether that bill had VAT, or a saved rule \"-\" (never deduct) cannot decide it (see input_vat_note when present; otherwise the document has no single VAT rate). Ask the owner which is right, then repeat mode='verify' with the same arguments plus full explicit items (accounts, dimensions, VAT settings). " +
          `Deductible: the document's net and VAT rate with the ordinary input-VAT account. Or ${INPUT_VAT_TREATMENTS.not_deductible}: the document's net and VAT rate with the VAT account and dimension equal to the item's cost account and dimension and VAT article 11. ${SAVE_INPUT_VAT_RULE_HINT}.`
        : result.bookingItemsRequired && !result.dimensionChoiceRequired?.length
        ? "This supplier has no booked purchase to copy from: repeat mode='verify' with the same arguments plus full explicit items (accounts, dimensions, VAT settings)."
        : result.bookingItemsRequired
        ? "Review the decision notes and dimension_choice_required, use " + textForProfile("the e-arveldaja UI", "list_account_dimensions or the UI") + " to choose active dimensions on the affected accounts, then repeat mode='verify' with full explicit items (accounts, selected dimensions, VAT settings)."
        : result.itemTitleRequired
        ? "The suggested item title comes from the supplier's previous invoice and carries a date or period, or names goods this document does not print (item_title_required_reason): call mode='verify' again with the same arguments plus item_title, a title for this document (the goods or service and their date or period as this document prints them)."
        : "The verified reading holds on the codes above; nothing can be created on this path. Book the document with mode='prepare' instead.",
    mutation_occurred: false,
  };
}

/** The connected MCP client's name (clientInfo.name) for the reading-path audit (§5.6), when the server knows it. */
function clientNameOf(server: McpServer): { clientName?: string } {
  const name = (server as { server?: { getClientVersion?: () => { name?: string } | undefined } }).server?.getClientVersion?.()?.name;
  return typeof name === "string" ? { clientName: name } : {};
}

export function registerProcessAccountingDocumentTool(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  deps: ProcessAccountingDocumentDeps = {},
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const { elicit } = deps;
  const operations = createAccountingDocumentOperations(api, runtimeSafetyContext);
  const reading = deps.documentReading ?? documentReadingEnabled();
  const visual = visionOptions();
  const readingOperations = reading ? createReadingDocumentOperations(api, runtimeSafetyContext, deps.blankLeaderProof) : undefined;
  const readingShape: Record<string, z.ZodTypeAny> = reading
    ? {
        document_reading: jsonObjectInput.optional().describe("mode='verify': the document_reading JSON object from your reading of the mode='read' packet."),
        proof: jsonObjectInput.optional().describe("mode='verify': the proof JSON object answering the proof questions for your reading."),
        owner_answers: jsonObjectInput.optional().describe("mode='create' with a verified-reading plan_handle: the owner's answer to every card row, keyed by row id (an empty object when the card has no rows)."),
        item_title: z.string().optional().describe("mode='verify': the item title for this document when the server suggests the booking from the supplier's history (the service and its date or period as this document prints them; at most 200 characters, one line). Shown in booking_review for the owner's approval."),
        release_indeterminate: z.string().optional().describe("mode='verify': the owner's explicit release of an indeterminate-create marker (its id), only after checking in e-arveldaja that the earlier create did not book the invoice."),
      }
    : {};

  registerTool(server,
    "process_accounting_document",
    (reading ? LEGACY_DESCRIPTION + READING_DESCRIPTION : LEGACY_DESCRIPTION) + visual.description,
    {
      mode: (reading ? z.enum(["prepare", "create", "confirm", "read", "verify"]) : z.enum(["prepare", "create", "confirm"])).optional().describe("Workflow phase. Defaults to prepare (preview)."),
      file_ref: z.string().optional().describe("Accounting Inbox receipt_input reference instead of file_path."),
      file_path: z.string().optional().describe(`Absolute document path or base64 instead of file_ref. ${INLINE_INPUT_LIMIT_NOTE}`),
      include_source_text: z.boolean().optional().describe("Extraction-only prepare without items. Return capped, untrusted document text for review."),
      plan_handle: z.string().optional().describe("Required single-use handle. Create uses prepare's booking plan (changed fields fail plan_drift). Confirm uses create's confirm_plan."),
      source_sha256: z.string().optional().describe("mode='create': the source_sha256 from the reviewed preview; binds the booking to the reviewed bytes."),
      invoice_id: coerceId.optional().describe("mode='confirm': optional; the confirm_plan handle already names the invoice, and a given id must match it."),
      acknowledged_duplicate_invoice_ids: z.array(z.number().int().positive()).min(1).max(50).optional().describe("mode='confirm' with the plan_handle of a duplicate refusal's confirm_plan only, after the owner compared and answered 'not a duplicate': exactly confirm_plan.acknowledged_duplicate_invoice_ids."),
      supplier_client_id: coerceId.optional().describe("Resolved supplier ID. Overrides resolution during extraction."),
      invoice_number: z.string().optional().describe("Printed invoice number."),
      invoice_date: z.string().optional().describe("Invoice date (YYYY-MM-DD)."),
      journal_date: z.string().optional().describe("Turnover/booking date (YYYY-MM-DD)."),
      term_days: z.number().optional().describe("Payment term in days."),
      items: jsonObjectArrayInput.optional().describe("Prepare with items binds the booking. Include supplier_client_id, invoice_number, invoice_date, journal_date and term_days. Repeat unchanged at create."),
      vat_price: z.number().optional().describe("Booking-binding prepare + mode='create' (a total first given at create is plan_drift): EXACT total VAT from the invoice; never recalculate. Folded VAT or entertainment booked at gross cost (no input-VAT account): 0."),
      gross_price: z.number().optional().describe("Exact printed gross. Never recalculate."),
      liability_accounts_id: z.number().optional().describe("Liability account (default 2310)."),
      notes: z.string().optional().describe("Do NOT use the source document filename."),
      ref_number: z.string().optional().describe("Printed viitenumber (summary.extraction.ref_number)."),
      bank_account_no: z.string().optional().describe("Supplier IBAN (summary.extraction.supplier_iban)."),
      currency: z.string().optional().describe("Currency code (default EUR)."),
      currency_rate: z.number().positive().optional().describe("Required for non-EUR. Invoice-date ECB rate in foreign units per 1 EUR."),
      base_net_price: z.number().optional().describe("Net in EUR."),
      base_vat_price: z.number().optional().describe("VAT in EUR."),
      base_gross_price: z.number().optional().describe("Gross in EUR at currency_rate."),
      block_on_duplicate: z.boolean().optional().describe("Booking-binding prepare + mode='create': refuse creation when the cash outflow looks like an already-booked duplicate (default false: warn only)."),
      allow_duplicate_invoice_number: z.boolean().optional().describe("Booking-binding prepare + mode='create': explicit acknowledgement that the supplier reuses this invoice number (e.g. across years) — an existing live invoice with the same supplier and number becomes a warning instead of a blocker (default false). Bound into the plan; pass the SAME value at create."),
      company_paid_ticket_confirmed: z.boolean().optional().describe("Required for travel tickets. Only after the owner confirms the company paid this ticket, pass true with the reviewed booking at prepare and repeat true at create. Bank text cannot replace confirmation."),
      ...readingShape,
      ...visual.shape,
    },
    { ...createAnnotation, ...batch, openWorldHint: true, title: "Process Accounting Document" },
    async (args: DocArgs) => {
      const mode = args.mode ?? "prepare";
      if (args.include_source_text && (mode !== "prepare" || args.items !== undefined)) {
        return textResult({ error: "include_source_text requires prepare without items.", category: "extraction_only", mutation_occurred: false }, true);
      }
      if (args.vision && (!visual.enabled || mode !== "prepare" ||
          Object.keys(args).some(key => !["vision", "mode", "file_ref", "file_path"].includes(key)))) {
        return visionFailure("vision_preview_only");
      }
      if (args.acknowledged_duplicate_invoice_ids !== undefined && (mode !== "confirm" || readingOperations?.ownsHandle(args.plan_handle))) {
        return textResult({ error: "acknowledged_duplicate_invoice_ids is taken only by mode='confirm' with the confirm_plan a duplicate refusal returned", category: "duplicate_acknowledgement_mismatch", retry: "never", mutation_occurred: false }, true);
      }
      if (args.item_title !== undefined && mode !== "verify") {
        return textResult({ error: "item_title is taken only by mode='verify' on a verified reading", category: "reading_args_refused", retry: "never", mutation_occurred: false }, true);
      }
      for (const [key, value] of [["invoice_date", args.invoice_date], ["journal_date", args.journal_date]] as const) {
        if (value !== undefined && !isStrictDate(value)) {
          return textResult({ error: `${key} must be a real calendar date in canonical YYYY-MM-DD form`, category: "invalid_date", retry: "never", mutation_occurred: false }, true);
        }
      }

      // mode === "confirm": the SEPARATE confirm/link step. It consumes the
      // confirm_plan handle minted by mode='create' and registers the DRAFT
      // invoice — it operates purely on the reviewed invoice id and needs NO
      // document, so it routes BEFORE any source capture / snapshot read.
      if (mode === "confirm" && readingOperations?.ownsHandle(args.plan_handle)) {
        const outcome = await readingOperations.confirm({ planHandle: args.plan_handle!, ...(args.invoice_id !== undefined ? { invoiceId: args.invoice_id } : {}), ...clientNameOf(server) });
        if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
        if (outcome.value.status === "held") {
          return textResult({ status: "held", category: "reading_confirm_held", holds: outcome.value.holds, next_step: "The draft is not registered: review it and the holds in e-arveldaja.", mutation_occurred: false }, true);
        }
        return textResult({
          result: {
            confirmed_invoice_id: outcome.value.confirmedInvoiceId,
            status: "CONFIRMED",
            supplier_name: wrapUntrustedOcr(outcome.value.supplierName),
            total_gross: outcome.value.gross,
            currency: outcome.value.currency,
          },
          note: "Purchase invoice confirmed (registered) into the ledger: the draft was read back unchanged since create, and the duplicate and journal-reference scans were re-run.",
          mutation_occurred: true,
        });
      }

      if (mode === "confirm") {
        const missing: string[] = [];
        if (args.plan_handle === undefined) missing.push("plan_handle");
        if (missing.length > 0) {
          return textResult({ error: `Missing required fields for mode='confirm': ${missing.join(", ")}`, category: "missing_required_fields", retry: "never", mutation_occurred: false }, true);
        }
        const outcome = await operations.confirmDraft({ planHandle: args.plan_handle, invoiceId: args.invoice_id,
          ...(args.acknowledged_duplicate_invoice_ids !== undefined ? { acknowledgedDuplicateInvoiceIds: args.acknowledged_duplicate_invoice_ids } : {}) });
        if (!outcome.ok) {
          return textResult(failureResponsePayload(outcome.error), true);
        }
        // Post-register receipt: echo the supplier + gross read back from the
        // registered invoice so the confirm result names WHO and HOW MUCH, not a bare
        // id. `total_gross` is the invoice-currency face value, labelled by
        // `currency`; `total_gross_eur` is the EUR figure the ledger moved,
        // surfaced only for a non-EUR invoice (for EUR it equals total_gross).
        // Distinct receipt branches (P3 §14.1): only claim what was actually
        // read back, and never surface an amount without its currency label.
        const supplierKnown = outcome.value.echoedSupplierName !== undefined;
        const grossKnown = outcome.value.echoedGross !== undefined && outcome.value.echoedCurrency !== undefined;
        const showEurGross = grossKnown
          && outcome.value.echoedBaseGross !== undefined
          && outcome.value.echoedCurrency !== "EUR";
        const base = "Purchase invoice confirmed (registered) into the ledger.";
        const note = supplierKnown && grossKnown
          ? `${base} The supplier and gross above are the ledger-affecting values read back from the registered invoice; total_gross is in \`currency\`, and total_gross_eur (when shown) is the EUR amount booked.`
          : supplierKnown
            ? `${base} The supplier above is the ledger-affecting value read back from the registered invoice; the gross could not be read back.`
            : grossKnown
              ? `${base} The gross above (labelled by \`currency\`) is the ledger-affecting value read back from the registered invoice; the supplier could not be read back.`
              : base;
        return textResult({
          result: {
            confirmed_invoice_id: outcome.value.confirmedInvoiceId,
            status: outcome.value.status,
            ...(supplierKnown
              ? { supplier_name: wrapUntrustedOcr(outcome.value.echoedSupplierName) }
              : {}),
            ...(grossKnown
              ? { total_gross: outcome.value.echoedGross, currency: outcome.value.echoedCurrency }
              : {}),
            ...(showEurGross ? { total_gross_eur: outcome.value.echoedBaseGross } : {}),
          },
          note,
          mutation_occurred: true,
        });
      }

      const source: FileInputSource = {
        ...(args.file_path !== undefined ? { file_path: args.file_path } : {}),
        ...(args.file_ref !== undefined ? { file_ref: args.file_ref } : {}),
      };

      // CAPTURE ONCE under the receipt_input operation. A receipt_input ref
      // resolves only here; a camt_input/wise_input/bank_input ref cannot, so the
      // op-mismatch guard fires and this rejects without any second read.
      let snapshot: FileInputSnapshot;
      try {
        // On create, an expired inbox file_ref may re-read the path the
        // reviewed plan bound (the create then checks the plan identity).
        const binding = mode === "create" && args.plan_handle !== undefined
          ? runtimeSafetyContext.planStore.boundSourcePath(args.plan_handle, 0)
          : undefined;
        snapshot = await capturePlanBoundFileInputSnapshot(source, binding, {
          runtimeSafetyContext,
          operation: FILE_REFERENCE_OPERATIONS.receipt,
          allowedExtensions: INVOICE_DOCUMENT_EXTENSIONS,
          maxSize: INVOICE_DOCUMENT_MAX_FILE_SIZE,
        });
      } catch (error) {
        if (error instanceof FileInputSnapshotError) {
          return textResult({
            error: error.message,
            category: error.code,
            ...(mode === "create" ? { reason: describeSourceReReadFailure(error.code).reason } : {}),
            retry: fileInputSnapshotRetry(error.code),
            mutation_occurred: false,
          }, true);
        }
        throw error;
      }

      if (args.vision?.action === "images") return visionImages(snapshot, args.vision.source_sha256);
      if (args.vision?.action === "compare" && args.vision.source_sha256 !== snapshot.identity.digest_sha256) {
        return visionFailure("vision_source_changed");
      }
      if (mode === "create" && readingOperations?.ownsHandle(args.plan_handle)) {
        const refused = [...READING_REFUSED_ARGS, ...READING_CREATE_REFUSED_ARGS].filter(key => args[key] !== undefined);
        if (refused.length > 0) {
          return textResult({ error: `mode='create' on a verified reading takes only the file, plan_handle and owner_answers; refused: ${refused.join(", ")}`, category: "reading_args_refused", retry: "never", mutation_occurred: false }, true);
        }
        const outcome = await readingOperations.create({ source, snapshot, planHandle: args.plan_handle!, ownerAnswers: args.owner_answers, ...clientNameOf(server) });
        if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
        if (outcome.value.status === "held") {
          return textResult({
            status: "held", category: "reading_create_held", holds: outcome.value.holds,
            next_step: outcome.value.holds.some((hold) => hold.code === "reading_create_indeterminate")
              ? "Nothing was created now, but an earlier create of a matching document may still complete. Do not book it with mode='prepare'. Check e-arveldaja, then run mode='verify' again; release the marker only after confirming the invoice is absent."
              : "Nothing was created: the final values hold on the codes above. Book the document with mode='prepare' instead, or run mode='verify' again when a hold can change.",
            mutation_occurred: false,
          }, true);
        }
        const created = outcome.value;
        const createdEinvoiceSupplier = einvoiceSupplierSignal(created.einvoiceInvoiceIds, { stage: "draft_created", draftId: created.createdInvoiceId });
        return textResult({
          result: { created_invoice_id: created.createdInvoiceId, document_uploaded: created.documentUploaded, status: "PROJECT" },
          ...(createdEinvoiceSupplier ? { einvoice_supplier: createdEinvoiceSupplier, warnings: [einvoiceSupplierWarning(createdEinvoiceSupplier)] } : {}),
          corrected_fields: created.correctedFields,
          ...(created.readbackMismatch ? { draft_readback_mismatch: created.readbackMismatch } : {}),
          ...(created.bookingComputedAtCreate ? { booking_computed_at_create: wrapBookingReview(created.bookingComputedAtCreate) } : {}),
          note: (createdEinvoiceSupplier ? "Before any confirm, show einvoice_supplier.owner_sentence_et to the owner: if the e-invoice is waiting in the inbox, delete this draft instead of confirming it. " : "") + (created.readbackMismatch
            ? "Purchase invoice created as DRAFT, but the draft read back differs from the approved booking in the fields listed in draft_readback_mismatch, so no confirm handle was issued: review the draft in e-arveldaja."
            : created.confirmPlan
            ? created.bookingComputedAtCreate
              ? "Purchase invoice created as DRAFT from the verified reading and the source document uploaded. The booking was computed from the owner's typed date: show booking_computed_at_create to the owner; only after the owner approves it and confirmation, call mode='confirm' with confirm_plan; confirm registers only if the draft is unchanged."
              : "Purchase invoice created as DRAFT from the verified reading and the source document uploaded. When the owner's approval covers confirmation, call mode='confirm' with confirm_plan; confirm registers only if the draft is unchanged."
            : "Purchase invoice created as DRAFT from the verified reading and the source document uploaded. The draft could not be read back, so no confirm handle was issued: review and confirm it in e-arveldaja."),
          ...(created.confirmPlan ? { confirm_plan: { plan_handle: created.confirmPlan.planHandle, invoice_id: created.confirmPlan.invoiceId } } : {}),
          mutation_occurred: true,
        });
      }

      if ((mode === "prepare" || mode === "create") && readingOperations?.hasPendingMarkerForSource(snapshot.identity.digest_sha256)) {
        return textResult({
          error: "An earlier verified-reading create of this file may still complete, so it is not booked on the prepare path. Check e-arveldaja, then run mode='verify' again; the owner releases the marker only after confirming the invoice is absent.",
          category: "reading_create_indeterminate", retry: "never", mutation_occurred: false,
        }, true);
      }

      if (readingOperations && (mode === "read" || mode === "verify")) {
        if (mode === "read") {
          const outcome = await readingOperations.read({ source, snapshot });
          if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
          const result = outcome.value;
          if (result.packetText === undefined) {
            return textResult({
              status: "blocked",
              source_sha256: result.sourceSha256,
              packet_holds: result.packetHolds,
              next_step: "This document cannot be read on the verified path (see packet_holds). Book it with mode='prepare' instead.",
              mutation_occurred: false,
            });
          }
          const payload: ReadToReadPayload = {
            status: "ready_to_read",
            source_sha256: result.sourceSha256,
            packet_digest: result.packetDigest,
            packet_holds: result.packetHolds,
            packet: wrapUntrustedOcr(result.packetText) ?? "",
            reading_instructions: `${READING_INSTRUCTIONS}\n${JSON_OUTPUT_FORMAT}`,
            proof_questions: `${PROOF_QUESTIONS}\n${JSON_OUTPUT_FORMAT}`,
            next_step: "Read the packet and return document_reading, then answer the proof questions and return proof; call mode='verify' with the same file and both objects.",
            mutation_occurred: false,
          };
          return textResult({ ...payload });
        }
        const refused = READING_REFUSED_ARGS.filter(key => args[key] !== undefined);
        const missing = [args.document_reading === undefined ? "document_reading" : undefined, args.proof === undefined ? "proof" : undefined].filter((key): key is string => key !== undefined);
        if (refused.length > 0) {
          return textResult({ error: `mode='verify' takes its values from document_reading; refused: ${refused.join(", ")}`, category: "reading_args_refused", retry: "never", mutation_occurred: false }, true);
        }
        if (missing.length > 0) {
          return textResult({ error: `Missing required fields for mode='verify': ${missing.join(", ")}`, category: "missing_required_fields", retry: "never", mutation_occurred: false }, true);
        }
        const itemTitle = args.item_title !== undefined ? desandboxText(args.item_title).trim() : undefined;
        if (itemTitle !== undefined) {
          const problem = args.items !== undefined ? "item_title cannot be combined with items (caller items carry their own titles)"
            : itemTitle.length === 0 || itemTitle.length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(itemTitle) ? "item_title must be one line of 1 to 200 characters"
            : undefined;
          if (problem) return textResult({ error: problem, category: "reading_args_refused", retry: "never", mutation_occurred: false }, true);
        }
        const outcome = await readingOperations.verify({
          source,
          snapshot,
          reading: args.document_reading,
          proof: args.proof,
          ...(args.release_indeterminate !== undefined ? { releaseIndeterminate: args.release_indeterminate } : {}),
          booking: {
            ...(args.items !== undefined ? { items: args.items } : {}),
            ...(args.liability_accounts_id !== undefined ? { liabilityAccountsId: args.liability_accounts_id } : {}),
            ...(args.journal_date !== undefined ? { journalDate: args.journal_date } : {}),
            ...(args.term_days !== undefined ? { termDays: args.term_days } : {}),
            ...(itemTitle !== undefined ? { itemTitle } : {}),
          },
        });
        if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
        return textResult(renderVerify(outcome.value));
      }

      if (mode === "prepare") {
        // P0-1: presence of `items` switches prepare into booking-binding mode —
        // the FINAL reviewed booking fields are required as a set, the server
        // computes the canonical effective write model, and the returned
        // plan_handle binds it. Without `items` this is an extraction-only
        // preview: NO create plan handle is issued.
        let booking;
        if (args.items !== undefined) {
          const missingBooking: string[] = [];
          if (args.supplier_client_id === undefined) missingBooking.push("supplier_client_id");
          if (args.invoice_number === undefined) missingBooking.push("invoice_number");
          if (args.invoice_date === undefined) missingBooking.push("invoice_date");
          if (args.journal_date === undefined) missingBooking.push("journal_date");
          if (args.term_days === undefined) missingBooking.push("term_days");
          if (missingBooking.length > 0) {
            return textResult({ error: `Missing required booking fields for mode='prepare' with items: ${missingBooking.join(", ")}`, category: "missing_required_fields", retry: "never", mutation_occurred: false }, true);
          }
          booking = {
            supplierClientId: args.supplier_client_id!,
            invoiceNumber: args.invoice_number!,
            invoiceDate: args.invoice_date!,
            journalDate: args.journal_date!,
            termDays: args.term_days!,
            items: args.items,
            ...(args.vat_price !== undefined ? { vatPrice: args.vat_price } : {}),
            ...(args.gross_price !== undefined ? { grossPrice: args.gross_price } : {}),
            ...(args.liability_accounts_id !== undefined ? { liabilityAccountsId: args.liability_accounts_id } : {}),
            ...(args.notes !== undefined ? { notes: args.notes } : {}),
            ...(args.ref_number !== undefined ? { refNumber: args.ref_number } : {}),
            ...(args.bank_account_no !== undefined ? { bankAccountNo: args.bank_account_no } : {}),
            ...(args.currency !== undefined ? { currency: args.currency } : {}),
            ...(args.currency_rate !== undefined ? { currencyRate: args.currency_rate } : {}),
            ...(args.base_net_price !== undefined ? { baseNetPrice: args.base_net_price } : {}),
            ...(args.base_vat_price !== undefined ? { baseVatPrice: args.base_vat_price } : {}),
            ...(args.base_gross_price !== undefined ? { baseGrossPrice: args.base_gross_price } : {}),
            ...(args.block_on_duplicate !== undefined ? { blockOnDuplicate: args.block_on_duplicate } : {}),
            ...(args.allow_duplicate_invoice_number !== undefined ? { allowDuplicateInvoiceNumber: args.allow_duplicate_invoice_number } : {}),
            ...(args.company_paid_ticket_confirmed !== undefined ? { companyPaidTicketConfirmed: args.company_paid_ticket_confirmed } : {}),
          };
        }
        const outcome = await operations.prepare({
          source,
          snapshot,
          includeSourceText: args.include_source_text,
          ...(args.supplier_client_id !== undefined ? { overrides: { supplier_client_id: args.supplier_client_id } } : {}),
          ...(booking !== undefined ? { booking } : {}),
        });
        if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
        if (args.vision) {
          const extraction = outcome.value.extraction;
          if (extraction.confidence_signals.page_coverage_incomplete) return visionFailure("vision_incomplete_document");
          return visionPreview(args.vision, extraction.source_sha256, extraction.page_count, { ...extraction.fields },
            recommendVision(extraction.image_source === true, extraction.confidence_signals));
        }

        // Capability-aware supplier elicitation: when the supplier is ambiguous
        // and no override was supplied, offer the bounded choice as a form. On an
        // answer, RE-RUN prepare with the chosen supplier_client_id override (the
        // answer is never trusted straight into a booking); on an unsupported
        // client, fall through to the existing compact needs_input preview. No
        // secret is ever elicited, and no supplier default is persisted.
        let preview = outcome.value;
        const supplierResolution = preview.supplierResolution;
        // Only offer a form when the resolver produced BOUNDED choices. Supplier
        // resolution currently surfaces `ambiguous` as an empty-choice "resolve
        // manually" conflict (or `not_found`) — nothing to pick from — so this is
        // dormant for suppliers and falls through to the existing needs_input
        // question. It engages if/when a resolver offers concrete candidates.
        if (
          elicit &&
          args.supplier_client_id === undefined &&
          supplierResolution.status === "ambiguous" &&
          supplierResolution.choices.length > 0
        ) {
          const choices = supplierResolution.choices;
          const elicited = await elicit({
            message: "Which supplier is this invoice from?",
            fields: {
              supplier_client_id: {
                type: "enum",
                title: "Supplier",
                choices: choices.map(choice => ({ const: choice.id, title: wrapUntrustedOcr(choice.label) ?? choice.id })),
              },
            },
            required: ["supplier_client_id"],
            needsInput: supplierNeedsInput(supplierResolution),
          });
          if (elicited.kind === "answered") {
            const chosenRaw = elicited.content.supplier_client_id;
            const chosen = typeof chosenRaw === "string" || typeof chosenRaw === "number" ? Number(chosenRaw) : NaN;
            if (Number.isInteger(chosen) && choices.some(c => c.id === String(chosen))) {
              const reRun = await operations.prepare({ source, snapshot, includeSourceText: args.include_source_text, overrides: { supplier_client_id: chosen } });
              if (reRun.ok) preview = reRun.value;
            }
          }
          // declined / unsupported ⇒ keep the original preview (its needs_input
          // question is the text fallback).
        }

        const rendered = renderPreview(preview);
        return textResult(rendered.summary.status === "needs_input"
          ? { status: "needs_input", ...rendered }
          : rendered);
      }

      // mode === "create"
      const missing: string[] = [];
      if (args.supplier_client_id === undefined) missing.push("supplier_client_id");
      if (args.invoice_number === undefined) missing.push("invoice_number");
      if (args.invoice_date === undefined) missing.push("invoice_date");
      if (args.journal_date === undefined) missing.push("journal_date");
      if (args.term_days === undefined) missing.push("term_days");
      if (args.items === undefined) missing.push("items");
      if (args.source_sha256 === undefined) missing.push("source_sha256");
      if (args.plan_handle === undefined) missing.push("plan_handle");
      if (missing.length > 0) {
        return textResult({ error: `Missing required fields for mode='create': ${missing.join(", ")}`, category: "missing_required_fields", retry: "never", mutation_occurred: false }, true);
      }

      const outcome = await operations.create({
        source,
        snapshot,
        planHandle: args.plan_handle,
        sourceSha256: args.source_sha256!,
        supplierClientId: args.supplier_client_id!,
        invoiceNumber: args.invoice_number!,
        invoiceDate: args.invoice_date!,
        journalDate: args.journal_date!,
        termDays: args.term_days!,
        items: args.items,
        vatPrice: args.vat_price,
        grossPrice: args.gross_price,
        liabilityAccountsId: args.liability_accounts_id,
        notes: args.notes,
        refNumber: args.ref_number,
        bankAccountNo: args.bank_account_no,
        currency: args.currency,
        currencyRate: args.currency_rate,
        baseNetPrice: args.base_net_price,
        baseVatPrice: args.base_vat_price,
        baseGrossPrice: args.base_gross_price,
        blockOnDuplicate: args.block_on_duplicate,
        allowDuplicateInvoiceNumber: args.allow_duplicate_invoice_number,
        companyPaidTicketConfirmed: args.company_paid_ticket_confirmed,
      });
      if (!outcome.ok) {
        // Was a hardcoded allow-list of ONE code. invoice_creation_failed and
        // invoice_id_missing are equally post-mutation — both are raised only
        // after the purchase invoice exists — so a failed totals PATCH left a
        // live draft while this branch reported that nothing was written. The
        // operation layer now states it, and carries the invoice id with it.
        return textResult(failureResponsePayload(outcome.error), true);
      }
      const execution = outcome.value;
      // F-RESOLVER-FACADE-WRAP: format the STRUCTURED duplicate scan into
      // warning lines HERE, wrapping each untrusted journal title with
      // wrapUntrustedOcr — the op carries only unwrapped domain data. Mirrors
      // create_purchase_invoice_from_pdf: skipped_no_eur_amount keeps its own
      // safe note (scan_available stays true there, so the formatter would emit
      // no line for it).
      const warnings = execution.duplicateScan.skipped_no_eur_amount
        ? [execution.duplicateScan.scan_note ?? "Duplicate scan skipped: no EUR-equivalent gross amount available."]
        : formatDuplicatePostingWarnings(execution.duplicateScan, execution.duplicateCandidate, t => wrapUntrustedOcr(t) ?? "");
      if (execution.travelTicket && execution.journalReferenceScan.hits.length > 0) {
        for (const hit of execution.journalReferenceScan.hits) {
          const entry = hit.purchase_invoice_id !== undefined ? `purchase invoice ${hit.purchase_invoice_id}` : `journal ${hit.journal_id}`;
          warnings.push(`Possible match by reference. Compare ${entry} with this ticket before confirming the draft.`);
        }
      } else {
        warnings.push(...formatJournalReferenceWarnings(execution.journalReferenceScan));
      }
      const referencingJournalIds = execution.journalReferenceScan.hits.map(hit => hit.journal_id);
      const einvoiceSupplier = einvoiceSupplierSignal(execution.einvoiceInvoiceIds, { stage: "draft_created", draftId: execution.createdInvoiceId });
      if (einvoiceSupplier) warnings.unshift(einvoiceSupplierWarning(einvoiceSupplier));
      return textResult({
        result: {
          created_invoice_id: execution.createdInvoiceId,
          document_uploaded: execution.documentUploaded,
          status: execution.result.status,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(execution.possibleDuplicatePostings && execution.possibleDuplicatePostings.length > 0
          ? {
              possible_duplicate_postings: execution.possibleDuplicatePostings.map(s => ({
                journal_id: s.journal_id,
                journal_title: wrapUntrustedOcr(s.journal_title) ?? "",
                date: s.date,
                amount: s.amount,
                dimension_id: s.dimension_id,
              })),
            }
          : {}),
        ...(referencingJournalIds.length > 0 ? { referencing_journal_ids: referencingJournalIds } : {}),
        ...(einvoiceSupplier ? { einvoice_supplier: einvoiceSupplier } : {}),
        ...(execution.duplicateInvoiceAcknowledged
          ? {
              duplicate_invoice_number_acknowledged: {
                existing_invoice_ids: execution.duplicateInvoiceAcknowledged.existingInvoiceIds,
                note: execution.duplicateInvoiceAcknowledged.kind === "amount_date_other_number"
                  ? "Created despite a live invoice with the same supplier, gross and nearby date under another number (allow_duplicate_invoice_number=true)."
                  : "Created despite a live invoice with the same supplier and number (allow_duplicate_invoice_number=true).",
              },
            }
          : {}),
        note: execution.confirmPlan
          ? "Purchase invoice created as DRAFT and the source document uploaded. The approval that covered create also covers registration if both were explicitly approved. Call mode='confirm' with confirm_plan.plan_handle only in that scope. If draft_review differs or new warnings or duplicate signals appear (referencing_journal_ids, possible_duplicate_postings), show them and ask first."
          : "Purchase invoice created and the source document uploaded, but no confirm authority was issued. Stop at this invoice id: do not create it again or retry automatically. Report the retained draft and the reason (draft_readback_mismatch / draft_readback_unavailable); it needs a fresh review before anyone confirms it in e-arveldaja.",
        ...(execution.readbackMismatch ? { draft_readback_mismatch: execution.readbackMismatch } : {}),
        ...(execution.draftReadbackUnavailable ? { draft_readback_unavailable: true } : {}),
        ...(execution.confirmPlan ? { draft_review: wrapBookingReview(execution.result) } : {}),
        ...(execution.confirmPlan
          ? { confirm_plan: { plan_handle: execution.confirmPlan.planHandle, invoice_id: execution.confirmPlan.invoiceId } }
          : {}),
        mutation_occurred: true,
      });
    },
  );
}
