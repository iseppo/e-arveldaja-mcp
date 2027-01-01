import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Journal, SaleInvoice, PurchaseInvoice } from "../types/api.js";
import type { ApiContext } from "./crud-tools.js";
import { computeAllBalances, computeBalanceSheetReport, computeProfitAndLossReport, computeTrialBalanceReport, gatherMonthEndScan, loadMonthEndScan, monthEndSummary, monthEndWarnings, registerFinancialStatementTools, type MonthEndChecklistExtras } from "./financial-statements.js";
import { parseMcpResponse, parseToolPayload } from "../__fixtures__/mcp-response.js";
import { makeAccount, makePosting, makeJournal } from "../__fixtures__/accounting.js";
import { clearRuntimeCaches } from "../cache-control.js";
import type { ToolExposureConfig } from "../config.js";
import { createReportingOperations } from "../reporting/operations.js";
import type { BalanceSheetResult, ProfitAndLossResult } from "../reporting/types.js";
import type { PayrollRemainderRoute } from "../banking/payroll-remainder-route.js";

vi.mock("../cache-control.js", () => ({
  clearRuntimeCaches: vi.fn(() => ({
    scope: "all",
    caches_cleared: ["api_responses", "reference_data", "vat_warning_dedupe"],
  })),
  cacheClearMetadata: (result: { scope: string } | undefined) => result
    ? { cache: { fresh: true, cleared: true, scope: result.scope } }
    : {},
}));

const clearRuntimeCachesMock = vi.mocked(clearRuntimeCaches);

beforeEach(() => {
  clearRuntimeCachesMock.mockClear();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSaleInvoice(
  overrides: Partial<SaleInvoice> & Pick<SaleInvoice, "id" | "create_date" | "journal_date" | "term_days">,
): SaleInvoice {
  return {
    sale_invoice_type: "INVOICE",
    cl_templates_id: 1,
    clients_id: 1,
    cl_countries_id: "EE",
    number_suffix: "1",
    cl_currencies_id: "EUR",
    show_client_balance: false,
    status: "CONFIRMED",
    payment_status: "NOT_PAID",
    ...overrides,
  };
}

function makePurchaseInvoice(
  overrides: Partial<PurchaseInvoice> & Pick<PurchaseInvoice, "id" | "create_date" | "journal_date" | "term_days">,
): PurchaseInvoice {
  return {
    clients_id: 1,
    client_name: "Supplier",
    number: "INV-1",
    cl_currencies_id: "EUR",
    status: "CONFIRMED",
    payment_status: "NOT_PAID",
    ...overrides,
  };
}

function createApi(options: {
  accounts?: Account[];
  journals?: Journal[];
  saleInvoices?: SaleInvoice[];
  purchaseInvoices?: PurchaseInvoice[];
  transactions?: unknown[];
}): ApiContext {
  return {
    readonly: {
      getAccounts: vi.fn().mockResolvedValue(options.accounts ?? []),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
    },
    journals: {
      listAllWithPostings: vi.fn().mockResolvedValue(options.journals ?? []),
      listAll: vi.fn().mockResolvedValue(options.journals ?? []),
      get: vi.fn(async (id: number) => (options.journals ?? []).find(j => j.id === id) ?? { id, postings: [] }),
    },
    saleInvoices: {
      listAll: vi.fn().mockResolvedValue(options.saleInvoices ?? []),
    },
    purchaseInvoices: {
      listAll: vi.fn().mockResolvedValue(options.purchaseInvoices ?? []),
    },
    transactions: {
      listAll: vi.fn().mockResolvedValue(options.transactions ?? []),
    },
  } as unknown as ApiContext;
}

function setupTool(
  toolName: string,
  options: Parameters<typeof createApi>[0],
  exposure?: Partial<Pick<ToolExposureConfig, "enableSales" | "enableAnnualReport">>,
): (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> {
  const server = { registerTool: vi.fn() } as any;
  const api = createApi(options);
  registerFinancialStatementTools(server, api, exposure);

  const registration = server.registerTool.mock.calls.find(([name]: [string]) => name === toolName);
  if (!registration) throw new Error(`Tool '${toolName}' was not registered`);
  // mcp-compat calls server.registerTool(name, config, callback) — callback is at index 2
  return registration[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

// ---------------------------------------------------------------------------
// computeAllBalances — unit tests (directly exported)
// ---------------------------------------------------------------------------

describe("computeAllBalances", () => {
  it("returns D-type account balance as debit - credit", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-10", [
          makePosting(1000, "D", 500),
          makePosting(1000, "C", 100),
        ]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances).toHaveLength(1);
    expect(balances[0]!.account_id).toBe(1000);
    expect(balances[0]!.balance_type).toBe("D");
    expect(balances[0]!.debit_total).toBe(500);
    expect(balances[0]!.credit_total).toBe(100);
    expect(balances[0]!.balance).toBe(400); // 500 - 100
  });

  it("returns C-type account balance as credit - debit", async () => {
    const api = createApi({
      accounts: [makeAccount(2000, "C", "Kohustused", "Payable")],
      journals: [
        makeJournal("2024-01-10", [
          makePosting(2000, "C", 300),
          makePosting(2000, "D", 50),
        ]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances).toHaveLength(1);
    expect(balances[0]!.balance_type).toBe("C");
    expect(balances[0]!.balance).toBe(250); // 300 - 50
  });

  it("uses base_amount over amount for multi-currency postings", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-10", [
          // amount is USD, base_amount is EUR
          makePosting(1000, "D", 120, 100),
        ]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances[0]!.debit_total).toBe(100); // uses base_amount
    expect(balances[0]!.balance).toBe(100);
  });

  it("skips deleted journals", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-10", [makePosting(1000, "D", 500)], { is_deleted: true }),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances).toHaveLength(0);
  });

  it("skips unregistered journals", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-10", [makePosting(1000, "D", 500)], { registered: false }),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances).toHaveLength(0);
  });

  it("skips deleted postings", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-10", [
          { accounts_id: 1000, type: "D", amount: 500, is_deleted: true },
        ]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances).toHaveLength(0);
  });

  it("filters by dateFrom and dateTo", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-05", [makePosting(1000, "D", 100)]),
        makeJournal("2024-01-15", [makePosting(1000, "D", 200)]),
        makeJournal("2024-01-25", [makePosting(1000, "D", 400)]),
      ],
    });

    const balances = await computeAllBalances(api, "2024-01-10", "2024-01-20");
    expect(balances).toHaveLength(1);
    expect(balances[0]!.debit_total).toBe(200); // only the middle journal
  });

  it("results are sorted by account_id", async () => {
    const api = createApi({
      accounts: [
        makeAccount(3000, "C", "Omakapital", "Equity"),
        makeAccount(1000, "D", "Varad", "Bank"),
      ],
      journals: [
        makeJournal("2024-01-10", [
          makePosting(3000, "C", 1000),
          makePosting(1000, "D", 1000),
        ]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances[0]!.account_id).toBe(1000);
    expect(balances[1]!.account_id).toBe(3000);
  });

  it("accumulates postings across multiple journals", async () => {
    const api = createApi({
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-01-01", [makePosting(1000, "D", 100)]),
        makeJournal("2024-01-02", [makePosting(1000, "D", 200)]),
        makeJournal("2024-01-03", [makePosting(1000, "C", 50)]),
      ],
    });

    const balances = await computeAllBalances(api);
    expect(balances[0]!.debit_total).toBe(300);
    expect(balances[0]!.credit_total).toBe(50);
    expect(balances[0]!.balance).toBe(250);
  });
});

// ---------------------------------------------------------------------------
// API opening journals participate in the same accounting and date filters.
// ---------------------------------------------------------------------------

