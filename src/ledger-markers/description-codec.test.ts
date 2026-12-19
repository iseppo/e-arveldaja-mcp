import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { buildCamtDescriptionWithMetadata } from "../camt/duplicate-identity.js";
import { extractCamtDescriptionMetadata } from "../camt/marker-identity.js";
import { GOLDEN_CASES, V1_GOLDEN } from "../__fixtures__/camt-marker-golden.js";
import {
  ADVERSARIAL_DESCRIPTIONS,
  codecDifferences,
  fuzzDescriptions,
  parsePartDivergences,
  syntheticMarkerDescriptions,
  viewChecks,
} from "../__fixtures__/marker-descriptions.js";
import { ORACLES } from "../__fixtures__/marker-reader-oracles.js";
import { sweepChunks } from "../__fixtures__/sweep-chunks.js";
import {
  camtMarkerLine,
  exactWiseTag,
  isWiseJournalLabel,
  unsuffixedMainWiseId,
  wiseJournalLabel,
  firstSpaceToken,
  hasCamtMarkerLine,
  leadingWiseTag,
  lenientWiseTag,
  parseDescription,
  renderDescription,
  reviewedFx,
  reviewedWisePayrollPurpose,
  reviewedWiseTagId,
  signedDirectionMarker,
  startsWithMainWiseTag,
  startsWithReviewedTag,
  stripImporterMarkerParts,
  trailingImporterMarker,
  wiseDirectionMarker,
  wiseLegTagMatch,
  wiseTagIdentity,
  withoutCamtMarkerLineStrict,
  withoutDirectionMarker,
  WISE_PURPOSE_ADVANCE_OR_OTHER_TAG,
  type ParsedDescription,
} from "./description-codec.js";

const SIG = "0123456789abcdef";
const CAMT = "[e-arveldaja-mcp:camt";

function failuresOver(descriptions: readonly string[]): string[] {
  return descriptions.flatMap(description => codecDifferences(description).map(diff => `${JSON.stringify(description)} ${diff}`));
}

// Either assertion can run first or alone. Retain the failures, never the reader objects.
function once<T>(compute: () => T) {
  let result: T | undefined;
  return () => result ??= compute();
}

const parity = process.env.TEST_PURE_PARITY === "1";
const descriptions = Object.freeze(syntheticMarkerDescriptions());
const secondSeed = Object.freeze(fuzzDescriptions(3000, 0xc0dec));
const corpus = Object.freeze([...descriptions, ...secondSeed]);
if (parity) deepStrictEqual(corpus, [...syntheticMarkerDescriptions(), ...fuzzDescriptions(3000, 0xc0dec)]);

function compareViews(values: readonly string[]) {
  return once(() => {
    const all: string[] = [];
    const parse: string[] = [];
    for (const description of values) {
      const checks = viewChecks(description);
      const differences = codecDifferences(description, checks);
      for (const diff of differences) all.push(`${JSON.stringify(description)} ${diff}`);
      for (const [name, kind, oracle, codec] of checks) {
        if (kind === "parse" && JSON.stringify(oracle ?? null) !== JSON.stringify(codec ?? null)) {
          parse.push(`${JSON.stringify(description)} ${name}`);
        }
      }
      if (parity) {
        deepStrictEqual(differences, codecDifferences(description));
        deepStrictEqual(checks, viewChecks(description));
      }
    }
    return { all, parse };
  });
}
const chunks = sweepChunks(descriptions, 3000).map(({ start, end, values }) => ({ start, end, compare: compareViews(values) }));
const second = { start: descriptions.length, end: corpus.length, compare: compareViews(secondSeed) };

