import { expect, vi, type Mock } from "vitest";
import { registerWiseImportTools } from "../tools/wise-import.js";
import type { WiseImportFullPayload } from "../wise/presenter.js";
import type { EcbRateDeps } from "../fx/ecb-rates.js";
import { roundMoney } from "../money.js";
import { parseToolPayload } from "./mcp-response.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";
import { wiseEcbDeps } from "./wise-ecb.js";

export const DEFAULT_WISE_DIMENSION = { id: 5, accounts_id: 1010, title_est: "Wise", is_deleted: false };
const DEFAULT_WISE_BANK_ACCOUNT = { accounts_dimensions_id: 5, account_name_est: "Wise EUR" };

type ClearableSpy = { mockClear(): unknown };

type WriteSpy = Mock<(...args: unknown[]) => Promise<unknown>>;

export function createWiseImportFixture(
  mockedLogAudit: ClearableSpy,
  mockedReportProgress: ClearableSpy,
) {
  function setupWiseTool(
    existingTransactions: unknown[],
    createImpl?: ReturnType<typeof vi.fn>,
    options: {
      accountDimensions?: unknown[];
      journals?: unknown[];
      bankAccounts?: unknown[];
      invoiceInfo?: unknown;
      clients?: unknown[];
      findByNameResult?: unknown[];
      purchaseInvoices?: unknown[];
      purchaseInvoiceUpdate?: ReturnType<typeof vi.fn>;
      connectionFingerprint?: string;
      runtimeSafetyContext?: ReturnType<typeof createTestRuntimeSafetyContext>;
      /** ECB source for non-EUR rows (default: offline, 1.25 per EUR for every currency). */
      ecb?: EcbRateDeps;
      /** The base_amount the fake API stores for a created non-EUR row (default round(amount / currency_rate, 2), as the live API does). */
      storedBaseAmount?: (payload: Record<string, unknown>) => number | undefined;
    } = {},
  ) {
    const server = { registerTool: vi.fn() };
    let nextDefaultCreatedId = 9001;
    const createSource = createImpl ?? vi.fn().mockImplementation(async () => ({ created_object_id: nextDefaultCreatedId++ }));
    const runtimeCreatedTransactions: unknown[] = [];
    type CreateTransaction = (payload: Record<string, unknown>) => Promise<{ created_object_id?: number } | undefined>;
    const create = vi.fn<CreateTransaction>().mockImplementation(async payload => {
      const result = await (createSource as unknown as CreateTransaction)(payload);
      if (result?.created_object_id !== undefined) {
        const rate = payload.currency_rate;
        const baseAmount = options.storedBaseAmount !== undefined
          ? options.storedBaseAmount(payload)
          : typeof rate === "number" ? roundMoney((payload.amount as number) / rate) : undefined;
        runtimeCreatedTransactions.push({
          ...payload,
          id: result.created_object_id,
          status: "PROJECT",
          is_deleted: false,
          ...(baseAmount !== undefined ? { base_amount: baseAmount } : {}),
        });
      }
      return result;
    });
    const purchaseInvoiceUpdate = options.purchaseInvoiceUpdate ?? vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
    const api = {
      clients: {
        invalidateListCache: vi.fn<() => void>(),
        listAll: vi.fn<(...args: unknown[]) => Promise<unknown[]>>().mockResolvedValue(options.clients ?? [{ id: 77, name: "Wise" }]),
        // findByNameResult answers the own-company lookup (invoice_company_name);
        // any other name gets the real substring filter over `clients`.
        findByName: vi.fn<(name: string) => Promise<unknown[]>>().mockImplementation(async name => {
          const ownName = (options.invoiceInfo as { invoice_company_name?: string } | undefined)?.invoice_company_name;
          if (options.findByNameResult !== undefined && name === ownName) return options.findByNameResult;
          const lower = name.toLowerCase();
          return ((options.clients ?? [{ id: 77, name: "Wise" }]) as Array<{ name: string }>)
            .filter(client => client.name.toLowerCase().includes(lower));
        }),
      },
      readonly: {
        // Default: the Wise account (dimension 5) is a linked bank account, plus
        // the 8610 fee dimension (wise_dimension_not_bank_account otherwise).
        getAccountDimensions: vi.fn<() => Promise<unknown[]>>().mockResolvedValue(options.accountDimensions ?? [
          DEFAULT_WISE_DIMENSION,
          {
            id: 9,
            accounts_id: 8610,
            title_est: "Muud finantskulud",
            is_deleted: false,
          },
        ]),
        getBankAccounts: vi.fn<() => Promise<unknown[]>>().mockResolvedValue(options.bankAccounts ?? [DEFAULT_WISE_BANK_ACCOUNT]),
        getInvoiceInfo: vi.fn<() => Promise<unknown>>().mockResolvedValue(options.invoiceInfo ?? {}),
        getVatInfo: vi.fn<() => Promise<unknown>>().mockResolvedValue({}),
      },
      journals: {
        invalidateListCache: vi.fn<() => void>(),
        listAllWithPostings: vi.fn<() => Promise<readonly unknown[]>>().mockResolvedValue(options.journals ?? []),
      },
      transactions: {
        connectionFingerprint: options.connectionFingerprint ?? "wise-test-connection",
        invalidateListCache: vi.fn<() => void>(),
        listAll: vi.fn<(...args: unknown[]) => Promise<unknown[]>>().mockImplementation(async () => [...existingTransactions, ...runtimeCreatedTransactions]),
        get: vi.fn<(id: number) => Promise<unknown>>().mockImplementation(async id =>
          [...existingTransactions, ...runtimeCreatedTransactions].find(tx => (tx as { id?: number }).id === id)),
        create,
        update: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockImplementation(async (id, patch) => {
          const row = runtimeCreatedTransactions.find(tx => (tx as { id?: number }).id === id);
          if (row && typeof row === "object") Object.assign(row, patch);
          return {};
        }),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn<(id: number) => Promise<unknown>>().mockResolvedValue({}),
      },
      purchaseInvoices: options.purchaseInvoices === undefined ? undefined : {
        invalidateListCache: vi.fn<() => void>(),
        listAll: vi.fn<() => Promise<unknown[]>>().mockResolvedValue(options.purchaseInvoices),
        update: purchaseInvoiceUpdate as WriteSpy,
      },
    };

    const runtimeSafetyContext = options.runtimeSafetyContext ?? createTestRuntimeSafetyContext();
    type Registration = Parameters<typeof registerWiseImportTools>;
    registerWiseImportTools(server as unknown as Registration[0], api as unknown as Registration[1],
      runtimeSafetyContext, { ecb: options.ecb ?? wiseEcbDeps() });

    const registration = server.registerTool.mock.calls.find((call: unknown[]) => call[0] === "import_wise_transactions");
    if (!registration) throw new Error("Tool was not registered");
    const rawHandler = registration[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    const handler = async (args: Record<string, unknown>) => {
      if (args.execute !== true || args.approved_command_digest !== undefined) {
        return rawHandler(args);
      }
      const preview = await rawHandler({ ...args, execute: false });
      const payload = parseWiseResponse(preview);
      if (!/^[0-9a-f]{64}$/.test(payload.approved_command_digest ?? "")) {
        return preview;
      }
      clearWiseCallHistory(api);
      // The execute path now consumes a server plan handle issued by the reviewed
      // dry run in addition to the M04 digest. Thread both through so existing
      // behaviour tests exercise the same mutation they always did.
      return rawHandler({
        ...args,
        approved_command_digest: payload.approved_command_digest,
        ...(typeof payload.plan_handle === "string" ? { plan_handle: payload.plan_handle } : {}),
      });
    };

    return {
      api,
      options: registration[1] as { description?: string; inputSchema?: Record<string, unknown> },
      handler,
      rawHandler,
      runtimeSafetyContext,
    };
  }

  function parseWiseResponse<T = WiseImportFullPayload>(result: { content: Array<{ text: string }> }): T {
    return parseToolPayload<T>(result.content[0]!.text);
  }

  type WiseApiDouble = ReturnType<typeof setupWiseTool>["api"];

  function wiseMutationSpies(api: WiseApiDouble): Array<ReturnType<typeof vi.fn>> {
    return [
      api.transactions.create,
      api.transactions.update,
      api.transactions.confirm,
      ...(api.purchaseInvoices?.update ? [api.purchaseInvoices.update] : []),
    ];
  }

  function clearWiseCallHistory(api: WiseApiDouble): void {
    for (const resource of [api.clients, api.readonly, api.journals, api.transactions, api.purchaseInvoices]) {
      if (!resource) continue;
      for (const value of Object.values(resource)) {
        if (typeof value === "function" && "mockClear" in value) {
          (value as ReturnType<typeof vi.fn>).mockClear();
        }
      }
    }
    mockedLogAudit.mockClear();
    mockedReportProgress.mockClear();
  }

  function expectNoWiseMutations(api: WiseApiDouble): void {
    for (const spy of wiseMutationSpies(api)) expect(spy).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  }

  async function runApprovedWiseImport(
    setup: ReturnType<typeof setupWiseTool>,
    args: Record<string, unknown>,
  ): Promise<{ dry: WiseImportFullPayload; executed: WiseImportFullPayload }> {
    const dry = parseWiseResponse(await setup.handler({ ...args, execute: false }));
    if (!/^[0-9a-f]{64}$/.test(dry.approved_command_digest ?? "")) {
      throw new Error("Wise dry run did not return a valid approved_command_digest");
    }
    if (typeof dry.plan_handle !== "string") {
      throw new Error("Wise dry run did not return a plan_handle");
    }
    clearWiseCallHistory(setup.api);
    const executed = parseWiseResponse(await setup.handler({
      ...args,
      execute: true,
      approved_command_digest: dry.approved_command_digest,
      plan_handle: dry.plan_handle,
    }));
    return { dry, executed };
  }

  return { setupWiseTool, parseWiseResponse, wiseMutationSpies, clearWiseCallHistory, expectNoWiseMutations, runApprovedWiseImport };
}
