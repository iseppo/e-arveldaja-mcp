import { weaveFullRefIntoDescription } from "../bank-transaction-create.js";
import { buildCamtDescriptionWithMetadata, renderCamtDescriptionLegacyCut } from "../camt/duplicate-identity.js";
import type { CamtRenderEntry } from "../camt/types.js";
import {
  camtMarkerLine,
  hasCamtMarkerLine,
  isStrictImporterWiseDescription,
  leadingWiseTag,
  lenientWiseTag,
  mentionsCamtMarker,
  mentionsWiseTag,
  parseDescription,
  renderDescription,
  reviewedFx,
  reviewedWiseTagId,
  registrationWiseTag,
  signedDirectionMarker,
  startsWithWiseTag,
  stripImporterMarkerParts,
  trailingImporterMarker,
  wiseDirectionMarker,
  wiseOppositeSide,
  wiseSignedDirection,
  withoutCamtMarkerLine,
  withoutDirectionMarker,
  withoutLeadingWiseTag,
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
  `WISE:TRANSFER-0 x [source_direction=IN]`, `WISE:TRANSFER-1:EUR-2 x [source_direction=IN]`, `WISE:TRANSFER-1:EUR x`, `WISE:TRANSFER-1:EURO x`,
];

/** Deterministic random concatenations of marker fragments (mulberry32). */
export function fuzzDescriptions(count: number, seed = 0x5eed): string[] {
  const fragments = [
    "WISE:", "WISE:FEE:", "wise:", "FEE:", "TRANSFER-1", "CARD_TRANSACTION-2", ":USD", ":EUR-2", " ", "  ", "\t", "\n", "\r", "&#10;", "&#xA;",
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

/** Every synthetic description, deduplicated. */
export function syntheticMarkerDescriptions(): string[] {
  const camt = camtDescriptions();
  return [...new Set([...camt, ...wovenCamtDescriptions(camt), ...wiseDescriptions(), ...ADVERSARIAL_DESCRIPTIONS, ...fuzzDescriptions(4000)])];
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/**
 * Round trip and every reader view against its oracle for one description:
 * the names of the checks that differ, with both values. Empty = agreement.
 */
export function codecDifferences(description: string): string[] {
  const d = description;
  const ci = { caseInsensitive: true, decodeLineBreaks: false };
  const checks: Array<[string, unknown, unknown]> = [
    ["round_trip", d, renderDescription(parseDescription(d))],
    ["signedDirection", ORACLES.signedDirection(d), signedDirectionMarker(d)],
    ["camtBodyDirectionReader", ORACLES.camtBodyDirectionReader(d), camtMarkerLine(d, ci)?.body],
    ["camtMarkerCrud", ORACLES.camtMarkerCrud(d), camtMarkerLine(d, ci)?.marker],
    ["camtBodyDayReconciliation", ORACLES.camtBodyDayReconciliation(d), camtMarkerLine(d, { caseInsensitive: false, decodeLineBreaks: false })?.body],
    ["camtBodyInterAccount", ORACLES.camtBodyInterAccount(d), camtMarkerLine(d, { caseInsensitive: true, decodeLineBreaks: true })?.body],
    ["camtBodyMarkerIdentity", ORACLES.camtBodyMarkerIdentity(d), camtMarkerLine(d, { caseInsensitive: false, decodeLineBreaks: true })?.body],
    ["camtMarkerDuplicateIdentity", ORACLES.camtMarkerDuplicateIdentity(d), camtMarkerLine(d, { caseInsensitive: false, decodeLineBreaks: true })?.marker],
    ["camtPresentSnapshot", ORACLES.camtPresentSnapshot(d), hasCamtMarkerLine(d)],
    ["wiseDirectionSnapshot", ORACLES.wiseDirectionSnapshot(d), wiseSignedDirection(d)],
    ["wiseDirectionCi", ORACLES.wiseDirectionCi(d), wiseDirectionMarker(d)],
    ["wiseDirectionCs", ORACLES.wiseDirectionCs(d), wiseDirectionMarker(d, { caseSensitive: true })],
    ["wiseFeeOutExact", ORACLES.wiseFeeOutExact(d), wiseDirectionMarker(d, { caseSensitive: true, allowTrailingWhitespace: false }) === "OUT"],
    ["withoutDirection", ORACLES.withoutDirection(d), withoutDirectionMarker(d)],
    ["withoutDirectionIn", ORACLES.withoutDirectionIn(d), withoutDirectionMarker(d, "IN")],
    ["withoutCamtCrud", ORACLES.withoutCamtCrud(d), withoutCamtMarkerLine(d)],
    ["wisePrefixPresent", ORACLES.wisePrefixPresent(d), leadingWiseTag(d) !== undefined],
    ["withoutWisePrefix", ORACLES.withoutWisePrefix(d), withoutLeadingWiseTag(d)],
    ["stripWisePrefix", ORACLES.stripWisePrefix(d), withoutDirectionMarker(withoutLeadingWiseTag(d)).trim()],
    ["lenientWiseTag", ORACLES.lenientWiseTag(d), lenientWiseTag(d)],
    ["reviewedWiseTagId", ORACLES.reviewedWiseTagId(d), reviewedWiseTagId(d)],
    ["registrationWiseTag", ORACLES.registrationWiseTag(d), registrationWiseTag(d)],
    ["strictOtherWiseTag", ORACLES.strictOtherWiseTag(d), isStrictImporterWiseDescription(d)],
    ["reviewedFx", ORACLES.reviewedFx(d), reviewedFx(d)],
    ["wiseOppositeSide", ORACLES.wiseOppositeSide(d), wiseOppositeSide(d)],
    ["trailingImporterMarker", ORACLES.trailingImporterMarker(d), trailingImporterMarker(d)],
    ["mentionsCamt", ORACLES.mentionsCamt(d), mentionsCamtMarker(d)],
    ["startsWithWiseCi", ORACLES.startsWithWiseCi(d), startsWithWiseTag(d, false)],
    ["startsWithWiseCs", ORACLES.startsWithWiseCs(d), startsWithWiseTag(d, true)],
    ["mentionsWise", ORACLES.mentionsWise(d), mentionsWiseTag(d)],
    ["stripImporterMarkers", ORACLES.stripImporterMarkers(d), stripImporterMarkerParts(d)],
    ["stripImporterMarkersWisePrefix", ORACLES.stripImporterMarkers(d, { wisePrefix: true }), stripImporterMarkerParts(d, { wisePrefix: true })],
  ];
  return checks.filter(([, oracle, codec]) => !same(oracle, codec))
    .map(([name, oracle, codec]) => `${name}: oracle ${JSON.stringify(oracle ?? null)} codec ${JSON.stringify(codec ?? null)}`);
}
