import type { LayoutTextItem } from "../document-identifiers.js";
import { roundMoney } from "../money.js";
import { readAmountsWithinCents } from "../money-cents.js";

export const MAX_RECEIPT_FALLBACK_AMOUNT = 50_000;

export interface FieldProvenance {
  field:
    | "supplier_name"
    | "supplier_vat_no"
    | "supplier_reg_code"
    | "invoice_number"
    | "invoice_date"
    | "due_date"
    | "total_net"
    | "total_vat"
    | "total_gross"
    | "iban"
    | "ref_number"
    | "currency";
  value: string | number;
  source: "label" | "regex" | "coordinate" | "fallback" | "ocr" | "unknown";
  pageNum?: number;
  bbox?: { x: number; y: number; width: number; height: number };
  /** The weakest OCR read; for invoice_date over every printed copy of the date, not only the one at `bbox`. */
  confidence?: number;
  rationale?: string;
  /**
   * #65 part 2, invoice_number / invoice_date / due_date only: the printed
   * label the value was read at (fixed label words, no free text). Absent when
   * the layout does not prove which copy was read; `pageNum` and `bbox` are then
   * given only for a date the document prints once.
   */
  label?: { text: string; bbox: { x: number; y: number; width: number; height: number } };
  /** Same fields: whether the located value is PDF text or OCR text. */
  text_origin?: "native" | "ocr";
  /** Same fields: not read at a label of its own kind (first/second date on the page, a bare "nr", the file name). */
  fallback?: true;
  /**
   * supplier_name only (P2 E1): SOME text item holding the name is OCR text,
   * whichever item `pageNum` / `bbox` / `confidence` point at.
   */
  ocr_occurrence?: boolean;
  /** supplier_name only (P2 E1): the name is the file-name token, whatever its `source`. */
  filename_occurrence?: boolean;
}

export interface ReceiptAmountCandidate {
  amount: number;
  lineIndex?: number;
  blocked_as_reference: boolean;
  has_currency_keyword: boolean;
  has_total_like_label: boolean;
  likely_year_amount: boolean;
  /**
   * Line is a cardholder-currency conversion that does not carry the document's
   * (supported, non-EUR) currency, so its amount cannot be booked in that
   * currency (F-GROSSPICKER).
   */
  cardholder_currency_mismatch: boolean;
}

export type AmountField = "total_net" | "total_vat" | "total_gross";

export interface AmountProvenanceMetadata {
  field: AmountField;
  value: number;
  lineIndex?: number;
  source: FieldProvenance["source"];
  textItem?: LayoutTextItem;
  rationale: string;
}

interface ExtractedAmounts {
  total_net?: number;
  total_vat?: number;
  total_gross?: number;
  vat_explicit?: boolean;
}

export interface ExtractedAmountsWithMetadata extends ExtractedAmounts {
  provenance: AmountProvenanceMetadata[];
  extraction_notes?: string[];
  /** Layout and text extraction produced different gross totals — the gross is not trustworthy for auto-booking. */
  total_gross_conflict?: boolean;
  /** Codes from explicitAmountConflictCodes: the document's labelled amounts contradict each other or were overridden. */
  explicit_amount_conflicts?: string[];
  /** Internal: every net-labelled summary amount the document prints (not only the one picked); never in the extraction output. */
  explicit_net_candidates?: number[];
  /** See ExtractedReceiptFields.gross_unlabelled. */
  gross_unlabelled?: boolean;
  /** See ExtractedReceiptFields.labelled_amount_over_max. */
  labelled_amount_over_max?: boolean;
  /** See ExtractedReceiptFields.zero_total_stated. */
  zero_total_stated?: boolean;
}

/** Amounts read from explicitly labelled lines / layout cells, before any reconciliation. */
export interface ExplicitAmountSnapshot {
  net?: number;
  vat?: number;
  gross?: number;
}

