import { weaveFullRefIntoDescription } from "../bank-transaction-create.js";
import { buildCamtDescriptionWithMetadata, renderCamtDescriptionLegacyCut } from "../camt/duplicate-identity.js";
import type { CamtRenderEntry } from "../camt/types.js";
import { normalizeCamtDescriptionLineBreaks } from "../camt/marker-identity.js";
import {
  camtMarkerLine,
  exactWiseTag,
  firstSpaceToken,
  hasCamtMarkerLine,
  isStrictImporterWiseDescription,
  leadingWiseTag,
  wiseLegTagMatch,
  lenientWiseTag,
  mentionsCamtMarker,
  mentionsImporterMarker,
  mentionsWiseTag,
  parseDescription,
  renderCamtMarker,
  renderDescription,
  reviewedFx,
  reviewedWiseTagId,
  registrationWiseTag,
  signedDirectionMarker,
  startsWithMainWiseTag,
  startsWithReviewedTag,
  startsWithWiseCardTransaction,
  startsWithWiseFeeTag,
  startsWithWiseTag,
  stripImporterMarkerParts,
  trailingImporterMarker,
  wiseDirectionMarker,
  wiseActivityConflictKey,
  wiseFeeTagOf,
  wiseOppositeSide,
  wiseSignedDirection,
  wiseSnapshotMarker,
  wiseTagIdentity,
  wiseTagIdPart,
  withoutReviewedMarker,
  withoutCamtMarkerLine,
  withoutCamtMarkerLineStrict,
  withoutDirectionMarker,
  withoutLeadingWiseTag,
  type ParsedDescription,
} from "../ledger-markers/description-codec.js";
import { reviewedFxNarrative } from "../wise/activity-identity.js";
import { withWiseSourceDirection } from "../wise/preflight.js";
import { wiseFeeDocumentNumber } from "../wise/projection.js";
import { GOLDEN_CASES, V1_GOLDEN } from "./camt-marker-golden.js";
import { ORACLES } from "./marker-reader-oracles.js";

// Descriptions for the description-codec proofs (refactor step B1): every
// marker family the writers produce, rendered by the production writers
// where one exists, plus malformed and adversarial shapes. Test-only data.

const golden = (name: keyof typeof GOLDEN_CASES): CamtRenderEntry => GOLDEN_CASES[name]!;

function camtDescriptions(): string[] {
  const out: string[] = Object.values(V1_GOLDEN).filter((value): value is string => value !== null);
  for (const name of Object.keys(GOLDEN_CASES) as Array<keyof typeof GOLDEN_CASES>) {
    const entry = golden(name);
    const variants: CamtRenderEntry[] = [
      entry,
      { ...entry, direction: "CRDT" },
      { ...entry, source: "lhv", bank_reference: "LHVT1234567890", settlement_time: "2026-03-02T10:15:30+02:00" },
      { ...entry, source: "lhv", bank_reference: "LHVT1234567890", structured_reference: true, reference_number: "1234567" },
      { ...entry, leg_index: 1, leg_count: 3 },
      { ...entry, instruction_id: "4711", structured_reference: true },
    ];
    for (const variant of variants) {
      out.push(
        buildCamtDescriptionWithMetadata(variant.description, variant) ?? "",
        buildCamtDescriptionWithMetadata(variant.description, variant, { omitCounterpartyIban: true }) ?? "",
        renderCamtDescriptionLegacyCut(variant.description, variant) ?? "",
      );
    }
  }
  return out;
}

function wiseDescriptions(): string[] {
  const out: string[] = [];
  const ids = ["TRANSFER-123456789", "CARD_TRANSACTION-987654", "BANK_DETAILS_PAYMENT_RETURN-77", "TRANSFER-1:USD", "TRANSFER-1:USD-2", "TRANSFER-5:EUR-3"];
  for (const id of ids) {
    for (const direction of ["IN", "OUT"] as const) {
      out.push(
        withWiseSourceDirection(`WISE:${id}`, direction),
        withWiseSourceDirection(`WISE:${id} Näide OÜ (Groceries)`, direction),
        withWiseSourceDirection(`WISE:${id} Merchant Ltd [100.5 USD @ 1.0843]`, direction),
        withWiseSourceDirection(`${wiseFeeDocumentNumber(id)} Wise teenustasu`, "OUT"),
        withWiseSourceDirection(`WISE:${id} [wise_reviewed] ${reviewedFxNarrative({ currency: "USD", amount: "12.34" })} Merchant`, direction),
        withWiseSourceDirection(`WISE:${id} [wise_reviewed] Merchant`, direction),
        withWiseSourceDirection(`WISE:${id} [wise_reviewed] ${reviewedFxNarrative({ currency: "EUR", amount: "1.00" })}`, direction),
      );
    }
  }
  const longRef = "LHVPAYMENTREFERENCE-0000000000/1234";
  for (const base of [...out]) out.push(weaveFullRefIntoDescription(base, longRef));
  return out;
}

