import { createHash } from "node:crypto";
import { roundMoney } from "../money.js";
import { canonicalRefNumber } from "../ref-number.js";
import type { CamtRenderEntry, ParsedCamtEntry } from "./types.js";

// Shared marker format and signatures. Keep both renderers downstream of this module.
export const CAMT_DESCRIPTION_METADATA_PREFIX = "[e-arveldaja-mcp:camt";

export function normalizeOptionalReference(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.toUpperCase() === "NOTPROVIDED") return undefined;
  return normalized;
}

export function encodeCamtMetadataValue(value: string): string {
  return encodeURIComponent(value);
}

export function bankReferenceHash(value: string): string {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

export function bankReferenceLookupKey(value: string | undefined): string | undefined {
  const normalized = normalizeOptionalReference(value);
  return normalized ? bankReferenceHash(normalized) : undefined;
}

function decodeCamtMetadataValue(value: string): string | undefined {
  try {
    const decoded = decodeURIComponent(value);
    return decoded.trim() || undefined;
  } catch {
    return value.trim() || undefined;
  }
}

export function normalizeCamtDescriptionLineBreaks(description: string): string {
  return description.replace(/&#(?:10|x0*a);/gi, "\n");
}

export function markerSafeDescription(description: string | undefined): string | undefined {
  if (!description) return undefined;
  const escaped = normalizeCamtDescriptionLineBreaks(description)
    .replace(/(^|\n)(\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\])/g, "$1\\$2")
    .trim();
  return escaped || undefined;
}

export function stripCamtDescriptionMetadata(description: string | undefined): string | undefined {
  if (!description) return undefined;
  const stripped = normalizeCamtDescriptionLineBreaks(description)
    .replace(/(?:^|\n)\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\]\s*$/g, "")
    .trim();
  return stripped || undefined;
}

function normalizeStoredBankReferenceHash(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && /^sha256:[a-f0-9]{64}$/i.test(normalized)
    ? normalized.toLowerCase()
    : undefined;
}

function normalizeStoredEntrySignature(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && /^[a-f0-9]{16,64}$/.test(normalized)
    ? normalized
    : undefined;
}

function shortStableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function buildCamtEntrySignature(parts: {
  bankReferenceKey?: string;
  date?: string;
  type?: string;
  currency?: string;
  amount?: number;
  refNumber?: string;
  bankAccountNo?: string;
  bankAccountName?: string;
  description?: string;
  sourceDirection?: ParsedCamtEntry["direction"];
  instructionId?: string;
  /** `x=i`: the counterparty IBAN was left out of the marker (bankAccountNo is then absent). */
  ibanOmitted?: boolean;
}): string | undefined {
  if (!parts.bankReferenceKey || !parts.date || !parts.type || !Number.isFinite(parts.amount)) {
    return undefined;
  }
  const signatureParts = [
    parts.bankReferenceKey,
    parts.date,
    parts.type,
    parts.currency ?? "",
    roundMoney(parts.amount!).toFixed(2),
    normalizeBatchDuplicateKeyPart(parts.refNumber),
    normalizeBatchDuplicateKeyPart(parts.bankAccountNo),
    normalizeBatchDuplicateKeyPart(parts.bankAccountName),
    normalizeBatchDuplicateKeyPart(parts.description),
  ];
  if (parts.sourceDirection) signatureParts.push(parts.sourceDirection);
  // Appended only when present, so every marker written without `instr=`
  // keeps its signature byte-for-byte.
  if (parts.instructionId) signatureParts.push(`instr:${parts.instructionId}`);
  // Likewise for `x=i`: removing the flag, or adding it to a row that had no
  // IBAN, breaks the sig.
  if (parts.ibanOmitted) signatureParts.push("omit:iban");
  return shortStableHash(JSON.stringify(signatureParts));
}

/** The fields of a CAMT marker line. */
export interface CamtDescriptionMetadata {
  bank_ref_number?: string;
  bank_ref_hash?: string;
  bank_account_no?: string;
  entry_sig?: string;
  source_direction?: ParsedCamtEntry["direction"];
  instruction_id?: string;
  /** `x=i`: the counterparty IBAN was left out on purpose (signed). */
  iban_omitted?: true;
  /**
   * Contradictory or malformed identity fields (two references or hashes that
   * differ, a hash that is not the reference's, a bad `b=`, an unknown `x=`,
   * `x=i` beside an IBAN). No identity field is returned: the row is never
   * trusted and never duplicate evidence, only hold evidence.
   */
  poisoned?: true;
  /** Poisoned markers only: the lookup key of every reference and hash the marker claims. */
  claimed_reference_keys?: string[];
}

// A field starts at the start of the marker body or after whitespace, so a
// value containing `i=` (or `x=i`) is never read as a field of its own.
const CAMT_MARKER_FIELD = /(?<=^|\s)(bank_ref_number|bank_ref_hash|bank_account_no|entry_sig|source_direction|instr|br|brh|iban|sig|dir|b|h|i|s|d|x)=([^\s\]]*)/g;

