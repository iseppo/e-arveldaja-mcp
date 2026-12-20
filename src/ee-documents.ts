import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { checkBundleRecordIdentity, readBoundedBundleJson, resolveBundleStorePath } from "./accounting-rules.js";
import { cachedCompanyVatStatus, type ResolvedCompanyVatStatus } from "./company-vat-status.js";
import { isValidEeRegistryCode } from "./document-identifiers.js";
import { LIMITED_REGISTRATION_RULE_CODE } from "./estonian-tax-rules.js";
import { log } from "./logger.js";
import { isStrictDate } from "./strict-date.js";
import type { ExtractedReceiptFields } from "./tools/receipt-extraction.js";
import type { CompanyVatInfo } from "./types/api.js";

// Only these review hints can reach a tool. Never interpolate document text,
// the Markdown body or operator-supplied strings into a hint.
const readingNotes = {
  ticket_basket: "Check ticket and basket numbers separately. One bank payment cannot independently prove each ticket.",
  ticket_qr: "Distinguish the QR payload from money. Verify the printed currency and the bank payment.",
  tax_footnote: "Check tax in the totals. A bracketed footnote or the following invoice number can look like an amount.",
  repeated_total: "Check repeated totals against the final invoice. Check for an advance invoice before booking.",
  advance_balance: "Separate the invoice total from advances and the balance still payable.",
  mixed_rates: "Check taxable and untaxed lines separately against the invoice total.",
  sender_block: "Check the sender and the invoice reference on the payment intermediary’s document.",
  gross_column: "Check which column is gross. Net, tax and total can occur together on one line.",
  foreign_currency: "Verify invoice currency, service period and any supplier tax before converting.",
  reverse_charge: "Check the reverse-charge wording and the actual seller’s VAT registration.",
};
const vatNotes = {
  check_input_vat: "Check the printed VAT, business use and deduction restrictions.",
  check_reverse_charge: "Check supplier VAT, service location and reverse charge before considering any input deduction.",
  no_deduction: "No input VAT deduction.",
  check_pkm: "No input VAT deduction. Check supplier tax and registration, service date and PKM coverage in limited_vat.",
  check_registration: `No input VAT deduction. Check whether this service triggers limited registration under ${LIMITED_REGISTRATION_RULE_CODE}.`,
  review: "Review VAT status and treatment for the document date.",
};
const STATUS_NOT_KNOWN_NOTE = "Review: company VAT status not yet known.";

export const documentWords = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const phrases = z.array(z.string().refine(value => documentWords(value).length > 0)).min(1);
const header = z.object({
  registry_code: z.string().regex(/^\d{8}$/).refine(isValidEeRegistryCode).nullable(),
  names: phrases,
  markers: phrases,
  kind: z.enum(["travel_ticket", "service_invoice", "goods_invoice", "subscription_invoice", "utility_invoice"]),
  reading: z.enum(["ticket_basket", "ticket_qr", "tax_footnote", "repeated_total", "advance_balance",
    "mixed_rates", "sender_block", "gross_column", "foreign_currency", "reverse_charge"]),
  vat: z.object({
    full: z.enum(["check_input_vat", "check_reverse_charge", "review"]),
    limited: z.enum(["no_deduction", "check_pkm", "review"]),
    none: z.enum(["no_deduction", "check_registration", "review"]),
  }).strict(),
}).strict();
type Entry = z.infer<typeof header> & { id: string };
type Fields = Pick<ExtractedReceiptFields, "raw_text" | "supplier_reg_code" | "invoice_date" | "total_vat" |
  "supplier_identifier_ambiguous" | "invoice_date_ambiguous" | "non_invoice_heading" | "multiple_documents_in_file">;
type Status = Pick<ResolvedCompanyVatStatus, "status" | "effective_from">;

export interface DocumentKnowledge {
  id: string;
  kind: Entry["kind"];
  reading: Entry["reading"];
  reading_note: string;
  company_vat_status: Status["status"];
  vat: keyof typeof vatNotes;
  vat_note: string;
  advisory_only: true;
}

const unavailableNotes = {
  shipped_entries_invalid: "The shipped document knowledge could not be read, so no layout or VAT guidance is given.",
  company_overrides_invalid: "This company's ee-documents.json could not be read, so it was ignored and the shipped guidance is shown without its changes.",
};

/** Why guidance is missing or incomplete. Booking decisions never depend on it. */
export interface DocumentKnowledgeUnavailable {
  reason: keyof typeof unavailableNotes;
  note: string;
}

const MAX_DOCUMENT_ENTRY_BYTES = 16 * 1024;
const directory = fileURLToPath(new URL("../knowledge/ee-documents/", import.meta.url));

export function loadDocumentEntries(dir = directory): Entry[] {
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid document knowledge directory");
  return readdirSync(dir).filter(name => name.endsWith(".md")).sort().map(name => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(name) || !stat.isFile() || stat.size > MAX_DOCUMENT_ENTRY_BYTES) {
      throw new Error("Invalid document knowledge file");
    }
    const parts = readFileSync(path, "utf8").replace(/\r\n/g, "\n").split(/^---$/m);
    if (parts.length !== 3 || parts[0] !== "" || !parts[2]?.trim()) throw new Error("Expected header and body in " + name);
    return { id: name.slice(0, -3), ...header.parse(JSON.parse(parts[1]!)) };
  });
}

