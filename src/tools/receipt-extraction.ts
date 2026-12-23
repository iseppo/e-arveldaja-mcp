import { basename, extname } from "path";
import {
  adjudicateTextAmounts, AMOUNT_TRIO_TOLERANCE, explicitAmountConflictsOf, MAX_RECEIPT_FALLBACK_AMOUNT, vatAboveAnyRateShare,
  type AmountField, type AmountProvenanceMetadata, type ExplicitAmountSnapshot, type ExtractedAmountsWithMetadata,
  type FieldProvenance, type ReceiptAmountCandidate, type TextAmountCandidates,
} from "../receipts/amount-adjudication.js";
export type { ExtractedAmountsWithMetadata, FieldProvenance } from "../receipts/amount-adjudication.js";
import { buildKeywordSuggestion } from "../receipts/booking-keywords.js";
import { dayDiff } from "../receipts/term-days.js";
import { normalizeCompanyName as normalizeCompanyNameShared, sameCompanyIdentity } from "../company-name.js";
import { decimalFraction, roundMoney } from "../money.js";
import { readAmountsWithinCents, toCents } from "../money-cents.js";
import {
  type LayoutTextItem,
  type MarkerPosition,
  type RejectedCandidate,
  BUYER_MARKER_RE,
  REG_CODE_LABEL_RE,
  VAT_LABEL_RE,
  buildIdentifierMarkers,
  classifyByPosition,
  extractIban,
  extractIdentifiers,
  extractReferenceNumber,
  extractRegistryCode,
  extractVatNumber,
  isLabelShapedSupplierMarker,
  isValidEeVatNumber,
  isValidIban,
  normalizeVatValue,
} from "../document-identifiers.js";
import { hasConfidentInvoiceNumber } from "../invoice-extraction-fallback.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import { isStrictDate } from "../strict-date.js";
import { assessTravelTicketWording, LABEL_VALUE_SEPARATOR, TICKET_NUMBER_LABEL, TICKET_VALUE_TOKEN } from "../travel-ticket-wording.js";
import { vatRatesInForceOn } from "../estonian-tax-rules.js";
import type { Account, PurchaseInvoiceItem, Transaction } from "../types/api.js";
import { normalizeVatRate } from "./purchase-vat-defaults.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { deductedInputVatOn, pastInputVat, type PastInputVat } from "../input-vat-history.js";
import { COLUMN_MARK, LEADER_RUN_RE, lineCells, lostValueLeaders } from "../document-reading-tokens.js";

// ---------------------------------------------------------------------------
// Regex constants
// ---------------------------------------------------------------------------

const WEEKDAY_PREFIX_SOURCE =
  String.raw`(?:(?:esmaspäev|teisipäev|kolmapäev|neljapäev|reede|laupäev|pühapäev|monday|tuesday|wednesday|thursday|friday|saturday|sunday),\s*)?`;
const TEXTUAL_MONTH_SOURCE = String.raw`[A-Za-zÀ-ž]{3,12}`;
// English ordinal days ("March 20th, 2026", "20th March 2026") are read as the plain day.
const ORDINAL_SUFFIX_SOURCE = String.raw`(?:st|nd|rd|th)?`;
const DATE_VALUE_SOURCE =
  String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}` + ORDINAL_SUFFIX_SOURCE + String.raw`\.?\s+` +
  TEXTUAL_MONTH_SOURCE +
  String.raw`\s+\d{4}|` +
  TEXTUAL_MONTH_SOURCE +
  String.raw`\s+\d{1,2}` + ORDINAL_SUFFIX_SOURCE + String.raw`,?\s+\d{4})`;

// "kokku" must not match "kokkuvõte" (summary / billing-period heading).
// "Brutosumma", "Arve summa", "Tasumiseks" and "Tasumisele kuulub" label the
// gross on Estonian e-invoices; without them the gross came from a fallback
// pick (an address number, a year).
const RECEIPT_TOTAL_LABEL_RE =/(tasuda|maksta|kokku(?!võt)|kogusumma|\btotal\b|grand total|summa kokku|summa eurodes\s*\(km-ga\)|summa\s*\(km-ga\)|maksmisele kuulub|to pay|payable|amount due|\bbruto(?:summa)?\b|arve summa|tasumiseks|tasumisele kuulub)/i;
const RECEIPT_VAT_LABEL_RE = /(käibemaks|km\b|vat\b|tax\b)/i;
// Net (pre-VAT) total labels. A net-labelled line is never a gross candidate,
// even when it also carries a TOTAL word ("Kokku km-ta 50,00", "Total excl. VAT").
const RECEIPT_NET_LABEL_RE = /(neto|subtotal|vahesumma|km-ta\b|\(km-ta\)|ilma\s+(?:km|käibemaks)|käibemaksuta|without\s+(?:vat|tax)|excl(?:\.|uding)?\s*(?:vat|tax)|\bex\.?\s+vat\b|total\s+net|net\s+total)/i;
const RECEIPT_REFERENCE_LINE_RE =
  /\b(reg\.?\s*(?:nr|kood|code)|registrikood|registry code|kmkr|vat\s*(?:nr|number|no\.?)|tax\s*id|iban|viitenumber|viitenr|reference|ref\.?\s*(?:nr|number))\b/i;
const RECEIPT_COMPONENT_LABEL_RE = /(shipping|transport|delivery|postage|service fee|vahesumma|subtotal|handling)/i;
// A dual-display (DCC) card slip prints the purchase in the merchant's currency
// AND its conversion into the cardholder's currency ("Cardholder amount EUR
// 90.00"). The company is the cardholder, so that converted figure is what the
// bank charged and is a valid gross — but only together with ITS OWN currency.
// The defect (F-GROSSPICKER) is the mispairing: the document currency comes
// from the merchant line (USD), so letting the cardholder figure win the gross
// pick books "90 USD". Label vocabulary is deliberately narrow: a bare
// "cardholder" also heads "CARDHOLDER COPY" / "CARDHOLDER RECEIPT", and
// "charged" / "billed in" / "converted" also label genuine totals or the
// original amount.
const RECEIPT_CARDHOLDER_AMOUNT_LABEL_RE =
  /\b(?:card\s?holder\s+(?:amount|currency|total|billing)|kaardiomaniku\s+summa)\b/i;
// Remaining-balance labels: a zero there says the invoice is settled, not that
// the invoice total is zero.
const BALANCE_LABEL_RE = /\b(?:jäänud\s+tasuda|jääb\s+tasuda|tasumisele\s+kuulub|maksmisele\s+kuulub|balance\s+due|amount\s+due|payable\s+amount)\b/i;
// A monetary value with two decimals ("0,00", "1 234.56", "-11,94"). Not a
// percentage, and not a slice of a date, an IBAN or a longer digit run.
const MONEY_TOKEN_RE = /(?<![\p{L}\d.,])-?\d{1,3}(?:[  .]?\d{3})*[.,]\d{2}(?![\d%]|[.,]\d|\s*%)/gu;
// "from" / "vendor" / "issuer" count only with a colon ("From: Acme Ltd"): the
// label is also stripped from every supplier candidate, so a bare word would
// cut the head off a real name ("Vendor Systems Ltd"). "From:" followed by an
// e-mail address or "<…>" is an e-mail header (a forwarded or printed mail),
// not the supplier, so it is not a label.
const SUPPLIER_LABEL_RE =
  /^(?:saatja nimi|müüja|seller|supplier|teenuse\s*pakkuja|arve esitaja|makse saaja|vedaja\/teenuse pakkuja|sold\s+by|from(?=\s*:[^@<>\n]*$)|(?:vendor|issuer)(?=\s*:))\b[:\s-]*/i;
const BUYER_SECTION_RE = /\b(bill to|invoice to|arve saaja|saaja|vastuvõtja|receiver|klient|client)\b/i;
const BUYER_OR_RECIPIENT_SECTION_RE = /\b(recipient|buyer|ostja|bill to|invoice to|arve saaja|saaja|vastuvõtja|receiver|klient|client)\b/i;
const PURE_BUYER_LABEL_RE = /^(?:recipient|buyer|ostja|bill to|invoice to|arve saaja|saaja|vastuvõtja|receiver|klient|client)[:\s]*$/i;
const SUPPLIER_METADATA_RE =
  /\b(?:telefon|phone|e-?post|email|kodulehekülg|website|web|iban|swift|reg\.?\s*(?:nr|code)|registrikood|kmkr|vat(?:\s*(?:nr|number|no\.?))?|tax id|payment method|makseviis|kuupäev|date|due date|maksetähtaeg)\b[:]?/i;
const SUPPLIER_INVALID_LINE_RE =
  /\b(arve|invoice|receipt|kviitung|tšekk|tsekk|summa|kokku|total|date|kuupäev|due|tasuda|maksta|toode|teenus|qty|kogus|hind|amount|subtotal|shipping|transport|käibemaks|vat|tax)\b/i;
// Currency detection runs over lines that already contain numeric amounts
// (see detectReceiptCurrency), so symbol-only patterns like `$`, `£`, and
// `€` are safe — they won't fire on prose. The dollar pattern requires
// digit adjacency (`$40` or `40 $`) and a negative lookbehind/lookahead so
// it doesn't swallow `CA$`, `AU$`, `S$`, etc. — those have their own
// patterns and must be tried first. Without these symbol patterns,
// Estonian USD invoices like "40,00 $" silently default to EUR (#16).
const RECEIPT_CURRENCY_PATTERNS = [
  // Non-USD dollar variants first — required so the bare-`$` USD pattern
  // below doesn't capture `CA$99` etc. and label them as USD.
  { code: "CAD", pattern: /\bCAD\b|(?<![A-Z])CA\$|(?<![A-Z])C\$/i },
  { code: "AUD", pattern: /\bAUD\b|(?<![A-Z])AU\$|(?<![A-Z])A\$/i },
  { code: "NZD", pattern: /\bNZD\b|(?<![A-Z])NZ\$/i },
  { code: "HKD", pattern: /\bHKD\b|(?<![A-Z])HK\$/i },
  { code: "SGD", pattern: /\bSGD\b|(?<![A-Z])S\$/i },
  // Bare `$` is USD only when not preceded/followed by a letter (so `US$`
  // is captured by the explicit `US\$` clause and not by the bare-`$`
  // tail) and only adjacent to a numeric.
  { code: "USD", pattern: /\bUSD\b|US\$|(?<![A-Z])\$\s*\d|\d\s*\$(?![A-Z])/i },
  { code: "EUR", pattern: /\bEUR\b|€/i },
  { code: "GBP", pattern: /\bGBP\b|£/i },
  { code: "JPY", pattern: /\bJPY\b|¥/i },
  { code: "SEK", pattern: /\bSEK\b/i },
  { code: "NOK", pattern: /\bNOK\b/i },
  { code: "DKK", pattern: /\bDKK\b/i },
  { code: "CHF", pattern: /\bCHF\b/i },
  { code: "PLN", pattern: /\bPLN\b/i },
] as const;

const NON_EUR_CURRENCY_CODES: ReadonlySet<string> = new Set(
  RECEIPT_CURRENCY_PATTERNS.map(c => c.code).filter(c => c !== "EUR"),
);
const PERSON_COUNTERPARTY_COMPANY_WORD_RE =
  /\b(limited|ltd|llc|inc|gmbh|ag|ab|oy|srl|bv|nv|sa|plc|tmi|ireland|operations|services|solutions|group|holding|capital|systems|technologies|media|digital|cloud|platform|company|corp|corporation)\b/i;
const TEXTUAL_MONTH_VALUE_RE =
  /\b(?:jaan(?:uar)?|jan(?:uary)?|veebr(?:uar)?|feb(?:ruary)?|märts|mar(?:ch)?|aprill|apr(?:il)?|mai|may|juuni|june?|juuli|july?|aug(?:ust)?|september|sept?|oktoober|okt|oct(?:ober)?|nov(?:ember)?|detsember|dets|dec(?:ember)?)\b/iu;
const SUPPLIER_COUNTRY_NAME_TO_CLIENT_COUNTRY: Array<[string, string]> = [
  ["united states", "USA"],
  ["estonia", "EST"],
  ["eesti", "EST"],
  ["finland", "FIN"],
  ["suomi", "FIN"],
  ["ireland", "IRL"],
  ["united kingdom", "GBR"],
  ["great britain", "GBR"],
  ["latvia", "LVA"],
  ["lithuania", "LTU"],
  ["sweden", "SWE"],
  ["norway", "NOR"],
  ["denmark", "DNK"],
  ["germany", "DEU"],
  ["france", "FRA"],
  ["netherlands", "NLD"],
  ["poland", "POL"],
];
const TEXTUAL_DATE_IN_LINE_RE = new RegExp(
  String.raw`(?<![\d.,])\d{1,2}\.?\s*` + TEXTUAL_MONTH_VALUE_RE.source.slice(2, -2) + String.raw`\.?,?\s+\d{4}\b`,
  "giu",
);

const MONTH_NAME_TO_NUMBER: Record<string, number> = {
  jaan: 1,
  jaanuar: 1,
  jan: 1,
  january: 1,
  veebr: 2,
  veebruar: 2,
  feb: 2,
  february: 2,
  märts: 3,
  mar: 3,
  march: 3,
  aprill: 4,
  apr: 4,
  april: 4,
  mai: 5,
  may: 5,
  juuni: 6,
  jun: 6,
  june: 6,
  juuli: 7,
  jul: 7,
  july: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  oktoober: 10,
  okt: 10,
  sep: 9,
  oct: 10,
  october: 10,
  november: 11,
  nov: 11,
  dets: 12,
  detsember: 12,
  dec: 12,
  december: 12,
};
const IBAN_COUNTRY_TO_CLIENT_COUNTRY: Record<string, string> = {
  AT: "AUT",
  BE: "BEL",
  BG: "BGR",
  CH: "CHE",
  CY: "CYP",
  CZ: "CZE",
  DE: "DEU",
  DK: "DNK",
  EE: "EST",
  EL: "GRC", // VAT prefix for Greece (ISO is GR)
  ES: "ESP",
  FI: "FIN",
  FR: "FRA",
  GB: "GBR",
  GR: "GRC",
  HR: "HRV",
  HU: "HUN",
  IE: "IRL",
  IT: "ITA",
  LT: "LTU",
  LU: "LUX",
  LV: "LVA",
  MT: "MLT",
  NL: "NLD",
  NO: "NOR",
  PL: "POL",
  PT: "PRT",
  RO: "ROU",
  SE: "SWE",
  SI: "SVN",
  SK: "SVK",
  XI: "GBR", // Northern Ireland VAT prefix (post-Brexit)
};

const AUTO_BOOKED_NET_DECIMALS = 6;

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export type TransactionClassificationCategory =
  | "saas_subscriptions"
  | "bank_fees"
  | "tax_payments"
  | "salary_payroll"
  | "owner_transfers"
  | "card_purchases"
  | "revenue_without_invoice"
  | "unknown";

export type ReceiptClassification =
  | "purchase_invoice"
  | "payment_receipt"
  | "owner_paid_expense_reimbursement"
  | "unclassifiable";

export interface ExtractedReceiptFields {
  supplier_name?: string;
  supplier_reg_code?: string;
  supplier_vat_no?: string;
  supplier_iban?: string;
  ref_number?: string;
  invoice_number?: string;
  invoice_date?: string;
  due_date?: string;
  total_net?: number;
  total_vat?: number;
  total_gross?: number;
  /** True when total_vat is backed by an explicit OCR VAT / net label rather than a structural fallback. */
  vat_explicit?: boolean;
  currency?: string;
  /** Currency was printed, but cannot safely be used or defaulted to EUR. */
  currency_issue?: "unsupported" | "conflict";
  description?: string;
  /**
   * P2 E1b: "generated" when `description` is the extractor's own text (the
   * first non-keyword line, or an `Expense from …` / `Receipt expense`
   * fallback), "document" when it was read from a document line. Only a
   * generated description is replaced by the bound client's name at booking.
   */
  description_source?: "generated" | "document";
  raw_text?: string;
  /** Output-only: set when raw_text was capped for MCP output (see capUntrustedText). */
  raw_text_truncated?: boolean;
  /** Output-only: original raw_text length, present only when truncated. */
  raw_text_length?: number;
  /** Minimum OCR confidence reported by parser text items, when available. */
  min_ocr_confidence?: number;
  /** Parser reported likely missing OCR text for one or more OCR-needed pages. */
  partial_ocr_failure?: boolean;
  /** Structured identifier candidates surfaced for reviewer visibility (#vat-reg-recovery). */
  all_vat_candidates?: string[];
  all_reg_code_candidates?: string[];
  reg_code_rationale?: "labeled" | "bare_structural" | "excluded_self" | "buyer_section_only" | "coordinate_confirmed" | "coordinate_confirmed_echo" | "coordinate_rejected" | "identity_block";
  vat_no_rationale?: "labeled" | "bare_structural" | "excluded_self" | "buyer_section_only" | "coordinate_confirmed" | "coordinate_confirmed_echo" | "coordinate_rejected" | "identity_block";
  rejected_candidates?: RejectedCandidate[];
  field_provenance?: FieldProvenance[];
  extraction_notes?: string[];
  /** Layout and text extraction disagreed on the gross total; creation is gated to review. */
  total_gross_conflict?: boolean;
  /** Explicit-label conflicts plus amountConsistencyIssues of the final totals; any code holds automatic booking. */
  amount_consistency_issues?: string[];
  /** The document prints a per-rate VAT breakdown (a non-taxed subtotal and a rated one); see detectMixedVatRates (#5c). */
  mixed_vat_rates?: MixedVatRates;
  /** Two or more distinct ticket numbers: the file holds several documents, one gross cannot book them. */
  multiple_documents_in_file?: boolean;
  /** The buyer block names another legal entity and none of the active company's identifiers. */
  buyer_not_active_company?: boolean;
  /** The buyer block names the active company AND another legal entity. */
  buyer_ambiguous?: boolean;
  /** The buyer block names a legal entity, but no own-company identifier is known to verify it. */
  buyer_ownership_unverified?: boolean;
  /** The invoice-number labels offer two or more different numbers. */
  invoice_number_ambiguous?: boolean;
  /** Supplier name / reg code / VAT came from a page-column identity block (footer): a suggestion, never a basis to create. */
  supplier_from_footer_block?: boolean;
  /** Two or more different labelled supplier registry codes / VAT numbers compete; the chosen one has no positional proof. */
  supplier_identifier_ambiguous?: boolean;
  /** Two or more VAT numbers attributable to the supplier (own and buyer-side ones left out); the KMD-row region reads them. */
  supplier_vat_candidates?: string[];
  /** No invoice-date or due-date label matched: the dates are the first dates on the page. */
  invoice_date_unlabelled?: boolean;
  /** E-M3: the invoice date is a slash date that could be month-first (both parts ≤ 12, differ, order not proven). */
  invoice_date_ambiguous?: boolean;
  /** E-M2: an early heading names a prepayment invoice, proforma, order confirmation or reminder. */
  non_invoice_heading?: boolean;
  /** The gross is the largest unlabelled amount, not corroborated by a labelled net + labelled VAT. */
  gross_unlabelled?: boolean;
  /** A labelled net / VAT / gross amount exceeds MAX_RECEIPT_FALLBACK_AMOUNT (kept or dropped). */
  labelled_amount_over_max?: boolean;
  /** A total (not a remaining-balance) label states a zero amount. */
  zero_total_stated?: boolean;
  /** DOC-2: two printed totals differ by exactly a printed arrears or already-paid amount (hasBalanceInTotal). */
  balance_in_total?: boolean;
  /**
   * #65 part 3: the OCR word a booked gross, VAT or invoice date was read from has a confidence below
   * LOW_FIELD_OCR_CONFIDENCE_THRESHOLD; `low_field_ocr_confidence_fields` names the fields. Holds creation.
   */
  low_field_ocr_confidence?: boolean;
  low_field_ocr_confidence_fields?: LowConfidenceOcrField[];
}

/** The booked fields whose OCR word confidence can hold a document (#65 part 3). */
export type LowConfidenceOcrField = "total_gross" | "total_vat" | "invoice_date";

interface TransactionGroupClassificationInput {
  normalized_counterparty: string;
  display_counterparty?: string;
  transactions: Array<Pick<Transaction, "type" | "amount" | "description" | "date" | "bank_subtype">>;
  owner_counterparties?: Set<string>;
}

export interface TransactionGroupClassification {
  category: TransactionClassificationCategory;
  apply_mode: ClassificationApplyMode;
  recurring: boolean;
  similar_amounts: boolean;
  reasons: string[];
}

export interface BookingSuggestion {
  item: PurchaseInvoiceItem;
  source: "supplier_history" | "keyword_match" | "fallback" | "local_rules";
  matched_invoice_id?: number;
  matched_invoice_number?: string;
  suggested_liability_account_id?: number;
  suggested_account?: Account;
  suggested_purchase_article?: { id: number; name: string };
  /**
   * Why `item.reversed_vat_id` was set (or left unset). Surfaced so reviewers
   * can see whether the reverse-charge flag came from explicit text in the
   * document, a foreign-supplier heuristic, supplier history, or nothing
   * (issue #18). The field is populated by the caller after a booking
   * suggestion is produced; `suggestBookingInternal` itself does not set it.
   */
  reverse_charge_reason?: "phrase_match" | "foreign_supplier_default" | "supplier_history" | "none";
  /**
   * Degradation note (#6): set when one or more of the supplier's recent
   * purchase-invoice GETs rejected and were skipped, so the freshest history may
   * be missing from this suggestion. Surfaced to the operator so the suggestion
   * is not silently trusted as complete.
   */
  history_partial_note?: string;
  /**
   * Astra D3: set when no line matched the description by title, the default
   * pick (newest invoice's first line) books to a different account than the
   * same pick on the other recent invoices, and one of those accounts is a
   * fixed asset. Account ids only (titles are untrusted text). Routes the
   * receipt to review.
   */
  history_conflict_note?: string;
  /** DOC-1: the matched invoice did not (clearly) deduct input VAT; judged against the new document by reviewInputVatDeduction. */
  past_input_vat?: PastInputVat;
  /** With `past_input_vat` "not_deducted_unclear": the supplier's newest other invoice on the same cost account, when it deducted its VAT. */
  deducted_on_invoice_id?: number;
  /** What reviewInputVatDeduction decided about the document's VAT, for the approval card. */
  input_vat_note?: string;
}

export interface InvoiceSummaryForMatching {
  id?: number;
  clients_id?: number;
  client_name?: string;
  number?: string;
  cl_currencies_id?: string;
  gross_price?: number;
  base_gross_price?: number;
  create_date?: string;
  bank_ref_number?: string | null;
  payment_status?: string;
  status?: string;
}

/** account_distribution: confirm each row straight to the account its counterparty's consistent history names (plan-bound apply only). */
export type ClassificationApplyMode = "purchase_invoice" | "account_distribution" | "review_only";

/** An OCR document: most of its text items come from OCR (they carry a confidence), not from a text layer. */
export function isOcrDominant(textItems: readonly LayoutTextItem[] | undefined): boolean {
  if (!textItems || textItems.length === 0) return false;
  const ocrItems = textItems.filter(item => item.confidence !== undefined).length;
  return ocrItems > textItems.length - ocrItems;
}

interface LayoutRow {
  pageNum: number;
  y: number;
  maxHeight: number;
  items: LayoutTextItem[];
}

interface LayoutAmountCell {
  amount: number;
  item: LayoutTextItem;
  row: LayoutRow;
  columnIndex: number;
  centerX: number;
}

interface LayoutLabelCell {
  field: AmountField;
  item: LayoutTextItem;
  row: LayoutRow;
  columnIndex: number;
  centerX: number;
  /** The label sits on a positively identified reverse-charge footnote body. */
  footnoteBody?: true;
}

interface LayoutTextCell {
  text: string;
  item: LayoutTextItem;
  row: LayoutRow;
  columnIndex: number;
  centerX: number;
}

interface LayoutColumn {
  index: number;
  centerX: number;
  count: number;
}

// ---------------------------------------------------------------------------
// Internal helper functions
// ---------------------------------------------------------------------------

const COLUMN_GAP_MINUS_RE = /(?<![\d.,\s])(?:[ \u00a0]{2,}|\t)([-\u2212])[ \u00a0](?=(?:€|EUR)?[ \u00a0]?\d)/gu;
function clampTextLine(line: string): string {
  // A minus after a column gap ("Kokku    - 124.00") is a sign: it stays
  // attached when the gap collapses, so it is not read as "Kokku - 124.00",
  // where the dash separates an item from its price.
  return line.replace(COLUMN_GAP_MINUS_RE, " $1").replace(/\s+/g, " ").trim();
}

function normalizeForCompare(value?: string | null): string {
  return value?.toLowerCase().replace(/\s+/g, " ").trim() ?? "";
}

function normalizeFilenameToken(name: string): string {
  return basename(name, extname(name))
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .toUpperCase();
}

// True when `context` contains a dot used as a decimal separator (an "N.NN"
// money amount, e.g. "0.00" or "1,234.56"), ignoring dots inside percentages
// like "24.5%". A dotted date/time/version/identifier is NOT locale evidence:
// treating one as English formatting can inflate an Estonian bare "1,899" to
// 1899. Signals English number formatting so a bare "1,500" is read as
// thousands, not a 3-decimal Estonian value.
function hasDotDecimalSignal(context?: string): boolean {
  if (!context) return false;
  return [...context.matchAll(/(?<![\p{L}\d._-])\d[\d,]*\.\d{1,2}(?![\p{L}\d._-])/gu)].some(match => {
    const start = match.index ?? 0;
    const prefix = context.slice(Math.max(0, start - 24), start);
    // #6: a clock label makes an otherwise amount-shaped "12.30" a time, and
    // date/version/identifier labels serve the same role for dotted tokens.
    if (/\b(?:kell|aeg|time|kuupäev|date|version|versioon|id|identifier|nr|no)\s*[:.]?\s*$/i.test(prefix)) {
      return false;
    }
    const after = context.slice(start + match[0].length);
    return !after.startsWith("%");
  });
}

// True when `context` carries a comma used as a decimal separator with exactly
// one or two fraction digits, e.g. "12,50 €" or "0,5". A three-fraction-digit
// "1,899" is deliberately NOT matched (the trailing digit breaks the boundary)
// because it is the very token whose locale we are trying to resolve — only a
// DIFFERENT, unambiguously comma-decimal sibling should count as an Estonian
// signal.
function hasCommaDecimalSignal(context?: string): boolean {
  if (!context) return false;
  return /\d,\d{1,2}(?!\d)/.test(context);
}

// Document-level number-locale classification used to disambiguate a bare
// single-group "1,234"/"1,899" token, which is structurally identical to both a
// 3-decimal Estonian unit price and an English thousands-grouped integer. The
// context should be as wide as available (ideally the whole document) so the
// decision is document-level, not just same-line (#2). Rules:
//   - a dot-decimal sibling ("10.00") => English (thousands);
//   - else a comma-decimal sibling ("12,50") => European (3-decimal);
//   - else no locale signal at all => "unknown" (caller keeps the
//     Estonian-safe 3-decimal default so a fuel price is never inflated 1000x).
function detectNumberLocale(context?: string): "english" | "european" | "unknown" {
  if (hasDotDecimalSignal(context)) return "english";
  if (hasCommaDecimalSignal(context)) return "european";
  return "unknown";
}

function parseAmount(raw: string, context?: string, documentContext?: string): number | undefined {
  const cleaned = raw.replace(/[^\d,.-]/g, "").trim();
  if (!cleaned) return undefined;

  let normalized = cleaned;
  const commaIndex = normalized.lastIndexOf(",");
  const dotIndex = normalized.lastIndexOf(".");

  if (commaIndex >= 0 && dotIndex >= 0) {
    normalized = commaIndex > dotIndex
      ? normalized.replace(/\./g, "").replace(",", ".")
      : normalized.replace(/,/g, "");
  } else if (commaIndex >= 0) {
    // A single-digit integer part with exactly one 3-digit group (e.g. "1,899")
    // is ambiguous: in Estonian receipts the comma is the decimal separator, so
    // it is a 3-decimal unit price (1.899 EUR/l), not a thousands-grouped 1899.
    // But in English formatting the same "1,500" is a thousands-grouped 1500.
    // Resolve it by DOCUMENT-level locale (widest context available), not just
    // the single tokenized line: a dot-decimal sibling anywhere in the document
    // ("10.00") reads it as English thousands; an Estonian/European document
    // (comma-decimal siblings, no dot-decimal) keeps the 3-decimal reading; with
    // no locale signal at all keep the Estonian-safe 3-decimal default. Multi-
    // digit integers ("12,345") or multiple groups ("1,234,567") are always
    // thousands.
    const localeContext = documentContext ?? context;
    if (/^-?\d{1,3}(,\d{3})+$/.test(normalized) && !/^-?\d,\d{3}$/.test(normalized)) {
      normalized = normalized.replace(/,/g, "");
    } else if (/^-?\d,\d{3}$/.test(normalized) && detectNumberLocale(localeContext) === "english") {
      normalized = normalized.replace(/,/g, "");
    } else {
      normalized = normalized.replace(/\./g, "").replace(",", ".");
    }
  } else if ((normalized.match(/\./g) ?? []).length > 1) {
    normalized = normalized.replace(/\./g, "");
  } else if (/^\d{1,3}\.\d{3}$/.test(normalized)) {
    normalized = normalized.replace(".", "");
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? roundMoney(parsed) : undefined;
}

// Exported for unit tests.
/**
 * `includeZero` retains an explicit 0 as a real amount. It is opt-in, and the
 * only caller that sets it is the VAT-total path in classifyLine (guarded by
 * isExplicitVatTotalLine): an unlabelled zero is almost always a page number or
 * an empty cell, and admitting those as candidates would let them become
 * totals. Where the line's subject IS the VAT, the label makes the zero
 * meaningful — "VAT 0.00" states that tax is zero, which is not the same fact
 * as no VAT figure at all. Dropping it left total_vat undefined, which reports
 * VAT as a missing field and pushes zero-rated, exempt, and reverse-charge
 * receipts into needs_review instead of booking them.
 */
export function extractAmountsFromLine(
  line: string,
  documentContext?: string,
  options: { includeZero?: boolean } = {},
): number[] {
  return [...new Set(extractAmountTokensFromLine(line, documentContext, options))];
}

/**
 * The unique a + b = c assignment of exactly three amounts (±0.01), if there
 * is exactly one. Extra amounts or competing assignments yield nothing.
 */
// Exported for unit tests.
export function uniqueAmountTriple(values: readonly number[]): { sum: number; parts: [number, number] } | undefined {
  if (values.length !== 3) return undefined;
  const hits = [0, 1, 2].flatMap(sumIndex => {
    const [a, b] = values.filter((_value, index) => index !== sumIndex) as [number, number];
    const sum = values[sumIndex]!;
    return sum > 0 && readAmountsWithinCents(roundMoney(a + b), sum, 1) ? [{ sum, parts: [a, b] as [number, number] }] : [];
  });
  return hits.length === 1 ? hits[0] : undefined;
}

/**
 * R5: on a VAT-rate row whose three amounts form a unique triple, the VAT is
 * the part equal to the stated rate × the other part. No stated rate, or no
 * part matching it, yields nothing (today's pick stays).
 */
// Exported for unit tests.
export function vatOfAmountTriple(values: readonly number[], line: string): number | undefined {
  const triple = uniqueAmountTriple(values);
  if (!triple) return undefined;
  const rates = [...line.matchAll(/(\d{1,2}(?:[.,]\d+)?)\s*%/g)]
    .map(match => parseAmount(match[1] ?? ""))
    .filter((rate): rate is number => rate !== undefined && rate > 0);
  if (rates.length !== 1) return undefined;
  const [a, b] = triple.parts;
  const matches = [
    readAmountsWithinCents(roundMoney(b * rates[0]! / 100), a, 1) ? a : undefined,
    readAmountsWithinCents(roundMoney(a * rates[0]! / 100), b, 1) ? b : undefined,
  ].filter((value): value is number => value !== undefined);
  return matches.length === 1 ? matches[0] : undefined;
}

// R4: a space-separated run of exactly three two-decimal amounts
// ("483.07 115.93 599.00") that form a unique triple is three amounts, not one
// merged number. Any other run stays merged (and is held as over the maximum),
// and so does every run of a line holding two such triples.
const TWO_DECIMAL_TOKEN_RE = /^-?\d+[.,]\d{2}$/;

function splitAmountTripleRun(match: RegExpMatchArray, line: string, documentContext?: string): RegExpMatchArray[] {
  const raw = match[0] ?? "";
  if (!/\s/.test(raw)) return [match];
  const parts = [...raw.matchAll(/\S+/g)];
  if (parts.length !== 3 || !parts.every(part => TWO_DECIMAL_TOKEN_RE.test(part[0]))) return [match];
  const values = parts.map(part => parseAmount(part[0], line, documentContext));
  if (values.some(value => value === undefined) || !uniqueAmountTriple(values as number[])) return [match];
  return parts.map(part => {
    const split = [part[0]] as RegExpMatchArray;
    split.index = (match.index ?? 0) + (part.index ?? 0);
    return split;
  });
}

/**
 * `text` with every proven identifier replaced by spaces (same length): a
 * word holding digits but no money decimal part ("MA2600009", "12345", not
 * "Kokku248.00" or "EUR248.00") that is an IBAN or follows an identifier
 * label ("Arve nr", "Viitenumber", "Konto"). Anything else stays a candidate.
 */
function blankProvenIdentifiers(text: string): string {
  return text.replace(/[\p{L}\d/_-]*\d[\p{L}\d/_-]*/gu, (word, offset: number) => {
    if (/^[.,]\d{2}(?!\d)/.test(text.slice(offset + word.length))) return word;
    // A label is a few words: a bounded look-back keeps long lines linear.
    const labelSpan = text.slice(Math.max(0, offset - 40), offset).split(/\s{2,}|\t|[;|]/).pop() ?? "";
    const proven = isValidIban(word) || isIdentifierLabelSpan(labelSpan);
    return proven ? " ".repeat(word.length) : word;
  });
}

// Apostrophe-like marks seen as thousands marks (typed, typographic, OCR):
// ' ’ ‘ ʼ ′ ´ `, with at most one space on either side.
const APOSTROPHE_DIGIT_BEFORE_RE = /\d\s?['’‘ʼ′´`]\s?$/;
const APOSTROPHE_DIGIT_AFTER_RE = /^\s?['’‘ʼ′´`]\s?\d/;

// A minus printed before an amount token the token regex does not take: the
// minus sign U+2212 or a minus directly before the currency ("−124.00",
// "-€124.00", "-$100.00", "−EUR 124.00"), after the line start, a space, ":", "=", "(" or
// a currency symbol. An ASCII minus with one space before the number or currency ("- 124.00") is a
// sign only after the line start, a currency ("€ - 124.00"), a colon
// ("Total: - 124.00") or a column gap ("Kokku    - 124.00"): after a word and
// one space it separates an item from its price ("Coffee - 3.50"). The minus sign
// U+2212 is never a separator, so "Net − 100.00" keeps its sign after a word too.
// After a digit a dash is a range or a date ("1 - 31", "10−20").
const MINUS_CURRENCY_SOURCE = String.raw`(?:€|\$|£|(?<![\p{L}\d])EUR)`;
const ATTACHED_MINUS_BEFORE_RE = new RegExp(String.raw`(?:^|[\s:=(€$£])[-\u2212](?:${MINUS_CURRENCY_SOURCE}[ \u00a0]?)?$`, "u");
const SPACED_MINUS_BEFORE_RE = new RegExp(
  String.raw`(?:^[ \u00a0\t]*|${MINUS_CURRENCY_SOURCE}[ \u00a0]?|:[ \u00a0\t]*|[ \u00a0]{2,}|\t)[-\u2212][ \u00a0](?:${MINUS_CURRENCY_SOURCE}[ \u00a0]?)?$`, "u");
const SPACED_MATH_MINUS_BEFORE_RE = new RegExp(String.raw`\u2212[ \u00a0](?:${MINUS_CURRENCY_SOURCE}[ \u00a0]?)?$`, "u");
const RANGE_DASH_BEFORE_RE = new RegExp(String.raw`\d[ \u00a0]*[-\u2212][ \u00a0]?(?:${MINUS_CURRENCY_SOURCE}[ \u00a0]?)?$`, "u");
function printedMinusBefore(before: string): boolean {
  return (ATTACHED_MINUS_BEFORE_RE.test(before) || SPACED_MINUS_BEFORE_RE.test(before) || SPACED_MATH_MINUS_BEFORE_RE.test(before)) &&
    !RANGE_DASH_BEFORE_RE.test(before);
}

/** extractAmountsFromLine before de-duplication: one value per amount token. */
function extractAmountTokensFromLine(
  line: string,
  documentContext?: string,
  options: { includeZero?: boolean } = {},
): number[] {
  // Only honor a leading minus at start-of-line or after whitespace, and only
  // start a number when it is not immediately preceded by another digit. This
  // stops date/range fragments like "2024-01-15" (→ -1, -15) or "10-20" (→ -20)
  // from manufacturing spurious negative pseudo-amounts.
  const runs = [...line.matchAll(/(?<!\d)-?\d[\d\s.,]*\d|(?<!\d)-?\d/g)];
  const isAmountToken = (match: RegExpMatchArray) => {
    const raw = match[0] ?? "";
    const start = match.index ?? 0;
    // R9: a complete standalone footnote marker ("[1]") is not an amount.
    if (/^\d{1,2}$/.test(raw) && line[start - 1] === "[" && line[start + raw.length] === "]" &&
      (start < 2 || /\s/.test(line[start - 2]!))) {
      return false;
    }
    // An apostrophe between digits ("2'000", "2’000.50") is a thousands mark
    // this reader does not resolve (OCR also renders a decimal comma as one).
    // Neither side is an amount, so the value goes missing and is held instead
    // of reading as 2 or 0.50.
    if (APOSTROPHE_DIGIT_BEFORE_RE.test(line.slice(Math.max(0, start - 4), start)) ||
      APOSTROPHE_DIGIT_AFTER_RE.test(line.slice(start + raw.length, start + raw.length + 4))) {
      return false;
    }
    const next = line.slice(start + raw.length).trimStart();
    return !next.startsWith("%");
  };
  const splitRuns = runs.map(match => splitAmountTripleRun(match, line, documentContext));
  const splitTokens = splitRuns.filter(split => split.length > 1).length === 1 ? splitRuns.flat().filter(isAmountToken) : [];
  // The triple is split only when it is the line's whole amount content: any
  // other amount on the line ("Kokku 248.00 / 100.00 24.00 124.00") keeps the
  // run merged, so the line stays held instead of binding the triple. Only a
  // proven identifier ("Arve nr MA2600009") is not another amount.
  const identifiersBlanked = splitTokens.length > 0 ? blankProvenIdentifiers(line) : line;
  const splitAmountCount = splitTokens.filter(match => /\d/.test(identifiersBlanked[match.index ?? 0] ?? "")).length;
  const matches = splitTokens.length > 0 && splitAmountCount === 3 ? splitTokens : runs.filter(isAmountToken);
  return matches
    .map(match => {
      const raw = match[0] ?? "";
      // Only a rate or quantity with a unit immediately attached disambiguates
      // these decimals. A bare "1.659 EUR" may still mean 1659.
      const unitValue = /^-?\d{1,3}[.,]\d{3}$/.test(raw) &&
        /^\s*(?:(?:EUR|€)\s*\/\s*(?:l|kg|kwh)|kg|kwh|l)\b/i.test(line.slice((match.index ?? 0) + raw.length));
      const parsed = unitValue ? roundMoney(Number(raw.replace(",", "."))) : parseAmount(raw, line, documentContext);
      if (parsed === undefined) return undefined;
      // Accounting-style parenthesised negatives: "(124.00)" means -124. Only
      // negate when the numeric token is immediately wrapped in parentheses,
      // i.e. the parenthesised content is itself the number — this leaves a
      // number embedded in prose like "(see note 3)" (space before the digit)
      // untouched.
      const start = match.index ?? 0;
      const parenWrapped = line[start - 1] === "(" && line[start + raw.length] === ")";
      return (parenWrapped || printedMinusBefore(line.slice(0, start))) && parsed > 0 ? -parsed : parsed;
    })
    .filter((value): value is number =>
      value !== undefined && (options.includeZero === true || value !== 0));
}

/** The two-decimal monetary values in `text` (see MONEY_TOKEN_RE). */
function moneyTokenValues(text: string): number[] {
  return [...text.matchAll(MONEY_TOKEN_RE)]
    .map(match => parseAmount(match[0]))
    .filter((value): value is number => value !== undefined);
}

function isZeroTotalLabel(labelText: string): boolean {
  return classifyLayoutAmountLabel(labelText) === "total_gross" &&
    !BALANCE_LABEL_RE.test(labelText) &&
    !RECEIPT_REFERENCE_LINE_RE.test(labelText);
}

/**
 * G5: a total label (not a remaining-balance label) stating a zero amount
 * ("Kogusumma (EUR) 0,00", "Arve kokku 0,00"). Zeros never become amount
 * candidates, so without this the stated zero total is lost and a prepayment /
 * credit layout can end up looking like a clean invoice. The zero is bound to
 * the label text right before it, so another amount on the same row
 * ("Kogusumma 0.00    Ettemaks 100.00") does not hide it; a row of only
 * zeros under a total label holds as well.
 */
function statesZeroTotal(text: string): boolean {
  // Cheap pre-checks (a zero money token ends in "0.00" / "0,00"): long
  // non-total lines never reach the money-token scan.
  if (!/0[.,]00(?!\d)/.test(text) || (!RECEIPT_TOTAL_LABEL_RE.test(text) && !RECEIPT_GROSS_WITH_VAT_RE.test(text))) return false;
  const values = moneyTokenValues(text);
  if (values.length > 0 && values.every(value => value === 0) && isZeroTotalLabel(text)) return true;
  let labelStart = 0;
  for (const match of text.matchAll(MONEY_TOKEN_RE)) {
    const labelText = text.slice(labelStart, match.index);
    labelStart = (match.index ?? 0) + match[0].length;
    if (parseAmount(match[0]) === 0 && isZeroTotalLabel(labelText)) return true;
  }
  return false;
}

// DOC-2: an amount owed from before ("Võlgnevus", "Eelmine saldo", "Previous balance") ...
const ARREARS_LABEL_RE =
  /(?<!\p{L})(?:võlg(?!nik)\p{L}*|(?:eelmi\p{L}*|varasem\p{L}*|eelneva\p{L}*)\s+(?:perioodi\s+|kuu\s+)?(?:saldo|jää[kg]|arve)\p{L}*|jää[kg]\p{L}*\s+eelmi\p{L}*\s+(?:kuust|perioodist|arvest)|saldo\s+(?:seisuga\s+)?\d{1,2}\.\d{1,2}\.\d{2,4}|algsaldo|saldo\s+perioodi\s+algus\p{L}*|tasumata\s+(?:arve|summa)\p{L}*|arrears|overdue|past\s+due|(?:previous|prior|opening|outstanding|unpaid)\s+(?:balance|amount|invoices?)|(?:balance\s+)?brought\s+forward)(?!\p{L})/iu;
// ... and an amount already paid ("Ettemaks", "Tasutud", "Amount paid", "Less deposit").
const PAID_LABEL_RE =
  /(?<!\p{L})(?:ettemaks\p{L}*|tasutud|makstud|laekunud|laekumi\p{L}*|pre-?paid|pre-?payments?|advances?|paid|payments?\s+(?:received|made|applied)|less\s+(?:deposit|payments?)|deposit\s+(?:received|applied)|applied\s+balance)(?!\p{L})/iu;
// Late interest on an old debt; on its own it is a charge of this document, so it counts only together with arrears.
const LATE_INTEREST_LABEL_RE = /(?<!\p{L})(?:viivis\p{L}*|late\s+(?:fees?|interest))(?!\p{L})/iu;
// This document's own amount, beyond the total labels.
const CURRENT_CHARGES_LABEL_RE =
  /(?<!\p{L})(?:invoice\s+amount|(?:current|new)\s+charges|arvestatud|(?:käesolev\p{L}*|jooksv\p{L}*)\s+(?:arve|kuu|periood)\p{L}*|lõppsaldo|closing\s+balance)(?!\p{L})/iu;

// MONEY_TOKEN_RE with at most three thousands groups, so a long run of digit groups on any line is read in linear time.
const LABELLED_MONEY_TOKEN_RE = /(?<![\p{L}\d.,])-?\d{1,3}(?:[  .]?\d{3}){0,3}[.,]\d{2}(?![\d%]|[.,]\d|\s*%)/gu;

/** The printed amounts of `lines` with the label text each one belongs to. */
function labelledAmounts(lines: readonly string[]): Array<{ label: string; cents: number }> {
  const found: Array<{ label: string; cents: number }> = [];
  let labelLine = "";
  for (const line of lines) {
    const tokens = [...line.matchAll(LABELLED_MONEY_TOKEN_RE)];
    if (tokens.length === 0) {
      // A whole-euro amount ("Võlgnevus 120 EUR"), or a line of labels for the amounts on the next line.
      const whole = ARREARS_LABEL_RE.test(line) || PAID_LABEL_RE.test(line) || RECEIPT_TOTAL_LABEL_RE.test(line) || CURRENT_CHARGES_LABEL_RE.test(line)
        ? extractAmountsFromLine(line) : [];
      if (whole.length === 1) found.push({ label: line, cents: toCents(Math.abs(whole[0]!)) });
      labelLine = whole.length === 0 ? line : "";
      continue;
    }
    const columns = labelLine.trim().split(/\s{2,}|\t/);
    let labelStart = 0;
    let label = "";
    tokens.forEach((token, index) => {
      const before = line.slice(labelStart, token.index).replace(/\b(?:eur|euro)\b/giu, " ");
      labelStart = token.index + token[0].length;
      if (/\p{L}{2}/u.test(before)) label = before;
      const value = parseAmount(token[0]);
      if (value === undefined) return;
      const above = columns.length === tokens.length ? columns[index]! : labelLine;
      found.push({ label: label || above, cents: toCents(Math.abs(value)) });
    });
    labelLine = "";
  }
  return found;
}

/**
 * DOC-2: two different totals are printed, and their difference is exactly a printed arrears or already-paid amount
 * ("Arve kokku 500,00 / Võlgnevus 500,00 / Tasuda kokku 1000,00"): the payable total is not this invoice's gross. A
 * label naming both ("Tasuda koos võlgnevusega") counts as a total and as a balance. Zero amounts say nothing here: an
 * invoice paid in full ("Jäänud tasuda 0,00") keeps its one total.
 */
function hasBalanceInTotal(lines: readonly string[]): boolean {
  if (!lines.some(line => ARREARS_LABEL_RE.test(line) || PAID_LABEL_RE.test(line))) return false;
  const totals = new Set<number>();
  const arrears: number[] = [];
  const paid: number[] = [];
  const inTotalLabel: number[] = [];
  const lateInterest: number[] = [];
  for (const { label, cents } of labelledAmounts(lines)) {
    if (cents === 0) continue;
    const isTotal = (RECEIPT_TOTAL_LABEL_RE.test(label) || RECEIPT_GROSS_WITH_VAT_RE.test(label) || CURRENT_CHARGES_LABEL_RE.test(label) || BALANCE_LABEL_RE.test(label)) &&
      !RECEIPT_NET_LABEL_RE.test(label);
    if (isTotal) totals.add(cents);
    const isArrears = ARREARS_LABEL_RE.test(label);
    if (isArrears || PAID_LABEL_RE.test(label)) (isTotal ? inTotalLabel : isArrears ? arrears : paid).push(cents);
    else if (!isTotal && LATE_INTEREST_LABEL_RE.test(label)) lateInterest.push(cents);
  }
  const totalOf = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);
  // Two old invoices may be equal, and one amount may be printed twice: both sums count.
  const nets = [totalOf(arrears) - totalOf(paid), totalOf(new Set(arrears)) - totalOf(new Set(paid))];
  const balances = new Set([...arrears, ...paid, ...inTotalLabel, ...nets.map(Math.abs),
    ...(arrears.length > 0 ? nets.map(net => Math.abs(net + totalOf(lateInterest))) : [])]);
  balances.delete(0);
  return [...totals].some(total => [...balances].some(balance => totals.has(total + balance)));
}

function isLikelyYearAmount(amount: number, line: string): boolean {
  if (!Number.isInteger(amount) || amount < 1900 || amount > 2100) {
    return false;
  }

  return /\b(?:date|kuupäev|issue\s*date|date\s*of\s*issue|date\s*paid|paid|makstud|sisseregistreerimine|väljaregistreerimine|check-?in|check-?out)\b/i.test(line) ||
    /\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/.test(line) ||
    TEXTUAL_MONTH_VALUE_RE.test(line);
}

function roundToDecimals(value: number, decimals: number): number {
  if (value === 0 || !Number.isFinite(value)) return 0;
  const abs = Math.abs(value);
  const rounded = Number(Math.round(parseFloat(abs + "e" + decimals)) + "e-" + decimals);
  return (value < 0 ? -rounded : rounded) || 0;
}

function hasAllCapsWord(value: string): boolean {
  return value
    .split(/\s+/)
    .map(part => part.replace(/[^\p{L}]/gu, ""))
    .some(part => part.length >= 2 && part === part.toUpperCase() && part !== part.toLowerCase());
}

function getClientCountryFromVatNumber(vatNo?: string | null): string | undefined {
  const normalized = vatNo?.replace(/\s+/g, "").toUpperCase();
  const countryCode = normalized?.slice(0, 2);
  if (!countryCode || !/^[A-Z]{2}$/.test(countryCode) || countryCode === "EU") return undefined;
  return IBAN_COUNTRY_TO_CLIENT_COUNTRY[countryCode] ?? countryCode;
}

function getClientCountryFromText(text?: string): string | undefined {
  if (!text) return undefined;
  const rows = text
    .split(/\r?\n/)
    .map(raw => ({ raw, line: clampTextLine(raw) }))
    .filter(row => row.line);
  const buyerIndex = rows.findIndex(row => BUYER_OR_RECIPIENT_SECTION_RE.test(row.line));
  const supplierParts: string[] = [];

  const prefixRows = buyerIndex >= 0 ? rows.slice(0, buyerIndex) : rows.slice(0, 20);
  supplierParts.push(...prefixRows.map(row => row.line));

  if (buyerIndex >= 0) {
    for (const row of rows.slice(buyerIndex, buyerIndex + 10)) {
      const columns = row.raw
        .split(/\s{2,}/)
        .map(clampTextLine)
        .filter(Boolean);
      if (columns.length >= 2) {
        const leftColumn = columns[0]!;
        if (!PURE_BUYER_LABEL_RE.test(leftColumn)) {
          supplierParts.push(leftColumn);
        }
      }
    }
  }

  const supplierSide = supplierParts.join("\n").toLowerCase();

  for (const [countryName, countryCode] of SUPPLIER_COUNTRY_NAME_TO_CLIENT_COUNTRY) {
    if (supplierSide.includes(countryName)) {
      return countryCode;
    }
  }

  return undefined;
}

function scoreExplicitGrossCandidate(
  inspectionLine: string,
  ownLine: string,
  hasCurrencyKeyword: boolean,
  hasTotalLikeLabel: boolean,
): number {
  const lineLower = inspectionLine.toLowerCase();
  return (hasTotalLikeLabel ? 4 : 0) +
    (hasCurrencyKeyword ? 2 : 0) +
    (/\b(?:including|incl\.?|sisaldab)\b/i.test(inspectionLine) ? 4 : 0) +
    (/\b(?:grand total|amount due|payable|km-ga|charged|makstud summa|paid amount)\b/i.test(lineLower) ? 4 : 0) +
    // VAT-word bonus from the line's OWN text only: the inspection window
    // appends the next line, so a following "KM 24% 12,00" must not lift a
    // preceding net line over the real gross line.
    (RECEIPT_VAT_LABEL_RE.test(ownLine.toLowerCase()) ? 2 : 0);
}

function isVatAmountLine(line: string): boolean {
  const trimmed = line.trim();
  return isExplicitVatTotalLine(trimmed) ||
    /\b(?:sisaldab|including|incl\.?)\b.*(?:käibemaks|vat|tax|km\b)/i.test(trimmed);
}

/**
 * The strictly narrower half of isVatAmountLine: the line's own SUBJECT is the
 * VAT ("VAT 0.00", "KM 0.00"), so its amount IS the document's VAT figure and an
 * explicit zero there is an authoritative statement (H11).
 *
 * Deliberately excludes isVatAmountLine's second branch. A "Shipping incl. VAT
 * 0.00" line merely says a component includes tax; its zero is not the
 * document's VAT total, and retaining it would let the first-wins guard in the
 * assignment loop lock total_vat to 0 before the real "VAT 24.00" line is ever
 * read — silently destroying a deductible 24.00 and reporting it as explicit.
 *
 * Also takes the line's OWN text, never the inspection window: the window
 * appends the NEXT line, and a neighbour's label must not make this line's zero
 * meaningful.
 */
function isExplicitVatTotalLine(line: string): boolean {
  if (/^(?:tax|vat|km|käibemaks)\s+(?:invoice|point|date|number|id|reg(?:istration)?|no|nr|kuupäev|arve)\b/i.test(line.trim())) return false;
  return /^(?:käibemaks\b|vat\b|tax\b|km\b)/i.test(line.trim());
}

function buildAmountInspectionLine(lines: string[], index: number): string {
  const current = lines[index] ?? "";
  const next = lines[index + 1] ?? "";
  return next ? `${current} ${next}` : current;
}

function normalizeYearToken(rawYear: string): number {
  if (rawYear.length === 4) return Number(rawYear);
  const shortYear = Number(rawYear);
  return shortYear >= 70 ? 1900 + shortYear : 2000 + shortYear;
}

export function toIsoDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return undefined;
  }
  // OCR plausibility floor: a pre-1900 year on a receipt is a misread, not a date.
  if (year < 1900) return undefined;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return isStrictDate(iso) ? iso : undefined;
}

