import type { ApiResponse } from "./types/api.js";
import type { CreateBankTransactionPayload, CreateBankTransactionRequest } from "./types/mutations.js";
import { signedBankTransactionDirection, type BankTransactionDirection } from "./bank-transaction-direction.js";
import { canonicalRefNumber } from "./ref-number.js";
import { normalizeCamtDescriptionLineBreaks } from "./camt/marker-identity.js";
import { mentionsCamtMarker, mentionsImporterMarker, trailingImporterMarker, withoutImporterMarkerOpenings } from "./ledger-markers/description-codec.js";

// The e-arveldaja backend caps a stored transaction `description`. Weaving an
// over-cap reference into a near-max description must never push the result past
// this length (it would risk an upstream rejection or an overflowed/evicted
// metadata marker). Defined locally to avoid a circular import from
// camt-import.ts, which declares the same value.
export const TRANSACTION_DESCRIPTION_MAX_LENGTH = 150;

/**
 * Whether a source reference carries text no bank reference has: a line break
 * (also entity-encoded, `&#10;` / `&#xA;`, as the marker readers decode it), a
 * CAMT importer marker or a Wise `[source_direction=…]` marker. Woven into a
 * description, such a reference could pose as the row's own importer marker.
 */
export function refNumberCarriesImporterMarker(ref: string | null | undefined): boolean {
  const decoded = normalizeCamtDescriptionLineBreaks(ref ?? "");
  return /[\r\n]/.test(decoded) || mentionsImporterMarker(decoded);
}

/**
 * External reference text with everything `refNumberCarriesImporterMarker` refuses taken out (astra r2, B3): line
 * breaks (also entity-encoded) become spaces and every `[source_direction=…` / `[e-arveldaja-mcp:camt…` opening is
 * removed until none is left. The Wise importer stores this form, so an over-cap reference can always be woven and
 * its stored prefix is recognised as cut, instead of being dropped and leaving no trace of the clipping.
 */
export function withoutImporterMarkerText(ref: string): string {
  let cleaned = ref;
  while (refNumberCarriesImporterMarker(cleaned)) {
    cleaned = withoutImporterMarkerOpenings(normalizeCamtDescriptionLineBreaks(cleaned).replace(/[\r\n]+/g, " "));
  }
  return cleaned === ref ? ref : cleaned.replace(/\s+/g, " ").trim();
}

/**
 * Weave the full (pre-truncation) reference into `description` so it survives a
 * `ref_number` cap — but ONLY when it is not already present, and inserted
 * BEFORE any trailing direction marker so the end-anchored regexes in
 * `bankTransactionDirection` still resolve the statement direction.
 *
 * Length budget (`maxLength`, default `TRANSACTION_DESCRIPTION_MAX_LENGTH`): if
 * the woven result would exceed the budget it is NOT woven — the original
 * `description` is returned unchanged. Losing the extra ref chars (the ref is
 * still recoverable, capped, in `ref_number`) is an acceptable fail-safe; a
 * backend rejection or a broken/evicted marker is not. A reference that carries
 * importer-marker text (`refNumberCarriesImporterMarker`, e.g. from a hostile
 * statement) is never woven, for the same reason.
 */
export function weaveFullRefIntoDescription(
  description: string | null | undefined,
  fullRef: string,
  maxLength: number = TRANSACTION_DESCRIPTION_MAX_LENGTH,
): string {
  const current = description ?? "";
  if (current.includes(fullRef) || refNumberCarriesImporterMarker(fullRef)) return current;
  const woven = weaveRefBeforeTrailingMarker(current, fullRef);
  return woven.length <= maxLength ? woven : current;
}

function weaveRefBeforeTrailingMarker(current: string, fullRef: string): string {
  // A trailing signed-direction marker that `bankTransactionDirection` matches with
  // END-ANCHORED regexes: the Wise `[source_direction=IN|OUT]` tag or the
  // `[e-arveldaja-mcp:camt …]` marker. Any preceding whitespace/newline is captured
  // so that reweaving text keeps the marker's own anchor intact (the camt regex
  // requires a newline or start-of-string immediately before it).
  const markerMatch = trailingImporterMarker(current);
  if (markerMatch) {
    const head = current.slice(0, markerMatch.index).trimEnd();
    const tail = markerMatch.text;
    if (head === "") {
      // A marker-only (empty-narrative) description. The camt read-side regexes
      // anchor the marker to `(?:^|\n)`, so once the ref takes the start-of-string
      // slot the marker MUST be pushed onto its own line or the anchor breaks and
      // the entry's sig/bank_ref/source_direction become invisible (→ re-import /
      // double booking). A leading `\n` restores the anchor. The Wise marker has
      // no such preceding-char requirement (it needs a `WISE:` prefix a
      // marker-only string never carries), so a plain concat stays correct there.
      const isCamtMarker = mentionsCamtMarker(tail);
      if (isCamtMarker && !tail.includes("\n")) {
        return `${fullRef}\n${tail.replace(/^\s+/, "")}`;
      }
      return `${fullRef}${tail}`;
    }
    return `${head} ${fullRef}${tail}`;
  }
  return current === "" ? fullRef : `${current} ${fullRef}`;
}