function wovenCamtDescriptions(camt: readonly string[]): string[] {
  return camt.flatMap(description => [
    weaveFullRefIntoDescription(description, "RF18539007547034/99"),
    weaveFullRefIntoDescription(description, "X".repeat(25)),
  ]);
}

const SIG = "0123456789abcdef";
const CAMT = "[e-arveldaja-mcp:camt";

/** Malformed, adversarial and boundary shapes. */
export const ADVERSARIAL_DESCRIPTIONS: readonly string[] = [
  "", " ", "\n", "plain text", "LY:OR-EVN9C76R7A", "FX:123", "LY:MONTH:ABC123:2026-01", "LY-FX:ABC:USD:2026-01-31",
  "BANK:STMT-1", "DIV-2026-01-31-5", "PKM-2026-01", "YEC-RESULT-2025",
  `LY:OR-EVN9C76R7A [source_direction=OUT]`, `FX:123\n${CAMT} br=AB dir=DBIT sig=${SIG}]`,
  // Marker-shaped narrative, truncated and doubled markers, unknown keys.
  `Arve [source_direction=IN] makstud`, `Arve\n${CAMT} br=AB dir=DBIT sig=${SIG}] lõpp`,
  `${CAMT} br=AB dir=CRDT`, `x\n${CAMT}`, `x\n${CAMT}]`, `x\n${CAMT} ]`, `x\n${CAMT}  ]`, `x\n${CAMT}\t]`,
  `x\n${CAMT}\nbr=AB]`, `x\n${CAMT} \n]`, `x\n${CAMT} br=AB\n]`, `x\n${CAMT} br=A]B]`,
  `x\n${CAMT} br=AB dir=DBIT sig=${SIG}]\n${CAMT} br=CD dir=CRDT sig=${SIG}]`,
  `x [source_direction=IN] [source_direction=OUT]`, `WISE:TRANSFER-1 x [source_direction=OUT] [source_direction=IN]`,
  `WISE:TRANSFER-1 WISE:TRANSFER-2 x [source_direction=IN]`, `WISE:FEE:WISE:FEE:TRANSFER-1 [source_direction=OUT]`,
  `x\n${CAMT} foo=bar zz=1 br=AB unknown dir=DBIT sig=${SIG} m=AbCdEfGhIjK]`,
  `x\n${CAMT} br=AB dir=DBIT dir=CRDT sig=${SIG}]`, `x\n${CAMT} s=${SIG} d=CRDT]`, `x\n${CAMT} S=${SIG.toUpperCase()} D=crdt]`,
  `x\n${CAMT} br=AB dir=DBIT sig=${SIG}0]`, `x\n${CAMT} br=AB dir=DBIT sig=${SIG.slice(0, 15)}]`,
  `x\n${CAMT} entry_sig=${SIG} source_direction=CRDT]`, `x\n${CAMT} src=lhv t=00abcd l=1/2 r=p br=LHVT1 d=DBIT s=${SIG}]`,
  `x\n${CAMT} x=i x=i b=AAAAAAAAAAAAAAAAAAAAAA d=DBIT s=${SIG}]`, `x\n${CAMT} x=i=1 dir=DBIT sig=${SIG}]`,
  `x\n${CAMT} brh=sha256:${"ab".repeat(32)} iban=EE471000001020145685 dir=DBIT sig=${SIG}]`,
  `x\n${CAMT} bank_ref_number=AB bank_ref_hash=sha256:${"cd".repeat(32)} bank_account_no=EE47 source_direction=CRDT entry_sig=${SIG}]`,
  // Case variants.
  `x\n[E-ARVELDAJA-MCP:CAMT br=AB dir=DBIT sig=${SIG}]`, `x\n[e-arveldaja-mcp:CAMT br=AB DIR=dbit SIG=${SIG}]`,
  `WISE:TRANSFER-1 x [SOURCE_DIRECTION=in]`, `wise:transfer-1 x [source_direction=OUT]`, `Wise:FEE:TRANSFER-1 [source_direction=OUT]`,
  `WISE:TRANSFER-1 x [source_direction=Out]`,
  // Encoded line breaks.
  `x&#10;${CAMT} br=AB dir=DBIT sig=${SIG}]`, `x&#xA;${CAMT} br=AB dir=DBIT sig=${SIG}]`, `x&#x0a;${CAMT} br=AB dir=CRDT sig=${SIG}]`,
  `x\n${CAMT} br=A&#10;B dir=DBIT sig=${SIG}]`, `x&#10;${CAMT}&#10;br=AB]`,
  // Whitespace around and inside markers.
  `x\n${CAMT} br=AB dir=DBIT sig=${SIG}]   `, `x\n${CAMT} br=AB dir=DBIT sig=${SIG}]\n\n`, `x  \n${CAMT}  br=AB   dir=DBIT\tsig=${SIG}  ]`,
  `x\r\n${CAMT} br=AB dir=DBIT sig=${SIG}]`, `x\n\n${CAMT} br=AB dir=DBIT sig=${SIG}]`, `\n${CAMT} br=AB dir=DBIT sig=${SIG}]`,
  ` ${CAMT} br=AB dir=DBIT sig=${SIG}]`, `${CAMT} br=AB dir=DBIT sig=${SIG}]`, `x ${CAMT} br=AB dir=DBIT sig=${SIG}]`,
  `WISE:TRANSFER-1 x [source_direction=IN]  \n`, `WISE:TRANSFER-1 x\t[source_direction=IN]`, `WISE:TRANSFER-1  x  [source_direction=IN]`,
  ` WISE:TRANSFER-1 x [source_direction=IN]`, `WISE: TRANSFER-1 x [source_direction=IN]`, `WISE:FEE: TRANSFER-1 x [source_direction=OUT]`,
  `\tWISE:FEE:\tTRANSFER-1 [wise_reviewed] [source_direction=OUT]`,
  // Glued tokens.
  `WISE:TRANSFER-1[source_direction=IN]`, `WISE:[source_direction=IN]`, `WISE:FEE:[source_direction=OUT]`, `WISE:FEE:`, `WISE:`,
  `WISE: [source_direction=IN]`, `WISE:X [source_direction=IN]\n${CAMT} br=AB dir=CRDT sig=${SIG}]`,
  `x\n${CAMT} br=AB [source_direction=IN]`, `WISE:TRANSFER-1 y\n${CAMT} br=AB [source_direction=OUT]`,
  `x\n${CAMT} br=AB dir=DBIT sig=${SIG}] [source_direction=IN]`, `WISE:TRANSFER-1 x [source_direction=IN]\n${CAMT} sig=${SIG} d=DBIT]`,
  // Reviewed marker forms.
  `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.34 [source_direction=OUT]`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.34[source_direction=OUT]`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.34`, `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.345 x`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed]  fx=USD:12.34 x`, `WISE:CARD_TRANSACTION-1  [wise_reviewed] fx=USD:12.34 x`,
  `WISE:CARD_TRANSACTION-1 [WISE_REVIEWED] fx=USD:12.34 x`, `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=usd:12.34 x`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:012.34 x`, `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:0.00 x`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed]fx=USD:12.34 x`, `WISE:CARD_TRANSACTION-01 [wise_reviewed] fx=USD:12.34 x`,
  `WISE:FEE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.34 x`, `WISE:CARD_TRANSACTION-1 [wise_reviewed]\tfx=USD:12.34 x`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:12.34\tx`, `WISE:CARD_TRANSACTION-1 x [wise_reviewed] fx=USD:12.34 y`,
  `[wise_reviewed] fx=USD:12.34 WISE:CARD_TRANSACTION-1`, `WISE:CARD_TRANSACTION-1 [wise_reviewed]`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed][wise_reviewed] x`, `WISE:CARD_TRANSACTION-1 [wise_reviewed] [wise_reviewed] fx=USD:1.00 x`,
  // Opposite side forms.
  `WISE:TRANSFER-1 A [100 EUR @ 0.909] [source_direction=OUT]`, `WISE:TRANSFER-1 A\n[100 EUR @ 0.909]`,
  `WISE:TRANSFER-1 [1.5 USD @ ${"9".repeat(41)}]`, `WISE:TRANSFER-1 [1 usd @ 1] [2 GBP @ 3]`, `x [100 EUR @ 0.909]`,
  // Strict importer tags.
  `WISE:TRANSFER-1234567890123456789 x [source_direction=IN]`, `WISE:TRANSFER-12345678901234567890 x [source_direction=IN]`,
  `WISE:TRANSFER-1:usd x [source_direction=IN]`, `WISE:TRANSFER-1:USD-x x [source_direction=IN]`, `WISE:TRANSFER-1 [source_direction=IN] `,
  `WISE:TRANSFER-1 a\n${CAMT} br=AB]\nb [source_direction=IN]`, `WISE:FEE:TRANSFER-1 Wise teenustasu [source_direction=OUT] `,
  `WISE:TRANSFER-1\tx [source_direction=IN]`, `WISE:TRANSFER-1\nx [source_direction=IN]`, `WISE:FEE: TRANSFER-1 [source_direction=OUT]`,
  `WISE:CARD_TRANSACTION-1 [wise_reviewed]x [source_direction=OUT]`, `WISE:CARD_TRANSACTION-1 [wise_reviewed][source_direction=OUT]`,
  ` WISE:TRANSFER-1 [wise_reviewed] x`, ` WISE:FEE:TRANSFER-1 x [source_direction=OUT]`, `WISE:CARD_TRANSACTION-[source_direction=OUT]`,
  `WISE:TRANSFER-0 x [source_direction=IN]`, `WISE:TRANSFER-1:EUR-2 x [source_direction=IN]`, `WISE:TRANSFER-1:EUR x`, `WISE:TRANSFER-1:EURO x`,
];

/** Deterministic random concatenations of marker fragments (mulberry32). */
export function fuzzDescriptions(count: number, seed = 0x5eed): string[] {
  const fragments = [
    "WISE:", "WISE:FEE:", "wise:", "FEE:", "fee:", "Wise:", "WISE:fee:", "[Source_Direction=OUT]", "[source_direction=in]", "[WISE_REVIEWED]",
    "[E-arveldaja-mcp:camt", "[e-arveldaja-mcp:CAMT", "\n[e-arveldaja-mcp:camt br=AB]", "\n[E-ARVELDAJA-MCP:CAMT br=AB]", " [", "TRANSFER-1", "CARD_TRANSACTION-2", ":USD", ":EUR-2", " ", "  ", "\t", "\n", "\r", "&#10;", "&#xA;",
    "[source_direction=IN]", "[source_direction=OUT]", "[SOURCE_DIRECTION=in]", "[wise_reviewed]", "fx=USD:12.34", "fx=EUR:1.00",
    CAMT, "[E-ARVELDAJA-MCP:CAMT", " br=AB", " b=AAAAAAAAAAAAAAAAAAAAAA", " iban=EE47", " dir=DBIT", " d=CRDT", ` sig=${SIG}`, ` s=${SIG}`,
    " src=lhv", " t=00abcd", " l=1/2", " r=p", " x=i", " m=Zz", "]", "[", "=", "x", "Arve 7", "Näide OÜ", "😀", "[100 EUR @ 0.909]", "LY:", "FX:",
  ];
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from({ length: count }, () => {
    const length = 1 + Math.floor(random() * 10);
    return Array.from({ length }, () => fragments[Math.floor(random() * fragments.length)]!).join("");
  });
}

/**
 * Overlapping and nested marker lines (Astra B1): an earlier marker-shaped line
 * whose `\s+` crosses the line break into a later one, in every case order,
 * joined by a real or entity-encoded line break, with direction markers and
 * Wise tags around them. Exhaustive over the small part lists.
 */
export function overlappingMarkerDescriptions(): string[] {
  const prefixes = [CAMT, "[E-ARVELDAJA-MCP:CAMT", "[e-arveldaja-mcp:CAMT", "[E-arveldaja-mcp:camt"];
  const bodies = ["", " br=AB", ` br=AB d=DBIT s=${SIG}`, " br=AB [source_direction=IN", " and more text", " ["];
  const closers = ["]", "", "] ", "]\n"];
  const joins = ["\n", "&#10;", "&#xA;", " ", "\n\n", "\r\n"];
  const heads = ["", "x", "WISE:TRANSFER-1 ", "A".repeat(20)];
  const tails = ["", " [source_direction=OUT]", "\n[source_direction=IN]"];
  const lines = prefixes.flatMap(prefix => bodies.flatMap(body => closers.map(closer => prefix + body + closer)));
  const out: string[] = [];
  for (const head of heads) for (const first of lines) for (const join of joins) {
    for (const second of [`${CAMT} br=AB]`, `${CAMT} br=AB d=DBIT s=${SIG}]`, `[E-ARVELDAJA-MCP:CAMT br=AB]`, `${CAMT}\n${CAMT} br=CD]`]) {
      for (const tail of tails) out.push(head + (head ? "\n" : "") + first + join + second + tail);
    }
  }
  return out;
}

/** Every synthetic description, deduplicated. */
export function syntheticMarkerDescriptions(): string[] {
  const camt = camtDescriptions();
  return [...new Set([...camt, ...wovenCamtDescriptions(camt), ...wiseDescriptions(), ...ADVERSARIAL_DESCRIPTIONS,
    ...overlappingMarkerDescriptions(), ...fuzzDescriptions(4000)])];
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/**
 * How each view is built: "parse" views are computed from the parts, so their
 * oracle check proves the parse; "shim" views keep the reader's own grammar,
 * so their check only pins the move.
 */
export type ViewKind = "parse" | "shim";

/** Every reader view against its oracle for one description: [check, kind, oracle, codec]. */
export function viewChecks(description: string): Array<[string, ViewKind, unknown, unknown]> {
  const d = description;
  const ci = { caseInsensitive: true, decodeLineBreaks: false };
  const reviewKey = lenientWiseTag(d)?.id ?? "CARD_TRANSACTION-1";
  // matchesWiseLegIdentity (wise/projection.ts:546): the upper-cased first token against the row's own prefix.
  const legTag = (d.trim().split(/\s+/)[0] ?? "").toUpperCase();
  const identity = ORACLES.wiseTagIdentity(d);
  const legPrefix = identity ? `WISE:${identity.leg === "fee" ? "FEE:" : ""}${identity.id.toUpperCase()}` : "WISE:TRANSFER-1";
  const decoded = normalizeCamtDescriptionLineBreaks(d);
  // wise/projection.ts applies wiseTagIdPart and wiseFeeTagOf to a wiseTag result; the raw text widens the input.
  const wiseTagOrText = ORACLES.wiseTag(d) ?? d;
  const firstToken = d.trim().split(/\s+/)[0] ?? "";
  return [
    ["round_trip", "parse", d, renderDescription(parseDescription(d))],
    ["signedDirection", "parse", ORACLES.signedDirection(d), signedDirectionMarker(d)],
    ["camtBodyDirectionReader", "parse", ORACLES.camtBodyDirectionReader(d), camtMarkerLine(d, ci)?.body],
    // The live callers decode `&#10;` first (bank-transaction-direction.ts, tools/crud/transactions.ts since 0.52.1):
    // the same readers compared on the text those callers pass.
    ["signedDirectionDecoded", "parse", ORACLES.signedDirection(decoded), signedDirectionMarker(decoded)],
    ["camtBodyDirectionReaderDecoded", "parse", ORACLES.camtBodyDirectionReader(decoded), camtMarkerLine(decoded, ci)?.body],
    ["camtMarkerCrudDecoded", "parse", ORACLES.camtMarkerCrud(decoded), camtMarkerLine(decoded, ci)?.marker],
    ["withoutCamtCrudDecoded", "parse", ORACLES.withoutCamtCrud(decoded), withoutCamtMarkerLine(decoded)],
    ["wiseDirectionCiDecoded", "parse", ORACLES.wiseDirectionCi(decoded), wiseDirectionMarker(decoded)],
    ["withoutDirectionDecoded", "parse", ORACLES.withoutDirection(decoded), withoutDirectionMarker(decoded)],
    ["camtMarkerCrud", "parse", ORACLES.camtMarkerCrud(d), camtMarkerLine(d, ci)?.marker],
    ["camtBodyInterAccount", "parse", ORACLES.camtBodyInterAccount(d), camtMarkerLine(d, { caseInsensitive: true, decodeLineBreaks: true })?.body],
    ["camtBodyMarkerIdentity", "parse", ORACLES.camtBodyMarkerIdentity(d), camtMarkerLine(d, { caseInsensitive: false, decodeLineBreaks: true })?.body],
    ["camtMarkerDuplicateIdentity", "parse", ORACLES.camtMarkerDuplicateIdentity(d), camtMarkerLine(d, { caseInsensitive: false, decodeLineBreaks: true })?.marker],
    ["stripCamtDescriptionMetadata", "parse", ORACLES.stripCamtDescriptionMetadata(d), withoutCamtMarkerLineStrict(d)],
    ["camtPresentSnapshot", "shim", ORACLES.camtPresentSnapshot(d), hasCamtMarkerLine(d)],
    ["wiseDirectionSnapshot", "parse", ORACLES.wiseDirectionSnapshot(d), wiseSignedDirection(d)],
    ["wiseSnapshot", "shim", ORACLES.wiseSnapshot(d), wiseSnapshotMarker(d)],
    ["wiseSnapshotDecoded", "shim", ORACLES.wiseSnapshot(decoded), wiseSnapshotMarker(decoded)],
    ["wiseDirectionCi", "parse", ORACLES.wiseDirectionCi(d), wiseDirectionMarker(d)],
    ["wiseDirectionCs", "parse", ORACLES.wiseDirectionCs(d), wiseDirectionMarker(d, { caseSensitive: true })],
    ["wiseFeeOutExact", "parse", ORACLES.wiseFeeOutExact(d), wiseDirectionMarker(d, { caseSensitive: true, allowTrailingWhitespace: false }) === "OUT"],
    ["withoutDirection", "parse", ORACLES.withoutDirection(d), withoutDirectionMarker(d)],
    ["withoutDirectionIn", "parse", ORACLES.withoutDirectionIn(d), withoutDirectionMarker(d, "IN")],
    ["withoutCamtCrud", "parse", ORACLES.withoutCamtCrud(d), withoutCamtMarkerLine(d)],
    ["wisePrefixPresent", "shim", ORACLES.wisePrefixPresent(d), leadingWiseTag(d) !== undefined],
    ["withoutWisePrefix", "shim", ORACLES.withoutWisePrefix(d), withoutLeadingWiseTag(d)],
    ["stripWisePrefix", "parse", ORACLES.stripWisePrefix(d), withoutDirectionMarker(withoutLeadingWiseTag(d)).trim()],
    ["lenientWiseTag", "shim", ORACLES.lenientWiseTag(d), lenientWiseTag(d)],
    ["wiseTag", "shim", ORACLES.wiseTag(d), exactWiseTag(d)],
    ["wiseTagIdentity", "shim", ORACLES.wiseTagIdentity(d), wiseTagIdentity(d)],
    ["wiseLegTagMatch", "shim", ORACLES.wiseLegTagMatch(legTag, legPrefix), wiseLegTagMatch(legTag, legPrefix)],
    ["wisePrefixCrud", "shim", ORACLES.wisePrefixCrud(d), leadingWiseTag(d)],
    ["wisePrefixCrudDecoded", "shim", ORACLES.wisePrefixCrud(decoded), leadingWiseTag(decoded)],
    ["firstSpaceToken", "shim", ORACLES.firstSpaceToken(d), firstSpaceToken(d)],
    ["reviewedWiseTagId", "shim", ORACLES.reviewedWiseTagId(d), reviewedWiseTagId(d)],
    ["reviewedDraftPrefix", "shim", ORACLES.reviewedDraftPrefix(d, reviewKey), startsWithReviewedTag(d, reviewKey)],
    ["mainWiseTagStart", "shim", ORACLES.mainWiseTagStart(d), startsWithMainWiseTag(d)],
    ["cardTransactionTag", "parse", ORACLES.cardTransactionTag(d), startsWithWiseCardTransaction(d)],
    ["registrationWiseTag", "parse", ORACLES.registrationWiseTag(d), registrationWiseTag(d)],
    ["strictOtherWiseTag", "parse", ORACLES.strictOtherWiseTag(d), isStrictImporterWiseDescription(d)],
    ["reviewedFx", "parse", ORACLES.reviewedFx(d), reviewedFx(d)],
    ["wiseOppositeSide", "shim", ORACLES.wiseOppositeSide(d), wiseOppositeSide(d)],
    ["trailingImporterMarker", "shim", ORACLES.trailingImporterMarker(d), trailingImporterMarker(d)],
    ["mentionsCamt", "shim", ORACLES.mentionsCamt(d), mentionsCamtMarker(d)],
    ["mentionsImporterMarker", "shim", ORACLES.mentionsImporterMarker(decoded), mentionsImporterMarker(decoded)],
    ["startsWithWiseFeeCs", "shim", ORACLES.startsWithWiseFeeCs(d), startsWithWiseFeeTag(d)],
    ["wiseTagIdPart", "shim", ORACLES.wiseTagIdPart(wiseTagOrText), wiseTagIdPart(wiseTagOrText)],
    ["wiseFeeTagOf", "shim", ORACLES.wiseFeeTagOf(wiseTagOrText), wiseFeeTagOf(wiseTagOrText)],
    ["wiseActivityConflictKey", "shim", ORACLES.wiseActivityConflictKey(d), wiseActivityConflictKey(d)],
    ["wiseActivityConflictKeyToken", "shim", ORACLES.wiseActivityConflictKey(firstToken), wiseActivityConflictKey(firstToken)],
    ["withoutReviewedMarker", "shim", ORACLES.withoutReviewedMarker(d), withoutReviewedMarker(d)],
    ["startsWithWiseCi", "shim", ORACLES.startsWithWiseCi(d), startsWithWiseTag(d, false)],
    ["startsWithWiseCs", "shim", ORACLES.startsWithWiseCs(d), startsWithWiseTag(d, true)],
    ["mentionsWise", "shim", ORACLES.mentionsWise(d), mentionsWiseTag(d)],
    ["stripImporterMarkers", "parse", ORACLES.stripImporterMarkers(d), stripImporterMarkerParts(d)],
    ["stripImporterMarkersWisePrefix", "parse", ORACLES.stripImporterMarkers(d, { wisePrefix: true }), stripImporterMarkerParts(d, { wisePrefix: true })],
  ];
}

