import type { Transaction, SaleInvoice, PurchaseInvoice } from "../../types/api.js";
import { DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION, DIRECTION_TYPE_CONFLICT_REASON, invoiceDirectionConflictText, saleCreditNoteNextAction, snapshotBankTransaction, snapshotLinkedInvoice } from "../transaction-material-snapshot.js";
import { bankPostingSideForInvoiceMatch, bankTransactionDirection, storedTypeContradictsMarker } from "../../bank-transaction-direction.js";
import { buildInvoiceIndex, getIndexedCandidates, type InvoiceIndex } from "./invoice-index.js";
import {
  matchScore,
  getInvoiceMatchEligibility,
  EXACT_INVOICE_BASE_AMOUNT,
  EXACT_FOREIGN_AMOUNT,
  foreignSettlementOf,
  isAmbiguousForeignInvoiceBase,
  isUnpaidPaymentStatus,
  sameAmountToTheCent,
  type MatchCandidate,
} from "./match-score.js";
import { transactionCurrency } from "./amount-resolution.js";
import { fxInvoiceDateProblem, fxLineDistributionAmount, planFxSettlement } from "./fx-settlement.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { journalReferenceKey } from "../../journal-reference-scan.js";
import { companyIdentityKey, normalizeCompanyName } from "../../company-name.js";
import { extractCamtDescriptionMetadata, isTrustedCamtDescriptionMetadata, legacyTruncatedCamtMarkerHint, storedBankAccountNo } from "../../camt/duplicate-identity.js";
import { normalizeIban } from "../../resolution/bank-account-resolution.js";
import { mentionsImporterMarker } from "../../ledger-markers/description-codec.js";
import { bankReferenceClipped } from "../../bank-transaction-create.js";
import { PAYROLL_OTHER_MONTH_ROUTE_EN } from "../payroll-remainder-route.js";
import { salaryPaymentEvidence } from "../salary-payment.js";
import { isStateTreasuryPayment } from "../state-treasury.js";
import { readStateTreasuryPayment, treasuryTextNamesWholeNumber, type StateTreasuryReading } from "./state-treasury-match.js";
import { mayNameLongerNumber, readPaymentText } from "./payment-text-number.js";
import { PAYMENT_TEXT_NAMES_OTHER_INVOICE, countedNamedNumbers, describeInvoiceState, describeNamedNumbers, documentReferenceOnTransaction, invoiceDirectionConflictSkip, invoiceLabel, invoiceNamedByPaymentText, isSaleCreditNoteOrUnknownType, readNamedNumbers, sameFullCounterpartyName, splitPaymentOf, withLedgerNumbers, invoiceNumbersNamedInText, namedInvoicePoolEntries, otherNamedInvoice, paymentTextHoldReason, paymentTextSplitWithoutMatch, saleInvoiceNumber, unknownNamedNumber, voidedNamedInvoiceNote, storedTypeReversesInvoice, type NamedInvoicePoolEntry } from "./document-reference.js";
import type {
  ExactConfirmClientResolution,
  ExactConfirmDescriptor,
  ExactConfirmFxDifference,
  ExactMatchProjection,
  ThirdPartyPayerReview,
  ThirdPartyPayerReviewReason,
} from "./types.js";

// ---------------------------------------------------------------------------
// Exact-match duplicate detection / policy. PURE: deterministic projection of
// the eligible high-confidence single matches. The cross-mechanism duplicate
// SCAN (api reads + wrapUntrustedOcr) lives in the executor and injects its
// results as data; the projection/partition logic here stays pure.
// ---------------------------------------------------------------------------

/**
 * The one operator instruction a third-party-payer row carries.
 *
 * `journal.clients_id` is copied from the transaction, so confirming as-is
 * files the receivable/payable leg under the payer instead of the invoice
 * client. `reassign_client_to_invoice` moves the transaction to the invoice's
 * client first; `bank_account_name` (the real payer) is never touched.
 */
export const THIRD_PARTY_PAYER_NEXT_ACTION =
  "Review the payer: ask on whose behalf the payer paid. Only after verifying this settlement and obtaining approval, run confirm_transaction <id> with distributions "
  + "[{related_table, related_id, amount}] and reassign_client_to_invoice: true (books the receipt under the "
  + "invoice's client; the bank payer name is kept). Otherwise match manually.";

export const INVOICE_CLIENT_MISSING_NEXT_ACTION =
  "The matched invoice has no client, so the receipt cannot be pinned to a client sub-ledger: set the client on "
  + "the invoice first (update_sale_invoice / update_purchase_invoice), then confirm_transaction <id> with "
  + "distributions [{related_table, related_id, amount}].";

/** Exact-match skip code: the row's bank reference is only the prefix of a longer one (Astra high B3). */
export const REFERENCE_CLIPPED = "reference_clipped";
/** Astra r2 (M3): explicit salary evidence keeps a row out of every automatic invoice match. */
export const SALARY_PAYMENT = "salary_payment";
/** Exact-match skip code: the matching sale invoice is a credit note. */
export const SALE_CREDIT_NOTE = "sale_credit_note";
/** Exact-match skip code: a state treasury payment whose text does not settle one invoice. */
export const STATE_TREASURY_REVIEW = "state_treasury_review";
/** Auto-confirm rule: a state treasury payment whose text names exactly one open invoice for the exact amount. */
export const STATE_TREASURY_INVOICE_NUMBER = "state_treasury_invoice_number";

/**
 * Why a unique exact match must NOT be auto-confirmed, or `undefined` when the
 * payer and the invoice client are reconcilable.
 *
 * A missing invoice client is checked first: it also covers a transaction with
 * no client of its own, where there is simply nothing to file the receipt under.
 */
export function thirdPartyPayerReviewReason(
  transactionClientsId: number | null,
  invoiceClientsId: number | null,
): ThirdPartyPayerReviewReason | undefined {
  if (invoiceClientsId == null) return "invoice_client_missing";
  if (transactionClientsId != null && transactionClientsId !== invoiceClientsId) return "third_party_payer";
  return undefined;
}

/** auto_confirm_exact_matches' default min_confidence. */
export const EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE = 90;

/**
 * The statement direction of a row whose CAMT marker passes its checksum
 * (`isTrustedCamtDescriptionMetadata`), else `undefined`. The marker's shape
 * alone (what `bankTransactionDirection` reads) is not proof: flipping
 * `dir=DBIT` to `dir=CRDT` breaks the `sig` but keeps the shape. A Wise
 * `[source_direction=…]` marker carries no checksum at all, so it never counts
 * as proven here.
 */
export function verifiedCamtDirection(tx: Transaction): "incoming" | "outgoing" | undefined {
  const metadata = extractCamtDescriptionMetadata(tx.description);
  if (metadata.source_direction === undefined || !isTrustedCamtDescriptionMetadata(tx, metadata)) return undefined;
  const direction = metadata.source_direction === "CRDT" ? "incoming" : "outgoing";
  return bankTransactionDirection(tx) === direction ? direction : undefined;
}