/** The UPPERCASE hex reference of a canonical `b=` value, else undefined. */
function decodeCompactHexReference(value: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{11,43}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length < 8 || bytes.length > 32 || bytes.toString("base64url") !== value) return undefined;
  return bytes.toString("hex").toUpperCase();
}

export function extractCamtDescriptionMetadata(description: string | null | undefined): CamtDescriptionMetadata {
  if (!description) return {};
  const normalizedDescription = normalizeCamtDescriptionLineBreaks(description).trimEnd();
  const match = normalizedDescription.match(/(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]$/);
  if (!match) return {};

  const metadata: CamtDescriptionMetadata = {};
  const references = new Set<string>();
  const hashes = new Set<string>();
  let ibanPresent = false;
  let poisoned = false;
  for (const [, key, value] of match[1]!.matchAll(CAMT_MARKER_FIELD)) {
    // Presence is significant even when the value is empty: an `x=i` row
    // cannot also claim an IBAN under any spelling.
    if (key === "bank_account_no" || key === "iban" || key === "i") ibanPresent = true;
    if (key === "b") {
      const reference = decodeCompactHexReference(value!);
      if (reference === undefined) poisoned = true;
      else {
        metadata.bank_ref_number = reference;
        references.add(reference);
      }
      continue;
    }
    if (key === "x") {
      if (value === "i") metadata.iban_omitted = true;
      else poisoned = true;
      continue;
    }
    const decoded = decodeCamtMetadataValue(value!);
    if (!decoded) {
      if (["bank_ref_number", "br", "bank_ref_hash", "brh", "h"].includes(key!)) poisoned = true;
      continue;
    }
    if (key === "bank_ref_number" || key === "br") {
      metadata.bank_ref_number = decoded;
      references.add(decoded);
    }
    if (key === "bank_ref_hash" || key === "brh" || key === "h") {
      metadata.bank_ref_hash = normalizeStoredBankReferenceHash(key === "h" ? `sha256:${decoded}` : decoded);
      if (metadata.bank_ref_hash) hashes.add(metadata.bank_ref_hash);
      else poisoned = true;
    }
    if (key === "bank_account_no" || key === "iban" || key === "i") {
      metadata.bank_account_no = decoded;
      ibanPresent = true;
    }
    if (key === "entry_sig" || key === "sig" || key === "s") metadata.entry_sig = normalizeStoredEntrySignature(decoded);
    if ((key === "source_direction" || key === "dir" || key === "d") && (decoded === "CRDT" || decoded === "DBIT")) metadata.source_direction = decoded;
    if (key === "instr" && MARKER_INSTRUCTION_ID.test(decoded)) metadata.instruction_id = decoded;
  }
  const referenceKeys = [...references]
    .map((reference) => bankReferenceLookupKey(reference))
    .filter((key): key is string => key !== undefined);
  // Same-value repeats are fine; no released renderer writes any of these.
  if (
    poisoned ||
    references.size > 1 ||
    hashes.size > 1 ||
    (referenceKeys.length === 1 && hashes.size === 1 && !hashes.has(referenceKeys[0]!)) ||
    (metadata.iban_omitted && ibanPresent)
  ) {
    return { poisoned: true, claimed_reference_keys: [...new Set([...referenceKeys, ...hashes])] };
  }
  return metadata;
}

/** A Refs/InstrId the marker persists: numeric, on an outgoing (DBIT) row. */
const MARKER_INSTRUCTION_ID = /^\d{1,10}$/;

export function markerInstructionId(entry: CamtRenderEntry): string | undefined {
  const id = normalizeOptionalReference(entry.instruction_id);
  return entry.direction === "DBIT" && id !== undefined && MARKER_INSTRUCTION_ID.test(id) ? id : undefined;
}

/**
 * `legacy`: the dir-less signature an earlier release wrote (stored type, no direction).
 * `ibanOmitted`: the `x=i` signature (no IBAN, `omit:iban` appended).
 */
export function buildCamtEntrySignatureForParsedEntry(
  entry: CamtRenderEntry,
  cleanDescription: string | undefined,
  legacy = false,
  instructionId?: string,
  ibanOmitted = false,
): string | undefined {
  const bankReferenceKey = bankReferenceLookupKey(entry.bank_reference);
  return buildCamtEntrySignature({
    bankReferenceKey,
    date: entry.date,
    type: legacy ? legacyTransactionTypeForDirection(entry.direction) : "C",
    currency: entry.currency,
    amount: entry.amount,
    refNumber: canonicalRefNumber(entry.reference_number).value,
    bankAccountNo: ibanOmitted ? undefined : entry.counterparty_iban,
    bankAccountName: entry.counterparty_name,
    description: cleanDescription,
    sourceDirection: legacy ? undefined : entry.direction,
    instructionId: legacy ? undefined : instructionId,
    ibanOmitted: !legacy && ibanOmitted,
  });
}

export function normalizeBatchDuplicateKeyPart(value: string | undefined): string {
  return stripCamtDescriptionMetadata(value)?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
}

export function legacyTransactionTypeForDirection(direction: ParsedCamtEntry["direction"]): "C" | "D" {
  return direction === "CRDT" ? "D" : "C";
}