describe("opening balance folding", () => {
  const BANK_ACCOUNT_ID = 1020;
  const CAPITAL_ACCOUNT_ID = 2900;

  const CHART = [
    makeAccount(BANK_ACCOUNT_ID, "D", "Varad", "Pank", "Bank"),
    makeAccount(CAPITAL_ACCOUNT_ID, "C", "Omakapital", "Kapital", "Capital"),
  ];

  function openingJournal(): Journal {
    return makeJournal("2024-12-12", [
      makePosting(BANK_ACCOUNT_ID, "D", 1000),
      makePosting(CAPITAL_ACCOUNT_ID, "C", 1000),
    ], { id: 800, operation_type: "INITIAL" });
  }

  it("includes API INITIAL once in compute_trial_balance", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text) as {
      accounts: Array<{ account_id: number; debit_total: number }>;
      totals: { debit: number; credit: number };
      warnings: string[];
    };
    const bankRow = payload.accounts.find(a => a.account_id === BANK_ACCOUNT_ID)!;

    expect(bankRow.debit_total).toBe(1500); // 500 existing + 1000 opening
    expect(payload.totals.debit).toBe(1500);
    expect(payload.totals.credit).toBe(1500);
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances are not captured")]),
    );
  });

  it("shows the out-of-window note for compute_trial_balance when date_from excludes API INITIAL", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_from: "2025-01-01" });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      accounts: Array<{ account_id: number; debit_total: number }>;
      warnings: string[];
    };
    const bankRow = payload.accounts.find(a => a.account_id === BANK_ACCOUNT_ID)!;

    // date_from (2025-01-01) is after the opening date (2024-12-12), so the
    // opening journal is excluded — only the in-window 500 is counted.
    expect(bankRow.debit_total).toBe(500);
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("outside this date range")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances are not captured")]),
    );
  });

  it("leaves compute_trial_balance unchanged without API INITIAL", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: CHART,
      journals: [
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text) as {
      accounts: Array<{ account_id: number; debit_total: number }>;
      warnings: string[];
    };
    const bankRow = payload.accounts.find(a => a.account_id === BANK_ACCOUNT_ID)!;

    expect(bankRow.debit_total).toBe(500);
    expect(payload.warnings).toEqual([]);
  });

  it("includes API INITIAL once in compute_balance_sheet", async () => {
    const handler = setupTool("compute_balance_sheet", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text) as {
      assets: { total: number };
      equity: { total: number };
      warnings: string[];
    };

    expect(payload.assets.total).toBe(1500); // 500 existing + 1000 opening
    expect(payload.equity.total).toBe(1500);
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
  });

  it("shows the out-of-window note for compute_balance_sheet when date_to precedes API INITIAL", async () => {
    const handler = setupTool("compute_balance_sheet", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_to: "2024-06-01" });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      assets: { total: number };
      warnings: string[];
    };

    // date_to (2024-06-01) is before the opening date (2024-12-12) and before
    // the regular journal (2025-01-10) too, so both are excluded — this test
    // is about the warning, not the (zero) figure.
    expect(payload.assets.total).toBe(0);
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("outside this date range")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances are not captured")]),
    );
  });

  it("names a registered journal without posting rows in every statement", async () => {
    const journals = [makeJournal("2026-01-10", [{ ...makePosting(1020, "D", 5), is_deleted: true }], { id: 77 })];
    const api = { readonly: { getAccounts: async () => [] }, journals: { listAllWithPostings: async () => journals } } as unknown as ApiContext;
    for (const report of [await computeTrialBalanceReport(api), await computeBalanceSheetReport(api, "2026-12-31"),
      await computeProfitAndLossReport(api, "2026-01-01", "2026-12-31")]) {
      expect(report.warnings.join(" ")).toContain("Registered journal(s) 77 have no posting rows");
    }
    expect((await computeProfitAndLossReport(api, "2026-02-01", "2026-12-31")).warnings).toEqual([]);
  });

  it("leaves compute_balance_sheet unchanged without API INITIAL", async () => {
    const handler = setupTool("compute_balance_sheet", {
      accounts: CHART,
      journals: [
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text) as {
      assets: { total: number };
      equity: { total: number };
      warnings: string[];
    };

    expect(payload.assets.total).toBe(500);
    expect(payload.equity.total).toBe(500);
    expect(payload.warnings).toEqual([]);
  });

  it("shows the out-of-window note for compute_profit_and_loss when the opening date is outside the period", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_from: "2025-01-01", date_to: "2025-01-31" });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings: string[];
    };

    // Opening balance is dated 2024-12-12, outside this P&L period
    // (2025-01-01..2025-01-31) — API INITIAL is excluded from
    // these figures, so the note must reflect out-of-window, not "applied".
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("outside this date range")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances are not captured")]),
    );
  });

  it("includes API INITIAL in compute_profit_and_loss when its date is in the period", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: CHART,
      journals: [
        openingJournal(),
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_from: "2024-12-01", date_to: "2025-01-31" });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings: string[];
    };

    // Opening date (2024-12-12) is within this period, so it counts as
    // "applied" — BANK/CAPITAL opening entries are Varad/Omakapital so they
    // don't move the Tulud/Kulud totals here, but the note must say applied.
    expect(payload.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances applied")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Opening balances are not captured")]),
    );
    expect(payload.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("outside this date range")]),
    );
  });

  it("leaves compute_profit_and_loss unchanged without API INITIAL", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: CHART,
      journals: [
        makeJournal("2025-01-10", [
          makePosting(BANK_ACCOUNT_ID, "D", 500),
          makePosting(CAPITAL_ACCOUNT_ID, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_from: "2025-01-01", date_to: "2025-01-31" });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings: string[];
    };

    expect(payload.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// compute_trial_balance — debits = credits invariant
// ---------------------------------------------------------------------------

describe("compute_trial_balance", () => {
  it("total debits equal total credits for balanced journals", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: [
        makeAccount(1000, "D", "Varad", "Bank"),
        makeAccount(3001, "C", "Tulud", "Revenue"),
      ],
      journals: [
        makeJournal("2024-06-01", [
          makePosting(1000, "D", 1000),
          makePosting(3001, "C", 1000),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.totals.debit).toBe(1000);
    expect(payload.totals.credit).toBe(1000);
    expect(payload.totals.difference).toBe(0);
    expect(payload.warnings).toEqual([]);
  });

  it("passes date range through to the output", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: [],
      journals: [],
    });

    const result = await handler({ date_from: "2024-01-01", date_to: "2024-12-31" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.period.from).toBe("2024-01-01");
    expect(payload.period.to).toBe("2024-12-31");
  });

  it("clears runtime caches before computing when fresh is true", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: [],
      journals: [],
    });

    const result = await handler({ fresh: true });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(clearRuntimeCachesMock).toHaveBeenCalledOnce();
    expect(payload.cache).toEqual({
      fresh: true,
      cleared: true,
      scope: "all",
    });
  });

  it("total debits equal total credits when sub-cent postings split across accounts round differently per-account (raw-sum rounding)", async () => {
    // Three separate D-type accounts each receive a single 0.005 posting;
    // one C-type account receives three matching 0.005 credits. The ledger
    // is balanced at the raw level (0.015 D == 0.015 C), but each D account
    // independently rounds 0.005 -> 0.01, so naively summing the three
    // per-account debit_total fields gives 0.03 while the single C account's
    // credit_total (rounded once from its own raw 0.015) is 0.02 — a false
    // ±0.01 trial-balance mismatch. Rounding the RAW grand totals once
    // instead must agree: both round to 0.02.
    const handler = setupTool("compute_trial_balance", {
      accounts: [
        makeAccount(1000, "D", "Varad", "A"),
        makeAccount(1001, "D", "Varad", "B"),
        makeAccount(1002, "D", "Varad", "C"),
        makeAccount(9000, "C", "Tulud", "Revenue"),
      ],
      journals: [
        makeJournal("2024-06-01", [makePosting(1000, "D", 0.005), makePosting(9000, "C", 0.005)]),
        makeJournal("2024-06-02", [makePosting(1001, "D", 0.005), makePosting(9000, "C", 0.005)]),
        makeJournal("2024-06-03", [makePosting(1002, "D", 0.005), makePosting(9000, "C", 0.005)]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.totals.debit).toBe(0.02);
    expect(payload.totals.credit).toBe(0.02);
    expect(payload.totals.difference).toBe(0);
  });

  it("reports difference when journals are unbalanced (data integrity check)", async () => {
    const handler = setupTool("compute_trial_balance", {
      accounts: [makeAccount(1000, "D", "Varad", "Bank")],
      journals: [
        makeJournal("2024-06-01", [makePosting(1000, "D", 500)]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.totals.debit).toBe(500);
    expect(payload.totals.credit).toBe(0);
    expect(payload.totals.difference).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// compute_balance_sheet — assets = liabilities + equity invariant
// ---------------------------------------------------------------------------

describe("compute_balance_sheet", () => {
  it("assets equal liabilities + equity for a balanced set of accounts", async () => {
    const handler = setupTool("compute_balance_sheet", {
      accounts: [
        makeAccount(1000, "D", "Varad", "Bank"),
        makeAccount(2000, "C", "Kohustused", "Payable"),
        makeAccount(3000, "C", "Omakapital", "Equity"),
      ],
      journals: [
        makeJournal("2024-01-01", [
          makePosting(1000, "D", 10000),
          makePosting(2000, "C", 3000),
          makePosting(3000, "C", 7000),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.check.balanced).toBe(true);
    expect(payload.check.assets).toBe(10000);
    expect(payload.check.liabilities_plus_equity).toBe(10000);
    expect(payload.warnings).toEqual([]);
  });

  it("includes current-year P&L in equity for balance check", async () => {
    const handler = setupTool("compute_balance_sheet", {
      accounts: [
        makeAccount(1000, "D", "Varad", "Bank"),
        makeAccount(3000, "C", "Omakapital", "Equity"),
        makeAccount(3001, "C", "Tulud", "Revenue"),
        makeAccount(5000, "D", "Kulud", "Expenses"),
      ],
      journals: [
        makeJournal("2024-01-01", [
          makePosting(1000, "D", 12000),
          makePosting(3000, "C", 5000),
          makePosting(3001, "C", 10000),
          makePosting(5000, "D", 3000),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.check.balanced).toBe(true);
    expect(payload.current_year_pl.net_profit).toBe(7000); // 10000 revenue - 3000 expenses
    // The figure is every unclosed period, not only the current year (review R1-T3).
    expect(payload.current_year_pl).toMatchObject({ scope: "unclosed_all_periods", label: expect.stringContaining("all periods") });
  });

  it("contra-account (C-type) inside Varad subtracts from total assets", async () => {
    // Accumulated depreciation is C-type but lives under Varad (contra-asset)
    const handler = setupTool("compute_balance_sheet", {
      accounts: [
        makeAccount(1000, "D", "Varad", "Fixed Asset"),
        makeAccount(1009, "C", "Varad", "Accumulated Depreciation"),
        makeAccount(3000, "C", "Omakapital", "Equity"),
      ],
      journals: [
        makeJournal("2024-01-01", [
          makePosting(1000, "D", 5000),
          makePosting(1009, "C", 1000),
          makePosting(3000, "C", 4000),
        ]),
      ],
    });

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text);

    // Assets: D-type 5000 + contra C-type subtracts 1000 = 4000
    expect(payload.assets.total).toBe(4000);
    expect(payload.check.balanced).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// compute_profit_and_loss — revenue - expenses = net income
// ---------------------------------------------------------------------------

describe("English account names in the statements", () => {
  const books = {
    accounts: [
      makeAccount(1000, "D", "Varad", "Pangakontod", "Bank accounts"),
      makeAccount(1010, "D", "Varad", "Wise"),
      makeAccount(3000, "C", "Tulud", "Müügitulu", "Sales revenue"),
      makeAccount(3010, "C", "Tulud", "Muu tulu", ""),
      makeAccount(9000, "D", "Tulud", "Arvestuslik koondtulemus", "Calculated result"),
    ],
    journals: [makeJournal("2024-03-01", [
      makePosting(1000, "D", 60), makePosting(1010, "D", 50), makePosting(3000, "C", 70), makePosting(3010, "C", 30), makePosting(9000, "C", 10),
    ])],
  };

  it("gives every row an English name, the Estonian one when there is no other, so the rows stay uniform", async () => {
    const sheet = parseToolPayload<BalanceSheetResult>((await setupTool("compute_balance_sheet", books)({}))
      .content[0]!.text);
    expect(sheet.assets.items).toEqual([{ id: 1000, name: "Pangakontod", name_eng: "Bank accounts", balance: 60 }, { id: 1010, name: "Wise", name_eng: "Wise", balance: 50 }]);
    const result = parseToolPayload<ProfitAndLossResult>((await setupTool("compute_profit_and_loss", books)({ date_from: "2024-03-01", date_to: "2024-03-31" }))
      .content[0]!.text);
    expect(result.revenue.items).toEqual([{ id: 3000, name: "Müügitulu", name_eng: "Sales revenue", amount: 70 }, { id: 3010, name: "Muu tulu", name_eng: "Muu tulu", amount: 30 }]);
    expect(result.warnings.join("\n")).toContain("(Calculated result / Arvestuslik koondtulemus)");
  });
});

describe("compute_profit_and_loss", () => {
  it("net profit = revenue - expenses", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: [
        makeAccount(3001, "C", "Tulud", "Sales Revenue"),
        makeAccount(5000, "D", "Kulud", "Salaries"),
        makeAccount(5001, "D", "Kulud", "Rent"),
      ],
      journals: [
        makeJournal("2024-03-01", [
          makePosting(3001, "C", 20000),
          makePosting(5000, "D", 8000),
          makePosting(5001, "D", 2000),
        ]),
      ],
    });

    const result = await handler({ date_from: "2024-03-01", date_to: "2024-03-31" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.revenue.total).toBe(20000);
    expect(payload.expenses.total).toBe(10000);
    expect(payload.net_profit).toBe(10000);
    expect(payload.warnings).toEqual([]);
  });

  it("net profit is negative when expenses exceed revenue (loss)", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: [
        makeAccount(3001, "C", "Tulud", "Revenue"),
        makeAccount(5000, "D", "Kulud", "Expenses"),
      ],
      journals: [
        makeJournal("2024-03-01", [
          makePosting(3001, "C", 1000),
          makePosting(5000, "D", 4000),
        ]),
      ],
    });

    const result = await handler({ date_from: "2024-03-01", date_to: "2024-03-31" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.net_profit).toBe(-3000);
  });

  it("contra-account in expenses (C-type Kulud) subtracts from total expenses", async () => {
    // E.g. a cost reversal account that is C-type under Kulud
    const handler = setupTool("compute_profit_and_loss", {
      accounts: [
        makeAccount(3001, "C", "Tulud", "Revenue"),
        makeAccount(5000, "D", "Kulud", "Expenses"),
        makeAccount(5099, "C", "Kulud", "Expense Reversal"),
      ],
      journals: [
        makeJournal("2024-03-01", [
          makePosting(3001, "C", 5000),
          makePosting(5000, "D", 3000),
          makePosting(5099, "C", 500),
        ]),
      ],
    });

    const result = await handler({ date_from: "2024-03-01", date_to: "2024-03-31" });
    const payload = parseMcpResponse(result.content[0]!.text);

    // expenses: D-type 3000 - C-type contra 500 = 2500
    expect(payload.expenses.total).toBe(2500);
    expect(payload.net_profit).toBe(2500); // 5000 - 2500
  });

  it("returns zero net profit when there are no transactions", async () => {
    const handler = setupTool("compute_profit_and_loss", {
      accounts: [],
      journals: [],
    });

    const result = await handler({ date_from: "2024-01-01", date_to: "2024-01-31" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.net_profit).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getMonthLastDay — tested via month_end_close_checklist date range output
// ---------------------------------------------------------------------------

describe("getMonthLastDay (via month_end_close_checklist)", () => {
  function setupChecklist(options: Parameters<typeof createApi>[0] = {}) {
    return setupTool("month_end_close_checklist", options);
  }

  // The tool uses dateTo = `${month}-${lastDay}`: an unconfirmed journal on
  // the last day is in the month, one dated the day after (as a string) is not.
  it.each([
    ["returns 28 days for February in a non-leap year (2025-02)", "2025-02", 28],
    ["returns 29 days for February in a leap year (2024-02)", "2024-02", 29],
    ["returns 31 days for December (2024-12)", "2024-12", 31],
    ["handles month with 30 days (2024-04)", "2024-04", 30],
  ])("%s", async (_name, month, lastDay) => {
    const unconfirmed = (id: number, day: number) =>
      ({ id, effective_date: `${month}-${day}`, registered: false, is_deleted: false, postings: [] }) as unknown as Journal;
    const handler = setupChecklist({ journals: [unconfirmed(1, lastDay), unconfirmed(2, lastDay + 1)] });
    const result = await handler({ month });
    const payload = parseMcpResponse(result.content[0]!.text);
    expect(payload.month).toBe(month);
    expect(payload.unconfirmed_journals.items.map((item: { id: number }) => item.id)).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// month_end_close_checklist — business logic
// ---------------------------------------------------------------------------

describe("month_end_close_checklist", () => {
  const monthReview = async (handler: ReturnType<typeof setupTool>, page: Record<string, unknown> = {}) =>
    parseToolPayload<MonthEndChecklistExtras>((await handler({ month: "2024-03", ...page })).content[0]!.text);

  it("prioritises unresolved payments and keeps external bank text out of the checklist and request", async () => {
    const handler = setupTool("month_end_close_checklist", { transactions: [
      { id: 2, date: "2024-03-31", amount: 99, status: "PROJECT", type: "C", description: "PRIVATE MESSAGE" },
      { id: 3, date: "2024-04-01", amount: 99, status: "PROJECT", type: "C" },
    ] });
    const result = await monthReview(handler);
    expect(result.close_checklist).toMatchObject({
      period: { from: "2024-03-01", to: "2024-03-31" }, status: "blocked", first_action: expect.stringContaining("Match"),
    });
    expect(result.close_checklist.checks[0]).toMatchObject({ code: "unresolved_payments", count: 1 });
    expect(JSON.stringify([result.close_checklist, result.document_review])).not.toContain("PRIVATE MESSAGE");
    expect(result.summary.ready_to_close).toBe(false);
  });

  it("does not clear a month while it is still open, even on the last day", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-03-31T20:59:59Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const handler = setupTool("month_end_close_checklist", {});
    expect(await monthReview(handler)).toMatchObject({ summary: { ready_to_close: false },
      close_checklist: { status: "blocked", checks: [{ code: "month_open" }] } });
    vi.setSystemTime(new Date("2024-03-31T21:00:00Z"));
    expect(await monthReview(handler)).toMatchObject({ summary: { ready_to_close: true },
      close_checklist: { status: "clear", checks: [] } });
  });

  it("withholds the request when open-month headers omit a linked payment with a document", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-03-20T12:00:00Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const tx = { id: 2, date: "2024-03-15", amount: 25, clients_id: 1, cl_currencies_id: "EUR", status: "CONFIRMED",
      accounts_dimensions_id: 1, type: "C", uploaded_files_id: 123 };
    const api = createApi({ transactions: [tx], purchaseInvoices: [
      makePurchaseInvoice({ id: 7, journal_date: "2024-03-01", create_date: "2024-03-01", gross_price: 70, term_days: 7 }),
    ] });
    const get = vi.fn().mockResolvedValue({ ...tx, items: [{ amount: 25, relation_table: "purchase_invoices", relation_id: 7 }] });
    Object.assign(api.transactions, { get });
    const { extras } = await loadMonthEndScan(api, "2024-03", true);
    expect(get).not.toHaveBeenCalled();
    expect(extras).toMatchObject({
      document_review: { complete: false, request_draft: null },
      summary: { ready_to_close: false }, close_checklist: { status: "blocked" },
    });
  });

  it("pages evidence against a stable source and withholds the draft if a previous page changes", async () => {
    const transactions = Array.from({ length: 31 }, (_, i) => ({
      id: i + 1, date: "2024-03-01", status: "CONFIRMED", amount: i + 1, type: "C",
      accounts_dimensions_id: 1, cl_currencies_id: "EUR", uploaded_files_id: 77 + i,
    }));
    const handler = setupTool("month_end_close_checklist", { transactions });
    const first = (await monthReview(handler)).document_review!;
    expect(first).toMatchObject({ total: 31, next_offset: 30, complete: true, counts: { covered: 31 } });
    const page = { document_offset: first.next_offset, document_source: first.source };
    const next = (await monthReview(handler, page)).document_review!;
    expect(next.items.map(row => row.id)).toEqual([31]);
    expect(next.next_offset).toBeUndefined();
    expect(clearRuntimeCachesMock).toHaveBeenCalledTimes(2);
    transactions[0].uploaded_files_id = 0;
    expect(await monthReview(handler, page)).toMatchObject({
      document_review: { restart_required: true, complete: false, items: [], request_draft: null },
      close_checklist: { status: "blocked" }, summary: { ready_to_close: false },
    });
  });

  it("blocks partial evidence without claiming that the invalid row is missing", async () => {
    const result = await monthReview(setupTool("month_end_close_checklist", {
      transactions: [{ id: 7, type: "C", date: "2024-02-31", status: "PROJECT", amount: 2 }],
    }));
    expect(result).toMatchObject({
      invalid_records: { count: 1, truncated: false, items: [{ kind: "transaction", id: 7, reason: "invalid_date" }] },
      document_review: { complete: false, request_draft: null, counts: { missing: 0 } },
      summary: { ready_to_close: false }, close_checklist: { status: "blocked" },
    });
  });

  it("bounds invalid record references and never copies a malformed date, status or ID", async () => {
    const tx = { id: 9, type: "C", date: "2024-03-12", status: "PROJECT", amount: 2 };
    const result = await monthReview(setupTool("month_end_close_checklist", {
      transactions: [tx, tx, { ...tx, id: "PRIVATE ID" }, { ...tx, id: 10, date: "2024-03-10 PRIVATE DATE" },
        ...Array.from({ length: 19 }, (_, i) => ({ ...tx, id: 11 + i, status: "PRIVATE STATUS" }))],
    }));
    expect(result.invalid_records).toMatchObject({ count: 22, truncated: true });
    expect(result.invalid_records!.items).toHaveLength(20);
    expect(result.invalid_records!.items.slice(0, 4)).toEqual([
      { kind: "transaction", id: 9, reason: "duplicate_id" },
      { kind: "transaction", id: null, reason: "invalid_id", source_row: 3 },
      { kind: "transaction", id: 10, reason: "invalid_date" },
      { kind: "transaction", id: 11, reason: "unknown_status" },
    ]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(result.summary.ready_to_close).toBe(false);
  });

  it("discloses current payment status even when a historical month has no remaining debt", async () => {
    const handler = setupTool("month_end_close_checklist", {});
    expect((await handler({ month: "2024-03" })).content[0]!.text).toContain("current payment status");
  });

  it("rejects a non-existent calendar month at the schema boundary", () => {
    const server = { registerTool: vi.fn() } as any;
    registerFinancialStatementTools(server, createApi({}));
    const registration = server.registerTool.mock.calls.find(
      ([name]: [string]) => name === "month_end_close_checklist",
    );
    const month = registration[1].inputSchema.month as { safeParse: (v: unknown) => { success: boolean } };
    expect(month.safeParse("2026-13").success).toBe(false);
    expect(month.safeParse("2026-00").success).toBe(false);
    expect(month.safeParse("2024-02").success).toBe(true);
  });

  it("does not fetch or return sales data when sales are disabled", async () => {
    const server = { registerTool: vi.fn() } as any;
    const api = createApi({
      saleInvoices: [makeSaleInvoice({
        id: 900,
        number: "ARV-900",
        create_date: "2024-03-01",
        journal_date: "2024-03-01",
        term_days: 1,
        status: "PROJECT",
      })],
    });
    registerFinancialStatementTools(server, api, { enableSales: false }, () => 3);
    const registration = server.registerTool.mock.calls.find(
      ([name]: [string]) => name === "month_end_close_checklist",
    );
    const handler = registration[2] as (args: Record<string, unknown>) => Promise<{
      content: Array<{ text: string }>;
    }>;

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(api.saleInvoices.listAll).not.toHaveBeenCalled();
    expect(clearRuntimeCachesMock).toHaveBeenCalledWith({ connectionIndex: 3 });
    expect(payload).toMatchObject({ close_checklist: { sales_checked: false, status: "blocked" }, summary: { ready_to_close: false } });
    expect(payload).not.toHaveProperty("unconfirmed_sale_invoices");
    expect(payload).not.toHaveProperty("overdue_receivables");
    expect(payload).toHaveProperty("unconfirmed_purchase_invoices");
    expect(payload).toHaveProperty("overdue_payables");
  });

  it("fetches and returns sales data by default", async () => {
    const server = { registerTool: vi.fn() } as any;
    const api = createApi({});
    registerFinancialStatementTools(server, api);
    const registration = server.registerTool.mock.calls.find(
      ([name]: [string]) => name === "month_end_close_checklist",
    );
    const handler = registration[2] as (args: Record<string, unknown>) => Promise<{
      content: Array<{ text: string }>;
    }>;

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(api.saleInvoices.listAll).toHaveBeenCalledOnce();
    expect(payload).toHaveProperty("unconfirmed_sale_invoices");
    expect(payload).toHaveProperty("overdue_receivables");
  });

  it("detects unconfirmed journals within the month", async () => {
    const handler = setupTool("month_end_close_checklist", {
      journals: [
        {
          id: 1,
          effective_date: "2024-03-15",
          registered: false,
          is_deleted: false,
          title: "Unconfirmed entry",
          postings: [],
        },
        {
          id: 2,
          effective_date: "2024-03-20",
          registered: true,
          is_deleted: false,
          postings: [],
        },
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.unconfirmed_journals.count).toBe(1);
    expect(payload.unconfirmed_journals.items[0]!.id).toBe(1);
  });

  it("excludes journals outside the month from unconfirmed count", async () => {
    const handler = setupTool("month_end_close_checklist", {
      journals: [
        {
          id: 1,
          effective_date: "2024-02-28",
          registered: false,
          is_deleted: false,
          postings: [],
        },
        {
          id: 2,
          effective_date: "2024-04-01",
          registered: false,
          is_deleted: false,
          postings: [],
        },
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.unconfirmed_journals.count).toBe(0);
  });

  it("detects overdue receivables where due date < month-end", async () => {
    // Invoice created 2024-03-01 with term_days=10 => due 2024-03-11
    // Month-end of 2024-03 = 2024-03-31, so it's overdue
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 10,
          number: "ARV-10",
          client_name: "Acme",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 10,
          gross_price: 500,
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(1);
    expect(payload.overdue_receivables.total).toBe(500);
    expect(payload.overdue_receivables.items[0]!.id).toBe(10);
  });

  describe("open month vs closed month (overdue_as_of)", () => {
    // Invoice 2026-09-12 + 14 days => due 2026-09-26, month-end 2026-09-30.
    const invoice = () => makeSaleInvoice({
      id: 15,
      number: "2026_15",
      client_name: "Inkubaator",
      create_date: "2026-09-12",
      journal_date: "2026-09-12",
      term_days: 14,
      gross_price: 620,
      status: "CONFIRMED",
      payment_status: "NOT_PAID",
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("mid-month: an invoice not yet due today is listed as due_before_month_end, not overdue", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [invoice()] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_as_of).toBe("2026-09-25");
      expect(payload.overdue_receivables.count).toBe(0);
      expect(payload.due_before_month_end_receivables.count).toBe(1);
      expect(payload.due_before_month_end_receivables.total).toBe(620);
      expect(payload.due_before_month_end_receivables.items[0]).toMatchObject({ id: 15, due_date: "2026-09-26" });
      expect(payload.due_before_month_end_receivables.items[0]).not.toHaveProperty("days_overdue");
      expect(payload.due_before_month_end_payables.count).toBe(0);
      expect(payload.summary.issues_found).toBe(0);
      expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Month 2026-09 has not ended yet (today 2026-09-25)")]));
    });

    it("mid-month: an invoice already past due today stays overdue with days_overdue as of today", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-28T10:00:00Z"));
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [invoice()] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_as_of).toBe("2026-09-28");
      expect(payload.overdue_receivables.items[0]).toMatchObject({ id: 15, due_date: "2026-09-26", days_overdue: 2 });
      expect(payload.due_before_month_end_receivables.count).toBe(0);
    });

    it("uses the Tallinn calendar date: just after local midnight the invoice is already overdue", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 2026-09-27 00:30 in Tallinn, still 2026-09-26 in UTC.
      vi.setSystemTime(new Date("2026-09-26T21:30:00Z"));
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [invoice()] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_as_of).toBe("2026-09-27");
      expect(payload.overdue_receivables.items[0]).toMatchObject({ id: 15, days_overdue: 1 });
    });

    it("an invoice due on the month's last day is listed as due before month-end (the due date is the last day to pay)", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
      // 2026-09-16 + 14 days => due 2026-09-30.
      const dueLastDay = { ...invoice(), create_date: "2026-09-16", journal_date: "2026-09-16" };
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [dueLastDay] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_receivables.count).toBe(0);
      expect(payload.due_before_month_end_receivables.items).toEqual([expect.objectContaining({ id: 15, due_date: "2026-09-30" })]);
    });

    it("on the month's last day, invoices due that day are still listed and nothing due today is overdue", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-30T10:00:00Z"));
      const dueLastDay = { ...invoice(), create_date: "2026-09-16", journal_date: "2026-09-16" };
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [invoice(), { ...dueLastDay, id: 16, number: "2026_16" }] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_as_of).toBe("2026-09-30");
      expect(payload.overdue_receivables.items).toEqual([expect.objectContaining({ id: 15, days_overdue: 4 })]);
      expect(payload.due_before_month_end_receivables.items).toEqual([expect.objectContaining({ id: 16, due_date: "2026-09-30" })]);
      expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Month 2026-09 has not ended yet (today 2026-09-30)")]));
    });

    it("closed month: evaluates as of month-end, with no due_before_month_end lists or open-month warning", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-02T10:00:00Z"));
      const handler = setupTool("month_end_close_checklist", { saleInvoices: [invoice()] });

      const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);

      expect(payload.overdue_as_of).toBe("2026-09-30");
      expect(payload.overdue_receivables.count).toBe(1);
      expect(payload.overdue_receivables.items[0]).toMatchObject({ due_date: "2026-09-26", days_overdue: 4 });
      expect(payload).not.toHaveProperty("due_before_month_end_receivables");
      expect(payload).not.toHaveProperty("due_before_month_end_payables");
      expect(payload.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("has not ended yet")]));
    });
  });

  it("does not include paid receivables in overdue list", async () => {
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 11,
          number: "ARV-11",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 5,
          gross_price: 200,
          status: "CONFIRMED",
          payment_status: "PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(0);
  });

  it("does not include unconfirmed (PROJECT) invoices in overdue list", async () => {
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 12,
          number: "ARV-12",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 5,
          gross_price: 300,
          status: "PROJECT",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(0);
    // But it should appear in unconfirmed_sale_invoices
    expect(payload.unconfirmed_sale_invoices.count).toBe(1);
  });

  it("does not include VOID transactions in unconfirmed transaction counts", async () => {
    const handler = setupTool("month_end_close_checklist", {
      transactions: [
        {
          id: 50,
          status: "VOID",
          is_deleted: false,
          type: "C",
          amount: 75,
          date: "2024-03-15",
          accounts_dimensions_id: 100,
          cl_currencies_id: "EUR",
          description: "Voided bank transaction",
        },
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.unconfirmed_transactions.count).toBe(0);
    expect(payload.summary.ready_to_close).toBe(true);
  });

  it("does not flag receivable as overdue when due date is exactly at month-end", async () => {
    // Invoice created 2024-03-01 with term_days=30 => due 2024-03-31 = month-end
    // Overdue condition: due < dateTo (strict less-than), so exactly month-end is NOT overdue
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 13,
          number: "ARV-13",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 30,
          gross_price: 100,
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(0);
  });

  it("detects overdue payables", async () => {
    const handler = setupTool("month_end_close_checklist", {
      purchaseInvoices: [
        makePurchaseInvoice({
          id: 20,
          number: "PINV-20",
          client_name: "Supplier X",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 10,
          gross_price: 800,
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_payables.count).toBe(1);
    expect(payload.overdue_payables.total).toBe(800);
  });

  it("is ready_to_close when no unconfirmed items exist", async () => {
    const handler = setupTool("month_end_close_checklist", {});

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.summary.ready_to_close).toBe(true);
    expect(payload.summary.issues_found).toBe(0);
  });

  it("is not ready_to_close when unconfirmed journals exist", async () => {
    const handler = setupTool("month_end_close_checklist", {
      journals: [
        {
          id: 99,
          effective_date: "2024-03-10",
          registered: false,
          is_deleted: false,
          postings: [],
        },
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.summary.ready_to_close).toBe(false);
  });

  it("warns about PARTIALLY_PAID overdue receivables", async () => {
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 14,
          number: "ARV-14",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 5,
          gross_price: 400,
          status: "CONFIRMED",
          payment_status: "PARTIALLY_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(1);
    const partialWarning = payload.warnings.some((w: string) => w.includes("PARTIALLY_PAID"));
    expect(partialWarning).toBe(true);
  });

  it("uses base_gross_price over gross_price for overdue total when available", async () => {
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 15,
          number: "ARV-15",
          create_date: "2024-03-01",
          journal_date: "2024-03-01",
          term_days: 5,
          gross_price: 120,  // foreign currency amount
          base_gross_price: 100, // EUR amount
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.total).toBe(100); // uses base_gross_price
  });

  it("treats invoices with missing term_days as 0-day terms instead of silently dropping them", async () => {
    // The upstream API occasionally serves term_days as null/undefined despite
    // the type declaring it required. Without the guard, `getUTCDate() + null`
    // coerces to today and `+ undefined` produces NaN — both regressions
    // dropped genuinely overdue invoices from the report.
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({
          id: 99,
          number: "ARV-99",
          create_date: "2024-02-01",
          journal_date: "2024-02-01",
          term_days: null as unknown as number,
          gross_price: 250,
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
      purchaseInvoices: [
        makePurchaseInvoice({
          id: 100,
          number: "OST-100",
          create_date: "2024-02-15",
          journal_date: "2024-02-15",
          term_days: undefined as unknown as number,
          gross_price: 75,
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        }),
      ],
    });

    const result = await handler({ month: "2024-03" });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.overdue_receivables.count).toBe(1);
    expect(payload.overdue_payables.count).toBe(1);
    expect(payload.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("had no term_days"),
    ]));
  });
});

// ---------------------------------------------------------------------------
// Reporting-surface review findings (P&L after year-end close, opening-balance
// warning parity, date defaults/validation, month-end credit/FX handling)
// ---------------------------------------------------------------------------

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };

describe("compute_profit_and_loss after year-end close", () => {
  const REVENUE = 3000;
  const EXPENSE = 5000;
  const PROFIT_2990 = 2990;
  const journals = [
    makeJournal("2025-03-01", [makePosting(1000, "D", 1000), makePosting(REVENUE, "C", 1000)], { id: 1 }),
    makeJournal("2025-04-01", [makePosting(EXPENSE, "D", 400), makePosting(1000, "C", 400)], { id: 2 }),
    // execute_year_end_close: zero Tulud/Kulud into equity.
    makeJournal("2025-12-31", [
      makePosting(REVENUE, "D", 1000),
      makePosting(EXPENSE, "C", 400),
      makePosting(PROFIT_2990, "C", 600),
    ], { id: 3, document_number: "YECL-2025", title: "Aasta lõppkanne 2025" }),
  ];
  const accounts = [
    makeAccount(1000, "D", "Varad", "Pank"),
    makeAccount(REVENUE, "C", "Tulud", "Müügitulu"),
    makeAccount(EXPENSE, "D", "Kulud", "Kulu"),
    makeAccount(PROFIT_2990, "C", "Omakapital", "Aruandeaasta kasum"),
  ];

  it("excludes the YECL closing journal so the closed year still shows its revenue and expenses", async () => {
    const handler = setupTool("compute_profit_and_loss", { accounts, journals });
    const payload = parseMcpResponse((await handler({ date_from: "2025-01-01", date_to: "2025-12-31" })).content[0]!.text);
    expect(payload.revenue.total).toBe(1000);
    expect(payload.expenses.total).toBe(400);
    expect(payload.net_profit).toBe(600);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("1 year-end closing journal(s) excluded")]));
  });

  it("the run_accounting_report profit_and_loss op excludes it too", async () => {
    const outcome = await createReportingOperations(createApi({ accounts, journals }), true)
      .run({ report: "profit_and_loss", period: { from: "2025-01-01", to: "2025-12-31" } });
    expect(outcome.ok && outcome.value.report === "profit_and_loss" && outcome.value.net_profit).toBe(600);
  });

  it("the balance sheet keeps the closing journal (a real posting there)", async () => {
    const handler = setupTool("compute_balance_sheet", { accounts, journals });
    const payload = parseMcpResponse((await handler({ date_to: "2025-12-31" })).content[0]!.text);
    expect(payload.current_year_pl.net_profit).toBe(0);
    expect(payload.equity.total).toBe(600);
    expect(payload.check.balanced).toBe(true);
  });
});

describe("compute_profit_and_loss after the RIK year-end close (9000 excluded)", () => {
  // Real e-arveldaja chart numbers. RIK entry 1 (D 9000 / K 2970) leaves the
  // revenue/expense accounts open; 9000 must not count as (negative) revenue.
  const accounts = [
    makeAccount(1020, "D", "Varad", "Pangakonto"),
    makeAccount(2970, "C", "Omakapital", "Aruandeaasta kasum (kahjum)"),
    makeAccount(3620, "C", "Tulud", "Teenuste eksport (KM0%)"),
    makeAccount(5990, "D", "Kulud", "Muud mitmesugused tegevuskulud"),
    makeAccount(9000, "D", "Tulud", "Arvestuslik koondtulemus"),
  ];
  const journals = [
    makeJournal("2025-03-01", [makePosting(1020, "D", 1000), makePosting(3620, "C", 1000)], { id: 1 }),
    makeJournal("2025-04-01", [makePosting(5990, "D", 400), makePosting(1020, "C", 400)], { id: 2 }),
    makeJournal("2025-12-31", [makePosting(9000, "D", 600), makePosting(2970, "C", 600)], { id: 3, title: "Majandusaasta lõpetamine" }),
  ];

  it("reports the real result and discloses the excluded 9000 balance", async () => {
    const handler = setupTool("compute_profit_and_loss", { accounts, journals });
    const payload = parseMcpResponse((await handler({ date_from: "2025-01-01", date_to: "2025-12-31" })).content[0]!.text);
    expect(payload.revenue.total).toBe(1000);
    expect(payload.revenue.items.map((item: { id: number }) => item.id)).toEqual([3620]);
    expect(payload.expenses.total).toBe(400);
    expect(payload.net_profit).toBe(600);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Account 9000")]));
  });

  it("the run_accounting_report profit_and_loss op excludes 9000 too", async () => {
    const outcome = await createReportingOperations(createApi({ accounts, journals }), true)
      .run({ report: "profit_and_loss", period: { from: "2025-01-01", to: "2025-12-31" } });
    expect(outcome.ok && outcome.value.report === "profit_and_loss" && outcome.value.net_profit).toBe(600);
  });

  it("the balance sheet keeps 9000 in open P&L so it still balances (result sits in 2970)", async () => {
    const handler = setupTool("compute_balance_sheet", { accounts, journals });
    const payload = parseMcpResponse((await handler({ date_to: "2025-12-31" })).content[0]!.text);
    expect(payload.current_year_pl.net_profit).toBe(0);
    expect(payload.equity.total).toBe(600);
    expect(payload.check.balanced).toBe(true);
  });
});

describe("statement date defaults and validation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const accounts = [makeAccount(1000, "D", "Varad", "Pank"), makeAccount(2900, "C", "Omakapital", "Kapital")];
  const journals = [
    makeJournal("2026-09-01", [makePosting(1000, "D", 100), makePosting(2900, "C", 100)], { id: 1 }),
    makeJournal("2026-12-01", [makePosting(1000, "D", 50), makePosting(2900, "C", 50)], { id: 2 }),
  ];

  it("compute_balance_sheet without date_to reports as of today (Tallinn) and excludes future-dated journals", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
    const payload = parseMcpResponse((await setupTool("compute_balance_sheet", { accounts, journals })({})).content[0]!.text);
    expect(payload.date).toBe("2026-09-25");
    expect(payload.assets.total).toBe(100);
  });

  it("the balance_sheet op uses the same default and reports the concrete date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
    const outcome = await createReportingOperations(createApi({ accounts, journals }), true).run({ report: "balance_sheet", period: {} });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.report !== "balance_sheet") return;
    expect(outcome.value.date).toBe("2026-09-25");
    expect(outcome.value.assets.total).toBe(100);
  });

  it("compute_trial_balance without date_to keeps every posting and labels the end 'unbounded'", async () => {
    const payload = parseMcpResponse((await setupTool("compute_trial_balance", { accounts, journals })({})).content[0]!.text);
    expect(payload.period).toEqual({ from: "inception", to: "unbounded" });
    expect(payload.totals.debit).toBe(150);
  });

  it.each([
    ["compute_trial_balance", { date_from: "2026-02-31" }],
    ["compute_trial_balance", { date_to: "yesterday" }],
    ["compute_trial_balance", { date_from: "2026-12-31", date_to: "2026-01-01" }],
    ["compute_balance_sheet", { date_to: "2026-13-01" }],
    ["compute_profit_and_loss", { date_from: "2026-1-1", date_to: "2026-12-31" }],
    ["compute_profit_and_loss", { date_from: "2026-12-31", date_to: "2026-01-01" }],
  ])("%s rejects invalid dates %j", async (tool, args) => {
    const result = await setupTool(tool, { accounts, journals })(args) as ToolResult;
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text).category).toBe("invalid_date");
  });
});

describe("opening-balance warning parity (standalone tools vs run_accounting_report ops)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function parityApi(): ApiContext {
    const api = createApi({
      accounts: [makeAccount(1020, "D", "Varad", "Pank"), makeAccount(2900, "C", "Omakapital", "Kapital")],
      journals: [makeJournal("2024-12-12", [
        makePosting(1020, "D", 1000),
        makePosting(2900, "C", 1000),
      ], { id: 800, operation_type: "INITIAL" })],
    });
    return api;
  }

  async function toolWarnings(api: ApiContext, tool: string, args: Record<string, unknown>): Promise<string[]> {
    const server = { registerTool: vi.fn() } as any;
    registerFinancialStatementTools(server, api);
    const handler = server.registerTool.mock.calls.find(([name]: [string]) => name === tool)[2];
    return parseMcpResponse((await handler(args)).content[0]!.text).warnings;
  }

  it.each([
    ["trial_balance", "compute_trial_balance", { date_from: "2025-01-01", date_to: "2025-12-31" }],
    ["trial_balance", "compute_trial_balance", {}],
    ["balance_sheet", "compute_balance_sheet", { date_to: "2025-06-30" }],
    ["balance_sheet", "compute_balance_sheet", {}],
    ["profit_and_loss", "compute_profit_and_loss", { date_from: "2024-01-01", date_to: "2024-12-31" }],
  ] as const)("%s op emits the same warnings as %s %j", async (report, tool, args) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
    const api = parityApi();
    const expected = await toolWarnings(api, tool, args);
    const period = {
      ...("date_from" in args ? { from: args.date_from } : {}),
      ...("date_to" in args ? { to: args.date_to } : {}),
    };
    const outcome = await createReportingOperations(api, true).run({ report, period });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || !("warnings" in outcome.value)) return;
    // The sandbox markers carry a per-call random nonce; compare text modulo it.
    const stripNonce = (ws: readonly string[]) => ws.map(w => w.replace(/[0-9a-f]{32}/g, "<nonce>"));
    expect(stripNonce(outcome.value.warnings)).toEqual(stripNonce(expected));
    expect(expected.some(w => w.includes("INITIAL"))).toBe(true);
  });
});

describe("month_end credit invoices, foreign currency, missing create_date, truncation", () => {
  it("counts only live invoices through month-end before collecting warnings or balances", () => {
    const january = { id: 1, create_date: "2025-01-01", journal_date: "2025-01-01", term_days: 5 };
    const future = { id: 2, create_date: "2025-04-01", journal_date: "2025-04-01", term_days: undefined as unknown as number };
    const deleted = { ...january, id: 3, is_deleted: true };
    const deletedDraft = { ...deleted, id: 4, status: "PROJECT" };
    const rows = [january, future, deleted, deletedDraft, { ...future, id: 5, create_date: "" }];
    const scan = gatherMonthEndScan({
      dateFrom: "2025-01-01", dateTo: "2025-01-31", today: "2025-05-01", journals: [], transactions: [],
      saleInvoices: [...rows.map(makeSaleInvoice), makeSaleInvoice({ ...future, id: 6, sale_invoice_type: "CREDIT_INVOICE" })],
      purchaseInvoices: rows.map(makePurchaseInvoice),
    });
    expect(scan.overdueReceivables.map(i => i.id)).toEqual([1]);
    expect(scan.overduePayables.map(i => i.id)).toEqual([1]);
    expect(scan).toMatchObject({ unconfirmedSales: [], unconfirmedPurchases: [], missingTermDays: [], missingCreateDateCount: 0, excludedCreditInvoices: 0 });
    expect(monthEndWarnings(scan, "2025-01", "2025-01-31", "2025-05-01").join(" ")).not.toMatch(/term_days|credit invoice|create_date/);
  });

  // Live 2026-12-22: RIK stores CREDIT_INVOICE verbatim and books it D receivable / C revenue.
  it("lists confirmed invoices of a wrong type as booked as a sale, and not as unpaid credit invoices", () => {
    const wrong = { sale_invoice_type: "CREDIT_INVOICE", create_date: "2025-01-05", journal_date: "2025-01-05", status: "CONFIRMED" };
    const scan = gatherMonthEndScan({
      dateFrom: "2025-01-01", dateTo: "2025-01-31", today: "2025-05-01", journals: [], transactions: [], purchaseInvoices: [],
      saleInvoices: ([
        { ...wrong, id: 11 }, { ...wrong, id: 12, payment_status: "PAID", create_date: "2024-06-01", journal_date: "2024-06-01" },
        { ...wrong, id: 13, status: "PROJECT" }, { ...wrong, id: 14, is_deleted: true }, { ...wrong, id: 15, journal_date: "2025-02-01" },
        { ...wrong, id: 16, sale_invoice_type: "CREDIT-INVOICE", gross_price: -100 }, { ...wrong, id: 17, sale_invoice_type: "INVOICE" }, { ...wrong, id: 18, sale_invoice_type: "kreeditarve" },
      ] as Array<Parameters<typeof makeSaleInvoice>[0]>).map(makeSaleInvoice),
    });
    expect(scan).toMatchObject({ wrongTypeSales: [11, 12, 18], excludedCreditInvoices: 1 });
    const warnings = monthEndWarnings(scan, "2025-01", "2025-01-31", "2025-05-01").filter(w => /wrong type/.test(w));
    expect(warnings).toEqual([expect.stringMatching(/ordinary sale: sales invoice ID 11, 12, 18\..*invalidate and delete.*ask the accountant/)]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([["CREDIT-INVOICE", -200], ["CREDIT-INVOICE", 200]])("excludes an unpaid %s of %i from overdue receivables and warns", async (sale_invoice_type, gross_price) => {
    const handler = setupTool("month_end_close_checklist", {
      saleInvoices: [
        makeSaleInvoice({ id: 1, number: "A-1", create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price: 500 }),
        makeSaleInvoice({ id: 2, number: "K-1", sale_invoice_type, create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price }),
      ],
    });
    const payload = parseMcpResponse((await handler({ month: "2024-03" })).content[0]!.text);
    expect(payload.overdue_receivables.count).toBe(1);
    expect(payload.overdue_receivables.total).toBe(500);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("1 unpaid credit invoice(s) excluded")]));
  });

  it("keeps a foreign-currency invoice without base_gross_price out of the EUR total, flagged, with a warning", async () => {
    const handler = setupTool("month_end_close_checklist", {
      purchaseInvoices: [
        makePurchaseInvoice({ id: 1, create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price: 100 }),
        makePurchaseInvoice({ id: 2, create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price: 1000, cl_currencies_id: "USD" }),
        makePurchaseInvoice({ id: 3, create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price: 50, base_gross_price: 45, cl_currencies_id: "USD" }),
      ],
    });
    const payload = parseMcpResponse((await handler({ month: "2024-03" })).content[0]!.text);
    expect(payload.overdue_payables.count).toBe(3);
    expect(payload.overdue_payables.total).toBe(145);
    expect(payload.overdue_payables.items.find((r: { id: number }) => r.id === 2)).toMatchObject({ gross: 1000, currency: "USD", excluded_from_eur_totals: true });
    expect(payload.overdue_payables.items.find((r: { id: number }) => r.id === 3)).not.toHaveProperty("excluded_from_eur_totals");
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("1 listed foreign-currency invoice(s) have no base_gross_price")]));
  });

  it("does not crash on an open invoice with an empty or missing create_date", async () => {
    const handler = setupTool("month_end_close_checklist", {
      purchaseInvoices: [
        makePurchaseInvoice({ id: 1, create_date: "", journal_date: "2024-03-01", term_days: 5, gross_price: 100 }),
        makePurchaseInvoice({ id: 2, create_date: undefined as unknown as string, journal_date: "2024-03-01", term_days: 5, gross_price: 100 }),
      ],
    });
    const payload = parseMcpResponse((await handler({ month: "2024-03" })).content[0]!.text);
    expect(payload.overdue_payables.count).toBe(0);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("2 open invoice(s) have no create_date")]));
  });

  it("counts PARTIALLY_PAID invoices in the due_before_month_end lists too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
    const handler = setupTool("month_end_close_checklist", {
      purchaseInvoices: [
        makePurchaseInvoice({ id: 1, create_date: "2026-09-20", journal_date: "2026-09-20", term_days: 7, gross_price: 100, payment_status: "PARTIALLY_PAID" }),
      ],
    });
    const payload = parseMcpResponse((await handler({ month: "2026-09" })).content[0]!.text);
    expect(payload.due_before_month_end_payables.count).toBe(1);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringContaining("1 listed payable(s) are PARTIALLY_PAID")]));
  });

  it("standalone tool caps a due list at 10 rows and marks it truncated; count/total cover every row", async () => {
    const handler = setupTool("month_end_close_checklist", {
      purchaseInvoices: Array.from({ length: 12 }, (_, i) =>
        makePurchaseInvoice({ id: i + 1, create_date: "2024-03-01", journal_date: "2024-03-01", term_days: 5, gross_price: 10 })),
    });
    const payload = parseMcpResponse((await handler({ month: "2024-03" })).content[0]!.text);
    expect(payload.overdue_payables.count).toBe(12);
    expect(payload.overdue_payables.total).toBe(120);
    expect(payload.overdue_payables.items).toHaveLength(10);
    expect(payload.overdue_payables.truncated).toBe(true);
  });
});