/** A layout match is a reading aid, never supplier resolution. */
export function matchDocument(entries: readonly Entry[], fields: Fields): Entry | undefined {
  if (!fields.raw_text || fields.supplier_identifier_ambiguous || fields.non_invoice_heading) return;
  const text = " " + documentWords(fields.raw_text) + " ";
  const has = (literal: string) => text.includes(" " + documentWords(literal) + " ");
  const matches = entries.filter(entry => entry.names.some(has) && entry.markers.every(has));
  if (matches.length !== 1) return;
  const entry = matches[0]!;
  if (entry.registry_code && fields.supplier_reg_code && entry.registry_code !== fields.supplier_reg_code.trim()) return;
  return entry;
}

const override = z.object({
  connectionIdentity: z.string().trim().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  action: z.enum(["disable", "review_full", "review_limited", "review_none"]),
}).strict();

function companyOverrides() {
  const path = resolveBundleStorePath("ee-documents.json");
  if (!path) return [];
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > MAX_DOCUMENT_ENTRY_BYTES) throw new Error("Invalid document overrides");
  const rules = z.array(override).parse(readBoundedBundleJson(path, "document overrides"));
  return rules.filter(rule => checkBundleRecordIdentity(rule.connectionIdentity, "document overrides").accept);
}

let shipped: Entry[] | undefined;
type Matcher = { match: (fields: Fields) => Entry | undefined; unavailable?: DocumentKnowledgeUnavailable };

function unavailable(reason: DocumentKnowledgeUnavailable["reason"], error: unknown): DocumentKnowledgeUnavailable {
  log("warning", `document_knowledge_unavailable: ${reason}: ${error instanceof Error ? error.message : String(error)}`);
  return { reason, note: unavailableNotes[reason] };
}

// A bad installation or override must never break intake, including
// rendering the result of an already completed write. Each failure is reported.
function currentMatcher(): Matcher {
  let entries: Entry[];
  try {
    entries = shipped ??= loadDocumentEntries();
  } catch (error) {
    return { match: () => undefined, unavailable: unavailable("shipped_entries_invalid", error) };
  }
  let active: z.infer<typeof override>[] = [];
  let overridesUnavailable: DocumentKnowledgeUnavailable | undefined;
  try {
    active = companyOverrides();
  } catch (error) {
    overridesUnavailable = unavailable("company_overrides_invalid", error);
  }
  const match = (fields: Fields) => {
    // Disabling an entry must not turn an ambiguous match into a unique one.
    const entry = matchDocument(entries, fields);
    if (!entry || !active.length) return entry;
    const actions = new Set(active.filter(rule => rule.id === entry.id).map(rule => rule.action));
    if (actions.has("disable")) return;
    const vat = { ...entry.vat };
    if (actions.has("review_full")) vat.full = "review";
    if (actions.has("review_limited")) vat.limited = "review";
    if (actions.has("review_none")) vat.none = "review";
    return { ...entry, vat };
  };
  return { match, ...(overridesUnavailable ? { unavailable: overridesUnavailable } : {}) };
}

function describe(entry: Entry, fields: Fields, { status, effective_from }: Status): DocumentKnowledge {
  const date = fields.invoice_date;
  const uncertain = fields.invoice_date_ambiguous || fields.multiple_documents_in_file ||
    (effective_from !== null && (!isStrictDate(effective_from) || !date || !isStrictDate(date) || date < effective_from));
  let vat: DocumentKnowledge["vat"] = status === "unknown" || uncertain ? "review" : entry.vat[status];
  if (fields.total_vat && (vat === "check_pkm" || vat === "check_reverse_charge")) vat = "review";
  return {
    id: entry.id, kind: entry.kind, reading: entry.reading, reading_note: readingNotes[entry.reading],
    company_vat_status: status, vat, vat_note: status === "unknown" ? STATUS_NOT_KNOWN_NOTE : vatNotes[vat], advisory_only: true,
  };
}

/** Reuse one company snapshot for a batch. No company-specific global cache. */
export function createDocumentInterpreter() {
  const { match, unavailable } = currentMatcher();
  const interpret = (fields: Fields, status: Status): DocumentKnowledge | undefined => {
    const entry = match(fields);
    return entry && describe(entry, fields, status);
  };
  return { interpret, ...(unavailable ? { unavailable } : {}) };
}

/**
 * No side effects: only the stored VAT status (owner decision or an earlier
 * EMTA answer), never a new EMTA lookup or a store write. Without one the
 * VAT advice is `review`.
 */
export async function previewDocumentKnowledge(
  api: { readonly: { getVatInfo(): Promise<CompanyVatInfo> } },
  fields: Fields,
): Promise<{ knowledge?: DocumentKnowledge; unavailable?: DocumentKnowledgeUnavailable }> {
  const { match, unavailable } = currentMatcher();
  const entry = match(fields);
  const tail = unavailable ? { unavailable } : {};
  if (!entry) return tail;
  const status = await api.readonly.getVatInfo().then(info => cachedCompanyVatStatus(info))
    .catch(() => ({ status: "unknown" as const, effective_from: null }));
  return { knowledge: describe(entry, fields, status), ...tail };
}
