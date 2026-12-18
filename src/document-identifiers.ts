import { electronicFormatIBAN, getCountrySpecifications, isValidIBAN } from "ibantools";

// ---------------------------------------------------------------------------
// Structural validators (Estonia-specific)
// ---------------------------------------------------------------------------
// Algorithms verified against python-stdnum (arthurdejong/python-stdnum):
//   - registrikood: same check digit as isikukood; weights (i%9)+1 = [1..7],
//     second pass [3..9] when mod11==10, first digit must be 1/7/8/9.
//   - kmkr (EE VAT): weights (3,7,1,3,7,1,3,7,1) over all 9 digits, sum mod 10 == 0.

/**
 * Validate an Estonian business registry code (registrikood, 8 digits).
 * Verifies length, digit-only, first-digit domain (1/7/8/9), and the
 * mod-11 check digit. Returns false for any non-EE input.
 */
export function isValidEeRegistryCode(value: string | null | undefined): boolean {
  if (!value) return false;
  const code = value.replace(/\s+/g, "");
  if (!/^\d{8}$/.test(code)) return false;
  if (!"1789".includes(code[0]!)) return false;
  const digits = code.split("").map(Number);
  const weights1 = [1, 2, 3, 4, 5, 6, 7];
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += digits[i]! * weights1[i]!;
  let check = sum % 11;
  if (check === 10) {
    const weights2 = [3, 4, 5, 6, 7, 8, 9];
    sum = 0;
    for (let i = 0; i < 7; i++) sum += digits[i]! * weights2[i]!;
    check = sum % 11;
  }
  if (check === 10) check = 0;
  return check === digits[7];
}

/**
 * Validate an Estonian VAT number (käibemaksukohustuslase number, KMKR).
 * Accepts `EE` + 9 digits or bare 9 digits; normalizes to EE+9 form.
 * Verifies the mod-10 checksum (weights 3,7,1,3,7,1,3,7,1). EE-only by
 * design; foreign VATs return false.
 */
