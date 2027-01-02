import { describe, expect, it, vi } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { SaleInvoice, Transaction } from "../types/api.js";

// Astra EV3 (owner 2026-12-16): the bank-reconciliation confidences of the threshold inventory,
// registered in CONSTANT_BOUNDARIES and checked by assertConstantBoundary. A confidence is the
// input: the invoice scorer (matchScore) and the one-sided transfer inference answer the probe's
// score, so each decision site sees adjacent scores (one point apart); copies of the module with
// the site one point higher or lower must change a decision. Everything else is the production path.

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
const hooks = vi.hoisted(() => ({ score: undefined as number | undefined, oneSided: undefined as ((read: number) => number) | undefined, bankAccountReads: 0 }));
vi.mock("../banking/reconciliation/match-score.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../banking/reconciliation/match-score.js")>();
  return { ...actual, matchScore: (...args: Parameters<typeof actual.matchScore>) => {
    const scored = actual.matchScore(...args);
    return hooks.score === undefined ? scored : { ...scored, confidence: hooks.score };
  } };
});
vi.mock("../banking/reconciliation/inter-account-matcher.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../banking/reconciliation/inter-account-matcher.js")>();
  return { ...actual, inferOneSidedTransfer: (...args: Parameters<typeof actual.inferOneSidedTransfer>) => {
    const inference = actual.inferOneSidedTransfer(...args);
    return hooks.oneSided === undefined ? inference : { ...inference, confidence: hooks.oneSided(hooks.bankAccountReads) };
  } };
});

type Executor = typeof import("../banking/reconciliation/executor.js");
type DuplicatePolicy = typeof import("../banking/reconciliation/duplicate-policy.js");
const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);
const AT = (outside: unknown, inside: unknown, value: number, bound: "min" | "max" = "min"): ReadonlyArray<readonly [number, -1 | 1, "inside" | "outside", unknown]> =>
  bound === "min" ? [[value - 1, 1, "outside", outside], [value, 1, "inside", inside]] : [[value, 1, "inside", inside], [value + 1, 1, "outside", outside]];

/** Runs `decide` with matchScore answering `score`. */
async function scoring<T>(score: number | undefined, decide: () => Promise<T> | T): Promise<T> {
  hooks.score = score;
  try { return await decide(); } finally { hooks.score = undefined; }
}

// An open EUR 124.00 sale invoice S-5 of client 9 (reference 1232) and an incoming row with a signed CAMT marker.
const sale = { id: 5, number: "S-5", clients_id: 9, client_name: "Klient OÜ", gross_price: 124, status: "CONFIRMED", payment_status: "NOT_PAID",
  bank_ref_number: "1232", create_date: "2026-08-01", cl_currencies_id: "EUR" } as unknown as SaleInvoice;
const receipt = (fields: Partial<Transaction> = {}) => withSignedCamtMarker({ id: 43, type: "D", amount: 124, cl_currencies_id: "EUR", date: "2026-08-12",
  status: "PROJECT", is_deleted: false, clients_id: 9, accounts_dimensions_id: 9, description: "Klient OÜ", ...fields } as Transaction, "CRDT");
const reconciliationApi = (transactions: Transaction[]) => {
  const resolved = (value: unknown) => vi.fn().mockResolvedValue(value);
  return { transactions: { listAll: resolved(transactions), get: vi.fn(async (id: number) => transactions.find(tx => tx.id === id)), invalidateListCache: vi.fn() },
    clients: { listAllCached: resolved([]) },
    saleInvoices: { listAll: resolved([sale]), get: resolved(sale), invalidateListCache: vi.fn() },
    purchaseInvoices: { listAll: resolved([]), invalidateListCache: vi.fn() },
    journals: { listAll: resolved([]), listAllWithPostings: resolved([]), invalidateListCache: vi.fn() },
    readonly: { getAccounts: resolved([]), getAccountDimensions: resolved([]), getBankAccounts: resolved([]) } } as unknown as ApiContext;
};