/** A supplier label line or segment ("Müüja:", "Seller Acme Ltd"), not prose. */
function isSupplierLabel(text: string): boolean {
  const match = SUPPLIER_LABEL_RE.exec(text);
  return match !== null && isLabelShapedSupplierMarker(text, match);
}

// Estonian association / foundation legal forms (#5b): an apartment
// association ("Näidise tn 1 korteriühistu") is the registered supplier, not
// the management company in its footer. The abbreviations are case-sensitive
// and only in an entity-name position (leading "SA Näidise Fond" or trailing
// "Näidise KÜ"), so prose such as "Kas SA tead" is never a legal form.
const ESTONIAN_NONPROFIT_FORM_RE =
  /(?<![\p{L}\d])(?:[Kk]orteriühistu|[Hh]ooneühistu|[Ss]ihtasutus|[Mm]ittetulundusühing|[Tt]ulundusühistu|KORTERIÜHISTU|HOONEÜHISTU|SIHTASUTUS|MITTETULUNDUSÜHING|TULUNDUSÜHISTU)(?![\p{L}\d])|^(?:KÜ|SA|MTÜ|TÜ)\s+\p{Lu}|(?<=\p{L}[\p{L}.,]*\s+)(?:KÜ|SA|MTÜ|TÜ)\s*$/u;

// A buyer or property-manager block ("Maksja:", "Haldaja:"): an association
// or foundation named there is not the supplier (#5b).
const NONPROFIT_EXCLUDED_ROLE_LABEL_RE =
  /^(?:maksja|ostja|arve\s+saaja|saaja|klient|buyer|bill\s+to|invoice\s+to|recipient|client|haldaja|haldur|haldus|valitseja|administrator|manager|property\s+manager)\b/iu;

