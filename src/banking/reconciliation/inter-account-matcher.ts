import type { Journal, Transaction } from "../../types/api.js";
import type { BookingGuard, InterAccountQuery, InterAccountResolution } from "../../booking-guard.js";
import { bankTransactionDirection, signedBankTransactionDirection } from "../../bank-transaction-direction.js";
import { camtMarkerLine, startsWithMainWiseTag, withoutDirectionMarker } from "../../ledger-markers/description-codec.js";
import { normalizeCompanyName, sameCompanyIdentity } from "../../company-name.js";
import { businessDaysApart, toUtcDay, WIDE_PAIR_MAX_BUSINESS_DAYS } from "../../date-utils.js";
import { DUPLICATE_SCAN_WINDOW_DAYS } from "../../ledger-evidence/windows.js";
import { toCents } from "../../money-cents.js";
import { isNonVoidTransaction } from "../../transaction-status.js";
import { normalizeIban } from "../../resolution/bank-account-resolution.js";
import { REF_NUMBER_MAX_LENGTH } from "../../ref-number.js";
import { normalizeReference } from "../../tools/inter-account-utils.js";
import { comparableTransactionAmount, sameAmountToTheCent } from "./match-score.js";
import { resolveOneSidedTransferAmount } from "./amount-resolution.js";
import { fxLineLimitCents } from "./fx-settlement.js";
import {
  extractCamtDescriptionMetadata,
  isCamtCounterpartyIbanOmitted,
  isTrustedCamtDescriptionMetadata,
  journalDocumentReferenceKeys,
  normalizeOptionalReference,
  storedBankAccountNo,
  storedBankReferenceLookupKey,
} from "../../camt/duplicate-identity.js";

// ---------------------------------------------------------------------------
// Reciprocal-transfer TRANSACTION pairing. PURE: the reciprocal/one-sided
// detection helpers, lifted out of the handler scope so the loop state
// (`maxGap`, `target_accounts_dimensions_id`, the account lookups, the
// inference cache) is passed in as explicit parameters. This is distinct from
// inter-account-utils.ts JOURNAL dedup (imported by the executor, never
// duplicated here) — this module pairs two unconfirmed transactions.
// No MCP/HTTP/fs/audit/env.
// ---------------------------------------------------------------------------

/**
 * The counterparty IBAN of a row: the direct `bank_account_no`, else the IBAN
 * of a checksum-verified CAMT marker (MCP-CAMT rows store it only there). A
 * marker whose `sig` fails verification yields "" — never trusted evidence.
 */
export function counterpartyIbanOf(tx: Transaction): string {
  return normalizeIban(storedBankAccountNo(tx)) ?? "";
}

/**
 * True when a row's empty {@link counterpartyIbanOf} means "known external"
 * (a trusted `x=i` CAMT marker), not "no IBAN": never a name-based own-origin
 * or own-transfer fallback.
 */
export { isCamtCounterpartyIbanOmitted };

/**
 * True when the row carries a signed CAMT marker whose `sig` does not verify:
 * its statement identity (IBAN, direction) cannot be trusted, so reconciliation
 * must not act on it automatically. A marker without a `sig` is not CAMT-signed.
 */
export function hasUnverifiableCamtMarker(tx: Transaction): boolean {
  // Same line-break normalisation as the CAMT metadata parser: an encoded
  // newline (&#10; / &#xA;) before the marker must not hide it.
  const marker = camtMarkerLine(tx.description, { caseInsensitive: true, decodeLineBreaks: true })?.body;
  if (marker === undefined || !/(?:^|\s)(?:entry_sig|sig|s)=/i.test(marker)) return false;
  return !isTrustedCamtDescriptionMetadata(tx);
}

/**
 * The bank references to match an existing inter-account journal with: the
 * direct `bank_ref_number`, else the reference of a checksum-verified CAMT
 * marker (MCP-CAMT rows store it only there), else `ref_number`. A verified
 * marker that kept only the reference hash (a reference over the marker cap)
 * yields the document numbers of every live registered journal whose
 * reference keys (with or without "BANK:") include its lookup key — each
 * literal alias, so a draft or stale alias never hides the booking journal.
 */
export function transferReferencesOf(tx: Transaction, journals: readonly Journal[] = []): string[] {
  const direct = normalizeOptionalReference(tx.bank_ref_number ?? undefined);
  if (direct) return [direct];
  const metadata = extractCamtDescriptionMetadata(tx.description);
  if (isTrustedCamtDescriptionMetadata(tx, metadata)) {
    const markerReference = normalizeOptionalReference(metadata.bank_ref_number);
    if (markerReference) return [markerReference];
    const key = storedBankReferenceLookupKey(tx);
    const aliases = key
      ? [...new Set(journals
          .filter(j => !j.is_deleted && j.registered === true && journalDocumentReferenceKeys(j.document_number).includes(key))
          .map(j => j.document_number!))]
      : [];
    if (aliases.length > 0) return aliases;
  }
  return tx.ref_number ? [tx.ref_number] : [];
}

/** The first of {@link transferReferencesOf}, for recording an in-run journal. */
export function transferReferenceOf(tx: Transaction, journals: readonly Journal[] = []): string | undefined {
  return transferReferencesOf(tx, journals)[0];
}

/**
 * The payment instruction id (Refs/InstrId) of an outgoing CAMT row, read only
 * from a checksum-verified marker whose direction is DBIT; else undefined.
 */
export function camtInstructionIdOf(tx: Transaction): string | undefined {
  const metadata = extractCamtDescriptionMetadata(tx.description);
  if (metadata.instruction_id === undefined || metadata.source_direction !== "DBIT") return undefined;
  return isTrustedCamtDescriptionMetadata(tx, metadata) ? metadata.instruction_id : undefined;
}

/**
 * True for a row imported from an LHV MCP statement (checksum-verified
 * `src=lhv` marker). Such a row has no payment instruction id, so it cannot
 * veto the best-scoring transfer counterpart (plan §5).
 */
export function isLhvMcpStatementRow(tx: Transaction): boolean {
  const metadata = extractCamtDescriptionMetadata(tx.description);
  return metadata.source === "lhv" && isTrustedCamtDescriptionMetadata(tx, metadata);
}

/**
 * The trailing "/<digits>" id of an incoming Wise main row's full reference
 * (an own-account top-up from LHV reads "<COMPANY>/<InstrId>"). The full
 * reference is `ref_number` when under the cap; a capped one counts only when
 * the write boundary wove the full reference in front of the direction marker
 * (it then ends the description text). Anything else yields undefined.
 */