export function isValidEeVatNumber(value: string | null | undefined): boolean {
  if (!value) return false;
  let n = value.replace(/\s+/g, "").toUpperCase();
  if (n.startsWith("EE")) n = n.slice(2);
  if (!/^\d{9}$/.test(n)) return false;
  const digits = n.split("").map(Number);
  const weights = [3, 7, 1, 3, 7, 1, 3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += digits[i]! * weights[i]!;
  return sum % 10 === 0;
}

// ---------------------------------------------------------------------------
// IBAN validation (ibantools: per-country length + BBAN format, ISO 7064 mod-97)
// ---------------------------------------------------------------------------

export function isValidIban(value: string): boolean {
  const compact = electronicFormatIBAN(value.replace(/\s+/g, ""));
  return compact !== null && isValidIBAN(compact);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Buyer-section anchor used by both extractors to prefer supplier-side matches. */
const BUYER_SECTION_RE = /\b(bill to|invoice to|sold to|arve saaja|klient|client|ostja)\b/i;

// A party word in an identifier's own label ("Customer VAT ID", "Buyer VAT", "Kliendi KMKR"): the number is the buyer's.
const CUSTOMER_LABEL_RE =
  /(?<![\p{L}\d])(?:customer|client|buyer|purchaser|klien(?:t|di)|ostja|bill\s*to|sold\s*to|invoice\s*to|arve\s*saaja)(?![\p{L}\d])/giu;
// ... or ("Supplier VAT", "Seller VAT", "Müüja KMKR") the supplier's.
const SUPPLIER_LABEL_RE =
  /(?<![\p{L}\d])(?:supplier|seller|vendor|merchant|müüja|tarnija|teenusepakkuja)(?![\p{L}\d])/giu;

/**
 * Which party the labelled match's own label names, read from its line only: the
 * last party word of the label span (the text since the last column gap, or a
 * party word directly before the label whatever the spacing: "Customer  VAT ID")
 * decides, so "Customer VAT ID: EE1 Supplier VAT: IE2" reads each number by its
 * own word. An explicit label outranks a buyer-section heading above it.
 */
function labelledParty(text: string, match: RegExpMatchArray): "customer" | "supplier" | undefined {
  const index = match.index ?? 0;
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const span = text.slice(lineStart, index).split(/[;|]/).pop() ?? "";
  const lastParty = (value: string, requireAdjacent: boolean) => {
    const found = [
      ...[...value.matchAll(CUSTOMER_LABEL_RE)].map(word => ({ party: "customer" as const, end: (word.index ?? 0) + word[0].length })),
      ...[...value.matchAll(SUPPLIER_LABEL_RE)].map(word => ({ party: "supplier" as const, end: (word.index ?? 0) + word[0].length })),
    ].sort((a, b) => a.end - b.end).pop();
    return found && (!requireAdjacent || /^(?:['\u2019]s)?[\s:.,-]*$/u.test(value.slice(found.end))) ? found.party : undefined;
  };
  return lastParty(span.split(/[ \u00a0]{2,}|\t/).pop() ?? "", false) ?? lastParty(span, true);
}

export function normalizeVatValue(value: string | null | undefined): string | undefined {
  const normalized = value?.replace(/\s+/g, "").toUpperCase();
  return normalized || undefined;
}

function normalizedVatSet(value: string | readonly string[] | undefined): Set<string> {
  if (!value) return new Set();
  const list = typeof value === "string" ? [value] : value;
  const set = new Set<string>();
  for (const entry of list) {
    const normalized = normalizeVatValue(entry);
    if (normalized) set.add(normalized);
  }
  return set;
}

/** Normalize a reg-code string for comparison (whitespace-stripped). */
function normalizeRegCode(value: string | readonly string[] | undefined): Set<string> {
  if (!value) return new Set();
  const list = typeof value === "string" ? [value] : value;
  const set = new Set<string>();
  for (const entry of list) {
    const normalized = entry?.trim();
    if (normalized) set.add(normalized);
  }
  return set;
}

// ---------------------------------------------------------------------------
// Structured extraction result
// ---------------------------------------------------------------------------

export interface RejectedCandidate {
  kind: "reg_code" | "vat_no";
  value: string;
  reason: string;
}

type RegCodeRationale = "labeled" | "bare_structural" | "excluded_self" | "buyer_section_only" | "coordinate_confirmed" | "coordinate_confirmed_echo" | "coordinate_rejected";
type VatNoRationale = "labeled" | "bare_structural" | "excluded_self" | "buyer_section_only" | "coordinate_confirmed" | "coordinate_confirmed_echo" | "coordinate_rejected";

interface ExtractedIdentifiers {
  reg_code?: string;
  vat_no?: string;
  iban?: string;
  ref_number?: string;
  /** All VAT-like tokens found on the page (supplier + buyer side), normalized. */
  all_vat_candidates: string[];
  /** All 8-digit registrikood candidates found on the page, normalized and deduplicated. */
  all_reg_code_candidates: string[];
  /** Why the chosen reg_code was picked / why others were rejected. */
  reg_code_rationale?: RegCodeRationale;
  vat_no_rationale?: VatNoRationale;
  /** Candidates rejected by validation (checksum/length) — for reviewer visibility. */
  rejected_candidates: RejectedCandidate[];
  /**
   * Two or more different labelled (not own, valid) registry codes or VAT
   * numbers compete for the supplier slot and the chosen one has no positional
   * proof: one may be the buyer's. The value is kept; the receipt is held.
   */
  supplier_identifier_ambiguous?: true;
  /**
   * Every VAT number attributable to the supplier when there are two or more:
   * the chosen one plus the other labelled ones, without own, buyer-section or
   * buyer-column numbers (e.g. a UK and an EU registration). The KMD-row region
   * uses them; the supplier identity still uses `vat_no` alone.
   */
  supplier_vat_candidates?: string[];
}

interface ExtractIdentifiersOptions {
  excludeVat?: string | readonly string[];
  excludeRegCode?: string | readonly string[];
  /** The active company's own IBANs (bank accounts), never the supplier IBAN. */
  excludeIban?: string | readonly string[];
  /**
   * Text items with 2-D coordinates from the PDF parser. When provided,
   * identifier candidates are reclassified as supplier-side or buyer-side
   * based on their spatial proximity to buyer/supplier markers, overriding
   * the text-stream-position heuristic. This solves the two-column layout
   * problem where both supplier and buyer blocks appear after the buyer
   * anchor in the text stream but are in different x-columns.
   */
  textItems?: readonly LayoutTextItem[];
}

export interface LayoutTextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pageNum?: number;
  confidence?: number;
  fontSize?: number;
  fontName?: string;
}

// ---------------------------------------------------------------------------
// Single-value extractors (kept for backwards compatibility)
// ---------------------------------------------------------------------------

interface ExtractVatNumberOptions {
  /**
   * VAT number(s) that must NOT be returned. Used to keep the company's own
   * VAT from being resolved as a supplier when an invoice prints only the
   * buyer's VAT (e.g. foreign suppliers without an EE registration).
   * See issue #14.
   */
  exclude?: string | readonly string[];
  /** Layout text items for coordinate-based column classification. */
  textItems?: readonly LayoutTextItem[];
}

// Estonian reg-code label variants seen on real invoices:
//   "Reg. nr", "Reg. Nr", "Reg kood", "Registrikood", "Registry code",
//   "Rg-kood" (abbreviated, Printimiskeskus), "Rg-kood:" with colon
// The `(?<!\d)` / `(?!\d)` boundaries around the 8-digit group stop a longer
// digit run (e.g. a 9-digit "Registrikood: 171334169") from matching its
// 8-digit prefix — mirroring the trailing boundary VAT_LABEL_RE already uses.
export const REG_CODE_LABEL_RE = /(?:Reg\.?\s*(?:nr|kood|code)|Registrikood|Registry\s*code|Rg[-\s]?kood)\.?[:\s]*(?<!\d)(\d{8})(?!\d)/gi;

// Estonian VAT label variants seen on real invoices:
//   "KMKR", "KMKR nr", "KMKR nr.", "KM nr", "KM-number", "KM Reg. Nr.",
//   "VAT nr", "VAT number", "VAT no.", "Tax ID"
// "KMKR" alone matches with no suffix; "KMKR nr" needs the optional \s*(nr|...)
// group. "KM Reg. Nr." is the Jysk variant — KM + Reg + Nr.
// A foreign VAT number must contain a digit: without that, the case-insensitive
// shape accepts any 8+ letter word, e.g. "Registration" in
// "VAT Registration EU VAT: IE4276970QH" (Anthropic invoice).
const FOREIGN_VAT_SHAPE = String.raw`[A-Z]{2}(?=[0-9A-Z]*\d)[0-9A-Z]{6,}`;
const FOREIGN_VAT_SHAPE_RE = new RegExp(`^${FOREIGN_VAT_SHAPE}$`);

// Per-country VAT number formats, structure only (no checksum), keyed by the printed two-letter
// prefix and matched against the rest of the number once `-`, `.` and `/` are dropped
// (`CHE-123.456.789 MWST`). Taken from jsvat 2.5.4 (MIT, Sergei Panfilov,
// github.com/se-panfilov/jsvat), which is unmaintained; EE is left out because Estonian VAT numbers
// have their own checksum validator. A new country is added here and to the prefix list test.
const FOREIGN_VAT_FORMATS: Readonly<Record<string, RegExp>> = {
  AD: /^[FEALCDGOPU]\d{6}[FEALCDGOPU]$/,
  AT: /^U\d{8}$/,
  BE: /^0?\d{9}$/,
  BG: /^\d{9,10}$/,
  BR: /^\d{14}$/,
  CH: /^E\d{9}(?:MWST|TVA|IVA)?$/,
  CY: /^[0-59]\d{7}[A-Z]$/,
  CZ: /^\d{8,10}(?:\d{3})?$/,
  DE: /^[1-9]\d{8}$/,
  DK: /^\d{8}$/,
  EL: /^\d{9}$/,
  ES: /^(?:[A-Z]\d{8}|[A-HN-SW]\d{7}[A-J]|[0-9YZ]\d{7}[A-Z]|[KLMX]\d{7}[A-Z])$/,
  EU: /^\d{9}$/,
  FI: /^\d{8}$/,
  FR: /^(?:\d{11}|[A-HJ-NP-Z]\d{10}|\d[A-HJ-NP-Z]\d{9}|[A-HJ-NP-Z]{2}\d{9})$/,
  GB: /^(?:\d{9}|\d{12}|GD\d{3}|HA\d{3})$/,
  HR: /^\d{11}$/,
  HU: /^\d{8}$/,
  IE: /^(?:\d{7}[A-W]|[7-9][A-Z*+)]\d{5}[A-W]|\d{7}[A-W][AH])$/,
  IT: /^\d{11}$/,
  LT: /^(?:\d{9}|\d{12})$/,
  LU: /^\d{8}$/,
  LV: /^\d{11}$/,
  MT: /^[1-9]\d{7}$/,
  NL: /^\d{9}B\d{2}$/,
  NO: /^\d{9}(?:MVA)?$/,
  PL: /^\d{10}$/,
  PT: /^\d{9}$/,
  RO: /^[1-9]\d{1,9}$/,
  RS: /^\d{9}$/,
  RU: /^(?:\d{10}|\d{12})$/,
  SE: /^\d{10}01$/,
  SI: /^[1-9]\d{7}$/,
  SK: /^[1-9]\d[2346-9]\d{7}$/,
};

// Printed prefixes that use another country's format: Greek VAT numbers appear with the ISO code
// GR as often as with the official EL, and Northern Ireland's XI numbers have the GB format.
const FOREIGN_VAT_PREFIX_ALIASES: Readonly<Record<string, string>> = { GR: "EL", XI: "GB" };

/** The two-letter foreign VAT prefixes: the format table plus the printed aliases, without EE. */
export const FOREIGN_VAT_PREFIXES: readonly string[] = [
  ...Object.keys(FOREIGN_VAT_FORMATS),
  ...Object.keys(FOREIGN_VAT_PREFIX_ALIASES),
].sort();

/** A country's VAT format (structure only) on a normalized value, its separators dropped. */
function hasKnownForeignFormat(normalized: string): boolean {
  const value = normalized.toUpperCase().replace(/[-./]+/g, "");
  const prefix = value.slice(0, 2);
  const format = FOREIGN_VAT_FORMATS[FOREIGN_VAT_PREFIX_ALIASES[prefix] ?? prefix];
  return format !== undefined && format.test(value.slice(2));
}
// "VAT no. IE 1234567T": a known foreign prefix, one space, then the number.
const SPACED_FOREIGN_VAT_SHAPE = String.raw`(?:${FOREIGN_VAT_PREFIXES.join("|")})[ \t](?=[0-9A-Z]*\d)[0-9A-Z]{6,}`;
export const VAT_LABEL_RE = new RegExp(
  String.raw`(?:KMKR(?:\s*(?:nr|number|no\.?))?|VAT(?:[ \t-]*ID)?(?:\s*(?:nr|number|no\.?))?|KM(?:\s*(?:Reg\.?\s*)?(?:nr|number|no\.?))?|KM-number|Tax\s*ID)\.?[:\s]*((?:EE[ \t]*\d(?:[ \t]*\d){8}(?![0-9A-Z]))|(?:${FOREIGN_VAT_SHAPE})|(?:${SPACED_FOREIGN_VAT_SHAPE}))`,
  "gi",
);

/**
 * A foreign VAT number on a normalized (whitespace-free, upper-case) value:
 * the permissive shape (two letters, then 6+ letters/digits with at least one
 * digit) or a known country format (`CHE-123.456.789MWST`, `GR` read as
 * `EL`). The checksum is deliberately NOT required: a well-shaped number that
 * fails its country's checksum (a misprint, an OCR slip, a test number) is
 * still an identifier, so the identity / ambiguity checks hold on it — a false
 * hold is acceptable, silently ignoring a third party's VAT number is not.
 */
export function isForeignVatShape(normalized: string): boolean {
  // An EE number is Estonian, never foreign: only its own checksum validator may accept it.
  if (normalized.toUpperCase().startsWith("EE")) return false;
  return FOREIGN_VAT_SHAPE_RE.test(normalized) || hasKnownForeignFormat(normalized);
}

function normalizeVatCandidate(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/**
 * Extract an Estonian registry code (registrikood, 8 digits) from text.
 *
 * Two tiers:
 *  1. Labeled match (`Reg. nr:`, `Registrikood`, `Registry code`, `Reg kood`).
 *     EE values that fail the checksum are rejected from tier 1 and recorded
 *     in `rejected_candidates` — they do not become canonical `reg_code`.
 *  2. Prefix-less structural recovery: bare 8-digit tokens validated by
 *     `isValidEeRegistryCode`, top-of-document preference, buyer-line
 *     rejection, and `excludeRegCode` filtering.
 */
export function extractRegistryCode(text: string, options?: ExtractIdentifiersOptions): string | undefined {
  return extractIdentifiers(text, options).reg_code;
}

/**
 * Extract a VAT number from text. Two tiers:
 *  1. Labeled match (`KMKR`, `VAT nr`, `KM nr`, `Tax ID`). Applies the
 *     buyer-section heuristic and `exclude` filter. EE values that fail the
 *     checksum are rejected from tier 1 and recorded in `rejected_candidates`.
 *  2. Prefix-less structural recovery for bare `EE` + 9 digits, validated
 *     by `isValidEeVatNumber`, with the same buyer-section heuristic and
 *     `exclude` filtering.
 */
export function extractVatNumber(text: string, options?: ExtractVatNumberOptions): string | undefined {
  const ids = extractIdentifiers(text, {
    excludeVat: options?.exclude,
    textItems: options?.textItems,
  });
  return ids.vat_no;
}

/**
 * IBAN length per country, from ibantools' own country data so extraction and `isValidIban` know
 * the same countries (Åland and the French territories carry their own country codes).
 * A country code not listed here cannot start a valid IBAN.
 */
const IBAN_LENGTHS: ReadonlyMap<string, number> = new Map(
  Object.entries(getCountrySpecifications()).flatMap(([country, spec]) => spec.chars ? [[country, spec.chars] as const] : []),
);

// A direct-debit notice prints the BUYER's own account the amount is taken
// from ("debited from your account EE..."); it is never the supplier's IBAN.
// The phrase only governs an IBAN that follows it closely with no other IBAN
// or account label in between: "Makseviis: otsekorraldus  IBAN: <supplier>"
// or "Direct debit available. Our bank account: <supplier>" name the payee.
const DEBIT_SOURCE_RE = /\b(?:debited\s+from|kontolt)\b/gi;
const DEBIT_GAP_BREAK_RE = /[A-Z]{2}\d{2}[ \t\u00A0\u202F]*[A-Z0-9]{4}|\b(?:iban|our\s+(?:bank\s+)?account|meie\s+(?:panga)?konto|payee|recipient|beneficiary|receiver|saaja)\b/i;

function debitPhraseGovernsIban(before: string): boolean {
  let lastEnd = -1;
  for (const match of before.matchAll(DEBIT_SOURCE_RE)) lastEnd = match.index + match[0].length;
  if (lastEnd < 0) return false;
  const gap = before.slice(lastEnd);
  return gap.length <= 40 && !DEBIT_GAP_BREAK_RE.test(gap);
}

// Buyer labels for the IBAN soft rule. Payee words (recipient, receiver,
// saaja, payee, beneficiary, "makse saaja") label the SUPPLIER on payment
// lines, so unlike BUYER_MARKER_RE they are not buyer evidence here.
const IBAN_BUYER_LABEL_RE = /\b(?:maksja|arve\s*saaja|bill\s*to|invoice\s*to|ostja|klient|client|buyer)\b/i;

function normalizeIbanForCompare(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

interface ExtractIbanOptions {
  /** The active company's own IBANs — never returned as the supplier IBAN. */
  exclude?: string | readonly string[];
}

export function extractIban(text: string, options?: ExtractIbanOptions): string | undefined {
  const excluded = new Set(
    (typeof options?.exclude === "string" ? [options.exclude] : options?.exclude ?? []).map(normalizeIbanForCompare),
  );
  // Scan every IBAN-shaped candidate and return the first that passes the
  // mod-97 checksum — a document can carry a malformed/partial IBAN (or a VAT
  // number) before the real one, so we continue past invalid candidates.
  // PDF text often groups IBANs with (narrow) no-break spaces, so accept those too.
  let buyerLineFallback: string | undefined;
  const candidateRe = /\b([A-Z]{2}\d{2}(?:[ \t\u00A0\u202F]*[A-Z0-9]){11,30})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = candidateRe.exec(text)) !== null) {
    // The regex allows spaces between groups, so a candidate can swallow the
    // following token (BIC, date, amount, reference digits) or start on a
    // preceding token. Keep only the country's registered-length prefix, and
    // only when it ends on a group boundary (whitespace) or at the end of the
    // candidate: a cut inside a token would accept a truncated IBAN plus part
    // of the next token, or a welded token like "EE38...5685BIC".
    const raw = match[1]!;
    const length = IBAN_LENGTHS.get(raw.slice(0, 2).toUpperCase());
    let candidate: string | undefined;
    if (length !== undefined) {
      let seen = 0;
      let cut = 0;
      while (cut < raw.length && seen < length) {
        if (!/\s/.test(raw[cut]!)) seen++;
        cut++;
      }
      if (seen === length && (cut === raw.length || /\s/.test(raw[cut]!))) {
        candidate = raw.slice(0, cut).replace(/\s+/g, "").toUpperCase();
      }
    }
    if (candidate !== undefined && isValidIban(candidate) && !excluded.has(candidate)) {
      // Only the text just before the IBAN on its own line decides whether it
      // is the buyer's account (payer/buyer label or a debit-mandate phrase).
      const lineStart = text.lastIndexOf("\n", match.index) + 1;
      const before = text.slice(Math.max(lineStart, match.index - 80), match.index);
      // A buyer label is weaker evidence than a debit phrase,
      // so such a candidate is only the fallback when no other IBAN is found.
      if (!debitPhraseGovernsIban(before)) {
        if (!IBAN_BUYER_LABEL_RE.test(before)) return candidate;
        buyerLineFallback ??= candidate;
      }
    }
    // Resume right after this candidate's start so an IBAN later inside the
    // rejected span is still found. Each restart moves forward and a candidate
    // spans at most ~34 characters plus spacing, so the scan stays linear-ish.
    candidateRe.lastIndex = match.index + 1;
  }
  return buyerLineFallback;
}

export function extractReferenceNumber(text: string): string | undefined {
  return text.match(/(?:Viitenumber|Viitenr|Ref\.?\s*(?:nr|number)|Reference|viitenumbrit)[:\s]*(\d+)/i)?.[1];
}

// ---------------------------------------------------------------------------
// Coordinate-based layout classification (Option C hybrid)
// ---------------------------------------------------------------------------

const SUPPLIER_MARKER_RE = /\b(tarnija|m[üu][üu]ja|seller|müüja)\b/i;
// A capitalized legal-entity name ("Näidis OÜ", "AS Näidis", "Acme Ltd").
const LABELLED_LEGAL_ENTITY_RE =
  /^(?:\p{Lu}[^:;]*?(?<![\p{L}\d])(?:OÜ|OU|AS|MTÜ|FIE|UAB|SIA|LLC|LTD|Ltd|INC|Inc|GmbH|GMBH|OY|Oy|AB|AG|PLC|Plc|PBC|BV|NV|SRL|Limited|LIMITED|Corp|Corporation)(?![\p{L}\d])|(?:AS|OÜ|MTÜ|Osaühing|Aktsiaselts|Mittetulundusühing)\s+\p{Lu})/u;

/**
 * A supplier marker counts only when it is shaped like a label: it ends the
 * text, is followed by ":", or is followed by a capitalized legal-entity name
 * ("Müüja: …", "Seller Acme Ltd"). Prose that merely contains the word
 * ("Müüja vastutus 24 kuud") is not a label.
 */
export function isLabelShapedSupplierMarker(text: string, match: RegExpExecArray | RegExpMatchArray): boolean {
  if (/:/.test(match[0])) return true;
  const rest = text.slice((match.index ?? 0) + match[0].length);
  if (/^\s*:/.test(rest)) return true;
  const value = rest.replace(/^[\s\-–—]+/, "");
  return value === "" || LABELLED_LEGAL_ENTITY_RE.test(value);
}
// `saaja` alone is buyer-side (e.g. "arve saaja"), but `makse saaja` (payee)
// is supplier-side. Use a negative lookbehind to exclude `makse saaja`.
export const BUYER_MARKER_RE = /(?<!makse\s)\b(saaja|maksja|arve\s*saaja|bill\s*to|invoice\s*to|ostja|klient|client|buyer|recipient|vastuv[õo]tja|receiver)\b/i;

const COLUMN_PROXIMITY_THRESHOLD = 50;

export interface MarkerPosition {
  text: string;
  /** Anchor in the source layout when a label spans two OCR words. */
  firstWord?: string;
  x: number;
  y: number;
  width: number;
  pageNum?: number;
  side: "supplier" | "buyer";
}

interface CandidatePosition {
  value: string;
  kind: "reg_code" | "vat_no";
  x: number;
  y: number;
  pageNum?: number;
}

function layoutPageNum(item: Pick<LayoutTextItem, "pageNum">): number {
  return item.pageNum ?? 1;
}

/**
 * For a candidate at (x, y), walk markers above it from nearest to farthest.
 * The first marker in the same x-column classifies the candidate. Markers in
 * other columns are ignored; if none are in-column, the side is unknown.
 *
 * Returns "supplier" | "buyer" | "unknown".
 */
export function classifyByPosition(
  candidate: Pick<CandidatePosition, "x" | "y" | "pageNum">,
  markers: readonly MarkerPosition[],
): "supplier" | "buyer" | "unknown" {
  if (markers.length === 0) return "unknown";
  const candidatePageNum = candidate.pageNum ?? 1;

  const markersAbove = markers
    .filter(marker => (marker.pageNum ?? 1) === candidatePageNum && marker.y <= candidate.y + 5)
    .map(marker => ({ marker, yDistance: Math.max(0, candidate.y - marker.y) }))
    .sort((a, b) => a.yDistance - b.yDistance);

  for (const { marker } of markersAbove) {
    const markerRight = marker.x + Math.min(marker.width, COLUMN_PROXIMITY_THRESHOLD);
    const xDiff = Math.abs(candidate.x - marker.x);
    if (xDiff <= COLUMN_PROXIMITY_THRESHOLD) return marker.side;
    if (candidate.x >= marker.x && candidate.x <= markerRight + COLUMN_PROXIMITY_THRESHOLD) return marker.side;
  }

  return "unknown";
}

function findAllItemsForCandidate(textItems: readonly LayoutTextItem[], value: string): LayoutTextItem[] {
  const target = value.replace(/\s+/g, "").toUpperCase();
  if (!target) return [];
  const matches: LayoutTextItem[] = [];

  for (const item of textItems) {
    const itemNorm = item.text.replace(/\s+/g, "").toUpperCase();
    if (itemNorm.includes(target)) {
      matches.push(item);
    }
  }

  if (matches.length > 0) {
    // Direct parser items retain the parser's source order, which is the same
    // order used to produce the raw document text. Do not replace it with
    // geometric order: duplicate identifiers can occur in a different order
    // in two-column PDFs (#7).
    return matches;
  }

  const lineGroups = new Map<string, LayoutTextItem[]>();
  for (const item of textItems) {
    const lineKey = `${layoutPageNum(item)}:${Math.round(item.y)}`;
    const group = lineGroups.get(lineKey);
    if (group) {
      group.push(item);
    } else {
      lineGroups.set(lineKey, [item]);
    }
  }

  for (const group of lineGroups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.x - b.x);

    let combinedNorm = "";
    const itemByCharIndex: LayoutTextItem[] = [];
    for (const item of group) {
      for (const char of item.text) {
        if (/\s/.test(char)) continue;
        combinedNorm += char.toUpperCase();
        itemByCharIndex.push(item);
      }
    }

    let searchFrom = 0;
    while (searchFrom <= combinedNorm.length - target.length) {
      const matchIndex = combinedNorm.indexOf(target, searchFrom);
      if (matchIndex === -1) break;
      const sourceItem = itemByCharIndex[matchIndex];
      if (sourceItem) {
        matches.push(sourceItem);
      }
      searchFrom = matchIndex + 1;
    }
  }

  return matches;
}

function matchValueIndex(text: string, match: RegExpMatchArray, value: string): number {
  const matchIndex = match.index ?? 0;
  const directIndex = text.indexOf(value, matchIndex);
  if (directIndex >= 0) return directIndex;
  const rawValue = match[1];
  return rawValue ? text.indexOf(rawValue, matchIndex) : matchIndex;
}

function candidateOccurrenceIndex(text: string, value: string, valueIndex: number): number | undefined {
  const target = value.replace(/\s+/g, "").toUpperCase();
  if (!target) return undefined;

  const normalized: Array<{ char: string; index: number }> = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (!/\s/.test(char)) normalized.push({ char: char.toUpperCase(), index });
  }

  let occurrenceIndex = 0;
  for (let start = 0; start <= normalized.length - target.length; start++) {
    if (!target.split("").every((char, offset) => normalized[start + offset]?.char === char)) continue;
    if (normalized[start]!.index >= valueIndex) return occurrenceIndex;
    occurrenceIndex++;
  }
  return undefined;
}

interface CandidateOccurrenceClassification {
  side: "supplier" | "buyer" | "unknown";
  item?: LayoutTextItem;
}

function classifyCandidateOccurrence(
  textItems: readonly LayoutTextItem[],
  value: string,
  markers: MarkerPosition[],
  selectedOccurrenceIndex?: number,
): CandidateOccurrenceClassification {
  const items = findAllItemsForCandidate(textItems, value);
  const sides = items.map(item =>
    classifyByPosition({ x: item.x, y: item.y, pageNum: item.pageNum }, markers),
  );
  const selectedIndex = selectedOccurrenceIndex ?? 0;
  const selectedSide = sides[selectedIndex];

  if (selectedSide === "supplier" || selectedSide === "buyer") {
    return { side: selectedSide, item: items[selectedIndex] };
  }
  const buyerIndex = sides.indexOf("buyer");
  if (buyerIndex >= 0) return { side: "buyer", item: items[buyerIndex] };
  const supplierIndex = sides.indexOf("supplier");
  if (supplierIndex >= 0) return { side: "supplier", item: items[supplierIndex] };
  return { side: "unknown" };
}

function hasUnambiguousSupplierOccurrence(
  textItems: readonly LayoutTextItem[],
  value: string,
  markers: MarkerPosition[],
): boolean {
  const sides = findAllItemsForCandidate(textItems, value).map(item =>
    classifyByPosition({ x: item.x, y: item.y, pageNum: item.pageNum }, markers),
  );
  return sides.includes("supplier") && !sides.includes("buyer");
}

/** True when at least one physical occurrence of `value` sits in a supplier column. */
function hasSupplierOccurrence(
  textItems: readonly LayoutTextItem[],
  value: string,
  markers: MarkerPosition[],
  pageNum?: number,
): boolean {
  return findAllItemsForCandidate(textItems, value).some(item =>
    (pageNum === undefined || layoutPageNum(item) === pageNum) &&
    classifyByPosition({ x: item.x, y: item.y, pageNum: item.pageNum }, markers) === "supplier",
  );
}

interface IdentifierResolutionResult<Rationale extends RegCodeRationale | VatNoRationale> {
  value?: string;
  rationale?: Rationale;
  /** Raw-text occurrence ordinal, retained with the selected identifier. */
  selectedOccurrenceIndex?: number;
  candidates: string[];
  rejected: RejectedCandidate[];
  /**
   * Labelled, not own, valid values competing for the supplier slot. When a
   * buyer-section anchor chose the labelled match before it, only the matches
   * before the anchor compete.
   */
  labeled: string[];
  /** Labelled, not own, valid values outside the buyer section (all of them when no buyer section is found). */
  supplierSideLabeled?: string[];
}

function resolveRegCode(
  text: string,
  options: ExtractIdentifiersOptions | undefined,
): IdentifierResolutionResult<RegCodeRationale> {
  const excludeReg = normalizeRegCode(options?.excludeRegCode);
  const rejected: RejectedCandidate[] = [];
  const candidates: string[] = [];
  const candidateSet = new Set<string>();
  const buyerSectionIndex = text.search(BUYER_SECTION_RE);

  const pushCandidate = (value: string) => {
    if (candidateSet.has(value)) return;
    candidateSet.add(value);
    candidates.push(value);
  };

  let value: string | undefined;
  let rationale: RegCodeRationale | undefined;
  let selectedOccurrenceIndex: number | undefined;

  // Tier 1: labeled match.
  const labeledRegMatches = [...text.matchAll(REG_CODE_LABEL_RE)];
  const labeledRegFiltered = labeledRegMatches.filter(match => {
    const candidate = match[1];
    if (!candidate) return false;
    pushCandidate(candidate);
    if (excludeReg.has(candidate)) return false;
    if (/^\d{8}$/.test(candidate) && !isValidEeRegistryCode(candidate)) {
      rejected.push({ kind: "reg_code", value: candidate, reason: "checksum_failed" });
      return false;
    }
    return true;
  });

  let buyerSectionFallback: string | undefined;

  if (labeledRegFiltered.length > 0) {
    if (buyerSectionIndex >= 0) {
      const supplierSide = labeledRegFiltered.find(m => (m.index ?? Number.MAX_SAFE_INTEGER) < buyerSectionIndex);
      if (supplierSide?.[1]) {
        value = supplierSide[1];
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, supplierSide, value));
        rationale = "labeled";
      } else {
        buyerSectionFallback = labeledRegFiltered[0]?.[1];
      }
    } else {
      value = labeledRegFiltered[0]?.[1];
      if (value) {
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, labeledRegFiltered[0]!, value));
      }
      rationale = "labeled";
    }
  } else if (labeledRegMatches.length > 0 && excludeReg.size > 0) {
    rationale = "excluded_self";
  }

  const bareRegMatches = [...text.matchAll(/(?<!\d)(\d{8})(?!\d)/g)];
  const textLength = text.length || 1;
  const topThirdCutoff = textLength / 3;

  const bareValidCandidates: Array<{ value: string; index: number }> = [];
  const bareValidBuyerSideCandidates: Array<{ value: string; index: number }> = [];
  for (const match of bareRegMatches) {
    const candidate = match[1]!;
    const idx = match.index ?? 0;
    if (!isValidEeRegistryCode(candidate)) {
      if (candidate[0] && "1789".includes(candidate[0])) {
        rejected.push({ kind: "reg_code", value: candidate, reason: "checksum_failed" });
      }
      continue;
    }
    pushCandidate(candidate);
    if (excludeReg.has(candidate)) continue;
    if (buyerSectionIndex >= 0 && idx >= buyerSectionIndex) {
      bareValidBuyerSideCandidates.push({ value: candidate, index: idx });
      continue;
    }
    bareValidCandidates.push({ value: candidate, index: idx });
  }

  if (!value) {
    const useBuyerSide = bareValidCandidates.length === 0 && bareValidBuyerSideCandidates.length >= 2;
    const pool = useBuyerSide ? bareValidBuyerSideCandidates : bareValidCandidates;
    if (pool.length > 0) {
      const inTopThird = pool.filter(c => c.index < topThirdCutoff);
      const finalPool = inTopThird.length > 0 ? inTopThird : pool;
      finalPool.sort((a, b) => a.index - b.index);
      value = finalPool[0]!.value;
      selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, finalPool[0]!.index);
      rationale = "bare_structural";
    }
  }

  if (!value && buyerSectionFallback) {
    value = buyerSectionFallback;
    const fallbackMatch = labeledRegFiltered.find(match => match[1] === buyerSectionFallback);
    if (fallbackMatch) {
      selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, fallbackMatch, value));
    }
    rationale = "buyer_section_only";
  }

  const labeled = (buyerSectionIndex >= 0 && rationale === "labeled"
    ? labeledRegFiltered.filter(match => (match.index ?? 0) < buyerSectionIndex)
    : labeledRegFiltered).map(match => match[1]!);
  return { value, rationale, selectedOccurrenceIndex, candidates, rejected, labeled };
}