/**
 * Whether the row's direction is proven to fit the invoice kind. For a sale invoice a stored `D` on a row
 * with no importer marker text at all also counts: such a row is money in. It never opens a purchase
 * invoice, and a marker that is present must prove the direction itself.
 */
function hasProvenDirectionFor(tx: Transaction, type: MatchCandidate["type"]): boolean {
  if (type === "sale_invoice" && tx.type === "D" && !mentionsImporterMarker(tx.description)) return true;
  return verifiedCamtDirection(tx) === (type === "sale_invoice" ? "incoming" : "outgoing");
}

/** A signed CAMT marker (it carries a `sig`) whose checksum does not verify. */
function camtMarkerFailsChecksum(tx: Transaction): boolean {
  const metadata = extractCamtDescriptionMetadata(tx.description);
  return metadata.entry_sig !== undefined && !isTrustedCamtDescriptionMetadata(tx, metadata);
}

/** `reason`, followed by why the marker cannot verify when the row has the legacy truncated shape. */
function withLegacyTruncationHint(tx: Transaction, reason: string): string {
  const hint = legacyTruncatedCamtMarkerHint(tx);
  return hint ? `${reason} ${hint}` : reason;
}

/** An explicitly stated ISO currency code, else `undefined` (missing, null, blank or malformed). */
function explicitCurrency(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

/**
 * Why a single exact match lacks the currency evidence an automatic confirm
 * needs, or `undefined` when it has it. The scorer compares bare numbers, so
 * a row with no currency, or a USD row without a base amount, nominally equals
 * a EUR invoice and scores `exact_amount`. Admitted only:
 * - both currencies explicit and equal, cents-exact (`exact_amount`);
 * - an explicit EUR row vs a foreign invoice's structured EUR base (Tier A,
 *   `exact_invoice_base_amount`);
 * - a foreign row whose finite `base_amount` equals a EUR invoice to the cent;
 * - an explicit EUR row whose reviewed foreign amount equals a foreign
 *   invoice's gross in that currency (`exact_foreign_amount`).
 */
function currencyEvidenceGap(tx: Transaction, inv: SaleInvoice | PurchaseInvoice | undefined, reasons: readonly string[]): string | undefined {
  const txCurrency = explicitCurrency(tx.cl_currencies_id);
  if (txCurrency === undefined) return "the transaction carries no explicit currency";
  const invoiceCurrency = explicitCurrency(inv?.cl_currencies_id);
  if (invoiceCurrency === undefined) return "the invoice carries no explicit currency";
  if (txCurrency === invoiceCurrency) {
    return reasons.includes("exact_amount") ? undefined : `${txCurrency} amounts are not cents-exact`;
  }
  if (reasons.includes(EXACT_INVOICE_BASE_AMOUNT)) return undefined;
  // An explicit EUR row whose reviewed foreign amount equals the invoice gross
  // in the invoice's currency; the EUR difference is booked as an FX line.
  if (reasons.includes(EXACT_FOREIGN_AMOUNT)) return undefined;
  const baseMatchesEurInvoice = invoiceCurrency === "EUR" &&
    typeof tx.base_amount === "number" && Number.isFinite(tx.base_amount) &&
    sameAmountToTheCent(tx.base_amount, inv?.gross_price ?? Number.NaN);
  return baseMatchesEurInvoice
    ? undefined
    : `a ${txCurrency} transaction without an equal EUR base amount against a ${invoiceCurrency} invoice`;
}

/**
 * The ref-number rule: a payment carrying an invoice's structured reference
 * number at the exact EUR amount scores only 80 (exact_amount + ref_number) and
 * reaches the default 90 only with a matching clients_id, which live CAMT/Wise
 * rows rarely carry. It is admitted at thresholds up to the default only when
 * every piece of evidence is present:
 * - an explicit EUR row (a missing currency is not proof; no differing base)
 *   vs EUR invoice, cents-exact (`exact_amount`, never Tier A or a
 *   cross-currency reason);
 * - a proven direction matching the invoice kind (`hasProvenDirectionFor`):
 *   a checksum-verified CAMT marker, or for a sale invoice a stored `D` on a
 *   row without any marker; a Wise-only or tampered row never qualifies;
 * - the reference names exactly one open invoice of either kind;
 * - the invoice is CONFIRMED and unpaid ("", null, NOT_PAID).
 * The caller still requires a single candidate, consumes the invoice key and
 * applies the third-party-payer partition. A match that fails ONLY because the
 * row's CAMT marker checksum does not verify is reported to
 * `unverifiedMarkerMatches`, so the owner is told why it was not admitted.
 */
function isRefNumberExactMatch(
  tx: Transaction,
  inv: SaleInvoice | PurchaseInvoice,
  type: MatchCandidate["type"],
  reasons: readonly string[],
  saleIndex: InvoiceIndex<SaleInvoice>,
  purchaseIndex: InvoiceIndex<PurchaseInvoice>,
  unverifiedMarkerMatches?: string[],
): boolean {
  if (!reasons.includes("exact_amount") || !reasons.includes("ref_number")) return false;
  if (explicitCurrency(tx.cl_currencies_id) !== "EUR" || explicitCurrency(inv.cl_currencies_id) !== "EUR") return false;
  if (tx.base_amount != null && !sameAmountToTheCent(tx.base_amount, tx.amount)) return false;
  if (inv.status !== "CONFIRMED" || !isUnpaidPaymentStatus(inv.payment_status)) return false;
  const ref = tx.ref_number ?? "";
  if ((saleIndex.byRef.get(ref)?.length ?? 0) + (purchaseIndex.byRef.get(ref)?.length ?? 0) !== 1) return false;
  if (!hasProvenDirectionFor(tx, type)) {
    if (camtMarkerFailsChecksum(tx)) unverifiedMarkerMatches?.push(`${type} #${inv.id}`);
    return false;
  }
  return true;
}

/**
 * The document-reference rule (`document_reference_exact`): a payment whose
 * visible text names exactly one open purchase invoice by a strong document
 * reference (its number, or a canonical order / cart number line in its notes)
 * selects that invoice, and is admitted at thresholds up to the default even
 * though its score stays lower (Lux live 2026-10: exact_amount 40 + name 10 =
 * 50, two same-amount invoices). Only the visible text is searched: the CAMT
 * marker's technical fields (`br=`, `instr=`) are not payment text.
 *
 * Within the rule's scope a referenced invoice is terminal: when it is not
 * eligible, or another invoice competes, the row goes to review and is never
 * matched to a different invoice. The rule supplies selection authority only;
 * the confidence stays the score, and the payer, currency, direction,
 * duplicate and consumed-invoice gates still apply.
 */
function documentReferenceHits(
  tx: Transaction,
  openPurchases: readonly PurchaseInvoice[],
): Array<{ inv: PurchaseInvoice; matchedReference: string }> {
  // A voided or deleted invoice never holds a payment (owner decision 2026-11-29); paid and draft ones still compete.
  return openPurchases
    .filter(inv => !isInvalidatedPurchaseInvoice(inv))
    .map(inv => ({ inv, matchedReference: documentReferenceOnTransaction(tx.description, inv) }))
    .filter((hit): hit is { inv: PurchaseInvoice; matchedReference: string } => hit.matchedReference !== undefined)
    .sort((a, b) => a.inv.id! - b.inv.id!);
}

/** Why the referenced invoice cannot be confirmed by the document rule, or `undefined` when it can. */
function documentReferenceRuleGap(tx: Transaction, inv: PurchaseInvoice, consumedInvoiceKeys: ReadonlySet<string>): string | undefined {
  if (consumedInvoiceKeys.has(`purchase:${inv.id!}`)) return "it is already matched to another payment in this plan";
  if (inv.status !== "CONFIRMED") return "the invoice is not confirmed";
  if (!isUnpaidPaymentStatus(inv.payment_status)) return `its payment status is ${String(inv.payment_status)}`;
  if (explicitCurrency(tx.cl_currencies_id) !== "EUR" || explicitCurrency(inv.cl_currencies_id) !== "EUR") {
    return "the payment and the invoice are not both explicitly EUR";
  }
  if (tx.base_amount != null && !sameAmountToTheCent(tx.base_amount, tx.amount)) return "the payment carries a differing base amount";
  if (!sameAmountToTheCent(tx.amount, inv.gross_price ?? Number.NaN)) return "the payment amount is not the invoice total to the cent";
  if (!hasProvenDirectionFor(tx, "purchase_invoice")) return "the payment has no checksum-verified outgoing CAMT direction";
  return undefined;
}

/** The row's payee is the invoice's supplier: the same client id, or the same full name once normalised. */
function fxPayeeMatches(tx: Transaction, inv: PurchaseInvoice): boolean {
  const payee = normalizeCompanyName(tx.bank_account_name ?? "");
  return (tx.clients_id != null && tx.clients_id === inv.clients_id) || (payee !== "" && payee === normalizeCompanyName(inv.client_name ?? ""));
}

/**
 * Every not-yet-paid invoice carrying the row's structured reference, drafts
 * included; paid and voided ones do not count (a stale reference of a paid
 * invoice stays the owner's text-number rule).
 */
function unpaidReferenceTargets(
  tx: Transaction, sales: readonly SaleInvoice[], purchases: readonly PurchaseInvoice[],
): Array<{ type: MatchCandidate["type"]; inv: SaleInvoice | PurchaseInvoice; number: string }> {
  const ref = tx.ref_number?.trim();
  if (!ref) return [];
  const unpaidWithRef = (inv: SaleInvoice | PurchaseInvoice) =>
    !isInvalidatedPurchaseInvoice(inv) && inv.payment_status !== "PAID" && inv.bank_ref_number?.trim() === ref;
  return [
    ...sales.filter(unpaidWithRef).map(inv => ({ type: "sale_invoice" as const, inv, number: saleInvoiceNumber(inv) })),
    ...purchases.filter(unpaidWithRef).map(inv => ({ type: "purchase_invoice" as const, inv, number: inv.number ?? "" })),
  ];
}

/**
 * Why the row's payee is positively not the invoice's party, or `undefined`.
 * The same client id, the purchase invoice's own account, or the party's name
 * (legal-form-aware when both names carry one, else normalised) settles it: a
 * supplier often has accounts in several banks and the invoice stores one. Otherwise a known counterparty IBAN differing from
 * the purchase invoice's account, or two registered names (with legal form)
 * that differ, contradict. A missing IBAN, account or legal-form name is no
 * contradiction.
 */
function payeeContradiction(tx: Transaction, type: MatchCandidate["type"], inv: SaleInvoice | PurchaseInvoice): string | undefined {
  if (tx.clients_id != null && tx.clients_id === inv.clients_id) return undefined;
  const payeeIban = normalizeIban(storedBankAccountNo(tx));
  // A sale invoice's account is the company's own, never the payer's.
  const invoiceIban = type === "purchase_invoice" ? normalizeIban((inv as PurchaseInvoice).bank_account_no) : undefined;
  if (payeeIban !== undefined && payeeIban === invoiceIban) return undefined;
  const payeeKey = companyIdentityKey(tx.bank_account_name);
  const clientKey = companyIdentityKey(inv.client_name);
  // Two legal forms must agree ("Alfa AS" is not "Alfa OÜ"); a name lacking one compares normalised.
  const bothRegistered = payeeKey !== "" && clientKey !== "";
  const payeeName = normalizeCompanyName(tx.bank_account_name ?? "");
  const sameName = bothRegistered ? payeeKey === clientKey : payeeName !== "" && payeeName === normalizeCompanyName(inv.client_name ?? "");
  if (sameName) return undefined;
  if (payeeIban !== undefined && invoiceIban !== undefined) return "the payee's bank account and name are not the invoice's";
  return bothRegistered ? "the payee's registered name is not the invoice's client" : undefined;
}

/**
 * Live invoices, paid and draft ones too, whose longer number the text may name instead of the matched one: "Arve 1024 2"
 * is 1024/2 as well as 1024. Another supplier's invoice does not count when the payee is known to be the matched one's;
 * the state treasury is paid for other bodies, so there the payee settles nothing.
 */
function longerNumberInvoices(
  tx: Transaction, match: MatchCandidate, namedNumbers: ReadonlySet<string>, pool: readonly NamedInvoicePoolEntry[], treasury: boolean,
): NamedInvoicePoolEntry[] {
  const number = match.matched_document_reference ?? (namedNumbers.has(journalReferenceKey(match.number)) ? match.number : undefined);
  if (!number) return [];
  const read = readPaymentText(tx);
  const knownPayee = !treasury && match.type === "purchase_invoice" && match.clients_id != null
    && (tx.clients_id != null ? tx.clients_id === match.clients_id : sameFullCounterpartyName(tx.bank_account_name, match.client_name));
  return pool.filter(inv => inv.type === match.type && inv.id !== match.id && !isInvalidatedPurchaseInvoice(inv)
    && !(knownPayee && inv.clients_id != null && inv.clients_id !== match.clients_id)
    && mayNameLongerNumber(read, number, inv.number)).sort((a, b) => a.id - b.id);
}

/** The candidate a guarded rule selected; the confidence stays the score. */
function ruleCandidate(
  tx: Transaction, type: MatchCandidate["type"], inv: SaleInvoice | PurchaseInvoice, number: string, rule: NonNullable<MatchCandidate["auto_confirm_rule"]>,
): MatchCandidate {
  const { confidence, reasons } = matchScore(tx, inv, tx.amount);
  return {
    type, id: inv.id!, number,
    client_name: inv.client_name ?? "", clients_id: inv.clients_id,
    gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
    partially_paid_warning: false, confidence, match_reasons: reasons,
    auto_confirm_rule: rule, matched_document_reference: number,
  };
}

/**
 * The invoice a state treasury payment settles, or why it stays in review. A hold does not block the other rules when
 * the treasury has an unpaid invoice of its own for the same amount: that one is matched like any other client's. A
 * text that may have lost its end blocks them always.
 */
function stateTreasuryReading(
  tx: Transaction, sales: readonly SaleInvoice[], purchases: readonly PurchaseInvoice[],
  pending: readonly Transaction[], consumedInvoiceKeys: ReadonlySet<string>,
): StateTreasuryReading {
  const isOwnUnpaid = (inv: SaleInvoice | PurchaseInvoice) => tx.clients_id != null && inv.clients_id === tx.clients_id
    && !isInvalidatedPurchaseInvoice(inv) && inv.payment_status !== "PAID" && sameAmountToTheCent(tx.amount, inv.gross_price ?? Number.NaN);
  const blocks = !(sales.some(isOwnUnpaid) || purchases.some(isOwnUnpaid));
  const reading = readStateTreasuryPayment(tx, sales, purchases, pending);
  if (reading.kind === "hold") return { ...reading, blocks: reading.endMayBeLost || (reading.blocks && blocks) };
  const { type, inv, number } = reading;
  const hold = (reason: string): StateTreasuryReading => ({ kind: "hold", blocks, endMayBeLost: false, reason: `the payment text names ${invoiceLabel(type, inv.id!, number)}, but ${reason}` });
  if (consumedInvoiceKeys.has(`${type === "sale_invoice" ? "sale" : "purchase"}:${inv.id!}`)) return hold("that invoice is already matched to another payment in this plan");
  // Owner rule 2026-11-29: a reference that still identifies another unpaid invoice leaves the choice to the owner.
  const referenced = unpaidReferenceTargets(tx, sales, purchases).filter(other => other.type !== type || other.inv.id !== inv.id);
  if (referenced.length > 0) {
    return hold(`the bank reference identifies ${referenced.map(other => invoiceLabel(other.type, other.inv.id!, other.number)).join(", ")}, not paid yet; ask which invoice this payment settles`);
  }
  if (!hasProvenDirectionFor(tx, type)) return hold("the payment has no verified direction; check it on the bank statement and confirm it by hand");
  return reading;
}

function ambiguousInvoiceCandidatesReason(candidates: ReadonlyArray<{ type: MatchCandidate["type"]; id: number }>): string {
  const named = [...new Map(candidates.map(c => [`${c.type} #${c.id}`, c])).values()]
    .sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id)
    .map(c => `${c.type} #${c.id}`);
  return `ambiguous_invoice_candidates: ${named.join(", ")} match this payment; review the references before confirming.`;
}