export function wiseReferenceInstructionIdOf(tx: Transaction): string | undefined {
  const description = tx.description ?? "";
  if (!startsWithMainWiseTag(description) || bankTransactionDirection(tx) !== "incoming") return undefined;
  const ref = tx.ref_number?.trim() ?? "";
  if (ref === "") return undefined;
  let full = ref;
  if (ref.length >= REF_NUMBER_MAX_LENGTH) {
    const head = withoutDirectionMarker(description, "IN");
    const start = head.lastIndexOf(` ${ref}`);
    if (start < 0) return undefined;
    full = head.slice(start + 1);
  }
  return full.match(/\/(\d{1,10})$/)?.[1];
}

/**
 * Resolve a transfer against its candidate references: the first reference
 * that matches a journal wins (probed without consuming); else a reference
 * that hits a journal it cannot be booked against (any outcome but `none`)
 * blocks booking; with neither, the first reference's outcome stands.
 */
export function resolveWithReferences<R extends { status: string }>(
  references: readonly string[],
  resolve: (reference: string | undefined, consume: boolean) => R,
  consume: boolean,
): R {
  if (references.length > 1) {
    const probes = references.map(reference => ({ reference, outcome: resolve(reference, false) }));
    const matching = probes.find(probe => probe.outcome.status === "matched");
    if (matching !== undefined) return resolve(matching.reference, consume);
    const blocking = probes.find(probe => probe.outcome.status !== "none");
    if (blocking !== undefined) return blocking.outcome;
  }
  return resolve(references[0], consume);
}

/**
 * A journal's signed EUR net (debit positive, in cents) on one account
 * dimension, or `undefined` when a live foreign posting has no EUR base amount
 * (not EUR-comparable). Shared by reconcile's `journalMovesTransfer` and the
 * analyze path's own-account cover check.
 */