describe("loadMonthEndScan / monthEndSummary", () => {
  function scanApi(sales: SaleInvoice[], purchases: PurchaseInvoice[]) {
    return {
      journals: { listAll: vi.fn().mockResolvedValue([{ id: 1, effective_date: "2024-02-29", registered: false, is_deleted: false }]) },
      transactions: { listAll: vi.fn().mockResolvedValue([]) },
      saleInvoices: { listAll: vi.fn().mockResolvedValue(sales) },
      purchaseInvoices: { listAll: vi.fn().mockResolvedValue(purchases) },
    } as unknown as ApiContext;
  }

  it("bounds the month inclusively at its last day (leap February)", async () => {
    const { scan, dateTo } = await loadMonthEndScan(scanApi([], []), "2024-02", true);
    expect(dateTo).toBe("2024-02-29");
    expect(scan.unconfirmedJournals.map(j => j.id)).toEqual([1]);
    expect(monthEndSummary(scan)).toEqual({ issues_found: 1, ready_to_close: false });
  });

  it("does not read sale invoices when sales is disabled", async () => {
    const api = scanApi([], [makePurchaseInvoice({ id: 5, create_date: "2023-01-01", journal_date: "2023-01-01", term_days: 0, gross_price: 10 })]);
    Object.assign(api, { readonly: { getAccounts: async () => { throw new Error("offline"); } } });
    Object.assign(api.journals, { listAllWithPostings: async () => [] });
    const { scan, warnings } = await loadMonthEndScan(api, "2024-03", false);
    expect(api.saleInvoices.listAll).not.toHaveBeenCalled();
    expect(scan.overduePayables.map(i => i.id)).toEqual([5]);
    // Both the February draft and missing cutoff books block readiness.
    expect(warnings.join(" ")).toContain("Historical open balances");
    expect(warnings.join(" ")).toContain("Ledger or transaction reads failed");
    expect(monthEndSummary(scan)).toEqual({ issues_found: 2, ready_to_close: false, balance_verification: "not_performed" });
    const noDraft = { ...scan, earlierUnconfirmedJournalsInYear: [] };
    expect(monthEndSummary(noDraft)).toEqual({ issues_found: 1, ready_to_close: false, balance_verification: "not_performed" });
    expect(monthEndSummary({ ...noDraft, balanceCheckUnavailable: false })).toEqual({ issues_found: 1, ready_to_close: true });
  });
});