/** Round trip and every reader view against its oracle: the checks that differ, with both values. Empty = agreement. */
export function codecDifferences(description: string, checks = viewChecks(description)): string[] {
  return checks.filter(([, , oracle, codec]) => !same(oracle, codec))
    .map(([name, , oracle, codec]) => `${name}: oracle ${JSON.stringify(oracle ?? null)} codec ${JSON.stringify(codec ?? null)}`);
}

/**
 * Where the parsed parts read a description differently from a reader, by
 * finding. Each is recorded, not fixed (the views reproduce the reader):
 * - F1 an upper-case CAMT prefix; F2 an encoded line break; F3 a CAMT line
 *   in mid-text (see the codec tests);
 * - F6 leading whitespace, or whitespace after `WISE:`, before the tag;
 * - F11 a marker glued to the tag: the tag readers' `\S+` runs into it, the
 *   parse reads the marker as the trailer;
 * - F12 `[source_direction=…]` ending a CAMT marker body: the parse reads a
 *   CAMT part, the direction readers a direction;
 * - F13 `WISE:FEE:` with no ID on the tag (whitespace or the end follows): the
 *   parse reads a main-leg tag with ID `FEE:`; `wiseTag` (when an ID follows
 *   the whitespace) and `^WISE:(?!FEE:)` read a fee tag or none;
 * - F14 a non-space whitespace (tab, line break) after the tag: `split(" ")`
 *   keeps it in the token, the parse ends the tag there;
 * - F15 text glued after `[wise_reviewed]`: executor.ts:357 still sees the
 *   reviewed draft, the parse (and executor.ts:323) do not;
 * - F16 a bare `WISE:` with no ID: `split(" ")[0]` gives `WISE:`, the parse
 *   no tag (it never equals a `WISE:{id}` the callers compare with).
 */