function cleanSupplierCandidate(raw: string): string | undefined {
  let candidate = raw
    .replace(SUPPLIER_LABEL_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  candidate = candidate.replace(new RegExp(`\\s+${BUYER_SECTION_RE.source}.*$`, "i"), "").trim();

  const metadataIndex = candidate.search(SUPPLIER_METADATA_RE);
  if (metadataIndex > 0) {
    candidate = candidate.slice(0, metadataIndex).trim();
  }

  candidate = candidate.split(/\s*;\s*/)[0]!.trim();
  candidate = candidate.replace(/^[^0-9A-Za-zÀ-ž]+|[^0-9A-Za-zÀ-ž).]+$/gu, "").trim();
  if (!candidate) return undefined;
  if (candidate.length < 2) return undefined;
  if (extractIban(candidate) || extractVatNumber(candidate) || extractRegistryCode(candidate) || extractReferenceNumber(candidate)) {
    return undefined;
  }
  if ((candidate.match(/\d/g) ?? []).length >= Math.max(6, Math.ceil(candidate.length / 2))) {
    return undefined;
  }
  if (/^(?:bill to|invoice to|arve saaja|saaja|vastuvõtja|receiver|klient|client)\b/i.test(candidate)) return undefined;
  if (/^(?:invoice|arve|receipt|müügiarve|order details|search|thank you)\b/i.test(candidate)) return undefined;
  // Document-type and field labels (+ an optional number) are never a supplier:
  // "Sularahaarve 1633", "Dokumendi number".
  if (/^(?:sularahaarve|kassaarve|kreeditarve|ettemaksuarve|arve-saateleht|saateleht|kviitung|tšekk|tsekk|dokumendi\s+(?:number|nr)|tellimuse\s+(?:number|nr))(?:\s*[:.#]?\s*[A-Z0-9/_-]*\d[A-Z0-9/_-]*)?$/iu.test(candidate)) {
    return undefined;
  }
  if (SUPPLIER_INVALID_LINE_RE.test(candidate) && !/\b(OÜ|OU|AS|MTÜ|FIE|UAB|SIA|LLC|LTD|GMBH|OY|AB)\b/i.test(candidate) &&
    !ESTONIAN_NONPROFIT_FORM_RE.test(candidate)) {
    return undefined;
  }
  return candidate;
}

function extractDescription(text: string, supplierName?: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(clampTextLine)
    .filter(Boolean)
    .filter(line => line.length >= 4 && line.length <= 120);

  const descriptive = lines.find(line =>
    !/(arve|invoice|receipt|kviitung|kokku|total|summa|vat|käibemaks|date|kuupäev)/i.test(line)
  );

  return descriptive !== undefined
    ? omitRepeatedSupplierWords(descriptive, supplierName)
    : supplierName ? `Expense from ${supplierName}` : "Receipt expense";
}

/** A logo and legal name can repeat the same supplier words on one OCR line. */
function omitRepeatedSupplierWords(description: string, supplierName?: string): string {
  const supplierWords = supplierName?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const words = [...description.matchAll(/[\p{L}\p{N}]+/gu)];
  for (let start = 0; start < words.length; start++) {
    for (let length = 1; start + 2 * length <= words.length; length++) {
      const run = words.slice(start, start + length).map(word => word[0].toLowerCase());
      const repeats = run.every((word, offset) => word === words[start + length + offset]![0].toLowerCase());
      const belongsToSupplier = supplierWords.some((_, index) =>
        run.every((word, offset) => word === supplierWords[index + offset]));
      if (repeats && belongsToSupplier) {
        return omitRepeatedSupplierWords(
          description.slice(0, words[start]!.index) + description.slice(words[start + length]!.index),
          supplierName,
        );
      }
    }
  }
  return description;
}

function parseVatRateDropdown(vatRateDropdown?: string): number | undefined {
  const normalized = normalizeVatRate(vatRateDropdown);
  if (!normalized || normalized === "-") return undefined;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isCardPurchase(transaction: Pick<Transaction, "bank_subtype" | "description">): boolean {
  return /(card|kaart|pos|visa|mastercard|debit|credit)/i.test(transaction.bank_subtype ?? "") ||
    /(card|kaart|pos|terminal|visa|mastercard)/i.test(transaction.description ?? "");
}

function extractDateByLabels(text: string, labels: readonly string[]): { value: string; raw: string; label: string } | undefined {
  for (const label of labels) {
    const match = text.match(labelledDateRe(label));
    const normalized = match?.[1] ? normalizeDate(match[1]) : undefined;
    if (normalized) return { value: normalized, raw: match![1]!, label };
  }
  return undefined;
}

/** A date label (regex source) with the date it introduces; group 1 is the date. */
function labelledDateRe(label: string, flags = "iu"): RegExp {
  return new RegExp(`${label}[:\\s-]*(${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})`, flags);
}

// ---------------------------------------------------------------------------
// Exported functions
// ---------------------------------------------------------------------------

export function getClientCountryFromIban(iban?: string | null): string | undefined {
  const normalized = iban?.replace(/\s+/g, "").toUpperCase();
  const countryCode = normalized?.slice(0, 2);
  if (!countryCode || !/^[A-Z]{2}$/.test(countryCode)) return undefined;
  return IBAN_COUNTRY_TO_CLIENT_COUNTRY[countryCode] ?? countryCode;
}

export function inferSupplierCountry(fields: Pick<ExtractedReceiptFields, "supplier_iban" | "supplier_vat_no" | "raw_text">): string | undefined {
  // A VAT number, an IBAN and a supplier address naming different countries
  // leave the jurisdiction undecided (undefined → review): a foreign company
  // with an EE VAT registration must not be resolved against the Estonian
  // register by its foreign registry number.
  // A prefix that names no known country ("KMKREE…", a mis-read label) is no
  // jurisdiction signal against the IBAN.
  const rawVatCountry = getClientCountryFromVatNumber(fields.supplier_vat_no);
  const vatCountry = rawVatCountry && Object.values(IBAN_COUNTRY_TO_CLIENT_COUNTRY).includes(rawVatCountry)
    ? rawVatCountry
    : undefined;
  const ibanCountry = getClientCountryFromIban(fields.supplier_iban);
  if (vatCountry && ibanCountry && vatCountry !== ibanCountry) return undefined;
  const country = vatCountry ?? ibanCountry ?? rawVatCountry;
  if (vatCountry === "EST" && !ibanCountry) {
    const textCountry = getClientCountryFromText(fields.raw_text);
    if (textCountry && textCountry !== "EST") return undefined;
  }
  return country ?? getClientCountryFromText(fields.raw_text);
}

// Phrases an invoice/receipt prints when VAT is shifted to the recipient
// (Estonian, English, German, French). The match is intentionally broad:
// false positives push reverse_charge_reason="phrase_match" onto a booking
// reviewer's screen, which they can override; false negatives silently
// miscode VAT — the worse failure mode (issue #18).
const REVERSE_CHARGE_PHRASES_RE =
  /\b(p[öo]ördmaksustamise|p[öo]ördmaksustamine|p[öo]ördk[äa]ibemaks|reverse[\s-]?charge(?:d)?(?:\s*vat)?|vat\s*(?:to\s*be\s*)?paid\s*by\s*(?:the\s*)?recipient|steuerschuldnerschaft\s*des\s*leistungsempf[äa]ngers|autoliquidation(?:\s*de\s*la\s*tva)?)\b/i;

/**
 * Detect explicit reverse-charge language in raw OCR text. Used by the
 * receipt-batch flow to set a supplier-region-specific `reversed_vat_id` on booking suggestions
 * automatically (issue #18). Phrase coverage is the high-precision signal;
 * a foreign-supplier heuristic can be applied separately as a backstop.
 */
// A reverse-charge phrase that is negated on its own line ("not subject to
// reverse charge", "ei kuulu pöördmaksustamisele", "reverse charge: not
// applicable") states the opposite and must not trigger auto-detection.
// The negation must sit directly before the phrase (allowing only filler such
// as "subject to"), so "VAT not charged – reverse charge" still counts.
const REVERSE_CHARGE_NEGATION_BEFORE_RE = /\b(?:not|no|non|without|ei|mitte|pole|kein(?:e|er)?|nicht|pas)[\s-]+(?:(?:subject|liable)\s+to\s+|applicable\s+|a\s+|the\s+|kuulu\s+|ole\s+|de\s+)?$/i;
const REVERSE_CHARGE_NEGATION_AFTER_RE = /^[^.\n]{0,30}\b(?:does\s+not\s+apply|not\s+applicable|n\/a|ei\s+(?:kohaldata|kohaldu|rakendata))\b/i;

export function detectReverseChargeFromText(text: string | undefined): boolean {
  if (!text) return false;
  const pattern = new RegExp(REVERSE_CHARGE_PHRASES_RE.source, "gi");
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const before = text.slice(Math.max(0, start - 40), start);
    const after = text.slice(start + match[0].length, start + match[0].length + 40);
    if (REVERSE_CHARGE_NEGATION_BEFORE_RE.test(before) || REVERSE_CHARGE_NEGATION_AFTER_RE.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * On a single line, return all currency codes whose pattern matches.
 * Pattern order matters for collision-prone variants (CA$/AU$/S$ before
 * bare USD) — RECEIPT_CURRENCY_PATTERNS is ordered accordingly.
 */
function detectCurrenciesOnLine(line: string): string[] {
  const found: string[] = [];
  for (const currency of RECEIPT_CURRENCY_PATTERNS) {
    if (currency.pattern.test(line) && !found.includes(currency.code)) {
      found.push(currency.code);
    }
  }
  return found;
}

/**
 * Detect the receipt's currency from amount-bearing lines. Returns
 * `undefined` when no currency token is found rather than silently
 * defaulting to EUR — see issue #16. Callers that need a downstream
 * default still handle it explicitly via `?? "EUR"`.
 *
 * When a single line carries both a non-EUR currency and EUR (e.g.
 * `Total: $40 / €37,12`), the non-EUR currency wins: invoices are
 * denominated in one currency and EUR is typically the buyer-side
 * reference / FX comparison.
 */
export function detectReceiptCurrency(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map(clampTextLine)
    .filter(Boolean);
  const prioritizedLines = [
    ...lines.filter(line => RECEIPT_TOTAL_LABEL_RE.test(line) || extractAmountsFromLine(line).length > 0),
    ...lines,
  ];

  for (const line of prioritizedLines) {
    // "Total 100.00 EUR (1 EUR = 1.08 USD)": a rate aside does not set the
    // line's currency when the line carries its own mark outside it. A bare
    // rate line ("Exchange rate: 1 GBP = 1.16 EUR") still names the currency.
    const withoutRate = removeExchangeRateExpressions(line);
    const outsideRate = withoutRate === line ? [] : detectCurrenciesOnLine(withoutRate);
    const matches = outsideRate.length > 0 ? outsideRate : detectCurrenciesOnLine(line);
    if (matches.length === 0) continue;
    const nonEur = matches.find(code => NON_EUR_CURRENCY_CODES.has(code));
    return nonEur ?? matches[0];
  }

  return undefined;
}

/**
 * F-GROSSPICKER: a cardholder-conversion line whose amount does not carry the
 * document currency. Applies only when the document currency is a supported
 * non-EUR code; on a EUR (or currency-less) document the cardholder EUR figure
 * pairs with the EUR currency and is scored as before. An unmarked cardholder
 * line carries the separately printed cardholder currency ("Cardholder
 * currency: USD") when there is one; otherwise it counts as mismatched — it is
 * the cardholder's own currency.
 */
function isCardholderCurrencyMismatch(
  line: string,
  documentCurrency: string | undefined,
  cardholderCurrency: string | undefined,
): boolean {
  if (documentCurrency === undefined || documentCurrency === "EUR" || !RECEIPT_CARDHOLDER_AMOUNT_LABEL_RE.test(line)) {
    return false;
  }
  const lineCurrencies = detectCurrenciesOnLine(line);
  const carried = lineCurrencies.length === 0 && cardholderCurrency !== undefined ? [cardholderCurrency] : lineCurrencies;
  return !carried.includes(documentCurrency);
}

// "Cardholder currency: USD", "Card currency: EUR", "Billing currency: EUR".
const CARDHOLDER_CURRENCY_LABEL_RE =
  /\b(?:card\s?holder|card|billing)\s+currency\b\s*[:=-]?\s*([A-Za-z]{3})(?![A-Za-z])/i;

/** The ISO code a cardholder-currency label names, if any. */
function detectCardholderCurrency(lines: string[]): string | undefined {
  for (const line of lines) {
    const code = line.match(CARDHOLDER_CURRENCY_LABEL_RE)?.[1]?.toUpperCase();
    if (code && ISO_4217_CURRENCY_CODE_SET.has(code)) return code;
  }
  return undefined;
}

// ISO 4217 codes the receipt extractor cannot represent (F-UNSUPPORTED-CCY).
// detectReceiptCurrency only knows RECEIPT_CURRENCY_PATTERNS, so an invoice
// naming any other code reads as currency-less (or as EUR when a stray EUR mark
// is present) and downstream `?? "EUR"` books it as euros. A static list (not
// Intl.supportedValuesOf) keeps the gate identical across Node/ICU builds.
const ISO_4217_CURRENCY_CODES = `
  AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF
  BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC
  CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL
  GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR
  ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR
  LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR
  MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR
  RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP
  STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD
  UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW
  ZWG ZWL
`.trim().split(/\s+/);
// Codes that are also ordinary receipt words, units or abbreviations (PEN, CUP,
// KGS "kilograms", SVC "service", TRY, ALL, ...) never trip the gate.
const UNSUPPORTED_CURRENCY_WORD_LIKE_CODES: ReadonlySet<string> = new Set([
  "ALL", "AMD", "ANG", "BAM", "BOB", "CUP", "GEL", "KGS", "MAD", "MOP", "PEN", "SOS", "STN", "SVC", "TOP", "TRY",
]);
const UNSUPPORTED_CURRENCY_CODES: ReadonlySet<string> = new Set(
  ISO_4217_CURRENCY_CODES.filter(code =>
    code !== "EUR" &&
    !NON_EUR_CURRENCY_CODES.has(code) &&
    !UNSUPPORTED_CURRENCY_WORD_LIKE_CODES.has(code)),
);
// Former national currencies of euro-area members. A EUR document printing its
// old-currency figure alongside (Bulgaria 2026, Croatia 2023) is a EUR invoice,
// so these never override a detected EUR. (EEK, LVL, LTL, … are no longer ISO
// codes and are not in the list at all.)
const LEGACY_EURO_AREA_CODES: ReadonlySet<string> = new Set(["BGN", "HRK"]);
// "Currency: KWD" / "Currency code: KWD" / "valuuta kwd" — explicit label, any case.
// "Transaction currency:", "Merchant currency:" — the purchase side of a card slip.
const MERCHANT_CURRENCY_LABEL_PREFIX_RE = /\b(?:transaction|merchant|original|local|purchase)\s*$/i;
const CURRENCY_LABEL_CODE_RE =
  /\b(?:currency(?:\s+code)?|valuuta(?:kood)?|w[äa]hrung|devise|valuta|moneda)\b\s*[:=-]?\s*([A-Za-z]{3})(?![A-Za-z])/gi;
// What may follow a labelled code for it to be the label's whole value: end of
// line or a non-letter delimiter, not further words.
const CURRENCY_LABEL_WHOLE_VALUE_END_RE = /^\s*(?:$|[^\s\p{L}])/u;
// An uppercase code welded or adjacent to a decimal amount: "CNY100.00",
// "KWD 1.250", "HUF 4 000.00", "100.00 CNY". The amount must follow the code
// directly (no "SAR 2 1.50" quantity gap) and carry decimals, which keeps SKU
// and reference tokens out.
const AMOUNT_ADJACENT_CODE_RE =
  /(?<![A-Za-z])([A-Z]{3})\s?-?(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)[.,]\d{2,3}(?!\d)|\d[.,]\d{2,3}\s?([A-Z]{3})(?![A-Za-z])/g;
// Zero-decimal currencies print whole amounts ("Total HUF 10000", "Total
// 10 000 HUF"). Same adjacency rule, integer amount; the amount must end there
// (no "SAR 2 1.50" quantity gap). Only checked on a total/amount line.
// Thousand-groups are bounded so a long "111 111 ..." run stays linear.
const INTEGER_AMOUNT_ADJACENT_CODE_RE =
  /(?<![A-Za-z])([A-Z]{3})\s?-?(?:\d{1,3}(?:[.,\s]\d{3}){1,6}|\d+)(?![.,]?\d)(?!\s+\d)|(?<![\d.,])\d+(?:\s\d{3}){0,6}\s?([A-Z]{3})(?![A-Za-z])/g;
// The amount-adjacent form counts only on a total/amount line; a bare
// "BND 72.50" / "TTD 55.00" item or ticker line is not a document currency.
const CURRENCY_AMOUNT_LINE_LABEL_RE = /(amount|summa)/i;
// "1 EUR = 395.12 HUF": a reference rate names a currency without making it the
// document's currency. Only when BOTH sides are uppercase ISO 4217 codes that
// are not also receipt words: "2 hrs = 6.00 EUR", "1 BOX = 24.00 EUR" and
// "2 KGS = 6.00 EUR" (kilograms) are quantity/unit prices, not rates. A rate
// quotes one unit (or 10/100/1000 units against a 3+ decimal rate, "100 JPY =
// 0.6213 EUR"); "Total 100.00 USD = 90.00 EUR" is a converted amount, not a rate.
// Number tokens are bounded and must start a number so a long digit run in
// untrusted text cannot make the scan quadratic.
const EXCHANGE_RATE_EXPRESSION_RE = /(?<![\d.,])(\d[\d.,]{0,20})\s*([A-Za-z]{3})\s*=\s*(\d[\d\s.,]{0,24}?)\s*([A-Za-z]{3})(?![A-Za-z])/g;
const ISO_4217_CURRENCY_CODE_SET: ReadonlySet<string> = new Set(ISO_4217_CURRENCY_CODES);

function isRateQuote(base: string, quote: string): boolean {
  if (/^1(?:[.,]0+)?$/.test(base)) return true;
  return /^10{1,3}$/.test(base) && /[.,]\d{3,}$/.test(quote.replace(/\s+/g, ""));
}

function removeExchangeRateExpressions(line: string): string {
  const isRateCode = (code: string) =>
    ISO_4217_CURRENCY_CODE_SET.has(code) && !UNSUPPORTED_CURRENCY_WORD_LIKE_CODES.has(code);
  return line.replace(
    EXCHANGE_RATE_EXPRESSION_RE,
    (match, base: string, from: string, quote: string, to: string) =>
      isRateCode(from) && isRateCode(to) && isRateQuote(base, quote) ? " " : match,
  );
}
// "Exchange rate: 1.1600", "Exchange rate USD/EUR 0.9000": the value right after
// an exchange-rate label. Only the number is captured for removal; the label
// itself stays on the line.
const EXCHANGE_RATE_LABEL_VALUE_RE =
  /(\b(?:(?:exchange|exch\.?|fx|conversion)\s+rate|vahetuskurss|valuutakurss)\b\s*[:=-]?\s*(?:[A-Z]{3}\s*\/\s*[A-Z]{3}\s*)?)\d[\d.,]*/gi;

// Owner rule (#5): a bare four-digit 2000-2100 token is a year, never an
// amount: no decimal part, not part of a date ("07.10.2026", "2026-10-07",
// "10/2026") or a longer number, and no currency mark next to it. A currency
// mark is a symbol or a supported currency code, also across label
// punctuation ("Total EUR: 2026", "Total (EUR) 2026"), and a monetary dash
// ("2026,-") marks an integer amount. "2 026,00 €", "2026.00", "€ 2026" and
// "Kokku 2026,- €" stay amounts.
const YEAR_TOKEN_CURRENCY_MARK =
  `(?:[€$£¥]|\\b(?:${RECEIPT_CURRENCY_PATTERNS.map(currency => currency.code).join("|")})\\b)`;
const BARE_YEAR_TOKEN_RE = new RegExp(
  `(?<![\\d.,/-])(?<!${YEAR_TOKEN_CURRENCY_MARK}[\\s:=()]*)(?:20\\d\\d|2100)` +
    `(?!\\d|[.,/-]\\d|[.,]-|\\s*${YEAR_TOKEN_CURRENCY_MARK})`,
  "giu",
);

/** Blank bare year tokens so a period header ("perioodi september 2026") yields no amount. */
function blankBareYearTokens(line: string): string {
  return line.replace(BARE_YEAR_TOKEN_RE, match => " ".repeat(match.length));
}

/**
 * Blank the numbers of an exchange-rate statement ("1 GBP = 1.1600 EUR",
 * "Exchange rate: 1.16") so they never become amount candidates. Span-based,
 * so "Total 100.00 EUR (1 EUR = 1.08 USD)" still yields 100.
 */
function blankExchangeRateNumbers(line: string): string {
  return removeExchangeRateExpressions(line)
    .replace(EXCHANGE_RATE_LABEL_VALUE_RE, "$1 ");
}

/**
 * The first ISO 4217 code the text clearly names that the extractor cannot
 * represent, or undefined. Detection only — it never changes amounts.
 */
function detectUnsupportedCurrencyCode(
  text: string,
  detectedCurrency: string | undefined,
  grossSourceLine: string | undefined,
): string | undefined {
  const firstUnsupportedCode = (
    rawLine: string,
    includeAmountAdjacent: boolean,
    skipMerchantLabels = false,
  ): string | undefined => {
    const line = removeExchangeRateExpressions(rawLine);
    const labelMatches = [...line.matchAll(CURRENCY_LABEL_CODE_RE)].filter(match =>
      !(skipMerchantLabels && MERCHANT_CURRENCY_LABEL_PREFIX_RE.test(line.slice(0, match.index))));
    // An uppercase word-like code printed right after an explicit currency
    // label ("Currency: TRY") is the document currency, not a receipt word.
    // In any case only when it is the label's whole value ("Currency: try",
    // not "Currency: all prices include VAT").
    for (const match of labelMatches) {
      const code = match[1];
      if (!code) continue;
      const wholeValue = CURRENCY_LABEL_WHOLE_VALUE_END_RE.test(line.slice(match.index + match[0].length));
      const upper = code.toUpperCase();
      if ((code === upper || wholeValue) && UNSUPPORTED_CURRENCY_WORD_LIKE_CODES.has(upper)) return upper;
    }
    const matches = [
      ...labelMatches,
      ...(includeAmountAdjacent ? line.matchAll(AMOUNT_ADJACENT_CODE_RE) : []),
      ...(includeAmountAdjacent ? line.matchAll(INTEGER_AMOUNT_ADJACENT_CODE_RE) : []),
    ];
    for (const match of matches) {
      const code = (match[1] ?? match[2])?.toUpperCase();
      if (!code || !UNSUPPORTED_CURRENCY_CODES.has(code)) continue;
      if (detectedCurrency === "EUR" && LEGACY_EURO_AREA_CODES.has(code)) continue;
      return code;
    }
    return undefined;
  };
  // When the line the gross was picked from is EUR-marked and names no other
  // currency, amount and currency already come from the same line (e.g. the
  // cardholder EUR figure on a THB DCC slip), so only an explicit currency
  // label elsewhere can still override EUR. "Amount: KWD 30.000 = EUR 91.50"
  // names KWD on the gross line itself and is not exempt. A "Transaction
  // currency: THB" header names the merchant side of such a slip, not the
  // currency of the EUR gross, so it does not override either; a bare
  // "Currency: THB" stays ambiguous and still does.
  const grossOnEurLine = detectedCurrency === "EUR" && grossSourceLine !== undefined &&
    detectCurrenciesOnLine(grossSourceLine).includes("EUR") &&
    firstUnsupportedCode(grossSourceLine, true) === undefined;
  for (const line of text.split(/\r?\n/).map(clampTextLine)) {
    const amountLine = !grossOnEurLine &&
      (RECEIPT_TOTAL_LABEL_RE.test(line) || CURRENCY_AMOUNT_LINE_LABEL_RE.test(line));
    const code = firstUnsupportedCode(line, amountLine, grossOnEurLine);
    if (code) return code;
  }
  return undefined;
}

export function normalizeDate(raw: string): string | undefined {
  const trimmed = raw
    .trim()
    .replace(/^(?:esmaspäev|teisipäev|kolmapäev|neljapäev|reede|laupäev|pühapäev|monday|tuesday|wednesday|thursday|friday|saturday|sunday),\s*/i, "")
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/i, "$1");

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (iso) {
    // Shape alone is not enough: run the same calendar round-trip toIsoDate
    // uses so an impossible day (e.g. 2026-02-30) is rejected instead of
    // passing straight through to a booking field. Return the ORIGINAL string
    // when valid so a well-formed ISO date is preserved byte-for-byte.
    return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) !== undefined ? trimmed : undefined;
  }

  const dotted = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/);
  if (dotted) {
    const [, day, month, year] = dotted;
    return toIsoDate(normalizeYearToken(year!), Number(month), Number(day));
  }

  const slashed = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (slashed) {
    const [, day, month, year] = slashed;
    return toIsoDate(normalizeYearToken(year!), Number(month), Number(day));
  }

  const dayFirstTextual = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/);
  if (dayFirstTextual) {
    const [, day, monthName, year] = dayFirstTextual;
    const month = MONTH_NAME_TO_NUMBER[monthName!.toLowerCase()];
    if (month) {
      return toIsoDate(Number(year), month, Number(day));
    }
  }

  const dayFirstTextualWithDot = trimmed.match(/^(\d{1,2})\.\s*([A-Za-zÀ-ž]{3,12})\s+(\d{4})$/u);
  if (dayFirstTextualWithDot) {
    const [, day, monthName, year] = dayFirstTextualWithDot;
    const month = MONTH_NAME_TO_NUMBER[monthName!.toLowerCase()];
    if (month) {
      return toIsoDate(Number(year), month, Number(day));
    }
  }

  const monthFirstTextual = trimmed.match(/^([A-Za-zÀ-ž]{3,12})\s+(\d{1,2}),?\s*(\d{4})$/u);
  if (monthFirstTextual) {
    const [, monthName, day, year] = monthFirstTextual;
    const month = MONTH_NAME_TO_NUMBER[monthName!.toLowerCase()];
    if (month) {
      return toIsoDate(Number(year), month, Number(day));
    }
  }

  return undefined;
}

interface ClassifiedAmountLine {
  line: string;
  inspectionLine: string;
  blockedAsReference: boolean;
  blockedAsReferenceInInspection: boolean;
  amounts: number[];
  pickedGross?: number;
  pickedVat?: number;
  hasCurrencyKeyword: boolean;
  hasTotalLikeLabel: boolean;
  hasNetLikeLabel: boolean;
  hasVatAmountLabel: boolean;
  /** The VAT label is on the amount's OWN line, not only on the next line of the inspection window. */
  hasOwnLineVatLabel: boolean;
  score: number;
  /** R5/R6: the row's three amount tokens form this unique a + b = c. */
  rowTriple?: { sum: number; parts: [number, number] };
}

// Column titles of an item table, from the NON_AMOUNT_COLUMN_HEADER_RE
// vocabulary plus the amount-column titles that follow it ("KM %", "KMga").
const TABLE_COLUMN_WORD_RE =
  /(?<![\p{L}])(kirjeldus|description|kood|code|nimetus|toode|item|product|kogus|qty|quantity|ühik\p{L}*|unit|hind|price|km\s*%|kmga|summa)(?![\p{L}])/giu;

/** At least three distinct column titles on one line: an item-table header row. */
function isTableColumnHeaderLine(line: string): boolean {
  const words = new Set([...line.matchAll(TABLE_COLUMN_WORD_RE)].map(match => match[1]!.toLowerCase().replace(/\s+/g, "")));
  return words.size >= 3;
}

function classifyLine(lines: string[], index: number): ClassifiedAmountLine {
  const line = lines[index]!;
  // Pass the whole document as locale context so a bare "1,234" is disambiguated
  // by dot-/comma-decimal siblings on OTHER lines, not just this one (#2).
  const documentContext = lines.join("\n");
  const inspectionLine = buildAmountInspectionLine(lines, index);
  const inspectionLower = inspectionLine.toLowerCase();
  const lineLower = line.toLowerCase();
  const blockedAsReference = RECEIPT_REFERENCE_LINE_RE.test(lineLower);
  const blockedAsReferenceInInspection = RECEIPT_REFERENCE_LINE_RE.test(inspectionLine);
  const hasCurrencyKeyword = RECEIPT_CURRENCY_PATTERNS.some(currency => currency.pattern.test(line));
  // A table column-header row ("… Ühik Kogus hind Kokku KM KM % KMga") names
  // columns; its "Kokku" is a column title, not a total label (#5).
  const hasTotalLikeLabel = RECEIPT_TOTAL_LABEL_RE.test(lineLower) && !isTableColumnHeaderLine(line);
  const hasNetLikeLabel = RECEIPT_NET_LABEL_RE.test(lineLower);
  const hasVatAmountLabel = isVatAmountLine(inspectionLine);
  const hasOwnLineVatLabel = isVatAmountLine(line);
  // Resolved BEFORE the amounts so a VAT-total line can retain an explicit zero
  // (H11). Scoped to isExplicitVatTotalLine — NOT hasVatAmountLabel, which is
  // both wider (its "incl. VAT" branch matches component lines) and computed
  // over the inspection window (this line plus the NEXT one). Either would
  // retain a zero on a line that does not state the document's VAT.
  // Everything read here comes from `line`, never from the amounts, so
  // resolving it first changes ordering only, not any value.
  // Textual dates ("30. sept 2026") are blanked first so a billing-period day
  // number cannot become an amount candidate.
  // Exchange-rate figures are blanked the same way (F-GROSSPICKER): a rate is
  // never the gross, and on a DCC slip its currency mark made it win.
  // Bare year tokens are blanked the same way (#5): a year is never the gross.
  const amountTokens = extractAmountTokensFromLine(blankBareYearTokens(blankExchangeRateNumbers(line.replace(TEXTUAL_DATE_IN_LINE_RE, " "))), documentContext, {
    includeZero: isExplicitVatTotalLine(line),
  });
  const amounts = [...new Set(amountTokens)];
  const deDatedAmounts = amounts.filter(amount => !isLikelyYearAmount(amount, line));
  const filteredAmounts = (deDatedAmounts.length > 0 ? deDatedAmounts : amounts).filter(amount =>
    !(Number.isInteger(amount) && amount >= 1000 && !hasCurrencyKeyword && !hasTotalLikeLabel),
  );

  if (filteredAmounts.length === 0) {
    return {
      line,
      inspectionLine,
      blockedAsReference,
      blockedAsReferenceInInspection,
      amounts: [],
      hasCurrencyKeyword,
      hasTotalLikeLabel,
      hasNetLikeLabel,
      hasVatAmountLabel,
      hasOwnLineVatLabel,
      score: 0,
    };
  }

  // R5/R6: a row of exactly three amount tokens forming a unique a + b = c.
  const rowTriple = amountTokens.length === 3 && filteredAmounts.length === 3 ? uniqueAmountTriple(filteredAmounts) : undefined;
  // R6: a total-labelled (not net-labelled) row's gross is the triple's sum,
  // not its last or nearest amount ("Kokku € 483.07 115.93 599.00").
  const pickedGross = rowTriple && hasTotalLikeLabel && !hasNetLikeLabel
    ? rowTriple.sum
    : filteredAmounts.length > 1 && (RECEIPT_VAT_LABEL_RE.test(inspectionLower) || /\b(?:sisaldab|including|incl\.?)\b/i.test(inspectionLine))
      ? Math.max(...filteredAmounts)
      : filteredAmounts[filteredAmounts.length - 1];
  const vatCandidates = filteredAmounts.filter(amount => ![...inspectionLine.matchAll(/(\d{1,2}(?:[.,]\d+)?)\s*%/g)]
    .map(match => parseAmount(match[1] ?? ""))
    .some(rate => rate !== undefined && Math.abs(rate - amount) < 0.001));
  // Guard against a narrow VAT misread: when the %-rate filter above discards every candidate
  // except one, and that survivor equals the largest amount on the line, the "VAT" is almost
  // certainly the gross total (e.g. "Kokku 100 EUR KM 20%" → 20 excluded as rate, leaving 100).
  // Keep lastVatCandidate in that case so totalVat falls through to the later gross − net
  // reconciliation. Lines without a %-rate exclusion (e.g. "Tax 1 €3.96 €3.96") are unaffected.
  const tripleVat = rowTriple && isVatAmountLine(line) ? vatOfAmountTriple(filteredAmounts, line) : undefined;
  const lastVatCandidate = tripleVat ?? vatCandidates[vatCandidates.length - 1];
  const filteredByPercentRate = vatCandidates.length < filteredAmounts.length;
  const pickedVat = lastVatCandidate !== undefined &&
    (!filteredByPercentRate || filteredAmounts.length <= 1 || lastVatCandidate < Math.max(...filteredAmounts))
    ? lastVatCandidate
    : undefined;
  const score = !blockedAsReference && hasTotalLikeLabel
    ? scoreExplicitGrossCandidate(inspectionLine, line, hasCurrencyKeyword, hasTotalLikeLabel)
    : 0;

  return {
    line,
    inspectionLine,
    blockedAsReference,
    blockedAsReferenceInInspection,
    amounts: filteredAmounts,
    pickedGross,
    pickedVat,
    hasCurrencyKeyword,
    hasTotalLikeLabel,
    hasNetLikeLabel,
    hasVatAmountLabel,
    hasOwnLineVatLabel,
    score,
    ...(rowTriple ? { rowTriple } : {}),
  };
}

function layoutItemPageNum(item: LayoutTextItem): number {
  return item.pageNum ?? 1;
}

function layoutCenterX(item: LayoutTextItem): number {
  return item.x + item.width / 2;
}

function groupLayoutRows(textItems: readonly LayoutTextItem[], tolerance = { heights: 0.7, min: 4 }): LayoutRow[] {
  const rows: LayoutRow[] = [];
  const rowsByPageBucket = new Map<number, Map<number, LayoutRow[]>>();
  const bucketByRow = new Map<LayoutRow, number>();
  const maxRowHeightByPage = new Map<number, number>();
  const sortedItems = [...textItems]
    .filter(item => clampTextLine(item.text).length > 0)
    .sort((a, b) =>
      layoutItemPageNum(a) - layoutItemPageNum(b) ||
      a.y - b.y ||
      a.x - b.x,
    );

  for (const item of sortedItems) {
    const pageNum = layoutItemPageNum(item);
    const pageBuckets = rowsByPageBucket.get(pageNum) ?? new Map<number, LayoutRow[]>();
    const itemBucket = Math.round(item.y / 10);
    const maxPageHeight = Math.max(maxRowHeightByPage.get(pageNum) ?? 0, item.height);
    const bucketRange = Math.max(1, Math.ceil(Math.max(tolerance.min, maxPageHeight * tolerance.heights) / 10) + 1);
    const candidateRows = Array.from({ length: bucketRange * 2 + 1 }, (_entry, index) => itemBucket - bucketRange + index)
      .flatMap(bucket => pageBuckets.get(bucket) ?? []);
    const row = candidateRows
      .find(candidate => Math.abs(candidate.y - item.y) <= Math.max(tolerance.min, Math.max(candidate.maxHeight, item.height) * tolerance.heights));

    if (row) {
      row.items.push(item);
      row.items.sort((a, b) => a.x - b.x);
      row.y = row.items.reduce((sum, rowItem) => sum + rowItem.y, 0) / row.items.length;
      row.maxHeight = Math.max(row.maxHeight, item.height);
      const previousBucket = bucketByRow.get(row);
      const nextBucket = Math.round(row.y / 10);
      if (previousBucket !== undefined && previousBucket !== nextBucket) {
        const previousRows = pageBuckets.get(previousBucket);
        if (previousRows) pageBuckets.set(previousBucket, previousRows.filter(candidate => candidate !== row));
        pageBuckets.set(nextBucket, [...(pageBuckets.get(nextBucket) ?? []), row]);
        bucketByRow.set(row, nextBucket);
      }
      maxRowHeightByPage.set(pageNum, Math.max(maxRowHeightByPage.get(pageNum) ?? 0, row.maxHeight));
    } else {
      const newRow: LayoutRow = { pageNum, y: item.y, maxHeight: item.height, items: [item] };
      rows.push(newRow);
      pageBuckets.set(itemBucket, [...(pageBuckets.get(itemBucket) ?? []), newRow]);
      rowsByPageBucket.set(pageNum, pageBuckets);
      bucketByRow.set(newRow, itemBucket);
      maxRowHeightByPage.set(pageNum, Math.max(maxRowHeightByPage.get(pageNum) ?? 0, item.height));
    }
  }

  return rows.sort((a, b) => a.pageNum - b.pageNum || a.y - b.y);
}

function assignLayoutColumns(rows: readonly LayoutRow[]): Map<LayoutTextItem, number> {
  const columnsByPage = new Map<number, LayoutColumn[]>();
  const columnByItem = new Map<LayoutTextItem, number>();
  const items = rows
    .flatMap(row => row.items)
    .sort((a, b) =>
      layoutItemPageNum(a) - layoutItemPageNum(b) ||
      layoutCenterX(a) - layoutCenterX(b),
    );

  for (const item of items) {
    const pageNum = layoutItemPageNum(item);
    const centerX = layoutCenterX(item);
    const columns = columnsByPage.get(pageNum) ?? [];
    const match = columns.find(column => Math.abs(column.centerX - centerX) <= 35);
    if (match) {
      match.centerX = (match.centerX * match.count + centerX) / (match.count + 1);
      match.count += 1;
      columnByItem.set(item, match.index);
    } else {
      const column: LayoutColumn = { index: columns.length, centerX, count: 1 };
      columns.push(column);
      columnsByPage.set(pageNum, columns);
      columnByItem.set(item, column.index);
    }
  }

  return columnByItem;
}

// "with VAT" gross indicators that also trip the VAT-word regex (`km` inside
// `km-ga`, `käibemaks` inside `käibemaksuga`). These name the *gross* amount
// (sum *including* VAT), so they must never be pulled to total_vat.
const RECEIPT_GROSS_WITH_VAT_RE = /(km-ga|käibemaksuga|koos\s+km|sis(\.|aldab)?\s*(km|käibemaks)|with\s+vat|incl(\.|uding)?\s*vat|vat\s*incl(\.|uded)?)/i;

// Exported for unit tests.
export function classifyLayoutAmountLabel(text: string): AmountField | undefined {
  if (RECEIPT_NET_LABEL_RE.test(text)) return "total_net";
  const grossWithVat = RECEIPT_GROSS_WITH_VAT_RE.test(text);
  // A summary line that explicitly names VAT ("Käibemaks kokku") also contains a
  // TOTAL word ("kokku"). Test VAT before TOTAL when a genuine VAT word is
  // present so the bottom VAT summary is not misclassified as gross — but let an
  // explicit "with VAT" gross indicator ("summa (km-ga)", "Tasuda (sis. KM)")
  // stay gross.
  if (RECEIPT_VAT_LABEL_RE.test(text) && !grossWithVat) return "total_vat";
  if (RECEIPT_TOTAL_LABEL_RE.test(text)) return "total_gross";
  // A "with VAT" gross indicator names the gross amount even with no TOTAL word
  // ("Hind käibemaksuga"); it must win over the trailing VAT fallback below so
  // the guard is not contradicted by a same-line VAT word.
  if (grossWithVat) return "total_gross";
  if (RECEIPT_VAT_LABEL_RE.test(text)) return "total_vat";
  return undefined;
}

function mergeLayoutTextItems(items: readonly LayoutTextItem[]): LayoutTextItem {
  const first = items[0]!;
  const minX = Math.min(...items.map(item => item.x));
  const minY = Math.min(...items.map(item => item.y));
  const maxX = Math.max(...items.map(item => item.x + item.width));
  const maxY = Math.max(...items.map(item => item.y + item.height));
  const confidences = items
    .map(item => item.confidence)
    .filter((value): value is number => value !== undefined && Number.isFinite(value));

  return {
    text: items.map(item => clampTextLine(item.text)).join(" "),
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
    pageNum: first.pageNum,
    ...(confidences.length > 0 ? { confidence: Math.min(...confidences) } : {}),
  };
}

// R1: a header span led by a word naming a non-amount column ("Kirjeldus",
// "Kogus", "IMEI") is anchored at that column, not at the label's. Such a span
// is no label source; the label words later in it keep their own cells.
const NON_AMOUNT_COLUMN_HEADER_RE =
  /^(?:kirjeldus|description|kood|code|nimetus|toode|toote\s+nimi|item|product|kogus|qty|quantity|ühik\p{L}*|unit|periood|period|kuupäevad|vahemik|ean|imei|serial|sku|tellimus)(?![\p{L}])/iu;

function buildLayoutTextCells(row: LayoutRow, columnByItem: ReadonlyMap<LayoutTextItem, number>): LayoutTextCell[] {
  const cells: LayoutTextCell[] = [];
  const textItems = row.items.filter(item => extractAmountsFromLine(item.text).length === 0);

  for (let start = 0; start < textItems.length; start++) {
    for (let end = start; end < Math.min(textItems.length, start + 4); end++) {
      const span = textItems.slice(start, end + 1);
      const merged = mergeLayoutTextItems(span);
      const columnIndex = columnByItem.get(span[0]!);
      if (columnIndex === undefined) continue;
      if (NON_AMOUNT_COLUMN_HEADER_RE.test(clampTextLine(span[0]!.text).trim())) continue;
      cells.push({
        text: merged.text,
        item: merged,
        row,
        columnIndex,
        centerX: layoutCenterX(merged),
      });
    }
  }

  return cells;
}

// G4: a label naming an identifier, ending right before its value ("Reg. nr",
// "Telefon:", "Viitenumber", "Postiindeks").
const LAYOUT_IDENTIFIER_LABEL_RE =
  /(?<![\p{L}\d])(?:reg\.?\s*(?:nr|kood|code)|registrikood|registry\s*code|(?:company|registration)\s*(?:number|nr|no)|kmkr|vat\s*(?:nr|number|no|id)|tax\s*id|viite\p{L}*|viitenr|reference|ref|konto|account|a\/a|iban|swift|bic|tel\p{L}*|phone|mob\p{L}*|fax|nr|no|number|kood|code|id|\p{L}*indeks|zip|postal\s*code)\.?[\s:#-]*$/iu;

// A word naming an amount ("Summa", "Kokku", "VAT"): a label span holding one
// is an amount label, whatever identifier word it also holds ("Summa nr").
const AMOUNT_WORD_RE =
  /(?<![\p{L}\d])(?:summa\p{L}*|kokku\p{L}*|total\p{L}*|subtotal|amount\p{L}*|sum|hind\p{L}*|price|km|käibemaks\p{L}*|vat|tax|tasuda|tasumisele|tasumiseks|tasutud|makstud|paid|netto|neto|net|bruto|brutto|gross|due|balance|eur|usd)(?![\p{L}\d])/iu;

/** An identifier label ending the span, and no amount word anywhere in it. */
function isIdentifierLabelSpan(span: string): boolean {
  return LAYOUT_IDENTIFIER_LABEL_RE.test(span) && !AMOUNT_WORD_RE.test(span);
}

/**
 * G4: positive evidence that an over-maximum integer cell is an identifier,
 * not an amount: a date, an IBAN, a phone number, digits inside words or
 * glued to letters ("Tartu 51013", "MA2600009"), or an identifier label left
 * of it on its row or heading its column.
 */
function isLayoutIdentifierCell(item: LayoutTextItem, row: LayoutRow, rows: readonly LayoutRow[]): boolean {
  const text = clampTextLine(item.text);
  if (/\d{1,4}[./-]\d{1,2}[./-]\d{1,4}/.test(text) || isValidIban(text.replace(/\s+/g, "")) || /^\s*\+|\(\d+\)/.test(text)) return true;
  const words = text.replace(/\b[A-Z]{3}\b/g, code => ISO_4217_CURRENCY_CODE_SET.has(code) ? " " : code).replace(/\beur\p{L}*/giu, " ");
  if (/\p{L}/u.test(words)) return true;
  const left = row.items.filter(other => other.x + other.width <= item.x + 1).sort((a, b) => b.x - a.x)[0];
  if (left && isIdentifierLabelSpan(clampTextLine(left.text))) return true;
  // The column's heading: the nearest worded item above it ("Kood" over a
  // table's code column, "Reg. nr" over a footer value).
  const heading = rows
    .filter(other => other.pageNum === row.pageNum && other.y < row.y)
    .flatMap(other => other.items)
    .filter(other => other.x < item.x + item.width && item.x < other.x + other.width && /\p{L}/u.test(other.text))
    .sort((a, b) => b.y - a.y)[0];
  return heading !== undefined && isIdentifierLabelSpan(clampTextLine(heading.text));
}

const FOOTNOTE_BODY_RE = /^\s*\[(\d{1,2})\]\s+(.*)$/su;
const FOOTNOTE_REVERSE_CHARGE_RE = /reverse[\s-]*charge|p[öo]ördmaksustami|p[öo]ördk[äa]ibemaks/i;

function layoutRowText(row: LayoutRow): string {
  return [...row.items].sort((a, b) => a.x - b.x).map(item => clampTextLine(item.text)).join(" ");
}

/**
 * Okt 2026 finding 3: a row is a reverse-charge footnote BODY only when all
 * hold: it starts with a `[n]` marker that an earlier row references (a
 * standalone superscript item `[n]` or one following a value in its item, `0%[n]` / `0% [n]`), it
 * states reverse charge, it carries no amount of its own, and at least four
 * words follow the marker (a sentence, not a column header). Such a row is no
 * label for the column below it (a footer repeating the amount due).
 */
function isReverseChargeFootnoteBody(row: LayoutRow, rows: readonly LayoutRow[]): boolean {
  const match = FOOTNOTE_BODY_RE.exec(layoutRowText(row));
  if (!match) return false;
  const [, marker, body] = match;
  if (!FOOTNOTE_REVERSE_CHARGE_RE.test(body!)) return false;
  if (body!.split(/\s+/).filter(word => /\p{L}/u.test(word)).length < 4) return false;
  const markerToken = `[${marker}]`;
  const ownItems = [...row.items].sort((a, b) => a.x - b.x);
  if (ownItems.some((item, index) => {
    const text = clampTextLine(item.text);
    const withoutMarker = index === 0 ? text.replace(FOOTNOTE_BODY_RE, "$2") : text;
    return withoutMarker.trim() !== markerToken && extractAmountsFromLine(withoutMarker).length > 0;
  })) return false;
  return rows.some(other =>
    (other.pageNum < row.pageNum || (other.pageNum === row.pageNum && other.y < row.y)) &&
    !FOOTNOTE_BODY_RE.test(layoutRowText(other)) &&
    other.items.some(item => {
      const text = clampTextLine(item.text);
      // Standalone (`[1]`), attached (`0%[1]`) or after a space in the value's own item (`0% [1]`).
      return text.trim() === markerToken || text.includes(markerToken) && text.slice(0, text.indexOf(markerToken)).trim() !== "";
    }));
}

function buildLayoutCells(rows: readonly LayoutRow[], columnByItem: ReadonlyMap<LayoutTextItem, number>): {
  labels: LayoutLabelCell[];
  amounts: LayoutAmountCell[];
  /** Cells above MAX_RECEIPT_FALLBACK_AMOUNT: never bound, kept only as G4 evidence. */
  overMaxAmounts: LayoutAmountCell[];
  /** Over-maximum integer cells with identifier context: evidence only when a label binds them on its own row. */
  identifierOverMaxAmounts: LayoutAmountCell[];
} {
  const labels: LayoutLabelCell[] = [];
  const amounts: LayoutAmountCell[] = [];
  const overMaxAmounts: LayoutAmountCell[] = [];
  const identifierOverMaxAmounts: LayoutAmountCell[] = [];
  // Whole-document locale context so a bare "1,234" amount cell is disambiguated
  // by dot-/comma-decimal siblings elsewhere on the document, not just its own
  // cell (#2).
  const documentContext = rows
    .flatMap(row => row.items.map(item => clampTextLine(item.text)))
    .join("\n");

  for (const row of rows) {
    for (const item of row.items) {
      const text = clampTextLine(item.text);
      const columnIndex = columnByItem.get(item);
      if (columnIndex === undefined) continue;
      // R8: a number whose adjacent next item is a "%" sign ("24,0" | "%") is a rate.
      const nextItem = row.items.filter(other => other.x > item.x).sort((a, b) => a.x - b.x)[0];
      if (nextItem && /^\s*%/.test(nextItem.text) && nextItem.x - (item.x + item.width) <= Math.max(6, item.height)) continue;
      // #65 part 3: an OCR word that is only digits led by a zero ("0041") is a
      // fragment of an identifier the OCR split into words (an IBAN group, a
      // code), never an amount.
      if (item.confidence !== undefined && /^0\d+$/.test(text)) continue;

      for (const amount of extractAmountsFromLine(text, documentContext)) {
        if (isLikelyYearAmount(amount, text)) continue;
        const cell = { amount, item, row, columnIndex, centerX: layoutCenterX(item) };
        if (amount > MAX_RECEIPT_FALLBACK_AMOUNT) {
          // A money-shaped cell is always amount evidence; an integer cell
          // ("Grand total" over "60000") is too unless positively identified
          // as an identifier.
          if (moneyTokenValues(text).length > 0 || !isLayoutIdentifierCell(item, row, rows)) overMaxAmounts.push(cell);
          else identifierOverMaxAmounts.push(cell);
          continue;
        }
        amounts.push(cell);
      }
    }

    let footnoteBody: boolean | undefined;
    for (const cell of buildLayoutTextCells(row, columnByItem)) {
      const field = classifyLayoutAmountLabel(cell.text);
      if (field) {
        footnoteBody ??= isReverseChargeFootnoteBody(row, rows);
        labels.push({
          field,
          item: cell.item,
          row: cell.row,
          columnIndex: cell.columnIndex,
          centerX: cell.centerX,
          ...(footnoteBody ? { footnoteBody: true as const } : {}),
        });
      }
    }
  }

  return { labels, amounts, overMaxAmounts, identifierOverMaxAmounts };
}

function horizontalGap(left: LayoutTextItem, right: LayoutTextItem): number {
  if (right.x >= left.x + left.width) return right.x - (left.x + left.width);
  if (left.x >= right.x + right.width) return left.x - (right.x + right.width);
  return 0;
}

function findSameRowLayoutAmount(label: LayoutLabelCell, amounts: readonly LayoutAmountCell[]): LayoutAmountCell | undefined {
  const sameRowAmounts = amounts
    .filter(amount => amount.row === label.row && amount.item !== label.item);
  const labelRightEdge = label.item.x + label.item.width;
  const rightSideAmounts = sameRowAmounts.filter(amount => amount.item.x >= labelRightEdge);
  const isVatRateBreakdown = label.field === "total_vat" &&
    /\b(?:km|käibemaks|vat)\s*\d{1,2}(?:[.,]\d+)?\s*%/i.test(label.item.text);
  // #7: a percentage-rate row has its base and VAT in separate columns, so
  // its VAT is the rightmost amount. Summary labels keep the normal nearest
  // right-side binding, which selects their own VAT column rather than the
  // following gross-total column.
  const candidates = rightSideAmounts.length > 0 ? rightSideAmounts : sameRowAmounts;

  // R5/R6: exactly three amount tokens on the row forming a unique triple bind
  // a total label to the sum and a VAT-rate label to the part matching its
  // stated rate. Anything else keeps the binding below.
  // The whole row counts, including amounts left of the label and in the
  // label text: a fourth amount anywhere on the row is disagreeing evidence.
  // Only a proven identifier ("Arve nr MA2600009") is not another amount.
  const rowTokenCount = () => label.row.items.reduce((count, item) =>
    count + extractAmountTokensFromLine(blankProvenIdentifiers(clampTextLine(item.text))).length, 0);
  if (candidates.length === 3 && rowTokenCount() === 3) {
    const values = candidates.map(candidate => candidate.amount);
    const bound = label.field === "total_gross"
      ? uniqueAmountTriple(values)?.sum
      : label.field === "total_vat" ? vatOfAmountTriple(values, label.item.text) : undefined;
    if (bound !== undefined) return candidates.find(candidate => candidate.amount === bound);
  }

  // #3: on a multi-rate breakdown row "KM 24% | 10.00 | 2.40" the taxable base
  // is printed before the VAT amount, so the VAT column is the RIGHTMOST amount,
  // not the nearest one. Binding a total_vat label to the nearest amount would
  // pick the base (10.00) and later sum bases instead of VAT. Bind total_vat to
  // the rightmost same-row amount; single-amount rows ("KM 24% 2.38") are
  // unaffected (rightmost = only amount). Other fields keep nearest-column
  // binding.
  if (isVatRateBreakdown && candidates.length > 1) {
    return [...candidates].sort((a, b) =>
      (b.item.x + b.item.width) - (a.item.x + a.item.width) ||
      b.centerX - a.centerX,
    )[0];
  }

  return candidates
    .sort((a, b) =>
      horizontalGap(label.item, a.item) - horizontalGap(label.item, b.item) ||
      Math.abs(a.centerX - label.centerX) - Math.abs(b.centerX - label.centerX),
    )[0];
}

function findBelowColumnLayoutAmount(label: LayoutLabelCell, amounts: readonly LayoutAmountCell[]): LayoutAmountCell | undefined {
  return amounts
    .filter(amount =>
      amount.row.pageNum === label.row.pageNum &&
      amount.row.y > label.row.y &&
      amount.columnIndex === label.columnIndex,
    )
    .sort((a, b) =>
      a.row.y - b.row.y ||
      Math.abs(a.centerX - label.centerX) - Math.abs(b.centerX - label.centerX),
    )[0];
}

/**
 * R2: the monetary values printed on a label's own row — in the label text or
 * an item to its right — as two-decimal money tokens (percentages, dates,
 * identifiers and footnotes are not money tokens).
 */
function labelOwnRowMoneyValues(label: LayoutLabelCell): number[] {
  const labelRightEdge = label.item.x + label.item.width;
  return [label.item, ...label.row.items.filter(item => item.x >= labelRightEdge - 1)]
    .flatMap(item => moneyTokenValues(clampTextLine(item.text)));
}

/**
 * R2: a label whose own row already states its value does not search the
 * column below it (which would reach a footer BIC or bank code). A zero
 * suppresses only on a remaining-balance label: a zero total keeps searching
 * and is held as zero_total_stated.
 */
function hasOwnRowValue(label: LayoutLabelCell): boolean {
  const values = labelOwnRowMoneyValues(label);
  if (values.length === 0) return false;
  return values.some(value => value !== 0) || BALANCE_LABEL_RE.test(label.item.text);
}

function findLayoutAmountForLabel(label: LayoutLabelCell, amounts: readonly LayoutAmountCell[]): LayoutAmountCell | undefined {
  return findSameRowLayoutAmount(label, amounts) ??
    (hasOwnRowValue(label) || label.footnoteBody ? undefined : findBelowColumnLayoutAmount(label, amounts));
}

function shouldReplaceLayoutBinding(current: LayoutAmountCell | undefined, next: LayoutAmountCell): boolean {
  if (!current) return true;
  // Prefer the bottom-most binding for every field, not just total_gross. A
  // per-line VAT/net value in a table body (or a column header) can otherwise
  // lock the binding at the top of the page and shadow the authoritative bottom
  // summary line ("Käibemaks kokku"). The bottom-most summary is the total.
  return next.row.pageNum > current.row.pageNum ||
    (next.row.pageNum === current.row.pageNum && next.row.y > current.row.y);
}

function amountMetadataFromLayout(field: AmountField, cell: LayoutAmountCell): AmountProvenanceMetadata {
  return {
    field,
    value: cell.amount,
    source: "coordinate",
    textItem: cell.item,
    rationale: "layout_label_binding",
  };
}

// Exported for unit tests.
export function reconcileLayoutAmounts(bindings: ReadonlyMap<AmountField, LayoutAmountCell>, ocr: boolean): ExtractedAmountsWithMetadata | undefined {
  const grossBinding = bindings.get("total_gross");
  if (!grossBinding) return undefined;

  const netBinding = bindings.get("total_net");
  const vatBinding = bindings.get("total_vat");
  // Snapshot the label-bound amounts before reconciliation rewrites them (see
  // explicitAmountConflictCodes).
  const explicitAmounts: ExplicitAmountSnapshot = {
    net: netBinding?.amount,
    vat: vatBinding?.amount,
    gross: grossBinding.amount,
  };
  let totalGross = grossBinding.amount;
  let totalNet = netBinding?.amount;
  let totalVat = vatBinding?.amount;
  const grossMetadata = amountMetadataFromLayout("total_gross", grossBinding);
  let netMetadata = netBinding ? amountMetadataFromLayout("total_net", netBinding) : undefined;
  let vatMetadata = vatBinding ? amountMetadataFromLayout("total_vat", vatBinding) : undefined;

  // #5: validate layout VAT before reconciliation. A negative VAT can make an
  // otherwise self-consistent but impossible trio (100 - -5 = 105), so a
  // later mismatch-only guard would never run. Drop it before it can derive
  // an inflated net; text extraction may still supply a valid VAT afterwards.
  // A VAT above any rate's share of the gross (an item price under a VAT
  // heading) is dropped the same way.
  if (totalVat !== undefined && (totalVat < 0 || totalVat > totalGross || vatAboveAnyRateShare(totalVat, totalGross))) {
    totalVat = undefined;
    vatMetadata = undefined;
  }

  if (totalGross !== undefined && totalVat !== undefined) {
    const derivedNet = roundMoney(totalGross - totalVat);
    if (
      totalNet === undefined ||
      !readAmountsWithinCents(roundMoney(totalNet + totalVat), totalGross, 2)
    ) {
      totalNet = derivedNet;
      netMetadata = {
        field: "total_net",
        value: totalNet,
        source: "fallback",
        textItem: vatMetadata?.textItem ?? grossMetadata.textItem,
        rationale: "derived_from_gross_vat",
      };
    }
  }

  if (totalVat === undefined && totalGross !== undefined && totalNet !== undefined) {
    totalVat = roundMoney(totalGross - totalNet);
    vatMetadata = {
      field: "total_vat",
      value: totalVat,
      source: "fallback",
      textItem: netMetadata?.textItem ?? grossMetadata.textItem,
      rationale: "derived_from_gross_net",
    };
  }

  const provenance = [netMetadata, vatMetadata, grossMetadata]
    .filter((entry): entry is AmountProvenanceMetadata => entry !== undefined);
  const { codes: explicitAmountConflicts, notes } = explicitAmountConflictsOf(explicitAmounts, {
    net: totalNet,
    vat: totalVat,
    gross: totalGross,
  }, ocr);

  return {
    total_net: totalNet,
    total_vat: totalVat,
    total_gross: totalGross,
    vat_explicit: totalVat !== undefined && (vatBinding !== undefined || netBinding !== undefined),
    provenance,
    ...(notes.length > 0 ? { extraction_notes: notes } : {}),
    ...(explicitAmountConflicts.length > 0 ? { explicit_amount_conflicts: explicitAmountConflicts } : {}),
    ...(explicitAmounts.net !== undefined ? { explicit_net_candidates: [explicitAmounts.net] } : {}),
  };
}

// Exported for unit tests.
export function extractAmountsFromLayout(textItems: readonly LayoutTextItem[]): ExtractedAmountsWithMetadata | undefined {
  const rows = groupLayoutRows(textItems);
  if (rows.length === 0) return undefined;

  const columnByItem = assignLayoutColumns(rows);
  const { labels, amounts, overMaxAmounts, identifierOverMaxAmounts } = buildLayoutCells(rows, columnByItem);
  const bindings = new Map<AmountField, LayoutAmountCell>();
  const vatRowBindings = new Map<LayoutRow, { label: LayoutLabelCell; cell: LayoutAmountCell }>();
  // G4: the cell a label would bind if over-max cells were eligible. When that
  // is an over-max cell, the label's evidence is recorded instead of lost.
  const overMaxCells = new Set(overMaxAmounts);
  const allAmountCells = [...amounts, ...overMaxAmounts];
  const labelledAmountOverMax = labels.some(label => {
    if (labelOwnRowMoneyValues(label).some(value => Math.abs(value) > MAX_RECEIPT_FALLBACK_AMOUNT)) return true;
    const wouldBind = findLayoutAmountForLabel(label, allAmountCells);
    if (wouldBind !== undefined && overMaxCells.has(wouldBind)) return true;
    // A value an amount label binds on its own row is that label's amount,
    // whatever heading or label also marks it as an identifier: competing
    // readings hold.
    const direct = findSameRowLayoutAmount(label, [...allAmountCells, ...identifierOverMaxAmounts]);
    return direct !== undefined && identifierOverMaxAmounts.includes(direct);
  });
  // G5: a total row stating only zero amounts. The whole row is the label
  // text, so a word-split balance label ("Jäänud" | "tasuda") is recognised.
  const zeroTotalStated = rows.some(row => {
    const rowText = row.items.map(item => clampTextLine(item.text)).join(" ");
    return statesZeroTotal(rowText);
  });
  const holdFlags = {
    ...(labelledAmountOverMax ? { labelled_amount_over_max: true } : {}),
    ...(zeroTotalStated ? { zero_total_stated: true } : {}),
  };

  for (const label of labels) {
    const cell = findLayoutAmountForLabel(label, amounts);
    if (!cell) continue;
    if (label.field === "total_vat" && !vatRowBindings.has(label.row)) {
      vatRowBindings.set(label.row, { label, cell });
    }
    const current = bindings.get(label.field);
    if (shouldReplaceLayoutBinding(current, cell)) {
      bindings.set(label.field, cell);
    }
  }

  // Fix #2: on a multi-rate receipt with several per-rate VAT rows (e.g.
  // "KM 24% 2.38" + "KM 0% 0.00") and NO "kokku"/total VAT summary line, taking
  // the bottom-most row can silently understate VAT (bind to the 0% row). Sum the
  // distinct per-rate VAT rows instead so total_vat is the whole VAT charged.
  const bottomVat = bindings.get("total_vat");
  const hasVatSummaryLabel = [...vatRowBindings.values()].some(({ label }) => RECEIPT_TOTAL_LABEL_RE.test(label.item.text));
  if (bottomVat && vatRowBindings.size > 1 && !hasVatSummaryLabel) {
    // #3: sum only the cells that sit in the actual VAT column. On a breakdown
    // with both a taxable-base column and a VAT column ("KM 24% | 10.00 | 2.40",
    // "KM 0% | 5.00 | 0.00"), a 0%-rate row's 0.00 VAT is filtered out as a zero
    // amount, leaving only its BASE (5.00) bound to the row — summing that base
    // would inflate VAT (2.40 + 5.00 = 7.40). Anchor on the rightmost bound VAT
    // cell and sum only same-column cells; a row whose only bound cell is a base
    // in a left column contributes nothing (its true VAT was 0).
    const vatCells = [...vatRowBindings.values()].map(({ cell }) => cell);
    const rightmostVatCell = vatCells.reduce((best, cell) =>
      (cell.item.x + cell.item.width) > (best.item.x + best.item.width) ? cell : best,
    );
    const summed = roundMoney(
      vatCells
        .filter(cell => cell.columnIndex === rightmostVatCell.columnIndex)
        .reduce((total, cell) => total + cell.amount, 0),
    );
    // Coherence guard: only accept the summed VAT when it is plausible against
    // the gross total. A summed VAT that swallows most of (or exceeds) the gross
    // cannot be right — keep the single bottom-most VAT binding and let
    // reconciliation/text fallbacks supply a consistent value instead of
    // emitting an inflated VAT.
    const grossAmount = bindings.get("total_gross")?.amount;
    const summedIsCoherent = grossAmount === undefined ||
      grossAmount <= 0 ||
      summed < grossAmount;
    if (summedIsCoherent) {
      bindings.set("total_vat", { ...bottomVat, amount: summed });
    }
  }

  const reconciled = reconcileLayoutAmounts(bindings, isOcrDominant(textItems));
  // Without a gross binding the hold flags still travel (merged into the text
  // result by extractAmountsWithMetadata).
  if (!reconciled) return Object.keys(holdFlags).length > 0 ? { provenance: [], ...holdFlags } : undefined;
  return { ...reconciled, ...holdFlags };
}

// Exported for unit tests.
export function mergeLayoutAmounts(layoutAmounts: ExtractedAmountsWithMetadata, textAmounts: ExtractedAmountsWithMetadata): ExtractedAmountsWithMetadata {
  const grossValuesDisagree = layoutAmounts.total_gross !== undefined &&
    textAmounts.total_gross !== undefined &&
    !readAmountsWithinCents(layoutAmounts.total_gross, textAmounts.total_gross, 2);
  const textGrossIsPlausible = layoutAmounts.total_gross !== undefined &&
    textAmounts.total_gross !== undefined &&
    Math.abs(textAmounts.total_gross) <= MAX_RECEIPT_FALLBACK_AMOUNT &&
    (layoutAmounts.total_gross === 0 || textAmounts.total_gross === 0 || Math.sign(layoutAmounts.total_gross) === Math.sign(textAmounts.total_gross));
  const preferTextGross = grossValuesDisagree && textGrossIsPlausible;
  const explicitAmountConflicts = [...new Set([
    ...(layoutAmounts.explicit_amount_conflicts ?? []),
    ...(textAmounts.explicit_amount_conflicts ?? []),
  ])];
  const explicitNetCandidates = [...(layoutAmounts.explicit_net_candidates ?? []), ...(textAmounts.explicit_net_candidates ?? [])];
  const mergedProvenance = preferTextGross
    ? layoutAmounts.provenance.filter(entry => entry.field !== "total_gross")
    : [...layoutAmounts.provenance];
  let totalNet = layoutAmounts.total_net;
  let totalVat = layoutAmounts.total_vat;
  const totalGross = preferTextGross ? textAmounts.total_gross : layoutAmounts.total_gross;
  const extractionNotes: string[] = [
    ...new Set([...(layoutAmounts.extraction_notes ?? []), ...(textAmounts.extraction_notes ?? [])]),
    ...(preferTextGross && layoutAmounts.total_gross !== undefined && textAmounts.total_gross !== undefined
      ? [`layout_total_gross_${layoutAmounts.total_gross}_disagreed_with_text_total_gross_${textAmounts.total_gross}_text_preferred`]
      : []),
  ];

  const addTextField = (field: AmountField, value: number | undefined) => {
    if (value === undefined) return;
    const metadata = textAmounts.provenance.find(entry => entry.field === field && Math.abs(entry.value - value) < 0.001);
    if (metadata) mergedProvenance.unshift(metadata);
  };

  const dropProvenance = (field: AmountField) => {
    const index = mergedProvenance.findIndex(entry => entry.field === field);
    if (index >= 0) mergedProvenance.splice(index, 1);
  };

  if (preferTextGross) {
    addTextField("total_gross", totalGross);
  }

  // #1c: a layout VAT pinned to the wrong table column (e.g. a per-line VAT or a
  // header cell) can disagree with a correct explicit text VAT. Apply the same
  // conflict rule gross uses — prefer the plausible, explicitly-stated text VAT
  // when the two disagree, so a correct text VAT can override a wrong layout VAT.
  const vatValuesDisagree = totalVat !== undefined &&
    textAmounts.total_vat !== undefined &&
    !readAmountsWithinCents(totalVat, textAmounts.total_vat, 2);
  const textVatIsPlausible = textAmounts.total_vat !== undefined &&
    textAmounts.vat_explicit === true &&
    totalGross !== undefined &&
    textAmounts.total_vat >= 0 &&
    textAmounts.total_vat <= totalGross &&
    !vatAboveAnyRateShare(textAmounts.total_vat, totalGross);
  if (vatValuesDisagree && textVatIsPlausible) {
    extractionNotes.push(`layout_total_vat_${totalVat}_disagreed_with_text_total_vat_${textAmounts.total_vat}_text_preferred`);
    dropProvenance("total_vat");
    totalVat = textAmounts.total_vat;
    addTextField("total_vat", totalVat);
  }

  // #2: after preferring the text gross (or overriding the VAT above) the layout
  // net can go stale — net + vat no longer equals the gross. Re-derive net from
  // the trusted gross and the vat; if the vat itself is implausible against the
  // new gross, drop the stale layout net/vat so the text fallbacks below supply
  // consistent values.
  if (totalGross !== undefined && totalVat !== undefined) {
    const trioReconciles = totalNet !== undefined &&
      readAmountsWithinCents(roundMoney(totalNet + totalVat), totalGross, 2);
    if (!trioReconciles) {
      // #5: a negative layout VAT (e.g. -5 against gross 100) is implausible —
      // re-deriving net from it (net = 105) keeps the bad VAT and inflates net.
      // Only re-derive net when the VAT is within [0, gross]; otherwise drop the
      // stale layout net+vat so the text fallbacks below supply consistent
      // values.
      if (totalVat >= 0 && totalVat <= totalGross && !vatAboveAnyRateShare(totalVat, totalGross)) {
        totalNet = roundMoney(totalGross - totalVat);
        dropProvenance("total_net");
        mergedProvenance.unshift({
          field: "total_net",
          value: totalNet,
          source: "fallback",
          textItem: mergedProvenance.find(entry => entry.field === "total_vat")?.textItem
            ?? mergedProvenance.find(entry => entry.field === "total_gross")?.textItem,
          rationale: "derived_from_gross_vat",
        });
      } else {
        dropProvenance("total_net");
        dropProvenance("total_vat");
        totalNet = undefined;
        totalVat = undefined;
      }
    }
  }

  if (totalNet === undefined && textAmounts.total_net !== undefined && totalGross !== undefined && textAmounts.total_net <= totalGross) {
    totalNet = textAmounts.total_net;
    addTextField("total_net", totalNet);
  }

  if (totalVat === undefined && textAmounts.total_vat !== undefined && totalGross !== undefined && textAmounts.total_vat <= totalGross &&
    !vatAboveAnyRateShare(textAmounts.total_vat, totalGross)) {
    totalVat = textAmounts.total_vat;
    addTextField("total_vat", totalVat);
  }

  return {
    total_net: totalNet,
    total_vat: totalVat,
    total_gross: totalGross,
    // vat_explicit must reflect the FINAL total_vat: only true when a total_vat
    // survives AND came from an explicit source. When the trio-drop branch above
    // clears total_vat, a stale layout vat_explicit must not leak through.
    vat_explicit: totalVat !== undefined && (layoutAmounts.vat_explicit || textAmounts.vat_explicit === true),
    provenance: mergedProvenance,
    ...(extractionNotes.length > 0 ? { extraction_notes: extractionNotes } : {}),
    ...(grossValuesDisagree ? { total_gross_conflict: true } : {}),
    // The UNION of both paths' conflicts, whichever values were kept: a
    // conflict in the discarded path's labelled amounts must still hold the row.
    ...(explicitAmountConflicts.length > 0 ? { explicit_amount_conflicts: explicitAmountConflicts } : {}),
    ...(explicitNetCandidates.length > 0 ? { explicit_net_candidates: explicitNetCandidates } : {}),
    // Only the kept gross can be unlabelled; the layout gross is label-bound.
    ...(preferTextGross && textAmounts.gross_unlabelled ? { gross_unlabelled: true } : {}),
    ...mergedHoldFlags(layoutAmounts, textAmounts),
  };
}

/** G4 / G5 evidence from either path holds the row, whichever values were kept. */
function mergedHoldFlags(
  layoutAmounts: ExtractedAmountsWithMetadata,
  textAmounts: ExtractedAmountsWithMetadata,
): Pick<ExtractedAmountsWithMetadata, "labelled_amount_over_max" | "zero_total_stated"> {
  return {
    ...(layoutAmounts.labelled_amount_over_max || textAmounts.labelled_amount_over_max ? { labelled_amount_over_max: true } : {}),
    ...(layoutAmounts.zero_total_stated || textAmounts.zero_total_stated ? { zero_total_stated: true } : {}),
  };
}

// A reference / IBAN label with the identifier it labels ("Reference PO-555",
// "IBAN EE10 7700 7710 0578 2542", "Viitenumber 123").
const REFERENCE_LABEL_WITH_VALUE_RE = new RegExp(
  `(?:${RECEIPT_REFERENCE_LINE_RE.source})[\\s:.#-]*(?:[A-Z]{2}\\d{2}(?:\\s?[A-Z0-9]{4}){2,}(?:\\s?[A-Z0-9]{1,4})?|\\S+)?`,
  "gi",
);

/**
 * G4: a reference / IBAN label excludes only itself and the identifier it
 * labels. The rest of the line is read as a whole, so a total label keeps its
 * value across column gaps ("Grand total    60000    Reference PO-555"); a
 * value counts only after the line's first amount label, so a number before
 * it ("Tellimus 123456789    Kokku 10,00") is not that label's value.
 */
function referenceLineOverMax(line: string, overMax: (amount: number | undefined) => boolean): boolean {
  const remainder = clampTextLine(line.replace(REFERENCE_LABEL_WITH_VALUE_RE, " "));
  // The amount labels classifyLayoutAmountLabel reads; the first one's end.
  const labelEnds = [RECEIPT_TOTAL_LABEL_RE, RECEIPT_NET_LABEL_RE, RECEIPT_VAT_LABEL_RE, RECEIPT_GROSS_WITH_VAT_RE]
    .map(re => re.exec(remainder))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(match => match.index + match[0].length);
  if (labelEnds.length === 0) return false;
  const valueText = remainder.slice(Math.min(...labelEnds));
  return extractAmountsFromLine(valueText).some(amount => overMax(amount) && !isLikelyYearAmount(amount, valueText));
}

const OCR_STANDALONE_ZERO_LED_RE =
  /(?<![\d.,'\u2019])(?<!\d[ \t\u00A0\u202F\u2009])0\d+(?!\d|[.,'\u2019]\d|[ \t\u00A0\u202F\u2009]\d)/g;

function discoverTextAmountCandidates(text: string, ocr: boolean): TextAmountCandidates {
  const lines = text
    .split(/\r?\n/)
    .map(clampTextLine)
    .filter(Boolean)
    // OCR: a standalone zero-led whole number ("0041", "050") is an
    // identifier fragment or a misread amount, never a printed amount; it is
    // blanked (same length, line indexes kept) so the value goes missing and
    // is held, as in buildLayoutCells. A thousands group is not standalone:
    // a zero-led group after a digit and a space, NBSP, thin space, apostrophe,
    // dot or comma ("2 000", "1 050", "2'000", "2.000") or before another
    // digit group ("050 000") is kept.
    .map(line => ocr ? line
      .replace(/\b\d{4}([-\/])\d{2}\1\d{2}\b/g, match => " ".repeat(match.length))
      .replace(OCR_STANDALONE_ZERO_LED_RE, match => " ".repeat(match.length)) : line);

  let totalVat: number | undefined;
  let totalNet: number | undefined;
  let vatFromExplicitLine = false;
  // The VAT came from a line whose label is only on the NEXT line (the
  // inspection window). It is a fallback: a later line with its OWN VAT label
  // replaces it, and it never counts as explicit evidence.
  let vatFromNextLineOnly = false;
  let netFromExplicitLine = false;
  const fallbackCandidates: ReceiptAmountCandidate[] = [];
  const componentAmounts: number[] = [];
  const netLabelAmounts: number[] = [];
  let bestExplicitGrossCandidate: { amount: number; score: number; lineIndex: number } | undefined;
  const explicitGrossCandidates: Array<{ amount: number; score: number; lineIndex: number }> = [];
  let vatMetadata: AmountProvenanceMetadata | undefined;
  let netMetadata: AmountProvenanceMetadata | undefined;
  const classifiedLines = lines.map((_line, index) => classifyLine(lines, index));
  const documentContext = lines.join("\n");
  const documentCurrency = detectReceiptCurrency(text);
  const cardholderCurrency = detectCardholderCurrency(lines);
  const hasExplicitVatLine = classifiedLines.some(classified =>
    classified.hasVatAmountLabel &&
    !classified.blockedAsReferenceInInspection &&
    !RECEIPT_NET_LABEL_RE.test(classified.inspectionLine),
  );
  // G5: read before the amount loop, which skips zero-only lines.
  const zeroTotalStated = lines.some(line => statesZeroTotal(line));
  // G4: a labelled line's candidate above the fallback maximum is recorded
  // whether it is picked or filtered out; it is never silently accepted or
  // dropped. Candidates are the value the line's label would take (the picked
  // gross of a total line, the picked VAT of a VAT line, the net of a net
  // line) and the line's own two-decimal money tokens, which catch a value
  // the line filter discarded ("Summa km-ta 60 000,00").
  const overMax = (amount: number | undefined) => amount !== undefined && Math.abs(amount) > MAX_RECEIPT_FALLBACK_AMOUNT;
  const labelledAmountOverMax = classifiedLines.some((classified, index) => {
    if (classified.blockedAsReference) return referenceLineOverMax(lines[index]!, overMax);
    if (!classified.hasTotalLikeLabel && !classified.hasNetLikeLabel && !classified.hasOwnLineVatLabel) return false;
    return moneyTokenValues(classified.line).some(overMax) ||
      (classified.hasTotalLikeLabel && !classified.hasNetLikeLabel && overMax(classified.pickedGross)) ||
      (classified.hasOwnLineVatLabel && !classified.hasNetLikeLabel && overMax(classified.pickedVat)) ||
      (classified.hasNetLikeLabel && classified.amounts.length > 0 && overMax(Math.max(...classified.amounts)));
  });

  for (const [lineIndex, classified] of classifiedLines.entries()) {
    if (classified.amounts.length === 0 || classified.pickedGross === undefined) {
      continue;
    }

    const cardholderCurrencyMismatch = isCardholderCurrencyMismatch(classified.line, documentCurrency, cardholderCurrency);
    fallbackCandidates.push(...classified.amounts.map(amount => ({
      amount,
      lineIndex,
      blocked_as_reference: classified.blockedAsReference,
      // G3: only a currency mark next to THIS amount ranks it ("50,000 credits
      // 1 US$50.00": the mark belongs to 50.00, not to 50,000).
      has_currency_keyword: classified.hasCurrencyKeyword &&
        adjacentCurrenciesOfAmount(classified.line, amount, documentContext).size > 0,
      has_total_like_label: classified.hasTotalLikeLabel,
      likely_year_amount: isLikelyYearAmount(amount, classified.line),
      cardholder_currency_mismatch: cardholderCurrencyMismatch,
    })));

    if (
      !classified.blockedAsReference &&
      classified.hasTotalLikeLabel &&
      !classified.hasNetLikeLabel &&
      // "Total cardholder amount EUR 90.00" on a USD slip: the total belongs to
      // another currency, so it is left to the (demoted) fallback pick.
      !cardholderCurrencyMismatch
    ) {
      explicitGrossCandidates.push({ amount: classified.pickedGross, score: classified.score, lineIndex });
      if (!bestExplicitGrossCandidate || classified.score > bestExplicitGrossCandidate.score || (classified.score === bestExplicitGrossCandidate.score && classified.pickedGross > bestExplicitGrossCandidate.amount)) {
        bestExplicitGrossCandidate = { amount: classified.pickedGross, score: classified.score, lineIndex };
      }
    }

    // A zero VAT statement is authoritative only when it is the document's ONLY
    // VAT statement. A multi-rate table ("VAT zero rated 0.00" above "VAT
    // standard 24.00") states both, and the operative figure is the non-zero
    // one — strict first-wins would lock 0 and destroy the deduction. Upgrading
    // 0 -> non-zero is inert for pre-H11 behavior: totalVat is only ever
    // assigned from pickedVat here, and a zero pickedVat was unreachable while
    // extractAmountsFromLine filtered every zero, so this state is new to H11.
    const vatIsUpgradableZero = totalVat === 0 && classified.pickedVat !== 0;
    const replacesNextLineVat = vatFromNextLineOnly && classified.hasOwnLineVatLabel;
    if (
      (totalVat === undefined || vatIsUpgradableZero || replacesNextLineVat) &&
      classified.pickedVat !== undefined &&
      !classified.blockedAsReference &&
      classified.hasVatAmountLabel &&
      !classified.hasNetLikeLabel
    ) {
      totalVat = classified.pickedVat;
      vatFromExplicitLine = true;
      vatFromNextLineOnly = !classified.hasOwnLineVatLabel;
      vatMetadata = {
        field: "total_vat",
        value: totalVat,
        lineIndex,
        source: "label",
        rationale: "line_score",
      };
    }

    // A net-labelled summary row. Only a positively identified item row is
    // left out: its net, a zero VAT and its own exempt marker, then the same
    // amount as its gross ("Remondifond … 17.70 0.00 KM-ta 17.70", the #5c
    // item line). Any other money before the label ("Ettemaks 10,00 KM-ta
    // 200,00") keeps it, and every amount on the row is a candidate
    // ("Netosumma 100,00 Vahesumma 162,45" keeps 100,00) except an amount
    // printed under the row's own VAT label ("Netosumma 162,45 Käibemaks
    // 30,02": 30,02 is the VAT, not a second net).
    const netLabel = classified.hasNetLikeLabel ? RECEIPT_NET_LABEL_RE.exec(classified.line) : null;
    const isExemptItemRow = netLabel !== null && MIXED_VAT_EXEMPT_ITEM_MARKER_RE.test(netLabel[0]) &&
      isExemptItemRowAround(classified.line.slice(0, netLabel.index), classified.line.slice(netLabel.index + netLabel[0].length));
    if (!classified.blockedAsReference && netLabel && classified.amounts.length > 0 && !isExemptItemRow) {
      netLabelAmounts.push(...amountsOutsideVatLabelSegments(classified.line, classified.amounts, documentContext));
    }

    if (
      totalNet === undefined &&
      !classified.blockedAsReference &&
      classified.hasNetLikeLabel
    ) {
      totalNet = Math.max(...classified.amounts);
      netFromExplicitLine = true;
      netMetadata = {
        field: "total_net",
        value: totalNet,
        lineIndex,
        source: "label",
        rationale: "line_score",
      };
    }

    if (
      !classified.blockedAsReference &&
      !classified.hasTotalLikeLabel &&
      RECEIPT_COMPONENT_LABEL_RE.test(classified.line.toLowerCase())
    ) {
      componentAmounts.push(classified.pickedGross);
    }
  }

  return {
    totalNet, totalVat, netMetadata, vatMetadata, netFromExplicitLine, vatFromExplicitLine, vatFromNextLineOnly,
    explicitGrossCandidates, bestExplicitGrossCandidate, fallbackCandidates, componentAmounts, netLabelAmounts,
    hasExplicitVatLine, zeroTotalStated, labelledAmountOverMax,
  };
}

function extractAmountsFromTextWithMetadata(text: string, ocr = false): ExtractedAmountsWithMetadata {
  return adjudicateTextAmounts(discoverTextAmountCandidates(text, ocr), ocr);
}

/**
 * R6b: net and VAT read from the document's total-row triple ("Kokku 20.00
 * 4.80 24.80") when the smaller part is a VAT rate in force on the invoice
 * date times the larger part. Weaker evidence than labelled rows, so only when
 * nothing else gave a net or a VAT: no labelled net / VAT row with an amount,
 * a labelled (not fallback, not conflicting) gross equal to the triple's sum,
 * every triple row of the document the same triple and one of them
 * total-labelled, and exactly one (net, VAT, rate) reading. Anything else
 * returns the amounts unchanged (gross-only, held as today). The supplier must
 * show a valid Estonian VAT number: a foreign invoice whose rate happens to
 * equal an Estonian one must not become Estonian input VAT.
 */
// Exported for unit tests.
export function withTotalRowTripleNetVat(
  amounts: ExtractedAmountsWithMetadata,
  text: string,
  invoiceDate: string | undefined,
  supplierVatNo: string | undefined,
): ExtractedAmountsWithMetadata {
  const gross = amounts.total_gross;
  if (
    gross === undefined || !isValidEeVatNumber(supplierVatNo) || amounts.total_net !== undefined || amounts.total_vat !== undefined ||
    amounts.gross_unlabelled || amounts.total_gross_conflict ||
    amounts.provenance.find(entry => entry.field === "total_gross")?.source === "fallback"
  ) {
    return amounts;
  }
  const rates = vatRatesInForceOn(invoiceDate).filter(rate => rate > 0);
  if (rates.length === 0) return amounts;
  // Same line numbering as extractAmountsFromTextWithMetadata.
  const lines = text.split(/\r?\n/).map(clampTextLine).filter(Boolean);
  const classified = lines.map((_line, index) => classifyLine(lines, index));
  if (classified.some(entry => entry.amounts.length > 0 && (entry.hasNetLikeLabel || entry.hasOwnLineVatLabel))) {
    return amounts;
  }
  const triples = classified.flatMap((entry, lineIndex) => entry.rowTriple ? [{ ...entry.rowTriple, entry, lineIndex }] : []);
  const tripleKey = (triple: { sum: number; parts: [number, number] }) =>
    [triple.sum, ...triple.parts].sort((a, b) => a - b).join("|");
  if (triples.length === 0 || new Set(triples.map(tripleKey)).size !== 1) return amounts;
  const totalRow = triples.find(({ entry }) => entry.hasTotalLikeLabel && !entry.hasNetLikeLabel && !entry.blockedAsReference);
  if (!totalRow || !readAmountsWithinCents(totalRow.sum, gross, 1)) return amounts;
  const [a, b] = totalRow.parts;
  const readings = ([[a, b], [b, a]] as const).flatMap(([net, vat]) => vat > 0 && vat < net
    ? rates.filter(rate => snapVatRate(net, vat, [rate]) !== undefined).map(rate => ({ net, vat, rate }))
    : []);
  if (readings.length !== 1) return amounts;
  const { net, vat, rate } = readings[0]!;
  const rationale = `derived_from_total_row_${rate}pct`;
  return {
    ...amounts,
    total_net: net,
    total_vat: vat,
    vat_explicit: false,
    provenance: [
      { field: "total_net", value: net, lineIndex: totalRow.lineIndex, source: "fallback", rationale },
      { field: "total_vat", value: vat, lineIndex: totalRow.lineIndex, source: "fallback", rationale },
      ...amounts.provenance,
    ],
  };
}

export function extractAmountsWithMetadata(text: string, textItems?: readonly LayoutTextItem[]): ExtractedAmountsWithMetadata {
  const textAmounts = extractAmountsFromTextWithMetadata(text, isOcrDominant(textItems));
  if (!textItems || textItems.length === 0) return textAmounts;
  const layoutAmounts = extractAmountsFromLayout(textItems);
  if (!layoutAmounts) return textAmounts;
  if (layoutAmounts.total_gross === undefined) return { ...textAmounts, ...mergedHoldFlags(layoutAmounts, textAmounts) };
  return mergeLayoutAmounts(layoutAmounts, textAmounts);
}

interface ExtractReceiptFieldsOptions {
  ownCompanyVat?: string;
  ownCompanyRegistryCode?: string;
  /** The active company's own name: a supplier candidate with its legal identity is the buyer, never the supplier. */
  ownCompanyName?: string;
  /** The active company's own bank-account IBANs, excluded from supplier_iban. */
  ownIbans?: readonly string[];
  /** Layout text items from the PDF parser for coordinate-based column classification. */
  textItems?: readonly LayoutTextItem[];
  /** Minimum OCR confidence reported by parser text items, when precomputed by the caller. */
  minOcrConfidence?: number;
  /** Parser reported likely missing OCR text for one or more OCR-needed pages. */
  partialOcrFailure?: boolean;
}

/**
 * Below this minimum OCR confidence (scale 0–1, verified empirically) a
 * document is flagged `low_ocr_confidence` and routed to review. Shared by the
 * single-PDF flow (`extract_pdf_invoice`) and the receipt-batch flow so both
 * gate on the same bar.
 */
export const LOW_OCR_CONFIDENCE_THRESHOLD = 0.6;

/**
 * #65 part 3: below this confidence (0–1) of the OCR word that a booked gross,
 * VAT or invoice date was read from (its field_provenance item), the document
 * is held (`low_field_ocr_confidence`), whatever the document minimum. Measured
 * on 40 scanned and 40 photographed invoices (2026-12-11): the lowest
 * confidence of any field of an automatically created document was 0.68, the
 * highest of a misread amount below it 0.61; right amounts sat at >= 0.75
 * except one at 0.51.
 */
export const LOW_FIELD_OCR_CONFIDENCE_THRESHOLD = 0.65;

/**
 * #65 part 3: below this confidence of the OCR word the invoice number was
 * read from, the number is reported in a note, never held: supplier, amount
 * and date identify the invoice, so a one-glyph slip (O/0/Q, I/1, S/5) is no
 * reason to hold (owner rule). Measured (2026-12-11): below 0.85 are 5 of 8
 * misread numbers on scans and 5 of 7 on photos, but only 1 of 27 and 3 of 20
 * right ones; 0.8 reports fewer misreads with the same right ones.
 */
export const LOW_INVOICE_NUMBER_OCR_CONFIDENCE_THRESHOLD = 0.85;

export function computeMinOcrConfidence(textItems: readonly LayoutTextItem[] | undefined): number | undefined {
  if (!textItems) return undefined;
  // An OCR item without digits whose every word its own page's text layer already prints
  // (a logo such as "Google" over a native "Google Cloud") adds nothing the
  // packet lacks, so its confidence says nothing about the document's values.
  // Only on pages where native text dominates: a scanned page keeps its full signal.
  const words = (text: string) => text.normalize("NFC").toLocaleLowerCase("et").split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const pages = new Map<number | undefined, { nativeWords: Set<string>; native: number; ocr: number }>();
  for (const item of textItems) {
    const page = pages.get(item.pageNum) ?? { nativeWords: new Set<string>(), native: 0, ocr: 0 };
    pages.set(item.pageNum, page);
    if (item.confidence === undefined) {
      page.native++;
      for (const word of words(item.text ?? "")) page.nativeWords.add(word);
    } else page.ocr++;
  }
  const repeatsTextLayer = (item: LayoutTextItem) => {
    const page = pages.get(item.pageNum)!;
    const itemWords = words(item.text ?? "");
    return page.native > page.ocr && !/\p{N}/u.test(item.text ?? "")
      && itemWords.length > 0 && itemWords.every(word => page.nativeWords.has(word));
  };
  const ocrItems = textItems.filter(item => item.confidence !== undefined && Number.isFinite(item.confidence) && !repeatsTextLayer(item));
  if (ocrItems.length === 0) return undefined;
  // Filter out very short text items (< 3 chars) — likely noise/logo artifacts
  // that carry stray low confidence and would trigger false low_ocr_confidence.
  const robustValues = ocrItems.filter(item => (item.text?.length ?? 0) >= 3).map(item => item.confidence!);
  // Too few robust items for a stable 10th-percentile: fall back to the minimum
  // of the robust (>=3 char) values so a stray low-confidence <3-char noise item
  // cannot dominate. Only use the unfiltered min when no robust item survives.
  if (robustValues.length < 5) {
    return Math.min(...(robustValues.length > 0 ? robustValues : ocrItems.map(item => item.confidence!)));
  }
  const sorted = [...robustValues].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.1)]!;
}