describe("month_end_close_checklist earlier drafts, EMTA dividend tax check and year-end hint", () => {
  type Extras = MonthEndChecklistExtras & { summary: { issues_found: number; ready_to_close: boolean }; warnings?: string[] };
  const draft = (id: number, effective_date: string, overrides: Partial<Journal> = {}) =>
    makeJournal(effective_date, [], { id, registered: false, is_deleted: false, ...overrides });
  const run = async (month: string, options: Parameters<typeof createApi>[0], exposure?: Parameters<typeof setupTool>[2]) => {
    const handler = setupTool("month_end_close_checklist", options, exposure);
    return parseToolPayload<Extras>((await handler({ month })).content[0]!.text);
  };

  it("holds earlier open drafts across calendar boundaries", async () => {
    const payload = await run("2026-05", {
      journals: [
        draft(11, "2026-03-04"), draft(12, "2026-01-15"), draft(13, "2025-12-31"),
        draft(14, "2026-05-02"), draft(15, "2026-02-01", { is_deleted: true }), draft(16, "2026-04-30", { registered: true }),
      ],
    });
    expect(payload.earlier_unconfirmed_in_year).toEqual({ count: 3, oldest_date: "2025-12-31", ids: [13, 12, 11] });
    expect(payload.summary.issues_found).toBe(4);
    expect((await run("2026-01", { journals: [draft(13, "2025-12-31")] })).summary.ready_to_close).toBe(false);
  });

  it("counts earlier bank and invoice drafts only after the last verified closing date", async () => {
    const close = makeJournal("2024-12-31", [makePosting(9000, "D", 10), makePosting(2970, "C", 10)],
      { id: 100, operation_type: "YEAR_CLOSING", title: "Lõpetamine (periood: 01.01.2024-31.12.2024)" });
    const invoice = { id: 7, journal_date: "2025-01-03", create_date: "2025-01-03", term_days: 1, status: "PROJECT" };
    const tx = { id: 7, date: "2025-01-01", status: "PROJECT", amount: 10, type: "C" };
    const options = {
      accounts: [makeAccount(1210, "D", "Varad", "Ostjate arved"), makeAccount(2110, "C", "Kohustused", "Võlad tarnijatele")],
      journals: [close], transactions: [tx, { ...tx, id: 8, date: "2024-12-31" }, { ...tx, id: 9, is_deleted: true }],
      purchaseInvoices: [makePurchaseInvoice(invoice)], saleInvoices: [makeSaleInvoice(invoice)],
    };
    const expected = { count: 3, items: [
      { kind: "transaction", id: 7, date: "2025-01-01" },
      { kind: "purchase_invoice", id: 7, date: "2025-01-03" }, { kind: "sale_invoice", id: 7, date: "2025-01-03" },
    ], truncated: false };
    const result = await run("2025-02", options);
    expect(result.earlier_draft_records).toEqual(expected);
    const setAside = { open_from: "2025-01-01", count: 1, oldest_date: "2024-12-31" };
    expect(result.drafts_before_last_close).toEqual(setAside);
    expect(result.summary).toMatchObject({ issues_found: 3, ready_to_close: false });
    expect(result.close_checklist).toMatchObject({ status: "blocked", checks: [{ code: "earlier_draft_records", count: 3 }] });
    const guided = await createReportingOperations(createApi(options), true).run({ report: "month_end", month: "2025-02" });
    expect(guided).toMatchObject({ ok: true, value: { earlier_draft_records: expected, drafts_before_last_close: setAside } });
    const hidden = await run("2025-02", options, { enableSales: false });
    expect(hidden.earlier_draft_records?.items).toEqual(expected.items.slice(0, 2));
    const old = makeJournal("2024-11-30", [makePosting(5000, "D", 1), makePosting(1020, "C", 1)], { id: 99, registered: false });
    expect((await run("2025-02", { ...options, journals: [close, old], transactions: [], purchaseInvoices: [], saleInvoices: [] })))
      .toMatchObject({ drafts_before_last_close: { ...setAside, oldest_date: "2024-11-30" } });
    expect((await run("2025-02", { ...options, transactions: [tx] })).drafts_before_last_close).toBeUndefined();
  });

  it("omits earlier_unconfirmed_in_year when there are none and caps the id list", async () => {
    expect((await run("2026-05", { journals: [draft(14, "2026-05-02")] })).earlier_unconfirmed_in_year).toBeUndefined();
    const many = Array.from({ length: 22 }, (_, i) => draft(100 + i, "2026-02-10"));
    const capped = (await run("2026-05", { journals: many })).earlier_unconfirmed_in_year!;
    expect(capped.count).toBe(22);
    expect(capped.ids).toHaveLength(20);
    expect(capped.ids_truncated).toBe(true);
  });

  it("adds the year-end hint in the last two months of a calendar financial year, only when the year-end tools are registered", async () => {
    const november = (await run("2026-11", {})).year_end_hint!;
    expect(november).toContain("ends on 2026-12-31");
    expect(november).toContain("Majandusaasta aruanne");
    expect(november).toContain("prepare_year_end_close with year 2026");
    expect(november).toContain("read-only");
    expect((await run("2026-12", {})).year_end_hint).toContain("prepare_year_end_close with year 2026");
    expect((await run("2026-10", {})).year_end_hint).toBeUndefined();
    expect((await run("2026-12", {}, { enableAnnualReport: false })).year_end_hint).toBeUndefined();
  });

  it.each(["01.07.2025-30.06.2026", "12.12.2025-31.12.2026"])("skips a spurious December hint in %s", async title => {
    const close = makeJournal("2026-12-31", [makePosting(9000, "D", 100), makePosting(2970, "C", 100)],
      { id: 40, registered: true, operation_type: "YEAR_CLOSING", title: "Lõpetamine (periood: " + title + ")" });
    expect((await run("2025-12", { journals: [close] })).year_end_hint).toBeUndefined();
  });

  it("follows a financial year that ends on 30 November: the hint comes in October and November", async () => {
    const nativeClose = makeJournal("2025-11-30", [makePosting(9000, "D", 100), makePosting(2970, "C", 100)],
      { id: 41, registered: true, operation_type: "YEAR_CLOSING", title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.12.2024-30.11.2025)" });
    const books = { journals: [nativeClose] };
    for (const month of ["2026-10", "2026-11"]) {
      const hint = (await run(month, books)).year_end_hint;
      expect(hint, month).toContain("ends on 2026-11-30");
      expect(hint, month).toContain("prepare_year_end_close with year 2026");
    }
    for (const month of ["2026-09", "2026-12"]) {
      expect((await run(month, books)).year_end_hint, month).toBeUndefined();
    }
  });

  it("does not suggest prepare_year_end_close once e-arveldaja has booked the native close of the year", async () => {
    const close = (id: number, date: string, period: string) => makeJournal(date, [makePosting(9000, "D", 100), makePosting(2970, "C", 100)],
      { id, registered: true, operation_type: "YEAR_CLOSING", title: "Aruandeperioodi tulemuse kinnitamine (periood: " + period + ")" });
    const previous = close(41, "2025-11-30", "01.12.2024-30.11.2025");
    const open = (await run("2026-11", { journals: [previous] })).year_end_hint!;
    expect(open).toContain("prepare_year_end_close with year 2026");
    const closed = (await run("2026-11", { journals: [previous, close(30108074, "2026-11-30", "01.12.2025-30.11.2026")] })).year_end_hint!;
    expect(closed).toContain("already closed by e-arveldaja");
    expect(closed).toContain("30108074");
    expect(closed).not.toContain("prepare_year_end_close");
  });

  it("falls back to the calendar hint when the financial year cannot be resolved", async () => {
    // A 30 November close title, but the chart cannot be read: the calendar rule applies.
    const nativeClose = makeJournal("2025-11-30", [makePosting(9000, "D", 100), makePosting(2970, "C", 100)],
      { id: 41, registered: true, operation_type: "YEAR_CLOSING", title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.12.2024-30.11.2025)" });
    const api = createApi({ journals: [nativeClose] });
    vi.mocked(api.readonly.getAccounts).mockRejectedValue(new Error("upstream down"));
    const registerTool = vi.fn<(name: string, config: unknown, callback: unknown) => unknown>();
    registerFinancialStatementTools({ registerTool } as unknown as Parameters<typeof registerFinancialStatementTools>[0], api);
    const checklist = registerTool.mock.calls.find(([name]) => name === "month_end_close_checklist")![2] as
      (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    const at = async (month: string) => parseToolPayload<Extras>((await checklist({ month })).content[0]!.text).year_end_hint;
    const november = (await at("2026-11"))!;
    expect(november).toContain("could not be resolved");
    expect(november).toContain("if it is the calendar year, it ends on 2026-12-31");
    expect(november).not.toContain("The financial year ends on");
    expect(await at("2026-12")).toContain("prepare_year_end_close with year 2026");
    expect(await at("2026-10")).toBeUndefined();
  });

  it("marks an unconfirmed dividend-shaped journal by its postings, whatever its number (Astra C1)", async () => {
    const accounts = [
      makeAccount(2650, "C", "Kohustused", "Dividendivõlad"),
      makeAccount(2960, "C", "Omakapital", "Eelmiste perioodide jaotamata kasum (kahjum)"),
      makeAccount(5000, "D", "Kulud", "Kulud"),
      makeAccount(1000, "D", "Varad", "Pank"),
    ];
    type Items = { unconfirmed_journals: { items: Array<{ id: number; dividend_shaped?: true }> } };
    const handler = setupTool("month_end_close_checklist", {
      accounts,
      journals: [
        draft(31, "2026-05-10", { document_number: "2026-17", postings: [makePosting(2960, "D", 500), makePosting(2650, "C", 500)] }),
        // Storno form of the same payout.
        draft(32, "2026-05-11", { postings: [makePosting(2960, "C", -300), makePosting(2650, "D", -300)] }),
        draft(33, "2026-05-12", { postings: [makePosting(5000, "D", 40), makePosting(1000, "C", 40)] }),
      ],
    });
    const items = parseToolPayload<Items>((await handler({ month: "2026-05" })).content[0]!.text).unconfirmed_journals.items;
    expect(items.map(item => [item.id, item.dividend_shaped === true])).toEqual([[31, true], [32, true], [33, false]]);
  });

  it("reports an EMTA JTM expensed on 5830 while 2655 is open, as a warning and an unbooked correction", async () => {
    const accounts = [
      makeAccount(1210, "D", "Varad", "Ostjate arved"),
      makeAccount(2110, "C", "Kohustused", "Võlad tarnijatele"),
      makeAccount(2650, "C", "Kohustused", "Dividendivõlad"),
      makeAccount(2655, "C", "Kohustused", "Dividenditulumaksu viitvõlg"),
      makeAccount(5830, "D", "Kulud", "Tulumaks ettevõtlusega mitteseotud kuludelt"),
      makeAccount(8900, "D", "Kulud", "Tulumaks"),
    ];
    const journals = [
      makeJournal("2026-05-12", [makePosting(8900, "D", 56.41), makePosting(2655, "C", 56.41)], { id: 21 }),
      makeJournal("2026-06-10", [makePosting(5830, "D", 56.41), makePosting(1516, "C", 56.41)], { id: 22, operation_type: "EMTA_PREPAYMENT" }),
      makeJournal("2026-05-20", [makePosting(2650, "D", 200), makePosting(1516, "C", 200)], { id: 23 }),
    ];
    const payload = await run("2026-08", { accounts, journals });
    expect(payload.emta_cit_double_expense).toHaveLength(1);
    expect(payload.emta_cit_double_expense![0]).toMatchObject({ emta_journal_id: 22, confidence: "matched_dividend_tax", proposed_correction: { booked: false } });
    expect(payload.warnings!.some(w => w.includes("D 2655 / C 5830 56.41 EUR"))).toBe(true);
    expect((await run("2026-05", { accounts, journals })).emta_cit_double_expense).toBeUndefined();
    const advisory = await run("2026-08", { accounts, journals: journals.slice(0, 2) });
    expect(advisory.emta_cit_double_expense?.[0]?.confidence).toBe("accrual_without_payout");
    expect(advisory.warnings?.join(" ")).toContain("5830");
    expect(advisory.summary).toEqual({ issues_found: 0, ready_to_close: true });
  });

  it("carries a December EMTA finding into January until corrected or the books are closed", async ({ onTestFinished }) => {
    // Both months must already have ended before a corrected January can be ready.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-02T10:00:00Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const accounts = [
      makeAccount(1210, "D", "Varad", "Ostjate arved"),
      makeAccount(2110, "C", "Kohustused", "Võlad tarnijatele"),
      makeAccount(2650, "C", "Kohustused", "Dividendivõlad"),
      makeAccount(2655, "C", "Kohustused", "Dividenditulumaksu viitvõlg"),
      makeAccount(5830, "D", "Kulud", "Tulumaks ettevõtlusega mitteseotud kuludelt"),
      makeAccount(8900, "D", "Kulud", "Tulumaks"),
    ];
    const journals = [
      makeJournal("2026-11-12", [makePosting(8900, "D", 56.41), makePosting(2655, "C", 56.41)], { id: 21 }),
      makeJournal("2026-11-20", [makePosting(2650, "D", 200), makePosting(1516, "C", 200)], { id: 23 }),
      makeJournal("2026-12-10", [makePosting(5830, "D", 56.41), makePosting(1516, "C", 56.41)], { id: 22, operation_type: "EMTA_PREPAYMENT" }),
    ];
    const corrected = makeJournal("2027-01-02", [makePosting(2655, "D", 56.41), makePosting(5830, "C", 56.41)], { id: 24 });
    const close = makeJournal("2026-12-31", [makePosting(9000, "D", 100), makePosting(2970, "C", 100)],
      { id: 25, operation_type: "YEAR_CLOSING", title: "Lõpetamine (periood: 01.01.2026-31.12.2026)" });
    const january = (extra: Journal[]) => run("2027-01", { accounts, journals: [...journals, ...extra] });
    expect((await january([])).summary).toEqual({ issues_found: 1, ready_to_close: false });
    const priorDraft = draft(501, "2026-12-11");
    const posted = (debit: number, amount: number, document_number?: string) => makeJournal("2026-12-31",
      [makePosting(debit, "D", amount), makePosting(2970, "C", amount)], { id: 502, document_number });
    const invalidCloses = [posted(9000, 0), posted(1020, 100, "YECL-2026"), posted(8900, 0, "YECL-2026")];
    for (const invalid of [...invalidCloses, ...invalidCloses.map(j => ({ ...j, title: close.title }))]) {
      const report = await january([priorDraft, invalid]);
      expect(report.summary).toEqual({ issues_found: 2, ready_to_close: false });
      expect(report.earlier_unconfirmed_in_year?.ids).toEqual([501]);
      expect(report.emta_cit_double_expense).toHaveLength(1);
    }
    for (const valid of [posted(9000, 100), posted(8900, 100, "YECL-2026")]) {
      expect((await january([priorDraft, valid])).summary.ready_to_close).toBe(true);
    }
    expect((await january([{ ...close, registered: false }])).summary.ready_to_close).toBe(false);
    expect((await january([corrected])).summary.ready_to_close).toBe(true);
    const pending = await run("2027-02", { accounts, journals: [...journals, { ...corrected, registered: false }] });
    expect(pending.summary.ready_to_close).toBe(false);
    expect(pending.warnings?.join(" ")).toContain("correction draft 24");
    expect(pending.emta_cit_double_expense?.[0]?.proposed_correction).toBeUndefined();
    expect((await january([close])).summary.ready_to_close).toBe(true);
    const transfer = makeJournal("2027-01-01", [makePosting(2970, "D", 100), makePosting(2960, "C", 100)],
      { id: 26, title: close.title, operation_type: "YEAR_CLOSING" });
    expect((await january([transfer])).summary.ready_to_close).toBe(true);
    expect((await january([{ ...transfer, effective_date: "2027-02-01" }])).summary.ready_to_close).toBe(false);
    expect((await january([{ ...close, effective_date: "2026-11-30", title: "Lõpetamine (periood: 01.12.2025-30.11.2026)" }])).summary.ready_to_close).toBe(false);
    expect((await january([{ ...close, title: undefined, document_number: "YEC-RESULT-2026" }])).summary.ready_to_close).toBe(true);
    expect((await run("2026-12", { accounts, journals: [...journals, close] })).summary.ready_to_close).toBe(false);
  });

  it("skips reading postings for a draft-only month and reports a failed EMTA journal read", async () => {
    const checklistFor = (api: ApiContext) => {
      const registerTool = vi.fn<(name: string, config: unknown, callback: unknown) => unknown>();
      registerFinancialStatementTools({ registerTool } as unknown as Parameters<typeof registerFinancialStatementTools>[0], api);
      return registerTool.mock.calls.find(([name]) => name === "month_end_close_checklist")![2] as
        (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    };
    const quiet = createApi({ journals: [draft(31, "2026-03-01")] });
    await checklistFor(quiet)({ month: "2026-05" });
    expect(quiet.journals.listAllWithPostings).not.toHaveBeenCalled();

    const emtaJournal = makeJournal("2026-04-10", [makePosting(5830, "D", 10), makePosting(1516, "C", 10)], { id: 32, operation_type: "EMTA_PREPAYMENT" });
    const failing = createApi({ journals: [emtaJournal] });
    vi.mocked(failing.journals.listAllWithPostings).mockRejectedValue(new Error("upstream down"));
    const payload = parseToolPayload<Extras>((await checklistFor(failing)({ month: "2026-05" })).content[0]!.text);
    expect(payload.summary.ready_to_close).toBe(false);
    expect(payload.warnings!.some(w => w.includes("EMTA dividend tax check") && w.includes("skipped"))).toBe(true);
    expect(payload.warnings!.join(" ")).not.toContain("upstream down");
  });
});

// ---------------------------------------------------------------------------
// Payroll remainder bank row: the journal route up front (owner run 2026-12-17, A-S3)
// ---------------------------------------------------------------------------

describe("month-end payroll remainder journal route", () => {
  const accounts = [makeAccount(1020, "D", "Varad", "Arvelduskonto"), makeAccount(2610, "C", "Kohustused", "Võlad töövõtjatele")];
  // Synthetic: 1000 net declared, 999.99 paid in November → 0.01 open.
  const journals = [
    makeJournal("2026-11-30", [makePosting(5000, "D", 1000), makePosting(2610, "C", 1000)], { id: 501 }),
    makeJournal("2026-11-30", [makePosting(2610, "D", 999.99), makePosting(1020, "C", 999.99)], { id: 502 }),
  ];
  const remainder = {
    id: 14000010, status: "PROJECT", type: "C", date: "2026-12-10", amount: 0.01, cl_currencies_id: "EUR",
    accounts_dimensions_id: 900001, bank_ref_number: "LHVT0000000001", description: "Palk [source_direction=OUT]",
  };

  type Items = { unconfirmed_transactions: { items: Array<{ id: number; payroll_guidance?: PayrollRemainderRoute }> } };

  it("month_end_close_checklist attaches the payroll guidance to the remainder row", async () => {
    const handler = setupTool("month_end_close_checklist", { accounts, journals, transactions: [remainder] });
    const payload = parseToolPayload<Items>((await handler({ month: "2026-12" })).content[0]!.text);
    const item = payload.unconfirmed_transactions.items[0];
    expect(item.payroll_guidance).toMatchObject({
      code: "payroll_payment_link_in_e_arveldaja", account_number: "2610", open_balance_eur: 0.01,
    });
    expect(item).not.toHaveProperty("journal_route");
    expect(item.payroll_guidance).not.toHaveProperty("journal_recipe");
    expect(item?.payroll_guidance?.next_action).toContain("Do not book it straight to 2610");
  });

  it("names no route for an ordinary row", async () => {
    const handler = setupTool("month_end_close_checklist", { accounts, journals, transactions: [{ ...remainder, amount: 25, description: "Kontor [source_direction=OUT]" }] });
    const payload = parseToolPayload<Items>((await handler({ month: "2026-12" })).content[0]!.text);
    expect(payload.unconfirmed_transactions.items[0]).not.toHaveProperty("payroll_guidance");
  });

  it("run_accounting_report month_end carries the same guidance on the guided profile, with no tool the profile lacks", async () => {
    const api = createApi({ accounts, journals, transactions: [remainder] });
    const standard = await createReportingOperations(api, true).run({ report: "month_end", month: "2026-12" });
    const guided = await createReportingOperations(api, true, tool => tool === "run_accounting_report").run({ report: "month_end", month: "2026-12" });
    const guidanceOf = (outcome: typeof standard) =>
      outcome.ok && outcome.value.report === "month_end" ? outcome.value.unconfirmed_transactions.items[0]?.payroll_guidance : undefined;
    expect(guidanceOf(standard)?.next_action).toContain("Do not book it straight to 2610");
    expect(guidanceOf(guided)).toEqual(guidanceOf(standard));
    expect(guidanceOf(guided)?.next_action).not.toContain("EARVELDAJA_PROFILE");
  });
});