function resolveVatNo(
  text: string,
  options: ExtractIdentifiersOptions | undefined,
): IdentifierResolutionResult<VatNoRationale> {
  const excludeVat = normalizedVatSet(options?.excludeVat);
  const rejected: RejectedCandidate[] = [];
  const candidates: string[] = [];
  const candidateSet = new Set<string>();
  const buyerSectionIndex = text.search(BUYER_SECTION_RE);

  const pushCandidate = (value: string) => {
    if (candidateSet.has(value)) return;
    candidateSet.add(value);
    candidates.push(value);
  };

  let value: string | undefined;
  let rationale: VatNoRationale | undefined;
  let selectedOccurrenceIndex: number | undefined;

  // Tier 1: labeled matches.
  const labeledVatMatches = [...text.matchAll(VAT_LABEL_RE)];
  let labeledVatFiltered = labeledVatMatches.filter(match => {
    const candidate = match[1] ? normalizeVatCandidate(match[1]) : undefined;
    if (!candidate) return false;
    pushCandidate(candidate);
    if (excludeVat.has(candidate)) return false;
    if (candidate.startsWith("EE") && !isValidEeVatNumber(candidate)) {
      const reason = /^EE\d{9}$/.test(candidate) ? "checksum_failed" : "invalid_shape";
      rejected.push({ kind: "vat_no", value: candidate, reason });
      return false;
    }
    return true;
  });
  // A number whose own label names the customer is the buyer's wherever it is printed:
  // never supplier evidence, at most a buyer-section reading.
  const customerLabelled = labeledVatFiltered.filter(match => labelledParty(text, match) === "customer");
  labeledVatFiltered = labeledVatFiltered.filter(match => !customerLabelled.includes(match));
  // A number whose own label names the supplier is supplier-side wherever it is printed:
  // a "Sold to" heading above it does not turn it into the buyer's.
  const supplierLabelled = labeledVatFiltered.filter(match => labelledParty(text, match) === "supplier");
  const supplierSideMatch = (match: RegExpExecArray) =>
    (match.index ?? Number.MAX_SAFE_INTEGER) < buyerSectionIndex || supplierLabelled.includes(match);

  let buyerSectionFallback: string | undefined = customerLabelled[0]?.[1] && labeledVatFiltered.length === 0
    ? normalizeVatCandidate(customerLabelled[0][1])
    : undefined;

  if (labeledVatFiltered.length > 0) {
    if (buyerSectionIndex >= 0) {
      const supplierSide = labeledVatFiltered.find(supplierSideMatch);
      if (supplierSide?.[1]) {
        value = normalizeVatCandidate(supplierSide[1]);
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, supplierSide, supplierSide[1]));
        rationale = "labeled";
      } else {
        buyerSectionFallback = normalizeVatCandidate(labeledVatFiltered[0]![1]!);
      }
    } else {
      const first = labeledVatFiltered[0];
      if (first?.[1]) {
        value = normalizeVatCandidate(first[1]);
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, first, first[1]));
        rationale = "labeled";
      }
    }
  }

  const bareVatMatches = [...text.matchAll(/\b(EE[ \t]*\d(?:[ \t]*\d){8})\b/gi)];
  const bareVatCandidates: Array<{ value: string; index: number }> = [];
  const bareVatBuyerSideCandidates: Array<{ value: string; index: number }> = [];
  for (const match of bareVatMatches) {
    const full = match[1]!;
    const normalized = normalizeVatCandidate(full);
    if (!isValidEeVatNumber(normalized)) {
      rejected.push({ kind: "vat_no", value: normalized, reason: "checksum_failed" });
      continue;
    }
    if (candidateSet.has(normalized)) continue;
    pushCandidate(normalized);
    if (excludeVat.has(normalized)) continue;
    const idx = match.index ?? 0;
    if (buyerSectionIndex >= 0 && idx >= buyerSectionIndex) {
      bareVatBuyerSideCandidates.push({ value: normalized, index: idx });
      continue;
    }
    bareVatCandidates.push({ value: normalized, index: idx });
  }

  if (!value) {
    const useBuyerSide = bareVatCandidates.length === 0 && bareVatBuyerSideCandidates.length >= 2;
    const pool = useBuyerSide ? bareVatBuyerSideCandidates : bareVatCandidates;
    if (pool.length > 0) {
      if (buyerSectionIndex >= 0 && bareVatCandidates.length === 0) {
        value = pool[0]!.value;
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, pool[0]!.index);
        rationale = "buyer_section_only";
      } else {
        const supplierSide = pool.find(c => c.index < buyerSectionIndex);
        value = supplierSide ? supplierSide.value : pool[0]!.value;
        selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, supplierSide ? supplierSide.index : pool[0]!.index);
        rationale = "bare_structural";
      }
    }
  }

  if (!value && buyerSectionFallback) {
    value = buyerSectionFallback;
    const fallbackMatch = [...labeledVatFiltered, ...customerLabelled].find(match => normalizeVatCandidate(match[1]!) === buyerSectionFallback);
    if (fallbackMatch?.[1]) {
      selectedOccurrenceIndex = candidateOccurrenceIndex(text, value, matchValueIndex(text, fallbackMatch, fallbackMatch[1]));
    }
    rationale = "buyer_section_only";
  }

  if (!value && excludeVat.size > 0) {
    const anyLabeledOrBare = labeledVatMatches.length > 0 || bareVatMatches.length > 0;
    if (anyLabeledOrBare) {
      rationale = "excluded_self";
    }
  }

  const labeled = (buyerSectionIndex >= 0 && rationale === "labeled"
    ? labeledVatFiltered.filter(supplierSideMatch)
    : labeledVatFiltered).map(match => normalizeVatCandidate(match[1]!));
  const supplierSideLabeled = (buyerSectionIndex >= 0
    ? labeledVatFiltered.filter(supplierSideMatch)
    : labeledVatFiltered).map(match => normalizeVatCandidate(match[1]!));
  return { value, rationale, selectedOccurrenceIndex, candidates, rejected, labeled, supplierSideLabeled };
}

