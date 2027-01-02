import { vi, type Mock } from "vitest";
import { createWiseOperations } from "../wise/operations.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";
import { wiseEcbDeps } from "./wise-ecb.js";

type WiseOperationsApiMock = {
  clients: Record<"invalidateListCache" | "listAll" | "findByName", Mock>;
  readonly: Record<"getAccountDimensions" | "getAccounts" | "getBankAccounts" | "getInvoiceInfo" | "getVatInfo", Mock>;
  journals: Record<"invalidateListCache" | "listAllWithPostings", Mock>;
  transactions: Record<"invalidateListCache" | "listAll" | "create" | "get" | "update" | "confirm", Mock> & { connectionFingerprint: string };
  purchaseInvoices: undefined;
};

export function setup(): {
  api: WiseOperationsApiMock;
  operations: ReturnType<typeof createWiseOperations>;
  runtimeSafetyContext: ReturnType<typeof createTestRuntimeSafetyContext>;
} {
  const create = vi.fn().mockResolvedValue({ created_object_id: 9001 });
  const api = {
    clients: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([{ id: 77, name: "Wise" }]),
      findByName: vi.fn().mockResolvedValue([]),
    },
    readonly: {
      // The Wise account (dimension 5) is a linked bank account.
      getAccountDimensions: vi.fn().mockResolvedValue([
        { id: 5, accounts_id: 1010, title_est: "Wise", is_deleted: false },
        { id: 9, accounts_id: 8610, title_est: "Muud finantskulud", is_deleted: false },
      ]),
      getAccounts: vi.fn().mockResolvedValue([{ id: 2610, name_est: "Võlad töövõtjatele", is_valid: true }]),
      getBankAccounts: vi.fn().mockResolvedValue([{ accounts_dimensions_id: 5, account_name_est: "Wise EUR" }]),
      getInvoiceInfo: vi.fn().mockResolvedValue({}),
      getVatInfo: vi.fn().mockResolvedValue({}),
    },
    journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    transactions: {
      connectionFingerprint: "wise-ops-test",
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      create,
      get: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
    },
    purchaseInvoices: undefined,
  };
  const runtimeSafetyContext = createTestRuntimeSafetyContext();
  const operations = createWiseOperations(api as unknown as ApiContext, runtimeSafetyContext, { ecb: wiseEcbDeps() });
  return { api, operations, runtimeSafetyContext };
}

export const baseInput = (source: string) => ({
  source: { file_path: source },
  accountsDimensionsId: 5,
  feeAccountDimensionsId: undefined,
  feeAccountRelationId: undefined,
  interAccountDimensionId: undefined,
  confirmOwnTransferIds: undefined,
  approvedCommandDigest: undefined,
  dateFrom: undefined,
  dateTo: undefined,
  skipJarTransfers: undefined,
});

export function reviewedInput(id = "TRANSFER-101", amount = 30) {
  return {
    ...baseInput(""), source: {}, notOwnTransferIds: id.startsWith("TRANSFER-") ? [id] : [],
    reviewedActivity: {
      profileId: 31, balanceId: 49, companyName: "Example OÜ", digest: "a".repeat(64),
      rows: [{
        rowIndex: 0, id, status: "COMPLETED", direction: "OUT",
        createdOn: "2026-03-01 10:00:00", finishedOn: "2026-03-01 10:00:00",
        sourceFeeAmount: 0, sourceFeeCurrency: "EUR", targetFeeAmount: 0, targetFeeCurrency: "EUR",
        sourceName: "Example OÜ", sourceAmount: amount, sourceCurrency: "EUR",
        targetName: "Vendor AS", targetAmount: amount, targetCurrency: "EUR", exchangeRate: 1,
        category: "", reference: "", note: "",
      }],
    },
  };
}
