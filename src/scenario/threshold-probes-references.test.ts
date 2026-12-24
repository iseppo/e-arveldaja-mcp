import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes, loadMutant } from "../__fixtures__/boundary-mutation.js";
import { emtaAnswerHtml, fakeEmtaFetch, FULL_ROW } from "../__fixtures__/emta-kmkr.js";
import { weaveFullRefIntoDescription } from "../bank-transaction-create.js";
import { buildCamtDescriptionWithMetadata, extractCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import { canonicalRefNumber } from "../ref-number.js";
import { isCompanyVatRegistered, limitedVatStore } from "../company-vat-status.js";
import { resetEmtaKmkrCache } from "../emta-kmkr.js";
import type { ParsedCamtEntry, Transaction } from "../camt/types.js";

type RefNumber = typeof import("../ref-number.js");
type Matcher = typeof import("../banking/reconciliation/inter-account-matcher.js");
type DayReconciliation = typeof import("../camt/day-reconciliation.js");
type DuplicateIdentity = typeof import("../camt/duplicate-identity.js");
type CompanyVatStatus = typeof import("../company-vat-status.js");
type EmtaKmkr = typeof import("../emta-kmkr.js");
type TreasuryMatch = typeof import("../banking/reconciliation/state-treasury-match.js");

// Astra EV3 S8 I2 / I3 (2026-12-16): constants the inventory exempted as a "size" or a "time" that
// decide bookings. REF_NUMBER_MAX_LENGTH is the storage cap of a bank reference and, at every other
// read, the point from which a stored reference may have been cut; EMTA_LOOKUP_MAX_AGE_MS and
// SUCCESS_REUSE_MS decide when a VAT registration is asked again, which can turn full into limited.
// Each read is registered in CONSTANT_BOUNDARIES and moved one unit both ways here.

const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);

// ------------------------------------------------------------ I2: the reference cap
/** A reference of `length` characters ending in the LHV instruction id "/68". */
const reference = (length: number) => `${"A".repeat(length - 3)}/68`;
const COMPANY = "Näide OÜ";
/** A Wise "Money added" row as the Wise import stores it; `woven` adds the full reference the write boundary weaves. */
function wiseTopUp(full: string, woven: boolean): Transaction {
  const description = `WISE:TRANSFER-12 ${COMPANY} (Money added) [source_direction=IN]`;
  return {
    id: 12, status: "PROJECT", is_deleted: false, type: "D", amount: 500, cl_currencies_id: "EUR", date: "2026-05-04",
    accounts_dimensions_id: 300, bank_account_name: COMPANY, bank_account_no: null,
    // An over-cap reference is stored cut only when written through the boundary (woven); a missing weave keeps it whole.
    ref_number: woven ? canonicalRefNumber(full).value! : full,
    description: woven ? weaveFullRefIntoDescription(description, full) : description,
  } as Transaction;
}
const instructionId = (module: Matcher, length: number, woven: boolean) => ({ id: module.wiseReferenceInstructionIdOf(wiseTopUp(reference(length), woven)) ?? null });