describe("description codec: byte identity", () => {
  it.each(Object.keys(V1_GOLDEN).filter(name => V1_GOLDEN[name] !== null))("V1 golden %s round-trips", (name) => {
    const description = V1_GOLDEN[name]!;
    expect(renderDescription(parseDescription(description))).toBe(description);
    // V1 left an entry with neither a reference nor an IBAN unmarked.
    expect(parseDescription(description).camt !== undefined).toBe(!name.startsWith("refless_no_iban"));
  });

  it.each(Object.keys(GOLDEN_CASES))("current renderer output for golden %s round-trips", (name) => {
    const entry = GOLDEN_CASES[name]!;
    for (const options of [{}, { omitCounterpartyIban: true }]) {
      const description = buildCamtDescriptionWithMetadata(entry.description, entry, options) ?? "";
      expect(renderDescription(parseDescription(description))).toBe(description);
    }
  });

  it("the synthetic, adversarial and fuzzed corpus contains over 3000 descriptions", () => {
    expect(descriptions.length).toBeGreaterThan(3000);
  });

  for (const { start, end, compare } of chunks) {
    it(`descriptions [${start}, ${end}) round-trip and every reader view equals its oracle`, () => {
      expect(compare().all).toEqual([]);
    });
  }

  it("a second fuzz seed agrees too", () => {
    expect(second.compare().all).toEqual([]);
  });

  it("CAMT metadata is delegated unchanged to marker-identity", () => {
    for (const description of descriptions) {
      const camt = parseDescription(description).camt;
      if (camt) expect(camt.metadata).toEqual(extractCamtDescriptionMetadata(description));
    }
  });
});

describe("description codec: the owner's Wise payroll answer (Astra high M2)", () => {
  const answered = (word: string, fx = "") => `WISE:TRANSFER-101 [wise_reviewed] ${fx}${word ? word + " " : ""}Mari Maasikas [source_direction=OUT]`;

  it("the advance_or_other tag leaves every existing reader's decision unchanged", () => {
    const tagged = [answered(WISE_PURPOSE_ADVANCE_OR_OTHER_TAG), answered(WISE_PURPOSE_ADVANCE_OR_OTHER_TAG, "fx=USD:12.34 "),
      `WISE:TRANSFER-101 [wise_reviewed] ${WISE_PURPOSE_ADVANCE_OR_OTHER_TAG} [source_direction=OUT]`];
    expect(failuresOver(tagged)).toEqual([]);
    const plain = answered("");
    const tag = answered(WISE_PURPOSE_ADVANCE_OR_OTHER_TAG);
    for (const reader of ["signedDirection", "reviewedWiseTagId", "strictOtherWiseTag", "wiseTag", "startsWithWiseCs", "firstSpaceToken"] as const) {
      expect(ORACLES[reader](tag), reader).toEqual(ORACLES[reader](plain));
    }
    expect(ORACLES.reviewedDraftPrefix(tag, "TRANSFER-101")).toBe(true);
  });

  it("reads the answer only from its reserved place", () => {
    expect(reviewedWisePayrollPurpose(answered("palk"))).toBe("salary");
    expect(reviewedWisePayrollPurpose(answered(WISE_PURPOSE_ADVANCE_OR_OTHER_TAG))).toBe("advance_or_other");
    expect(reviewedWisePayrollPurpose(answered("palk", "fx=USD:12.34 "))).toBe("salary");
    expect(reviewedWisePayrollPurpose(answered(""))).toBeUndefined();
    expect(reviewedWisePayrollPurpose(answered("Palk"))).toBeUndefined();
    expect(reviewedWisePayrollPurpose(answered("palkade"))).toBeUndefined();
    expect(reviewedWisePayrollPurpose(`WISE:TRANSFER-101 Mari ${WISE_PURPOSE_ADVANCE_OR_OTHER_TAG} [source_direction=OUT]`)).toBeUndefined();
    expect(reviewedWisePayrollPurpose(`WISE:FEE:TRANSFER-101 [wise_reviewed] palk [source_direction=OUT]`)).toBeUndefined();
    expect(reviewedWisePayrollPurpose("palk")).toBeUndefined();
  });
});