/** Tolerance for net + VAT = gross, shared with the reconcilers (D3). */
export const AMOUNT_TRIO_TOLERANCE = 0.02;

/**
 * The highest standard VAT rate in the EU (Hungary, 27 %), above Estonia's 24 %
 * (and every earlier Estonian rate), as a fraction of the net. A VAT above this
 * rate of the rest of the gross (above 27/127 ≈ 21 % of the gross; Estonian
 * 24 % is 24/124 ≈ 19 %) belongs to no rate: it is a misread figure, such as an
 * item price bound to a VAT column heading.
 */
export const MAX_PLAUSIBLE_VAT_RATE = 0.27;

/** Rounding slack of that cap, in cents: a 0.09 receipt with VAT 0.02, per-line VAT roundings summed. */
export const VAT_RATE_SHARE_SLACK_CENTS = 2;

/**
 * The VAT is more than any VAT rate of the rest of the gross, beyond the
 * rounding slack; decided in whole cents, same-signed amounts compared by size.
 */
export function vatAboveAnyRateShare(vat: number, gross: number): boolean {
  const vatCents = Math.round(Math.abs(vat) * 100);
  const restCents = Math.round(Math.abs(gross) * 100) - vatCents;
  return vatCents > restCents * MAX_PLAUSIBLE_VAT_RATE + VAT_RATE_SHARE_SLACK_CENTS;
}

/** A VAT of the wrong sign, larger than the gross, or above any rate's share of it cannot belong to that gross. */
function isVatImplausibleAgainstGross(vat: number, gross: number): boolean {
  return (gross >= 0 ? (vat < 0 || vat > gross) : (vat > 0 || vat < gross)) || vatAboveAnyRateShare(vat, gross);
}

/**
 * Conflicts among the explicitly labelled amounts, and labelled amounts that a
 * reconciliation replaced. Computed from the pre-reconciliation snapshot, so a
 * contradiction survives even when the derived final trio reconciles.
 */
