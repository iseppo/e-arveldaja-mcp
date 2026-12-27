import { describe, it, expect } from "vitest";
import {
  bankReferenceLookupKey,
  batchDuplicateIdentityParts,
  buildBatchDuplicateKey,
  buildCamtDescriptionWithMetadata,
  camtContainmentIdentity,
  camtMovementIdentity,
  buildDuplicateLookup,
  buildPossibleDuplicateLookup,
  extractCamtDescriptionMetadata,
  findDuplicateTransactionIds,
  findMarkerSignatureMatches,
  findPossibleDuplicateMatches,
  isTrustedCamtDescriptionMetadata,
  journalDocumentReferenceKeys,
} from "./duplicate-identity.js";

describe("journalDocumentReferenceKeys", () => {
  const ref = "2947447407B8F111BB4E0627B324E395";
  const entryKey = bankReferenceLookupKey(ref);

  it("matches the entry key for BANK:-prefixed and bare document numbers", () => {
    expect(entryKey).toBeDefined();
    expect(journalDocumentReferenceKeys(`BANK:${ref}`)).toContain(entryKey);
    expect(journalDocumentReferenceKeys(ref)).toEqual([entryKey]);
    expect(journalDocumentReferenceKeys(`  BANK:${ref}  `)).toContain(entryKey);
  });

  it("returns no keys for empty, bare prefix, or missing document numbers", () => {
    expect(journalDocumentReferenceKeys("")).toEqual([]);
    expect(journalDocumentReferenceKeys("   ")).toEqual([]);
    expect(journalDocumentReferenceKeys("BANK:")).toEqual([]);
    expect(journalDocumentReferenceKeys(null)).toEqual([]);
    expect(journalDocumentReferenceKeys(undefined)).toEqual([]);
  });

  it("does not overlap for a different reference", () => {
    expect(journalDocumentReferenceKeys("BANK:OTHER-REF-1")).not.toContain(entryKey);
  });
});

describe("CAMT marker instruction id (instr=)", () => {
  const base = {
    date: "2026-05-04",
    amount: 500,
    currency: "EUR",
    direction: "DBIT" as const,
    counterparty_name: "Näide OÜ",
    counterparty_iban: "BE00000000000000",
    bank_reference: "AAAA0000BBBB1111CCCC2222DDDD3333",
    description: "Näide OÜ",
    duplicate: false,
    duplicate_transaction_ids: [],
  };
  const asStored = (description: string | undefined, id = 1) => ({
    id, accounts_dimensions_id: 100, status: "PROJECT", is_deleted: false,
    type: "C", amount: base.amount, cl_currencies_id: "EUR", date: base.date,
    bank_account_name: base.counterparty_name, bank_account_no: base.counterparty_iban,
    ref_number: null, bank_ref_number: null, description,
  }) as any;

  it("uses the first stored row for each possible duplicate ID", () => {
    const lookup = buildPossibleDuplicateLookup([
      asStored("first", 7), asStored("second", 7), asStored("other", 8),
    ], 100);
    const matches = findPossibleDuplicateMatches(base, lookup);
    expect(matches.map(row => [row.id, row.description])).toEqual([[7, "first"], [8, "other"]]);
  });

  it("persists a numeric DBIT InstrId inside the signed marker", () => {
    const description = buildCamtDescriptionWithMetadata(base.description, { ...base, instruction_id: "68" });
    expect(description).toMatch(/\[e-arveldaja-mcp:camt [^\]]*instr=68[^\]]*\]$/);
    expect(extractCamtDescriptionMetadata(description).instruction_id).toBe("68");
    expect(isTrustedCamtDescriptionMetadata(asStored(description))).toBe(true);
  });

  it("a tampered instr fails the marker checksum", () => {
    const description = buildCamtDescriptionWithMetadata(base.description, { ...base, instruction_id: "68" })!;
    expect(isTrustedCamtDescriptionMetadata(asStored(description.replace("instr=68", "instr=69")))).toBe(false);
  });

  it("writes exactly the previous marker when there is no usable instruction id", () => {
    const legacy = buildCamtDescriptionWithMetadata(base.description, base);
    expect(legacy).not.toContain("instr=");
    // Incoming rows and non-numeric ids (e.g. Wise-originated "SI…") are not persisted.
    expect(buildCamtDescriptionWithMetadata(base.description, { ...base, direction: "CRDT", instruction_id: "68" }))
      .toBe(buildCamtDescriptionWithMetadata(base.description, { ...base, direction: "CRDT" }));
    expect(buildCamtDescriptionWithMetadata(base.description, { ...base, instruction_id: "SI2609000001" })).toBe(legacy);
  });

  it("drops instr rather than cutting description text the previous release kept", () => {
    // A text exactly filling the budget the instr-less marker leaves.
    const marker = buildCamtDescriptionWithMetadata("x", { ...base, description: "x" })!.split("\n")[1]!;
    const text = "x".repeat(150 - marker.length - 1);
    const legacy = buildCamtDescriptionWithMetadata(text, { ...base, description: text })!;
    const withInstr = buildCamtDescriptionWithMetadata(text, { ...base, description: text, instruction_id: "68" })!;
    expect(legacy.split("\n")[0]).toBe(text);
    expect(withInstr).toBe(legacy);
    // With room for " instr=68" the id is kept.
    const roomy = "x".repeat(150 - marker.length - 1 - " instr=68".length);
    expect(buildCamtDescriptionWithMetadata(roomy, { ...base, description: roomy, instruction_id: "68" })).toContain("instr=68");
  });

  it("drops instr rather than a marker identity field the sig covers", () => {
    // A bank reference long enough that " instr=…" would push the marker to a
    // form without the IBAN; the read-back row has no bank fields of its own.
    const entry = { ...base, bank_reference: "R".repeat(20) + "/".repeat(12), counterparty_iban: "BE08905767222113", instruction_id: "1234567890" };
    const description = buildCamtDescriptionWithMetadata(base.description, entry)!;
    const { instruction_id: _unused, ...withoutId } = entry;
    expect(description).toBe(buildCamtDescriptionWithMetadata(base.description, withoutId));
    expect(description).not.toContain("instr=");
    expect(extractCamtDescriptionMetadata(description).bank_account_no).toBe("BE08905767222113");
  });

  it("a row stored without instr is still the same entry on re-import", () => {
    const entry = { ...base, instruction_id: "68" };
    const old = asStored(buildCamtDescriptionWithMetadata(base.description, base), 7);
    const lookup = buildDuplicateLookup([old], 100);
    expect(findDuplicateTransactionIds(entry, lookup, new Set(), 100)).toEqual([7]);
    expect(findMarkerSignatureMatches(entry, lookup, 100)).toEqual([7]);
  });
});

