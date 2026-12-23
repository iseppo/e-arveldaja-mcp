import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountingWorkflowApi, fixtureAccountDimension, fixtureBankAccount } from "../__fixtures__/accounting-workflow.js";
import { camt08Xml, LHV_FIXTURE_IBAN } from "../__fixtures__/lhv-statement.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { IDENTITY_CASE_DIMENSION as DIMENSION, camtIdentityCase } from "../__fixtures__/camt-identity-cases.js";
import {
  buildBatchDuplicateKey,
  buildDuplicateLookup,
  buildExistingDuplicateKeysForEntry,
  buildPossibleDuplicateLookup,
  createCamtIdentityCache,
  findDuplicateTransactionIds,
  findExactKeyOccurrences,
  findLossyIdentityConflicts,
  findPartialLegacyEntries,
  findRepeatedBankReferences,
  type CamtIdentityCache,
} from "./duplicate-identity.js";
import { buildCamtJournalCoverageContext } from "./journal-coverage.js";
import * as markerIdentity from "./marker-identity.js";
import { buildCamtDescriptionWithMetadataV1 } from "./marker-render-v1.js";
import { createCamtOperations } from "./operations.js";
import { resetPendingCamtWritesForTests } from "./pending-writes.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";

// Counts the hashed bank references; every call still runs.
vi.mock("./marker-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./marker-identity.js")>();
  return { ...actual, bankReferenceLookupKey: vi.fn(actual.bankReferenceLookupKey) };
});
vi.mock("./marker-render-v1.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./marker-render-v1.js")>();
  return { ...actual, buildCamtDescriptionWithMetadataV1: vi.fn(actual.buildCamtDescriptionWithMetadataV1) };
});
const renderedOldForms = vi.mocked(buildCamtDescriptionWithMetadataV1);
const hashedReferences = vi.mocked(markerIdentity.bankReferenceLookupKey);

/** The identity decisions an execute run makes before a write. */
function decide(entries: ParsedCamtEntry[], ledger: Transaction[], cache?: CamtIdentityCache) {
  const lookup = buildDuplicateLookup(ledger, DIMENSION);
  const occurrences = findExactKeyOccurrences(entries, DIMENSION, cache);
  const repeated = findRepeatedBankReferences(entries);
  const fresh = entries.map(entry => {
    const ids = findDuplicateTransactionIds(entry, lookup, repeated, DIMENSION, occurrences.get(buildBatchDuplicateKey(entry)), cache);
    return { ...entry, duplicate: ids.length > 0, duplicate_transaction_ids: ids };
  });
  const partial = findPartialLegacyEntries(fresh, lookup, DIMENSION, buildPossibleDuplicateLookup(ledger, DIMENSION), cache);
  return {
    occurrences,
    duplicates: fresh.map(entry => entry.duplicate_transaction_ids),
    lossy: findLossyIdentityConflicts(entries, lookup, DIMENSION, cache),
    partial: fresh.flatMap((entry, index) => partial.has(entry) ? [index] : []),
  };
}

const SEEDS = Array.from({ length: 8 }, (_, index) => index + 1);

