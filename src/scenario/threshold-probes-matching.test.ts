import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import type { PurchaseInvoice } from "../types/api.js";

type CurrencyEquivalent = typeof import("../currency-equivalent-check.js");

// Astra EV3 (owner 2026-12-16): the matching counts, lengths and confidences of the threshold
// inventory, registered in CONSTANT_BOUNDARIES and checked by assertConstantBoundary: probes one
// input step apart straddle each value, and copies of the module with the site one unit higher
// or lower each change a decision.

const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);

// ------------------------------------------------------------ supplier currency history
// Supplier 5's recent purchase invoices: `usd` in USD then `eur` in EUR, newest first by date.
const invoices = (usd: number, eur: number) => [...Array(usd).fill("USD"), ...Array(eur).fill("EUR")].map((currency, index) =>
  ({ id: index + 1, clients_id: 5, cl_currencies_id: currency, create_date: `2026-0${9 - Math.floor(index / 9)}-${String(28 - (index % 9)).padStart(2, "0")}`, status: "CONFIRMED" }) as unknown as PurchaseInvoice);
const signal = (module: CurrencyEquivalent, usd: number, eur: number) => ({ currency: module.supplierCurrencySignal(invoices(usd, eur), 5)?.suggested_currency ?? null });

describe("EV3 supplier currency history", () => {
  it("supplier_history_min_recent / _count: 3 USD invoices are a signal; 2 (alone, or of 3) are not", async () => {
    const recent = await assertConstantBoundary("supplier_history_min_recent", edgeProbes<CurrencyEquivalent>("USD invoices, no others", [
      [2, 1, "outside", { currency: null }], [3, 1, "inside", { currency: "USD" }],
    ], (module, usd) => signal(module, usd, 0)));
    const count = await assertConstantBoundary("supplier_history_min_count", edgeProbes<CurrencyEquivalent>("USD invoices of 3", [
      [2, 1, "outside", { currency: null }], [3, 1, "inside", { currency: "USD" }],
    ], (module, usd) => signal(module, usd, 3 - usd)));
    for (const reach of [recent, count]) expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("supplier_history_min_share: 8 of 10 recent invoices in USD are a signal, 7 of 10 are not", async () => {
    const reach = await assertConstantBoundary("supplier_history_min_share", edgeProbes<CurrencyEquivalent>("USD invoices of 10", [
      [7, 1, "outside", { currency: null }], [8, 1, "inside", { currency: "USD" }],
    ], (module, usd) => signal(module, usd, 10 - usd)));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});

type DayReconciliation = typeof import("../camt/day-reconciliation.js");
type ReadingReference = typeof import("../document-reading-reference.js");
type ReferenceScan = typeof import("../journal-reference-scan.js");

describe("EV3 identity and reference lengths", () => {
  it("camt_identity_prefix: an LHV text that is a 16-character prefix of the booked CAMT text agrees, 15 does not", async () => {
    const TEXT = "ACMESTORETALLINN1234567890";
    const agreed = (module: DayReconciliation, length: number) => {
      const entry = { date: "2026-11-03", amount: 12.5, direction: "DBIT", currency: "EUR", source: "lhv", duplicate: false, duplicate_transaction_ids: [],
        counterparty_name: "Acme Store", description: TEXT.slice(0, length) } as unknown as Parameters<DayReconciliation["findCrossSourceMatches"]>[0]["entries"][number];
      const row = { id: 1, date: "2026-11-03", amount: 12.5, accounts_dimensions_id: 7, cl_currencies_id: "EUR", status: "CONFIRMED", is_deleted: false, type: "C",
        bank_account_name: "ACME", description: `${TEXT}\n[source_direction=DBIT]` } as Parameters<DayReconciliation["findCrossSourceMatches"]>[0]["ledger"][number];
      const result = module.findCrossSourceMatches({ entries: [entry], ledger: [row], dimension: 7, consumed: new Set(), closingDate: "2026-12-31" });
      return { kind: result.ambiguous.get(entry)?.kind ?? null, identity_agreed: result.ambiguous.get(entry)?.identity_agreed === true };
    };
    const reach = await assertConstantBoundary("camt_identity_prefix", edgeProbes<DayReconciliation>("LHV text length", [
      [15, 1, "outside", { kind: "possible_duplicate", identity_agreed: false }], [16, 1, "inside", { kind: "possible_duplicate", identity_agreed: true }],
    ], agreed));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("printed_reference_min_digits: a valid 4-digit viitenumber is read, a valid 3-digit one is not", async () => {
    // 7-3-1 check digits: 12 → 123, 123 → 1232.
    const reference = (module: ReadingReference, digits: number) =>
      ({ reference: module.printedPaymentReference({ lines: [{ text: `Viitenumber ${digits === 3 ? "123" : "1232"}` }] } as never) ?? null });
    const reach = await assertConstantBoundary("printed_reference_min_digits", edgeProbes<ReadingReference>("digits", [
      [3, 1, "outside", { reference: null }], [4, 1, "inside", { reference: { value: "1232" } }],
    ], reference));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("journal_reference_token_join / _subtoken_join: 3 tokens or 4 sub-tokens carry a reference, 4 tokens or 5 sub-tokens do not", async () => {
    const PARTS = ["AB", "12", "CD", "34", "EF", "56", "GH", "78"];
    // `count` tokens of two sub-tokens each: AB-12 CD-34 …; the reference is their whole join.
    const tokens = (module: ReferenceScan, count: number) => ({ carries: module.textCarriesStrongReference(
      `Makse ${Array.from({ length: count }, (_, index) => `${PARTS[2 * index]}-${PARTS[2 * index + 1]}`).join(" ")} arve`, PARTS.slice(0, 2 * count).join("")) });
    const token = await assertConstantBoundary("journal_reference_token_join", edgeProbes<ReferenceScan>("tokens", [
      [3, 1, "inside", { carries: true }], [4, 1, "outside", { carries: false }],
    ], tokens));
    // A run of `count` sub-tokens inside one longer token X9-AB-12-…-Z9.
    const subtokens = (module: ReferenceScan, count: number) => ({ carries: module.textCarriesStrongReference(
      `Makse X9-${PARTS.slice(0, count).join("-")}-Z9 arve`, PARTS.slice(0, count).join("")) });
    const subtoken = await assertConstantBoundary("journal_reference_subtoken_join", edgeProbes<ReferenceScan>("sub-tokens", [
      [4, 1, "inside", { carries: true }], [5, 1, "outside", { carries: false }],
    ], subtokens));
    for (const reach of [token, subtoken]) expect(pairs(reach)).toEqual(["positive single"]);
  });
});