export function extractPdfIdentifiers(
  text: string,
  options?: ExtractReceiptFieldsOptions,
): Pick<ExtractedReceiptFields, "supplier_reg_code" | "supplier_vat_no" | "supplier_iban" | "ref_number" | "all_vat_candidates" | "all_reg_code_candidates" | "reg_code_rationale" | "vat_no_rationale" | "rejected_candidates" | "supplier_identifier_ambiguous" | "supplier_vat_candidates"> {
  const ids = extractIdentifiers(text, {
    excludeVat: options?.ownCompanyVat,
    excludeRegCode: options?.ownCompanyRegistryCode,
    excludeIban: options?.ownIbans,
    textItems: options?.textItems,
  });
  return {
    supplier_reg_code: ids.reg_code,
    supplier_vat_no: ids.vat_no,
    supplier_iban: ids.iban,
    ref_number: ids.ref_number,
    all_vat_candidates: ids.all_vat_candidates,
    all_reg_code_candidates: ids.all_reg_code_candidates,
    ...(ids.reg_code_rationale ? { reg_code_rationale: ids.reg_code_rationale } : {}),
    ...(ids.vat_no_rationale ? { vat_no_rationale: ids.vat_no_rationale } : {}),
    rejected_candidates: ids.rejected_candidates,
    ...(ids.supplier_identifier_ambiguous ? { supplier_identifier_ambiguous: true } : {}),
    ...(ids.supplier_vat_candidates ? { supplier_vat_candidates: ids.supplier_vat_candidates } : {}),
  };
}

interface SupplierNameLayoutCandidate {
  name: string;
  item: LayoutTextItem;
  marker: MarkerPosition;
  score: number;
}

const SUPPLIER_NAME_REGION_Y_WINDOW = 170;
const SUPPLIER_NAME_REGION_Y_ABOVE_WINDOW = 80;
const SUPPLIER_NAME_COLUMN_X_WINDOW = 90;

function layoutItemFontSize(item: LayoutTextItem): number {
  return item.fontSize ?? item.height;
}

function layoutItemSamePageAsMarker(item: LayoutTextItem, marker: MarkerPosition): boolean {
  return (item.pageNum ?? 1) === (marker.pageNum ?? 1);
}

function layoutItemColumnDistance(item: LayoutTextItem, marker: MarkerPosition): number {
  const markerCenter = marker.x + marker.width / 2;
  const itemCenter = item.x + item.width / 2;
  return Math.abs(itemCenter - markerCenter);
}

function isLayoutItemInSupplierRegion(
  item: LayoutTextItem,
  marker: MarkerPosition,
  markers: readonly MarkerPosition[],
): boolean {
  if (!layoutItemSamePageAsMarker(item, marker)) return false;
  const yDistance = item.y - marker.y;
  if (yDistance < -SUPPLIER_NAME_REGION_Y_ABOVE_WINDOW || yDistance > SUPPLIER_NAME_REGION_Y_WINDOW) return false;
  if (layoutItemColumnDistance(item, marker) > SUPPLIER_NAME_COLUMN_X_WINDOW) return false;
  if (yDistance < 0) {
    const buyerAbove = markers.some(m =>
      m.side === "buyer" &&
      layoutItemSamePageAsMarker(item, m) &&
      m.y <= item.y + 5 &&
      Math.abs((m.x + m.width / 2) - (item.x + item.width / 2)) <= 50,
    );
    return !buyerAbove;
  }
  return classifyByPosition({ x: item.x, y: item.y, pageNum: item.pageNum }, markers) === "supplier";
}