export function collectExactMatchCandidates(
  tx: Transaction,
  saleIndex: InvoiceIndex<SaleInvoice>,
  purchaseIndex: InvoiceIndex<PurchaseInvoice>,
  threshold: number,
  consumedInvoiceKeys: Set<string>,
  unverifiedMarkerMatches?: string[],
  /**
   * Receives the invoices that reached the threshold only through an
   * owner-reviewed foreign amount (`exact_foreign_amount`). They are never
   * admitted by score: the guarded foreign_amount_exact rule (date window,
   * rival payments, draft competitors, min_confidence opt-out) decides them.
   */
  foreignAmountMatches?: Array<{ type: MatchCandidate["type"]; id: number }>,
): MatchCandidate[] {
  const candidates: MatchCandidate[] = [];
  const { allowSaleInvoices, allowPurchaseInvoices } = getInvoiceMatchEligibility(tx);
  // An explicit min_confidence above the default opts out of the rule.
  const refRuleApplies = threshold <= EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;

  if (allowSaleInvoices) {
    for (const inv of getIndexedCandidates(saleIndex, tx.ref_number, tx.amount, tx.base_amount)) {
      if (inv.payment_status === "PARTIALLY_PAID") continue;
      if (consumedInvoiceKeys.has(`sale:${inv.id!}`)) continue;
      const { confidence, reasons } = matchScore(tx, inv, tx.amount);
      const byRule = confidence < threshold && refRuleApplies &&
        isRefNumberExactMatch(tx, inv, "sale_invoice", reasons, saleIndex, purchaseIndex, unverifiedMarkerMatches);
      if (reasons.includes(EXACT_FOREIGN_AMOUNT)) {
        if (confidence >= threshold || byRule) foreignAmountMatches?.push({ type: "sale_invoice", id: inv.id! });
        continue;
      }
      if (confidence >= threshold || byRule) {
        candidates.push({
          type: "sale_invoice", id: inv.id!, number: saleInvoiceNumber(inv),
          client_name: inv.client_name ?? "", clients_id: inv.clients_id,
          gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
          partially_paid_warning: false, confidence, match_reasons: reasons,
          ...(byRule ? { auto_confirm_rule: "ref_number_exact" as const } : {}),
        });
      }
    }
  }
  if (allowPurchaseInvoices) {
    for (const inv of getIndexedCandidates(purchaseIndex, tx.ref_number, tx.amount, tx.base_amount)) {
      if (inv.payment_status === "PARTIALLY_PAID") continue;
      if (consumedInvoiceKeys.has(`purchase:${inv.id!}`)) continue;
      const { confidence, reasons } = matchScore(tx, inv, tx.amount);
      const byRule = confidence < threshold && refRuleApplies &&
        isRefNumberExactMatch(tx, inv, "purchase_invoice", reasons, saleIndex, purchaseIndex, unverifiedMarkerMatches);
      if (reasons.includes(EXACT_FOREIGN_AMOUNT)) {
        if (confidence >= threshold || byRule) foreignAmountMatches?.push({ type: "purchase_invoice", id: inv.id! });
        continue;
      }
      if (confidence >= threshold || byRule) {
        candidates.push({
          type: "purchase_invoice", id: inv.id!, number: inv.number ?? "",
          client_name: inv.client_name ?? "", clients_id: inv.clients_id,
          gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
          partially_paid_warning: false, confidence, match_reasons: reasons,
          ...(byRule ? { auto_confirm_rule: "ref_number_exact" as const } : {}),
        });
      }
    }
  }
  return candidates;
}