describe("EV3 reconciliation default confidences", () => {
  it("suggest_default_min_confidence: by default an invoice scoring 50 is suggested, 49 is not", async () => {
    const suggested = (module: Executor, confidence: number) => scoring(confidence, async () =>
      ({ matched: (await module.runSuggestMatches(reconciliationApi([receipt()]), {} as never)).matched }));
    const reach = await assertConstantBoundary("suggest_default_min_confidence", edgeProbes<Executor>("score", AT({ matched: 0 }, { matched: 1 }, 50), suggested));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("exact_confirm_default_min_confidence: by default an exact match scoring 90 is confirmed, 89 is not", async () => {
    const confirmed = (module: Executor, confidence: number) => scoring(confidence, async () =>
      ({ confirms: (await module.prepareExactConfirm(reconciliationApi([receipt()]), createTestRuntimeSafetyContext(), {} as never)).projection.confirms.length }));
    const reach = await assertConstantBoundary("exact_confirm_default_min_confidence", edgeProbes<Executor>("score", AT({ confirms: 0 }, { confirms: 1 }, 90), confirmed));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("exact_confirm_ref_rule / _document_rule: below the score, a min_confidence up to 90 lets the reference or the named invoice confirm; 91 opts out", async () => {
    // matchScore answers 80: only the rules can admit the match. The input is the caller's min_confidence.
    const projected = (fields: Partial<Transaction>) => (module: DuplicatePolicy, threshold: number) => scoring(80, () =>
      ({ confirms: module.computeExactMatchProjection([receipt(fields)], [sale], [], threshold).confirms.length }));
    const ref = await assertConstantBoundary("exact_confirm_ref_rule", edgeProbes<DuplicatePolicy>("min_confidence", AT({ confirms: 0 }, { confirms: 1 }, 90, "max"),
      projected({ ref_number: "1232" })));
    const document = await assertConstantBoundary("exact_confirm_document_rule", edgeProbes<DuplicatePolicy>("min_confidence", AT({ confirms: 0 }, { confirms: 1 }, 90, "max"),
      projected({ description: "Arve S-5 tasumine" })));
    for (const reach of [ref, document]) expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("split_suggestion_confidence: a payment text naming two invoices that add up is suggested as a split at min_confidence 60, not 61", async () => {
    const invoices = [{ ...sale, id: 11, number: "201", gross_price: 30, bank_ref_number: null }, { ...sale, id: 12, number: "202", gross_price: 94, bank_ref_number: null }];
    const split = (module: Executor, minConfidence: number) => scoring(undefined, async () => {
      const api = reconciliationApi([receipt({ description: "Arve nr 201, 202" })]);
      (api.saleInvoices.listAll as ReturnType<typeof vi.fn>).mockResolvedValue(invoices);
      const result = await module.runSuggestMatches(api, { minConfidence } as never);
      return { split: result.matches.some(match => match.best_match?.match_reasons?.includes("payment_text_split")) };
    });
    const reach = await assertConstantBoundary("split_suggestion_confidence", edgeProbes<Executor>("min_confidence", AT({ split: false }, { split: true }, 60, "max"), split, "multi"));
    expect(pairs(reach)).toEqual(["positive multi"]);
  });
});

// The one-sided-verify.test.ts shapes: a EUR 60.00 row on LHV (dimension 100) whose counterparty is the
// company itself at its registered SEB account (dimension 200), with no mirror row on SEB.
function oneSidedSetup() {
  const row = { id: 7, status: "PROJECT", is_deleted: false, type: "C", amount: 60, cl_currencies_id: "EUR", date: "2026-01-21",
    accounts_id: 1020, accounts_dimensions_id: 100, clients_id: 5, bank_account_name: "Test OÜ", bank_account_no: "EE987654321098765432" };
  hooks.bankAccountReads = 0;
  const api = {
    transactions: { listAll: vi.fn().mockResolvedValue([row]), invalidateListCache: vi.fn(), get: vi.fn(async () => ({ ...row })), update: vi.fn(), withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn(async () => ({})), delete: vi.fn() },
    saleInvoices: { listAll: vi.fn().mockResolvedValue([]), get: vi.fn(), invalidateListCache: vi.fn() },
    purchaseInvoices: { listAll: vi.fn().mockResolvedValue([]), get: vi.fn(), invalidateListCache: vi.fn() },
    journals: { listAll: vi.fn().mockResolvedValue([]), listAllWithPostings: vi.fn().mockResolvedValue([]), invalidateListCache: vi.fn() },
    clients: { findByName: vi.fn().mockResolvedValue([]) },
    readonly: {
      getBankAccounts: vi.fn(async () => {
        hooks.bankAccountReads += 1;
        return [
          { id: 1, account_name_est: "LHV", account_no: "EE123456789012345678", iban_code: "EE123456789012345678", accounts_dimensions_id: 100 },
          { id: 2, account_name_est: "SEB", account_no: "EE987654321098765432", iban_code: "EE987654321098765432", accounts_dimensions_id: 200 },
        ];
      }),
      getAccountDimensions: vi.fn().mockResolvedValue([{ id: 100, accounts_id: 1020 }, { id: 200, accounts_id: 1020 }]),
      getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Test OÜ" }),
    },
  };
  return { api: api as unknown as ApiContext, mocks: api };
}
const ONE_SIDED_INPUT = { maxDateGap: undefined, targetAccountsDimensionsId: undefined };

describe("EV3 one-sided transfer confidence", () => {
  it("one_sided_plan_min_confidence: a one-sided own-account transfer inferred at 50 is planned for booking, 49 is not", async () => {
    const planned = async (module: Executor, confidence: number) => {
      hooks.oneSided = () => confidence;
      try {
        const preview = await module.prepareInterAccount(oneSidedSetup().api, createTestRuntimeSafetyContext(), ONE_SIDED_INPUT);
        return { one_sided: preview.match.matchedOneSided.map(row => row.transaction_id) };
      } finally { hooks.oneSided = undefined; }
    };
    const reach = await assertConstantBoundary("one_sided_plan_min_confidence", edgeProbes<Executor>("inferred confidence", AT({ one_sided: [] }, { one_sided: [7] }, 50), planned));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("one_sided_execute_min_confidence: at execute, the re-inferred transfer must still reach 50 or the planned row is not confirmed", async () => {
    // Bank-account reads 1–2 are the dry-run and execute matching runs (planned at 95); read 3 is the execute-time verification.
    const confirmed = async (module: Executor, confidence: number) => {
      hooks.oneSided = read => read < 3 ? 95 : confidence;
      try {
        const { api, mocks } = oneSidedSetup();
        const context = createTestRuntimeSafetyContext();
        const preview = await module.prepareInterAccount(api, context, ONE_SIDED_INPUT);
        await module.executeInterAccount(api, context, { ...ONE_SIDED_INPUT, planHandle: preview.planHandle });
        return { confirmed: mocks.transactions.confirm.mock.calls.length > 0 };
      } finally { hooks.oneSided = undefined; }
    };
    const reach = await assertConstantBoundary("one_sided_execute_min_confidence", edgeProbes<Executor>("re-inferred confidence", AT({ confirmed: false }, { confirmed: true }, 50), confirmed));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});