function scoreSupplierLayoutCandidate(
  item: LayoutTextItem,
  marker: MarkerPosition,
  buyerMarkers: readonly MarkerPosition[],
): number {
  const yDistance = Math.abs(item.y - marker.y);
  const fontScore = layoutItemFontSize(item) * 8;
  const proximityScore = Math.max(0, SUPPLIER_NAME_REGION_Y_WINDOW - yDistance) / 2;
  const columnScore = Math.max(0, SUPPLIER_NAME_COLUMN_X_WINDOW - layoutItemColumnDistance(item, marker)) / 2;
  const beforeBuyerScore = buyerMarkers.some(buyer =>
    layoutItemSamePageAsMarker(item, buyer) &&
    buyer.y > marker.y &&
    item.y < buyer.y
  ) ? 35 : 0;
  return fontScore + proximityScore + columnScore + beforeBuyerScore;
}

/**
 * Blank every whitespace-column segment (2+ spaces apart) that is the active
 * company itself — the buyer in a two-column "Saatja | Saaja" header — keeping
 * the column positions of the other segments.
 */
function blankOwnCompanySegments(rawLine: string, ownCompanyName: string | undefined): string {
  if (!ownCompanyName) return rawLine;
  return rawLine
    .split(/(\s{2,})/)
    .map(part => /^\s*$/.test(part) || !sameCompanyIdentity(clampTextLine(part), ownCompanyName) ? part : "")
    .join("");
}

/** cleanSupplierCandidate, rejecting a candidate that IS the active company. */
function cleanSupplierCandidateExcludingOwn(raw: string, ownCompanyName: string | undefined): string | undefined {
  const candidate = cleanSupplierCandidate(blankOwnCompanySegments(raw, ownCompanyName));
  return candidate && !(ownCompanyName && sameCompanyIdentity(candidate, ownCompanyName)) ? candidate : undefined;
}

function extractSupplierNameFromLayout(
  textItems: readonly LayoutTextItem[],
  ownCompanyName?: string,
): SupplierNameLayoutCandidate | undefined {
  const markers = buildIdentifierMarkers(textItems);
  const supplierMarkers = markers.filter(marker => marker.side === "supplier");
  if (supplierMarkers.length === 0) return undefined;

  const buyerMarkers = markers.filter(marker => marker.side === "buyer");
  const candidates: SupplierNameLayoutCandidate[] = [];

  for (const marker of supplierMarkers) {
    for (const item of textItems) {
      if (!isLayoutItemInSupplierRegion(item, marker, markers)) continue;
      const candidate = cleanSupplierCandidateExcludingOwn(item.text, ownCompanyName);
      if (!candidate) continue;
      candidates.push({
        name: candidate,
        item,
        marker,
        score: scoreSupplierLayoutCandidate(item, marker, buyerMarkers),
      });
    }
  }

  return candidates
    .sort((a, b) =>
      b.score - a.score ||
      layoutItemFontSize(b.item) - layoutItemFontSize(a.item) ||
      Math.abs(a.item.y - a.marker.y) - Math.abs(b.item.y - b.marker.y),
    )[0];
}

function extractSupplierNameFromText(
  text: string,
  fallbackFileName: string,
  ownCompanyName?: string,
  supplierRegCode?: string,
): string | undefined {
  const clean = (raw: string) => cleanSupplierCandidateExcludingOwn(raw, ownCompanyName);
  const rows = text
    .split(/\r?\n/)
    .map(raw => blankOwnCompanySegments(raw, ownCompanyName))
    .map(raw => ({ raw, line: clampTextLine(raw) }))
    .filter(row => row.line);
  const lines = rows.map(row => row.line);

  const extractRightmostColumnCandidate = (rawLine: string): string | undefined => {
    const segments = rawLine
      .split(/\s{2,}/)
      .map(clampTextLine)
      .filter(Boolean);
    if (segments.length < 2) return undefined;
    for (let index = segments.length - 1; index >= 1; index--) {
      const candidate = clean(segments[index] ?? "");
      if (candidate) return candidate;
    }
    return undefined;
  };

  for (let index = 0; index < rows.length; index++) {
    const line = rows[index]!.line;
    const previousLine = rows[index - 1]?.line ?? "";

    if (PURE_BUYER_LABEL_RE.test(previousLine)) {
      const rightmostColumnCandidate = extractRightmostColumnCandidate(rows[index]!.raw);
      if (rightmostColumnCandidate) return rightmostColumnCandidate;
    }

    // A3: "Näidis    Arve saaja": the column left of a bare buyer label is the
    // supplier block, even without a legal form — unless it is a label itself
    // ("Saatja:    Saaja:").
    const labelledColumns = rows[index]!.raw.split(/\s{2,}/).map(clampTextLine).filter(Boolean);
    if (
      labelledColumns.length === 2 &&
      PURE_BUYER_LABEL_RE.test(labelledColumns[1]!) &&
      !/:\s*$/.test(labelledColumns[0]!) &&
      !SUPPLIER_LABEL_RE.test(labelledColumns[0]!)
    ) {
      const leftColumnCandidate = clean(labelledColumns[0]!);
      if (leftColumnCandidate) return leftColumnCandidate;
    }

    const dualNameMatch = line.match(/^Nimi:\s*(.+?)\s+Nimi:\s*(.+)$/i);
    const sellerFromDualName = clean(dualNameMatch?.[2] ?? "");
    if (sellerFromDualName) return sellerFromDualName;

    // A supplier label in a RIGHT column with no value ("Buyer OÜ    Makse
    // saaja:"): the supplier is the same column of the next line.
    const columns = rows[index]!.raw.split(/\s{2,}/).map(clampTextLine);
    const labelColumn = columns.findIndex((segment, column) =>
      column > 0 && isSupplierLabel(segment) && clean(segment) === undefined);
    if (labelColumn > 0) {
      const nextColumns = rows[index + 1]?.raw.split(/\s{2,}/).map(clampTextLine) ?? [];
      const columnCandidate = clean(nextColumns[labelColumn] ?? "");
      if (columnCandidate) return columnCandidate;
    }

    if (isSupplierLabel(line)) {
      const labelledCandidate = clean(line);
      if (labelledCandidate) return labelledCandidate;

      const nextLineCandidate = clean(lines[index + 1] ?? "");
      if (nextLineCandidate) return nextLineCandidate;
    }
  }

  for (const line of lines) {
    const buyerMatch = line.match(/^(.*?)\b(?:bill to|invoice to)\b/i);
    const beforeBuyer = clean(buyerMatch?.[1] ?? "");
    if (beforeBuyer) return beforeBuyer;
  }

  // A trailing \b never matches after "Ü" (a non-word character to the regex
  // engine), so "Näidis OÜ" at the end of a line needs a letter look-ahead.
  const companyPattern = /\b(OÜ|OU|AS|MTÜ|FIE|UAB|SIA|LLC|LTD|GMBH|OY|AB|INC|LIMITED|TMI)(?![A-Za-zÀ-ž0-9])|(?<![\p{L}])(korteriühistu|hooneühistu|sihtasutus|mittetulundusühing|tulundusühistu)(?![\p{L}])/iu;
  // A2: a line bleeding over several whitespace columns ("Google    Google
  // Cloud EMEA Limited") is trimmed to the column holding the legal form the
  // pattern matched — the same entity, never a different one.
  const trimToLegalFormColumn = (raw: string, candidate: string): string => {
    const form = companyPattern.exec(candidate);
    if (!form) return candidate;
    let searchFrom = 0;
    for (const segment of raw.split(/\s{2,}/)) {
      const cleaned = clean(segment);
      if (!cleaned) continue;
      const start = candidate.indexOf(cleaned, searchFrom);
      if (start < 0) continue;
      searchFrom = start + cleaned.length;
      if (form.index < start || form.index >= start + cleaned.length) continue;
      // A column holding only the legal form ("ETR1 Group" | "OÜ") keeps the line.
      return companyPattern.test(cleaned) && /\p{L}{2,}/u.test(cleaned.replace(companyPattern, "")) ? cleaned : candidate;
    }
    return candidate;
  };
  // The general legal forms qualify a line anywhere; the association and
  // foundation forms (#5b) only on the line that carries the selected supplier
  // registry code's labelled occurrence, or the line directly above it, and
  // never inside a buyer or property-manager block. Several such lines, or no
  // selected code, leave today's choice.
  const generalCompanyPattern = /\b(OÜ|OU|AS|MTÜ|FIE|UAB|SIA|LLC|LTD|GMBH|OY|AB|INC|LIMITED|TMI)(?![A-Za-zÀ-ž0-9])/i;
  const inExcludedRole = (index: number) =>
    [index, index - 1, index - 2].some(at => at >= 0 && NONPROFIT_EXCLUDED_ROLE_LABEL_RE.test(rows[at]!.line));
  const anchoredNonprofitRows = new Set<number>();
  if (supplierRegCode) {
    rows.forEach((row, index) => {
      if (![...row.line.matchAll(REG_CODE_LABEL_RE)].some(match => match[1] === supplierRegCode)) return;
      for (const at of [index - 1, index]) {
        const candidate = at >= 0 ? clean(rows[at]!.line) : undefined;
        if (candidate && ESTONIAN_NONPROFIT_FORM_RE.test(candidate) && !inExcludedRole(at)) anchoredNonprofitRows.add(at);
      }
    });
  }
  const promotedNonprofitRow = anchoredNonprofitRows.size === 1 ? [...anchoredNonprofitRows][0] : undefined;
  // Every branch obeys the same role and code-adjacency rules (A9): a line
  // directly under a buyer or manager label is never a legal-form supplier,
  // and an uppercase line inside such a block, or carrying an association or
  // foundation form off the promoted row ("SA NÄIDISE HALDUS" under
  // "Haldaja:"), never qualifies as a bare capitals name.
  const underRoleLabel = (index: number) => index > 0 && NONPROFIT_EXCLUDED_ROLE_LABEL_RE.test(rows[index - 1]!.line);
  const isCompanyLine = (candidate: string, index: number) =>
    (generalCompanyPattern.test(candidate) && !underRoleLabel(index)) || index === promotedNonprofitRow;
  const isUppercaseNameLine = (candidate: string, index: number) =>
    /^[A-ZÄÖÜÕ0-9][A-ZÄÖÜÕ0-9 '&().,-]{4,}$/.test(candidate) &&
    !inExcludedRole(index) &&
    (!ESTONIAN_NONPROFIT_FORM_RE.test(candidate) || index === promotedNonprofitRow);
  const buyerSectionIndex = lines.findIndex(line => BUYER_OR_RECIPIENT_SECTION_RE.test(line));
  const searchRows = rows.slice(0, buyerSectionIndex >= 0 ? Math.max(buyerSectionIndex + 1, 1) : Math.min(rows.length, 12));
  for (const [index, row] of searchRows.entries()) {
    const candidate = clean(row.line);
    if (
      candidate &&
      candidate.length <= 80 &&
      (isCompanyLine(candidate, index) || isUppercaseNameLine(candidate, index))
    ) {
      return trimToLegalFormColumn(row.raw, candidate);
    }
  }

  for (const [index, row] of rows.entries()) {
    const candidate = clean(row.line);
    if (candidate && isCompanyLine(candidate, index)) {
      return trimToLegalFormColumn(row.raw, candidate);
    }
  }

  const fileToken = normalizeFilenameToken(fallbackFileName).replace(/-/g, " ");
  if (!fileToken || /^(?:INVOICE|RECEIPT|DOCUMENT|PDF|IMAGE|SCAN)$/i.test(fileToken)) {
    return undefined;
  }
  return fileToken;
}

interface SupplierNameExtractionResult {
  name?: string;
  extraction_notes?: string[];
  layoutSupplierNameItem?: LayoutTextItem;
  layoutSupplierNameRationale?: string;
}

export function extractSupplierNameWithNotes(
  text: string,
  fallbackFileName: string,
  textItems?: readonly LayoutTextItem[],
  ownCompanyName?: string,
  supplierRegCode?: string,
): SupplierNameExtractionResult {
  const textName = extractSupplierNameFromText(text, fallbackFileName, ownCompanyName, supplierRegCode);
  if (!textItems || textItems.length === 0) {
    return textName !== undefined ? { name: textName } : {};
  }

  const layoutCandidate = extractSupplierNameFromLayout(textItems, ownCompanyName);
  if (!layoutCandidate) {
    return textName !== undefined ? { name: textName } : {};
  }
  const layoutName = layoutCandidate.name;
  if (textName === undefined || layoutName === textName) {
    return { name: layoutName, layoutSupplierNameItem: layoutCandidate.item, layoutSupplierNameRationale: "layout_marker" };
  }
  const wrappedLayoutName = wrapUntrustedOcr(layoutName) ?? layoutName;
  const wrappedTextName = wrapUntrustedOcr(textName) ?? textName;
  return {
    name: layoutName,
    layoutSupplierNameItem: layoutCandidate.item,
    layoutSupplierNameRationale: "layout_marker",
    extraction_notes: [`Supplier name conflict: layout="${wrappedLayoutName}" text="${wrappedTextName}" — using layout result`],
  };
}

// ---------------------------------------------------------------------------
// G1 / G2: what the file holds and whom it is addressed to
// ---------------------------------------------------------------------------

// "Pileti nr 260730783843", "Pilet nr …", "Bussipileti nr …", "Ticket no. A12345": one number per travel document.
// The labels are the ones ticket detection and plan binding read (src/travel-ticket-wording.ts).
// The value is read whole with the shared token shape, so "123456.001" and "123456\u2011001" are one ticket number.
const TICKET_NUMBER_RE = new RegExp(String.raw`(?<![\p{L}])${TICKET_NUMBER_LABEL}${LABEL_VALUE_SEPARATOR}(${TICKET_VALUE_TOKEN})`, "iu");

/**
 * G1: two or more distinct ticket numbers mean the file holds several
 * documents, and the one extracted gross cannot book them. Invoice-number
 * multiplicity is deliberately not used: an invoice may cite another invoice
 * ("ettemaksuarve Nr.: …").
 */
function hasMultipleTicketNumbers(text: string): boolean {
  const numbers = new Set<string>();
  let supportCasesOnly = true;
  for (const match of text.matchAll(new RegExp(TICKET_NUMBER_RE.source, "giu"))) {
    const token = match[1]?.toUpperCase();
    if (token && token.length >= 3 && /\d/.test(token)) numbers.add(token);
    if (supportCasesOnly && !/\bsupport[ \t]+$/iu.test(text.slice(0, match.index))) supportCasesOnly = false;
  }
  if (numbers.size < 2) return false;
  const wording = assessTravelTicketWording(text);
  if (wording.outcome !== "ordinary") return true;
  // Bare labels can represent separate tickets. Exempt only clear service cases on one bill.
  return wording.reason === "no_ticket_wording" && !(supportCasesOnly && /\b(?:invoice|arve)\b/iu.test(text));
}

// A legal form makes a buyer-block line a legal entity. Case-sensitive (English
// "as" or "co" is no company), except OÜ / OU, which OCR also prints as "ou".
const BUYER_BLOCK_LEGAL_SUFFIX_RE =
  /(?<![\p{L}\d])(?:[Oo][ÜüUu]|AS|MTÜ|MTU|FIE|TÜ|UAB|SIA|LLC|LTD|Ltd|INC|Inc|GmbH|GMBH|OY|Oy|AB|AG|PLC|Plc|PBC|BV|NV|SRL|Limited|LIMITED|Corp|CORP|Corporation)(?![\p{L}\d])/u;
const BUYER_BLOCK_LEGAL_PREFIX_RE = /(?<![\p{L}\d])(?:osaühing|aktsiaselts|mittetulundusühing)(?![\p{L}\d])/iu;
// The buyer block continues while the next line starts within this many line
// heights of the previous one; a wider gap ends it.
const BUYER_BLOCK_LINE_GAP_FACTOR = 2.5;

interface OwnCompanyIdentity {
  name?: string;
  vatNo?: string;
  registryCode?: string;
}

/**
 * The entity name on a buyer-block line ("Näidis OÜ", "Osaühing Näidis"), if
 * the line names a legal entity. A "label:" before the name is not part of it
 * ("Saaja: Näidis OÜ").
 */
function buyerBlockLegalEntity(line: string): string | undefined {
  const prefix = line.match(BUYER_BLOCK_LEGAL_PREFIX_RE);
  if (prefix) {
    const name = line.slice(prefix.index).trim();
    return /\p{L}/u.test(name.slice(prefix[0].length)) ? name : undefined;
  }
  const suffix = line.match(BUYER_BLOCK_LEGAL_SUFFIX_RE);
  if (!suffix) return undefined;
  const head = line.slice(0, suffix.index);
  const name = line.slice(head.lastIndexOf(":") + 1, (suffix.index ?? 0) + suffix[0].length).trim();
  return /\p{L}/u.test(head.slice(head.lastIndexOf(":") + 1)) ? name : undefined;
}

const BUYER_BLOCK_LEGAL_SUFFIX_GLOBAL_RE = new RegExp(BUYER_BLOCK_LEGAL_SUFFIX_RE.source, "gu");

/**
 * Every legal entity on a buyer-block line, in order: "Testfirma OÜ / Other OÜ"
 * names two. Each legal-form suffix ends one entity; a prefix-form name
 * ("Osaühing Näidis") after the last suffix is one more.
 */
function buyerBlockLegalEntities(line: string): string[] {
  const entities: string[] = [];
  let start = 0;
  for (const match of line.matchAll(BUYER_BLOCK_LEGAL_SUFFIX_GLOBAL_RE)) {
    const end = (match.index ?? 0) + match[0].length;
    const entity = buyerBlockLegalEntity(line.slice(start, end));
    if (!entity) continue;
    entities.push(entity);
    start = end;
  }
  const rest = buyerBlockLegalEntity(line.slice(start));
  if (rest) entities.push(rest);
  return entities.map(entity => entity.replace(/^[^\p{L}\d]+/u, "")).filter(Boolean);
}

/** Exclude label-proven identifier tokens from buyer names, keeping every other word on the row. */
function buyerNameCandidateText(line: string): string {
  // Match complete whitespace-bounded tokens first: an ASCII substring in a
  // longer Unicode name/identifier must never become a removable token.
  return line.replace(/\S+/gu, (token: string, offset: number) => {
    if (!/^[A-Z0-9][A-Z0-9/_-]*$/i.test(token) || !/\d/.test(token)) return token;
    return isIdentifierLabelSpan(line.slice(0, offset)) ? " ".repeat(token.length) : token;
  });
}

function sameLayoutRowItems(a: LayoutTextItem, b: LayoutTextItem): boolean {
  return (a.pageNum ?? 1) === (b.pageNum ?? 1) &&
    Math.abs(a.y - b.y) <= Math.max(4, Math.max(a.height, b.height) * 0.7);
}

/** The text lines of the block under (and beside) one buyer label, label words removed. */
function buyerBlockLines(
  label: MarkerPosition,
  labelItem: LayoutTextItem,
  textItems: readonly LayoutTextItem[],
  markers: readonly MarkerPosition[],
): string[] {
  // Below the label, in its column, and with no nearer supplier marker above
  // (the classifyByPosition walk); the block ends at the first wide line gap.
  const below = textItems
    .filter(item =>
      item !== labelItem &&
      (item.pageNum ?? 1) === (label.pageNum ?? 1) &&
      item.y > label.y + 1 &&
      classifyByPosition(item, [label]) === "buyer" &&
      classifyByPosition(item, markers) === "buyer")
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const block: LayoutTextItem[] = [labelItem];
  let previous = labelItem;
  for (const item of below) {
    if (item.y - previous.y > BUYER_BLOCK_LINE_GAP_FACTOR * Math.max(previous.height, item.height)) break;
    block.push(item);
    previous = item;
  }
  // A line continues to the right: a name split into several items ("Seppo" |
  // "ou"), or the value of a "label:" item one tab stop away ("Ostja:" |
  // "Näidis OÜ").
  for (let index = 0; index < block.length; index++) {
    const item = block[index]!;
    const right = item.x + item.width;
    const maxGap = /:\s*$/.test(item.text) ? item.height * 6 : Math.max(10, item.height * 1.5);
    const next = textItems
      .filter(other => !block.includes(other) && sameLayoutRowItems(item, other) && other.x >= right - 1)
      .sort((a, b) => a.x - b.x)[0];
    if (next && next.x - right <= maxGap) block.push(next);
  }
  const rows: LayoutTextItem[][] = [];
  for (const item of block) {
    const row = rows.find(candidate => sameLayoutRowItems(candidate[0]!, item));
    if (row) row.push(item);
    else rows.push([item]);
  }
  return rows.map(row => {
    const text = row.sort((a, b) => a.x - b.x).map(item => clampTextLine(item.text)).join(" ");
    return row.includes(labelItem)
      ? text.replace(BUYER_MARKER_RE, " ").replace(/^[\s:.,;-]+/, "").trim()
      : text;
  }).filter(Boolean);
}

/**
 * G2: decide from the buyer block alone whether the document is addressed to
 * the active company. Another legal entity there with none of the company's
 * own identifiers → buyer_not_active_company; the company AND another legal
 * entity → buyer_ambiguous. A mention of the company outside the block never
 * clears either; a block without any legal entity (a person, or no block)
 * raises nothing. Every entity on a line counts ("Testfirma OÜ / Other OÜ").
 * Without any known own identifier a legal-entity buyer cannot be verified as
 * the company: buyer_ownership_unverified.
 */
function classifyBuyerBlock(
  textItems: readonly LayoutTextItem[],
  own: OwnCompanyIdentity,
): "buyer_not_active_company" | "buyer_ambiguous" | "buyer_ownership_unverified" | undefined {
  const ownRegistryCode = own.registryCode?.trim();
  const ownVat = own.vatNo?.replace(/\s+/g, "").toUpperCase();
  const markers = buildIdentifierMarkers(textItems);
  let ownSeen = false;
  let otherSeen = false;
  let unresolvedIdentifier = false;
  // Label-shaped markers only: the item STARTS with the buyer label ("Arve
  // saaja", "Ostja:"), not prose that contains one ("Hea klient!").
  for (const label of markers.filter(marker => marker.side === "buyer" && BUYER_MARKER_RE.exec(marker.text.trim())?.index === 0)) {
    const labelItem = textItems.find(item =>
      item.text === (label.firstWord ?? label.text) && item.x === label.x && item.y === label.y && (item.pageNum ?? 1) === (label.pageNum ?? 1));
    if (!labelItem) continue;
    let matchedIdentifier = false;
    let unnamedEntities = 0;
    for (const line of buyerBlockLines(label, labelItem, textItems, markers)) {
      for (const [pattern, expected] of [[REG_CODE_LABEL_RE, ownRegistryCode], [VAT_LABEL_RE, ownVat]] as const) {
        for (const match of line.matchAll(pattern)) {
          if (!expected) unresolvedIdentifier = true;
          else if (match[1]!.replace(/\s+/g, "").toUpperCase() === expected) matchedIdentifier = true;
          else otherSeen = true;
        }
      }
      const compact = line.replace(/\s+/g, "").toUpperCase();
      if (ownRegistryCode && /^\d+$/.test(ownRegistryCode) && new RegExp(`(?<!\\d)${ownRegistryCode}(?!\\d)`).test(compact)) ownSeen = true;
      if (ownVat && compact.includes(ownVat)) ownSeen = true;
      for (const entity of buyerBlockLegalEntities(buyerNameCandidateText(line))) {
        if (!own.name) unnamedEntities++;
        else if (sameCompanyIdentity(entity, own.name) || sameCompanyIdentity(line, own.name)) ownSeen = true;
        else otherSeen = true;
      }
    }
    // An identifier can establish one unknown legal name in this block only.
    if (matchedIdentifier) ownSeen = true;
    if (unnamedEntities > (matchedIdentifier ? 1 : 0)) otherSeen = true;
  }
  if (!otherSeen) return unresolvedIdentifier && !ownSeen ? "buyer_ownership_unverified" : undefined;
  if (!own.name && !ownRegistryCode && !ownVat) return "buyer_ownership_unverified";
  return ownSeen ? "buyer_ambiguous" : "buyer_not_active_company";
}

// An identity block carries its identifiers within this many lines below the name.
const IDENTITY_BLOCK_MAX_LINES = 4;
// A line this close above the name (in block line pitches) is the name's label.
const IDENTITY_BLOCK_LABEL_PITCH_FACTOR = 1.5;
// The role-word band starts this many block lines above the name.
const IDENTITY_BLOCK_ROLE_BAND_LINES = 3;
// Letterhead words that name no particular company on their own.
const LETTERHEAD_GENERIC_TOKENS: ReadonlySet<string> = new Set([
  "eesti", "estonia", "baltic", "baltics", "nordic", "europe", "international", "group", "grupp", "holding",
  "invest", "investments", "finance", "capital", "services", "teenused", "solutions", "trade", "consulting",
]);
const IDENTITY_BLOCK_REG_LINE_RE = new RegExp(`^(?:${REG_CODE_LABEL_RE.source})[.\\s]*$`, "i");
const IDENTITY_BLOCK_VAT_LINE_RE = new RegExp(`^(?:${VAT_LABEL_RE.source})[.\\s]*$`, "i");
// "Tänav 1, 10111 Tallinn", "Aadress: A. Kapi 3-4": an optional address label,
// then letters / digits / address punctuation only, with a house number or postcode.
const IDENTITY_BLOCK_ADDRESS_LINE_RE = /^(?:(?:aadress|address)\s*:\s*)?(?=.*\d)[\p{L}\d .,'\/-]+$/iu;
const IDENTITY_BLOCK_CONTACT_LINE_RE =
  /^(?:(?:tel(?:efon)?|phone|mob(?:iil)?|e-?post|e-?mail|email|www|web|koduleht)\.?\s*:?\s*)?(?:\+?\d[\d ()-]{4,}|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\.[\w-]+)+\/?)$/iu;
// A role word glued into the name line, or anywhere in the block's band of the
// page, names someone other than the supplier.
const IDENTITY_BLOCK_ROLE_WORD_RE = /(?<![\p{L}])(?:vahendaja|väljastaja|esitaja|saaja|maksja|agent|intermediary|on\s+behalf)(?![\p{L}])/iu;

interface ColumnIdentityBlock {
  name: string;
  nameItem: LayoutTextItem;
  regCode?: string;
  vatNo?: string;
}

/**
 * True when the first text line of the first page (the letterhead) and the
 * entity's name without its legal form agree token for token, one a leading
 * part of the other: letterhead "Telia" names "Telia Eesti AS".
 */
function letterheadNamesEntity(textItems: readonly LayoutTextItem[], name: string): boolean {
  const lines = textItems.filter(item => clampTextLine(item.text));
  const firstPage = Math.min(...lines.map(item => item.pageNum ?? 1));
  const top = lines
    .filter(item => (item.pageNum ?? 1) === firstPage)
    .sort((a, b) => a.y - b.y || a.x - b.x)[0];
  if (!top) return false;
  const letterhead = lines
    .filter(item => sameLayoutRowItems(item, top))
    .sort((a, b) => a.x - b.x)
    .map(item => item.text)
    .join(" ");
  const letterheadTokens = normalizeCompanyNameShared(letterhead, { stripNonAlphanumeric: true }).split(" ").filter(Boolean);
  // A logo drawn as a glyph reads as a lone leading character (liteparse 2.19 reads Telia's logo as "Ä Telia");
  // one letter names nobody, so leading single-character tokens are skipped.
  while (letterheadTokens.length > 1 && letterheadTokens[0]!.length === 1) letterheadTokens.shift();
  const nameTokens = normalizeCompanyNameShared(name, { stripNonAlphanumeric: true }).split(" ").filter(Boolean);
  if (letterheadTokens.length === 0 || nameTokens.length === 0) return false;
  const [shorter, longer] = letterheadTokens.length <= nameTokens.length ? [letterheadTokens, nameTokens] : [nameTokens, letterheadTokens];
  // The agreeing part must hold a distinctive word: "Eesti" or "Group" alone names nobody.
  return shorter.every((token, index) => longer[index] === token) &&
    shorter.some(token => token.length >= 4 && !LETTERHEAD_GENERIC_TOKENS.has(token));
}

/** An allowed identity-block line: address, labelled reg code / VAT, contact or country. */
function isIdentityBlockDetailLine(line: string): boolean {
  if (IDENTITY_BLOCK_REG_LINE_RE.test(line) || IDENTITY_BLOCK_VAT_LINE_RE.test(line)) return true;
  if (IDENTITY_BLOCK_CONTACT_LINE_RE.test(line)) return true;
  const country = line.toLowerCase().replace(/\s+vabariik$/, "").replace(/^republic\s+of\s+/, "");
  if (SUPPLIER_COUNTRY_NAME_TO_CLIENT_COUNTRY.some(([name]) => name === country)) return true;
  return IDENTITY_BLOCK_ADDRESS_LINE_RE.test(line) &&
    buyerBlockLegalEntities(line).length === 0 &&
    extractIban(line) === undefined;
}

/**
 * A page-column identity block with no supplier label, such as the footer
 * "Näidis Side AS / Tänav 1, Tallinn / Registrikood 10000018 / KMKR number
 * EE100000010". Positive proof only: a line that is exactly a legal-entity name
 * with no label beside it, directly above it or glued into it, followed in its
 * column by lines that are each an address, a labelled registry code / VAT
 * number, contact info or a country, with a labelled checksum-valid registry
 * code and/or EE VAT number within IDENTITY_BLOCK_MAX_LINES. A block that is
 * the active company's or lies in a buyer block never counts, a checksum-failed
 * code never counts, and any other identity with codes (qualifying or not)
 * makes the result ambiguous: nothing is returned.
 */
function findColumnIdentityBlock(
  textItems: readonly LayoutTextItem[],
  own: OwnCompanyIdentity,
): ColumnIdentityBlock | undefined {
  const ownRegistryCode = own.registryCode?.trim();
  const ownVat = normalizeVatValue(own.vatNo);
  const markers = buildIdentifierMarkers(textItems);
  const buyerLines = markers
    .filter(marker => marker.side === "buyer" && BUYER_MARKER_RE.exec(marker.text.trim())?.index === 0)
    .flatMap(label => {
      const labelItem = textItems.find(item =>
        item.text === (label.firstWord ?? label.text) && item.x === label.x && item.y === label.y && (item.pageNum ?? 1) === (label.pageNum ?? 1));
      return labelItem ? buyerBlockLines(label, labelItem, textItems, markers) : [];
    });
  const blocks = new Map<string, ColumnIdentityBlock & { qualified: boolean }>();
  for (const nameItem of textItems) {
    const name = clampTextLine(nameItem.text);
    if (!name || buyerBlockLegalEntity(name) !== name) continue;
    // The name item acts as a column marker: classifyByPosition keeps the items
    // below it in its column, as buyerBlockLines does for a buyer label.
    const column: MarkerPosition = { ...nameItem, side: "supplier" };
    const below = textItems
      .filter(item =>
        item !== nameItem &&
        (item.pageNum ?? 1) === (nameItem.pageNum ?? 1) &&
        item.y > nameItem.y + 1 &&
        classifyByPosition(item, [column]) === "supplier")
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const rows: LayoutTextItem[][] = [];
    let previous = nameItem;
    for (const item of below) {
      const row = rows[rows.length - 1];
      if (row && sameLayoutRowItems(row[0]!, item)) {
        row.push(item);
        continue;
      }
      if (item.y - previous.y > BUYER_BLOCK_LINE_GAP_FACTOR * Math.max(previous.height, item.height)) break;
      rows.push([item]);
      previous = item;
    }
    if (rows.length === 0) continue;
    const lines = rows.map(row => row.sort((a, b) => a.x - b.x).map(item => clampTextLine(item.text)).join(" "));
    const ids = extractIdentifiers(lines.slice(0, IDENTITY_BLOCK_MAX_LINES).join("\n"));
    if (ids.rejected_candidates.length > 0) continue;
    const regCode = ids.reg_code_rationale === "labeled" ? ids.reg_code : undefined;
    const vatNo = ids.vat_no_rationale === "labeled" && isValidEeVatNumber(ids.vat_no) ? ids.vat_no : undefined;
    if (!regCode && !vatNo) continue;
    if (own.name && sameCompanyIdentity(name, own.name)) continue;
    if ((regCode && regCode === ownRegistryCode) || (vatNo && vatNo === ownVat)) continue;
    if (buyerLines.some(line => {
      const compact = line.replace(/\s+/g, "").toUpperCase();
      return sameCompanyIdentity(line, name) ||
        (regCode !== undefined && compact.includes(regCode)) ||
        (vatNo !== undefined && compact.includes(vatNo));
    })) continue;
    // The name stands alone: no label line directly above it in its column and
    // no text just left of it on its row.
    const pitch = rows[0]![0]!.y - nameItem.y;
    const labelled = textItems.some(item => {
      if (item === nameItem || (item.pageNum ?? 1) !== (nameItem.pageNum ?? 1) || !clampTextLine(item.text)) return false;
      if (sameLayoutRowItems(item, nameItem)) {
        return item.x < nameItem.x && nameItem.x - (item.x + item.width) <= nameItem.height * 6;
      }
      return item.y < nameItem.y &&
        nameItem.y - item.y <= IDENTITY_BLOCK_LABEL_PITCH_FACTOR * pitch &&
        classifyByPosition(nameItem, [{ ...item, side: "supplier" }]) === "supplier";
    });
    // A role word anywhere in the block's band of the page (from a few lines
    // above the name to just below its last line, any column, the name line
    // included) attaches a third-party role to it, wherever the label sits.
    const bandTop = nameItem.y - IDENTITY_BLOCK_ROLE_BAND_LINES * pitch;
    const bandBottom = rows[rows.length - 1]![0]!.y + pitch;
    const roleAttached = textItems.some(item =>
      (item.pageNum ?? 1) === (nameItem.pageNum ?? 1) &&
      item.y >= bandTop && item.y <= bandBottom &&
      IDENTITY_BLOCK_ROLE_WORD_RE.test(item.text));
    const qualified = !labelled && !roleAttached && lines.every(isIdentityBlockDetailLine);
    const key = [normalizeCompanyNameShared(name), regCode ?? "", vatNo ?? ""].join("|");
    const existing = blocks.get(key);
    if (!existing || (existing.qualified && !qualified)) blocks.set(key, { name, nameItem, regCode, vatNo, qualified });
  }
  const [only, ...others] = [...blocks.values()];
  return only?.qualified && others.length === 0
    ? { name: only.name, nameItem: only.nameItem, regCode: only.regCode, vatNo: only.vatNo }
    : undefined;
}

// Invoice-number candidates must carry a digit and must not be a real
// calendar date ("12.03.2024", "2024-03-12", "12/03/24") captured after a
// "No." / "Nr" label. Date-shaped invoice numbers that are not valid dates in
// those layouts ("2025-09-012", "2024-12-0005", "25-10-100") are kept.
const CALENDAR_DATE_TOKEN_LAYOUTS: ReadonlyArray<{ re: RegExp; order: "ymd" | "dmy" }> = [
  { re: /^(\d{4})-(\d{2})-(\d{2})$/, order: "ymd" },
  { re: /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/, order: "dmy" },
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, order: "dmy" },
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/, order: "dmy" },
];

function isCalendarDateToken(token: string): boolean {
  for (const { re, order } of CALENDAR_DATE_TOKEN_LAYOUTS) {
    const match = re.exec(token);
    if (!match) continue;
    const [a, b, c] = [Number(match[1]), Number(match[2]), Number(match[3])];
    let [year, month, day] = order === "ymd" ? [a, b, c] : [c, b, a];
    if (match[3]!.length === 2 && order === "dmy") year += 2000;
    return toIsoDate(year, month, day) !== undefined;
  }
  return false;
}
// Lines whose "nr"/"no" label names something other than the invoice:
// registry/VAT ids, payment references, bank accounts, phone numbers.
const NON_INVOICE_NUMBER_LINE_RE =
  /\b(?:reg\.?\s*(?:nr|kood|code)|registrikood|registry code|(?:company|registration)\s*(?:number|nr|no\.?)|kmkr|vat(?:\s*(?:nr|number|no\.?))?|tax id|viite(?:number|nr)?|viitenr|reference|ref\.?\s*(?:nr|no)|konto|account|a\/a|iban|swift|bic|tel|telefon|phone|mob(?:iil)?|fax)\b/i;
// The text right before a generic "number" / "nr" / "no" label that makes it a
// tax / VAT id label ("Tax number", "KM nr", "KM-number", "KM reg nr").
const TAX_ID_LABEL_TAIL_RE = /(?<![\p{L}\d])(?:tax\s*|km[-\s]*(?:reg\.?\s*)?)$/iu;

function acceptInvoiceNumberCandidate(raw: string | undefined): string | undefined {
  const candidate = raw?.trim();
  if (!candidate || !/\d/.test(candidate) || isCalendarDateToken(candidate)) return undefined;
  // A bank account behind "Arveldusarve nr:" is never the invoice number.
  if (isValidIban(candidate.replace(/\s+/g, ""))) return undefined;
  return candidate;
}

// E-M1: a generic-fallback number whose label (its column cell's text before
// "nr" / "number" / "no") names a customer, contract, order, PO or registration
// number may not be the invoice number. Held as invoice_number_ambiguous; the
// number is never changed.
const OTHER_PARTY_NUMBER_LABEL_RE =
  /(?<![\p{L}\d])(?:customer|client|klien(?:t|di)\p{L}*|leping\p{L}*|contract|order|tellimus\p{L}*|registered|registreeritud)(?![\p{L}\d])/iu;
const PO_NUMBER_LABEL_RE = /(?<![\p{L}\d])P\.?O\.?(?![\p{L}\d])/u;