describe("EV3 I2 the bank reference cap", () => {
  it("ref_number_wire_cap: a 20-character reference is stored whole, 21 characters are cut", async () => {
    const reach = await assertConstantBoundary("ref_number_wire_cap", edgeProbes<RefNumber>("reference length", [
      [20, 1, "inside", { truncated: false }], [21, 1, "outside", { truncated: true }],
    ], (module, length) => ({ truncated: module.canonicalRefNumber(reference(length)).truncated })));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("wise_instruction_reference_trust: a missing weave: 19 characters name the id, 20 and 21 may be cut and name nothing", async () => {
    const reach = await assertConstantBoundary("wise_instruction_reference_trust", edgeProbes<Matcher>("stored reference length, no weave", [
      [19, 1, "inside", { id: "68" }], [20, 1, "outside", { id: null }], [21, 1, "outside", { id: null }],
    ], (module, length) => instructionId(module, length, false)));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("wise_instruction_reference_trust: a woven full reference names the id at 19, 20 and 21; the moved and flipped comparisons misread it", async () => {
    const real = await import("../banking/reconciliation/inter-account-matcher.js");
    for (const length of [19, 20, 21]) expect(instructionId(real, length, true)).toEqual({ id: "68" });
    const site = "ref.length >= REF_NUMBER_MAX_LENGTH";
    // One unit wider: the cut 20-character "AAA…/6" of a 21-character reference is trusted as whole and names id 6.
    const widened = await loadMutant<Matcher>("banking/reconciliation/inter-account-matcher.ts", site, "ref.length >= 21");
    expect(instructionId(widened, 21, true)).toEqual({ id: "6" });
    // `>` instead of `>=`: a 20-character reference with no weave is trusted, though it may have been cut.
    const flipped = await loadMutant<Matcher>("banking/reconciliation/inter-account-matcher.ts", site, "ref.length > REF_NUMBER_MAX_LENGTH");
    expect(instructionId(flipped, 20, false)).toEqual({ id: "68" });
  });

  it("state_treasury_cut_text: a 148-character description names its invoice, one of 149 or 150 characters may be cut and is held", async () => {
    const invoice = { id: 601, number: "90400222", clients_id: 801, gross_price: 610, status: "CONFIRMED", payment_status: "NOT_PAID", cl_currencies_id: "EUR", create_date: "2026-03-02" };
    const decide = (module: TreasuryMatch, length: number) => {
      const rest = "Arve nr. 90400222\n[source_direction=DBIT]";
      const row = { id: 1, status: "PROJECT", type: "C", amount: 610, date: "2026-03-10", cl_currencies_id: "EUR", description: `${"x".repeat(length - rest.length - 1)} ${rest}` };
      const [tx, purchase] = [row, invoice] as unknown as [Transaction, Parameters<TreasuryMatch["readStateTreasuryPayment"]>[2][number]];
      return { kind: module.readStateTreasuryPayment(tx, [], [purchase], [tx]).kind };
    };
    const reach = await assertConstantBoundary("state_treasury_cut_text", edgeProbes<TreasuryMatch>("stored description length", [
      [148, 1, "inside", { kind: "invoice" }], [149, 1, "outside", { kind: "hold" }], [150, 1, "outside", { kind: "hold" }],
    ], decide));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  // Cross-source day reconciliation: one LHV entry against one booked CAMT row (and back), all fields agreeing.
  const PARTY = { counterparty_name: "Synthetic Supplier OÜ", counterparty_iban: "EE221010220000000003" };
  const entryOf = (ref: string, source: "lhv" | undefined): ParsedCamtEntry => ({
    date: "2026-03-10", amount: 24.5, currency: "EUR", direction: "DBIT", description: "Synthetic invoice 1 payment", ...PARTY,
    reference_number: ref, bank_reference: source === "lhv" ? "201" : "CAMTREF201", duplicate: false, duplicate_transaction_ids: [],
    ...(source === "lhv" ? { source } : { end_to_end_id: ref }),
  }) as ParsedCamtEntry;
  /** The row an import of `entry` stores, read back as the API does. */
  const bookedRow = (entry: ParsedCamtEntry): Transaction => ({
    id: 9001, accounts_dimensions_id: 7, date: entry.date, amount: entry.amount, cl_currencies_id: "EUR", status: "CONFIRMED", is_deleted: false,
    type: "C", bank_ref_number: null, bank_account_no: null, bank_account_name: entry.counterparty_name ?? null,
    ref_number: canonicalRefNumber(entry.reference_number).value ?? null, description: buildCamtDescriptionWithMetadata(entry.description, entry)!,
  }) as Transaction;
  const crossSource = (module: DayReconciliation, entry: ParsedCamtEntry, row: Transaction) => {
    const result = module.findCrossSourceMatches({ entries: [entry], ledger: [row], dimension: 7, consumed: new Set(), closingDate: "2026-12-31" });
    return { outcome: result.matches.has(entry) ? "match" : result.ambiguous.get(entry)?.kind ?? "create" };
  };

  // The CAMT row stores its reference without r=p (not structured): name, IBAN, text and reference agree.
  const legacyProbe = (module: DayReconciliation, length: number) => {
    const row = bookedRow(entryOf(reference(length), undefined));
    expect(row.ref_number).toBe(reference(length));
    expect(extractCamtDescriptionMetadata(row.description).paymentReference).toBeUndefined();
    return crossSource(module, entryOf(reference(length), "lhv"), row);
  };
  // At 20 the LHV row was cut from a 21-character reference (no r=p); the CAMT entry carries the 20-character prefix.
  const lhvRowProbe = (module: DayReconciliation, length: number) => {
    const row = bookedRow(entryOf(length === 20 ? reference(21) : reference(length), "lhv"));
    expect(row.ref_number?.length).toBe(length);
    expect(extractCamtDescriptionMetadata(row.description).paymentReference).toBeUndefined();
    const entry = { ...entryOf(row.ref_number!, undefined), end_to_end_id: "E2E-201" };
    return crossSource(module, entry, row);
  };
  const proof = (module: DuplicateIdentity, length: number) => {
    const entry = entryOf(reference(length), "lhv");
    return { proof: extractCamtDescriptionMetadata(module.buildCamtDescriptionWithMetadata(entry.description, entry)).paymentReference === true };
  };

  it("camt_legacy_reference_cap: a CAMT row's legacy reference proves the LHV entry at 19 characters, not at 20", async () => {
    const reach = await assertConstantBoundary("camt_legacy_reference_cap", edgeProbes<DayReconciliation>("CAMT row reference length", [
      [19, 1, "inside", { outcome: "match" }], [20, 1, "outside", { outcome: "key" }],
    ], legacyProbe));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("lhv_row_reference_cap: an LHV row's 19-character reference proves the CAMT entry; a 20-character one cut from 21 does not", async () => {
    const reach = await assertConstantBoundary("lhv_row_reference_cap", edgeProbes<DayReconciliation>("LHV row reference length", [
      [19, 1, "inside", { outcome: "match" }], [20, 1, "outside", { outcome: "key" }],
    ], lhvRowProbe));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("lhv_reference_completeness_proof: only an uncut 20-character LHV reference gets the r=p proof", async () => {
    const reach = await assertConstantBoundary("lhv_reference_completeness_proof", [19, 20, 21].map(length => ({
      id: `LHV reference length ${length}`, offset: length - 20, group: "single" as const, expected: { proof: length === 20 },
      run: (module: DuplicateIdentity) => proof(module, length),
    })));
    expect(pairs(reach)).toEqual(["pointwise single"]);
  });

  it("each cap read with its comparison flipped decides the cap itself the other way", async () => {
    const wire = await loadMutant<RefNumber>("ref-number.ts", "trimmed.length <= REF_NUMBER_MAX_LENGTH", "trimmed.length < REF_NUMBER_MAX_LENGTH");
    expect(wire.canonicalRefNumber(reference(20)).truncated).toBe(true);
    const legacy = await loadMutant<DayReconciliation>("camt/day-reconciliation.ts",
      "row.ref_number.length >= REF_NUMBER_MAX_LENGTH) return false;", "row.ref_number.length > REF_NUMBER_MAX_LENGTH) return false;");
    expect(legacyProbe(legacy, 20)).toEqual({ outcome: "match" });
    const lhvRow = await loadMutant<DayReconciliation>("camt/day-reconciliation.ts",
      "? row.ref_number.length >= REF_NUMBER_MAX_LENGTH", "? row.ref_number.length > REF_NUMBER_MAX_LENGTH");
    expect(lhvRowProbe(lhvRow, 20)).toEqual({ outcome: "match" });
    const completeness = await loadMutant<DuplicateIdentity>("camt/duplicate-identity.ts",
      "ref.value?.length === REF_NUMBER_MAX_LENGTH", "ref.value?.length <= REF_NUMBER_MAX_LENGTH");
    expect(proof(completeness, 19)).toEqual({ proof: true });
  });
});

// ------------------------------------------------------------ I3: EMTA registration freshness
// One VAT number registered full at T0; from then on EMTA answers limited for it.
const NUMBER = FULL_ROW.vatNumber;
const T0 = Date.parse("2026-11-04T10:00:00Z");
const WEEK = 7 * 86_400_000;
const full = () => fakeEmtaFetch(emtaAnswerHtml([FULL_ROW])).impl;
const limited = () => fakeEmtaFetch(emtaAnswerHtml([{ ...FULL_ROW, limited: true }])).impl;
const at = (ms: number) => () => new Date(T0 + ms);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "threshold-probes-vat-"));
  process.env.EARVELDAJA_LOCK_DIR = join(dir, "locks");
});
afterEach(() => {
  delete process.env.EARVELDAJA_RULES_DIR;
  delete process.env.EARVELDAJA_LOCK_DIR;
  limitedVatStore.reset();
  resetEmtaKmkrCache();
  rmSync(dir, { recursive: true, force: true });
});
/** A fresh store, a cold in-process cache, and the full registration looked up and stored at T0. */
async function storedFullAtT0(module: CompanyVatStatus): Promise<void> {
  process.env.EARVELDAJA_RULES_DIR = mkdtempSync(join(dir, "rules-"));
  module.limitedVatStore.reset();
  resetEmtaKmkrCache();
  expect(await module.companyVatStatusFromInfo({ vat_number: NUMBER }, { emta: { fetch: full() }, now: at(0) })).toMatchObject({ status: "full" });
}

describe("EV3 I3 EMTA registration freshness", () => {
  it("emta_lookup_reuse: a stored full registration 7 days − 1 ms old is reused; at 7 days EMTA is asked and answers limited", async () => {
    const status = async (module: CompanyVatStatus, age: number) => {
      await storedFullAtT0(module);
      resetEmtaKmkrCache(); // cold: only the store remains
      return { status: (await module.companyVatStatusFromInfo({ vat_number: NUMBER }, { emta: { fetch: limited() }, now: at(age) })).status };
    };
    const reach = await assertConstantBoundary("emta_lookup_reuse", edgeProbes<CompanyVatStatus>("stored lookup age ms", [
      [WEEK - 1, 1, "inside", { status: "full" }], [WEEK, 1, "outside", { status: "limited" }],
    ], status));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("emta_lookup_stale: a stored registration is stale from 7 days on", async () => {
    const stale = async (module: CompanyVatStatus, age: number) => {
      await storedFullAtT0(module);
      return { stale: module.cachedCompanyVatStatus({ vat_number: NUMBER }, new Date(T0 + age)).lookup?.stale ?? null };
    };
    const reach = await assertConstantBoundary("emta_lookup_stale", edgeProbes<CompanyVatStatus>("stored lookup age ms", [
      [WEEK - 1, 1, "inside", { stale: false }], [WEEK, 1, "outside", { stale: true }],
    ], stale));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("emta_success_reuse: an in-process full answer 7 days − 1 ms old is reused; at 7 days EMTA is asked and answers limited", async () => {
    const reused = async (module: EmtaKmkr, age: number) => {
      module.resetEmtaKmkrCache();
      await module.lookupEmtaKmkrCached(NUMBER, T0, { fetch: full() });
      const { outcome } = await module.lookupEmtaKmkrCached(NUMBER, T0 + age, { fetch: limited() });
      return { limited: outcome.ok ? outcome.registration.limited : null };
    };
    const reach = await assertConstantBoundary("emta_success_reuse", edgeProbes<EmtaKmkr>("in-process answer age ms", [
      [WEEK - 1, 1, "inside", { limited: false }], [WEEK, 1, "outside", { limited: true }],
    ], reused));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("each freshness comparison flipped (< ↔ <=, >= ↔ >) decides exactly 7 days the other way", async () => {
    const reuse = await loadMutant<CompanyVatStatus>("company-vat-status.ts",
      "startedAt - Date.parse(stored.looked_up_at) < EMTA_LOOKUP_MAX_AGE_MS", "startedAt - Date.parse(stored.looked_up_at) <= EMTA_LOOKUP_MAX_AGE_MS");
    await storedFullAtT0(reuse);
    resetEmtaKmkrCache();
    expect((await reuse.companyVatStatusFromInfo({ vat_number: NUMBER }, { emta: { fetch: limited() }, now: at(WEEK) })).status).toBe("full");
    const stale = await loadMutant<CompanyVatStatus>("company-vat-status.ts",
      "now - Date.parse(winner.looked_up_at) >= EMTA_LOOKUP_MAX_AGE_MS", "now - Date.parse(winner.looked_up_at) > EMTA_LOOKUP_MAX_AGE_MS");
    await storedFullAtT0(stale);
    expect(stale.cachedCompanyVatStatus({ vat_number: NUMBER }, new Date(T0 + WEEK)).lookup?.stale).toBe(false);
    const cache = await loadMutant<EmtaKmkr>("emta-kmkr.ts", "now - cached.at < (cached.outcome.ok", "now - cached.at <= (cached.outcome.ok");
    await cache.lookupEmtaKmkrCached(NUMBER, T0, { fetch: full() });
    const { outcome } = await cache.lookupEmtaKmkrCached(NUMBER, T0 + WEEK, { fetch: limited() });
    expect(outcome.ok && outcome.registration.limited).toBe(false);
  });

  // The VAT decision itself: full at T0, limited from then on; warm = the in-process answer of T0 is still held.
  it.each([["warm", false], ["cold", true]] as const)("isCompanyVatRegistered with a %s cache: true at 7 days − 1 ms, false at 7 days and 7 days + 1 ms", async (_cache, cold) => {
    const api = { readonly: { getVatInfo: async () => ({ vat_number: NUMBER }) } };
    const decisions: boolean[] = [];
    for (const age of [WEEK - 1, WEEK, WEEK + 1]) {
      await storedFullAtT0(await import("../company-vat-status.js"));
      if (cold) resetEmtaKmkrCache();
      decisions.push(await isCompanyVatRegistered(api, { emta: { fetch: limited() }, now: at(age) }));
    }
    expect(decisions).toEqual([true, false, false]);
  });
});