function explicitAmountConflictCodes(explicit: ExplicitAmountSnapshot, final: ExplicitAmountSnapshot): string[] {
  const codes: string[] = [];
  const { net, vat, gross } = explicit;
  if (net !== undefined && vat !== undefined && gross !== undefined &&
    !readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) {
    codes.push("explicit_trio_mismatch");
  }
  if (net !== undefined && net < 0) codes.push("explicit_net_negative");
  if (vat !== undefined && vat < 0) codes.push("explicit_vat_negative");
  if (vat !== undefined && gross !== undefined && Math.abs(vat) > Math.abs(gross)) codes.push("explicit_vat_exceeds_gross");
  for (const field of ["net", "vat", "gross"] as const) {
    const explicitValue = explicit[field];
    const finalValue = final[field];
    if (explicitValue === undefined) continue;
    if (finalValue === undefined || !readAmountsWithinCents(finalValue, explicitValue, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) {
      codes.push(`explicit_${field}_overridden`);
    }
  }
  return codes;
}

/**
 * #65 part 3: `read` is `value` with its decimal point lost or moved by OCR
 * ("6,20" read as "620", "58,92" as "589,2", "1,20 €" as "1200"): the same
 * digits, 10, 100 or 1000 times larger.
 */
function isOcrDecimalShiftOf(read: number, value: number): boolean {
  if (!(value > 0) || !(read > value)) return false;
  const valueCents = Math.round(value * 100);
  const readCents = Math.round(read * 100);
  return [10, 100, 1000].some(factor => valueCents * factor === readCents);
}

/**
 * #65 part 3: on an OCR document, one labelled amount that is a decimal shift
 * (isOcrDecimalShiftOf) of the final value counts as that value, but only when
 * the final net + VAT = gross reconciles AND the other two labelled amounts are
 * printed and equal their final values: two printed amounts confirm the third.
 * Anything else is left as read (and keeps its conflict codes).
 */
function withOcrDecimalShiftRepaired(
  explicit: ExplicitAmountSnapshot,
  final: ExplicitAmountSnapshot,
): { explicit: ExplicitAmountSnapshot; repaired?: { field: "net" | "vat" | "gross"; read: number; value: number } } {
  const { net, vat, gross } = final;
  if (net === undefined || vat === undefined || gross === undefined ||
    !readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) return { explicit };
  const fields = ["net", "vat", "gross"] as const;
  const matches = (field: typeof fields[number]) =>
    explicit[field] !== undefined && readAmountsWithinCents(explicit[field]!, final[field]!, Math.round(AMOUNT_TRIO_TOLERANCE * 100));
  const shifted = fields.filter(field => explicit[field] !== undefined && isOcrDecimalShiftOf(explicit[field]!, final[field]!));
  if (shifted.length !== 1) return { explicit };
  const field = shifted[0]!;
  if (!fields.filter(other => other !== field).every(matches)) return { explicit };
  return { explicit: { ...explicit, [field]: final[field] }, repaired: { field, read: explicit[field]!, value: final[field]! } };
}

/** explicitAmountConflictCodes after the OCR decimal-shift repair (OCR documents only), with its extraction note. */
export function explicitAmountConflictsOf(
  explicit: ExplicitAmountSnapshot,
  final: ExplicitAmountSnapshot,
  ocr: boolean,
): { codes: string[]; notes: string[] } {
  const repair = ocr ? withOcrDecimalShiftRepaired(explicit, final) : { explicit };
  return {
    codes: explicitAmountConflictCodes(repair.explicit, final),
    notes: repair.repaired
      ? [`ocr_decimal_shift_${repair.repaired.field}_${repair.repaired.read}_read_as_${repair.repaired.value}_confirmed_by_net_vat_gross`]
      : [],
  };
}

interface GrossCandidate {
  amount: number;
  score: number;
  lineIndex: number;
}

export interface TextAmountCandidates {
  totalNet: number | undefined;
  totalVat: number | undefined;
  netMetadata: AmountProvenanceMetadata | undefined;
  vatMetadata: AmountProvenanceMetadata | undefined;
  netFromExplicitLine: boolean;
  vatFromExplicitLine: boolean;
  vatFromNextLineOnly: boolean;
  explicitGrossCandidates: GrossCandidate[];
  bestExplicitGrossCandidate: GrossCandidate | undefined;
  fallbackCandidates: ReceiptAmountCandidate[];
  componentAmounts: number[];
  netLabelAmounts: number[];
  hasExplicitVatLine: boolean;
  zeroTotalStated: boolean;
  labelledAmountOverMax: boolean;
}

function scoreReceiptAmountFallbackCandidate(candidate: ReceiptAmountCandidate): number {
  // A cardholder figure in a currency other than the document's cannot be
  // booked in that currency: it gets no label or currency bonus and ranks below
  // every ordinary candidate, so the merchant amount — the one the document
  // currency belongs to — wins (F-GROSSPICKER).
  if (candidate.cardholder_currency_mismatch) {
    return -1 - (candidate.likely_year_amount ? 10 : 0);
  }
  return (candidate.has_total_like_label ? 4 : 0) +
    (candidate.has_currency_keyword ? 2 : 0) -
    (candidate.likely_year_amount ? 10 : 0);
}

export function adjudicateTextAmounts(candidates: TextAmountCandidates, ocr: boolean): ExtractedAmountsWithMetadata {
  let {
    totalNet, totalVat, netMetadata, vatMetadata, netFromExplicitLine, vatFromExplicitLine, vatFromNextLineOnly,
    explicitGrossCandidates, bestExplicitGrossCandidate, fallbackCandidates, componentAmounts, netLabelAmounts,
    hasExplicitVatLine, zeroTotalStated, labelledAmountOverMax,
  } = candidates;
  let totalGross: number | undefined;
  let grossUnlabelled = false;
  let grossMetadata: AmountProvenanceMetadata | undefined;

  // #65 part 3: on an OCR document a total that is the labelled net + VAT with
  // its decimal point lost ("Arve summa 620" over "Tasumisele kuulub 6,20",
  // net 5,00 + VAT 1,20) gives way to the other total label that prints that
  // sum exactly. Without such a printed total the pick stays (and is held).
  const grossNotes: string[] = [];
  if (
    ocr && bestExplicitGrossCandidate && totalNet !== undefined && totalVat !== undefined &&
    netFromExplicitLine && vatFromExplicitLine && !vatFromNextLineOnly
  ) {
    const sum = roundMoney(totalNet + totalVat);
    const confirmed = explicitGrossCandidates.find(candidate => Math.abs(candidate.amount - sum) < 0.005);
    if (confirmed && isOcrDecimalShiftOf(bestExplicitGrossCandidate.amount, sum)) {
      grossNotes.push(`ocr_decimal_shift_gross_${bestExplicitGrossCandidate.amount}_set_aside_for_labelled_total_${sum}_equal_to_net_plus_vat`);
      bestExplicitGrossCandidate = confirmed;
    }
  }

  // Snapshot the explicitly labelled amounts BEFORE any reconciliation below
  // rewrites them: the final trio can be self-consistent while the document's
  // own labelled figures contradict each other (180 / 48 / 248 becomes
  // 200 / 48 / 248).
  const explicitAmounts: ExplicitAmountSnapshot = {
    net: netFromExplicitLine ? totalNet : undefined,
    vat: vatFromExplicitLine && !vatFromNextLineOnly ? totalVat : undefined,
    gross: bestExplicitGrossCandidate?.amount,
  };

  if (bestExplicitGrossCandidate) {
    totalGross = bestExplicitGrossCandidate.amount;
    grossMetadata = {
      field: "total_gross",
      value: totalGross,
      lineIndex: bestExplicitGrossCandidate.lineIndex,
      source: "label",
      rationale: "line_score",
    };
  }

  if (totalGross === undefined) {
    const fallbackCandidate = [...fallbackCandidates]
      .filter(candidate =>
        candidate.amount <= MAX_RECEIPT_FALLBACK_AMOUNT &&
        !candidate.blocked_as_reference,
      )
      .sort((a, b) =>
        scoreReceiptAmountFallbackCandidate(b) - scoreReceiptAmountFallbackCandidate(a) ||
        b.amount - a.amount,
      )[0];
    totalGross = fallbackCandidate?.amount;
    if (fallbackCandidate) {
      // G3: an unlabelled gross is evidence only when a labelled net and a
      // labelled VAT of the document itself add up to it (never derived values).
      grossUnlabelled = !(
        explicitAmounts.net !== undefined &&
        explicitAmounts.vat !== undefined &&
        readAmountsWithinCents(roundMoney(explicitAmounts.net + explicitAmounts.vat), fallbackCandidate.amount, Math.round(AMOUNT_TRIO_TOLERANCE * 100))
      );
      grossMetadata = {
        field: "total_gross",
        value: fallbackCandidate.amount,
        lineIndex: fallbackCandidate.lineIndex,
        source: "fallback",
        rationale: "fallback_largest",
      };
    }
  }

  // An explicit zero VAT is authoritative only where the document does not
  // contradict it (H11). When an explicit net AND an explicit gross are both
  // present and differ, "VAT 0.00" cannot be reconciled with them — on OCR text
  // that is most often a misread of the real VAT ("24.00" losing its digits).
  // Trusting the zero would rewrite the explicit net out of the gross below
  // (Subtotal 100 / VAT 0.00 / Total 124 -> net 124), overriding one stated
  // amount to preserve a contradicted one. Deriving instead keeps BOTH stated
  // amounts and reproduces the pre-H11 result exactly. A zero that IS
  // consistent (gross - net == 0) survives untouched, which is the finding.
  // `totalNet !== undefined` already implies the net came from an explicit
  // line: the only write to it above is in the classification loop, which sets
  // netFromExplicitLine in the same breath, and every other write happens below
  // this point. Testing netFromExplicitLine as well would be an unfalsifiable
  // condition, so it is left out.
  if (
    totalVat === 0 && vatFromExplicitLine &&
    totalGross !== undefined && totalNet !== undefined
  ) {
    const reconciledVat = roundMoney(totalGross - totalNet);
    if (Math.abs(reconciledVat) > 0.02) {
      totalVat = reconciledVat;
      vatMetadata = {
        field: "total_vat",
        value: totalVat,
        lineIndex: netMetadata?.lineIndex ?? grossMetadata?.lineIndex,
        source: "fallback",
        rationale: "derived_from_gross_net",
      };
    }
  }

  // Same rule as the layout reconciler (#5): a VAT of the wrong sign or larger
  // than the gross cannot derive a net (gross 9.99 - VAT 13.10 = net -3.11).
  // Drop it; the gross - net derivation below supplies the VAT from an
  // explicit net instead.
  if (totalGross !== undefined && totalVat !== undefined && isVatImplausibleAgainstGross(totalVat, totalGross)) {
    totalVat = undefined;
    vatMetadata = undefined;
    vatFromExplicitLine = false;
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
        lineIndex: vatMetadata?.lineIndex ?? grossMetadata?.lineIndex,
        source: "fallback",
        rationale: "derived_from_gross_vat",
      };
    }
  }

  if (totalVat === undefined && totalGross !== undefined && totalNet !== undefined) {
    totalVat = roundMoney(totalGross - totalNet);
    vatMetadata = {
      field: "total_vat",
      value: totalVat,
      lineIndex: netMetadata?.lineIndex ?? grossMetadata?.lineIndex,
      source: "fallback",
      rationale: "derived_from_gross_net",
    };
  }

  if (totalGross !== undefined && componentAmounts.length > 0) {
    const componentSum = roundMoney(componentAmounts.reduce((sum, amount) => sum + amount, 0));
    if (readAmountsWithinCents(componentSum, totalGross, 1) && !hasExplicitVatLine) {
      totalNet = totalGross;
      totalVat = 0;
      netMetadata = {
        field: "total_net",
        value: totalNet,
        lineIndex: grossMetadata?.lineIndex,
        source: "fallback",
        rationale: "component_sum",
      };
      vatMetadata = {
        field: "total_vat",
        value: totalVat,
        lineIndex: grossMetadata?.lineIndex,
        source: "fallback",
        rationale: "component_sum",
      };
      // Inferred "no VAT" from component-sum reconciliation; this is structural,
      // not an explicit OCR statement that VAT is 0.
      vatFromExplicitLine = false;
      netFromExplicitLine = false;
    }
  }

  const provenance = [netMetadata, vatMetadata, grossMetadata]
    .filter((entry): entry is AmountProvenanceMetadata => entry !== undefined);
  const { codes: explicitAmountConflicts, notes: conflictNotes } = explicitAmountConflictsOf(explicitAmounts, {
    net: totalNet,
    vat: totalVat,
    gross: totalGross,
  }, ocr);
  const notes = [...grossNotes, ...conflictNotes];

  return {
    total_net: totalNet,
    total_vat: totalVat,
    total_gross: totalGross,
    vat_explicit: totalVat !== undefined && (vatFromExplicitLine || netFromExplicitLine),
    provenance,
    ...(notes.length > 0 ? { extraction_notes: notes } : {}),
    ...(explicitAmountConflicts.length > 0 ? { explicit_amount_conflicts: explicitAmountConflicts } : {}),
    ...(netLabelAmounts.length > 0 ? { explicit_net_candidates: netLabelAmounts } : {}),
    ...(grossUnlabelled ? { gross_unlabelled: true } : {}),
    ...(labelledAmountOverMax ? { labelled_amount_over_max: true } : {}),
    ...(zeroTotalStated ? { zero_total_stated: true } : {}),
  };
}