export type PartFinding = "F1" | "F2" | "F3" | "F6" | "F11" | "F12" | "F13" | "F14" | "F15" | "F16";

function trailerLength(parts: ParsedDescription): number {
  if (parts.direction) {
    const { lead, key, value, trail } = parts.direction;
    return lead.length + key.length + value.length + 3 + trail.length;
  }
  return parts.camt ? parts.camt.lead.length + renderCamtMarker(parts.camt).length + parts.camt.trail.length : 0;
}

/** Each parse part against the readers of that part: `unexpected` differences fail, `findings` are the recorded ones. */
export function parsePartDivergences(description: string): { unexpected: string[]; findings: Array<{ finding: PartFinding; check: string }> } {
  const d = description;
  const parts = parseDescription(d);
  const { wise, direction, reviewed, camt } = parts;
  const headLength = d.length - trailerLength(parts);
  const crosses = (token: string | undefined) => token !== undefined && d.startsWith(token) && token.length > headLength;
  const entity = /&#(?:10|x0*a);/i.test(d);
  const upperCase = camt !== undefined && camt.prefix !== "[e-arveldaja-mcp:camt";
  const exactTag = wise && wise.prefix === "WISE:" && (wise.fee === "" || wise.fee === "FEE:") ? wise.tag : undefined;
  const directionExact = direction && direction.key === "source_direction" && (direction.value === "IN" || direction.value === "OUT")
    ? direction.value : undefined;
  const leadingSpace = /^\s/.test(d);
  const firstToken = firstSpaceToken(d);
  const wiseFirstToken = firstToken?.startsWith("WISE:") ? firstToken : undefined;
  const draftKey = wise && wise.fee === "" ? wise.id : lenientWiseTag(d)?.id;
  const feeAsId = wise !== undefined && wise.fee === "" && wise.id.toUpperCase() === "FEE:";

  const checks: Array<[string, unknown, unknown, PartFinding | undefined]> = [
    ["wise.tag vs WISE_IDENTITY_PREFIX", /^WISE:(?:FEE:)?\S+/i.exec(d)?.[0], wise?.tag,
      crosses(/^WISE:(?:FEE:)?\S+/i.exec(d)?.[0]) ? "F11" : undefined],
    ["wise.tag vs wiseTag", ORACLES.wiseTag(d), exactTag,
      crosses(ORACLES.wiseTag(d)) ? "F11" : feeAsId ? "F13" : undefined],
    ["wise.tag vs wiseTagIdentity", ORACLES.wiseTagIdentity(d), wise ? wiseTagIdentity(wise.tag) : undefined,
      leadingSpace ? "F6" : crosses(d.trim().split(/\s+/)[0]) ? "F11" : undefined],
    ["wise.tag vs split(\" \")[0]", wiseFirstToken, wise?.prefix === "WISE:" ? wise.tag : undefined,
      crosses(wiseFirstToken) ? "F11" : wiseFirstToken !== undefined && /[^\S ]/.test(wiseFirstToken) ? "F14"
        : wiseFirstToken === "WISE:" ? "F16" : undefined],
    ["wise.leg vs WISE:(?!FEE:)", ORACLES.mainWiseTagStart(d), wise?.leg === "main",
      crosses(/^WISE:\S+/i.exec(d)?.[0]) ? "F11" : feeAsId ? "F13" : undefined],
    ["direction vs /i readers", ORACLES.wiseDirectionCi(d), direction?.value, camt ? "F12" : undefined],
    ["direction vs case-sensitive reader", ORACLES.wiseDirectionCs(d), directionExact, camt ? "F12" : undefined],
    ["direction vs executor.ts:517", ORACLES.wiseFeeOutExact(d), directionExact === "OUT" && direction!.trail === "", camt ? "F12" : undefined],
    ["reviewed vs reviewedTag", ORACLES.reviewedWiseTagId(d), reviewed && wise ? wise.fee + wise.id : undefined,
      leadingSpace || /^WISE:\s/i.test(d) ? "F6" : undefined],
    ["reviewed vs executor.ts:357", draftKey === undefined ? false : ORACLES.reviewedDraftPrefix(d, draftKey),
      !!reviewed && wise?.prefix === "WISE:" && wise.fee === "" && wise.id === draftKey && wise.separator === " " && reviewed.raw === "[wise_reviewed]",
      draftKey !== undefined && /^\S/.test(d.slice(`WISE:${draftKey} [wise_reviewed]`.length)) ? "F15" : undefined],
    ["camt vs /i raw readers", ORACLES.camtBodyDirectionReader(d) !== undefined, camt !== undefined, undefined],
    ["camt vs marker-identity", ORACLES.camtBodyMarkerIdentity(d) !== undefined, camt !== undefined, upperCase ? "F1" : entity ? "F2" : undefined],
    ["camt vs inter-account-matcher", ORACLES.camtBodyInterAccount(d) !== undefined, camt !== undefined, entity ? "F2" : undefined],
    ["camt vs snapshot presence", ORACLES.camtPresentSnapshot(d), camt !== undefined, entity ? "F2" : camt === undefined ? "F3" : undefined],
  ];
  const unexpected: string[] = [];
  const findings: Array<{ finding: PartFinding; check: string }> = [];
  for (const [check, reader, part, allowed] of checks) {
    if (same(reader, part)) continue;
    if (allowed) findings.push({ finding: allowed, check });
    else unexpected.push(`${check}: reader ${JSON.stringify(reader ?? null)} parse ${JSON.stringify(part ?? null)}`);
  }
  return { unexpected, findings };
}