export function computeExactMatchProjection(
  unconfirmed: Transaction[],
  openSales: SaleInvoice[],
  openPurchases: PurchaseInvoice[],
  threshold: number,
  /**
   * Every purchase invoice (paid, draft and invalidated included) the document rule
   * searches for references. A paid or draft invoice carrying the same
   * reference must not be filtered out before the search, or an unrelated
   * open invoice would look like the only one named. Defaults to `openPurchases`.
   */
  referencePurchases: readonly PurchaseInvoice[] = openPurchases,
  referenceSales: readonly SaleInvoice[] = openSales,
  /**
   * The FX account an exchange-difference line posts to (name-resolved like
   * reconcile_currency_rounding), with the reason it cannot take the line, if
   * any. Without it a payment that needs an FX line is held for review.
   */
  fxAccount?: { accountsId: number; problem?: string },
  /** Clients that carry the state treasury's registry code (`stateTreasuryClientIds`). */
  treasuryClientIds: ReadonlySet<number> = new Set(),
): ExactMatchProjection {
  const saleIndex = buildInvoiceIndex(openSales);
  const purchaseIndex = buildInvoiceIndex(openPurchases);
  const confirms: ExactConfirmDescriptor[] = [];
  const skipped: Array<{ transaction_id?: number; reason: string }> = [];
  const paymentTextNotes: Array<{ transaction_id: number; message: string }> = [];
  const thirdPartyPayerReviews: ThirdPartyPayerReview[] = [];
  const consumedInvoiceKeys = new Set<string>();
  const salesById = new Map(openSales.map(inv => [inv.id, inv]));
  const creditNoteIds = new Set(openSales.filter(isSaleCreditNoteOrUnknownType).map(inv => inv.id!));
  const purchasesById = new Map(openPurchases.map(inv => [inv.id, inv]));

  // A higher threshold disables rule-based admission. Contradictions still require review.
  const documentRuleApplies = threshold <= EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  // The payment may name an invoice outside the open set, such as one already paid.
  const namedInvoicePool = [
    ...referenceSales.filter(inv => !isInvalidatedPurchaseInvoice(inv)).map(inv => ({ type: "sale_invoice" as const, id: inv.id!, number: saleInvoiceNumber(inv), clients_id: inv.clients_id })),
    ...referencePurchases.filter(inv => !isInvalidatedPurchaseInvoice(inv)).map(inv => ({ type: "purchase_invoice" as const, id: inv.id!, number: inv.number ?? "", clients_id: inv.clients_id })),
  ];
  // The same invoices with status and amount (voided ones too), for what the owner is shown about a named number.
  const readingPool = namedInvoicePoolEntries(referenceSales, referencePurchases);

  for (const tx of unconfirmed) {
    // A row with explicit salary evidence (the owner's Wise "salary" answer, payroll wording in its text or
    // reference) is linked to the payroll calculation, never settled against an invoice automatically: skipped
    // before any invoice key is consumed. An amount-only coincidence with open payroll stays eligible.
    if (bankTransactionDirection(tx) !== "incoming" && salaryPaymentEvidence(tx).explicitSalary) {
      skipped.push({
        transaction_id: tx.id,
        reason: `${SALARY_PAYMENT}: this row carries salary evidence (the owner's answer or payroll wording), so it is not matched to an invoice automatically. ` +
          "Keep the draft; it is booked through the payroll calculation in e-arveldaja, which the API cannot reach. Either the owner links this bank payment " +
          "to the payroll calculation (Personal → Väljamaksete arvestus, open the calculation; a linked payment shows under „Tasumised”), or, when the salary " +
          "went another way (e.g. through Wise to the owner's own account), the row is confirmed to 1360 (aruandev isik) and the owner presses " +
          "„Tühista väljamakse kanded” on the calculation, ticks „Märgi makstuks” with the paying account and date, and re-confirms. " +
          PAYROLL_OTHER_MONTH_ROUTE_EN + " " +
          "Never confirm it to the payroll liability. Only after the owner says it is not salary, confirm the right invoice individually.",
      });
      continue;
    }
    if (storedTypeContradictsMarker(tx)) {
      skipped.push({ transaction_id: tx.id, reason: `${DIRECTION_TYPE_CONFLICT}: ${DIRECTION_TYPE_CONFLICT_REASON}. ${DIRECTION_TYPE_CONFLICT_NEXT_ACTION}` });
      continue;
    }
    const eligibility = getInvoiceMatchEligibility(tx);
    const payment = splitPaymentOf(tx);
    // Labelled numbers, plus a period- or amount-shaped one that is a live invoice's number.
    const namedNumbers = withLedgerNumbers(invoiceNumbersNamedInText(tx.description), readingPool);
    const splitWithoutMatch = () => paymentTextSplitWithoutMatch(tx, payment, namedNumbers, readingPool,
      { sale: eligibility.allowSaleInvoices, purchase: eligibility.allowPurchaseInvoices }, consumedInvoiceKeys);
    // The state treasury pays and is paid for other state bodies: its payment settles the one invoice its text names.
    const treasuryRead = isStateTreasuryPayment(tx, treasuryClientIds)
      ? stateTreasuryReading(tx, referenceSales, referencePurchases, unconfirmed, consumedInvoiceKeys) : undefined;
    const treasury = documentRuleApplies || (treasuryRead?.kind === "hold" && treasuryRead.endMayBeLost) ? treasuryRead : undefined;
    const treasuryHold = treasury?.kind === "hold"
      ? { transaction_id: tx.id, reason: `${STATE_TREASURY_REVIEW}: this is a payment of the state treasury (Rahandusministeerium), but ${treasury.reason}. Nothing is confirmed automatically.` }
      : undefined;
    if (treasury?.kind === "hold" && treasury.blocks) {
      skipped.push(treasuryHold!);
      continue;
    }
    const treasuryInvoice = treasury?.kind === "invoice" ? treasury : undefined;
    // Raw hits before any score or consumed-key filtering, so a filtered
    // competitor cannot manufacture uniqueness.
    const documentHits = eligibility.allowPurchaseInvoices && treasuryInvoice === undefined
      ? documentReferenceHits(tx, referencePurchases)
      : [];
    if (documentHits.length > 1) {
      // Several named invoices: a split when they add up to the payment, else the ambiguity with what each one is.
      const clients = new Set(documentHits.map(hit => hit.inv.clients_id));
      const readings = clients.size === 1 && namedNumbers.size > 0
        ? ` The payment text names ${describeNamedNumbers(readNamedNumbers(namedNumbers, documentHits[0]!.inv.clients_id, "purchase_invoice", readingPool))}.`
        : "";
      skipped.push({
        transaction_id: tx.id,
        reason: splitWithoutMatch()
          ?? `${ambiguousInvoiceCandidatesReason(documentHits.map(hit => ({ type: "purchase_invoice" as const, id: hit.inv.id! })))}${readings}`,
      });
      continue;
    }
    const unverifiedMarkerMatches: string[] = [];
    const foreignAmountMatches: Array<{ type: MatchCandidate["type"]; id: number }> = [];
    let candidates = treasuryInvoice !== undefined
      ? [ruleCandidate(tx, treasuryInvoice.type, treasuryInvoice.inv, treasuryInvoice.number, STATE_TREASURY_INVOICE_NUMBER)]
      : collectExactMatchCandidates(tx, saleIndex, purchaseIndex, threshold, consumedInvoiceKeys, unverifiedMarkerMatches, foreignAmountMatches);
    if (candidates.length === 0 && unverifiedMarkerMatches.length > 0) {
      // A stored "C" is refused on a sale invoice by the confirm too: name the exit that works.
      const conflict = tx.type === "C" && unverifiedMarkerMatches.some(match => match.startsWith("sale_invoice")) ? invoiceDirectionConflictText("sale_invoice") : undefined;
      skipped.push({
        transaction_id: tx.id,
        reason: withLegacyTruncationHint(tx, `direction_unproven: CAMT marker checksum does not verify; ${unverifiedMarkerMatches.join(", ")} would match by reference number and exact amount`
          + (conflict ? `, but ${conflict.reason}. ${conflict.nextAction}` : "; confirm manually.")),
      });
      continue;
    }
    if (candidates.length > 1 && isAmbiguousForeignInvoiceBase(candidates.map(c => ({ confidence: c.confidence, reasons: c.match_reasons })))) {
      skipped.push({
        transaction_id: tx.id,
        reason: `ambiguous_foreign_invoice_base: ${candidates.map(c => `${c.type} #${c.id}`).join(", ")} compete on a foreign-currency invoice base amount; match manually.`,
      });
      continue;
    }
    const documentHit = documentHits[0];
    if (documentHit !== undefined) {
      const { inv, matchedReference } = documentHit;
      // A structured payment reference naming another invoice contradicts the text:
      // an open one, or any other not-yet-paid one, drafts included (Astra B4).
      const refTargets = tx.ref_number
        ? [...new Map([
            ...(saleIndex.byRef.get(tx.ref_number) ?? []).map(other => ({ type: "sale_invoice" as const, id: other.id! })),
            ...(purchaseIndex.byRef.get(tx.ref_number) ?? []).map(other => ({ type: "purchase_invoice" as const, id: other.id! })),
            ...unpaidReferenceTargets(tx, referenceSales, referencePurchases).map(other => ({ type: other.type, id: other.inv.id! })),
          ].map(target => [`${target.type}:${target.id}`, target])).values()]
        : [];
      if (refTargets.some(target => target.type !== "purchase_invoice" || target.id !== inv.id)) {
        skipped.push({
          transaction_id: tx.id,
          reason: ambiguousInvoiceCandidatesReason([{ type: "purchase_invoice", id: inv.id! }, ...refTargets]),
        });
        continue;
      }
      const scored = candidates.find(c => c.type === "purchase_invoice" && c.id === inv.id);
      const gap = documentReferenceRuleGap(tx, inv, consumedInvoiceKeys);
      // Above the default threshold only a ref_number match reaches the score (amount + client is 55), so a
      // different invoice qualifying there is already in refTargets above: it can never replace the named one.
      if (gap === undefined && documentRuleApplies) {
        // Needed for admission (below the threshold) or to choose among
        // contenders (counted before consumed-key filtering, so the outcome
        // does not depend on row order); a sole score-qualified match stays.
        const contenders = collectExactMatchCandidates(tx, saleIndex, purchaseIndex, threshold, new Set());
        if (scored === undefined || contenders.length > 1) {
          const { confidence, reasons } = matchScore(tx, inv, tx.amount);
          candidates = [{
            type: "purchase_invoice", id: inv.id!, number: inv.number ?? "",
            client_name: inv.client_name ?? "", clients_id: inv.clients_id,
            gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
            partially_paid_warning: false, confidence, match_reasons: reasons,
            auto_confirm_rule: "document_reference_exact", matched_document_reference: matchedReference,
          }];
        }
      } else if (gap !== undefined && (scored === undefined || candidates.length > 1)) {
        // The named invoice cannot be confirmed here: never redirect the row
        // to another invoice. (A sole score-qualified match of the named
        // invoice continues through the usual gates below.)
        skipped.push({
          transaction_id: tx.id,
          reason: `document_reference_review: purchase_invoice #${inv.id} is named in the payment text but ${gap}; no other invoice is matched in its place. Review it before confirming.`,
        });
        continue;
      }
    }
    if (candidates.length === 0 && documentRuleApplies) {
      // The text names one open invoice of the payee by its number, for the exact amount: it settles that invoice
      // even when the bank reference is stale (a reused reference of an already-paid invoice), owner decision
      // 2026-11-29. A reference that still identifies another unpaid invoice leaves the choice to the owner.
      const named = invoiceNamedByPaymentText(tx, payment, namedNumbers, readingPool,
        { sale: eligibility.allowSaleInvoices, purchase: eligibility.allowPurchaseInvoices }, consumedInvoiceKeys);
      const inv = named === undefined ? undefined : named.type === "sale_invoice" ? salesById.get(named.id) : purchasesById.get(named.id);
      if (named !== undefined && inv !== undefined && inv.status === "CONFIRMED" && isUnpaidPaymentStatus(inv.payment_status)
        && explicitCurrency(inv.cl_currencies_id) === "EUR" && hasProvenDirectionFor(tx, named.type)) {
        const referenced = unpaidReferenceTargets(tx, referenceSales, referencePurchases)
          .filter(other => other.type !== named.type || other.inv.id !== named.id);
        const label = invoiceLabel(named.type, named.id, named.number);
        if (referenced.length > 0) {
          skipped.push({
            transaction_id: tx.id,
            reason: `${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: the payment text names ${label}, open, ${(inv.gross_price ?? 0).toFixed(2)} EUR, `
              + `but the bank reference identifies ${referenced.map(other => invoiceLabel(other.type, other.inv.id!, other.number)).join(", ")}, not paid yet. `
              + `Ask which invoice this payment settles; nothing is confirmed until then.`,
          });
          continue;
        }
        const { confidence, reasons } = matchScore(tx, inv, tx.amount);
        candidates = [{
          type: named.type, id: named.id, number: named.number,
          client_name: inv.client_name ?? "", clients_id: inv.clients_id,
          gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
          partially_paid_warning: false, confidence, match_reasons: reasons,
          auto_confirm_rule: "payment_text_invoice_number", matched_document_reference: named.number,
        }];
      }
    }
    if (candidates.length === 0 && documentRuleApplies && eligibility.allowPurchaseInvoices && foreignSettlementOf(tx) !== undefined) {
      // The row's owner-reviewed foreign amount and currency equal one invoice
      // of the payee (client id or the same full name) to the cent: the payment
      // settles that invoice in full. Competitors are every not-paid,
      // not-voided invoice of the payee with that foreign gross, drafts
      // included; a PARTIALLY_PAID one cannot take a full foreign payment
      // without being overpaid, so it does not compete.
      const hits = referencePurchases.filter(inv => !isInvalidatedPurchaseInvoice(inv)
        && inv.payment_status !== "PAID" && inv.payment_status !== "PARTIALLY_PAID"
        && fxPayeeMatches(tx, inv) && planFxSettlement(tx, inv) !== undefined);
      if (hits.length > 1) {
        skipped.push({ transaction_id: tx.id, reason: ambiguousInvoiceCandidatesReason(hits.map(inv => ({ type: "purchase_invoice" as const, id: inv.id! }))) });
        continue;
      }
      const hit = hits[0];
      if (hit !== undefined) {
        // Another pending row of the payee paying the same foreign amount to
        // the same invoice: hold every such row. Counted over all pending rows
        // before any is consumed, so each of them is held whatever their order.
        const rivals = unconfirmed.filter(other => other !== tx && fxPayeeMatches(other, hit) && planFxSettlement(other, hit) !== undefined);
        const inv = purchasesById.get(hit.id) ?? hit;
        const plan = planFxSettlement(tx, inv);
        const hold = rivals.length > 0
          ? `transactions ${[tx, ...rivals].map(row => row.id).sort((a, b) => (a ?? 0) - (b ?? 0)).join(", ")} carry the same foreign amount for it; decide which payment settles it`
          : plan?.kind === "hold" ? plan.reason
          : fxInvoiceDateProblem(inv.create_date, tx.date);
        if (hold !== undefined) {
          skipped.push({ transaction_id: tx.id, reason: `fx_difference_review: purchase_invoice #${inv.id} matches the payment's foreign amount, but ${hold}` });
          continue;
        }
        if (!consumedInvoiceKeys.has(`purchase:${inv.id!}`)) {
          const { confidence, reasons } = matchScore(tx, inv, tx.amount);
          candidates = [{
            type: "purchase_invoice", id: inv.id!, number: inv.number ?? "",
            client_name: inv.client_name ?? "", clients_id: inv.clients_id,
            gross_price: inv.gross_price ?? 0, payment_status: inv.payment_status ?? "NOT_PAID",
            partially_paid_warning: false, confidence, match_reasons: reasons,
            auto_confirm_rule: "foreign_amount_exact",
          }];
        }
      }
    }
    // An invoice that qualified only by its foreign amount still competes with
    // a candidate admitted otherwise: fail closed rather than pick one.
    const foreignCompetitors = candidates.length > 0
      ? foreignAmountMatches.filter(other => !candidates.some(c => c.type === other.type && c.id === other.id))
      : [];
    if (candidates.length > 1 || foreignCompetitors.length > 0) {
      skipped.push({ transaction_id: tx.id, reason: ambiguousInvoiceCandidatesReason([...candidates, ...foreignCompetitors]) });
      continue;
    }
    if (candidates.length === 0 && namedNumbers.size > 1) {
      // No single invoice matches, but the text may list invoices that together make up the payment: propose that
      // split for the owner to approve. Never confirmed here.
      const splitReason = splitWithoutMatch();
      if (splitReason !== undefined) skipped.push({ transaction_id: tx.id, reason: splitReason });
      else if (treasuryHold !== undefined) skipped.push(treasuryHold);
      continue;
    }
    // A credit note keeps competing above, so it never makes another invoice look unique, but it is never settled here.
    const creditNote = (candidates.length === 0 ? foreignAmountMatches : candidates)
      .find(c => c.type === "sale_invoice" && creditNoteIds.has(c.id));
    if (creditNote !== undefined) {
      skipped.push({
        transaction_id: tx.id,
        reason: `${SALE_CREDIT_NOTE}: sale_invoice #${creditNote.id} is a credit note (money owed to the customer), so this payment is not booked to it automatically. `
          + saleCreditNoteNextAction(tx.type),
      });
      continue;
    }
    if (candidates.length !== 1) {
      if (treasuryHold !== undefined) skipped.push(treasuryHold);
      continue;
    }
    const match = candidates[0]!;

    // Before the invoice is consumed: such a row can never settle it, so a rightly stored payment still may.
    const matched = match.type === "sale_invoice" ? salesById.get(match.id) : purchasesById.get(match.id);
    if (matched !== undefined && storedTypeReversesInvoice(tx, match.type, matched)) {
      skipped.push({ transaction_id: tx.id, reason: invoiceDirectionConflictSkip(match.type, [match.id]) });
      continue;
    }

    // Astra B4: the payment text alone selected the invoice. A payee whose
    // account or registered name positively contradicts the invoice's party is
    // someone else; a missing account or name keeps the rule.
    if (match.auto_confirm_rule === "document_reference_exact" || match.auto_confirm_rule === "payment_text_invoice_number") {
      const named = match.type === "sale_invoice" ? salesById.get(match.id) : purchasesById.get(match.id);
      const contradiction = named === undefined ? undefined : payeeContradiction(tx, match.type, named);
      if (contradiction !== undefined) {
        skipped.push({
          transaction_id: tx.id,
          reason: `document_reference_review: ${match.type} #${match.id} is named in the payment text but ${contradiction}; no invoice is matched automatically. Check who was paid, then allocate the payment by hand.`,
        });
        continue;
      }
    }

    // The same whole-number rule holds for a treasury row without a client, which the text rules would otherwise match like any payer's.
    if (treasuryHold !== undefined && tx.clients_id == null
      && (match.auto_confirm_rule === "document_reference_exact" || match.auto_confirm_rule === "payment_text_invoice_number")
      && !treasuryTextNamesWholeNumber(tx, match.matched_document_reference ?? match.number)) {
      skipped.push({
        transaction_id: tx.id,
        reason: `${STATE_TREASURY_REVIEW}: this is a payment of the state treasury (Rahandusministeerium), but its text gives the number of ${invoiceLabel(match.type, match.id, match.number)} `
          + "only beside other digits, or the text may be cut short; ask what the payment covers. Nothing is confirmed automatically.",
      });
      continue;
    }

    // A known reference conflict or explicit list needs review before allocating the whole payment.
    // The treasury rule has read the whole number already: a label reads only "2025" of "ARVE 2025 7".
    const namedOther = treasuryInvoice !== undefined ? undefined : otherNamedInvoice(namedNumbers, match, namedInvoicePool);
    if (treasuryInvoice === undefined && (namedOther !== undefined || countedNamedNumbers(namedNumbers, match.clients_id, match.type, readingPool, match.number).size > 1
      // Astra D1: one named number, not the match's own, that no invoice of the client carries yet.
      || unknownNamedNumber(namedNumbers, match.clients_id, match.type, readingPool, match.number, tx.ref_number) !== undefined)) {
      skipped.push({ transaction_id: tx.id, reason: paymentTextHoldReason(payment, match, namedNumbers, readingPool) });
      continue;
    }

    // The number read may be only a part: "Arve 1024 2" is 1024/2 when such an invoice exists.
    const longer = treasuryInvoice !== undefined ? [] : longerNumberInvoices(tx, match, namedNumbers, readingPool, treasuryHold !== undefined);
    if (longer.length > 0) {
      skipped.push({
        transaction_id: tx.id,
        reason: `${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: the payment text gives the number of ${invoiceLabel(match.type, match.id, match.number)}, but read with what stands beside it, `
          + `it may name ${longer.map(inv => `${invoiceLabel(inv.type, inv.id, inv.number)}, ${describeInvoiceState(inv)}`).join("; ")}. `
          + "Ask which invoice this payment settles; nothing is confirmed until then.",
      });
      continue;
    }

    // Astra high B3 (owner decision 2026-12-17): a reference cut at the
    // ref_number cap (the full or fitting text is in the description) is not
    // complete evidence, so the row gets no automatic match by any rule; the
    // contradiction checks above still report what the text names first.
    if (bankReferenceClipped(tx)) {
      skipped.push({
        transaction_id: tx.id,
        reason: `${REFERENCE_CLIPPED}: the bank reference was cut to its first 20 characters (the full reference is in the description), `
          + `so ${match.type} #${match.id} is not confirmed automatically. Check the original statement or transfer, then confirm the right invoice individually.`,
      });
      continue;
    }

    const crossCurrency =
      (match.match_reasons.includes("exact_base_amount") ||
        match.match_reasons.includes("cross_currency_conflict")) &&
      !match.match_reasons.includes("exact_amount");
    if (crossCurrency) {
      skipped.push({
        transaction_id: tx.id,
        reason: `Cross-currency match (base-amount only) against ${match.type} #${match.id}; compute the correct distribution amount manually before confirming.`,
      });
      continue;
    }

    consumedInvoiceKeys.add(`${match.type.replace("_invoice", "")}:${match.id}`);
    const clientsId = tx.clients_id ?? null;
    const invoiceClientsId = match.clients_id ?? null;

    // The invoice key is consumed above BEFORE this partition, so a reviewed
    // row still blocks a second transaction from claiming the same invoice.
    const reviewReason = thirdPartyPayerReviewReason(clientsId, invoiceClientsId);
    const reassign = reviewReason === "third_party_payer" && treasuryInvoice !== undefined;
    if (reviewReason !== undefined && !reassign) {
      thirdPartyPayerReviews.push({
        transaction_id: tx.id!,
        ...(tx.date !== undefined ? { date: tx.date } : {}),
        amount: tx.amount,
        currency: transactionCurrency(tx),
        invoice_type: match.type,
        invoice_id: match.id,
        invoice_number: match.number,
        transaction_clients_id: clientsId,
        invoice_clients_id: invoiceClientsId,
        confidence: match.confidence,
        reason: reviewReason,
        next_action: reviewReason === "invoice_client_missing" ? INVOICE_CLIENT_MISSING_NEXT_ACTION : THIRD_PARTY_PAYER_NEXT_ACTION,
      });
      continue;
    }

    // Every automatic confirm needs explicit, compatible currency evidence.
    const invoice = match.type === "sale_invoice" ? salesById.get(match.id) : purchasesById.get(match.id);
    const currencyGap = currencyEvidenceGap(tx, invoice, match.match_reasons);
    if (currencyGap !== undefined) {
      skipped.push({
        transaction_id: tx.id,
        reason: `currency_unproven: ${match.type} #${match.id} matches but ${currencyGap}; confirm manually.`,
      });
      continue;
    }

    // Without a verified direction the row may be money going the other way.
    // Only the invoice's own counterparty is evidence that does not depend on
    // the direction: an equal clients_id, or a payer name equal to the invoice
    // client's once normalised (e-arveldaja's native bank import carries the
    // name but no client or marker). A substring name match never is:
    // "Vendor Logistics" paying out must not settle a sale invoice for
    // "Vendor" at exact_amount + ref_number + client_name_partial.
    const sameCounterparty = match.match_reasons.includes("client_id") || (
      match.match_reasons.includes("client_name_partial") &&
      normalizeCompanyName(tx.bank_account_name ?? "") === normalizeCompanyName(match.client_name)
    );
    if (!sameCounterparty && !hasProvenDirectionFor(tx, match.type)) {
      skipped.push({
        transaction_id: tx.id,
        reason: camtMarkerFailsChecksum(tx)
          ? withLegacyTruncationHint(tx, `direction_unproven: CAMT marker checksum does not verify; ${match.type} #${match.id} matches without a checksum-verified CAMT direction or the invoice's own client; confirm manually.`)
          : `direction_unproven: ${match.type} #${match.id} matches without a checksum-verified CAMT direction or the invoice's own client; confirm manually.`,
      });
      continue;
    }

    // A EUR payment of a foreign invoice's whole foreign amount: the invoice
    // row is its EUR base and the difference goes to the FX account.
    let fxDifference: ExactConfirmFxDifference | undefined;
    if (match.match_reasons.includes(EXACT_FOREIGN_AMOUNT)) {
      const plan = invoice !== undefined && match.type === "purchase_invoice" ? planFxSettlement(tx, invoice) : undefined;
      // Only the guarded foreign_amount_exact rule above may settle a foreign
      // invoice by its foreign amount; any other admission is held.
      const hold = match.auto_confirm_rule !== "foreign_amount_exact"
        ? "it was not selected by the foreign_amount_exact rule (date window, rival payments and competing invoices unchecked)"
        : plan === undefined ? "the payment's foreign amount cannot be proven to settle it in full"
        : plan.kind === "hold" ? plan.reason
        : plan.kind === "line" && (fxAccount === undefined || fxAccount.problem !== undefined)
          ? `it needs a ${plan.difference.toFixed(2)} EUR exchange-${plan.direction} line (exchange difference incl. Wise fee) and ${fxAccount?.problem ?? "the FX account could not be read"}`
          : undefined;
      if (hold !== undefined) {
        skipped.push({ transaction_id: tx.id, reason: `fx_difference_review: ${match.type} #${match.id} matches the payment's foreign amount, but ${hold}` });
        continue;
      }
      if (plan?.kind === "line") {
        fxDifference = {
          invoiceAmount: plan.invoiceAmount,
          accountsId: fxAccount!.accountsId,
          amount: plan.difference,
          direction: plan.direction,
          distributionAmount: fxLineDistributionAmount(plan),
          foreignCurrency: plan.foreignCurrency,
          foreignAmount: plan.foreignAmount,
        };
      }
    }

    const voidedNote = voidedNamedInvoiceNote(match, namedNumbers, readingPool);
    if (voidedNote !== undefined) paymentTextNotes.push({ transaction_id: tx.id!, message: voidedNote });
    // A treasury row without a client goes the same way, so a refused registration takes the client off again.
    const clientResolution: ExactConfirmClientResolution = reassign || (treasuryInvoice !== undefined && clientsId == null) ? "reassign" : clientsId == null ? "set_missing" : "unchanged";
    confirms.push({
      transactionMaterial: snapshotBankTransaction(tx),
      invoiceMaterial: invoice ? snapshotLinkedInvoice(match.type === "sale_invoice" ? "sale_invoices" : "purchase_invoices", invoice) : undefined,
      transactionId: tx.id!,
      date: tx.date,
      amount: tx.amount,
      baseAmount: tx.base_amount ?? tx.amount,
      currency: transactionCurrency(tx),
      clientsId,
      invoiceType: match.type,
      invoiceTable: match.type === "sale_invoice" ? "sale_invoices" : "purchase_invoices",
      invoiceId: match.id,
      invoiceNumber: match.number,
      invoiceClientsId,
      confidence: match.confidence,
      ...(match.auto_confirm_rule !== undefined ? { autoConfirmRule: match.auto_confirm_rule } : {}),
      ...(match.matched_document_reference !== undefined ? { matchedDocumentReference: match.matched_document_reference } : {}),
      ...(fxDifference !== undefined ? { fxDifference } : {}),
      clientResolution,
      needsClientUpdate: clientResolution === "set_missing",
      ...(treasuryInvoice !== undefined && invoiceClientsId !== null && invoiceClientsId !== clientsId
        ? { clientReassignment: { from: clientsId, to: invoiceClientsId, payerName: tx.bank_account_name ?? undefined, invoiceClientName: match.client_name } } : {}),
      accountsDimensionsId: tx.accounts_dimensions_id,
      direction: bankPostingSideForInvoiceMatch(tx, match.type),
    });
  }

  return {
    totalUnconfirmed: unconfirmed.length,
    confirms,
    skipped,
    thirdPartyPayerReviews,
    blockedDuplicateSuspects: [],
    ...(paymentTextNotes.length > 0 ? { paymentTextNotes } : {}),
  };
}
