import { describe, expect, it } from "vitest";
import { buildCamtDescriptionWithMetadata } from "../camt/duplicate-identity.js";
import { extractCamtDescriptionMetadata } from "../camt/marker-identity.js";
import { GOLDEN_CASES, V1_GOLDEN } from "../__fixtures__/camt-marker-golden.js";
import {
  ADVERSARIAL_DESCRIPTIONS,
  codecDifferences,
  fuzzDescriptions,
  syntheticMarkerDescriptions,
} from "../__fixtures__/marker-descriptions.js";
import { ORACLES } from "../__fixtures__/marker-reader-oracles.js";
import {
  camtMarkerLine,
  parseDescription,
  renderDescription,
  signedDirectionMarker,
  type ParsedDescription,
} from "./description-codec.js";

const SIG = "0123456789abcdef";
const CAMT = "[e-arveldaja-mcp:camt";

function failuresOver(descriptions: readonly string[]): string[] {
  return descriptions.flatMap(description => codecDifferences(description).map(diff => `${JSON.stringify(description)} ${diff}`));
}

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

  it("every synthetic, adversarial and fuzzed description round-trips and every reader view equals its oracle", () => {
    const descriptions = syntheticMarkerDescriptions();
    expect(descriptions.length).toBeGreaterThan(3000);
    expect(failuresOver(descriptions)).toEqual([]);
  });

  it("a second fuzz seed agrees too", () => {
    expect(failuresOver(fuzzDescriptions(3000, 0xc0dec))).toEqual([]);
  });

  it("CAMT metadata is delegated unchanged to marker-identity", () => {
    for (const description of syntheticMarkerDescriptions()) {
      const camt = parseDescription(description).camt;
      if (camt) expect(camt.metadata).toEqual(extractCamtDescriptionMetadata(description));
    }
  });
});