describe("CAMT leg identity (batch key and movement_identity)", () => {
  const entry = {
    date: "2026-05-04",
    amount: 12.5,
    currency: "EUR",
    direction: "DBIT" as const,
    counterparty_name: "Näide OÜ",
    counterparty_iban: "EE001",
    bank_reference: "REF-1",
    reference_number: undefined,
    end_to_end_id: "E2E",
    description: "Invoice 7",
    leg_index: 1,
    duplicate: false,
    duplicate_transaction_ids: [],
  } as any;

  it("keeps buildBatchDuplicateKey byte-identical (the |-join of the identity parts)", () => {
    expect(buildBatchDuplicateKey(entry)).toBe("REF-1|1|2026-05-04|DBIT|EUR|1250||e2e|ee001|näide oü|invoice 7");
    expect(buildBatchDuplicateKey(entry)).toBe(batchDuplicateIdentityParts(entry).join("|"));
  });

  it("gives entries whose |-joined keys collide different movement identities", () => {
    const left = { ...entry, counterparty_name: "A|B", description: "C" };
    const right = { ...entry, counterparty_name: "A", description: "B|C" };
    expect(buildBatchDuplicateKey(left)).toBe(buildBatchDuplicateKey(right));
    expect(camtMovementIdentity(left)).not.toBe(camtMovementIdentity(right));
    expect(camtMovementIdentity(left)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("separates legs of one entry and opposite directions", () => {
    expect(camtMovementIdentity({ ...entry, leg_index: 0 })).not.toBe(camtMovementIdentity(entry));
    expect(camtMovementIdentity({ ...entry, direction: "CRDT" })).not.toBe(camtMovementIdentity(entry));
    expect(camtMovementIdentity({ ...entry })).toBe(camtMovementIdentity(entry));
  });
});

describe("camtContainmentIdentity (#2 review)", () => {
  const entry = (instruction_id?: string) => ({
    date: "2026-09-20", amount: 50, currency: "EUR", direction: "DBIT" as const, description: "Rent",
    ...(instruction_id !== undefined ? { instruction_id } : {}), duplicate: false, duplicate_transaction_ids: [],
  });

  it("keeps the InstrId apart while the duplicate identity is unchanged", () => {
    expect(camtMovementIdentity(entry("111"))).toBe(camtMovementIdentity(entry("222")));
    expect(camtContainmentIdentity(entry("111"))).not.toBe(camtContainmentIdentity(entry("222")));
    expect(camtContainmentIdentity(entry("111"))).toBe(camtContainmentIdentity(entry("111")));
  });

  it("keeps references that differ only past the 20-character cap apart; the duplicate identity is unchanged", () => {
    const withRef = (reference_number: string) => ({ ...entry(), reference_number });
    const [a, b] = [withRef("12345678901234567890A"), withRef("12345678901234567890B")];
    expect(camtMovementIdentity(a)).toBe(camtMovementIdentity(b));
    expect(camtContainmentIdentity(a)).not.toBe(camtContainmentIdentity(b));
    expect(camtContainmentIdentity(a)).toBe(camtContainmentIdentity(withRef("12345678901234567890A")));
  });
});