// A label span citing another document ("Previous invoice: #12345", "Viide
// arvele: 4411", "Corrected invoice:"): its number may not be this document's.
const OTHER_DOCUMENT_CITATION_RE =
  /(?<![\p{L}\d])(?:previous|prior|earlier|original|related|eelmi\p{L}*|varasema\p{L}*|algse\p{L}*|viide|viita\p{L}*|viitab|reference|ref|ettemaksuarve\p{L}*|prepayment|proforma|credit\s*note\s*(?:for|to)|correct\p{L}*|korrigee\p{L}*|replac\p{L}*|asenda\p{L}*|cancel\p{L}*|tühista\p{L}*)(?![\p{L}\d])/iu;

// The text right after a captured number continues it through a delimiter the
// capture does not take ("AB1.234" read as "AB1", "AB1,234"): the number may
// be cut short. The captured number itself is never changed (an existing
// invoice booked under it must still be found as a duplicate).
function continuesPastCapture(rest: string): boolean {
  return /^[^\s\p{L}\p{N}][\p{L}\p{N}]/u.test(rest);
}

// A prepayment label and the one unspaced identifier after it on the same line
// ("Ettemaksuarve nr EMSS70002960"). Generic payment references (viitenumber,
// makse viide, reference) are left out: they repeat on every invoice of a
// customer, so one journal carrying one would hold all later invoices.
const PAYMENT_REFERENCE_RE =
  /(?<![\p{L}\d])(?:ettemaksuarve|ettemaksu?|prepayment(?:\s+invoice)?)(?:\s*(?:nr|no|number))?\.?[:#\t .-]*([A-Z0-9][A-Z0-9/_-]*\d[A-Z0-9/_-]*)(?![\p{L}\d])/giu;

/**
 * F-PREPAY-REF: the label-anchored prepayment references in `text` (a final
 * invoice citing its prepayment invoice `EMSS70002960`), for the journal-reference scan: a manual prepayment journal
 * `ETR1:EMSS70002960` may already book part of this document. Only values on
 * a label's own line; an amount (`Ettemaks 150.00`), a date or an IBAN is never
 * one. The scan's strength gate still applies to every value.
 */
export function extractPaymentReferences(text: string): string[] {
  return extractLabelledReferences(text, PAYMENT_REFERENCE_RE);
}

// Okt 2026 finding 5: an order / shopping-cart number ("Ostukorvi nr:
// 100000000002", "E-poe tellimuse number: VT-26227153") is what a card payment's bank description names. The FIRST
// unspaced value after the label on its line: a right-hand column may follow
// on the same line ("Ostukorvi nr:   <nr>   KM (24%):   4,88 EUR"). The
// reading packet's column mark `¦` counts as a gap.
// A letters-only prefix may end in a dot (SOP.3356-6044-2412-51952).
// A dot after a digit still signals a cut-short capture (ORD1.55).
const DOTTED_ORDER_PREFIX = /(?:(?!(?:no|nr|ref)\.)[A-Z]{2,}\.(?=[A-Z0-9]))?/.source;
const ORDER_REFERENCE_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:ostukorvi\s*nr|tellimuse\s*(?:nr|number)|order\s*(?:no|number))\.?[:#\t ¦.-]*(${DOTTED_ORDER_PREFIX}[A-Z0-9][A-Z0-9/_-]*\d[A-Z0-9/_-]*)(?![\p{L}\d])`,
  "giu",
);

/** The label-anchored order / shopping-cart references in `text`, distinct (never an amount, date or IBAN). */
export function extractOrderReferences(text: string): string[] {
  // A value the line continues past a delimiter ("123456.ABC") may be cut
  // short: two such numbers would collapse into one shared value, so it is
  // not taken at all.
  return extractLabelledReferences(text, ORDER_REFERENCE_RE, { rejectCutShort: true });
}

function extractLabelledReferences(text: string, labelledValueRe: RegExp, options: { rejectCutShort?: boolean } = {}): string[] {
  const references = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(labelledValueRe)) {
      const rest = line.slice((match.index ?? 0) + match[0].length);
      if (/^[.,]\d/.test(rest)) continue;
      if (options.rejectCutShort && continuesPastCapture(rest)) continue;
      const candidate = acceptInvoiceNumberCandidate(match[1]);
      if (candidate) references.add(candidate);
    }
  }
  return [...references];
}

/**
 * F-NR-EQUALS-ID: the invoice number equals a labelled registry code / VAT
 * number on the document, or the active company's own registry code / VAT
 * (also a VAT's digits without its country prefix): it was most likely read
 * from an identifier line. The number is never changed; the caller holds it as
 * invoice_number_ambiguous.
 */
function invoiceNumberEqualsIdentifier(
  invoiceNumber: string,
  text: string,
  own: { vat?: string; registryCode?: string },
): boolean {
  const key = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const numberKey = key(invoiceNumber);
  if (numberKey === "") return false;
  const ids = [
    ...[...text.matchAll(REG_CODE_LABEL_RE)].map(match => match[1]),
    ...[...text.matchAll(VAT_LABEL_RE)].map(match => match[1]),
    own.vat,
    own.registryCode,
  ]
    .filter((value): value is string => typeof value === "string")
    .map(key)
    .filter(value => value !== "");
  return ids.some(id => id === numberKey || id.replace(/^[A-Z]{2,3}(?=\d)/, "") === numberKey);
}

export function extractInvoiceNumber(text: string, fileName: string): string {
  return extractInvoiceNumberCandidates(text, fileName).invoiceNumber;
}

/**
 * The invoice-number labels the extractor reads ("Invoice no", "Arve nr", "Arve/tehingu nr",
 * "Arve-saateleht nr", "Dokumendi nr", "Receipt number"). "arve" must not be the tail of
 * another word ("Arveldusarve nr" is a bank account); only the cash/sales/purchase invoice
 * compounds qualify. The cut-number warning of the direct create check reads the same labels.
 */
export const INVOICE_NUMBER_LABEL_SOURCE =
  String.raw`(?<![A-Za-zÀ-ž])(?:sularaha|kassa|müügi|ostu)?arve(?:\/tehingu)?(?:-saateleht)?\s*(?:nr|number|no\.?)|invoice\s*(?:nr|number|no\.?)|dokumendi\s*nr|receipt\s*(?:nr|number|no\.?)`;

