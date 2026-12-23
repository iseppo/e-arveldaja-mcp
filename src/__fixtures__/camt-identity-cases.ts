import { buildCamtDescriptionWithMetadata, renderCamtDescriptionLegacyCut } from "../camt/duplicate-identity.js";
import { buildCamtDescriptionWithMetadataV1 } from "../camt/marker-render-v1.js";
import type { ParsedCamtEntry, Transaction } from "../camt/types.js";
import type { Journal } from "../types/api.js";

/** The bank dimension of every generated case. */
export const IDENTITY_CASE_DIMENSION = 7;

/** A SYNTHETIC statement with the ledger rows and journals that may already book parts of it. */
export interface CamtIdentityCase {
  entries: ParsedCamtEntry[];
  ledger: Transaction[];
  journals: Journal[];
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * One generated statement: identical charges without a reference, repeated bank
 * references, split entries, texts too long to store whole (lossy keys), rows
 * differing only in the IBAN, legacy aliases (one of them clearing the text) and
 * LHV rows. The ledger stores some of them the way different releases did.
 */
export function camtIdentityCase(seed: number, size = 14): CamtIdentityCase {
  const random = seededRandom(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const chance = (probability: number) => random() < probability;
  const longText = "Synthetic long payment text ".repeat(6);
  const ibans = ["EE111010220000000002", "EE471000001020145685", "BE08905767222113", undefined];
  const references = Array.from({ length: Math.ceil(size / 2) }, (_, i) => `SCN${String(seed * 100 + i).padStart(29, "0")}`);

  const entries: ParsedCamtEntry[] = [];
  while (entries.length < size) {
    const lhv = chance(0.15);
    const base: ParsedCamtEntry = {
      date: `2026-12-0${1 + Math.floor(random() * 3)}`,
      amount: pick([10, 10, 25.5, 99.99]),
      currency: chance(0.9) ? "EUR" : "USD",
      direction: chance(0.8) ? "DBIT" : "CRDT",
      counterparty_name: pick(["Synthetic Vendor OÜ", "Synthetic Vendor OÜ", "Other AS", undefined]),
      counterparty_iban: pick(ibans),
      description: pick(["Invoice 1", "Invoice 1", longText, `${longText}A`, `${longText}B`, undefined]),
      reference_number: pick([undefined, undefined, "1234561"]),
      bank_reference: lhv ? `LHVT${900 + Math.floor(random() * 5)}` : chance(0.8) ? pick(references) : undefined,
      ...(lhv ? { source: "lhv" as const } : {}),
      ...(chance(0.4) ? { settlement_time: `2026-12-01T10:00:0${Math.floor(random() * 3)}.000+02:00` } : {}),
      ...(chance(0.2) ? { instruction_id: "68" } : {}),
      duplicate: false,
      duplicate_transaction_ids: [],
    };
    const alias = (entry: ParsedCamtEntry) => ({
      amount: entry.amount, description: undefined, counterparty_name: entry.counterparty_name,
      counterparty_iban: entry.counterparty_iban, reference_number: entry.reference_number, bank_reference: entry.bank_reference,
    });
    const legs = chance(0.2) ? 2 : 1;
    for (let leg = 0; leg < legs; leg++) {
      const entry: ParsedCamtEntry = { ...base, leg_index: leg, ...(legs > 1 ? { leg_count: legs } : {}) };
      entries.push(chance(0.25) ? { ...entry, legacy_identities: [alias(entry), { ...alias(entry), amount: 5 }] } : entry);
    }
    const last = entries[entries.length - 1]!;
    if (chance(0.2)) entries.push({ ...last });
    // Two payments a shortened stored row cannot tell apart.
    if (chance(0.3)) {
      const long = { ...last, description: `${longText}A`, legacy_identities: undefined };
      entries.push(long, chance(0.5) ? { ...long, description: `${longText}B` } : { ...long, counterparty_iban: "EE331010220000000004" });
    }
  }

  const ledger: Transaction[] = [];
  const journals: Journal[] = [];
  for (const source of entries) {
    if (chance(0.5)) continue;
    const stored = source.legacy_identities && chance(0.5) ? { ...source, ...source.legacy_identities[0], legacy_identities: undefined } : source;
    const form = pick(["current", "current", "v1", "cut", "iban_omitted", "nameless"] as const);
    const entry = form === "nameless" ? { ...stored, counterparty_name: undefined } : stored;
    const description = form === "v1" ? buildCamtDescriptionWithMetadataV1(entry.description, entry)
      : form === "cut" ? renderCamtDescriptionLegacyCut(entry.description, entry)
      : buildCamtDescriptionWithMetadata(entry.description, entry, { omitCounterpartyIban: form === "iban_omitted" });
    const id = 1_000 + ledger.length;
    const confirmed = chance(0.4);
    ledger.push({
      id, accounts_dimensions_id: IDENTITY_CASE_DIMENSION, status: confirmed ? "CONFIRMED" : "PROJECT", is_deleted: false,
      type: entry.direction === "CRDT" && chance(0.7) ? "D" : "C",
      amount: entry.amount, cl_currencies_id: entry.currency, date: entry.date, description: description ?? null,
      bank_account_name: entry.counterparty_name ?? null, ref_number: entry.reference_number ?? null,
      bank_ref_number: chance(0.5) ? entry.bank_reference ?? null : null,
      bank_account_no: form !== "iban_omitted" && chance(0.5) ? entry.counterparty_iban ?? null : null,
      clients_id: chance(0.3) ? 91 : null,
    } as Transaction);
    if (!confirmed && chance(0.5)) continue;
    const incoming = entry.direction === "CRDT";
    journals.push({
      id: 5_000 + journals.length, effective_date: entry.date, registered: chance(0.9), is_deleted: false,
      ...(confirmed ? { operation_type: "TRANSACTION", operations_id: id } : { operation_type: "ENTRY", operations_id: null }),
      document_number: pick([null, `BANK:${entry.bank_reference ?? ""}`, entry.bank_reference ?? null, "INV-1"]),
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: IDENTITY_CASE_DIMENSION, type: incoming ? "D" : "C", amount: entry.amount, base_amount: entry.amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 4000, accounts_dimensions_id: null, type: incoming ? "C" : "D", amount: entry.amount, base_amount: entry.amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    } as Journal);
  }
  return { entries, ledger, journals };
}