describe("description codec: parts", () => {
  it("reads every CAMT marker form with field names and order as written", () => {
    const keysOf = (description: string) => parseDescription(description).camt?.tokens.map(token => token.key ?? "?").join(" ");
    expect(keysOf(V1_GOLDEN.issue_example!)).toBe("br iban dir sig"); // C0
    expect(keysOf(V1_GOLDEN.long_non_hex_ref!)).toBe("h i d s"); // H
    const forms = new Set(syntheticMarkerDescriptions().map(keysOf));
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

// Places where today's readers disagree with each other. Recorded, not
// fixed: the codec views reproduce each side exactly (see the differential
// test above); converging them is a behaviour change for a later step.
describe("description codec: reader disagreements (findings)", () => {
  it("F1 case: an upper-case CAMT marker gives a direction to bankTransactionDirection but is unreadable to marker-identity", () => {
    const description = `x\n[E-ARVELDAJA-MCP:CAMT br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.signedDirection(description)).toBe("DBIT");
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBeUndefined();
    expect(ORACLES.camtBodyDayReconciliation(description)).toBeUndefined();
    expect(ORACLES.camtPresentSnapshot(description)).toBe(true);
    expect(signedDirectionMarker(description)).toBe("DBIT");
  });

  it("F2 encoded line break: marker-identity reads `&#10;[…camt …]`, bankTransactionDirection and the crud strip do not", () => {
    const description = `x&#10;${CAMT} br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(ORACLES.camtBodyInterAccount(description)).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(ORACLES.signedDirection(description)).toBeUndefined();
    expect(ORACLES.camtMarkerCrud(description)).toBeUndefined();
    expect(camtMarkerLine(description, { caseInsensitive: false, decodeLineBreaks: true })?.body).toBe(`br=AB dir=DBIT sig=${SIG}`);
    expect(camtMarkerLine(description, { caseInsensitive: true, decodeLineBreaks: false })).toBeUndefined();
  });

  it("F3 presence: the material snapshot sees a CAMT line anywhere, the end-anchored readers only at the end", () => {
    const description = `Arve\n${CAMT} br=AB dir=DBIT sig=${SIG}] lõpp`;
    expect(ORACLES.camtPresentSnapshot(description)).toBe(true);
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBeUndefined();
    const wiseAfterCamtLine = `WISE:TRANSFER-1 a\n${CAMT} br=AB]\nb [source_direction=IN]`;
    expect(ORACLES.signedDirection(wiseAfterCamtLine)).toBe("IN");
    expect(ORACLES.camtPresentSnapshot(wiseAfterCamtLine)).toBe(true); // snapshot then skips the Wise reading
  });

  it("F4 Wise direction case: projection.ts:459 is case-sensitive, :910 and bankTransactionDirection are not", () => {
    const description = "WISE:TRANSFER-1 x [SOURCE_DIRECTION=in]";
    expect(ORACLES.wiseDirectionCs(description)).toBeUndefined();
    expect(ORACLES.wiseDirectionCi(description)).toBe("in");
    expect(ORACLES.signedDirection(description)).toBe("IN");
  });

  it("F5 trailing whitespace: executor.ts:517 needs the fee marker at the very end, every other reader allows whitespace", () => {
    const description = "WISE:FEE:TRANSFER-1 Wise teenustasu [source_direction=OUT] ";
    expect(ORACLES.wiseFeeOutExact(description)).toBe(false);
    expect(ORACLES.wiseDirectionCs(description)).toBe("OUT");
  });

  it("F6 Wise tag: the lenient reader (projection parseWiseTag, executor activityTagKey) accepts leading whitespace, the others do not", () => {
    const description = " WISE:TRANSFER-1 x [source_direction=IN]";
    expect(ORACLES.lenientWiseTag(description)?.id).toBe("TRANSFER-1");
    expect(ORACLES.wisePrefixPresent(description)).toBe(false);
    expect(ORACLES.signedDirection(description)).toBeUndefined();
  });

  it("F7 glued marker: direction readers read `WISE:X[source_direction=IN]`, the crud strip removes it as part of the tag", () => {
    const description = "WISE:TRANSFER-1[source_direction=IN]";
    expect(ORACLES.signedDirection(description)).toBe("IN");
    expect(ORACLES.stripImporterMarkers(description, { wisePrefix: true })).toEqual({ text: "", markerDirections: [] });
    expect(ORACLES.lenientWiseTag(description)?.id).toBe("TRANSFER-1[source_direction=IN]");
  });

  it("F8 loose CAMT marker: the reference weave treats a marker without a line anchor as trailing, the readers do not", () => {
    const description = `x ${CAMT} br=AB dir=DBIT sig=${SIG}]`;
    expect(ORACLES.trailingImporterMarker(description)?.index).toBe(1);
    expect(ORACLES.camtBodyDirectionReader(description)).toBeUndefined();
    expect(ORACLES.camtPresentSnapshot(description)).toBe(false);
  });

  it("F9 nested marker: a CAMT line whose body ends in `[source_direction=…` is both a CAMT marker and a Wise direction", () => {
    const description = `WISE:TRANSFER-1 y\n${CAMT} br=AB [source_direction=OUT]`;
    expect(ORACLES.camtBodyMarkerIdentity(description)).toBe("br=AB [source_direction=OUT");
    expect(ORACLES.wiseDirectionCs(description)).toBe("OUT");
    expect(ORACLES.signedDirection(description)).toBe("OUT");
  });

  it("F10 reviewed marker case: executor.ts:323 reads `[WISE_REVIEWED]`, activity-identity reviewedFxOf does not", () => {
    const description = "WISE:CARD_TRANSACTION-1 [WISE_REVIEWED] fx=USD:12.34 x [source_direction=OUT]";
    expect(ORACLES.reviewedWiseTagId(description)).toBe("CARD_TRANSACTION-1");
    expect(ORACLES.reviewedFx(description)).toBeUndefined();
  });

  it("the adversarial set is part of the differential corpus", () => {
    expect(ADVERSARIAL_DESCRIPTIONS.length).toBeGreaterThan(100);
    expect(failuresOver(ADVERSARIAL_DESCRIPTIONS)).toEqual([]);
  });
});