describe("CAMT identity cache", () => {
  beforeEach(() => hashedReferences.mockClear());

  it("decides exactly as without it, over a ledger that grows during the run", () => {
    const seen = { duplicates: 0, lossy: 0, partial: 0 };
    for (const seed of SEEDS) {
      const { entries, ledger } = camtIdentityCase(seed);
      const cache = createCamtIdentityCache();
      for (const rows of [ledger.slice(0, Math.floor(ledger.length / 2)), ledger, ledger]) {
        const expected = decide(entries, rows);
        expect(decide(entries, rows, cache), `seed ${seed}`).toEqual(expected);
        seen.duplicates += expected.duplicates.filter(ids => ids.length > 0).length;
        seen.lossy += expected.lossy.size;
        seen.partial += expected.partial.length;
      }
    }
    // The generated statements reach every kind of decision.
    expect(Math.min(seen.duplicates, seen.lossy, seen.partial)).toBeGreaterThan(0);
  });

  it("never serves an entry's old keys after the entry changed", () => {
    const { entries } = camtIdentityCase(1);
    const entry = { ...entries.find(candidate => candidate.bank_reference)!, legacy_identities: undefined };
    const cache = createCamtIdentityCache();
    const before = buildExistingDuplicateKeysForEntry(entry, DIMENSION, cache);
    entry.amount += 1;
    const after = buildExistingDuplicateKeysForEntry(entry, DIMENSION, cache);
    expect(after).toEqual(buildExistingDuplicateKeysForEntry(entry, DIMENSION));
    expect(after).not.toEqual(before);
    expect(buildExistingDuplicateKeysForEntry(entry, DIMENSION + 1, cache)).toEqual(buildExistingDuplicateKeysForEntry(entry, DIMENSION + 1));
  });

  it("tells an alias that clears a field from one that leaves it out", () => {
    const entry: ParsedCamtEntry = {
      date: "2026-12-01", amount: 10, currency: "EUR", direction: "DBIT", counterparty_name: "Synthetic Vendor OÜ",
      description: "Invoice 1", bank_reference: "SCN-1", duplicate: false, duplicate_transaction_ids: [],
    };
    const cache = createCamtIdentityCache();
    for (const alias of [{ amount: 5 }, { amount: 5, description: undefined }]) {
      const aliased = { ...entry, legacy_identities: [alias as never] };
      expect(buildExistingDuplicateKeysForEntry(aliased, DIMENSION, cache)).toEqual(buildExistingDuplicateKeysForEntry(aliased, DIMENSION));
    }
  });

  it("keeps an execute's identity work in step with the rows, not with their square", async () => {
    const renderings = async (rows: number) => {
      resetPendingCamtWritesForTests();
      const ledger: Array<Record<string, unknown>> = [];
      const api = createAccountingWorkflowApi({
        allowWrites: true,
        accountDimensions: [fixtureAccountDimension({ id: DIMENSION })],
        bankAccounts: [fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: LHV_FIXTURE_IBAN, account_no: LHV_FIXTURE_IBAN })],
      });
      api.transactions.listAll.mockImplementation(async () => ledger.map(row => ({ ...row })));
      api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) => {
        const id = 9_001 + ledger.length;
        ledger.push({ ...payload, id, status: "PROJECT", is_deleted: false });
        return { code: 200, created_object_id: id, messages: [] };
      });
      const xml = camt08Xml({
        from: "2026-12-01", to: "2026-12-10",
        entries: Array.from({ length: rows }, (_, index) => ({
          date: "2026-12-05", amount: (10 + index).toFixed(2), direction: "DBIT" as const, ref: `SCN${String(index).padStart(29, "0")}`, text: `Purchase ${index}`,
        })),
      });
      const operations = createCamtOperations(api, createTestRuntimeSafetyContext());
      const input = { source: { file_path: `base64:${Buffer.from(xml).toString("base64")}` }, accountsDimensionsId: DIMENSION, dateFrom: undefined, dateTo: undefined };
      const preview = await operations.prepareImport(input);
      if (!preview.ok) throw new Error("prepare failed");
      renderedOldForms.mockClear();
      const executed = await operations.executeImport({ ...input, planHandle: preview.value.planHandle });
      if (!executed.ok) throw new Error("execute failed");
      expect(executed.value.createdCount).toBe(rows);
      return renderedOldForms.mock.calls.length;
    };
    const four = await renderings(4);
    expect(four).toBeGreaterThan(0);
    expect(await renderings(12)).toBeLessThanOrEqual(3 * four);
  });
});

describe("CAMT journal coverage context", () => {
  it("hashes each entry's bank reference a fixed number of times, whatever the number of journals", () => {
    const { entries } = camtIdentityCase(3, 40);
    const hashes = (count: number) => {
      hashedReferences.mockClear();
      buildCamtJournalCoverageContext({
        snapshot: {
          journals: Array.from({ length: count }, (_, index) => ({ id: index + 1, effective_date: "2026-12-01", registered: true, operation_type: "ENTRY", document_number: null, postings: [] })),
          accountId: 1020, bankAccounts: [], accountDimensions: [],
          interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }),
        },
        dimensionId: DIMENSION, entries, ledgerTransactions: [],
      });
      return hashedReferences.mock.calls.length;
    };
    expect(hashes(200)).toBe(hashes(2));
  });
});