describe("description codec: parts", () => {
  it("reads every CAMT marker form with field names and order as written", () => {
    const keysOf = (description: string) => parseDescription(description).camt?.tokens.map(token => token.key ?? "?").join(" ");
    expect(keysOf(V1_GOLDEN.issue_example!)).toBe("br iban dir sig"); // C0
    expect(keysOf(V1_GOLDEN.long_non_hex_ref!)).toBe("h i d s"); // H
    const forms = new Set(descriptions.map(keysOf));
    for (const form of [
      "br iban dir sig", "br iban dir instr sig", "br i d s", "b i d s", "h i d s", "b x d s", "br x d s",
      "br iban dir src t sig", "br iban dir src r sig", "br iban dir l sig", "b i d l s", "brh iban dir sig",
      "bank_ref_number bank_ref_hash bank_account_no source_direction entry_sig", "? ? br ? dir sig ?",
    ]) expect(forms).toContain(form);
  });

  it("splits a Wise description into tag, reviewed marker, fx, narrative and direction", () => {
    const description = "WISE:CARD_TRANSACTION-9 [wise_reviewed] fx=USD:12.34 Wise fee not separated (included) Shop [source_direction=OUT]";
    expect(parseDescription(description)).toEqual({
      wise: { prefix: "WISE:", fee: "", id: "CARD_TRANSACTION-9", separator: " ", tag: "WISE:CARD_TRANSACTION-9", leg: "main" },
      reviewed: { raw: "[wise_reviewed]", separator: " " },
      reviewedFx: { raw: "fx=USD:12.34", separator: " ", currency: "USD", amount: "12.34" },
      narrative: "Wise fee not separated (included) Shop",
      direction: { lead: " ", key: "source_direction", value: "OUT", trail: "", direction: "OUT" },
    } satisfies ParsedDescription);
  });

  it("reads a fee leg with a split-leg suffix", () => {
    const parts = parseDescription("WISE:FEE:TRANSFER-1:USD-2 Wise teenustasu [source_direction=OUT]");
    expect(parts.wise).toMatchObject({ leg: "fee", id: "TRANSFER-1:USD-2", tag: "WISE:FEE:TRANSFER-1:USD-2" });
    expect(parts.narrative).toBe("Wise teenustasu");
  });

  it("reads the LHV marker extensions in place", () => {
    const description = `Arve\n${CAMT} br=LHVT1 i=EE47 d=DBIT src=lhv t=37v09u l=1/2 r=p s=${SIG}]`;
    const camt = parseDescription(description).camt!;
    expect(camt.tokens.map(token => [token.key, token.value])).toEqual([
      ["br", "LHVT1"], ["i", "EE47"], ["d", "DBIT"], ["src", "lhv"], ["t", "37v09u"], ["l", "1/2"], ["r", "p"], ["s", SIG],
    ]);
    expect(camt.lead).toBe("\n");
    expect(parseDescription(description).narrative).toBe("Arve");
  });

  it("leaves marker-shaped text outside its position in the narrative", () => {
    for (const description of [
      "Arve [source_direction=IN] makstud",
      `Arve\n${CAMT} br=AB dir=DBIT sig=${SIG}] lõpp`,
      "Makse WISE:TRANSFER-1 [wise_reviewed] fx=USD:1.00",
      `x ${CAMT} br=AB dir=DBIT sig=${SIG}]`,
    ]) {
      expect(parseDescription(description)).toEqual({ narrative: description });
    }
  });

  it("keeps a doubled marker's inner copy in the narrative", () => {
    const parts = parseDescription("x [source_direction=IN] [source_direction=OUT]");
    expect(parts.narrative).toBe("x [source_direction=IN]");
    expect(parts.direction?.direction).toBe("OUT");
  });

  it("renders edited parts back into the same layout", () => {
    const parts = parseDescription(V1_GOLDEN.short_text!);
    expect(renderDescription({ ...parts, narrative: "Arve 8" })).toBe(V1_GOLDEN.short_text!.replace("Arve 7", "Arve 8"));
  });

  it("treats Lightyear and FX document-number keys in a description as narrative", () => {
    for (const description of ["LY:OR-EVN9C76R7A", "FX:123", "LY:MONTH:ABC:2026-01", "LY-FX:ABC:USD:2026-01-31"]) {
      expect(parseDescription(description)).toEqual({ narrative: description });
    }
  });
});