/** Vertical tolerance (in layout units) for treating two items as same-row. */
const SAME_ROW_Y_TOLERANCE = 5;

/**
 * True when the nearest same-row item immediately to the left of `item` is
 * "Makse". The `(?<!makse\s)` lookbehind in BUYER_MARKER_RE only fires when
 * "Makse" and "saaja" are one text item; when the PDF splits them into two
 * layout items, a bare "saaja" would otherwise be misread as a buyer marker
 * even though "Makse saaja" (payee) is supplier-side (#11).
 */
function precedingSameRowItemIsMakse(textItems: readonly LayoutTextItem[], item: LayoutTextItem): boolean {
  let nearest: LayoutTextItem | undefined;
  for (const other of textItems) {
    if (other === item) continue;
    if (layoutPageNum(other) !== layoutPageNum(item)) continue;
    if (Math.abs(other.y - item.y) > SAME_ROW_Y_TOLERANCE) continue;
    if (other.x >= item.x) continue;
    if (!nearest || other.x > nearest.x) nearest = other;
  }
  // Require the left neighbour to be exactly "Makse" (optionally with a trailing
  // colon/period) so "Makse saaja" (payee) is suppressed, but a payment-method
  // label like "Makseviis" does NOT wrongly suppress a genuine buyer "saaja".
  if (nearest === undefined || !/^makse[:.]?$/i.test(nearest.text.trim())) {
    return false;
  }
  // #6: "Makse saaja" is a single label that split into two adjacent fragments,
  // so "saaja" sits immediately to the RIGHT of "Makse". A "Makse" far to the
  // left on the same row is a DIFFERENT column (e.g. a payment-details block) and
  // must not suppress a genuine buyer "saaja". Require horizontal adjacency: the
  // gap from Makse's right edge to this item's left edge is at most about one
  // label width, not the full row.
  const horizontalGap = item.x - (nearest.x + nearest.width);
  return horizontalGap <= Math.max(nearest.width, item.width);
}