export function journalEurNetCents(journal: Journal, dimensionId: number | null | undefined): number | undefined {
  const live = (journal.postings ?? []).filter(posting => !posting.is_deleted);
  if (live.some(posting => posting.base_amount == null &&
    (posting.cl_currencies_id ?? journal.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR")) return undefined;
  return live
    .filter(posting => posting.accounts_dimensions_id === dimensionId)
    .reduce((sum, posting) => sum + (posting.type === "D" ? 1 : -1) * Math.round((posting.base_amount ?? posting.amount) * 100), 0);
}

/**
 * Whether a journal books this row's transfer: its legs on the row's account
 * move `amountEur` in the row's signed direction (either way when the row is
 * unsigned) and its legs on the target account move the opposite way (a fee
 * may make that amount differ), in EUR (no foreign posting without a base
 * amount).
 */
export function journalMovesTransfer(journal: Journal | undefined, tx: Transaction, targetDim: number, amountEur: number): boolean {
  if (!journal) return false;
  const cents = Math.round(Math.abs(amountEur) * 100);
  const direction = signedBankTransactionDirection(tx);
  const sides = direction === "incoming" ? [1] : direction === "outgoing" ? [-1] : [1, -1];
  const own = journalEurNetCents(journal, tx.accounts_dimensions_id);
  const target = journalEurNetCents(journal, targetDim);
  if (own === undefined || target === undefined) return false;
  return sides.some(side => own === side * cents && target * side < 0);
}

/** A snapshot journal matched by the row's reference or key that does not move its transfer. */
export type UncoveredByNonMovingJournal = { status: "uncovered"; kind: "does_not_move"; journal_id: number };

/**
 * A Lane B outcome, or an `uncovered` review: a matched journal that does not
 * move the transfer (`does_not_move`), journals moving it under a label no leg
 * carries (`moves_transfer_other_label`), or several journals (or a draft)
 * claiming a leg's bank reference (`competing_claims`). Those two may
 * already book this transfer; `journal_ids` lists every one. Or the journal
 * registers another row of a leg's own account with another bank reference
 * (`registers_other_row`): an equal transfer, not this one; `journal_ids` are
 * the other journals that may book the leg. A pair whose two rows are booked by
 * two journals also has the second row's (`counterpart_journal_id`).
 */
export type TransferResolution = (InterAccountResolution & { counterpart_journal_id?: number }) | UncoveredByNonMovingJournal
  | { status: "uncovered"; kind: "moves_transfer_other_label" | "competing_claims"; journal_ids: number[] }
  | { status: "uncovered"; kind: "registers_other_row"; journal_id: number; row_id: number; leg_id: number; journal_ids: number[] };

/**
 * The live journals (registered or not) whose document number carries the bank
 * reference of one of the transfer's legs: plain, "BANK:"-prefixed or the hashed
 * lookup key of a capped marker reference ({@link journalDocumentReferenceKeys}).
 */
export function journalsClaimingTransferReference(legs: readonly Transaction[], journals: readonly Journal[]): Journal[] {
  const keys = new Set(legs.map(storedBankReferenceLookupKey).filter((key): key is string => key !== undefined));
  if (keys.size === 0) return [];
  return journals.filter(journal => !journal.is_deleted &&
    journalDocumentReferenceKeys(journal.document_number).some(key => keys.has(key)));
}

/**
 * B1: a journal labelled with a leg's bank reference claims this transfer, on
 * either leg and on any date. A single registered claimant that moves the
 * transfer (amount and both dimensions, {@link journalMovesTransfer}) is the
 * booking: `matched`. Any other claim (several claimants, a draft, or a journal
 * that books something else) is `uncovered`, a review. `undefined` when no
 * journal carries either leg's reference.
 */
export function transferReferenceClaim(
  legs: readonly Transaction[], journals: readonly Journal[], source: Transaction, targetDim: number, amountEur: number,
): TransferResolution | undefined {
  const claimants = journalsClaimingTransferReference(legs, journals).filter(journal => journal.id != null);
  const first = claimants[0];
  if (first === undefined) return undefined;
  if (claimants.length === 1 && first.registered === true) {
    return journalMovesTransfer(first, source, targetDim, amountEur)
      ? { status: "matched", journal_id: first.id!, matched_on: "reference", pool: "snapshot" }
      : { status: "uncovered", kind: "does_not_move", journal_id: first.id! };
  }
  return { status: "uncovered", kind: "competing_claims", journal_ids: claimants.map(journal => journal.id!) };
}

/**
 * B1: the live registered journals dated in [`lo`, `hi`] (UTC-midnight epoch ms) that move this
 * transfer under a label none of its legs carries: possibly this very transfer
 * booked from the other side under that side's reference (the mirror row may
 * not be imported yet). Never proof that it is a different transfer; the
 * caller reviews instead of booking.
 */
export function otherLabelledTransferJournals(
  journals: readonly Journal[], source: Transaction, targetDim: number, amountEur: number, lo: number, hi: number,
): number[] {
  return journals.filter(journal => journal.id != null && !journal.is_deleted && journal.registered === true &&
    normalizeReference(journal.document_number) !== "" &&
    toUtcDay(journal.effective_date) >= lo && toUtcDay(journal.effective_date) <= hi &&
    journalMovesTransfer(journal, source, targetDim, amountEur)).map(journal => journal.id!);
}

/**
 * Lane B keys are direction-blind: a snapshot journal matched by reference or
 * key stands in for the row only when {@link journalMovesTransfer}; otherwise
 * the outcome is `uncovered` (review) and nothing is consumed.
 */
export function resolveTransfer(
  guard: Pick<BookingGuard, "resolveInterAccount" | "journals">,
  query: InterAccountQuery, tx: Transaction, consume: boolean,
): InterAccountResolution | UncoveredByNonMovingJournal {
  const probe = guard.resolveInterAccount(query, { consume: false });
  if (probe.status === "matched" && probe.pool === "snapshot" &&
    !journalMovesTransfer(guard.journals.find(journal => journal.id === probe.journal_id), tx, query.targetDim, query.amount)) {
    return { status: "uncovered", kind: "does_not_move", journal_id: probe.journal_id };
  }
  return consume ? guard.resolveInterAccount(query, { consume: true }) : probe;
}

/** Inference reason: the name matched the company, but the row's explicit counterparty IBAN is not a registered own account. */
/** Minimum inference confidence to book a one-sided transfer; planning and execute-time verification share it. */
export const ONE_SIDED_MIN_CONFIDENCE = 50;

export const COUNTERPARTY_IBAN_NOT_REGISTERED = "counterparty_iban_not_registered";

export interface OneSidedInference {
  targetDimension?: number;
  confidence: number;
  reasons: string[];
  /** The own accounts behind a shared counterparty IBAN when no single target could be chosen. */
  ambiguousTargetDimensions?: number[];
  /** The row's counterparty IBAN is an own bank account without a booking dimension: review only. */
  unbookableOwnIban?: string;
  selfIban?: string;
}

/** The read-only account lookups + config the matcher closes over per run. */
export interface InterAccountMatchLookups {
  readonly ownIbanToDimension: Map<string, Set<number>>;
  readonly dimensionToIban: Map<number, string>;
  /** Own identifiers of accounts without a dimension (see BankAccountLookups). */
  readonly ownIbansWithoutDimension: ReadonlySet<string>;
  readonly companyName: string;
  /** The company's raw registered name (with legal form), for {@link sameCompanyIdentity}. */
  readonly companyLegalName: string;
  readonly targetAccountsDimensionsId: number | undefined;
}

export function inferOneSidedTransfer(
  tx: Transaction,
  lookups: InterAccountMatchLookups,
  cache: Map<number, OneSidedInference>,
): OneSidedInference {
  if (tx.id && cache.has(tx.id)) {
    return cache.get(tx.id)!;
  }
  if (isCamtCounterpartyIbanOmitted(tx)) {
    const inference: OneSidedInference = { confidence: 0, reasons: [] };
    if (tx.id) cache.set(tx.id, inference);
    return inference;
  }

  const { ownIbanToDimension, dimensionToIban, companyName } = lookups;
  const counterpartyName = normalizeCompanyName(tx.bank_account_name ?? "");
  const counterpartyIban = counterpartyIbanOf(tx);

  let targetDimension: number | undefined;
  let confidence = 0;
  const reasons: string[] = [];

  let ibanTargetAmbiguous = false;
  if (counterpartyIban && ownIbanToDimension.has(counterpartyIban)) {
    const ibanDims = [...ownIbanToDimension.get(counterpartyIban)!].filter(d => d !== tx.accounts_dimensions_id);
    if (ibanDims.length === 0) {
      // Positive evidence for the source alone rules out every other target.
      const result = { confidence: 0, reasons: ["counterparty_iban_is_source"], selfIban: counterpartyIban };
      if (tx.id) cache.set(tx.id, result);
      return result;
    }
    if (ibanDims.length === 1) {
      targetDimension = ibanDims[0]!;
      confidence += 90;
      reasons.push("counterparty_iban_is_own_account");
    } else if (ibanDims.length > 1) {
      // The IBAN backs several own accounts (e.g. LHV multi-currency
      // sub-accounts): use the caller's target_accounts_dimensions_id when it is
      // one of them; otherwise no single target, so never auto-book — review.
      const targetAccountsDimensionsId = lookups.targetAccountsDimensionsId;
      if (targetAccountsDimensionsId !== undefined && ibanDims.includes(targetAccountsDimensionsId)) {
        targetDimension = targetAccountsDimensionsId;
        confidence += 90;
        reasons.push("counterparty_iban_is_own_account", "target_from_parameter");
      } else {
        ibanTargetAmbiguous = true;
        reasons.push("counterparty_iban_maps_to_multiple_own_accounts");
      }
    }
  }

  // The IBAN is provably one of the company's own bank accounts, but one without a
  // dimension: the transfer cannot be booked to it, and the company-name fallback
  // below must never redirect it to a different own account. Review only.
  // (An unregistered IBAN under the company's name keeps the name fallback: that is
  // also how a top-up to a payment provider's pooled IBAN looks.)
  if (counterpartyIban && lookups.ownIbansWithoutDimension.has(counterpartyIban)) {
    const result: OneSidedInference = {
      confidence: 0, reasons: ["counterparty_iban_own_account_without_dimension"], unbookableOwnIban: counterpartyIban,
    };
    if (tx.id) cache.set(tx.id, result);
    return result;
  }

  if (!targetDimension && !ibanTargetAmbiguous && companyName.length >= 4 && counterpartyName.length >= 4) {
    // Same name AND same legal form: a payer whose name merely contains the
    // company name ("Männipuu Client AS" vs "Männipuu OÜ"), a same-stem company
    // with another legal form ("Männipuu AS"), or the owner as a natural person
    // ("JAAN TAMM" vs "Jaan Tamm OÜ") is a third party.
    const nameMatch = sameCompanyIdentity(tx.bank_account_name, lookups.companyLegalName);
    if (nameMatch) {
      confidence += 60;
      reasons.push("counterparty_name_matches_company");
      // An explicit IBAN that is not a registered own account: an own account the
      // company never set up, or a payment provider's pooled IBAN. The name alone
      // cannot tell which own account received it, so it books only when the other
      // account's mirror row proves the transfer (pairing); one-sided → review.
      if (counterpartyIban && !ownIbanToDimension.has(counterpartyIban)) reasons.push(COUNTERPARTY_IBAN_NOT_REGISTERED);

      const otherDimensions = [...dimensionToIban.keys()].filter(d => d !== tx.accounts_dimensions_id);
      const targetAccountsDimensionsId = lookups.targetAccountsDimensionsId;
      if (targetAccountsDimensionsId && targetAccountsDimensionsId !== tx.accounts_dimensions_id && dimensionToIban.has(targetAccountsDimensionsId)) {
        targetDimension = targetAccountsDimensionsId;
        reasons.push("target_from_parameter");
      } else if (otherDimensions.length === 1) {
        targetDimension = otherDimensions[0]!;
        confidence += 20;
        reasons.push("only_one_other_account");
      }
    }
  }

  const result: OneSidedInference = {
    targetDimension,
    confidence: Math.min(confidence, 100),
    reasons,
    ...(ibanTargetAmbiguous
      ? { ambiguousTargetDimensions: [...ownIbanToDimension.get(counterpartyIban)!].filter(d => d !== tx.accounts_dimensions_id) }
      : {}),
  };
  if (tx.id) {
    cache.set(tx.id, result);
  }
  return result;
}

/**
 * Positive evidence that `mirror` came from or went to `source`'s account:
 * its counterparty IBAN is the source account's, or (with no IBAN) the
 * counterparty is the company itself — same name AND
 * same legal form. A row from any other registered own account, or from a
 * third party, is never a mirror of this source, whatever its name says. A
 * bare row (no IBAN, no name), a merely similar name, or an own account's
 * display title (a bank's own refund "Swedbank AS" vs an account titled
 * "Swedbank") is not evidence.
 *
 * One exception, the reverse of an outgoing payment to an unregistered IBAN
 * whose mirror names the paying account: a mirror from an IBAN that is no own
 * account at all (a provider's pooled payout IBAN) under the company's own
 * identity counts when the source names the mirror's registered account IBAN.
 */
export function hasMirrorOwnOriginEvidence(
  mirror: Transaction,
  source: Transaction,
  lookups: Pick<InterAccountMatchLookups, "ownIbanToDimension" | "ownIbansWithoutDimension" | "companyLegalName">,
): boolean {
  const iban = counterpartyIbanOf(mirror);
  if (iban) {
    if (lookups.ownIbanToDimension.get(iban)?.has(source.accounts_dimensions_id)) return true;
    if (lookups.ownIbanToDimension.has(iban) || lookups.ownIbansWithoutDimension.has(iban)) return false;
    const sourceIban = counterpartyIbanOf(source);
    return Boolean(sourceIban && lookups.ownIbanToDimension.get(sourceIban)?.has(mirror.accounts_dimensions_id)) &&
      sameCompanyIdentity(mirror.bank_account_name, lookups.companyLegalName);
  }
  // An `x=i` row left out a proven external IBAN: no name fallback.
  if (isCamtCounterpartyIbanOmitted(mirror)) return false;
  return sameCompanyIdentity(mirror.bank_account_name, lookups.companyLegalName);
}

/** A journal match cannot override an explicit counterparty on either leg. */
export function mirrorIbanConflict(
  row: Transaction, counterpart: Transaction, lookups: Parameters<typeof hasMirrorOwnOriginEvidence>[2],
): boolean {
  return (!!counterpartyIbanOf(counterpart) && !hasMirrorOwnOriginEvidence(counterpart, row, lookups))
    || (!!counterpartyIbanOf(row) && !hasMirrorOwnOriginEvidence(row, counterpart, lookups));
}

/** Direction and a high inference score cannot resolve contradictory account evidence. */
export function hasTransferPairOriginEvidence(
  a: Transaction, b: Transaction, lookups: Parameters<typeof hasMirrorOwnOriginEvidence>[2],
): boolean {
  return hasMirrorOwnOriginEvidence(a, b, lookups) && hasMirrorOwnOriginEvidence(b, a, lookups);
}

const isPlainEur = (row: Transaction) =>
  row.cl_currencies_id === "EUR" && (row.base_amount == null || sameAmountToTheCent(row.base_amount, row.amount));

/**
 * The booking evidence that PROJECT `row` is the mirror of `counterpart`, whose
 * registration `journal` books it: both plain EUR, own-origin evidence, a
 * signed row direction, every live leg on the row's dimension on that bank
 * side and no live leg on `targetDimension` on it, and a counterpart not signed
 * the same way (an unsigned counterpart is accepted). Shared by the mirror
 * proposal and the execute-time re-check right before the delete.
 */
export function hasMirrorPostingEvidence(
  row: Transaction,
  counterpart: Transaction,
  targetDimension: number,
  journal: Journal,
  lookups: Pick<InterAccountMatchLookups, "ownIbanToDimension" | "ownIbansWithoutDimension" | "companyLegalName">,
): boolean {
  if (!isPlainEur(row) || !isPlainEur(counterpart)) return false;
  if (!hasTransferPairOriginEvidence(row, counterpart, lookups)) return false;
  const direction = signedBankTransactionDirection(row);
  if (!direction) return false;
  const ownSide = direction === "incoming" ? "D" : "C";
  const legsOn = (dim: number) => journal.postings.filter(p => !p.is_deleted && p.accounts_dimensions_id === dim);
  const ownLegs = legsOn(row.accounts_dimensions_id);
  const targetLegs = legsOn(targetDimension);
  if (ownLegs.length === 0 || ownLegs.some(p => p.type !== ownSide)) return false;
  if (targetLegs.length === 0 || targetLegs.some(p => p.type === ownSide)) return false;
  return signedBankTransactionDirection(counterpart) !== direction;
}

/**
 * For a row with an unverifiable CAMT marker: the own-transfer inference its
 * UNTRUSTED marker IBAN or its name would give, or undefined when neither
 * points at an own account (with or without a dimension). Used only to report such a row for review
 * (`camt_marker_unverified`) — never to book, pair or delete it.
 */
export function unverifiedMarkerTransferClaim(
  tx: Transaction,
  lookups: InterAccountMatchLookups,
): OneSidedInference | undefined {
  // An empty or blank direct IBAN is missing: it must not hide the marker's claim.
  const claimedIban = normalizeOptionalReference(tx.bank_account_no ?? undefined) ??
    extractCamtDescriptionMetadata(tx.description).bank_account_no ?? null;
  const inference = inferOneSidedTransfer({ ...tx, bank_account_no: claimedIban }, lookups, new Map());
  return inference.confidence > 0 || inference.ambiguousTargetDimensions || inference.unbookableOwnIban || inference.selfIban ? inference : undefined;
}

/**
 * The largest difference, in cents, that a fee taken on the way can explain
 * between the two sides of one own transfer: max(5 EUR, 5 %) of the larger
 * side when they are dated within `maxGap` or the duplicate scan's 7 days
 * (the transfers that lose a fee are the slow ones), nothing (-1) beyond.
 * Review only: a fee is never booked from it.
 */
export function transferFeeLimitCents(largerCents: number, dateA: string, dateB: string, maxGap: number): number {
  const days = Math.abs(toUtcDay(dateA) - toUtcDay(dateB)) / 86_400_000;
  return days <= Math.max(maxGap, DUPLICATE_SCAN_WINDOW_DAYS) ? Math.max(500, largerCents / 20) : -1;
}

/** Whether a journal registers a live bank row of `dimensionId`: that row's own booking, never another row's other leg. */
export function journalRegistersRowOn(dimensionId: number, transactions: readonly Transaction[]): (journal: Journal) => boolean {
  return journal => journal.operation_type === "TRANSACTION" && journal.operations_id != null &&
    transactions.some(tx => tx.id === journal.operations_id && !tx.is_deleted && tx.accounts_dimensions_id === dimensionId);
}

/** Whether a journal's document number is the bank reference of another live row of the same account: that row's booking. */
export function journalNamesAnotherRowOf(tx: Transaction, transactions: readonly Transaction[]): (journal: Journal) => boolean {
  return journal => transactions.some(row => row.id !== tx.id && row.accounts_dimensions_id === tx.accounts_dimensions_id &&
    isNonVoidTransaction(row) && journalsClaimingTransferReference([row], [journal]).length > 0);
}

/**
 * The live registered journals within `maxGap` days (default: the duplicate scan's 7) that already
 * move this row's own amount on its own account, with the other own account
 * opposite (at another amount when the journal carries a fee), whatever their
 * label. `booksOther`: journals known to book another movement. Review only.
 */
export function nearbyTransferJournals(
  journals: readonly Journal[], tx: Transaction, targetDim: number, amountEur: number, booksOther: (journal: Journal) => boolean,
  maxGap = DUPLICATE_SCAN_WINDOW_DAYS,
): number[] {
  return journals.filter(journal => journal.id != null && !journal.is_deleted && journal.registered === true &&
    journalMovesTransfer(journal, tx, targetDim, amountEur) &&
    Math.abs(toUtcDay(journal.effective_date) - toUtcDay(tx.date)) / 86_400_000 <= maxGap && !booksOther(journal)).map(journal => journal.id!);
}

/**
 * The other journals that could book this row as well as `journalId` does: they
 * move its amount the same way within `maxGap` days, and neither register nor
 * name another row of its account, nor are `taken` by one. With any of them the
 * row may be an equal transfer that is not booked, so it is never offered for
 * deletion. None when `journalId` carries the row's own bank reference.
 */
export function otherPossibleBookings(
  journals: readonly Journal[], rows: readonly Transaction[], tx: Transaction, targetDim: number, amountEur: number,
  journalId: number, taken: ReadonlySet<number>, maxGap: number,
): number[] {
  if (journalsClaimingTransferReference([tx], journals.filter(journal => journal.id === journalId)).length > 0) return [];
  const registersOwnRow = journalRegistersRowOn(tx.accounts_dimensions_id, rows);
  const namesAnotherRow = journalNamesAnotherRowOf(tx, rows);
  return nearbyTransferJournals(journals, tx, targetDim, amountEur, journal => journal.id === journalId || taken.has(journal.id!) ||
    registersOwnRow(journal) || namesAnotherRow(journal), maxGap);
}

/**
 * The journals that already book the transfer `tx` would book against
 * `targetDim`: {@link nearbyTransferJournals} within `maxGap` days at one of
 * `amountsEur`, moving the row's account the way the row does. A stored `D`
 * counts as money in; a stored `C` without a signed marker proves nothing, so
 * either way counts for it. Strong enough to refuse a confirm.
 */
export function journalsBookingTransfer(
  journals: readonly Journal[], tx: Transaction, targetDim: number, amountsEur: readonly number[],
  maxGap: number, booksOther: (journal: Journal) => boolean,
): number[] {
  const direction = bankTransactionDirection(tx);
  const sameWay = journals.filter(journal => direction === "unknown" ||
    (journalEurNetCents(journal, tx.accounts_dimensions_id) ?? 0) * (direction === "incoming" ? 1 : -1) > 0);
  return [...new Set(amountsEur.flatMap(amount => nearbyTransferJournals(sameWay, tx, targetDim, amount, booksOther, maxGap)))];
}

/**
 * The live registered journals within the duplicate scan's 7 days that move a
 * close EUR amount the way this row would, between the same two accounts: one
 * side was in another currency, so each bank states its own EUR value (92.50
 * left LHV, the 100 USD that reached Wise are worth 92.41). "Close" is the limit
 * reconciliation uses for such a difference (`fxLineLimitCents`, max(1 EUR, 3 %),
 * the provider's fee included). `isForeign`: whether a journal's own bank row is
 * in another currency, asked only for a EUR row ({@link journalRegistersForeignRow}).
 * confirm_transaction warns on them; reconciliation and the analysis hold the row.
 */
export function exchangeDifferingTransferJournals(
  journals: readonly Journal[], tx: Transaction, targetDim: number, isForeign: (journal: Journal) => boolean, booksOther: (journal: Journal) => boolean,
): number[] {
  const direction = bankTransactionDirection(tx);
  const rowCents = Math.round(Math.abs(comparableTransactionAmount(tx)) * 100);
  const foreignRow = (tx.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR";
  return journals.flatMap(journal => {
    if (journal.id == null || journal.is_deleted || journal.registered !== true) return [];
    const own = journalEurNetCents(journal, tx.accounts_dimensions_id);
    const target = journalEurNetCents(journal, targetDim);
    if (!own || !target || own * target > 0) return [];
    if (direction !== "unknown" && direction !== (own > 0 ? "incoming" : "outgoing")) return [];
    const difference = Math.abs(Math.abs(own) - rowCents);
    return difference > 0 && difference <= fxLineLimitCents(rowCents / 100) &&
      Math.abs(toUtcDay(journal.effective_date) - toUtcDay(tx.date)) / 86_400_000 <= DUPLICATE_SCAN_WINDOW_DAYS &&
      (foreignRow || isForeign(journal)) && !booksOther(journal) ? [journal.id] : [];
  });
}

/** Whether a journal registers a bank row in another currency than EUR. */
export function journalRegistersForeignRow(transactions: readonly Transaction[]): (journal: Journal) => boolean {
  return journal => journal.operation_type === "TRANSACTION" && journal.operations_id != null &&
    (transactions.find(tx => tx.id === journal.operations_id)?.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR";
}

/** Why a row is held on {@link exchangeDifferingTransferJournals}. */
export function exchangeDifferingJournalReason(tx: Transaction, amountEur: number, account: string, otherAccount: string, journalIds: readonly number[]): string {
  // The EUR account must carry the amount its own bank states, so a EUR row replaces the foreign row's registration.
  const sameTransfer = (tx.cl_currencies_id ?? "EUR").toUpperCase() === "EUR"
    ? `it is booked at the other bank's EUR value, which leaves ${account} off its statement. Never confirm this row beside it: after the owner approves, find the foreign-currency row that the journal registers, invalidate that row, confirm transaction ${tx.id} (the EUR bank's own amount), then delete the foreign-currency row`
    : "it is already booked: never confirm this row, delete it after the owner approves";
  return `Journal(s) ${journalIds.map(id => `#${id}`).join(", ")} already move a close EUR amount between ${account} and ${otherAccount} in this direction, and one side is in another currency, so the two banks can state different EUR values: transaction ${tx.id} (${amountEur} EUR) may be the other side of that transfer. Compare both bank statements. If it is the same transfer, ${sameTransfer} (importing the statement again may bring a deleted row back: then delete it again). Only if the statements show a separate transfer, confirm it inline after the owner approves.`;
}

/** One side of an own transfer, as {@link feeDifferingTransferJournals} looks for its booking. */
export interface FeeDifferingTransferQuery {
  dimensionId: number;
  targetDim: number;
  /** The row's own EUR amounts (a Wise row: gross and net of its fee). */
  amountsEur: readonly number[];
  date: string;
  /** Undefined: the row's direction is unproven, so either way counts. */
  direction: "incoming" | "outgoing" | undefined;
  maxGap: number;
}

/**
 * The live registered journals that may already book this transfer from its
 * other side at that side's amount: 100.00 left A, 97.00 reached B, and a
 * journal moved 100.00 (or 97.00) between A and B. Lane B keys carry the
 * amount, so it finds no such journal and the second leg would be booked
 * again. The journal moves money between the two accounts in the row's
 * direction, the same amount on both (a journal that already carries the fee
 * matches each leg at its own amount), and the row differs as a fee can make
 * it: less than the journal arrives, more than the journal leaves, by at least
 * 10 cents (less is another amount, not a fee) and within {@link transferFeeLimitCents}. Left out: journals the caller
 * knows to book another movement (`booksOther`): one registering a row of the
 * row's own account, or one whose leg on that account is shown to be another
 * waiting row. Review only.
 */
export function feeDifferingTransferJournals(
  journals: readonly Journal[], query: FeeDifferingTransferQuery, booksOther: (journal: Journal) => boolean,
): number[] {
  if (query.dimensionId === query.targetDim) return [];
  const rowCents = query.amountsEur.map(amount => Math.abs(toCents(amount)));
  return journals.flatMap(journal => {
    if (journal.id == null || journal.is_deleted || journal.registered !== true) return [];
    const own = journalEurNetCents(journal, query.dimensionId);
    if (!own || journalEurNetCents(journal, query.targetDim) !== -own) return [];
    const direction = own > 0 ? "incoming" as const : "outgoing" as const;
    const cents = Math.abs(own);
    if ((query.direction !== undefined && query.direction !== direction) || rowCents.includes(cents)) return [];
    const feeExplains = rowCents.some(row => (direction === "incoming" ? row < cents : row > cents) &&
      Math.abs(row - cents) >= 10 && Math.abs(row - cents) <= transferFeeLimitCents(Math.max(row, cents), query.date, journal.effective_date, query.maxGap));
    return feeExplains && !booksOther(journal) ? [journal.id] : [];
  });
}

/**
 * Why a row is held on {@link feeDifferingTransferJournals}, and the steps that
 * settle each answer. A bank row's registration journal cannot be edited, so
 * the one confirmed row is the outgoing one, with the fee split: its journal
 * then moves each account's own statement amount and covers both rows.
 */
export function feeDifferingJournalReason(
  tx: Transaction, amountEur: number, account: string, otherAccount: string, journalIds: readonly number[], journals: readonly Journal[],
): string {
  const found = journals.filter(journal => journal.id != null && journalIds.includes(journal.id));
  const steps = found.map(journal => {
    const booked = Math.abs(journalEurNetCents(journal, tx.accounts_dimensions_id) ?? 0) / 100;
    const [out, inc] = [Math.max(booked, amountEur), Math.min(booked, amountEur)].map(amount => amount.toFixed(2));
    const fee = (Math.abs(toCents(booked) - toCents(amountEur)) / 100).toFixed(2);
    if (journal.operation_type !== "TRANSACTION" || journal.operations_id == null) {
      return `journal #${journal.id} was made by hand: invalidate_journal, change its postings to ${out} out, ${inc} in and ${fee} to the fee account, confirm_journal, then delete draft row ${tx.id}`;
    }
    const registered = journal.operations_id;
    const [outRow, incRow] = booked > amountEur ? [registered, tx.id] : [tx.id, registered];
    return `journal #${journal.id} registers bank row ${registered}: invalidate_transaction ${registered}, confirm outgoing row ${outRow} with ${inc} to the other bank account and ${fee} to the fee account, then delete incoming row ${incRow}`;
  });
  return `Journal(s) ${journalIds.map(id => `#${id}`).join(", ")} already move a slightly different amount between ${account} and ${otherAccount} in this direction, so transaction ${tx.id} (${amountEur} EUR) may be the other side of that transfer after a fee was taken on the way. Compare both bank statements. If it is the same transfer, never confirm this row beside that booking. After the owner approves and names the fee account, book it once: ${steps.join("; or ")}. Importing a statement again later may bring a deleted row back for review: then book nothing and delete it again. Only if the statements show a separate transfer, confirm it inline after the owner approves.`;
}

/** Review-only evidence shared by early conflict reservation, the one-sided
 * pass and analysis. Only reciprocal IBANs with proven directions can waive
 * the fee tolerance. A self-IBAN never proves a reciprocal transfer. With
 * `feeLimitGap` the wider {@link transferFeeLimitCents} applies: both rows are
 * known to name each other's account, so booking each alone books one transfer
 * twice. With a side in another currency each bank states its own EUR value, so
 * more may arrive than left: `exchangeOnly`, which no fee explains. */
export function possibleFeePair(a: Transaction, b: Transaction, maxGap: number, reciprocalIbans = false, feeLimitGap?: number) {
  const aAmount = comparableTransactionAmount(a);
  const bAmount = comparableTransactionAmount(b);
  if (sameAmountToTheCent(aAmount, bAmount) ||
      Math.abs(toUtcDay(a.date) - toUtcDay(b.date)) / 86_400_000 > maxGap) return undefined;
  const aDir = signedBankTransactionDirection(a);
  const bDir = signedBankTransactionDirection(b);
  const directionsProven = aDir !== undefined && bDir !== undefined;
  if (directionsProven && aDir === bDir) return undefined;
  const [out, inc] = aDir === "incoming" || bDir === "outgoing" ? [b, a] : [a, b];
  const outCents = Math.abs(toCents(out === a ? aAmount : bAmount));
  const incCents = Math.abs(toCents(out === a ? bAmount : aAmount));
  const foreign = [a, b].some(row => (row.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR");
  const exchangeOnly = directionsProven && outCents < incCents;
  if (exchangeOnly && !foreign) return undefined;
  // Compare integer cents so exactly 2% (e.g. 100.50 minus 98.49) stays held.
  const larger = Math.max(outCents, incCents);
  const tolerance = Math.max(100, larger / 50, feeLimitGap === undefined ? 0 : transferFeeLimitCents(larger, a.date, b.date, feeLimitGap),
    foreign ? fxLineLimitCents(larger / 100) : 0);
  if (!(reciprocalIbans && directionsProven && !exchangeOnly) && Math.abs(outCents - incCents) > tolerance) return undefined;
  return { out, inc, directionsProven, exchangeOnly, aAmount, bAmount };
}

/** Resolve holds across the full pending set before filtering or greedy pairing. */
export function sourceIbanConflicts(
  rows: readonly Transaction[], lookups: InterAccountMatchLookups, cache: Map<number, OneSidedInference>, maxGap: number,
) {
  const conflicts: { tx: Transaction; selfIban: string; mirrors: { other: Transaction; confidence: number }[] }[] = [];
  for (const tx of rows) {
    const { selfIban } = inferOneSidedTransfer(tx, lookups, cache);
    if (!selfIban) continue;
    const mirrors = [];
    for (const other of rows) {
      if (other.accounts_dimensions_id === tx.accounts_dimensions_id) continue;
      const claim = inferOneSidedTransfer(other, lookups, cache);
      if (claim.targetDimension !== tx.accounts_dimensions_id && !claim.ambiguousTargetDimensions?.includes(tx.accounts_dimensions_id)) continue;
      const match = getTransferPairCompatibility(tx, other, maxGap);
      if (match) mirrors.push({ other, confidence: match.confidence });
      else if (possibleFeePair(tx, other, maxGap)) mirrors.push({ other, confidence: 0 });
    }
    // A third-party payment can repeat its own statement IBAN. Keep its
    // duplicate/invoice analysis unless another leg claims this movement.
    // The zero-confidence inference still forbids a transfer to another bank.
    if (mirrors.length || !normalizeCompanyName(tx.bank_account_name ?? "") || !lookups.companyName ||
        sameCompanyIdentity(tx.bank_account_name, lookups.companyLegalName)) {
      conflicts.push({ tx, selfIban, mirrors });
    }
  }
  return conflicts;
}

export function getTransferPairCompatibility(
  txA: Transaction,
  txB: Transaction,
  maxGap: number,
): {
  confidence: number;
  reasons: string[];
  txAComparableAmount: number;
  conflictingComparableAmounts: boolean;
} | undefined {
  const reasons: string[] = [];
  let confidence = 0;
  const txAResolution = resolveOneSidedTransferAmount(txA);
  const txBResolution = resolveOneSidedTransferAmount(txB);
  // Pairing needs the API's explicit EUR base on each foreign leg. A rate
  // alone can value a one-sided transfer, but cannot prove these two legs
  // carry the same EUR booking. Keep uncertain reciprocal rows for review.
  const unprovenEurAmounts = !txAResolution.ok || !txBResolution.ok ||
    (txAResolution.currency !== "EUR" && txA.base_amount == null) ||
    (txBResolution.currency !== "EUR" && txB.base_amount == null);
  const txAComparableAmount = txAResolution.ok ? txAResolution.amountEur : comparableTransactionAmount(txA);
  const txBComparableAmount = txBResolution.ok ? txBResolution.amountEur : comparableTransactionAmount(txB);
  // Exact integer cents, not float subtraction — see sameAmountToTheCent.
  const nominalAmountsMatch = sameAmountToTheCent(txA.amount, txB.amount);
  const comparableAmountsMatch = sameAmountToTheCent(txAComparableAmount, txBComparableAmount);
  const hasMeaningfulComparableAmounts =
    !sameAmountToTheCent(txAComparableAmount, txA.amount) ||
    !sameAmountToTheCent(txBComparableAmount, txB.amount);
  const conflictingComparableAmounts =
    unprovenEurAmounts || (nominalAmountsMatch &&
    hasMeaningfulComparableAmounts &&
    !comparableAmountsMatch);

  if (nominalAmountsMatch) {
    if (!conflictingComparableAmounts) {
      confidence += 40;
      reasons.push("exact_amount");
    }
  } else if (comparableAmountsMatch && hasMeaningfulComparableAmounts) {
    confidence += 40;
    reasons.push("exact_base_amount");
  } else {
    return undefined;
  }

  // Pure-date UTC arithmetic via shared toUtcDay helper — stable
  // regardless of whether the input is YYYY-MM-DD or a full timestamp.
  const daysDiff = Math.abs((toUtcDay(txA.date) - toUtcDay(txB.date)) / 86_400_000);
  if (daysDiff === 0) {
    confidence += 20;
    reasons.push("same_date");
  } else if (daysDiff <= maxGap) {
    confidence += 10;
    reasons.push(`date_gap_${Math.round(daysDiff)}d`);
  } else {
    return undefined;
  }

  return {
    confidence,
    reasons,
    txAComparableAmount,
    conflictingComparableAmounts,
  };
}

export { businessDaysApart, WIDE_PAIR_MAX_BUSINESS_DAYS };

/**
 * The date gap allowed for pairing `a` with `b`: `maxGap`, or their calendar
 * gap when it exceeds `maxGap` but stays within `windowDays` and at most
 * {@link WIDE_PAIR_MAX_BUSINESS_DAYS} business days.
 */
export function transferPairDateAllowance(a: Transaction, b: Transaction, maxGap: number, windowDays: number): number {
  const days = Math.abs(toUtcDay(a.date) - toUtcDay(b.date)) / 86_400_000;
  if (days <= maxGap || days > windowDays || businessDaysApart(a.date, b.date) > WIDE_PAIR_MAX_BUSINESS_DAYS) return maxGap;
  return days;
}

/** Outcome of {@link evaluateTransferPair}. */
export type TransferPairEvaluation =
  | { kind: "rejected" }
  /** Missing or conflicting EUR evidence: never automatically one transfer. */
  | { kind: "conflicting_amounts"; confidence: number }
  | { kind: "admitted"; confidence: number; reasons: string[]; comparableAmount: number };

/**
 * Whether outgoing `txOut` and incoming `txIn` are one inter-account transfer
 * (Phase-1 C<->D pairing). The single predicate behind both the dry-run
 * admission and the execute-time re-check, so execute re-verifies exactly
 * what the dry run admitted, against fresh rows and account mapping.
 */
export function evaluateTransferPair(
  txOut: Transaction,
  txIn: Transaction,
  lookups: Pick<InterAccountMatchLookups, "ownIbanToDimension" | "dimensionToIban" | "ownIbansWithoutDimension" | "companyLegalName">,
  maxGap: number,
): TransferPairEvaluation {
  if (txOut.accounts_dimensions_id === txIn.accounts_dimensions_id) return { kind: "rejected" };
  // A trusted `x=i` leg is a proven external payment, on either side.
  if (isCamtCounterpartyIbanOmitted(txOut) || isCamtCounterpartyIbanOmitted(txIn)) return { kind: "rejected" };

  const compatibility = getTransferPairCompatibility(txOut, txIn, maxGap);
  if (!compatibility) return { kind: "rejected" };
  if (compatibility.conflictingComparableAmounts) return { kind: "conflicting_amounts", confidence: compatibility.confidence };

  let confidence = compatibility.confidence;
  const reasons = [...compatibility.reasons];
  const { ownIbanToDimension, dimensionToIban } = lookups;
  const outCounterpartyIban = counterpartyIbanOf(txOut);
  const inCounterpartyIban = counterpartyIbanOf(txIn);
  const inAccountIban = dimensionToIban.get(txIn.accounts_dimensions_id) ?? "";
  const outAccountIban = dimensionToIban.get(txOut.accounts_dimensions_id) ?? "";

  // Either leg may be deleted. A receipt naming the paying account cannot
  // establish that an equal debit on that account went to our company.
  if (!hasTransferPairOriginEvidence(txIn, txOut, lookups)) return { kind: "rejected" };

  const hasOutgoingIbanMatchesIncomingAccount =
    Boolean(outCounterpartyIban && outCounterpartyIban === inAccountIban);
  const hasIncomingIbanMatchesOutgoingAccount =
    Boolean(inCounterpartyIban && inCounterpartyIban === outAccountIban);
  const hasOutgoingCounterpartyIsOwnAccount =
    Boolean(outCounterpartyIban && ownIbanToDimension.has(outCounterpartyIban));
  const hasIncomingCounterpartyIsOwnAccount =
    Boolean(inCounterpartyIban && ownIbanToDimension.has(inCounterpartyIban));

  if (hasOutgoingIbanMatchesIncomingAccount) {
    confidence += 30;
    reasons.push("outgoing_iban_matches_incoming_account");
  }
  if (hasIncomingIbanMatchesOutgoingAccount) {
    confidence += 30;
    reasons.push("incoming_iban_matches_outgoing_account");
  }
  if (hasOutgoingCounterpartyIsOwnAccount && confidence <= 60) {
    confidence += 15;
    reasons.push("outgoing_counterparty_is_own_account");
  }
  if (hasIncomingCounterpartyIsOwnAccount && confidence <= 60) {
    confidence += 15;
    reasons.push("incoming_counterparty_is_own_account");
  }

  const hasCounterpartySignal =
    hasOutgoingIbanMatchesIncomingAccount ||
    hasIncomingIbanMatchesOutgoingAccount ||
    hasOutgoingCounterpartyIsOwnAccount ||
    hasIncomingCounterpartyIsOwnAccount;
  if (!hasCounterpartySignal || confidence < 50) return { kind: "rejected" };

  return { kind: "admitted", confidence: Math.min(confidence, 100), reasons, comparableAmount: compatibility.txAComparableAmount };
}

export function hasReciprocalOwnIbanEvidence(
  txA: Transaction,
  txB: Transaction,
  dimensionToIban: Map<number, string>,
): boolean {
  const txACounterpartyIban = counterpartyIbanOf(txA);
  const txBCounterpartyIban = counterpartyIbanOf(txB);
  const txAAccountIban = dimensionToIban.get(txA.accounts_dimensions_id) ?? "";
  const txBAccountIban = dimensionToIban.get(txB.accounts_dimensions_id) ?? "";

  return Boolean(
    txACounterpartyIban &&
    txBCounterpartyIban &&
    txAAccountIban &&
    txBAccountIban &&
    txACounterpartyIban === txBAccountIban &&
    txBCounterpartyIban === txAAccountIban
  );
}

export function getReciprocalTargetEvidence(
  txA: Transaction,
  txB: Transaction,
  txAInference: OneSidedInference,
  txBInference: OneSidedInference,
  dimensionToIban: Map<number, string>,
): { confidenceBonus: number; reasons: string[] } | undefined {
  if (hasReciprocalOwnIbanEvidence(txA, txB, dimensionToIban)) {
    return {
      confidenceBonus: 40,
      reasons: ["same_type_reciprocal_own_iban"],
    };
  }

  const mutuallyStrongOneSidedInference =
    txAInference.confidence >= 80 &&
    txBInference.confidence >= 80;

  if (mutuallyStrongOneSidedInference) {
    return {
      confidenceBonus: 20,
      reasons: ["same_type_reciprocal_target_inference"],
    };
  }

  return undefined;
}