// Places where today's readers disagree with each other or with the parsed
// parts. Recorded, not fixed: the codec views reproduce each reader exactly
// (see the differential test above); converging them is a behaviour change
// for a later step. Each test pins the readers (oracles), the parse and the
// codec view the reader moves onto.
describe("description codec: Astra review pins", () => {
  // B1: an upper-case marker-shaped line before the real marker. `\s+` can
  // cross the line break, so a case-exact reader must search case-exactly.
  it.each([
    ["LF", "\n"],
    ["&#10;", "&#10;"],
  ])("B1 a case-exact reader finds the lower-case marker after an upper-case line (%s)", (_name, join) => {
    const description = `[E-ARVELDAJA-MCP:CAMT${join}${CAMT} br=AB]`;
    expect(ORACLES.camtMarkerDuplicateIdentity(description)).toBe(`${CAMT} br=AB]`);
    expect(camtMarkerLine(description, { caseInsensitive: false, decodeLineBreaks: true })?.marker).toBe(`${CAMT} br=AB]`);
    expect(camtMarkerLine(description, { caseInsensitive: false, decodeLineBreaks: true })?.body).toBe("br=AB");
    expect(withoutCamtMarkerLineStrict(description)).toBe("[E-ARVELDAJA-MCP:CAMT");
    expect(extractCamtDescriptionMetadata(description).bank_ref_number).toBe("AB");
  });

  it("B1 the /i readers keep taking both lines as one marker (master behaviour)", () => {
    const description = `[E-ARVELDAJA-MCP:CAMT\n${CAMT} br=AB]`;
    expect(camtMarkerLine(description, { caseInsensitive: true, decodeLineBreaks: false })?.marker).toBe(ORACLES.camtMarkerCrud(description));
  });

  it("suffixCurrency of a split Wise tag is read as master read it", () => {
    expect(wiseLegTagMatch("WISE:TRANSFER-1:USD-2", "WISE:TRANSFER-1")).toEqual({ suffixCurrency: "USD" });
    expect(wiseLegTagMatch("WISE:TRANSFER-1:USD", "WISE:TRANSFER-1")).toEqual({ suffixCurrency: "USD" });
    expect(wiseLegTagMatch("WISE:TRANSFER-1", "WISE:TRANSFER-1")).toEqual({ suffixCurrency: undefined });
    expect(wiseLegTagMatch("WISE:TRANSFER-1:usd-2", "WISE:TRANSFER-1")).toBeUndefined();
    expect(ORACLES.wiseLegTagMatch("WISE:TRANSFER-1:USD-2", "WISE:TRANSFER-1")).toEqual({ suffixCurrency: "USD" });
  });

  it("the crud marker check compares the same prefix string as master", () => {
    for (const d of ["WISE:TRANSFER-1:USD-2 x", "wise:fee:TRANSFER-1 y", "WISE:FEE:", " WISE:X"]) {
      expect(leadingWiseTag(d)).toBe(ORACLES.wisePrefixCrud(d));
    }
  });
});