function isSupplierMarkerItem(text: string): boolean {
  const match = SUPPLIER_MARKER_RE.exec(text);
  return match !== null && isLabelShapedSupplierMarker(text, match);
}

export function buildIdentifierMarkers(textItems: readonly LayoutTextItem[]): MarkerPosition[] {
  const markers: MarkerPosition[] = [];
  for (const item of textItems) {
    // Split-layout guard: a lone "saaja" preceded on the same row by "Makse"
    // is a payee (supplier-side) marker, not a buyer marker — skip it so it is
    // not classified as buyer (#11).
    if (/^saaja[:.]?$/i.test(item.text.trim()) && precedingSameRowItemIsMakse(textItems, item)) {
      continue;
    }
    if (/^(?:bill|invoice)$/i.test(item.text.trim())) {
      const end = item.x + item.width;
      const next = textItems.filter(other => other !== item && layoutPageNum(other) === layoutPageNum(item)
        && Math.abs(other.y - item.y) <= Math.max(4, Math.max(item.height, other.height) * 0.7)
        && other.x >= end - 1 && other.x - end <= Math.max(10, item.height * 1.5))
        .sort((a, b) => a.x - b.x)[0];
      if (next && /^to\b/i.test(next.text.trim())) {
        markers.push({ text: item.text + " " + next.text, firstWord: item.text, x: item.x, y: item.y,
          width: next.x + next.width - item.x, pageNum: item.pageNum, side: "buyer" });
        continue;
      }
    }
    if (BUYER_MARKER_RE.test(item.text)) {
      markers.push({ text: item.text, x: item.x, y: item.y, width: item.width, pageNum: item.pageNum, side: "buyer" });
    } else if (isSupplierMarkerItem(item.text)) {
      markers.push({ text: item.text, x: item.x, y: item.y, width: item.width, pageNum: item.pageNum, side: "supplier" });
    }
  }
  return markers;
}