// The number line under a bare "Arve" / "Invoice" heading.
const NUMBER_BELOW_HEADING_RE = /^(?:nr|no|number)\.?[:#\t ]*([A-Z0-9][A-Z0-9/_-]{2,})$/gi;
// The generic fallback: a bare "number" / "nr" / "no" label.
const GENERIC_NUMBER_LABEL_RE = /\b(?:number|nr|no\.?)[:#\t -]*([A-Z0-9/_-]{3,})/gi;

/**
 * The invoice number and whether the winning label tier offers another,
 * different number: a wrong number can skip a real invoice as a duplicate, so
 * a conflict is held for review instead of guessed. A candidate whose own
 * label span (the text since the last column gap on its line) cites another
 * document is chosen only when no other candidate exists, but still counts
 * for the conflict.
 */
function extractInvoiceNumberCandidates(text: string, fileName: string): { invoiceNumber: string; ambiguous: boolean; evidence?: LabelledSelection } {
  // Column gaps are kept (as one tab) so a citation word stays in its own
  // label span ("Order reference: PO-555    Invoice: #67890").
  const lines = text
    .split(/\r?\n/)
    .map(line => line.replace(/[ \u00a0]{2,}|\t+/g, "\t").replace(/\s+/g, match => match.includes("\t") ? "\t" : " ").trim())
    .filter(Boolean);
  // Ranked tiers, each matched line by line (never across a newline): an
  // invoice/arve label outranks an order/booking/ticket label wherever the two
  // appear in the document.
  const ticketNumber = TICKET_NUMBER_RE.test(text) && assessTravelTicketWording(text).outcome !== "ordinary";
  const invoiceNumberTiers: RegExp[][] = [
    [
      // "arve" must not be the tail of another word ("Arveldusarve nr" is a
      // bank account); only the cash/sales/purchase invoice compounds qualify.
      new RegExp(String.raw`(?:${INVOICE_NUMBER_LABEL_SOURCE})[:#\t .-]*([A-Z0-9/_-]{3,})`, "i"),
      /\b(?:invoice|(?:sularaha|kassa)?arve(?:-saateleht)?|receipt)[ \t]+(?!date\b|number\b|nr\b|no\.?\b)([A-Z0-9][A-Z0-9/_-]*\d[A-Z0-9/_-]*)\b/i,
      // "Invoice: #80832991-167194467", "Arve: 10000479": a colon label with a
      // token of at least five digits.
      /(?<![A-Za-zÀ-ž])(?:invoice|arve):[ \t]*#?((?=(?:[A-Z0-9/_-]*?\d){5})[A-Z0-9][A-Z0-9/_-]*)/i,
    ],
    [
      new RegExp(String.raw`(?:tellimuse\s*number|order\s*number|booking\s*(?:number|no\.?))[:#\t .-]*(${DOTTED_ORDER_PREFIX}[A-Z0-9/_-]{3,})`, "i"),
      ...(ticketNumber ? [TICKET_NUMBER_RE] : []),
    ],
  ];

  type Candidate = { value: string; cited: boolean; truncated: boolean; otherPartyLabel?: boolean; pattern?: RegExp };
  // Every tier and the generic fallback are collected up front, so a
  // cut-short capture anywhere ("Arve nr AB1" + "Arve nr AB1.234": both read
  // AB1) still marks the chosen number. The chosen number is unchanged.
  const tierCandidates: Candidate[][] = invoiceNumberTiers.map((tier, tierIndex) => {
    const candidates: Candidate[] = [];
    const globalPatterns = tier.map(pattern => new RegExp(pattern.source, `${pattern.flags}g`));
    for (const [lineIndex, line] of lines.entries()) {
      for (const pattern of globalPatterns) {
        for (const match of line.matchAll(pattern)) {
          const candidate = acceptInvoiceNumberCandidate(match[1]);
          if (!candidate) continue;
          const labelSpan = line.slice(0, match.index).split(/\s{2,}|\t|[;|]/).pop() ?? "";
          candidates.push({
            value: candidate,
            cited: OTHER_DOCUMENT_CITATION_RE.test(labelSpan),
            truncated: continuesPastCapture(line.slice((match.index ?? 0) + match[0].length)),
            pattern,
          });
        }
      }
      // The one cross-line case: a bare "Arve" / "Invoice" header line with
      // the number on the next line ("Nr. EE1966453").
      if (tierIndex === 0 && /^(?:arve|invoice)$/i.test(line)) {
        const candidate = acceptInvoiceNumberCandidate(
          [...(lines[lineIndex + 1] ?? "").matchAll(NUMBER_BELOW_HEADING_RE)][0]?.[1],
        );
        if (candidate) candidates.push({ value: candidate, cited: false, truncated: false, pattern: NUMBER_BELOW_HEADING_RE });
      }
    }
    return candidates;
  });
  const fallbackCandidates: Candidate[] = [];
  // Cut-short evidence from fallback matches that are not the line's candidate.
  let fallbackEvidenceTruncated = false;
  for (const line of lines) {
    if (NON_INVOICE_NUMBER_LINE_RE.test(line)) {
      continue;
    }
    // A match whose own label names a tax / VAT id ("Tax number:", "KM nr",
    // "KM-number") is never the invoice number; the line's first other match
    // is its candidate. On such a line every match, the tax one included,
    // still counts as cut-short evidence (mixed columns keep their hold); a
    // line without a tax label reads only its first match, as before.
    // A service case number must not fill a missing invoice number via the generic "nr" fallback.
    const matches = [...line.matchAll(GENERIC_NUMBER_LABEL_RE)]
      .filter(match => ticketNumber || !/\b(?:pileti?|support[ \t]+ticket)[: \t]*$/iu.test(line.slice(0, match.index)));
    const taxLabelled = (entry: RegExpMatchArray) => TAX_ID_LABEL_TAIL_RE.test(line.slice(0, entry.index));
    const considered = matches.some(taxLabelled) ? matches : matches.slice(0, 1);
    const selected = considered.find(entry => !taxLabelled(entry));
    for (const entry of considered) {
      const candidate = acceptInvoiceNumberCandidate(entry[1]);
      if (!candidate) continue;
      const truncated = continuesPastCapture(line.slice((entry.index ?? 0) + entry[0].length));
      if (entry === selected) {
        // The label is the text of the match's own column cell before it.
        const labelSpan = line.slice(0, entry.index).split(/\t|[;|]/).pop() ?? "";
        fallbackCandidates.push({
          value: candidate,
          cited: false,
          truncated,
          pattern: GENERIC_NUMBER_LABEL_RE,
          otherPartyLabel: OTHER_PARTY_NUMBER_LABEL_RE.test(labelSpan) || PO_NUMBER_LABEL_RE.test(labelSpan),
        });
      } else if (truncated) {
        fallbackEvidenceTruncated = true;
      }
    }
  }
  // A number that looks cut short is held like a conflict: the short and the
  // longer reading are two different numbers. Any cut-short capture counts,
  // whichever capture of the same value was kept.
  const anyTruncated = fallbackEvidenceTruncated ||
    [...tierCandidates.flat(), ...fallbackCandidates].some(candidate => candidate.truncated);

  // The chosen number's place among the copies its own label pattern reads.
  const evidenceOf = (chosen: Candidate): LabelledSelection | undefined => {
    const { pattern } = chosen;
    if (!pattern) return undefined;
    const copies = [...tierCandidates.flat(), ...fallbackCandidates]
      .filter(candidate => candidate.pattern === pattern && candidate.value === chosen.value);
    return { pattern, token: /[A-Z0-9][A-Z0-9/_.-]{2,}/gi, accepts: raw => raw.trim() === chosen.value, copy: copies.indexOf(chosen), copies: copies.length, below: false };
  };

  for (const candidates of tierCandidates) {
    if (candidates.length > 0) {
      const chosen = candidates.find(candidate => !candidate.cited) ?? candidates[0]!;
      return {
        invoiceNumber: chosen.value,
        ambiguous: new Set(candidates.map(candidate => candidate.value.toUpperCase())).size > 1
          || anyTruncated,
        evidence: evidenceOf(chosen),
      };
    }
  }

  const fallback = fallbackCandidates[0];
  if (fallback) {
    return { invoiceNumber: fallback.value, ambiguous: anyTruncated || fallback.otherPartyLabel === true, evidence: evidenceOf(fallback) };
  }

  const todayToken = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return { invoiceNumber: `AUTO-${todayToken}-${normalizeFilenameToken(fileName) || "RECEIPT"}`, ambiguous: false };
}

const SLASH_DATE_RE = /(?<!\d)(\d{1,2})\/(\d{1,2})\/(?:\d{4}|\d{2})(?!\d)/g;

/**
 * E-M3: a slash date is always read day-first. When the invoice date's two
 * parts are both 12 or less and differ, it could be a US month-first date. It
 * is cleared only when every other slash date of the document with a part
 * above 12 proves day-first order (and at least one does); a month-first proof
 * or none at all holds it. The extracted date is never changed.
 */
function slashInvoiceDateAmbiguous(text: string, rawInvoiceDate: string): boolean {
  const own = /^(?:\D*?)(\d{1,2})\/(\d{1,2})\/(?:\d{4}|\d{2})$/.exec(rawInvoiceDate.trim());
  if (!own) return false;
  const [first, second] = [Number(own[1]), Number(own[2])];
  if (first > 12 || second > 12 || first === second) return false;
  let dayFirstProof = false;
  for (const match of text.matchAll(SLASH_DATE_RE)) {
    const [a, b] = [Number(match[1]), Number(match[2])];
    if (a > 12 && a <= 31 && b >= 1 && b <= 12) dayFirstProof = true;
    else if (b > 12 && b <= 31 && a >= 1 && a <= 12) return true;
  }
  return !dayFirstProof;
}

const NON_INVOICE_HEADING_RE =
  /^(?:ettemaksuarve|ettemaksu\s+arve|pro\s?-?forma[\s-]+(?:arve|invoice)|tellimuse\s+kinnitus|order\s+confirmation|(?:prepayment|advance)\s+invoice|meeldetuletus|(?:payment\s+)?reminder)(?:\s*(?:nr|no|number)?\.?\s*[:#]?\s*(?=[A-Z/_.-]*\d)[A-Z0-9][A-Z0-9/_.-]*)?\s*:?$/iu;

/**
 * E-M2: one of the first eight non-empty lines opens with a prepayment,
 * proforma, order-confirmation or reminder heading (its first column cell is
 * the heading, optionally with its number). The document may not be a
 * purchase invoice; it is held, never reclassified.
 */
export function hasNonInvoiceHeading(text: string): boolean {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 8)
    .some(line => NON_INVOICE_HEADING_RE.test(line.split(/\t|[ \u00a0]{2,}/)[0]!.trim()));
}

// Ranked: explicit invoice-date labels first, then receipt/purchase/paid
// dates, then a generic "date"/"kuupäev" that is NOT the tail of a due /
// delivery / order / payment label, and only then an order date.
const INVOICE_DATE_LABELS: readonly string[] = [
  String.raw`(?:invoice\s*date|arve\s*kuupäev|arve\s*kpv|issue\s*date|date\s*of\s*issue|date\s*issued|väljastamise\s*kuupäev|koostamise\s*kuupäev)`,
  String.raw`(?:receipt\s*date|purchase\s*date|date\s*paid|\bostetud|\bostu\s*kuupäev|\bostukuupäev|\bpurchased(?:\s*on)?)`,
  String.raw`(?<!(?:due|delivery|order|payment|shipping|service|supply|tarne|tellimuse|makse|maksmise|teenuse|üleandmise)[\s-]*)(?:\bkuupäev|\bdate)(?![ \t]*(?:due|paid)\b)`,
  String.raw`(?:tellimuse\s*kuupäev|order\s*date)`,
];
const DUE_DATE_LABELS: readonly string[] = [String.raw`(?:due\s*date|date\s*due|maksetähtaeg|tähtaeg)`];

interface ExtractedDates { invoice_date?: string; due_date?: string; invoice_date_unlabelled?: true; invoice_date_ambiguous?: true }

export function extractDates(rawText: string): ExtractedDates {
  return selectDates(rawText).dates;
}

/**
 * #65 part 2: other dates printed at the same explicit label ("Arve kuupäev"
 * twice with different dates). Reported in a note, never held. The generic
 * "date" labels are left out: they name many other dates.
 */
function dateLabelDisagreementNote(text: string, name: string, picked: { value: string; label: string } | undefined): string[] {
  if (!picked) return [];
  const values = new Set([...text.matchAll(labelledDateRe(picked.label, "giu"))]
    .map(match => normalizeDate(match[1] ?? "")).filter(value => value !== undefined));
  return values.size > 1
    ? [`${name}_labels_disagree: the document prints different dates at this label (${[...values].slice(0, 5).join(", ")}); ${picked.value} was read. Compare it with the document.`]
    : [];
}

/** The dates, with the label (regex source) each was read at; a date without one is the positional fallback. */
function selectDates(rawText: string): { dates: ExtractedDates; labels: { invoice_date?: string; due_date?: string }; notes: string[] } {
  const text = bindPaymentDateColumns(rawText);
  const invoiceDate = extractDateByLabels(text, INVOICE_DATE_LABELS);
  const dueDate = extractDateByLabels(text, DUE_DATE_LABELS);

  if (invoiceDate || dueDate) {
    return {
      dates: {
        invoice_date: invoiceDate?.value,
        due_date: dueDate?.value,
        ...(invoiceDate && slashInvoiceDateAmbiguous(text, invoiceDate.raw) ? { invoice_date_ambiguous: true as const } : {}),
      },
      labels: { invoice_date: invoiceDate?.label, due_date: dueDate?.label },
      notes: [
        ...dateLabelDisagreementNote(text, "invoice_date", invoiceDate?.label === INVOICE_DATE_LABELS[0] ? invoiceDate : undefined),
        ...dateLabelDisagreementNote(text, "due_date", dueDate),
      ],
    };
  }

  const rawDates = [...text.matchAll(new RegExp(`\\b(${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})\\b`, "giu"))]
    .map(match => ({ raw: match[1] ?? "", value: normalizeDate(match[1] ?? "") }))
    .filter((date): date is { raw: string; value: string } => date.value !== undefined);

  // The first date elsewhere on the page cannot replace an invoice-date
  // value lost under a leader. Reuse the checker's lost-cell definition;
  // unrelated leader cells (for example a signature) keep the fallback.
  const lostInvoiceDate = text.split("\n").some((raw, index) => {
    const line = { id: String(index), text: raw.trim().replace(/\s{2,}/g, COLUMN_MARK) };
    const cells = lineCells(line.text);
    return lostValueLeaders([line]).some((hit) => {
      const own = cells[hit.cell]!.text.replace(LEADER_RUN_RE, " ").trim();
      const label = own || cells[hit.cell - 1]?.text.trim() || "";
      return /^(?:invoice\s*date|arve\s*kuupäev|arve\s*kpv|issue\s*date|date\s*of\s*issue|date\s*issued|väljastamise\s*kuupäev|koostamise\s*kuupäev|kuupäev|date)\s*[:\s-]*$/iu.test(label);
    });
  });

  // No label bound these dates: an unlabelled value is not proof, so the
  // receipt is held (the dates themselves are kept).
  return {
    dates: {
      invoice_date: lostInvoiceDate ? undefined : rawDates[0]?.value,
      due_date: rawDates[1]?.value,
      ...(!lostInvoiceDate && rawDates[0] !== undefined ? { invoice_date_unlabelled: true as const } : {}),
      ...(!lostInvoiceDate && rawDates[0] !== undefined && slashInvoiceDateAmbiguous(text, rawDates[0].raw)
        ? { invoice_date_ambiguous: true as const }
        : {}),
    },
    labels: {},
    notes: [],
  };
}

/**
 * Every calendar date printed anywhere in the text, in ISO form. A slash date
 * with both parts 12 or less also yields its month-first reading, so a check
 * "is this date printed?" never misses a US-style date.
 */
export function printedDateValues(text: string): Set<string> {
  const dates = new Set<string>();
  for (const match of text.matchAll(new RegExp(`\\b(${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})\\b`, "giu"))) {
    const raw = match[1] ?? "";
    const value = normalizeDate(raw);
    if (value) dates.add(value);
    const slashed = /(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw.trim());
    if (slashed) {
      const monthFirst = toIsoDate(normalizeYearToken(slashed[3]!), Number(slashed[1]), Number(slashed[2]));
      if (monthFirst) dates.add(monthFirst);
    }
  }
  return dates;
}

/**
 * Every amount printed on any line of the text (a check "is this amount printed?"): absolute
 * values, or with `signed` each amount with the sign it is printed with.
 */
export function printedAmountValues(text: string, options: { signed?: boolean } = {}): number[] {
  return [...new Set(text.split(/\r?\n/).flatMap(line => extractAmountsFromLine(line, text, { includeZero: true })
    .map(amount => options.signed === true ? amount : Math.abs(amount))))];
}

// A payment-date label ("Date paid", "Paid on", "Makstud"): its date is when the invoice was paid, not issued.
const PAYMENT_DATE_LABEL_RE =
  /(?<![\p{L}\d])(?:date\s*paid|paid(?:\s*on)?|payment\s*date|makstud|tasutud|maksekuupäev|makse\s*kuupäev|tasumise\s*kuupäev|tasumiskuupäev)(?![\p{L}\d])/giu;
// A word that starts another date's label ("Invoice date", "Due", "Kuupäev").
const DATE_LABEL_WORD_RE = /(?<![\p{L}\d])(?:date|kuupäev|kpv|issued|due|tähtaeg)(?![\p{L}\d])/iu;

const PAYMENT_LABEL_CELL_RE = new RegExp(PAYMENT_DATE_LABEL_RE.source, "iu");
const DATE_CELL_RE = new RegExp(`^(?:${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})$`, "iu");
// One column cell: words joined by single spaces; two or more spaces, a tab or a no-break space end it.
const COLUMN_CELL_RE = /(?:\S| (?=\S))+/g;

/**
 * A heading row naming a payment column ("Invoice date    Date paid") over a row of
 * dates ("20.03.2026    24.03.2026") is rewritten as one "label date" line per column, so
 * each date keeps its own label and only the payment column's date is a payment date.
 * Dates go to the heading of their column (the same position when both rows have as many
 * cells, else the heading starting nearest to the date). Any other text is returned unchanged.
 */
function bindPaymentDateColumns(text: string): string {
  const lines = text.split("\n");
  const bound: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const headings = [...(lines[index] ?? "").matchAll(COLUMN_CELL_RE)];
    const values = [...(lines[index + 1] ?? "").matchAll(COLUMN_CELL_RE)];
    if (headings.length >= 2 && values.length > 0 && headings.some(cell => PAYMENT_LABEL_CELL_RE.test(cell[0])) &&
      !headings.some(cell => /\d/.test(cell[0])) && values.every(cell => DATE_CELL_RE.test(cell[0].trim()))) {
      for (const [position, value] of values.entries()) {
        const heading = headings.length === values.length
          ? headings[position]!
          : headings.reduce((best, cell) => Math.abs((cell.index ?? 0) - (value.index ?? 0)) < Math.abs((best.index ?? 0) - (value.index ?? 0)) ? cell : best);
        bound.push(`${heading[0]} ${value[0]}`);
      }
      index++;
      continue;
    }
    bound.push(lines[index] ?? "");
  }
  return bound.join("\n");
}

/**
 * Dates printed only as payment dates, in ISO form: the first date after a
 * payment label, directly after it (also on the next line: "Date paid" /
 * "March 24, 2026") or later on its line with no other date label between
 * ("Paid by card on 24.03.2026"). Another date on the same line
 * ("Invoice date 20.03.2026    Date paid 24.03.2026") keeps its own label.
 */
export function paymentOnlyDateValues(rawText: string): Set<string> {
  const text = bindPaymentDateColumns(rawText);
  const dates = [...text.matchAll(new RegExp(`\\b(${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})\\b`, "giu"))];
  const bound = new Set<RegExpMatchArray>();
  for (const label of text.matchAll(PAYMENT_DATE_LABEL_RE)) {
    const end = (label.index ?? 0) + label[0].length;
    const next = dates.find(date => (date.index ?? 0) >= end);
    if (!next) continue;
    const gap = text.slice(end, next.index);
    if (/^[\s:#.-]*$/.test(gap) || (!gap.includes("\n") && !DATE_LABEL_WORD_RE.test(gap))) bound.add(next);
  }
  let elsewhereText = text;
  for (const date of bound) {
    const start = date.index ?? 0;
    elsewhereText = elsewhereText.slice(0, start) + " ".repeat(date[0].length) + elsewhereText.slice(start + date[0].length);
  }
  const elsewhere = printedDateValues(elsewhereText);
  const paid = printedDateValues([...bound].map(date => date[0]).join("\n"));
  return new Set([...paid].filter(date => !elsewhere.has(date)));
}

function normalizeProvenanceSearchValue(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

function textItemContainsStringValue(item: LayoutTextItem, value: string): boolean {
  const normalizedItem = normalizeProvenanceSearchValue(item.text);
  const normalizedValue = normalizeProvenanceSearchValue(value);
  return normalizedValue.length > 0 && normalizedItem.includes(normalizedValue);
}

function textItemContainsAmountValue(item: LayoutTextItem, value: number): boolean {
  return extractAmountsFromLine(item.text).some(amount => Math.abs(amount - value) < 0.001);
}

function findTextItemForStringValue(value: string | undefined, textItems?: readonly LayoutTextItem[]): LayoutTextItem | undefined {
  if (!value || !textItems || textItems.length === 0) return undefined;
  return textItems.find(item => textItemContainsStringValue(item, value));
}

// A date is printed in many forms ("12.05.2026", "12/05/2026", "May 12,
// 2026"), so the item is found by the printed date that normalizes to the
// ISO value, not by the ISO string. OCR may split one date over adjacent
// words on a row ("12." + "05.2026", "May" + "12," + "2026"); a joined run
// takes only date-like words and their separators at most two character
// widths apart, and carries its weakest word's confidence. When several words
// print the date, the weakest one is used (fail-closed for the field gate).
const DATE_TOKEN_RE = new RegExp(`(?:${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})`, "giu");

function textHasDateValue(text: string, value: string): boolean {
  const printed = text.replace(/(\d)\s*,\s*(?=\d{4}\b)/g, "$1, ");
  return [...printed.matchAll(DATE_TOKEN_RE)].some(match => normalizeDate(match[0]) === value);
}

// Restore word boundaries after joining OCR fragments, including "12" +
// ",2026" and "12," + "20" + "26". Never apply this to whole document text.
const COMPACT_MONTH_FIRST = new RegExp(`^(${TEXTUAL_MONTH_SOURCE})(\\d{1,2},?)(\\d{4})$`, "u");
const COMPACT_DAY_FIRST = new RegExp(`^(\\d{1,2}\\.?)(${TEXTUAL_MONTH_SOURCE})(\\d{4})$`, "u");

// Strip only a leading label attached to a date fragment, never a separate
// label item (its OCR confidence is unrelated to the date).
function dateFragment(text: string): string {
  return text.trim().replace(/^(?:(?:arve\s*)?kuupäev|arve\s*kpv|(?:invoice\s*|issue\s*)?date)(?:\s*[:\-]\s*|\s+)(?=\S)/iu, "");
}

function joinedDateText(run: readonly LayoutTextItem[], value: string): string | undefined {
  const words = run.map((item, index) => index === 0 ? dateFragment(item.text) : item.text.trim());
  const printed = words.join(" ").replace(/ +([.,/-])/g, "$1");
  if (textHasDateValue(printed, value)) return printed;
  const joined = words.join("");
  if (textHasDateValue(joined, value)) return joined;
  const restored = joined.replace(/\s/g, "")
    .replace(COMPACT_MONTH_FIRST, "$1 $2 $3")
    .replace(COMPACT_DAY_FIRST, "$1 $2 $3");
  return textHasDateValue(restored, value) ? restored : undefined;
}

function isDateWord(text: string, months: readonly string[], first = false): boolean {
  if (/\d/.test(text)) return true;
  // OCR can split "mai" into "ma" + "i", or keep "Date: May" together.
  // Only admit fragments of the target month. joinedDateText still has to
  // recover the entire date before any confidence is used.
  const fragment = (first ? dateFragment(text) : text.trim()).toLowerCase().replace(/[.,]$/, "");
  if (!fragment) return false;
  return months.some(month => first
    ? month.startsWith(fragment) || fragment.endsWith(" " + month)
    : month.includes(fragment));
}

// "12.05.20" already normalizes to 2020. Keep that evidence, but also check
// whether adjacent digits complete a four-digit year with weaker confidence.
const SHORT_YEAR_END = /\d{1,2}[./]\d{1,2}[./]\d{2}$/;

function weakestItem(items: readonly LayoutTextItem[]): LayoutTextItem | undefined {
  return items.reduce<LayoutTextItem | undefined>((weakest, item) =>
    weakest === undefined || (item.confidence ?? 1) < (weakest.confidence ?? 1) ? item : weakest, undefined);
}

// A whole OCR item naming a delivery date cannot support the invoice date
// when another whole item explicitly labels that date as the invoice date.
// Split runs, generic labels and ambiguous copies still use the weakest read.
const labelledInvoiceDate = new RegExp(`^(?:invoice\\s*date|arve\\s*kuupäev)[:\\s-]*${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE}$`, "iu");
const labelledDeliveryDate = new RegExp(`^(?:delivery\\s*date|tarne\\s*kuupäev)[:\\s-]*${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE}$`, "iu");

function findTextItemForDateValue(value: string, textItems?: readonly LayoutTextItem[]): LayoutTextItem | undefined {
  return weakestItem(findTextItemsForDateValue(value, textItems));
}

function findTextItemsForDateValue(value: string, textItems?: readonly LayoutTextItem[]): LayoutTextItem[] {
  if (!textItems || textItems.length === 0) return [];
  const singles = new Set(textItems.filter(item => textHasDateValue(item.text, value)));
  // A confident single (e.g. delivery date) must not mask a weak split invoice date.
  // Native-only documents have no weaker OCR words to look for.
  if (singles.size && !textItems.some(item => item.confidence !== undefined)) return [...singles];
  const runs: LayoutTextItem[] = [...singles];
  const monthNumber = Number(value.slice(5, 7));
  const months = Object.keys(MONTH_NAME_TO_NUMBER).filter(name => MONTH_NAME_TO_NUMBER[name] === monthNumber);
  for (const [index, first] of textItems.entries()) {
    if (singles.has(first) ? !SHORT_YEAR_END.test(first.text.trim()) : !isDateWord(first.text, months, true)) continue;
    const row = textItems
      .filter((item, other) => other !== index
        && (item.pageNum ?? 1) === (first.pageNum ?? 1)
        && Math.abs(item.y - first.y) <= Math.max(first.height, item.height) / 2
        && item.x > first.x)
      .sort((left, right) => left.x - right.x);
    const run = [first];
    let yearSuffix = singles.has(first) ? value.slice(2, 4) : "";
    // Bound a run even when the day, month name and year split into characters.
    for (const next of row.slice(0, 16)) {
      const previous = run.at(-1)!;
      const charWidth = previous.width / Math.max(1, previous.text.length);
      const separator = /^[.,/-]$/.test(next.text.trim());
      if (yearSuffix) {
        const digits = next.text.trim();
        if (!digits || !yearSuffix.startsWith(digits)) break;
        yearSuffix = yearSuffix.slice(digits.length);
      }
      if (singles.has(next) || (!separator && !isDateWord(next.text, months)) || next.x - (previous.x + previous.width) > 2 * charWidth) break;
      run.push(next);
      if (separator || yearSuffix) continue;
      const printed = joinedDateText(run, value);
      if (!printed) continue;
      const confidences = run.map(item => item.confidence).filter((confidence): confidence is number => confidence !== undefined);
      runs.push({
        ...first,
        text: printed,
        width: next.x + next.width - first.x,
        ...(confidences.length > 0 ? { confidence: Math.min(...confidences) } : {}),
      });
      if (!SHORT_YEAR_END.test(printed)) break;
      yearSuffix = value.slice(2, 4);
    }
  }
  const explicitInvoice = [...singles].some(item => item.confidence !== undefined && labelledInvoiceDate.test(item.text.trim()));
  return explicitInvoice ? runs.filter(item => !singles.has(item) || !labelledDeliveryDate.test(item.text.trim())) : runs;
}

function findTextItemForAmountValue(field: AmountField, value: number, lineIndex: number | undefined, lines: readonly string[], textItems?: readonly LayoutTextItem[]): LayoutTextItem | undefined {
  if (!textItems || textItems.length === 0) return undefined;
  const line = lineIndex !== undefined ? lines[lineIndex] : undefined;
  if (line && classifyLayoutAmountLabel(line) === field) {
    const normalizedLine = clampTextLine(line);
    // A word-level amount can be attributed only when its visual row
    // reconstructs the complete source line. Bound work on repetitive scans.
    const candidates = textItems.filter(item => textItemContainsAmountValue(item, value));
    if (candidates.length <= 1 || candidates.length > 32) return weakestItem(candidates);
    const local = candidates.filter(item => {
      if (clampTextLine(item.text) === normalizedLine) return true;
      const row = textItems.filter(other => (other.pageNum ?? 1) === (item.pageNum ?? 1) &&
        Math.abs(other.y - item.y) <= Math.max(other.height, item.height) / 2);
      return clampTextLine(row.sort((a, b) => a.x - b.x).map(word => word.text).join(" ")) === normalizedLine;
    });
    return weakestItem(local.length ? local : candidates);
  }
  // Layout-bound amounts already have their own item. For an ambiguous
  // word-level fallback a strong item price cannot vouch for a weak total.
  return weakestItem(textItems.filter(item => textItemContainsAmountValue(item, value)));
}

function provenanceLocation(item: LayoutTextItem | undefined): Pick<FieldProvenance, "pageNum" | "bbox" | "confidence"> {
  if (!item) return {};
  return {
    pageNum: item.pageNum ?? 1,
    bbox: { x: item.x, y: item.y, width: item.width, height: item.height },
    ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
  };
}

/**
 * #65 part 2: the printed label and value a text selection read, so the same
 * occurrence can be found in the layout. `pattern` (global, group 1 = the
 * value, at the end of the match) is the winning label pattern; `copy` is the
 * selected occurrence's index among the `copies` it reads with that value.
 */
interface LabelledSelection {
  pattern: RegExp;
  /** Every value-shaped token (global), to find other printed copies of the value. */
  token: RegExp;
  accepts: (raw: string) => boolean;
  copy: number;
  copies: number;
  /** The text prints the value on a line below its label, not beside it. */
  below: boolean;
}

function labelledDateSelection(text: string, label: string, value: string): LabelledSelection {
  const pattern = labelledDateRe(label, "giu");
  const accepts = (raw: string) => normalizeDate(raw) === value;
  const matches = (source: string) => [...source.matchAll(pattern)].filter(match => accepts(match[1] ?? ""));
  // A label and value bound per column (bindPaymentDateColumns) are not beside each other in the printed text.
  const printed = matches(text);
  const copies = printed.length > 0 ? printed : matches(bindPaymentDateColumns(text));
  const isBelow = (match: RegExpMatchArray) => printed.length === 0 || match[0].includes("\n");
  const below = copies[0] !== undefined && isBelow(copies[0]);
  return { pattern, token: DATE_TOKEN_RE, accepts, copy: 0, copies: copies.filter(match => isBelow(match) === below).length, below };
}

interface LayoutRowSpans { row: LayoutRow; text: string; spans: Array<{ item: LayoutTextItem; start: number; end: number }> }

// Items touching each other are one word; a gap wider than the text is high, or an overlap, is a column gap.
function layoutRowSpans(row: LayoutRow): LayoutRowSpans {
  let text = "";
  const spans: LayoutRowSpans["spans"] = [];
  for (const item of row.items) {
    const previous = spans.at(-1)?.item;
    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      text += gap > item.height || gap < -0.3 * item.height ? "\t" : gap <= 0.1 * item.height ? "" : " ";
    }
    const start = text.length;
    text += item.text.trim();
    spans.push({ item, start, end: text.length });
  }
  return { row, text, spans };
}

function itemsAt({ text, spans }: LayoutRowSpans, start: number, end: number): LayoutTextItem[] {
  return spans.filter(span => /\S/.test(text.slice(Math.max(start, span.start), Math.min(end, span.end)))).map(span => span.item);
}

/** The box around items whose `y` is their centre line (bindSelection). */
function centredBox(items: readonly LayoutTextItem[]): { x: number; y: number; width: number; height: number } {
  const x = Math.min(...items.map(item => item.x));
  const y = Math.min(...items.map(item => item.y - item.height / 2));
  return {
    x, y,
    width: Math.max(...items.map(item => item.x + item.width)) - x,
    height: Math.max(...items.map(item => item.y + item.height / 2)) - y,
  };
}

function boxCentreY(items: readonly LayoutTextItem[]): number {
  const box = centredBox(items);
  return box.y + box.height / 2;
}

function sameColumn(a: readonly LayoutTextItem[], b: readonly LayoutTextItem[]): boolean {
  const [first, second] = [centredBox(a), centredBox(b)];
  return Math.min(first.x + first.width, second.x + second.width) > Math.max(first.x, second.x);
}

interface BoundValue { label: LayoutTextItem[]; labelText: string; value: LayoutTextItem[] }

/**
 * The layout items of the selected label and value: the value beside its label
 * on one row, or directly below it in the same column. Undefined unless the
 * layout shows exactly as many copies as the text does, so a location is
 * proved or left unknown, never guessed.
 */
function bindSelection(selection: LabelledSelection | undefined, dateLabel: string | undefined, textItems?: readonly LayoutTextItem[]): BoundValue | undefined {
  if (!selection || !textItems?.length) return undefined;
  // Oversized text (a logo) would pull the lines beside it into one row.
  const heights = textItems.map(item => item.height).sort((a, b) => a - b);
  const maxHeight = 2.5 * heights[Math.floor(heights.length / 2)]!;
  // Rows are grouped by the centre line: on a tilted photo a long word's box is taller than its neighbours'.
  const items = textItems.filter(item => item.height <= maxHeight).map(item => ({ ...item, y: item.y + item.height / 2 }));
  // Tight rows first (dense lines), then the usual tolerance (a label centred beside a two-line value).
  for (const tolerance of [{ heights: 0.4, min: 2 }, undefined]) {
    const bound = boundCopies(selection, dateLabel, groupLayoutRows(items, tolerance).map(layoutRowSpans));
    if (bound.length === selection.copies) return bound[selection.copy];
  }
  return undefined;
}

function boundCopies(selection: LabelledSelection, dateLabel: string | undefined, rows: readonly LayoutRowSpans[]): BoundValue[] {
  const bound: BoundValue[] = [];
  const labelRe = dateLabel === undefined ? undefined : new RegExp(`${dateLabel}[:\\s-]*(?=\\t|$)`, "giu");
  const printed = rows.flatMap(spans => [...spans.text.matchAll(selection.token)]
    .filter(match => selection.accepts(match[0]))
    .map(match => itemsAt(spans, match.index, match.index + match[0].length)));
  // Another copy right above or below the value could be the one on the label's line.
  const clearlyNearest = (label: readonly LayoutTextItem[], value: readonly LayoutTextItem[]) => {
    const distance = (items: readonly LayoutTextItem[]) => Math.abs(boxCentreY(items) - boxCentreY(label));
    return printed.every(copy => copy[0] === value[0] || layoutItemPageNum(copy[0]!) !== layoutItemPageNum(value[0]!)
      || !sameColumn(copy, value) || distance(copy) > 2 * distance(value));
  };
  const besideDate = new RegExp(`^\\s*${DATE_TOKEN_RE.source}`, "iu");
  for (const [index, spans] of rows.entries()) {
    for (const match of selection.below ? [] : spans.text.matchAll(selection.pattern)) {
      const raw = match[1] ?? "";
      if (!selection.accepts(raw)) continue;
      const end = match.index + match[0].length;
      const labelText = match[0].slice(0, match[0].length - raw.length);
      const label = itemsAt(spans, match.index, end - raw.length);
      const value = itemsAt(spans, end - raw.length, end);
      if (clearlyNearest(label, value)) bound.push({ label, labelText, value });
    }
    if (!selection.below || !labelRe) continue;
    for (const match of spans.text.matchAll(labelRe)) {
      // A label with a date beside it owns that one, not the date below.
      if (besideDate.test(spans.text.slice(match.index + match[0].length))) continue;
      const label = itemsAt(spans, match.index, match.index + match[0].length);
      const box = centredBox(label);
      const isUnder = (items: readonly LayoutTextItem[]) => {
        return boxCentreY(items) > box.y + 0.8 * box.height && centredBox(items).y - (box.y + box.height) <= 2 * box.height
          && sameColumn(items, label);
      };
      // The nearest row holding anything under the label (the label's own row when a logo joined the two lines).
      const below = rows.slice(index).find(candidate => candidate.row.pageNum === spans.row.pageNum
        && candidate.row.items.some(item => isUnder([item])));
      if (!below) continue;
      for (const date of below.text.matchAll(DATE_TOKEN_RE)) {
        const value = itemsAt(below, date.index, date.index + date[0].length);
        if (selection.accepts(date[0]) && isUnder(value)) bound.push({ label, labelText: match[0], value });
      }
    }
  }
  return bound;
}

/**
 * What a selected date was read from. Without a proved label (or with none:
 * the positional fallback) its place is known only when the document prints
 * the date once; the label then stays unnamed.
 */
function dateEvidence(text: string, value: string, label: string | undefined, textItems?: readonly LayoutTextItem[]): SelectionEvidence {
  const bound = label !== undefined ? bindSelection(labelledDateSelection(text, label, value), label, textItems) : undefined;
  if (bound) return boundLocation(bound);
  const printed = findTextItemsForDateValue(value, textItems);
  return {
    ...(printed.length === 1 ? { ...provenanceLocation(printed[0]), text_origin: textOrigin(printed) } : {}),
    ...(label === undefined ? { fallback: true as const } : {}),
  };
}

function textOrigin(items: readonly LayoutTextItem[]): "native" | "ocr" {
  return items.some(item => item.confidence !== undefined) ? "ocr" : "native";
}

type SelectionEvidence = Pick<FieldProvenance, "pageNum" | "bbox" | "confidence" | "label" | "text_origin" | "fallback">;

/** Location evidence of a selected value: its page and box, its printed label and whether it is text layer or OCR. */
function boundLocation(bound: BoundValue): SelectionEvidence {
  const confidence = weakestItem(bound.value)?.confidence;
  return {
    ...(confidence !== undefined ? { confidence } : {}),
    pageNum: bound.value[0]!.pageNum ?? 1,
    bbox: centredBox(bound.value),
    label: {
      // Only words of the fixed label pattern, so no free document text.
      text: bound.labelText.replace(/[\s:#.-]+$/, "").replace(/\s+/g, " "),
      bbox: centredBox(bound.label),
    },
    text_origin: textOrigin(bound.value),
  };
}

function identifierSourceFromRationale(rationale?: ExtractedReceiptFields["reg_code_rationale"] | ExtractedReceiptFields["vat_no_rationale"]): FieldProvenance["source"] {
  switch (rationale) {
    case "labeled":
      return "label";
    case "coordinate_confirmed":
    case "coordinate_confirmed_echo":
    case "coordinate_rejected":
    case "identity_block":
      return "coordinate";
    case "bare_structural":
      return "regex";
    case "buyer_section_only":
    case "excluded_self":
      return "fallback";
    default:
      return "unknown";
  }
}

function supplierNameSource(text: string, fileName: string, supplierName: string | undefined): { source: FieldProvenance["source"]; rationale?: string } {
  if (!supplierName) return { source: "unknown" };
  const lines = text.split(/\r?\n/).map(clampTextLine).filter(Boolean);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (SUPPLIER_LABEL_RE.test(line)) {
      const labelledCandidate = cleanSupplierCandidate(line);
      const nextLineCandidate = cleanSupplierCandidate(lines[index + 1] ?? "");
      if (labelledCandidate === supplierName || nextLineCandidate === supplierName) {
        return { source: "label", rationale: "labeled" };
      }
    }
  }
  const fileToken = normalizeFilenameToken(fileName).replace(/-/g, " ");
  if (fileToken && fileToken === supplierName) {
    return { source: "fallback", rationale: "filename_token" };
  }
  return { source: "ocr", rationale: "top_line" };
}

function invoiceNumberSource(text: string, invoiceNumber: string): { source: FieldProvenance["source"]; rationale?: string } {
  if (invoiceNumber.startsWith("AUTO-")) return { source: "fallback", rationale: "filename_token" };
  const labelPatterns = [
    TICKET_NUMBER_RE,
    new RegExp(String.raw`(?:arve(?:\/tehingu)?(?:-saateleht)?\s*(?:nr|number|no\.?)|invoice\s*(?:nr|number|no\.?)|dokumendi\s*nr|receipt\s*(?:nr|number|no\.?)|tellimuse\s*number|order\s*number|booking\s*(?:number|no\.?)|pileti\s*nr)[:#\s.-]*(${DOTTED_ORDER_PREFIX}[A-Z0-9/_-]{3,})`, "i"),
    /(?:number|nr|no\.?)[:#\s-]*([A-Z0-9/_-]{3,})/i,
  ];
  for (const pattern of labelPatterns) {
    const match = text.match(pattern);
    if (match?.[1]?.trim() === invoiceNumber) {
      return { source: "label", rationale: "labeled" };
    }
  }
  return { source: "regex", rationale: "pattern_match" };
}

function dateSource(text: string, value: string): { source: FieldProvenance["source"]; rationale?: string } {
  const labelPatterns = [
    new RegExp(`(?:invoice\\s*date|arve\\s*kuupäev|arve\\s*kpv|kuupäev|date|issue\\s*date|date\\s*of\\s*issue|tellimuse\\s*kuupäev|date\\s*paid|receipt\\s*date|purchase\\s*date|\\bostetud|\\bostu\\s*kuupäev|\\bostukuupäev|\\bpurchased(?:\\s*on)?)[:\\s-]*(${WEEKDAY_PREFIX_SOURCE}${DATE_VALUE_SOURCE})`, "iu"),
  ];
  for (const pattern of labelPatterns) {
    const match = text.match(pattern);
    if (match?.[1] && normalizeDate(match[1]) === value) {
      return { source: "label", rationale: "labeled" };
    }
  }
  return { source: "regex", rationale: "date_pattern" };
}

function buildFieldProvenance(
  text: string,
  fileName: string,
  identifiers: ReturnType<typeof extractPdfIdentifiers>,
  amounts: ExtractedAmountsWithMetadata,
  fields: Pick<ExtractedReceiptFields, "supplier_name" | "invoice_number" | "invoice_date" | "due_date" | "currency">,
  selected: { invoice_number?: LabelledSelection; dates: { invoice_date?: string; due_date?: string } },
  textItems?: readonly LayoutTextItem[],
  layoutSupplierNameItem?: LayoutTextItem,
  layoutSupplierNameRationale?: string,
): FieldProvenance[] {
  const provenance: FieldProvenance[] = [];
  const lines = text.split(/\r?\n/).map(clampTextLine).filter(Boolean);

  const pushString = (
    field: FieldProvenance["field"],
    value: string | undefined,
    source: FieldProvenance["source"],
    rationale?: string,
    textItem?: LayoutTextItem,
  ) => {
    if (value === undefined) return;
    provenance.push({
      field,
      value,
      source,
      ...provenanceLocation(textItem ?? findTextItemForStringValue(value, textItems)),
      ...(rationale ? { rationale } : {}),
    });
  };

  const supplierSource = layoutSupplierNameItem
    ? { source: "coordinate" as const, rationale: layoutSupplierNameRationale }
    : supplierNameSource(text, fileName, fields.supplier_name);
  pushString("supplier_name", fields.supplier_name, supplierSource.source, supplierSource.rationale, layoutSupplierNameItem);
  // P2 E1: occurrence evidence over EVERY candidate source of the name, so the
  // first text item matched above (which may be an unrelated native line such as
  // "Printed on …") cannot hide an OCR or file-name origin.
  const supplierEntry = fields.supplier_name !== undefined ? provenance.at(-1) : undefined;
  if (supplierEntry && fields.supplier_name !== undefined) {
    const supplierName = fields.supplier_name;
    if ((textItems ?? []).some(item => item.confidence !== undefined && textItemContainsStringValue(item, supplierName))) {
      supplierEntry.ocr_occurrence = true;
    }
    const fileToken = normalizeProvenanceSearchValue(normalizeFilenameToken(fileName).replace(/-/g, " "));
    if (fileToken.length > 0 && fileToken === normalizeProvenanceSearchValue(supplierName)) {
      supplierEntry.filename_occurrence = true;
    }
  }
  pushString(
    "supplier_reg_code",
    identifiers.supplier_reg_code,
    identifierSourceFromRationale(identifiers.reg_code_rationale),
    identifiers.reg_code_rationale,
  );
  pushString(
    "supplier_vat_no",
    identifiers.supplier_vat_no,
    identifierSourceFromRationale(identifiers.vat_no_rationale),
    identifiers.vat_no_rationale,
  );
  pushString("iban", identifiers.supplier_iban, "regex", "pattern_match");
  pushString("ref_number", identifiers.ref_number, "regex", "pattern_match");

  if (fields.invoice_number !== undefined) {
    const source = invoiceNumberSource(text, fields.invoice_number);
    const bound = bindSelection(selected.invoice_number, undefined, textItems);
    // The confidence of an unproved place is still reported (invoice_number_low_ocr_confidence).
    const confidence = bound ? undefined : findTextItemForStringValue(fields.invoice_number, textItems)?.confidence;
    provenance.push({
      field: "invoice_number",
      value: fields.invoice_number,
      source: source.source,
      ...(bound ? boundLocation(bound) : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(selected.invoice_number?.pattern === GENERIC_NUMBER_LABEL_RE || source.source === "fallback" ? { fallback: true as const } : {}),
      ...(source.rationale ? { rationale: source.rationale } : {}),
    });
  }

  if (fields.invoice_date !== undefined) {
    const source = dateSource(text, fields.invoice_date);
    // The place is the selected copy; the confidence stays the weakest copy's, so
    // the field gate (low_field_ocr_confidence) cannot be released by it.
    const confidence = findTextItemForDateValue(fields.invoice_date, textItems)?.confidence;
    provenance.push({
      field: "invoice_date",
      value: fields.invoice_date,
      source: source.source,
      ...dateEvidence(text, fields.invoice_date, selected.dates.invoice_date, textItems),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(source.rationale ? { rationale: source.rationale } : {}),
    });
  }

  if (fields.due_date !== undefined) {
    const label = selected.dates.due_date;
    provenance.push({
      field: "due_date",
      value: fields.due_date,
      source: label !== undefined ? "label" : "regex",
      ...dateEvidence(text, fields.due_date, label, textItems),
      rationale: label !== undefined ? "labeled" : "date_pattern",
    });
  }

  if (fields.currency !== undefined) {
    pushString("currency", fields.currency, "regex", "currency_pattern");
  }

  for (const amount of amounts.provenance) {
    provenance.push({
      field: amount.field,
      value: amount.value,
      source: amount.source,
      ...provenanceLocation(amount.textItem ?? findTextItemForAmountValue(amount.field, amount.value, amount.lineIndex, lines, textItems)),
      rationale: amount.rationale,
    });
  }

  return provenance.slice(0, 16);
}

export function normalizeCounterpartyName(name?: string | null): string {
  return normalizeCompanyNameShared(name, { stripNonAlphanumeric: true });
}

export function hasRecurringSimilarAmounts(amounts: number[]): boolean {
  if (amounts.length < 2) return false;
  const sorted = [...amounts].sort((a, b) => a - b);
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  const avg = sorted.reduce((sum, amount) => sum + amount, 0) / sorted.length;
  return roundMoney(max - min) <= Math.max(2, roundMoney(avg * 0.05));
}

export function looksLikePersonCounterparty(normalizedCounterparty: string, rawCounterparty?: string): boolean {
  if (!normalizedCounterparty) {
    return false;
  }
  if (PERSON_COUNTERPARTY_COMPANY_WORD_RE.test(normalizedCounterparty)) {
    return false;
  }
  if (rawCounterparty && hasAllCapsWord(rawCounterparty)) {
    return false;
  }
  const parts = normalizedCounterparty.split(" ").filter(Boolean);
  return parts.length >= 2 && parts.length <= 4;
}

/**
 * VAT config of an auto-booked (classified bank transaction) purchase item.
 * A company that is not fully VAT-registered folds VAT into the cost: rate "-",
 * no reverse charge, so the item net is the paid gross. A VAT-registered one
 * takes the booking suggestion's rate / reverse charge, else rate "-".
 */
export function getAutoBookedVatConfig(
  isVatRegistered: boolean,
  bookingSuggestion?: Pick<BookingSuggestion, "item"> | null,
): Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id"> {
  if (!isVatRegistered) return { vat_rate_dropdown: "-" };
  return getBookingSuggestionVatConfig(bookingSuggestion) ?? { vat_rate_dropdown: "-" };
}

export function getBookingSuggestionVatConfig(
  bookingSuggestion?: Pick<BookingSuggestion, "item"> | null,
): Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id"> | undefined {
  if (!bookingSuggestion) {
    return undefined;
  }

  const vatRateDropdown = bookingSuggestion.item.vat_rate_dropdown;
  const reversedVatId = bookingSuggestion.item.reversed_vat_id;

  if (vatRateDropdown === undefined && reversedVatId === undefined) {
    return undefined;
  }

  return {
    ...(vatRateDropdown !== undefined ? { vat_rate_dropdown: vatRateDropdown } : {}),
    ...(reversedVatId !== undefined && reversedVatId !== null ? { reversed_vat_id: reversedVatId } : {}),
  };
}

export function deriveAutoBookedNetAmount(
  grossAmount: number,
  vatConfig: Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id">,
): number {
  const rate = parseVatRateDropdown(vatConfig.vat_rate_dropdown);
  if (!rate || vatConfig.reversed_vat_id) {
    return roundMoney(grossAmount);
  }
  return roundToDecimals(grossAmount / (1 + rate / 100), AUTO_BOOKED_NET_DECIMALS);
}

export function deriveAutoBookedVatPrice(
  grossAmount: number,
  vatConfig: Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id">,
): number {
  if (vatConfig.reversed_vat_id) {
    return 0;
  }
  const rate = parseVatRateDropdown(vatConfig.vat_rate_dropdown);
  if (!rate) {
    return 0;
  }
  return roundMoney(grossAmount - deriveAutoBookedNetAmount(grossAmount, vatConfig));
}

export function categorizeTransactionGroup(input: TransactionGroupClassificationInput): TransactionGroupClassification {
  const result = categorizeTransactionGroupByPattern(input);
  // An unsigned stored "C" is no proof of direction, and apply books purchase invoices only for proven
  // outgoing rows — so keep the category as a hint but never offer apply.
  const sample = input.transactions[0];
  if (result.apply_mode !== "review_only" && sample && bankTransactionDirection(sample) === "unknown") {
    return { ...result, apply_mode: "review_only", reasons: [...result.reasons, "direction_unknown"] };
  }
  return result;
}

function categorizeTransactionGroupByPattern(input: TransactionGroupClassificationInput): TransactionGroupClassification {
  const counterparty = input.normalized_counterparty;
  const displayCounterparty = input.display_counterparty;
  const sample = input.transactions[0];
  const amounts = input.transactions.map(transaction => Math.abs(transaction.amount));
  const recurring = input.transactions.length >= 2;
  const similarAmounts = hasRecurringSimilarAmounts(amounts);
  const reasons: string[] = [];

  if (!sample) {
    return {
      category: "unknown",
      apply_mode: "review_only",
      recurring: false,
      similar_amounts: false,
      reasons: ["no_transactions"],
    };
  }

  // The rules below read the direction off `sample`; a group mixing incoming
  // and outgoing rows cannot be classified from one row.
  const sampleDirection = bankTransactionDirection(sample);
  if (input.transactions.some(transaction => bankTransactionDirection(transaction) !== sampleDirection)) {
    return {
      category: "unknown",
      apply_mode: "review_only",
      recurring,
      similar_amounts: similarAmounts,
      reasons: ["mixed_transaction_directions"],
    };
  }

  const feeText = input.transactions
    .map(transaction => `${transaction.description ?? ""} ${transaction.bank_subtype ?? ""}`.toLowerCase())
    .join(" ");
  if (
    bankTransactionDirection(sample) !== "incoming" &&
    /(lhv|swedbank|seb|luminor|coop)/i.test(counterparty) &&
    (/(fee|teenustasu|service charge|commission|monthly fee|haldustasu)/i.test(feeText) ||
      Math.max(...amounts) <= 20)
  ) {
    reasons.push("bank_counterparty_with_fee_pattern");
    return {
      category: "bank_fees",
      apply_mode: "purchase_invoice",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (/(emta|maksu ja tolliamet)/i.test(counterparty)) {
    reasons.push("matched_estonian_tax_authority");
    return {
      category: "tax_payments",
      apply_mode: "review_only",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (input.owner_counterparties?.has(counterparty)) {
    reasons.push("matched_known_owner_counterparty");
    return {
      category: "owner_transfers",
      apply_mode: "review_only",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (bankTransactionDirection(sample) === "incoming") {
    reasons.push("incoming_without_sale_invoice");
    return {
      category: "revenue_without_invoice",
      apply_mode: "review_only",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (recurring && similarAmounts && looksLikePersonCounterparty(counterparty, displayCounterparty)) {
    reasons.push("recurring_person_counterparty");
    return {
      category: "salary_payroll",
      apply_mode: "review_only",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (recurring && similarAmounts) {
    reasons.push("recurring_similar_amounts");
    return {
      category: "saas_subscriptions",
      apply_mode: "purchase_invoice",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  if (
    /(bolt|uber|wolt)/i.test(counterparty) ||
    input.transactions.some(transaction => isCardPurchase(transaction))
  ) {
    reasons.push("card_purchase_pattern");
    return {
      category: "card_purchases",
      apply_mode: "purchase_invoice",
      recurring,
      similar_amounts: similarAmounts,
      reasons,
    };
  }

  reasons.push("no_known_pattern");
  return {
    category: "unknown",
    apply_mode: "review_only",
    recurring,
    similar_amounts: similarAmounts,
    reasons,
  };
}

const OFFER_HEADING_RE =
  /^\s*(?:meeldetuletus\s*\/\s*)?(?:müügipakkumine|hinnapakkumine|pakkumine|quotation|quote|price\s+quote|pro\s?-?forma(?:\s+invoice)?|proforma-arve)(?:\s+(?:nr\.?|no\.?|#)\s*\S+)?\s*:?\s*$/iu;
const INVOICE_HEADING_RE =
  /^\s*(?:arve|invoice|ostuarve|sularahaarve)\b(?:\s+(?:nr\.?|no\.?)\s*\S+)?\s*$/iu;

/**
 * The document's title is a sales offer / quote / proforma heading — a WHOLE
 * line, not a mention ("vastavalt hinnapakkumisele nr 5") — and no invoice
 * heading comes before it.
 */
export function looksLikeOfferDocument(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const offerIndex = lines.findIndex(line => OFFER_HEADING_RE.test(line));
  if (offerIndex < 0) return false;
  const invoiceIndex = lines.findIndex(line => INVOICE_HEADING_RE.test(line));
  return invoiceIndex < 0 || offerIndex < invoiceIndex;
}

const SALES_INVOICE_KEYWORDS_RE = /\b(müügiarve|sale invoice)\b/i;
const INVOICE_KEYWORDS_RE = /\b(arve|invoice|ostuarve|bill to)\b/i;
const RECEIPT_KEYWORDS_RE = /\b(receipt|kviitung|tšekk|tsekk|card slip|terminal)\b/i;
const EXPENSE_KEYWORDS_RE = /\b(bolt|wolt|uber|forus|taxi|parking|fuel|restaurant|cafe)\b/i;
const TRAVEL_TICKET_KEYWORDS_RE = /\b(pileti nr|ticket no|reisija nimi|reisi kokkuvõte|lux express)\b/i;
const ORDER_RECEIPT_KEYWORDS_RE = /\b(order details|your order has been received|payment method)\b/i;
const NON_INVOICE_CONFIRMATION_KEYWORDS_RE =
  /\b(see ei ole arve|this is not an invoice|tehingu kinnitus|order summary|sinu tellimuse kokkuvõte)\b/i;
const CARD_TERMINAL_RECEIPT_KEYWORDS_RE = /\b(kaarditerminal|card terminal|maksemeetod|makseviis)\b/i;

/**
 * A travel ticket that says nothing about its payer: travel-ticket words and none of the other classification
 * words (no invoice word, no receipt/card/payment-method line, no expense or confirmation word). Classified
 * owner-paid or unclassifiable because the payer is unknown. A plain Sõidupilet without other
 * cues stays unclassifiable outside the batch. The batch holds it for the owner to identify the payer.
 */
export function isPayerlessTravelTicket(text: string, fileName: string): boolean {
  const combined = `${text}\n${fileName}`;
  return (TRAVEL_TICKET_KEYWORDS_RE.test(combined) || /\bsõidupilet\b/iu.test(text.normalize("NFC"))) && ![
    SALES_INVOICE_KEYWORDS_RE, INVOICE_KEYWORDS_RE, RECEIPT_KEYWORDS_RE, EXPENSE_KEYWORDS_RE,
    ORDER_RECEIPT_KEYWORDS_RE, NON_INVOICE_CONFIRMATION_KEYWORDS_RE, CARD_TERMINAL_RECEIPT_KEYWORDS_RE,
  ].some(pattern => pattern.test(combined)) && !looksLikeOfferDocument(text);
}

export function classifyReceiptDocument(text: string, fileName: string, ownCompanyName?: string): ReceiptClassification {
  const combined = `${text}\n${fileName}`;
  const hasSalesInvoiceKeywords = SALES_INVOICE_KEYWORDS_RE.test(combined);
  const hasInvoiceKeywords = INVOICE_KEYWORDS_RE.test(combined);
  const hasReceiptKeywords = RECEIPT_KEYWORDS_RE.test(combined);
  const hasExpenseKeywords = EXPENSE_KEYWORDS_RE.test(combined);
  const hasTravelTicketKeywords = TRAVEL_TICKET_KEYWORDS_RE.test(combined);
  const hasOrderReceiptKeywords = ORDER_RECEIPT_KEYWORDS_RE.test(combined);
  const hasNonInvoiceConfirmationKeywords = NON_INVOICE_CONFIRMATION_KEYWORDS_RE.test(combined);
  const hasCardTerminalReceiptKeywords = CARD_TERMINAL_RECEIPT_KEYWORDS_RE.test(combined);
  // "Makseviis: Seppo oü kaart": paid with the active company's own card, so a purchase to book, not an owner's
  // expense to reimburse. The value before the card word must be exactly this company's name (a bank's "Swedbank AS
  // kaart", a seller's name or another company of the owner never counts).
  const paymentMethods = text.split(/\r?\n/).flatMap(line => {
    const label = /(?:^|[¦|]|(?<![ \t])(?: *\t| {2}))[ \t]*(?:makseviis|maksemeetod|payment method)\b[ \t:]*/iu.exec(line);
    return label ? [line.slice(label.index + label[0].length).trim()] : [];
  });
  const paidWithOwnCompanyCard = ownCompanyName !== undefined && paymentMethods.length === 1 &&
    sameCompanyIdentity(/^([^¦|;]+?)\s+(?:kaart|card)(?:\s+(?:ending\s+|[*•]+)\d{4})?$/iu.exec(paymentMethods[0]!)?.[1], ownCompanyName) &&
    !/(?:makse (?:ebaõnnestus|lükati tagasi)|payment (?:failed|declined)|(?:makse staatus|payment status)\s*:\s*(?:failed|declined|ebaõnnestunud|tagasi lükatud))/iu.test(text);

  if (hasSalesInvoiceKeywords || looksLikeOfferDocument(text)) {
    return "unclassifiable";
  }

  if (hasNonInvoiceConfirmationKeywords) {
    return "owner_paid_expense_reimbursement";
  }

  if (hasExpenseKeywords && hasCardTerminalReceiptKeywords && !paidWithOwnCompanyCard) {
    return "owner_paid_expense_reimbursement";
  }

  // Payment receipts: a "Receipt" header / `Receipt-*` filename combined
  // with both payment-confirmation language ("Date paid", "Amount paid",
  // "Receipt number", "Payment history") AND a referenced invoice number.
  // These are confirmations of payment for an invoice that already exists
  // (or appears separately in the same batch). Booking them as their own
  // purchase_invoice creates a duplicate of the underlying invoice.
  // See issue #15.
  if (looksLikePaymentReceiptForInvoice(text, fileName) && !hasSalesInvoiceKeywords) {
    return "payment_receipt";
  }

  if (hasInvoiceKeywords) {
    return "purchase_invoice";
  }

  if (hasReceiptKeywords || hasExpenseKeywords || hasTravelTicketKeywords || hasOrderReceiptKeywords) {
    return paidWithOwnCompanyCard ? "purchase_invoice" : "owner_paid_expense_reimbursement";
  }

  return "unclassifiable";
}

const PAYMENT_RECEIPT_INDICATORS_RE =
  /\b(date\s*paid|amount\s*paid|receipt\s*number|payment\s*history|paid\s*on|makstud\s*kuupäev|tasumiskuupäev|maksekuupäev)\b/i;
// Stripe and similar gateways localise both the filename and the document
// header — accept the common Estonian / German / French equivalents in
// addition to the English "Receipt".
const PAYMENT_RECEIPT_FILENAME_RE = /^(?:receipt|kviitung|quittung|reçu|recu)[-_]/i;
const PAYMENT_RECEIPT_INVOICE_REFERENCE_RE =
  /\b(invoice\s*(?:number|nr|no\.?)|arve\s*(?:number|nr|no\.?)|bill\s*number|ostuarve\s*(?:number|nr))\b/i;
const PAYMENT_RECEIPT_HEADER_RE = /^[\s]*(?:receipt|kviitung|quittung|reçu|recu)\s*$/im;

/**
 * True when a document is a payment confirmation for an underlying invoice.
 * Strong signals: Receipt-prefixed filename OR explicit "Receipt" header,
 * combined with payment-confirmation language AND a reference back to an
 * invoice number. Mere appearance of the word "Receipt" anywhere in body
 * text is not enough — many invoices say "this serves as a receipt of …".
 */
function looksLikePaymentReceiptForInvoice(text: string, fileName: string): boolean {
  const hasIndicators = PAYMENT_RECEIPT_INDICATORS_RE.test(text);
  const hasInvoiceReference = PAYMENT_RECEIPT_INVOICE_REFERENCE_RE.test(text);
  if (!hasIndicators || !hasInvoiceReference) return false;
  // Require a structural signal — header or filename — so we don't catch
  // invoices that happen to summarise prior payment history.
  return PAYMENT_RECEIPT_FILENAME_RE.test(fileName) || PAYMENT_RECEIPT_HEADER_RE.test(text);
}

export function hasAutoBookableReceiptFields(
  extracted: Pick<ExtractedReceiptFields, "supplier_name" | "invoice_number" | "invoice_date" | "total_gross">,
): boolean {
  return Boolean(
    extracted.supplier_name &&
    extracted.invoice_date &&
    extracted.total_gross !== undefined &&
    hasConfidentInvoiceNumber(extracted.invoice_number),
  );
}

/** Snap the VAT to one of `rates` with the receipt rate tolerance max(0.02, net * 0.0005). */
export function snapVatRate(netAmount: number, vatAmount: number, rates: readonly number[]): number | undefined {
  if (!(netAmount > 0)) return undefined;
  // |net × rate / 100 − VAT| ≤ max(0.02, net × 0.0005), decided exactly in cents:
  // 20 × |net¢ × rate − 100 × VAT¢| ≤ max(4000, net¢) (rate as its exact decimal).
  if (!readAmountsWithinCents(netAmount, netAmount, 0) || !readAmountsWithinCents(vatAmount, vatAmount, 0)) return undefined;
  const netCents = BigInt(toCents(netAmount));
  const vatCents = BigInt(toCents(vatAmount));
  const bound = netCents > 4000n ? netCents : 4000n;
  return rates.find(rate => {
    if (!Number.isFinite(rate)) return false;
    const [rn, rd] = decimalFraction(rate);
    const gap = netCents * rn - 100n * vatCents * rd;
    return 20n * (gap < 0n ? -gap : gap) <= bound * rd;
  });
}

/** One printed line of a per-rate VAT breakdown: `rate` null = the non-taxed subtotal ("Käibemaksuta"). */
export interface MixedVatRateLine {
  rate: number | null;
  net: number;
  /** The line's VAT: 0 for the non-taxed line; the printed document VAT for the only rated line; absent when not printed. */
  vat?: number;
}

/** `proven`: the printed lines add up to the printed VAT and gross, so the document can be booked one item per line. */
export interface MixedVatRates {
  lines: MixedVatRateLine[];
  proven: boolean;
}

const MIXED_VAT_AMOUNT = String.raw`(?:€|eur)?\s*(-?\d[\d ]*[.,]\d{2})\s*(?:€|eur)?\s*$`;
// The label is at the end of a line that prints no other money figure before it (a table row
// "Remondifond … 17.70 0.00 KM-ta 17.70" is an item, not the subtotal).
const MIXED_VAT_ZERO_LINE_RE = new RegExp(String.raw`(?:^|\s)(?:käibemaksuta|km-ta)\s*:?\s*` + MIXED_VAT_AMOUNT, "i");
const MIXED_VAT_RATED_LINE_RE = new RegExp(String.raw`(?:^|\s)käibemaksuga\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*%\s*:?\s*` + MIXED_VAT_AMOUNT, "i");
const MIXED_VAT_MONEY_BEFORE_RE = /\d[.,]\d{2}(?!\d)/;
// An item line's exempt marker directly after its own money ("17.70 0.00 KM-ta").
const MIXED_VAT_EXEMPT_ITEM_MARKER_RE = /^(?:km-ta|\(km-ta\)|käibemaksuta)$/i;
const MIXED_VAT_ITEM_NET_ZERO_VAT_BEFORE_RE = /(?:^|\s)(\d+[.,]\d{2})\s+0[.,]00\s*$/;
const MIXED_VAT_ITEM_GROSS_AFTER_RE = /^\s*(?:€|eur)?\s*(\d+[.,]\d{2})\s*(?:€|eur)?\s*$/i;

// A standalone VAT-amount label ("Käibemaks", "KM", "VAT", "Tax"). Not the net labels
// "Käibemaksuta" / "KM-ta", not "Käibemaksuga" (a rated subtotal).
const VAT_AMOUNT_LABEL_TOKEN_RE = /(?<![\p{L}\p{N}-])(?:käibemaks|km|vat|tax)(?![\p{L}\p{N}]|-ta\b)/giu;
// "ilma KM", "without VAT", "excl. VAT", "incl. VAT", "sisaldab käibemaksu": not a VAT amount label.
const VAT_LABEL_QUALIFIER_BEFORE_RE = /(?:ilma|without|excl\.?|excluding|ex\.?|incl\.?|including|sisaldab)\s*$/i;

// The amount directly after a VAT-amount label, with only separators between. A rate
// ("KM 24%") or any other text after the label makes it an annotation: nothing is excluded.
const VAT_LABEL_DIRECT_AMOUNT_RE = /^(?:[\s:€]|eur(?![\p{L}\p{N}]))*\d[\d\s.,]*?\d(?![\d%]|[.,]\d|\s*%)/iu;

/**
 * A net-labelled row's amounts minus the one printed directly after a standalone VAT label
 * ("Netosumma 162,45  Käibemaks 30,02" gives 162,45). A value printed in both places is
 * kept; a row without such a label-amount pair keeps every amount.
 */
function amountsOutsideVatLabelSegments(line: string, amounts: readonly number[], documentContext: string): number[] {
  const netLabels = [...line.matchAll(new RegExp(RECEIPT_NET_LABEL_RE.source, "gi"))]
    .map(match => ({ start: match.index, end: match.index + match[0].length }));
  let scoped = line;
  let blanked = false;
  for (const match of line.matchAll(VAT_AMOUNT_LABEL_TOKEN_RE)) {
    const start = match.index;
    if (netLabels.some(label => start >= label.start && start < label.end)) continue;
    if (VAT_LABEL_QUALIFIER_BEFORE_RE.test(line.slice(0, start))) continue;
    const labelEnd = start + match[0].length;
    const direct = VAT_LABEL_DIRECT_AMOUNT_RE.exec(line.slice(labelEnd));
    if (!direct) continue;
    const end = labelEnd + direct[0].length;
    scoped = scoped.slice(0, start) + " ".repeat(end - start) + scoped.slice(end);
    blanked = true;
  }
  if (!blanked) return [...amounts];
  const kept = new Set(extractAmountsFromLine(scoped, documentContext));
  return amounts.filter(amount => kept.has(amount));
}

/** An exempt item row around its marker: "17.70 0.00" before it and the same 17.70 as the row's only figure after it. */
function isExemptItemRowAround(before: string, after: string): boolean {
  const net = MIXED_VAT_ITEM_NET_ZERO_VAT_BEFORE_RE.exec(before)?.[1];
  const gross = MIXED_VAT_ITEM_GROSS_AFTER_RE.exec(after)?.[1];
  return net !== undefined && gross !== undefined && net.replace(",", ".") === gross.replace(",", ".");
}

/**
 * A per-rate VAT breakdown printed under an invoice (#5c): a non-taxed subtotal line, one or more
 * "Käibemaksuga NN%" subtotal lines, next to the labelled VAT and gross. Proven only when the
 * subtotals plus the VAT equal the gross (±0.02), there is exactly one rated line, its rate is in
 * force on the invoice date and subtotal × rate equals the printed VAT (±0.02), and the net is the
 * gross minus the VAT. No number is changed; undefined when no such block is printed.
 */
export function detectMixedVatRates(
  text: string,
  fields: Pick<ExtractedReceiptFields, "total_net" | "total_vat" | "total_gross" | "invoice_date">,
): MixedVatRates | undefined {
  const zero: number[] = [];
  const rated: Array<{ rate: number; net: number }> = [];
  for (const line of text.split(/\r?\n/)) {
    const zeroMatch = MIXED_VAT_ZERO_LINE_RE.exec(line);
    const ratedMatch = zeroMatch ? null : MIXED_VAT_RATED_LINE_RE.exec(line);
    const match = zeroMatch ?? ratedMatch;
    if (!match || MIXED_VAT_MONEY_BEFORE_RE.test(line.slice(0, match.index))) continue;
    const net = parseAmount(match[match.length - 1]!, line, text);
    if (net === undefined) continue;
    if (zeroMatch) zero.push(net);
    else rated.push({ rate: Number(ratedMatch![1]!.replace(",", ".")), net });
  }
  if (zero.length === 0 || rated.length === 0) return undefined;
  const { total_vat: vat, total_gross: gross, total_net: net } = fields;
  const onlyRated = rated.length === 1 ? rated[0]! : undefined;
  const lines: MixedVatRateLine[] = [
    ...zero.map(amount => ({ rate: null, net: amount, vat: 0 })),
    ...rated.map(line => ({ rate: line.rate, net: line.net, ...(onlyRated && vat !== undefined ? { vat } : {}) })),
  ];
  const subtotal = [...zero, ...rated.map(line => line.net)].reduce((sum, amount) => sum + amount, 0);
  const proven = vat !== undefined && gross !== undefined && net !== undefined && onlyRated !== undefined &&
    readAmountsWithinCents(roundMoney(subtotal + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100)) &&
    readAmountsWithinCents(roundMoney(gross - vat), net, Math.round(AMOUNT_TRIO_TOLERANCE * 100)) &&
    vatRatesInForceOn(fields.invoice_date).includes(onlyRated.rate) &&
    readAmountsWithinCents(roundMoney(onlyRated.net * onlyRated.rate / 100), vat, Math.round(AMOUNT_TRIO_TOLERANCE * 100));
  return { lines, proven };
}

/** "non-taxed 37.32 + 24 % 125.13 (VAT 30.02)" — numbers only, safe to show unwrapped. */
export function mixedVatRateLinesText(lines: readonly MixedVatRateLine[]): string {
  return lines.map(line => line.rate === null
    ? `non-taxed ${line.net.toFixed(2)}`
    : `${line.rate} % ${line.net.toFixed(2)}${line.vat !== undefined ? ` (VAT ${line.vat.toFixed(2)})` : ""}`).join(" + ");
}

/** Codes a proven breakdown explains: its non-taxed subtotal is not the net, and its VAT is not one rate of the whole net. */
const MIXED_VAT_EXPLAINED_CODES = new Set(["explicit_trio_mismatch", "explicit_net_overridden", "vat_rate_implausible"]);

/**
 * Plausibility of the FINAL extracted totals (a receipt SOURCE check, never
 * applied to operator-reviewed booking totals). Codes:
 * net_negative, vat_negative, vat_exceeds_gross, vat_above_any_rate_share (a VAT above 27 % of gross minus VAT), net_nonpositive_with_vat,
 * trio_mismatch (|net + vat - gross| > 0.02) and vat_rate_implausible (vat/net
 * matches no rate in force on invoice_date; skipped without a valid date).
 */
export function amountConsistencyIssues(
  extracted: Pick<ExtractedReceiptFields, "total_net" | "total_vat" | "total_gross" | "invoice_date">,
): string[] {
  const { total_net: net, total_vat: vat, total_gross: gross } = extracted;
  const issues: string[] = [];
  if (net !== undefined && net < 0) issues.push("net_negative");
  if (vat !== undefined && vat < 0) issues.push("vat_negative");
  if (vat !== undefined && gross !== undefined && vat > gross) issues.push("vat_exceeds_gross");
  else if (vat !== undefined && gross !== undefined && vatAboveAnyRateShare(vat, gross)) issues.push("vat_above_any_rate_share");
  if (net !== undefined && vat !== undefined && net <= 0 && vat > 0) issues.push("net_nonpositive_with_vat");
  if (net !== undefined && vat !== undefined && gross !== undefined &&
    !readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) {
    issues.push("trio_mismatch");
  }
  if (net !== undefined && vat !== undefined && net > 0 && vat > 0) {
    const rates = vatRatesInForceOn(extracted.invoice_date).filter(rate => rate > 0);
    if (rates.length > 0 && snapVatRate(net, vat, rates) === undefined) issues.push("vat_rate_implausible");
  }
  return issues;
}

/** The text of the line (or layout cell) an amount field was picked from, when known. */
function amountSourceLine(
  text: string,
  amounts: ExtractedAmountsWithMetadata,
  field: AmountField = "total_gross",
): string | undefined {
  const entry = amounts.provenance.find(candidate => candidate.field === field);
  if (entry?.lineIndex !== undefined) {
    // Same line numbering as extractAmountsFromTextWithMetadata.
    return text.split(/\r?\n/).map(clampTextLine).filter(Boolean)[entry.lineIndex];
  }
  return entry?.textItem?.text;
}

/** The currency marks directly before or after the number `value` on `line` (exchange-rate expressions ignored). */
function adjacentCurrenciesOfAmount(line: string, value: number, documentContext: string): Set<string> {
  const clean = removeExchangeRateExpressions(line);
  const adjacent = new Set<string>();
  for (const match of clean.matchAll(/(?<!\d)-?\d[\d\s.,]*\d|(?<!\d)-?\d/g)) {
    const raw = match[0] ?? "";
    const parsed = parseAmount(raw, clean, documentContext);
    if (parsed === undefined || Math.abs(parsed) !== Math.abs(value)) continue;
    const start = match.index ?? 0;
    const before = clean.slice(0, start).match(/\S+\s*$/)?.[0] ?? "";
    const after = clean.slice(start + raw.length).match(/^\s*\S+/)?.[0] ?? "";
    for (const code of [...detectCurrenciesOnLine(before + raw), ...detectCurrenciesOnLine(raw + after)]) {
      adjacent.add(code);
    }
  }
  return adjacent;
}

/**
 * The currency a picked amount carries on its source line: the mark directly
 * before or after that number ("Total USD 100.00 / EUR 90.00" → 90 is EUR);
 * without an adjacent mark, the line's only mark. Several different marks and
 * none adjacent (or an ambiguous adjacency) give undefined. Exchange-rate
 * expressions are ignored.
 */
function currencyOfAmountOnLine(line: string, value: number, documentContext: string): string | undefined {
  const adjacent = adjacentCurrenciesOfAmount(line, value, documentContext);
  if (adjacent.size > 0) return adjacent.size === 1 ? [...adjacent][0] : undefined;
  const clean = removeExchangeRateExpressions(line);
  const lineCurrencies = detectCurrenciesOnLine(clean);
  return lineCurrencies.length === 1 ? lineCurrencies[0] : undefined;
}

export function extractReceiptFieldsFromText(
  sourceText: string,
  sourceFileName: string,
  sourceOptions?: ExtractReceiptFieldsOptions,
): ExtractedReceiptFields {
  // Literal sandbox delimiter tokens planted in the OCR text, layout items or
  // file name are removed BEFORE any field, fingerprint or booking value is
  // derived, so none can reach a persisted invoice/client or a plan digest.
  // Marker-free input is unchanged (same strings, same item objects).
  const text = stripSandboxMarkers(sourceText);
  const fileName = stripSandboxMarkers(sourceFileName);
  const options = sourceOptions?.textItems
    ? {
      ...sourceOptions,
      textItems: sourceOptions.textItems.map((item) => {
        const itemText = stripSandboxMarkers(item.text);
        return itemText === item.text ? item : { ...item, text: itemText };
      }),
    }
    : sourceOptions;
  const pdfIdentifiers = extractPdfIdentifiers(text, options);
  const { dates, labels: dateLabels, notes: dateNotes } = selectDates(text);
  const { invoice_date, due_date, invoice_date_unlabelled, invoice_date_ambiguous } = dates;
  const extractedSupplier = extractSupplierNameWithNotes(
    text, fileName, options?.textItems, options?.ownCompanyName, pdfIdentifiers.supplier_reg_code,
  );
  // A page-column identity block (e.g. a footer) names the supplier only when
  // nothing else did: no supplier reg code or VAT, and the name is the file
  // name stand-in or the block's own entity. Its entity must also be named by
  // a supplier label / marker or by the letterhead; geometry alone cannot
  // rule out a third party's block (a payment agent's).
  const identityBlock = !pdfIdentifiers.supplier_reg_code && !pdfIdentifiers.supplier_vat_no && options?.textItems?.length
    ? findColumnIdentityBlock(options.textItems, {
      name: options.ownCompanyName,
      vatNo: options.ownCompanyVat,
      registryCode: options.ownCompanyRegistryCode,
    })
    : undefined;
  const extractedNameSource = extractedSupplier.layoutSupplierNameItem
    ? undefined
    : supplierNameSource(text, fileName, extractedSupplier.name);
  const sameAsExtractedName = identityBlock !== undefined && sameCompanyIdentity(extractedSupplier.name, identityBlock.name);
  const useIdentityBlock = identityBlock !== undefined && (
    extractedSupplier.name === undefined ||
    sameAsExtractedName ||
    extractedNameSource?.rationale === "filename_token"
  ) && (
    (sameAsExtractedName && (extractedSupplier.layoutSupplierNameItem !== undefined || extractedNameSource?.source === "label")) ||
    letterheadNamesEntity(options?.textItems ?? [], identityBlock.name)
  );
  const identifiers = useIdentityBlock
    ? {
      ...pdfIdentifiers,
      supplier_reg_code: identityBlock.regCode,
      supplier_vat_no: identityBlock.vatNo,
      ...(identityBlock.regCode ? { reg_code_rationale: "identity_block" as const } : {}),
      ...(identityBlock.vatNo ? { vat_no_rationale: "identity_block" as const } : {}),
    }
    : pdfIdentifiers;
  const supplierResult: SupplierNameExtractionResult = useIdentityBlock
    ? { ...extractedSupplier, name: identityBlock.name, layoutSupplierNameItem: identityBlock.nameItem, layoutSupplierNameRationale: "identity_block" }
    : extractedSupplier;
  const supplierName = supplierResult.name;
  const amounts = withTotalRowTripleNetVat(extractAmountsWithMetadata(text, options?.textItems), text, invoice_date, identifiers.supplier_vat_no);
  // The booked currency follows the picked gross: on "Paid EUR 90.00 (1 EUR =
  // 1.1111 USD) / Total USD 100.00" the gross is the USD total, so the currency
  // is USD; on "Total USD 100.00 / EUR 90.00" with gross 90 it is EUR. A gross
  // without its own mark falls back to document-level detection.
  const grossLine = amountSourceLine(text, amounts);
  const grossOwnCurrency = grossLine !== undefined && amounts.total_gross !== undefined
    ? currencyOfAmountOnLine(grossLine, amounts.total_gross, text)
    : undefined;
  // A gross mark that contradicts the subtotal/net/VAT lines it is made of
  // ("Subtotal USD 80.00 / VAT USD 20.00 / Total €100.00") is not resolved
  // either way: the currency is left undetected (currency_defaulted review).
  // Derived components and cardholder lines are not evidence.
  const grossLineIndex = amounts.provenance.find(entry => entry.field === "total_gross")?.lineIndex;
  const componentConflict = grossOwnCurrency === undefined ? undefined : amounts.provenance
    .filter(entry =>
      (entry.field === "total_net" || entry.field === "total_vat") &&
      !entry.rationale.startsWith("derived") &&
      entry.lineIndex !== undefined &&
      entry.lineIndex !== grossLineIndex)
    .map(entry => {
      const line = amountSourceLine(text, amounts, entry.field);
      return line === undefined || RECEIPT_CARDHOLDER_AMOUNT_LABEL_RE.test(line)
        ? undefined
        : currencyOfAmountOnLine(line, entry.value, text);
    })
    .find(code => code !== undefined && code !== grossOwnCurrency);
  const detectedCurrency = grossOwnCurrency ?? detectReceiptCurrency(text);
  // F-UNSUPPORTED-CCY: when the document names a currency the extractor cannot
  // represent, do not report it as EUR (or let it read as unmarked, which every
  // consumer defaults to EUR). Leaving the currency undetected routes the row
  // through the existing currency_defaulted review signal; the note says why.
  // A supported non-EUR detection is already reviewed and is left alone.
  const unsupportedCurrency = detectedCurrency === undefined || detectedCurrency === "EUR"
    ? detectUnsupportedCurrencyCode(text, detectedCurrency, grossLine)
    : undefined;
  const currency = unsupportedCurrency || componentConflict ? undefined : detectedCurrency;
  const { invoiceNumber, ambiguous: invoiceNumberConflict, evidence: invoiceNumberEvidence } = extractInvoiceNumberCandidates(text, fileName);
  const invoiceNumberAmbiguous = invoiceNumberConflict || invoiceNumberEqualsIdentifier(invoiceNumber, text, {
    vat: options?.ownCompanyVat,
    registryCode: options?.ownCompanyRegistryCode,
  });
  const minOcrConfidence = options?.minOcrConfidence ?? computeMinOcrConfidence(options?.textItems);
  const fieldProvenance = buildFieldProvenance(
    text,
    fileName,
    identifiers,
    amounts,
    {
      supplier_name: supplierName,
      invoice_number: invoiceNumber,
      invoice_date,
      due_date,
      currency,
    },
    { invoice_number: invoiceNumberEvidence, dates: dateLabels },
    options?.textItems,
    supplierResult.layoutSupplierNameItem,
    supplierResult.layoutSupplierNameRationale,
  );
  const lowConfidenceFields = fieldProvenance
    .filter((entry): entry is FieldProvenance & { field: LowConfidenceOcrField; confidence: number } =>
      (entry.field === "total_gross" || entry.field === "total_vat" || entry.field === "invoice_date") &&
      entry.confidence !== undefined && entry.confidence < LOW_FIELD_OCR_CONFIDENCE_THRESHOLD)
    .map(entry => entry.field);
  // #65 part 3: on an OCR document, a booked gross or VAT whose OCR word was not
  // located (split over words, or printed only in a form the search misses) has
  // no confidence to gate on. It is reported, not held (the recall cost of a
  // hold is unmeasured).
  const unlocatedOcrAmountNotes = options?.textItems && isOcrDominant(options.textItems)
    ? (["total_gross", "total_vat"] as const)
      .filter(field => amounts[field] !== undefined && amounts[field] !== 0 &&
        fieldProvenance.find(entry => entry.field === field)?.confidence === undefined)
      .map(field => `ocr_field_word_not_located: the ${field === "total_gross" ? "gross" : "VAT"} ${amounts[field]} was not found as one OCR word, so its OCR confidence is unknown; compare it with the document image.`)
    : [];
  const invoiceNumberConfidence = fieldProvenance.find(entry => entry.field === "invoice_number")?.confidence;
  const invoiceNumberOcrNote = invoiceNumberConfidence !== undefined && invoiceNumberConfidence < LOW_INVOICE_NUMBER_OCR_CONFIDENCE_THRESHOLD
    ? `invoice_number_low_ocr_confidence: the invoice number was read by OCR with low confidence (${invoiceNumberConfidence.toFixed(2)}). It is kept, because the supplier, amount and date identify the invoice; compare it with the document image, as one character may be misread (O/0/Q, I/1, S/5).`
    : undefined;
  const {
    provenance: _amountProvenance,
    extraction_notes: amountNotes,
    explicit_amount_conflicts: explicitAmountConflicts,
    explicit_net_candidates: explicitNetCandidates,
    ...amountFields
  } = amounts;
  const buyerBlockSignal = options?.textItems && options.textItems.length > 0
    ? classifyBuyerBlock(options.textItems, {
      name: options.ownCompanyName,
      vatNo: options.ownCompanyVat,
      registryCode: options.ownCompanyRegistryCode,
    })
    : undefined;
  const mixedVatRates = detectMixedVatRates(text, { ...amountFields, invoice_date });
  // A proven breakdown explains only the net-labelled amounts it accounts for:
  // its own subtotals or the computed taxable net. Any other labelled net
  // ("Netosumma 200,00") keeps the conflict codes and the hold.
  const mixedVatExplainsNets = mixedVatRates?.proven === true && (explicitNetCandidates ?? []).every(candidate =>
    [...mixedVatRates.lines.map(line => line.net), ...(amountFields.total_net !== undefined ? [amountFields.total_net] : [])]
      .some(explained => readAmountsWithinCents(explained, candidate, Math.round(AMOUNT_TRIO_TOLERANCE * 100))));
  const amountIssues = [...new Set([
    ...(explicitAmountConflicts ?? []),
    ...amountConsistencyIssues({ ...amountFields, invoice_date }),
    ...(mixedVatRates && !mixedVatRates.proven ? ["mixed_vat_rate_review"] : []),
  ])].filter(code => !mixedVatExplainsNets || !MIXED_VAT_EXPLAINED_CODES.has(code));
  // Net plus VAT gives the total at a VAT rate in force: it is this document's own total, whatever was paid or owed before.
  const totalProvenByVat = (amountFields.total_vat ?? 0) > 0 && amountFields.total_net !== undefined && amountFields.total_gross !== undefined &&
    amountIssues.length === 0;
  const extractionNotes = [
    ...(amountNotes ?? []),
    ...(supplierResult.extraction_notes ?? []),
    ...(unsupportedCurrency
      ? [`unsupported_currency_${unsupportedCurrency}_named_currency_not_detected_verify_before_booking`]
      : []),
    ...(componentConflict && !unsupportedCurrency
      ? [`currency_conflict_${grossOwnCurrency}_${componentConflict}_verify_before_booking`]
      : []),
    ...(invoiceNumberOcrNote ? [invoiceNumberOcrNote] : []),
    ...unlocatedOcrAmountNotes,
    ...dateNotes,
  ];

  return {
    ...identifiers,
    ...amountFields,
    currency,
    ...(unsupportedCurrency ? { currency_issue: "unsupported" as const }
      : componentConflict ? { currency_issue: "conflict" as const } : {}),
    supplier_name: supplierName,
    invoice_number: invoiceNumber,
    invoice_date,
    due_date,
    description: extractDescription(text, supplierName),
    description_source: "generated",
    raw_text: text,
    ...(minOcrConfidence !== undefined ? { min_ocr_confidence: minOcrConfidence } : {}),
    ...(options?.partialOcrFailure ? { partial_ocr_failure: true } : {}),
    ...(fieldProvenance.length > 0 ? { field_provenance: fieldProvenance } : {}),
    ...(extractionNotes && extractionNotes.length > 0 ? { extraction_notes: extractionNotes } : {}),
    ...(amountIssues.length > 0 ? { amount_consistency_issues: amountIssues } : {}),
    ...(mixedVatRates ? { mixed_vat_rates: mixedVatRates } : {}),
    ...(hasMultipleTicketNumbers(text) ? { multiple_documents_in_file: true } : {}),
    ...(buyerBlockSignal ? { [buyerBlockSignal]: true } : {}),
    ...(invoiceNumberAmbiguous ? { invoice_number_ambiguous: true } : {}),
    // Only a supplier whose NAME came from the block is footer-derived; codes
    // filled into a name a supplier label or the letterhead already gave are not.
    ...(useIdentityBlock && !sameAsExtractedName ? { supplier_from_footer_block: true } : {}),
    ...(invoice_date_unlabelled ? { invoice_date_unlabelled: true } : {}),
    ...(invoice_date_ambiguous ? { invoice_date_ambiguous: true } : {}),
    ...(hasNonInvoiceHeading(text) ? { non_invoice_heading: true } : {}),
    ...(!totalProvenByVat && (hasBalanceInTotal(text.split(/\r?\n/)) ||
      hasBalanceInTotal(groupLayoutRows(options?.textItems ?? []).map(row => row.items.map(item => clampTextLine(item.text)).join("  "))))
      ? { balance_in_total: true } : {}),
    ...(lowConfidenceFields.length > 0
      ? { low_field_ocr_confidence: true, low_field_ocr_confidence_fields: [...new Set(lowConfidenceFields)] }
      : {}),
  };
}

/**
 * F-CURRENCY-EQUIVALENT: a document whose amount / currency-label lines name
 * EUR and exactly one supported non-EUR currency. Text alone cannot tell a
 * foreign invoice that prints its EUR equivalent from a EUR charge that prints
 * the foreign conversion, so callers cross-check it against out-of-band
 * evidence (src/currency-equivalent-check.ts). Detection only: it is never
 * called by extractReceiptFieldsFromText and changes no extracted field.
 */
export interface CurrencyEquivalentAmbiguity {
  foreign_currency: string;
  /** Largest EUR-marked amount on the document, when any. */
  eur_amount?: number;
  /** Largest amount marked with the foreign currency, when any. */
  foreign_amount?: number;
}

// A figure line for the ambiguity check is a COMPLETE "label amount" line: a
// total / payable / equivalent / conversion / cardholder label at the start
// (after optional bullets), then only the amount with its currency, an optional
// short VAT suffix and nothing else. Prose that merely contains such a word
// ("Free shipping when total orders exceed 50 EUR", "Total savings 5 EUR")
// never qualifies — missing a warning is preferred over gating a correct receipt.
// A complete standalone currency label ("Currency: USD", "Valuuta EUR."):
// nothing else on the line, so "Currency USD accepted for online orders" is not one.
const STANDALONE_CURRENCY_LABEL_RE =
  /^\s*(?:currency(?:\s+code)?|valuuta(?:kood)?|w[äa]hrung|devise|valuta|moneda)\s*[:=-]?\s*([A-Za-z]{3})\s*[.,;]?\s*$/i;
const AMBIGUITY_CURRENCY_CODES = ["EUR", ...NON_EUR_CURRENCY_CODES].join("|");
const AMBIGUITY_CURRENCY_TOKEN = `(?:${AMBIGUITY_CURRENCY_CODES}|US\\$|CA\\$|AU\\$|NZ\\$|HK\\$|[€$£¥])`;
const AMBIGUITY_FIGURE_LABEL =
  "(?:grand\\s+total|total(?:\\s+(?:amount|due|paid|to\\s+pay))?|amount\\s+(?:due|paid|charged|payable)|to\\s+pay|payable|" +
  "kokku(?:\\s+tasuda)?|summa\\s+kokku|kogusumma|tasuda|maksta|maksmisele\\s+kuulub|" +
  "summa\\s+eurodes(?:\\s*\\(km-ga\\))?|summa\\s*\\(km-ga\\)|" +
  "(?:card\\s+)?conversion|converted\\s+amount|(?:[A-Z]{3}\\s+)?equivalent|ekvivalent|" +
  "card\\s?holder\\s+(?:amount|total)|kaardiomaniku\\s+summa|charged|billed)";
const AMBIGUITY_AMOUNT = "-?(?:\\d{1,3}(?:[ .,]\\d{3})+|\\d+)(?:[.,]\\d{1,3})?";
const AMBIGUITY_FIGURE_LINE_RE = new RegExp(
  `^\\s*(?:[-*•·]\\s*)?${AMBIGUITY_FIGURE_LABEL}(?:\\s+in\\s+(?:${AMBIGUITY_CURRENCY_CODES}))?\\s*[:=-]?\\s*` +
    `(?:${AMBIGUITY_CURRENCY_TOKEN}\\s*)?${AMBIGUITY_AMOUNT}(?:\\s*${AMBIGUITY_CURRENCY_TOKEN})?` +
    "(?:\\s*\\(?\\s*(?:incl\\.?|including|koos)\\s+(?:vat|km|käibemaksuga|tax)\\s*\\)?|\\s*\\(\\s*\\))?\\s*\\.?\\s*$",
  "i",
);

export function detectCurrencyEquivalentAmbiguity(sourceText: string | undefined): CurrencyEquivalentAmbiguity | undefined {
  if (!sourceText) return undefined;
  const text = stripSandboxMarkers(sourceText);
  const codes = new Set<string>();
  const largest = new Map<string, number>();
  for (const line of text.split(/\r?\n/).map(clampTextLine).filter(Boolean)) {
    // Same rate stripping the extractor uses: "(1 EUR = 1.08 USD)" names no
    // document currency and contributes no amount.
    const clean = blankExchangeRateNumbers(line);
    const labelCode = clean.match(STANDALONE_CURRENCY_LABEL_RE)?.[1]?.toUpperCase();
    const labelled = labelCode !== undefined && (labelCode === "EUR" || NON_EUR_CURRENCY_CODES.has(labelCode));
    const amountLine = AMBIGUITY_FIGURE_LINE_RE.test(clean);
    if (!amountLine && !labelled) continue;
    const amounts = amountLine ? extractAmountsFromLine(clean, text) : [];
    if (amounts.length === 0) {
      // A bare "Currency: USD" label names the document currency.
      if (labelled) codes.add(labelCode!);
      continue;
    }
    for (const value of amounts) {
      const code = currencyOfAmountOnLine(clean, value, text);
      if (code === undefined) continue;
      codes.add(code);
      const magnitude = Math.abs(value);
      if (magnitude > (largest.get(code) ?? 0)) largest.set(code, magnitude);
    }
  }
  const foreign = [...codes].filter(code => NON_EUR_CURRENCY_CODES.has(code));
  if (!codes.has("EUR") || foreign.length !== 1) return undefined;
  const foreignCurrency = foreign[0]!;
  return {
    foreign_currency: foreignCurrency,
    ...(largest.has("EUR") ? { eur_amount: largest.get("EUR") } : {}),
    ...(largest.has(foreignCurrency) ? { foreign_amount: largest.get(foreignCurrency) } : {}),
  };
}

export function scoreTransactionToInvoice(tx: Transaction, invoice: InvoiceSummaryForMatching): { confidence: number; reasons: string[] } {
  let confidence = 0;
  const reasons: string[] = [];
  const invoiceAmount = invoice.gross_price ?? 0;
  const txAmount = tx.amount;
  const txBaseAmount = tx.base_amount;
  const invoiceBaseAmount = invoice.base_gross_price;
  const invoiceCurrency = invoice.cl_currencies_id?.trim().toUpperCase();
  const txCurrency = tx.cl_currencies_id?.trim().toUpperCase();
  const canCompareNominalAmounts = !invoiceCurrency || !txCurrency || invoiceCurrency === txCurrency;

  if (canCompareNominalAmounts && readAmountsWithinCents(txAmount, invoiceAmount, 0)) {
    confidence += 50;
    reasons.push("exact_amount");
  } else if (txBaseAmount !== undefined && invoiceBaseAmount !== undefined && readAmountsWithinCents(txBaseAmount, invoiceBaseAmount, 0)) {
    confidence += 50;
    reasons.push("exact_base_amount");
  } else if (canCompareNominalAmounts && readAmountsWithinCents(txAmount, invoiceAmount, 100)) {
    confidence += 20;
    reasons.push("close_amount");
  }

  const txRef = normalizeForCompare(tx.ref_number ?? tx.bank_ref_number);
  const invoiceRef = normalizeForCompare(invoice.bank_ref_number);
  if (txRef && invoiceRef && txRef === invoiceRef) {
    confidence += 20;
    reasons.push("reference_number");
  }

  if (tx.clients_id && invoice.clients_id && tx.clients_id === invoice.clients_id) {
    confidence += 15;
    reasons.push("client_id");
  } else {
    const txName = normalizeForCompare(tx.bank_account_name);
    const invoiceName = normalizeForCompare(invoice.client_name);
    if (txName && invoiceName && (txName.includes(invoiceName) || invoiceName.includes(txName))) {
      confidence += 10;
      reasons.push("counterparty_name");
    }
  }

  const dateDistance = dayDiff(tx.date, invoice.create_date);
  if (dateDistance !== undefined) {
    if (dateDistance <= 3) {
      confidence += 20;
      reasons.push("date_within_3_days");
    } else if (dateDistance <= 10) {
      confidence += 10;
      reasons.push("date_within_10_days");
    }
  }

  return { confidence: Math.min(confidence, 100), reasons };
}

export function suggestBookingInternal(
  api: { purchaseInvoices: { get(id: number): Promise<{ id?: number; number?: string; liability_accounts_id?: number; items?: PurchaseInvoiceItem[] }> } },
  context: {
    purchaseInvoices: Array<{ id?: number; clients_id?: number; status?: string; create_date?: string }>;
    purchaseArticlesWithVat: Array<{ id: number; name_est: string; name_eng: string; accounts_id?: number; is_disabled?: boolean; priority?: number }>;
    accounts: Account[];
  },
  clientId: number,
  description: string,
  documentText = description,
): Promise<BookingSuggestion | undefined> {
  return suggestBookingInternalImpl(api, context, clientId, description, documentText);
}

/** Date/period components only: product names such as "5x" are not days. */
function historyTitlePeriodTokens(text: string): string[] {
  const months = (text.toLowerCase().match(/\p{L}+/gu) ?? [])
    .flatMap(word => Object.hasOwn(MONTH_NAME_TO_NUMBER, word) ? [`month:${MONTH_NAME_TO_NUMBER[word]}`] : []);
  const numbers = [...text.matchAll(/(?<![\p{L}\p{N}])\d{1,4}(?![\p{L}\p{N}])/gu)]
    .map(match => Number(match[0]))
    .filter(value => value >= 1 && value <= 31 || value >= 1900 && value <= 2099)
    .map(value => `number:${value}`);
  return [...months, ...numbers];
}

function withoutHistoryTitlePeriod(title: string): string | undefined {
  const remainder = title
    .replace(/[\p{L}\p{N}]+/gu, token => historyTitlePeriodTokens(token).length > 0 ? "" : token)
    .replace(/\([\s.,:;/–—-]*\)|\[[\s.,:;/–—-]*\]/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/^[\s.,:;/–—-]+|[\s.,:;/–—-]+$/gu, "");
  return /[\p{L}\p{N}]/u.test(remainder) ? remainder : undefined;
}

async function suggestBookingInternalImpl(
  api: { purchaseInvoices: { get(id: number): Promise<{ id?: number; number?: string; liability_accounts_id?: number; items?: PurchaseInvoiceItem[] }> } },
  context: {
    purchaseInvoices: Array<{ id?: number; clients_id?: number; status?: string; create_date?: string }>;
    purchaseArticlesWithVat: Array<{ id: number; name_est: string; name_eng: string; accounts_id?: number; is_disabled?: boolean; priority?: number }>;
    accounts: Account[];
  },
  clientId: number,
  description: string,
  documentText: string,
): Promise<BookingSuggestion | undefined> {
  const supplierInvoices = context.purchaseInvoices
    .filter(invoice => invoice.clients_id === clientId && invoice.status === "CONFIRMED")
    .sort((a, b) => (b.create_date ?? "").localeCompare(a.create_date ?? ""));

  // Use allSettled so a single transient GET failure does not reject the whole
  // batch and lose the other suppliers' history. Fulfilled results are processed
  // in the original (most-recent-first) order; rejected entries are skipped.
  const settledInvoices = await Promise.allSettled(
    supplierInvoices.slice(0, 5).map(invoice =>
      invoice.id ? api.purchaseInvoices.get(invoice.id) : Promise.resolve(undefined)
    )
  );

  // #6: a rejected GET is skipped below so the whole suggestion does not fail,
  // but the freshest history may then be missing — carry a degradation note on
  // the suggestion so the caller does not silently trust older history only.
  const historyUnavailable = settledInvoices.filter(settled => settled.status === "rejected").length;
  const historyPartialNote = historyUnavailable > 0
    ? `supplier_history_partial: ${historyUnavailable} of ${settledInvoices.length} recent invoices unavailable`
    : undefined;
  const withHistoryNote = (suggestion: BookingSuggestion | undefined): BookingSuggestion | undefined =>
    suggestion && historyPartialNote ? { ...suggestion, history_partial_note: historyPartialNote } : suggestion;

  const fetched = settledInvoices.flatMap(settled => settled.status === "fulfilled" && settled.value ? [settled.value] : []);
  type FetchedInvoice = (typeof fetched)[number];
  const build = (fullInvoice: FetchedInvoice, matchedItem: PurchaseInvoiceItem): BookingSuggestion => {
    const suggestedArticle = context.purchaseArticlesWithVat.find(article => article.id === matchedItem.cl_purchase_articles_id);
    const suggestedAccount = matchedItem.purchase_accounts_id
      ? context.accounts.find(account => account.id === matchedItem.purchase_accounts_id)
      : suggestedArticle?.accounts_id
        ? context.accounts.find(account => account.id === suggestedArticle.accounts_id)
        : undefined;
    const printedPeriodTokens = new Set(historyTitlePeriodTokens(documentText));
    const historyTitle = matchedItem.custom_title || description;
    const title = historyTitlePeriodTokens(historyTitle).every(token => printedPeriodTokens.has(token))
      ? historyTitle
      : withoutHistoryTitlePeriod(historyTitle) || suggestedArticle?.name_est || suggestedArticle?.name_eng || description;
    const pastVat = pastInputVat(matchedItem, fullInvoice.items ?? [matchedItem]);
    // One bill without VAT among bills that deducted it says nothing about the next one; two in a row do.
    const costAccountId = matchedItem.purchase_accounts_id;
    const nextOnAccount = pastVat === "not_deducted_unclear" && normalizeVatRate(matchedItem.vat_rate_dropdown) === "-"
      ? fetched.find(invoice => invoice !== fullInvoice && invoice.items?.some(item => costAccountId != null && item.purchase_accounts_id === costAccountId))
      : undefined;
    const deductedOn = nextOnAccount && deductedInputVatOn(costAccountId, nextOnAccount.items ?? []) ? nextOnAccount.id : undefined;

    return {
      source: "supplier_history",
      matched_invoice_id: fullInvoice.id,
      matched_invoice_number: fullInvoice.number,
      suggested_liability_account_id: fullInvoice.liability_accounts_id,
      suggested_account: suggestedAccount,
      suggested_purchase_article: suggestedArticle
        ? { id: suggestedArticle.id, name: suggestedArticle.name_est || suggestedArticle.name_eng }
        : undefined,
      item: {
        cl_purchase_articles_id: matchedItem.cl_purchase_articles_id,
        purchase_accounts_id: pickFirstDefined(matchedItem.purchase_accounts_id, suggestedArticle?.accounts_id),
        purchase_accounts_dimensions_id: matchedItem.purchase_accounts_dimensions_id,
        vat_rate_dropdown: matchedItem.vat_rate_dropdown,
        vat_accounts_id: matchedItem.vat_accounts_id,
        cl_vat_articles_id: matchedItem.cl_vat_articles_id,
        reversed_vat_id: matchedItem.reversed_vat_id,
        custom_title: title,
        amount: 1,
      },
      ...(pastVat ? { past_input_vat: pastVat } : {}),
      ...(deductedOn !== undefined ? { deducted_on_invoice_id: deductedOn } : {}),
    };
  };

  // Pass 1 (Astra D3): a line whose title contains the description, on any
  // fetched invoice, newest first, before any default pick.
  const lowered = description.toLowerCase();
  if (lowered.trim() !== "") {
    for (const fullInvoice of fetched) {
      const matchedItem = fullInvoice.items?.find(item =>
        item.cl_purchase_articles_id && item.custom_title?.toLowerCase().includes(lowered));
      if (matchedItem) return withHistoryNote(build(fullInvoice, matchedItem));
    }
  }

  // Pass 2: the newest invoice whose first line carries an article.
  const firstLines = fetched.flatMap(fullInvoice => {
    const first = fullInvoice.items?.[0];
    return first?.cl_purchase_articles_id ? [{ fullInvoice, first }] : [];
  });
  const picked = firstLines[0];
  if (picked) {
    const suggestion = build(picked.fullInvoice, picked.first);
    // The default pick is unstable when the same pick on the other recent
    // invoices books elsewhere. Owner decision 2026-12-06: only a positively
    // known fixed-asset account among those makes it a review.
    const firstLineAccounts = [...new Set(firstLines.flatMap(({ first }) => {
      const account = first.purchase_accounts_id
        ?? context.purchaseArticlesWithVat.find(article => article.id === first.cl_purchase_articles_id)?.accounts_id;
      return account === undefined ? [] : [account];
    }))];
    const fixedAssetInvolved = firstLineAccounts.some(id => context.accounts.find(account => account.id === id)?.is_fixed_asset === true);
    if (firstLineAccounts.length > 1 && fixedAssetInvolved) {
      suggestion.history_conflict_note = "supplier_history_conflict: recent invoices of this supplier book to a fixed-asset account and to other accounts " +
        `(${firstLineAccounts.join(", ")}, newest first); the newest (invoice ${picked.fullInvoice.id}) was used`;
    }
    return withHistoryNote(suggestion);
  }

  return withHistoryNote(buildKeywordSuggestion(
    context.purchaseArticlesWithVat,
    context.accounts,
    description,
  ));
}

function pickFirstDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}