describe("description codec: reader disagreements (findings)", () => {
  const findingsOf = (description: string) => parsePartDivergences(description).findings.map(item => item.finding);

  it("F1 case: an upper-case CAMT marker gives a direction to bankTransactionDirection but is unreadable to marker-identity", () => {
    const description = `x\n[E-ARVELDAJA-MCP:CAMT br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.signedDirection(description)).toBe("DBIT");
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBeUndefined();
    expect(ORACLES.camtPresentSnapshot(description)).toBe(true);
    expect(parseDescription(description).camt?.prefix).toBe("[E-ARVELDAJA-MCP:CAMT");
    expect(signedDirectionMarker(description)).toBe("DBIT");
    expect(camtMarkerLine(description, { caseInsensitive: false, decodeLineBreaks: true })).toBeUndefined();
    expect(findingsOf(description)).toEqual(["F1"]);
  });

  // These are the raw-text readers. Production callers decode `&#10;` first
  // since 0.52.1 (bank-transaction-direction.ts, the crud strip), so live they
  // agree with marker-identity; the divergence is only between raw views.
  it("F2 encoded line break: on the raw text marker-identity reads `&#10;[…camt …]`, the raw direction and crud-marker regexes do not", () => {
    const description = `x&#10;${CAMT} br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(ORACLES.camtBodyInterAccount(description)).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(ORACLES.signedDirection(description)).toBeUndefined();
    expect(ORACLES.camtMarkerCrud(description)).toBeUndefined();
    expect(parseDescription(description)).toEqual({ narrative: description });
    expect(signedDirectionMarker(description)).toBeUndefined();
    expect(camtMarkerLine(description, { caseInsensitive: false, decodeLineBreaks: true })?.body).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(camtMarkerLine(description, { caseInsensitive: true, decodeLineBreaks: false })).toBeUndefined();
    expect(findingsOf(description)).toEqual(["F2", "F2", "F2"]);
  });

  it("F3 presence: the material snapshot sees a CAMT line anywhere, the end-anchored readers only at the end", () => {
    const description = `Arve\n${CAMT} br=AB dir=DBIT sig=${SIG}] lõpp`;
    expect(ORACLES.camtPresentSnapshot(description)).toBe(true);
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBeUndefined();
    expect(parseDescription(description).camt).toBeUndefined();
    expect(hasCamtMarkerLine(description)).toBe(true);
    expect(findingsOf(description)).toEqual(["F3"]);
    const wiseAfterCamtLine = `WISE:TRANSFER-1 a\n${CAMT} br=AB]\nb [source_direction=IN]`;
    expect(ADVERSARIAL_DESCRIPTIONS).toContain(wiseAfterCamtLine);
    expect(ORACLES.signedDirection(wiseAfterCamtLine)).toBe("IN");
    expect(ORACLES.camtPresentSnapshot(wiseAfterCamtLine)).toBe(true); // snapshot then skips the Wise reading
    expect(parseDescription(wiseAfterCamtLine)).toMatchObject({
      wise: { tag: "WISE:TRANSFER-1" }, narrative: `a\n${CAMT} br=AB]\nb`, direction: { value: "IN" },
    });
    expect(signedDirectionMarker(wiseAfterCamtLine)).toBe("IN");
    expect(hasCamtMarkerLine(wiseAfterCamtLine)).toBe(true);
    expect(findingsOf(wiseAfterCamtLine)).toEqual(["F3"]);
  });

  it("F4 Wise direction case: projection.ts:459 is case-sensitive, :910 and bankTransactionDirection are not", () => {
    const description = "WISE:TRANSFER-1 x [SOURCE_DIRECTION=in]";
    expect(ORACLES.wiseDirectionCs(description)).toBeUndefined();
    expect(ORACLES.wiseDirectionCi(description)).toBe("in");
    expect(ORACLES.signedDirection(description)).toBe("IN");
    expect(parseDescription(description).direction).toEqual({ lead: " ", key: "SOURCE_DIRECTION", value: "in", trail: "", direction: "IN" });
    expect(wiseDirectionMarker(description, { caseSensitive: true })).toBeUndefined();
    expect(wiseDirectionMarker(description)).toBe("in");
    expect(signedDirectionMarker(description)).toBe("IN");
  });

  it("F5 trailing whitespace: executor.ts:517 needs the fee marker at the very end, every other reader allows whitespace", () => {
    const description = "WISE:FEE:TRANSFER-1 Wise teenustasu [source_direction=OUT] ";
    expect(ADVERSARIAL_DESCRIPTIONS).toContain(description);
    expect(ORACLES.wiseFeeOutExact(description)).toBe(false);
    expect(ORACLES.wiseDirectionCs(description)).toBe("OUT");
    expect(parseDescription(description).direction).toMatchObject({ value: "OUT", trail: " " });
    expect(wiseDirectionMarker(description, { caseSensitive: true, allowTrailingWhitespace: false })).toBeUndefined();
    expect(wiseDirectionMarker(description, { caseSensitive: true })).toBe("OUT");
  });

  it("F6 Wise tag: the lenient reader (projection parseWiseTag, executor activityTagKey) accepts leading whitespace, the others do not", () => {
    const description = " WISE:TRANSFER-1 x [source_direction=IN]";
    expect(ORACLES.lenientWiseTag(description)?.id).toBe("TRANSFER-1");
    expect(ORACLES.wiseTag(description)).toBeUndefined();
    expect(ORACLES.wiseTagIdentity(description)).toEqual({ leg: "main", id: "TRANSFER-1" });
    expect(ORACLES.wisePrefixPresent(description)).toBe(false);
    expect(ORACLES.signedDirection(description)).toBeUndefined();
    expect(parseDescription(description).wise).toBeUndefined();
    expect(lenientWiseTag(description)?.id).toBe("TRANSFER-1");
    expect(wiseTagIdentity(description)).toEqual({ leg: "main", id: "TRANSFER-1" });
    expect(signedDirectionMarker(description)).toBeUndefined();
    expect(findingsOf(description)).toEqual(["F6"]);
  });

  it("F7 glued marker: direction readers read `WISE:X[source_direction=IN]`, the crud strip removes it as part of the tag", () => {
    const description = "WISE:TRANSFER-1[source_direction=IN]";
    expect(ORACLES.signedDirection(description)).toBe("IN");
    expect(ORACLES.stripImporterMarkers(description, { wisePrefix: true })).toEqual({ text: "", markerDirections: [] });
    expect(ORACLES.lenientWiseTag(description)?.id).toBe("TRANSFER-1[source_direction=IN]");
    expect(parseDescription(description)).toMatchObject({ wise: { id: "TRANSFER-1" }, narrative: "", direction: { value: "IN" } });
    expect(signedDirectionMarker(description)).toBe("IN");
    expect(stripImporterMarkerParts(description, { wisePrefix: true })).toEqual({ text: "", markerDirections: [] });
  });

  it("F8 loose CAMT marker: the reference weave treats a marker without a line anchor as trailing, the readers do not", () => {
    const description = `x ${CAMT} br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.trailingImporterMarker(description)?.index).toBe(1);
    expect(ORACLES.camtBodyDirectionReader(description)).toBeUndefined();
    expect(ORACLES.camtPresentSnapshot(description)).toBe(false);
    expect(parseDescription(description)).toEqual({ narrative: description });
    expect(trailingImporterMarker(description)?.index).toBe(1);
  });

  it("F9 nested marker: a CAMT line whose body ends in `[source_direction=…` is both a CAMT marker and a Wise direction", () => {
    const description = `WISE:TRANSFER-1 y\n${CAMT} br=AB [source_direction=OUT]`;
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBe("br=AB [source_direction=OUT");
    expect(ORACLES.wiseDirectionCs(description)).toBe("OUT");
    expect(ORACLES.signedDirection(description)).toBe("OUT");
    const parts = parseDescription(description);
    expect(parts.direction).toBeUndefined();
    expect(parts.camt?.tokens.map(token => token.text)).toEqual(["br=AB", "[source_direction=OUT"]);
    expect(wiseDirectionMarker(description, { caseSensitive: true })).toBe("OUT");
    expect(signedDirectionMarker(description)).toBe("OUT");
    expect(findingsOf(description)).toEqual(["F12", "F12", "F12"]);
  });

  it("F10 reviewed marker case: executor.ts:323 reads `[WISE_REVIEWED]`, activity-identity reviewedFxOf does not", () => {
    const description = "WISE:CARD_TRANSACTION-1 [WISE_REVIEWED] fx=USD:12.34 x [source_direction=OUT]";
    expect(ORACLES.reviewedWiseTagId(description)).toBe("CARD_TRANSACTION-1");
    expect(ORACLES.reviewedFx(description)).toBeUndefined();
    expect(parseDescription(description)).toMatchObject({ reviewed: { raw: "[WISE_REVIEWED]" }, reviewedFx: { currency: "USD", amount: "12.34" } });
    expect(reviewedWiseTagId(description)).toBe("CARD_TRANSACTION-1");
    expect(reviewedFx(description)).toBeUndefined();
    expect(findingsOf(description)).toEqual([]);
  });

  it("F11 glued marker versus the tag readers: `\\S+` runs into the marker, the parse reads it as the trailer", () => {
    const description = "WISE:TRANSFER-1[source_direction=IN]";
    expect(/^WISE:(?:FEE:)?\S+/i.exec(description)?.[0]).toBe(description);
    expect(ORACLES.wiseTag(description)).toBe(description);
    // bank-posting-duplicate-guard: the marker becomes part of the Wise ID.
    expect(ORACLES.wiseTagIdentity(description)).toEqual({ leg: "main", id: "TRANSFER-1[source_direction=IN]" });
    expect(ORACLES.firstSpaceToken(description)).toBe(description);
    expect(parseDescription(description).wise?.tag).toBe("WISE:TRANSFER-1");
    expect(leadingWiseTag(description)).toBe(description);
    expect(exactWiseTag(description)).toBe(description);
    expect(wiseTagIdentity(description)).toEqual({ leg: "main", id: "TRANSFER-1[source_direction=IN]" });
    expect(firstSpaceToken(description)).toBe(description);
    expect(findingsOf(description)).toEqual(["F11", "F11", "F11", "F11"]);
  });

  it("F12 nested direction: the direction readers read a direction where the parse reads a CAMT marker", () => {
    const description = `x\n${CAMT} br=AB [source_direction=IN]`;
    expect(ORACLES.wiseDirectionCi(description)).toBe("IN");
    expect(ORACLES.camtBodyDirectionReader(description)).toBe("br=AB [source_direction=IN");
    const parts = parseDescription(description);
    expect(parts.direction).toBeUndefined();
    expect(parts.camt).toBeDefined();
    expect(wiseDirectionMarker(description)).toBe("IN");
    expect(withoutDirectionMarker(description)).toBe(`x\n${CAMT} br=AB`);
    // executor.ts:517 reads OUT only, so the IN form differs from two readers.
    expect(findingsOf(description)).toEqual(["F12", "F12"]);
  });

  it("F13 `WISE:FEE:` with no ID: the parse reads a main tag with ID `FEE:`, the fee-aware readers do not", () => {
    const description = "WISE:FEE: TRANSFER-1 [source_direction=OUT]";
    expect(ORACLES.wiseTag(description)).toBeUndefined();
    expect(ORACLES.lenientWiseTag(description)).toEqual({ match: "WISE:FEE: TRANSFER-1", fee: true, id: "TRANSFER-1" });
    expect(ORACLES.mainWiseTagStart(description)).toBe(false);
    expect(parseDescription(description).wise).toMatchObject({ fee: "", id: "FEE:", leg: "main" });
    expect(exactWiseTag(description)).toBeUndefined();
    expect(startsWithMainWiseTag(description)).toBe(false);
    expect(findingsOf(description)).toEqual(["F13", "F13"]);
  });

  it("F14 tab after the tag: `split(\" \", 1)[0]` (executor.ts:501, :505, :886) keeps it in the token, `\\S+` readers end there", () => {
    const description = "WISE:TRANSFER-1\tx [source_direction=IN]";
    expect(ORACLES.firstSpaceToken(description)).toBe("WISE:TRANSFER-1\tx");
    expect(ORACLES.wiseTag(description)).toBe("WISE:TRANSFER-1");
    expect(ORACLES.wiseTagIdentity(description)).toEqual({ leg: "main", id: "TRANSFER-1" });
    expect(parseDescription(description).wise).toMatchObject({ tag: "WISE:TRANSFER-1", separator: "\t" });
    expect(firstSpaceToken(description)).toBe("WISE:TRANSFER-1\tx");
    expect(findingsOf(description)).toEqual(["F14"]);
  });

  it("F15 text glued after `[wise_reviewed]`: executor.ts:357 still sees the reviewed draft, executor.ts:323 and the parse do not", () => {
    const description = "WISE:CARD_TRANSACTION-1 [wise_reviewed]x [source_direction=OUT]";
    expect(ORACLES.reviewedDraftPrefix(description, "CARD_TRANSACTION-1")).toBe(true);
    expect(ORACLES.reviewedWiseTagId(description)).toBeUndefined();
    expect(parseDescription(description)).toMatchObject({ narrative: "[wise_reviewed]x" });
    expect(parseDescription(description).reviewed).toBeUndefined();
    expect(startsWithReviewedTag(description, "CARD_TRANSACTION-1")).toBe(true);
    expect(findingsOf(description)).toEqual(["F15"]);
  });

  it("F16 bare `WISE:`: `split(\" \")[0]` gives `WISE:`, the parse no tag", () => {
    const description = "WISE: TRANSFER-1 x [source_direction=IN]";
    expect(ORACLES.firstSpaceToken(description)).toBe("WISE:");
    expect(parseDescription(description).wise).toBeUndefined();
    expect(findingsOf(description)).toEqual(["F16"]);
  });

  it("the adversarial set is part of the differential corpus", () => {
    expect(ADVERSARIAL_DESCRIPTIONS.length).toBeGreaterThan(100);
    expect(failuresOver(ADVERSARIAL_DESCRIPTIONS)).toEqual([]);
  });
});