/** The `ref_number` and `description` a create payload is stored with (see {@link effectiveBankTransactionFields}). */
export interface EffectiveBankTransactionFields {
  ref_number: string | undefined;
  description: string | undefined;
  /** The reference was longer than `REF_NUMBER_MAX_LENGTH`: `ref_number` holds only its prefix. */
  reference_clipped: boolean;
}

/**
 * The fields the write boundary stores for a payload, PURE: the reference
 * canonicalized to the cap and, when cut, the full reference woven into the
 * description (when it fits and carries no marker text). Shared by
 * `createBankTransaction`, the Wise stored-row precondition and the preview.
 */
export function effectiveBankTransactionFields(
  payload: { ref_number?: string | null; description?: string | null },
): EffectiveBankTransactionFields {
  const canonicalRef = canonicalRefNumber(payload.ref_number);
  const description = canonicalRef.truncated && canonicalRef.full
    ? weaveFullRefIntoDescription(payload.description ?? undefined, canonicalRef.full, TRANSACTION_DESCRIPTION_MAX_LENGTH)
    : payload.description ?? undefined;
  return { ref_number: canonicalRef.value, description, reference_clipped: canonicalRef.truncated };
}

/**
 * Whether a stored row's `ref_number` is only the prefix of a longer reference
 * (Astra high B3, owner decision 2026-12-17): a cap-length reference that the
 * description continues, as the write boundary weaves the full (or, for Wise,
 * the fitting part of the) reference just before the trailing importer marker.
 * Such a reference is not complete evidence: it never scores as a reference
 * match nor satisfies an exact-match rule. No marker of its own: the weave is
 * the evidence. A reference the text does not continue past the cap is never
 * clipped.
 */
export function bankReferenceClipped(tx: { ref_number?: string | null; description?: string | null }): boolean {
  return clippedReferenceText(tx) !== undefined;
}

/**
 * The woven text that continues a clipped `ref_number` (see {@link bankReferenceClipped}): from the stored prefix
 * up to the trailing importer marker, or undefined when the row is not clipped. update_transaction re-weaves it
 * into a new description so a narrative edit never turns the prefix into a complete reference (astra r2, B3).
 */
export function clippedReferenceText(tx: { ref_number?: string | null; description?: string | null }): string | undefined {
  const ref = (tx.ref_number ?? "").trim();
  if (ref === "") return undefined;
  const description = tx.description ?? "";
  const marker = trailingImporterMarker(description);
  const head = (marker ? description.slice(0, marker.index) : description).trimEnd();
  for (let at = head.indexOf(ref); at >= 0; at = head.indexOf(ref, at + 1)) {
    if (at > 0 && !/\s/.test(head[at - 1]!)) continue;
    // The text from here is a longer reference whose cut is this ref_number (a
    // cut that ended on a space is stored trimmed).
    const continued = canonicalRefNumber(head.slice(at));
    if (continued.truncated && continued.value?.trimEnd() === ref) return head.slice(at);
  }
  return undefined;
}

export interface BankTransactionCreateApi {
  transactions: {
    create(payload: CreateBankTransactionPayload): Promise<ApiResponse>;
  };
}

/**
 * Single boundary for creating bank transactions.
 *
 * The e-arveldaja backend derives the cash-account (e.g. 1020) debit/credit leg
 * from the stored API `type` at confirmation time: `type="D"` books the cash on
 * the DEBIT side ("Laekumine" / money in), `type="C"` on the CREDIT side
 * ("Tasumine" / money out). On the write path `type` is therefore NOT a cosmetic
 * transport discriminator — it must reflect the true statement direction, or
 * every incoming row is booked backwards (cash on the wrong side, counter-account
 * reversed). Forcing `type="C"` unconditionally caused exactly that regression in
 * 0.22.0; this boundary restores the historical directional mapping.
 *
 * Direction comes from the explicit `direction` argument when the caller knows it
 * (CAMT/Wise importers pass their parsed statement direction), otherwise it is
 * derived from the payload's signed source metadata via
 * `signedBankTransactionDirection` (never from a `type` the input carries at runtime). Unknown falls back to `"C"` — the historical
 * default for manually-created rows with no direction signal.
 */
export function createBankTransaction(
  api: BankTransactionCreateApi,
  input: CreateBankTransactionRequest,
  direction?: BankTransactionDirection,
): Promise<ApiResponse> {
  // `input` cannot carry a caller-supplied `type` — CreateBankTransactionRequest
  // omits it, so raw `type` is un-passable at compile time. The API `type` is
  // derived here from the explicit direction / signed source_direction marker.
  const resolved = direction ?? signedBankTransactionDirection(input);
  const type = resolved === "incoming" ? "D" : "C";
  const payload = input;

  // Canonicalize the source reference to the backend cap. On truncation, weave
  // the full reference into the description (before any trailing direction
  // marker) so the complete value is still recoverable from the ledger.
  const effective = effectiveBankTransactionFields(payload);

  return api.transactions.create({
    ...payload,
    ...(payload.ref_number !== undefined ? { ref_number: effective.ref_number } : {}),
    ...(effective.description !== undefined ? { description: effective.description } : {}),
    type,
  });
}