function reclassifyByCoordinates<Rationale extends RegCodeRationale | VatNoRationale>(
  kind: CandidatePosition["kind"],
  value: string | undefined,
  rationale: Rationale | undefined,
  selectedOccurrenceIndex: number | undefined,
  candidates: string[],
  textItems: readonly LayoutTextItem[],
  markers: MarkerPosition[],
  exclude: Set<string>,
): { value?: string; rationale?: Rationale; supplierSide?: boolean } {
  const isValid = kind === "reg_code" ? isValidEeRegistryCode : isValidEeVatNumber;
  const confirmed = "coordinate_confirmed" as Rationale;
  const confirmedEcho = "coordinate_confirmed_echo" as Rationale;
  const rejected = "coordinate_rejected" as Rationale;

  if (value) {
    const { side, item } = classifyCandidateOccurrence(textItems, value, markers, selectedOccurrenceIndex);
    if (side === "buyer") {
      const supplierAlt = candidates.find(candidate => {
        if (candidate === value) return false;
        if (exclude.has(candidate)) return false;
        if (!isValid(candidate)) return false;
        return hasUnambiguousSupplierOccurrence(textItems, candidate, markers);
      });
      if (supplierAlt) {
        return { value: supplierAlt, rationale: confirmed };
      }
      // The selected occurrence classified as buyer, but if the SAME value also
      // appears in a supplier column it is the supplier's own identifier merely
      // echoed in the buyer block — keep it rather than rejecting. Constrain the
      // rescue to a supplier occurrence on the SAME page as the buyer-selected
      // occurrence: a matching code in a supplier column on a DIFFERENT page
      // (e.g. an attached second document) is not an echo of this page's buyer
      // block and must not rescue it (#5). Surface the weaker confidence with a
      // distinct rationale: the value was buyer-selected and only rescued because
      // it echoes a same-page supplier occurrence, so downstream must not treat
      // it as a firmly coordinate-confirmed supplier identifier.
      if (hasSupplierOccurrence(textItems, value, markers, item ? layoutPageNum(item) : undefined)) {
        return { value, rationale: confirmedEcho };
      }
      return { rationale: rejected };
    }
    if (side === "supplier" && rationale !== "labeled") {
      return { value, rationale: confirmed };
    }
    return { value, rationale, supplierSide: side === "supplier" };
  }

  if (candidates.length > 0) {
    const supplierCandidate = candidates.find(candidate => {
      if (exclude.has(candidate)) return false;
      if (!isValid(candidate)) return false;
      return hasUnambiguousSupplierOccurrence(textItems, candidate, markers);
    });
    if (supplierCandidate) {
      return { value: supplierCandidate, rationale: confirmed };
    }
  }

  return { value, rationale };
}