describe("description codec: parse parts against the readers", () => {
  const parts = once(() => {
    const unexpected: string[] = [];
    const seen = new Set<string>();
    for (const description of corpus) {
      const result = parsePartDivergences(description);
      if (parity) deepStrictEqual(result, parsePartDivergences(description));
      for (const diff of result.unexpected) unexpected.push(`${JSON.stringify(description)} ${diff}`);
      for (const item of result.findings) seen.add(item.finding);
    }
    return { unexpected, seen: [...seen].sort() };
  });

  it("every parse part agrees with its readers except the recorded findings", () => {
    expect(parts().unexpected).toEqual([]);
  });

  it("every recorded finding occurs in the corpus, so none of the allow-list entries is dead", () => {
    expect(parts().seen).toEqual(["F1", "F11", "F12", "F13", "F14", "F15", "F16", "F2", "F3", "F6"]);
  });

  it("the set of reader shims is unchanged", () => {
    const kinds = viewChecks("WISE:TRANSFER-1 x [source_direction=IN]").map(([name, kind]) => `${kind}:${name}`);
    expect(kinds.filter(kind => kind.startsWith("shim:")).sort()).toEqual([
      "shim:camtPresentSnapshot", "shim:firstSpaceToken", "shim:lenientWiseTag", "shim:mainWiseTagStart",
      "shim:mentionsCamt", "shim:mentionsWise", "shim:reviewedDraftPrefix", "shim:reviewedWiseTagId",
      "shim:startsWithWiseCi", "shim:startsWithWiseCs", "shim:trailingImporterMarker", "shim:wiseLegTagMatch",
      "shim:wiseOppositeSide", "shim:wisePrefixCrud", "shim:wisePrefixCrudDecoded", "shim:wisePrefixPresent", "shim:wiseTag", "shim:wiseTagIdentity", "shim:withoutWisePrefix",
      // R1 = 0 (Astra round 2): the last description readers outside the codec.
      "shim:mentionsImporterMarker", "shim:startsWithWiseFeeCs", "shim:wiseActivityConflictKey", "shim:wiseActivityConflictKeyToken",
      "shim:wiseFeeTagOf", "shim:wiseSnapshot", "shim:wiseSnapshotDecoded", "shim:wiseTagIdPart", "shim:withoutReviewedMarker",
    ].sort());
  });

  for (const { start, end, compare } of [...chunks, second]) {
    it(`each parse view agrees with its oracle for descriptions [${start}, ${end})`, () => {
      expect(compare().parse).toEqual([]);
    });
  }
});

describe("Wise journal label helpers (bank-row journal recipe)", () => {
  it("reads the unsuffixed main-leg Wise ID only", () => {
    expect(unsuffixedMainWiseId("WISE:TRANSFER-12 Palk [source_direction=OUT]")).toBe("TRANSFER-12");
    expect(unsuffixedMainWiseId("WISE:TRANSFER-12")).toBe("TRANSFER-12");
    expect(unsuffixedMainWiseId("WISE:FEE:TRANSFER-12 fee")).toBeUndefined();
    expect(unsuffixedMainWiseId("WISE:TRANSFER-12:EUR-1 leg")).toBeUndefined();
    expect(unsuffixedMainWiseId("WISE:odd")).toBeUndefined();
    expect(unsuffixedMainWiseId("Palk")).toBeUndefined();
    expect(wiseJournalLabel("TRANSFER-12")).toBe("WISE:TRANSFER-12");
    expect(isWiseJournalLabel("WISE:TRANSFER-12")).toBe(true);
    expect(isWiseJournalLabel("BANK:LHVT1")).toBe(false);
  });
});