/**
 * Run all four identifier extractors and return a structured result with
 * all candidates, rationales, and rejected entries. This is the canonical
 * entry point for new callers; the single-value shims (`extractRegistryCode`,
 * `extractVatNumber`, `extractIban`, `extractReferenceNumber`) delegate here
 * and keep their existing signatures for backwards compatibility.
 */
export function extractIdentifiers(text: string, options?: ExtractIdentifiersOptions): ExtractedIdentifiers {
  const excludeVat = normalizedVatSet(options?.excludeVat);
  const excludeReg = normalizeRegCode(options?.excludeRegCode);
  const iban = extractIban(text, { exclude: options?.excludeIban });
  const ref_number = extractReferenceNumber(text);
  const regCode = resolveRegCode(text, options);
  const vatNo = resolveVatNo(text, options);
  const rejectedCandidates = [...regCode.rejected, ...vatNo.rejected];

  let reg_code = regCode.value;
  let reg_code_rationale = regCode.rationale;
  let vat_no = vatNo.value;
  let vat_no_rationale = vatNo.rationale;
  let regSupplierSide = false;
  let vatSupplierSide = false;
  let supplierSideVatLabeled = vatNo.supplierSideLabeled ?? [];

  if (options?.textItems && options.textItems.length > 0) {
    const textItems = options.textItems;
    const markers = buildIdentifierMarkers(textItems);

    if (markers.length > 0) {
      const reclassifiedRegCode = reclassifyByCoordinates(
        "reg_code",
        reg_code,
        reg_code_rationale,
        regCode.selectedOccurrenceIndex,
        regCode.candidates,
        textItems,
        markers,
        excludeReg,
      );
      reg_code = reclassifiedRegCode.value;
      reg_code_rationale = reclassifiedRegCode.rationale;
      regSupplierSide = reclassifiedRegCode.supplierSide === true;

      const reclassifiedVatNo = reclassifyByCoordinates(
        "vat_no",
        vat_no,
        vat_no_rationale,
        vatNo.selectedOccurrenceIndex,
        vatNo.candidates,
        textItems,
        markers,
        excludeVat,
      );
      vat_no = reclassifiedVatNo.value;
      vat_no_rationale = reclassifiedVatNo.rationale;
      vatSupplierSide = reclassifiedVatNo.supplierSide === true;
      supplierSideVatLabeled = supplierSideVatLabeled.filter(candidate =>
        classifyCandidateOccurrence(textItems, candidate, markers).side !== "buyer");
    }
  }

  // Competing labelled ids hold unless the choice has positional proof: a
  // coordinate confirmation (an echo is gated by its own signal) or a
  // supplier-side occurrence of the labelled value.
  const contested = (
    chosen: string | undefined,
    rationale: RegCodeRationale | VatNoRationale | undefined,
    labeled: string[],
    supplierSide: boolean,
  ) =>
    chosen !== undefined &&
    new Set(labeled).size >= 2 &&
    labeled.includes(chosen) &&
    rationale !== "coordinate_confirmed" &&
    rationale !== "coordinate_confirmed_echo" &&
    !supplierSide;
  const supplierIdentifierAmbiguous =
    contested(reg_code, reg_code_rationale, regCode.labeled, regSupplierSide) ||
    contested(vat_no, vat_no_rationale, vatNo.labeled, vatSupplierSide);
  const supplierVatCandidates = vat_no !== undefined && vat_no_rationale !== "buyer_section_only"
    ? [...new Set([vat_no, ...supplierSideVatLabeled])]
    : [];

  return {
    reg_code,
    vat_no,
    iban,
    ref_number,
    all_vat_candidates: vatNo.candidates,
    all_reg_code_candidates: regCode.candidates,
    ...(reg_code_rationale ? { reg_code_rationale } : {}),
    ...(vat_no_rationale ? { vat_no_rationale } : {}),
    rejected_candidates: rejectedCandidates,
    ...(supplierIdentifierAmbiguous ? { supplier_identifier_ambiguous: true as const } : {}),
    ...(supplierVatCandidates.length >= 2 ? { supplier_vat_candidates: supplierVatCandidates } : {}),
  };
}
