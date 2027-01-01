import { beforeEach, describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { z } from "zod";
import {
  safeJsonParse,
  parseSaleInvoiceItems,
  parsePurchaseInvoiceItems,
  parseJsonObject,
  parseJsonObjectArray,
  requireFields,
  coerceNumericFields,
  MAX_JSON_INPUT_SIZE,
  registerCrudTools,
  validateUpdateFields,
} from "./crud-tools.js";
import { registerPurchaseInvoiceTools } from "./crud/purchase-invoices.js";
import { buildTransactionMetadataUpdate, stripImporterMarkers } from "./crud/transactions.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import type { UpdateClientPayload } from "./crud/clients.js";
import type { BatchConfirmJournalsPayload } from "./crud/journals.js";
import { ProtectedEquityDistributionError } from "../equity-journal-policy.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { isoDateString } from "./crud/shared.js";
import { parseMcpResponse, UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";
import { logAudit } from "../audit-log.js";
import { HttpError } from "../http-client.js";
import { LinkedInvoiceClientMismatchError, TransactionsApi } from "../api/transactions.api.js";
import { BookingGuard } from "../booking-guard.js";
import { cache } from "../api/base-resource.js";
import type { HttpClient } from "../http-client.js";
import { MutationIndeterminateError } from "../mutation-outcome.js";
import {
  PurchaseInvoicesApi,
  PurchaseInvoiceTotalsCorrectionError,
  type PurchaseInvoiceTotalsCorrectionCode,
} from "../api/purchase-invoices.api.js";
import { buildCamtDescriptionWithMetadata, buildDuplicateLookup, findDuplicateTransactionIds } from "../camt/duplicate-identity.js";
import type { Transaction } from "../types/api.js";
import { toolMetadataText } from "../__fixtures__/tool-metadata.js";
import { fakeEmtaFetch } from "../__fixtures__/emta-kmkr.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

interface CrudToolHarnessOverrides {
  transactions?: Record<string, unknown>;
  readonly?: Record<string, unknown>;
  clients?: Record<string, unknown>;
  products?: Record<string, unknown>;
  journals?: Record<string, unknown>;
  saleInvoices?: Record<string, unknown>;
  purchaseInvoices?: Record<string, unknown>;
}

// Generic so each spread override stays visible on the returned `api` type.
function getCrudToolHarness<O extends CrudToolHarnessOverrides = {}>(toolName: string, overrides?: O, runtime?: RuntimeSafetyContext) {
  const api = {
    transactions: {
      get: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
      invalidateListCache: vi.fn(),
      invalidateItemCache: vi.fn(),
      withConfirmLock: vi.fn((_id: number, run: () => Promise<unknown>) => run()),
      ...overrides?.transactions,
    },
    readonly: {
      getAccounts: vi.fn(),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
      getBankAccounts: vi.fn().mockResolvedValue([]),
      ...overrides?.readonly,
    },
    clients: {
      update: vi.fn(),
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      ...overrides?.clients,
    },
    products: {
      update: vi.fn(),
      invalidateListCache: vi.fn(),
      ...overrides?.products,
    },
    journals: {
      update: vi.fn(),
      invalidateListCache: vi.fn(),
      invalidateItemCache: vi.fn(),
      get: vi.fn().mockResolvedValue({ id: 7, registered: false }),
      listAllWithPostings: vi.fn().mockResolvedValue([]),
      ...overrides?.journals,
    },
    saleInvoices: {
      update: vi.fn(),
      invalidateListCache: vi.fn(),
      get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }),
      ...overrides?.saleInvoices,
    },
    purchaseInvoices: {
      update: vi.fn(),
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", clients_id: 10, number: "PI-7", create_date: "2026-03-01", gross_price: 123.99 }),
      previewTotalsCorrection: vi.fn(),
      confirmWithTotals: vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      ...overrides?.purchaseInvoices,
    },
  };
  const server = { registerTool: vi.fn() };

  registerCrudTools(server as never, api as never, undefined, runtime);

  const call = server.registerTool.mock.calls.find(([name]) => name === toolName);
  if (!call) throw new Error(`${toolName} tool was not registered`);

  return {
    api: api as typeof api & O,
    options: call[1] as { description?: string; inputSchema?: Record<string, unknown> },
    handler: call[2] as (args: Record<string, unknown>, extra?: unknown) => Promise<unknown>,
  };
}

function purchaseUpdateReadonly() {
  return {
    getPurchaseArticles: vi.fn().mockResolvedValue([]),
    getAccounts: vi.fn().mockResolvedValue([
      { id: 7910, allows_dimensions: false, is_valid: true },
      { id: 1510, allows_dimensions: false, is_valid: true },
    ]),
  };
}

function purchaseInvoiceCreateParams(items: Array<Record<string, unknown>>) {
  return {
    clients_id: 17,
    client_name: "Test Supplier",
    number: "PI-M21",
    create_date: "2026-07-16",
    journal_date: "2026-07-16",
    term_days: 14,
    vat_price: 0,
    gross_price: 100,
    items,
  };
}

describe("M21 create_purchase_invoice non-VAT boundary", () => {
  beforeEach(() => vi.mocked(logAudit).mockClear());

  it("M21 rejects one explicit non-VAT deductible field with classified indexed guidance", async () => {
    const getVatInfo = vi.fn().mockResolvedValue({ vat_number: null });
    const getPurchaseArticles = vi.fn().mockResolvedValue([]);
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 70 });
    const { api, handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo,
        getPurchaseArticles,
        getAccounts: vi.fn().mockResolvedValue([{
          id: 1510,
          name_est: "Sisendkäibemaks",
          allows_dimensions: false,
          is_valid: true,
        }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });

    const result = await handler(purchaseInvoiceCreateParams([{
      cl_purchase_articles_id: 45,
      custom_title: "Internet",
      total_net_price: 100,
      vat_accounts_id: 1510,
    }])) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toEqual({
      error: "Non-VAT purchase invoice contains deductible VAT fields",
      category: "manual_review_required",
      details: ["items[0].vat_accounts_id must be absent"],
      next_action: "Use one non-VAT form for every item: folded (no VAT account, article 11, rate \"-\") or non-deductible VAT on the cost account " +
        "(VAT account and dimension = the item's cost account and dimension, article 11, the document's VAT rate), then review and retry.",
    });
    expect(getVatInfo).toHaveBeenCalledTimes(1);
    expect(getPurchaseArticles).not.toHaveBeenCalled();
    expect(createAndSetTotals).not.toHaveBeenCalled();
    expect(api.readonly.getAccounts).not.toHaveBeenCalled();
    expect(api.readonly.getAccountDimensions).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("M21 aggregates every indexed non-VAT conflict before all reference, create, and audit side effects", async () => {
    const getVatInfo = vi.fn().mockResolvedValue({ vat_number: "" });
    const getPurchaseArticles = vi.fn().mockResolvedValue([]);
    const getAccounts = vi.fn().mockResolvedValue([]);
    const getAccountDimensions = vi.fn().mockResolvedValue([]);
    const createAndSetTotals = vi.fn();
    const { handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: { getVatInfo, getPurchaseArticles, getAccounts, getAccountDimensions },
      purchaseInvoices: { createAndSetTotals },
    });

    const result = await handler(purchaseInvoiceCreateParams([
      {
        cl_purchase_articles_id: 45,
        custom_title: "Internet",
        vat_accounts_id: 1510,
        vat_accounts_dimensions_id: 15101,
        cl_vat_articles_id: 1,
        vat_rate_dropdown: "24",
      },
      {
        cl_purchase_articles_id: 46,
        custom_title: "Fuel",
        cl_vat_articles_id: 2,
        vat_rate_dropdown: 0,
      },
    ])) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      category: "manual_review_required",
      details: [
        "items[0].vat_accounts_id must be absent",
        "items[0].vat_accounts_dimensions_id must be absent",
        "items[0].cl_vat_articles_id must be absent or 11",
        "items[0].vat_rate_dropdown must be absent or \"-\"",
        "items[1].cl_vat_articles_id must be absent or 11",
        "items[1].vat_rate_dropdown must be absent or \"-\"",
      ],
    });
    expect(getVatInfo).toHaveBeenCalledTimes(1);
    expect(getPurchaseArticles).not.toHaveBeenCalled();
    expect(getAccounts).not.toHaveBeenCalled();
    expect(getAccountDimensions).not.toHaveBeenCalled();
    expect(createAndSetTotals).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("M21 creates canonical non-VAT rows for absent null and article 11 dash inputs", async () => {
    const getVatInfo = vi.fn().mockResolvedValue({ vat_number: null });
    const getPurchaseArticles = vi.fn().mockResolvedValue([{
      id: 45,
      accounts_id: 5000,
      name_est: "Sisendkäibemaks",
      name_eng: "Input VAT",
      vat_accounts_id: 1510,
      cl_vat_articles_id: 1,
      vat_rate_dropdown: "24",
    }]);
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 71 });
    const { api, handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo,
        getPurchaseArticles,
        getAccounts: vi.fn().mockResolvedValue([{
          id: 1510,
          name_est: "Sisendkäibemaks",
          allows_dimensions: false,
          is_valid: true,
        }, { id: 5000, name_est: "Kulu", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });

    const result = await handler(purchaseInvoiceCreateParams([
      { cl_purchase_articles_id: 45, custom_title: "Absent VAT fields", total_net_price: 30 },
      {
        cl_purchase_articles_id: 45,
        custom_title: "Null VAT fields",
        total_net_price: 30,
        vat_accounts_id: null,
        vat_accounts_dimensions_id: null,
        cl_vat_articles_id: null,
        vat_rate_dropdown: null,
      },
      {
        cl_purchase_articles_id: 45,
        custom_title: "Canonical VAT fields",
        total_net_price: 40,
        cl_vat_articles_id: 11,
        vat_rate_dropdown: " - ",
      },
    ])) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).not.toBe(true);
    expect(getVatInfo).toHaveBeenCalledTimes(1);
    expect(getPurchaseArticles).toHaveBeenCalledTimes(1);
    expect(createAndSetTotals).toHaveBeenCalledTimes(1);
    const created = createAndSetTotals.mock.calls[0]![0] as { items: Array<Record<string, unknown>> };
    expect(created.items).toHaveLength(3);
    for (const item of created.items) {
      expect(item).not.toHaveProperty("vat_accounts_id");
      expect(item).not.toHaveProperty("vat_accounts_dimensions_id");
      expect(item.cl_vat_articles_id).toBe(11);
      expect(item.vat_rate_dropdown).toBe("-");
    }
    expect(createAndSetTotals).toHaveBeenCalledWith(expect.any(Object), 0, 100, false, expect.any(Array));
    expect(api.readonly.getAccounts).toHaveBeenCalledTimes(1);
    expect(api.readonly.getAccountDimensions).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledTimes(1);
  });

  it("M21 accepts the same deductible input for a live VAT-registered company", async () => {
    const getVatInfo = vi.fn().mockResolvedValue({ vat_number: "EE123456789" });
    const getPurchaseArticles = vi.fn().mockResolvedValue([{ id: 45, accounts_id: 5000, name_est: "Kulu", name_eng: "Cost" }]);
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 72 });
    const { handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo,
        getPurchaseArticles,
        getAccounts: vi.fn().mockResolvedValue([{
          id: 1510,
          name_est: "Sisendkäibemaks",
          allows_dimensions: false,
          is_valid: true,
        }, { id: 5000, name_est: "Kulu", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });
    const deductibleItem = {
      cl_purchase_articles_id: 45,
      custom_title: "Internet",
      total_net_price: 100,
      vat_accounts_id: 1510,
      cl_vat_articles_id: 1,
      vat_rate_dropdown: "24",
    };

    const result = await handler(purchaseInvoiceCreateParams([deductibleItem])) as { isError?: boolean };

    expect(result.isError).not.toBe(true);
    expect(getVatInfo).toHaveBeenCalledTimes(1);
    expect(createAndSetTotals).toHaveBeenCalledTimes(1);
    expect((createAndSetTotals.mock.calls[0]![0] as { items: unknown[] }).items).toEqual([
      expect.objectContaining(deductibleItem),
    ]);
    expect(createAndSetTotals).toHaveBeenCalledWith(expect.any(Object), 0, 100, true, expect.any(Array));
  });

  it.each([
    ["EMTA unreachable", 503, "company_vat_status_lookup_unavailable"],
    ["EMTA shows no active registration", "<html><body>Andmeid ei leitud</body></html>", "company_vat_status_lookup_ambiguous"],
  ])("refuses with zero writes when the VAT status is unknown (%s)", async (_label, answer, code) => {
    vi.stubGlobal("fetch", fakeEmtaFetch(answer).impl);
    try {
      const getPurchaseArticles = vi.fn().mockResolvedValue([]);
      const createAndSetTotals = vi.fn().mockResolvedValue({ id: 73 });
      const { handler } = getCrudToolHarness("create_purchase_invoice", {
        readonly: { getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }), getPurchaseArticles },
        purchaseInvoices: { createAndSetTotals },
      });
      const outcome = await Promise.resolve(handler(purchaseInvoiceCreateParams([{ cl_purchase_articles_id: 45, custom_title: "Internet", total_net_price: 100 }])))
        .then(result => JSON.stringify(result), (error: unknown) => String(error));
      expect(outcome).toContain(code);
      expect(createAndSetTotals).not.toHaveBeenCalled();
      expect(getPurchaseArticles).not.toHaveBeenCalled();
      expect(logAudit).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isoDateString", () => {
  const schema = isoDateString("date");

  it("accepts a real canonical calendar date", () => {
    expect(schema.safeParse("2024-02-29").success).toBe(true);
  });

  it.each(["2026-02-31", "2026-13-01", "2026-00-10", "2025-02-29", "2026-1-01"])("refuses %s", (value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe("safeJsonParse", () => {
  it("parses valid JSON", () => {
    expect(safeJsonParse('{"a":1}', "test")).toEqual({ a: 1 });
    expect(safeJsonParse("[1,2,3]", "test")).toEqual([1, 2, 3]);
    expect(safeJsonParse('"hello"', "test")).toBe("hello");
  });

  it("throws on invalid JSON", () => {
    expect(() => safeJsonParse("{invalid", "test")).toThrow('Invalid JSON in "test"');
  });

  it("throws on oversized input", () => {
    const huge = "x".repeat(MAX_JSON_INPUT_SIZE + 1);
    expect(() => safeJsonParse(huge, "test")).toThrow("exceeds maximum size");
  });

  it("accepts JSON whose length is exactly MAX_JSON_INPUT_SIZE", () => {
    const value = "x".repeat(MAX_JSON_INPUT_SIZE - 2);
    const json = `"${value}"`;
    expect(json.length).toBe(MAX_JSON_INPUT_SIZE);
    expect(safeJsonParse(json, "test")).toBe(value);
  });
});

describe("registerCrudTools", () => {
  it("keeps domain registrars independent from the aggregate CRUD module", () => {
    const crudDir = new URL("./crud/", import.meta.url);
    for (const fileName of readdirSync(crudDir).filter(name => name.endsWith(".ts") && name !== "shared.ts")) {
      const source = readFileSync(new URL(fileName, crudDir), "utf-8");
      expect(source, fileName).not.toContain('from "../crud-tools.js"');
    }
  });

  it("keeps compact direct-call invariants in heavy CRUD tool metadata", () => {
    const purchaseInvoice = toolMetadataText(getCrudToolHarness("create_purchase_invoice").options);
    expect(purchaseInvoice).toContain("EXACT");
    expect(purchaseInvoice).toContain("foreign currency units per 1 EUR");
    expect(purchaseInvoice).toContain("purchase_accounts_dimensions_id is REQUIRED");
    expect(purchaseInvoice).not.toContain("Legacy callers may still pass");

    const transaction = toolMetadataText(getCrudToolHarness("confirm_transaction").options);
    expect(transaction).toContain("Array of distribution rows");
    expect(transaction).toContain("related_sub_id is REQUIRED");
    expect(transaction).toContain("Client ID to set on the transaction before confirming");
    expect(transaction).not.toContain("Legacy callers may still pass");

    const transactionsList = toolMetadataText(getCrudToolHarness("list_transactions").options);
    expect(transactionsList).toContain("Brief direction");
    expect(transactionsList).not.toContain("listAll()");
    expect(transactionsList).not.toContain("dozens of pages");
  });
});

describe("parseJsonObject", () => {
  it("parses a valid JSON object", () => {
    expect(parseJsonObject('{"name":"test"}', "data")).toEqual({ name: "test" });
  });

  it("accepts an already-structured object", () => {
    expect(parseJsonObject({ name: "test" }, "data")).toEqual({ name: "test" });
  });

  it("throws on JSON array", () => {
    expect(() => parseJsonObject("[1,2]", "data")).toThrow('"data" must be a JSON object');
  });

  it("throws on JSON string", () => {
    expect(() => parseJsonObject('"hello"', "data")).toThrow('"data" must be a JSON object');
  });
});

describe("parseJsonObjectArray", () => {
  it("parses a valid JSON array of objects", () => {
    const result = parseJsonObjectArray('[{"a":1},{"b":2}]', "items");
    expect(result).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("accepts an already-structured array of objects", () => {
    expect(parseJsonObjectArray([{ a: 1 }, { b: 2 }], "items")).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("throws on non-array JSON", () => {
    expect(() => parseJsonObjectArray('{"a":1}', "items")).toThrow('"items" must be a JSON array');
  });

  it("throws when array contains non-objects", () => {
    expect(() => parseJsonObjectArray('[1, 2]', "items")).toThrow('"items" item 1 must be a JSON object');
  });
});

describe("requireFields", () => {
  it("passes when all fields present", () => {
    expect(() => requireFields([{ a: 1, b: "x" }], "items", ["a", "b"])).not.toThrow();
  });

  it("throws on missing field", () => {
    expect(() => requireFields([{ a: 1 }], "items", ["a", "b"])).toThrow('"items" item 1 is missing required field "b"');
  });

  it("throws on null field", () => {
    expect(() => requireFields([{ a: null }], "items", ["a"])).toThrow('"items" item 1 is missing required field "a"');
  });

  it("throws on empty string field", () => {
    expect(() => requireFields([{ a: "" }], "items", ["a"])).toThrow('"items" item 1 is missing required field "a"');
  });

  it("reports correct item index", () => {
    expect(() => requireFields([{ a: 1 }, { b: 2 }], "items", ["a"])).toThrow("item 2");
  });
});

describe("parsePurchaseInvoiceItems", () => {
  it("parses valid items", () => {
    const items = parsePurchaseInvoiceItems('[{"cl_purchase_articles_id":45,"custom_title":"Internet"}]');
    expect(items).toHaveLength(1);
    expect(items[0]!.custom_title).toBe("Internet");
  });

  it("coerces VAT dimension ids to numbers", () => {
    const items = parsePurchaseInvoiceItems(
      '[{"cl_purchase_articles_id":45,"custom_title":"Internet","vat_accounts_dimensions_id":"12"}]'
    );
    expect(items[0]!.vat_accounts_dimensions_id).toBe(12);
  });

  it("throws when cl_purchase_articles_id missing", () => {
    expect(() => parsePurchaseInvoiceItems('[{"custom_title":"test"}]')).toThrow("cl_purchase_articles_id");
  });

  it("throws when custom_title missing", () => {
    expect(() => parsePurchaseInvoiceItems('[{"cl_purchase_articles_id":1}]')).toThrow("custom_title");
  });

  it("accepts only reverse-charge options 1-9; a whole-digit string becomes its number (Astra high N1)", () => {
    const item = (reversed_vat_id: unknown) => JSON.stringify([{ cl_purchase_articles_id: 45, custom_title: "X", reversed_vat_id }]);
    for (const option of [1, 4, 5, 6, 9]) expect(parsePurchaseInvoiceItems(item(option))[0]!.reversed_vat_id).toBe(option);
    expect(parsePurchaseInvoiceItems(item(" 7 "))[0]!.reversed_vat_id).toBe(7);
    expect(parsePurchaseInvoiceItems(item(null))[0]!.reversed_vat_id).toBeNull();
    expect(parsePurchaseInvoiceItems('[{"cl_purchase_articles_id":45,"custom_title":"X"}]')[0]!.reversed_vat_id).toBeUndefined();
    for (const option of [99, 7.5, "7x", 0, -1, "", "1e0", true]) {
      expect(() => parsePurchaseInvoiceItems(item(option)), JSON.stringify(option)).toThrow(/item 1 field "reversed_vat_id" must be a reverse-charge option 1-9/);
    }
  });
});

describe("parseSaleInvoiceItems", () => {
  it("coerces string-typed discount_percent to number", () => {
    const items = parseSaleInvoiceItems('[{"products_id":1,"custom_title":"Service","amount":1,"unit_net_price":100,"discount_percent":"10"}]');
    expect(items[0]!.discount_percent).toBe(10);
  });

  it("coerces sale account dimensions and project ids to numbers", () => {
    const items = parseSaleInvoiceItems(
      '[{"products_id":1,"custom_title":"Service","amount":1,"sale_accounts_dimensions_id":"22","projects_location_id":"33","projects_person_id":"44"}]'
    );
    expect(items[0]!.sale_accounts_dimensions_id).toBe(22);
    expect(items[0]!.projects_location_id).toBe(33);
    expect(items[0]!.projects_person_id).toBe(44);
  });

  it("rejects non-numeric discount_percent values", () => {
    expect(() =>
      parseSaleInvoiceItems('[{"products_id":1,"custom_title":"Service","amount":1,"discount_percent":"bad"}]')
    ).toThrow("discount_percent");
  });
});

describe("coerceNumericFields", () => {
  it("coerces integer string to number", () => {
    const items = [{ price: "10" }];
    coerceNumericFields(items, ["price"]);
    expect(items[0]!.price).toBe(10);
  });

  it("coerces decimal string to number", () => {
    const items = [{ rate: "3.14" }];
    coerceNumericFields(items, ["rate"]);
    expect(items[0]!.rate).toBe(3.14);
  });

  it("does not coerce non-numeric string", () => {
    const items = [{ name: "bad" }];
    coerceNumericFields(items, ["name"]);
    expect(items[0]!.name).toBe("bad");
  });

  it("rejects empty string explicitly with item index (Number('') would silently become 0)", () => {
    const items = [{ value: "" }];
    expect(() => coerceNumericFields(items, ["value"])).toThrow(
      'Numeric field "value" at item 1 cannot be an empty string'
    );
  });

  it("rejects whitespace-only string the same way and reports the correct row", () => {
    const items = [{ amount: 1 }, { amount: "   " }];
    expect(() => coerceNumericFields(items, ["amount"])).toThrow(
      'Numeric field "amount" at item 2 cannot be an empty string'
    );
  });

  it("does not touch null or undefined values", () => {
    const items = [{ a: null, b: undefined }];
    coerceNumericFields(items, ["a", "b"]);
    expect(items[0]!.a).toBeNull();
    expect(items[0]!.b).toBeUndefined();
  });

  it("does not coerce NaN or Infinity strings", () => {
    const items = [{ a: "NaN", b: "Infinity", c: "-Infinity" }];
    coerceNumericFields(items, ["a", "b", "c"]);
    expect(items[0]!.a).toBe("NaN");
    expect(items[0]!.b).toBe("Infinity");
    expect(items[0]!.c).toBe("-Infinity");
  });

  it("only coerces specified fields", () => {
    const items = [{ price: "10", name: "test" }];
    coerceNumericFields(items, ["price"]);
    expect(items[0]!.price).toBe(10);
    expect(items[0]!.name).toBe("test");
  });

  it("coerces across multiple items", () => {
    const items = [{ amount: "5" }, { amount: "7.5" }];
    coerceNumericFields(items, ["amount"]);
    expect(items[0]!.amount).toBe(5);
    expect(items[1]!.amount).toBe(7.5);
  });

  it("ignores fields not present on item", () => {
    const items = [{ a: "1" }];
    coerceNumericFields(items, ["a", "b"]);
    expect(items[0]!.a).toBe(1);
    expect("b" in items[0]!).toBe(false);
  });

  it("does not coerce non-string values", () => {
    const items = [{ price: 42 }];
    coerceNumericFields(items, ["price"]);
    expect(items[0]!.price).toBe(42);
  });
});

describe("create_product", () => {
  it("exposes account default fields in the MCP input schema", () => {
    const { options } = getCrudToolHarness("create_product");

    expect(options.inputSchema).toHaveProperty("sale_accounts_id");
    expect(options.inputSchema).toHaveProperty("cl_sale_accounts_dimensions_id");
    expect(options.inputSchema).toHaveProperty("sale_accounts_dimensions_id");
    expect(options.inputSchema).toHaveProperty("purchase_accounts_id");
    expect(options.inputSchema).toHaveProperty("purchase_accounts_dimensions_id");
  });

  it("coerces and passes writable article and dimension defaults to the products API", async () => {
    const { api, options, handler } = getCrudToolHarness("create_product", {
      products: {
        create: vi.fn().mockResolvedValue({ code: 0, messages: [], created_object_id: 123 }),
      },
    });

    const parsed = z.object(options.inputSchema as z.ZodRawShape).parse({
      name: "Consulting",
      code: "CONSULT",
      cl_sale_articles_id: "7",
      sale_accounts_dimensions_id: "1245522",
      cl_purchase_articles_id: "8",
      purchase_accounts_dimensions_id: "1245523",
      sales_price: "100",
      unit: "h",
    });

    const result = await handler(parsed) as { content: Array<{ text: string }> };

    expect(api.products.create).toHaveBeenCalledWith({
      name: "Consulting",
      code: "CONSULT",
      cl_sale_articles_id: 7,
      sale_accounts_dimensions_id: 1245522,
      cl_purchase_articles_id: 8,
      purchase_accounts_dimensions_id: 1245523,
      sales_price: 100,
      unit: "h",
    });
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "created",
      entity: "product",
      id: 123,
      raw: {
        code: 0,
        created_object_id: 123,
      },
    });
  });
});

describe("list_journals", () => {
  it("states that a journal page alone does not establish opening-balance coverage", async () => {
    const { handler } = getCrudToolHarness("list_journals", {
      journals: {
        list: vi.fn().mockResolvedValue({
          current_page: 1,
          total_pages: 1,
          items: [],
        }),
      },
    });

    const result = await handler({}) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(payload.warnings ?? []).toEqual([]);
    // The native/server path emits the same superset envelope as the client-side path.
    expect(payload).toMatchObject({
      current_page: 1,
      total_pages: 1,
      filtered_client_side: false,
      out_of_range: false,
      items: [],
    });
    expect(payload).toHaveProperty("total_items");
    expect(payload).toHaveProperty("per_page");
  });
});

describe("server-side list filters", () => {
  it.each(["journals", "transactions"] as const)("identifies the advertised empty last page of %s", async entity => {
    const list = vi.fn().mockResolvedValue({ current_page: 38, total_pages: 38, items: [] });
    const { handler } = getCrudToolHarness("list_" + entity, { journals: { list }, transactions: { list } });
    const response = await handler({ page: 38 }) as { content: { text: string }[] };
    expect(parseToolPayload<Record<string, unknown>>(response.content[0]!.text))
      .toMatchObject({ page_items: 0, out_of_range: true, total_items: null });
  });

  it.each(["journals", "transactions"] as const)("does not invent totals for a server page of %s", async entity => {
    const list = vi.fn().mockResolvedValue({ current_page: 1, total_pages: 4, items: [{ id: 1 }, { id: 2 }] });
    const { handler } = getCrudToolHarness("list_" + entity, { journals: { list }, transactions: { list } });
    const response = await handler({ page: 1, per_page: 50 }) as { content: { text: string }[] };
    expect(parseToolPayload<Record<string, unknown>>(response.content[0]!.text))
      .toMatchObject({ total_pages: 4, total_items: null, per_page: null, page_items: 2 });
  });

  const emptyPage = { current_page: 1, total_pages: 1, items: [] };

  it("list_purchase_invoices passes the API-native filters server-side and strips view", async () => {
    const { api, handler } = getCrudToolHarness("list_purchase_invoices", {
      purchaseInvoices: { list: vi.fn().mockResolvedValue(emptyPage) },
    });

    await handler({
      page: 2, date_from: "2026-01-01", date_to: "2026-03-31",
      status: "CONFIRMED", payment_status: "NOT_PAID", clients_id: 42, view: "full",
    });

    expect(api.purchaseInvoices.list).toHaveBeenCalledTimes(1);
    const arg = (api.purchaseInvoices.list as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // Public params are date_from/date_to; the handler remaps to the API's start_date/end_date.
    expect(arg).toEqual({
      page: 2, start_date: "2026-01-01", end_date: "2026-03-31",
      status: "CONFIRMED", payment_status: "NOT_PAID", clients_id: 42,
    });
    expect(arg).not.toHaveProperty("view"); // view is a presentation concern, never sent to the API
    expect(arg).not.toHaveProperty("date_from"); // remapped, not forwarded raw
  });

  it("list_sale_invoices passes the API-native filters server-side", async () => {
    const { api, handler } = getCrudToolHarness("list_sale_invoices", {
      saleInvoices: { list: vi.fn().mockResolvedValue(emptyPage) },
    });

    await handler({ date_from: "2026-04-01", status: "PROJECT", clients_id: 7, view: "brief" });

    expect(api.saleInvoices.list).toHaveBeenCalledTimes(1);
    // Public date_from remaps to the API's start_date.
    expect((api.saleInvoices.list as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
      start_date: "2026-04-01", status: "PROJECT", clients_id: 7,
    });
  });

  it("list_transactions uses server-side pagination when only API-native filters are set", async () => {
    const { api, handler } = getCrudToolHarness("list_transactions", {
      transactions: {
        list: vi.fn().mockResolvedValue(emptyPage),
        listAll: vi.fn(),
        listAllCached: vi.fn(),
      },
    });

    const res = await handler({ date_from: "2026-01-01", status: "CONFIRMED", clients_id: 9 }) as { content: Array<{ text: string }> };

    expect(api.transactions.list).toHaveBeenCalledTimes(1);
    expect((api.transactions.list as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
      start_date: "2026-01-01", status: "CONFIRMED", clients_id: 9,
    });
    expect(api.transactions.listAll).not.toHaveBeenCalled();
    expect(api.transactions.listAllCached).not.toHaveBeenCalled();
    // The native/server path emits the same superset envelope as the client-side path.
    const payload = parseMcpResponse(res.content[0]!.text) as Record<string, unknown>;
    expect(payload).toMatchObject({
      current_page: 1,
      total_pages: 1,
      filtered_client_side: false,
      out_of_range: false,
      items: [],
    });
    expect(payload).toHaveProperty("total_items");
    expect(payload).toHaveProperty("per_page");
  });

  it.each([
    ["server-side page", { status: "CONFIRMED" }], ["client-side page", { status: "CONFIRMED", amount_min: 1 }],
    ["client-side page, full view", { amount_min: 1, view: "full" }],
  ])("list_transactions reports the payroll link status beside the rows (%s)", async (_name, args) => {
    const salary = { id: 1, date: "2026-12-09", amount: 720.72, status: "CONFIRMED", description: "Palgaarvestus 11517" };
    const rows = [salary, { id: 2, date: "2026-12-10", amount: 5, status: "CONFIRMED", description: "Arve 12" }];
    const get = vi.fn().mockResolvedValue({ ...salary, items: [{ accounts_id: 2610, relation_table: "salary_payments", relation_id: 418462, is_deleted: false }] });
    const { handler } = getCrudToolHarness("list_transactions", { transactions: {
      list: vi.fn().mockResolvedValue({ ...emptyPage, items: rows }),
      listAll: vi.fn().mockResolvedValue(rows), listAllCached: vi.fn().mockResolvedValue(rows), get, invalidateItemCache: vi.fn(),
    } });
    const res = await handler(args) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(res.content[0]!.text) as { payroll_links: unknown; items: Array<{ id: number }> };
    expect(get.mock.calls).toEqual([[1]]);
    expect(payload.payroll_links).toEqual([{ transaction_id: 1, status: "linked", salary_payments_ids: [418462] }]);
    expect(payload.items.map(row => row.id)).toEqual([1, 2]);
  });

  it("list_transactions narrows server-side then filters client-side when both kinds of filter are set", async () => {
    const rows = [
      { id: 1, date: "2026-02-01", amount: 100, base_amount: 100, status: "CONFIRMED", type: "C", bank_ref_number: "REF1" },
      { id: 2, date: "2026-02-02", amount: 5, base_amount: 5, status: "CONFIRMED", type: "C", bank_ref_number: "REF2" },
    ];
    const { api, handler } = getCrudToolHarness("list_transactions", {
      transactions: {
        list: vi.fn(),
        listAll: vi.fn().mockResolvedValue(rows),
        listAllCached: vi.fn(),
      },
    });

    const res = await handler({ date_from: "2026-01-01", amount_min: 50 }) as { content: Array<{ text: string }> };

    expect(api.transactions.listAll).toHaveBeenCalledTimes(1);
    expect((api.transactions.listAll as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ start_date: "2026-01-01" });
    expect(api.transactions.listAllCached).not.toHaveBeenCalled();
    const payload = parseMcpResponse(res.content[0]!.text) as { total_items: number; filtered_client_side: boolean };
    expect(payload.filtered_client_side).toBe(true);
    expect(payload.total_items).toBe(1); // only the 100-amount row clears amount_min=50
  });

  // The filter runs client-side on the proven direction, not the stored type.
  it.each([
    ["D", [11, 14]],
    ["C", [13]],
  ])("list_transactions type='%s' filters by proven direction client-side and never sends type", async (type, expected) => {
    const rows = [
      { id: 11, date: "2026-02-01", amount: 100, base_amount: 100, status: "CONFIRMED", type: "C", accounts_dimensions_id: 5, bank_ref_number: "REF-1", description: "WISE:TRANSFER-1 Payment [source_direction=IN]" },
      { id: 12, date: "2026-02-02", amount: 30, base_amount: 30, status: "CONFIRMED", type: "C", accounts_dimensions_id: 5, bank_ref_number: "REF-2", description: "manual row, no marker" },
      { id: 13, date: "2026-02-03", amount: 40, base_amount: 40, status: "CONFIRMED", type: "C", accounts_dimensions_id: 5, bank_ref_number: "REF-3", description: "WISE:CARD_TRANSACTION-3 Card [source_direction=OUT]" },
      { id: 14, date: "2026-02-04", amount: 50, base_amount: 50, status: "CONFIRMED", type: "D", accounts_dimensions_id: 5, bank_ref_number: "REF-4", description: "bank import, no marker" },
    ];
    const { api, handler } = getCrudToolHarness("list_transactions", {
      transactions: {
        list: vi.fn(),
        listAll: vi.fn().mockResolvedValue(rows),
        listAllCached: vi.fn().mockResolvedValue(rows),
      },
    });

    const res = await handler({ type, date_from: "2026-02-01" }) as { content: Array<{ text: string }> };

    expect(api.transactions.list).not.toHaveBeenCalled();
    const query = (api.transactions.listAll as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(query).toMatchObject({ start_date: "2026-02-01" });
    expect(query.type).toBeUndefined();
    const payload = parseMcpResponse(res.content[0]!.text) as { items: Array<{ id: number }>; direction_unknown_excluded: number; filtered_client_side: boolean };
    expect(payload.filtered_client_side).toBe(true);
    expect(payload.items.map(i => i.id)).toEqual(expected);
    expect(payload.direction_unknown_excluded).toBe(1);
  });

  it("list_transactions type='D' combined with client-side filters keeps the matching incoming row", async () => {
    const rows = [
      { id: 11, date: "2026-02-01", amount: 100, base_amount: 100, status: "CONFIRMED", type: "C", accounts_dimensions_id: 5, bank_ref_number: "REF-IN-1", description: "WISE:TRANSFER-1 Payment [source_direction=IN]" },
      { id: 12, date: "2026-02-02", amount: 30, base_amount: 30, status: "CONFIRMED", type: "C", accounts_dimensions_id: 6, bank_ref_number: "REF-IN-2" },
    ];
    const { handler } = getCrudToolHarness("list_transactions", {
      transactions: { list: vi.fn(), listAll: vi.fn(), listAllCached: vi.fn().mockResolvedValue(rows) },
    });
    const res = await handler({ type: "D", accounts_dimensions_id: 5, amount_min: 50, bank_ref_contains: "ref-in" }) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(res.content[0]!.text) as { total_items: number; items: Array<{ id: number }> };
    expect(payload.total_items).toBe(1);
    expect(payload.items.map(i => i.id)).toEqual([11]);
  });

  it("list_transactions falls back to the cached full walk when only a client-side filter is set", async () => {
    const { api, handler } = getCrudToolHarness("list_transactions", {
      transactions: {
        list: vi.fn(),
        listAll: vi.fn(),
        listAllCached: vi.fn().mockResolvedValue([]),
      },
    });

    await handler({ amount_min: 50 });

    expect(api.transactions.listAllCached).toHaveBeenCalledTimes(1);
    expect(api.transactions.listAll).not.toHaveBeenCalled();
    expect(api.transactions.list).not.toHaveBeenCalled();
  });

  it("list_transactions honours modified_since (server-side narrow) even when only a client-side filter is also set", async () => {
    const { api, handler } = getCrudToolHarness("list_transactions", {
      transactions: {
        list: vi.fn(),
        listAll: vi.fn().mockResolvedValue([]),
        listAllCached: vi.fn(),
      },
    });

    await handler({ modified_since: "2026-01-01T00:00:00Z", amount_min: 50 });

    // modified_since is a server-native filter on every endpoint, so it must
    // route to the narrowed listAll, not the params-blind cached full walk.
    expect(api.transactions.listAll).toHaveBeenCalledTimes(1);
    expect((api.transactions.listAll as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ modified_since: "2026-01-01T00:00:00Z" });
    expect(api.transactions.listAllCached).not.toHaveBeenCalled();
  });

  it("list_journals honours modified_since even when only a client-side filter is also set", async () => {
    const { api, handler } = getCrudToolHarness("list_journals", {
      journals: {
        list: vi.fn(),
        listAll: vi.fn().mockResolvedValue([]),
        listAllCached: vi.fn(),
      },
    });

    await handler({ modified_since: "2026-01-01T00:00:00Z", registered: true });

    expect(api.journals.listAll).toHaveBeenCalledTimes(1);
    expect((api.journals.listAll as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ modified_since: "2026-01-01T00:00:00Z" });
    expect(api.journals.listAllCached).not.toHaveBeenCalled();
  });

  it("list_journals forwards INITIAL with dates and defensively applies the remaining filters", async () => {
    const row = { id: 800, operation_type: "INITIAL", effective_date: "2026-01-01", registered: true, clients_id: 42, document_number: "OPEN", postings: [] };
    const { api, handler } = getCrudToolHarness("list_journals", { journals: {
      list: vi.fn(), listAll: vi.fn().mockResolvedValue([
        row,
        { ...row, id: 801, operation_type: "MANUAL" },
        { ...row, id: 802, registered: false },
        { ...row, id: 803, clients_id: 99 },
        { ...row, id: 804, document_number: "OTHER" },
      ]), listAllCached: vi.fn(),
    } });
    const result = await handler({ operation_type: "INITIAL", date_from: "2026-01-01", registered: true, clients_id: 42, document_number_contains: "OPEN" });
    expect(api.journals.listAll).toHaveBeenCalledWith(expect.objectContaining({ operation_type: "INITIAL", start_date: "2026-01-01" }));
    expect(api.journals.listAllCached).not.toHaveBeenCalled();
    const data = parseMcpResponse((result as any).content[0].text) as any;
    expect(data.items.map((item: any) => item.id)).toEqual([800]);
  });

  it("list_journals narrows server-side by effective-date range, then filters client-side", async () => {
    const { api, handler } = getCrudToolHarness("list_journals", {
      journals: {
        list: vi.fn(),
        listAll: vi.fn().mockResolvedValue([{ id: 1, effective_date: "2026-02-01", registered: true, postings: [] }]),
        listAllCached: vi.fn(),
      },
    });

    await handler({ date_from: "2026-01-01", registered: true });

    expect(api.journals.listAll).toHaveBeenCalledTimes(1);
    // Public date_from remaps to the API's start_date.
    expect((api.journals.listAll as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ start_date: "2026-01-01" });
    expect(api.journals.listAllCached).not.toHaveBeenCalled();
  });

  it("list_journals uses the cached full walk when no server-side (date) filter is set", async () => {
    const { api, handler } = getCrudToolHarness("list_journals", {
      journals: {
        list: vi.fn(),
        listAll: vi.fn(),
        listAllCached: vi.fn().mockResolvedValue([]),
      },
    });

    await handler({ registered: true });

    expect(api.journals.listAllCached).toHaveBeenCalledTimes(1);
    expect(api.journals.listAll).not.toHaveBeenCalled();
  });
});

describe("hard-delete master data", () => {
  const annotationsOf = (options: unknown) =>
    (options as { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }).annotations;

  it("delete_client routes to api.clients.delete (DELETE /clients/{id}), is destructive, and audits DELETED", async () => {
    const { api, handler, options } = getCrudToolHarness("delete_client", {
      clients: { delete: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    const res = await handler({ id: 55 }) as { content: Array<{ text: string }> };

    expect(api.clients.delete).toHaveBeenCalledWith(55);
    expect(res.content[0]!.text).toBeTruthy();
    // Safety contract: a hard delete must stay annotated destructive (never silently downgraded to mutate).
    expect(annotationsOf(options)).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "delete_client", action: "DELETED", entity_type: "client", entity_id: 55,
    }));
  });

  it("delete_product routes to api.products.delete (DELETE /products/{id}), is destructive, and audits DELETED", async () => {
    const { api, handler, options } = getCrudToolHarness("delete_product", {
      products: { delete: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    await handler({ id: 88 });

    expect(api.products.delete).toHaveBeenCalledWith(88);
    expect(annotationsOf(options)).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "delete_product", action: "DELETED", entity_type: "product", entity_id: 88,
    }));
  });
});

describe("get_sale_invoice_xml", () => {
  it("downloads the system-generated e-invoice XML via getSystemXml", async () => {
    const { api, handler } = getCrudToolHarness("get_sale_invoice_xml", {
      saleInvoices: {
        getSystemXml: vi.fn().mockResolvedValue({ name: "invoice-42.xml", contents: "PGludm9pY2U+" }),
        getSystemPdf: vi.fn(),
      },
    });

    const res = await handler({ id: 42 }) as { content: Array<{ text: string }> };

    expect(api.saleInvoices.getSystemXml).toHaveBeenCalledWith(42);
    expect(api.saleInvoices.getSystemPdf).not.toHaveBeenCalled(); // distinct from the PDF download
    expect(res.content[0]!.text).toContain("invoice-42.xml");
    expect(res.content[0]!.text).toContain("PGludm9pY2U+");
  });
});

describe("structured JSON-compatible inputs", () => {
  it("update_client accepts an object instead of a JSON string", async () => {
    const { api, handler } = getCrudToolHarness("update_client", {
      clients: { update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }) },
    });

    const result = await handler({ id: 7, data: { email: "new@example.com" } }) as { content: Array<{ text: string }> };

    expect(api.clients.update).toHaveBeenCalledWith(7, { email: "new@example.com" });
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "updated",
      entity: "client",
      id: 7,
    });
  });

  it("create_journal accepts an array of postings instead of a JSON string", async () => {
    const { api, handler } = getCrudToolHarness("create_journal", {
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      journals: {
        create: vi.fn().mockResolvedValue({ code: 0, messages: [], created_object_id: 456 }),
      },
    });

    const result = await handler({
      effective_date: "2026-04-24",
      postings: [{ accounts_id: "4000", type: "D", amount: "12.50" }, { accounts_id: "4000", type: "C", amount: "12.50" }],
    }) as { content: Array<{ text: string }> };

    expect(api.journals.create).toHaveBeenCalledWith({
      effective_date: "2026-04-24",
      cl_currencies_id: "EUR",
      postings: [{ accounts_id: 4000, type: "D", amount: 12.5 }, { accounts_id: 4000, type: "C", amount: 12.5 }],
    });
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "created",
      entity: "journal",
      id: 456,
    });
  });

  it("create_journal refuses a title over 100 characters before calling the API", async () => {
    const { api, handler } = getCrudToolHarness("create_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue([]), getAccountDimensions: vi.fn().mockResolvedValue([]) },
      journals: { create: vi.fn() },
    });
    const result = await handler({
      title: "x".repeat(101),
      effective_date: "2026-04-24",
      postings: [{ accounts_id: 4000, type: "D", amount: 1 }, { accounts_id: 4000, type: "C", amount: 1 }],
    }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("at most 100");
    expect(api.journals.create).not.toHaveBeenCalled();
    expect(api.readonly.getAccounts).not.toHaveBeenCalled();
  });

  it("confirm_transaction accepts an array of distributions instead of a JSON string", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue({ id: 1, clients_id: 99 }),
        confirm: vi.fn().mockResolvedValue({ code: 0, messages: [] }),
      },
    });

    await handler({
      id: 1,
      distributions: [{ related_table: "sale_invoices", related_id: "321", amount: "12" }],
    });

    expect(api.transactions.confirm).toHaveBeenCalledWith(1, [
      { related_table: "sale_invoices", related_id: 321, amount: 12 },
    ]);
  });

  it("passes the CAMT review digest to registration but never to a client write", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { confirm: vi.fn().mockResolvedValue({ code: 0, messages: [] }) },
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 5120, is_valid: true }]) },
    });
    const distributions = [{ related_table: "accounts", related_id: 5120, amount: 25 }];
    const params = { id: 1, camt_review_digest: "a".repeat(64), distributions };
    for (const edit of [{ clients_id: 23 }, { reassign_client_to_invoice: true }, { distributions: undefined }]) {
      expect(await handler({ ...params, ...edit })).toMatchObject({ isError: true });
    }
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    await handler(params);
    expect(api.transactions.confirm).toHaveBeenCalledWith(1, distributions, expect.objectContaining({ camtReviewDigest: params.camt_review_digest }));
  });

  it.each([
    ["one registration journal", [{ id: 30208904, operation_type: "TRANSACTION", operations_id: 1, registered: true }], 30208904],
    ["none registered", [{ id: 30208904, operation_type: "TRANSACTION", operations_id: 1, registered: false }], undefined],
    ["two candidates", [1, 2].map(id => ({ id, operation_type: "TRANSACTION", operations_id: 1, registered: true })), undefined],
  ] as const)("I1: returns registration_journal_id for an account distribution — %s", async (_label, journals, expected) => {
    const listAll = vi.fn().mockResolvedValue(journals);
    const { handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue({ id: 1, status: "CONFIRMED", date: "2026-12-10" }),
        confirm: vi.fn().mockResolvedValue({ code: 0, messages: ["Outgoing payment has been confirmed."] }),
      },
      journals: { listAll },
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 5120, is_valid: true }]) },
    });
    const result = await handler({ id: 1, distributions: [{ related_table: "accounts", related_id: 5120, amount: 25 }] }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(listAll).toHaveBeenCalledWith({ start_date: "2026-12-10", end_date: "2026-12-10" });
    expect(parseToolPayload<Record<string, unknown>>(result.content[0]!.text).registration_journal_id).toBe(expected);
  });

  it("I1: a registration journal read-back that fails is a warning, not an error", async () => {
    const { handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue({ id: 1, status: "CONFIRMED", date: "2026-12-10" }),
        confirm: vi.fn().mockResolvedValue({ code: 0, messages: ["Outgoing payment has been confirmed."] }),
      },
      journals: { listAll: vi.fn().mockRejectedValue(new Error("upstream down")) },
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 5120, is_valid: true }]) },
    });
    const result = await handler({ id: 1, distributions: [{ related_table: "accounts", related_id: 5120, amount: 25 }] }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBeUndefined();
    const payload = parseToolPayload<Record<string, unknown>>(result.content[0]!.text);
    expect(payload.registration_journal_id).toBeUndefined();
    expect(JSON.stringify(payload.warnings)).toContain("registration journal id could not be read back");
  });

  it("confirm_transaction returns the equity refusal and passes the owner's acknowledgement (A2)", async () => {
    const refusal = { error: "Dividend exceeds retained earnings", category: "dividend_exceeds_retained_earnings" };
    const confirm = vi.fn().mockRejectedValueOnce(new ProtectedEquityDistributionError(refusal))
      .mockImplementationOnce(async (_id: number, _dist: unknown, options: { equityApproval?: { onAccepted?: (a: { warnings: string[]; exceptions: string[] }) => void } }) => {
        options.equityApproval?.onAccepted?.({ warnings: ["Dividend exceeds retained earnings by 84.81 EUR"], exceptions: ["dividend_exceeds_retained_earnings"] });
        return { code: 0, messages: [] };
      });
    const { handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get: vi.fn().mockResolvedValue({ id: 1, clients_id: 99 }), confirm },
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 2960, name_est: "Jaotamata kasum", account_type_est: "Omakapital", is_valid: true }]) },
    });
    const distributions = [{ related_table: "accounts", related_id: 2960, amount: 500 }];
    const held = await handler({ id: 1, distributions }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(held.isError).toBe(true);
    expect(held.content[0]!.text).toContain("dividend_exceeds_retained_earnings");
    const done = await handler({ id: 1, distributions, dividend_over_limit_acknowledged: true, equity_exception_handle: "h-1" }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(done.isError).toBeUndefined();
    expect(confirm).toHaveBeenLastCalledWith(1, distributions, expect.objectContaining({
      equityApproval: expect.objectContaining({ dividendOverLimitAcknowledged: true, exceptionHandle: "h-1" }),
    }));
    expect(done.content[0]!.text).toContain("84.81");
  });
});

describe("search_client", () => {
  it("returns a structured object envelope with count and raw results", async () => {
    const { handler } = getCrudToolHarness("search_client", {
      clients: {
        findByName: vi.fn().mockResolvedValue([{ id: 1, name: "Acme OÜ" }, { id: 2, name: "Acme Trading" }]),
      },
    });

    const result = await handler({ name: "Acme" }) as { content: Array<{ text: string }> };

    const payload = parseMcpResponse(result.content[0]!.text) as {
      ok: boolean; action: string; entity: string; message: string; count: number;
      raw: Array<{ id: number; name: string }>;
    };
    expect(payload).toMatchObject({
      ok: true,
      action: "searched",
      entity: "client",
      message: 'Found 2 client(s) matching "Acme".',
      count: 2,
    });
    // ids are structural and unchanged; the import-origin name is now sandboxed (D01)
    expect(payload.raw.map(r => r.id)).toEqual([1, 2]);
    expect(payload.raw[0]!.name).toContain("UNTRUSTED_OCR_START:");
    expect(payload.raw[0]!.name).toContain("Acme OÜ");
    expect(payload.raw[1]!.name).toContain("UNTRUSTED_OCR_START:");
    expect(payload.raw[1]!.name).toContain("Acme Trading");
  });

  it("returns count:0 and an empty array (still ok) when nothing matches", async () => {
    const { handler } = getCrudToolHarness("search_client", {
      clients: { findByName: vi.fn().mockResolvedValue([]) },
    });

    const result = await handler({ name: "Nonexistent" }) as { content: Array<{ text: string }> };

    expect(parseMcpResponse(result.content[0]!.text)).toEqual({
      ok: true,
      action: "searched",
      entity: "client",
      message: 'Found 0 client(s) matching "Nonexistent".',
      count: 0,
      raw: [],
    });
  });
});

describe("reactivate tools", () => {
  it("reactivate_client calls api.clients.restore and returns the reactivated envelope", async () => {
    const { api, handler } = getCrudToolHarness("reactivate_client", {
      clients: { restore: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    const result = await handler({ id: 12 }) as { content: Array<{ text: string }> };

    expect(api.clients.restore).toHaveBeenCalledWith(12);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "reactivated",
      entity: "client",
      id: 12,
    });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "reactivate_client", action: "REACTIVATED", entity_type: "client", entity_id: 12,
    }));
  });

  it("reactivate_product calls api.products.restore and returns the reactivated envelope", async () => {
    const { api, handler } = getCrudToolHarness("reactivate_product", {
      products: { restore: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    const result = await handler({ id: 34 }) as { content: Array<{ text: string }> };

    expect(api.products.restore).toHaveBeenCalledWith(34);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "reactivated",
      entity: "product",
      id: 34,
    });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "reactivate_product", action: "REACTIVATED", entity_type: "product", entity_id: 34,
    }));
  });
});

describe("deactivate tools", () => {
  it("deactivate_client logs DEACTIVATED (not DELETED)", async () => {
    const { api, handler } = getCrudToolHarness("deactivate_client", {
      clients: { deactivate: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    await handler({ id: 12 });

    expect(api.clients.deactivate).toHaveBeenCalledWith(12);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "deactivate_client", action: "DEACTIVATED", entity_type: "client", entity_id: 12,
    }));
  });

  it("deactivate_product logs DEACTIVATED (not DELETED)", async () => {
    const { api, handler } = getCrudToolHarness("deactivate_product", {
      products: { deactivate: vi.fn().mockResolvedValue({ code: 200, messages: [] }) },
    });

    await handler({ id: 34 });

    expect(api.products.deactivate).toHaveBeenCalledWith(34);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "deactivate_product", action: "DEACTIVATED", entity_type: "product", entity_id: 34,
    }));
  });
});

describe("find_client_by_code", () => {
  it("returns a structured not-found envelope instead of plain text", async () => {
    const { handler } = getCrudToolHarness("find_client_by_code", {
      clients: {
        findByCode: vi.fn().mockResolvedValue(null),
      },
    });

    const result = await handler({ code: "12345678" }) as { content: Array<{ text: string }> };

    expect(parseMcpResponse(result.content[0]!.text)).toEqual({
      ok: false,
      action: "found",
      entity: "client",
      found: false,
      message: "No client found for registry code 12345678.",
      raw: null,
    });
  });
});

describe("confirm_transaction", () => {
  it("rejects account distributions without related_id before mutating the transaction", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction");

    await expect(handler({
      id: 1,
      clients_id: 99,
      distributions: '[{"related_table":"accounts","amount":12}]',
    })).rejects.toThrow('field "related_id" must be a positive number');

    expect(api.transactions.get).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("returns dimension validation errors before setting temporary clients_id", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 1360, name_est: "Arveldused aruandvate isikutega", allows_dimensions: true, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([
          { id: 10, accounts_id: 1360, title_est: "Mari", is_deleted: false },
          { id: 11, accounts_id: 1360, title_est: "Jaan", is_deleted: false },
        ]),
      },
    });

    const result = await handler({
      id: 1,
      clients_id: 99,
      distributions: '[{"related_table":"accounts","related_id":1360,"amount":12}]',
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      error: "Account validation failed",
    });
    expect(api.transactions.get).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("delegates the invoice client selection without a preliminary PATCH if confirm fails", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn().mockResolvedValue({}),
        confirm: vi.fn().mockRejectedValue(new Error("confirm failed")),
      },
    });

    await expect(handler({
      id: 1,
      clients_id: 99,
      distributions: '[{"related_table":"sale_invoices","related_id":321,"amount":12}]',
    })).rejects.toThrow("confirm failed");

    expect(api.transactions.get).toHaveBeenCalledWith(1);
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).toHaveBeenCalledWith(1, [
      { related_table: "sale_invoices", related_id: 321, amount: 12 },
    ], { requestedInvoiceClient: { id: 99, baseline: expect.objectContaining({ clients_id: null }) }, reassignClientToInvoice: false });
  });

  it.each([
    {
      label: "definite HTTP rejection",
      confirmError: new HttpError("rejected", 409, "PATCH", "/transactions/1/register"),
      shouldClean: true,
    },
    {
      label: "structured indeterminate confirmation",
      confirmError: new MutationIndeterminateError({
        operation: "confirm",
        entity: "transaction",
        entityId: 1,
        businessKey: "transaction:1",
        affectedCaches: ["/transactions", "/journals"],
        cause: new HttpError("read lost", "network", "GET", "/transactions/1"),
        nextAction: "Freshly read transaction 1 before any retry.",
      }),
      shouldClean: false,
    },
  ])("H03 CRUD cleans a tool-set client only after proven rejection: $label", async ({ confirmError, shouldClean }) => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn().mockResolvedValue({}),
        confirm: vi.fn().mockRejectedValue(confirmError),
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });

    await expect(handler({
      id: 1,
      clients_id: 99,
      distributions: [{ related_table: "accounts", related_id: 4000, amount: 12 }],
    })).rejects.toBe(confirmError);

    expect(api.transactions.update).toHaveBeenNthCalledWith(1, 1, { clients_id: 99 });
    if (shouldClean) {
      expect(api.transactions.update).toHaveBeenCalledTimes(2);
      expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: null });
    } else {
      expect(api.transactions.update).toHaveBeenCalledTimes(1);
      expect(api.transactions.update).not.toHaveBeenCalledWith(1, { clients_id: null });
    }
  });

  it("reports a lost explicit-client rollback response without HTTP details as unknown", async () => {
    const cleanupError = new MutationIndeterminateError({
      operation: "update", entity: "transaction", entityId: 1, businessKey: "/transactions:1",
      affectedCaches: ["/transactions"], nextAction: "Verify.", cause: new Error("response interrupted"),
    });
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(cleanupError),
        confirm: vi.fn().mockRejectedValue(new HttpError("rejected", 409, "PATCH", "/transactions/1/register")),
        invalidateTransactionsAfterAmbiguousCleanup: vi.fn(),
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([{ id: 4000, allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });
    await expect(handler({ id: 1, clients_id: 99, distributions: [{ related_table: "accounts", related_id: 4000, amount: 12 }] }))
      .rejects.toMatchObject({ category: "mutation_indeterminate", operation: "rollback", rollback: "unknown", automatic_retry_forbidden: true });
    expect(api.transactions.update).toHaveBeenCalledTimes(2);
  });

  it("H03 CRUD exposes ambiguous explicit-client cleanup as rollback", async () => {
    const confirmError = new HttpError("rejected", 409, "PATCH", "/transactions/1/register");
    const cleanupError = new HttpError("cleanup lost", "network", "PATCH", "/transactions/1");
    const invalidateTransactionsAfterAmbiguousCleanup = vi.fn();
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(cleanupError),
        confirm: vi.fn().mockRejectedValue(confirmError),
        invalidateTransactionsAfterAmbiguousCleanup,
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });

    let outcome: unknown;
    try {
      await handler({
        id: 1,
        clients_id: 99,
        distributions: [{ related_table: "accounts", related_id: 4000, amount: 12 }],
      });
    } catch (error) {
      expect(invalidateTransactionsAfterAmbiguousCleanup).toHaveBeenCalledTimes(1);
      outcome = error;
    }

    expect(outcome).toBeInstanceOf(MutationIndeterminateError);
    expect(outcome).toMatchObject({
      category: "mutation_indeterminate",
      mutationMayHaveOccurred: true,
      operation: "rollback",
      entity: "transaction",
      entityId: 1,
      businessKey: "transaction:1",
      affectedCaches: ["/transactions"],
      cause: {
        name: "HttpError",
        message: "cleanup lost",
        status: "network",
        method: "PATCH",
        path: "/transactions/1",
      },
      nextAction: "Freshly read transaction 1; clients_id cleanup may or may not have committed.",
    });
    expect(api.transactions.update).toHaveBeenNthCalledWith(1, 1, { clients_id: 99 });
    expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: null });
  });

  it("H03 CRUD normalizes structured explicit-client cleanup ambiguity as rollback", async () => {
    const confirmError = new HttpError("rejected", 409, "PATCH", "/transactions/1/register");
    const cleanupError = new MutationIndeterminateError({
      operation: "update",
      entity: "transaction",
      entityId: 1,
      businessKey: "/transactions:1",
      affectedCaches: ["/transactions"],
      cause: new HttpError("cleanup lost", "network", "PATCH", "/transactions/1"),
      nextAction: "Intermediate M01 recovery.",
    });
    const invalidateTransactionsAfterAmbiguousCleanup = vi.fn();
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(cleanupError),
        confirm: vi.fn().mockRejectedValue(confirmError),
        invalidateTransactionsAfterAmbiguousCleanup,
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });

    const outcome = await handler({
      id: 1,
      clients_id: 99,
      distributions: [{ related_table: "accounts", related_id: 4000, amount: 12 }],
    }).catch(error => error);

    expect(outcome).toBeInstanceOf(MutationIndeterminateError);
    expect(outcome).toMatchObject({
      category: "mutation_indeterminate",
      mutationMayHaveOccurred: true,
      operation: "rollback",
      entity: "transaction",
      entityId: 1,
      businessKey: "transaction:1",
      affectedCaches: ["/transactions"],
      cause: {
        name: "HttpError",
        message: "cleanup lost",
        status: "network",
        method: "PATCH",
        path: "/transactions/1",
      },
      nextAction: "Freshly read transaction 1; clients_id cleanup may or may not have committed.",
    });
    expect(outcome).not.toBe(cleanupError);
    expect(api.transactions.update).toHaveBeenCalledTimes(2);
    expect(api.transactions.update).toHaveBeenNthCalledWith(1, 1, { clients_id: 99 });
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    // An accounts row always carries the equity approval (Fable A4).
    expect(api.transactions.confirm).toHaveBeenCalledWith(1, [
      { related_table: "accounts", related_id: 4000, amount: 12 },
    ], { expectedClientsId: 99, clientWriteBaseline: expect.objectContaining({ clients_id: null }), equityApproval: expect.any(Object) });
    expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: null });
    expect(invalidateTransactionsAfterAmbiguousCleanup).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "incomplete cause",
      cleanupError: Object.assign(new Error("incomplete cleanup ambiguity"), {
        category: "mutation_indeterminate" as const,
        mutationMayHaveOccurred: true as const,
        cause: {
          name: "HttpError",
          message: "cleanup lost",
          status: "network" as const,
          method: "TRACE",
          path: "/transactions/1",
        },
      }),
    },
    {
      label: "throwing cause getter",
      cleanupError: (() => {
        const error = Object.assign(new Error("getter-backed cleanup ambiguity"), {
          category: "mutation_indeterminate" as const,
          mutationMayHaveOccurred: true as const,
        });
        Object.defineProperty(error, "cause", {
          enumerable: false,
          get() {
            throw new Error("malicious cause getter");
          },
        });
        return error;
      })(),
    },
  ])("H03 CRUD preserves non-normalizable explicit-client cleanup: $label", async ({ cleanupError }) => {
    const confirmError = new HttpError("rejected", 409, "PATCH", "/transactions/1/register");
    const invalidateTransactionsAfterAmbiguousCleanup = vi.fn();
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: null }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 99 }),
        update: vi.fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(cleanupError),
        confirm: vi.fn().mockRejectedValue(confirmError),
        invalidateTransactionsAfterAmbiguousCleanup,
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([
          { id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true },
        ]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });

    const outcome = await handler({
      id: 1,
      clients_id: 99,
      distributions: [{ related_table: "accounts", related_id: 4000, amount: 12 }],
    }).catch(error => error);

    expect(outcome).toBe(cleanupError);
    expect(api.transactions.update).toHaveBeenCalledTimes(2);
    expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: null });
    expect(invalidateTransactionsAfterAmbiguousCleanup).not.toHaveBeenCalled();
  });
});

describe("C3 confirm_transaction explicit clients_id against an existing client", () => {
  const ACCOUNT_DIST = [{ related_table: "accounts", related_id: 4000, amount: 1000 }];
  const readonly = {
    getAccounts: vi.fn().mockResolvedValue([{ id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true }]),
    getAccountDimensions: vi.fn().mockResolvedValue([]),
  };
  beforeEach(() => vi.mocked(logAudit).mockClear());

  it("refuses a different clients_id without replace_client and writes nothing", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get: vi.fn().mockResolvedValue({ id: 1, clients_id: 17 }), update: vi.fn(), confirm: vi.fn() },
      readonly,
    });
    const result = await handler({ id: 1, clients_id: 42, distributions: ACCOUNT_DIST }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      category: "client_conflict", transaction_clients_id: 17, requested_clients_id: 42,
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("replaces the client with replace_client, verifies it and reports before/after", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: 17 })
      .mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 42 });
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get, update: vi.fn().mockResolvedValue({}), confirm: vi.fn().mockResolvedValue({ code: 200 }) },
      readonly,
    });
    const result = await handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    expect(api.transactions.update).toHaveBeenCalledTimes(1);
    expect(api.transactions.update).toHaveBeenCalledWith(1, { clients_id: 42 });
    expect(api.transactions.confirm).toHaveBeenCalledWith(1, ACCOUNT_DIST, {
      expectedClientsId: 42, clientWriteBaseline: expect.objectContaining({ clients_id: 17 }), equityApproval: expect.any(Object),
    });
    expect(api.transactions.withConfirmLock).toHaveBeenCalledWith(1, expect.any(Function));
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ clients_id_before: 17, clients_id_after: 42 });
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ clients_id_before: 17, clients_id_after: 42 }),
    }));
  });

  it("restores the previous client when the confirm fails after a replacement", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: 17 })
      .mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 42 });
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get, update: vi.fn().mockResolvedValue({}), confirm: vi.fn().mockRejectedValue(new HttpError("rejected", 409, "PATCH", "/transactions/1/register")) },
      readonly,
    });
    await expect(handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST })).rejects.toThrow();
    expect(api.transactions.update).toHaveBeenNthCalledWith(1, 1, { clients_id: 42 });
    expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: 17 });
  });

  it.each([null, 17])("does not undo a new edit after a failed confirmation (starting client %s)", async original => {
    const tx = { id: 1, status: "PROJECT", clients_id: original };
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn(async () => ({ ...tx })),
        update: vi.fn(async (_id, data) => Object.assign(tx, data)),
        confirm: vi.fn(async () => {
          tx.clients_id = 93;
          throw new HttpError("rejected", 409, "PATCH", "/transactions/1/register");
        }),
      },
      readonly,
    });
    const result = await handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST });
    expect(result).toMatchObject({ isError: true });
    expect(tx.clients_id).toBe(93);
    expect(api.transactions.update).toHaveBeenCalledTimes(1);
  });

  it("leaves a different readback client untouched after replacement", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get: vi.fn().mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: 17 }).mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 93 }), update: vi.fn().mockResolvedValue({}), confirm: vi.fn() },
      readonly,
    });
    const result = await handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(api.transactions.update).toHaveBeenCalledTimes(1);
  });

  it("does not write when the transaction already has the requested client", async () => {
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get: vi.fn().mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 42 }), update: vi.fn(), confirm: vi.fn().mockResolvedValue({ code: 200 }) },
      readonly,
    });
    const result = await handler({ id: 1, clients_id: 42, distributions: ACCOUNT_DIST }) as { isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
  });

  it("returns an equity refusal after a replacement, restores the previous client and registers nothing", async () => {
    const refusal = { error: "Dividend exceeds retained earnings", category: "dividend_exceeds_retained_earnings" };
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: 17 })
      .mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 42 });
    const confirm = vi.fn().mockRejectedValue(new ProtectedEquityDistributionError(refusal));
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get, update: vi.fn().mockResolvedValue({}), confirm },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([{ id: 2960, name_est: "Jaotamata kasum", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });
    const result = await handler({
      id: 1, clients_id: 42, replace_client: true,
      distributions: [{ related_table: "accounts", related_id: 2960, amount: 300 }],
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "dividend_exceeds_retained_earnings" });
    expect(api.transactions.update).toHaveBeenCalledTimes(2);
    expect(api.transactions.update).toHaveBeenNthCalledWith(1, 1, { clients_id: 42 });
    expect(api.transactions.update).toHaveBeenNthCalledWith(2, 1, { clients_id: 17 });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logAudit)).not.toHaveBeenCalled();
  });

  it("checks an invoice client mismatch without a preliminary client write", async () => {
    const mismatch = new LinkedInvoiceClientMismatchError({
      transactionId: 1, transactionClientsId: 42, invoiceTable: "sale_invoices", invoiceId: 77, invoiceClientsId: 99,
    });
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 1, status: "PROJECT", clients_id: 17 })
      .mockResolvedValue({ id: 1, status: "PROJECT", clients_id: 42 });
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: { get, update: vi.fn().mockResolvedValue({}), confirm: vi.fn().mockRejectedValue(mismatch) },
    });
    const result = await handler({
      id: 1, clients_id: 42, replace_client: true,
      distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }],
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "linked_invoice_client_mismatch" });
    expect(api.transactions.update).not.toHaveBeenCalled();
  });
});

describe("C3 replace_client under the transaction confirm lock (Astra full2 C1)", () => {
  beforeEach(() => { vi.mocked(logAudit).mockClear(); cache.invalidate(); });

  // Simulated RIK: one PROJECT row with client 17. Every request takes a timer tick,
  // a client PATCH on a CONFIRMED row is refused, and register records the live client.
  function simulatedRik(options?: { invoice?: "wrong_client" | "wrong_id" | "unavailable" | "void"; failRead?: number; refuseRegister?: boolean; concurrentClient?: number }) {
    const row = { id: 1, status: "PROJECT", clients_id: 17 as number | null, amount: 1000, date: "2026-06-12", cl_currencies_id: "EUR", description: "Payment" };
    const registeredWith: Array<number | null> = [];
    const tick = () => new Promise(resolve => setTimeout(resolve, 1));
    let reads = 0;
    const client = {
      cacheNamespace: "c1-test",
      connectionFingerprint: "c1-test",
      get: vi.fn(async (path: string) => {
        await tick();
        if (path === "/sale_invoices/77") {
          if (options?.invoice === "unavailable") throw new HttpError("unavailable", "network", "GET", path);
          return { id: options?.invoice === "wrong_id" ? 78 : 77, clients_id: options?.invoice === "wrong_client" ? 93 : 42,
            status: options?.invoice === "void" ? "VOID" : "CONFIRMED", payment_status: "", gross_price: 1000, cl_currencies_id: "EUR" };
        }
        if (++reads === options?.failRead) throw new HttpError("unavailable", "network", "GET", path);
        return { ...row };
      }),
      post: vi.fn(),
      delete: vi.fn(),
      patch: vi.fn(async (path: string, body: unknown) => {
        await tick();
        if (path === "/transactions/1/register") {
          if (row.status === "CONFIRMED" || options?.refuseRegister) throw new HttpError("already confirmed", 409, "PATCH", path);
          registeredWith.push(row.clients_id);
          row.status = "CONFIRMED";
          return { code: 200, messages: [] };
        }
        if (row.status === "CONFIRMED") throw new HttpError("confirmed row", 409, "PATCH", path);
        row.clients_id = options?.concurrentClient ?? (body as { clients_id: number | null }).clients_id;
        return { code: 200, messages: [] };
      }),
    } as unknown as HttpClient;
    const real = new TransactionsApi(client);
    const transactions = {
      get: (id: number) => real.get(id),
      update: (id: number, data: Parameters<TransactionsApi["update"]>[1]) => real.update(id, data),
      confirm: (...args: Parameters<TransactionsApi["confirm"]>) => real.confirm(...args),
      invalidateListCache: () => real.invalidateListCache(),
      withConfirmLock: <T>(id: number, run: () => Promise<T>) => real.withConfirmLock(id, run),
    };
    return { row, registeredWith, transactions };
  }
  const readonly = {
    getAccounts: vi.fn().mockResolvedValue([{ id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true }]),
    getAccountDimensions: vi.fn().mockResolvedValue([]),
  };
  const ACCOUNT_DIST = [{ related_table: "accounts", related_id: 4000, amount: 1000 }];

  it("reports the inferred client PATCH when a concurrent replacement prevents registration", async () => {
    const rik = simulatedRik({ concurrentClient: 93 });
    rik.row.clients_id = null;
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions });
    const res = await handler({ id: 1, distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }] }) as { content: Array<{ text: string }> };
    const refusal = parseToolPayload<Record<string, unknown>>(res.content[0]!.text);
    expect(refusal).toMatchObject({
      category: "transaction_material_drift", changed_fields: ["clients_id"], register_attempted: false,
      mutation_occurred: true, client_update: { from: null, to: 42, outcome: "updated" }, observed_status: "PROJECT",
    });
    expect(refusal).not.toHaveProperty("reassign_client_to_invoice");
    expect(rik.row.clients_id).toBe(93);
    expect(rik.registeredWith).toEqual([]);
  });

  it("leaves the client untouched on linked invoice client mismatch through TransactionsApi", async () => {
    const rik = simulatedRik({ invoice: "wrong_client" });
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions });
    const res = await handler({ id: 1, clients_id: 42, replace_client: true,
      distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }] }) as { content: Array<{ text: string }> };
    expect(parseToolPayload<Record<string, unknown>>(res.content[0]!.text)).toMatchObject({
      category: "linked_invoice_client_mismatch",
    });
    expect(rik.row.clients_id).toBe(17);
    expect(rik.registeredWith).toEqual([]);
  });

  it.each([{ invoice: "void" }, { invoice: "wrong_id" }, { invoice: "unavailable" }, { failRead: 2 }, { failRead: 3 }] as const)(
    "validates the invoice and transaction before replacing an explicit client %j", async options => {
      const rik = simulatedRik(options);
      const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions });
      const run = handler({ id: 1, clients_id: 42, replace_client: true,
        distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }] });
      const result = await run.catch((error: unknown) => error);
      if (!(result instanceof HttpError)) expect(result).toMatchObject({ isError: true });
      expect(rik.row.clients_id).toBe(17);
      expect(rik.registeredWith).toEqual([]);
    });

  it.each([{ failRead: 4 }] as const)(
    "keeps the explicit client write visible after failed verification %j", async options => {
      const rik = simulatedRik(options);
      const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions });
      const res = await handler({ id: 1, clients_id: 42, replace_client: true,
        distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }] }) as { content: Array<{ text: string }> };
      expect(parseToolPayload<Record<string, unknown>>(res.content[0]!.text)).toMatchObject({
        mutation_occurred: true, client_update: { from: 17, to: 42 }, register_attempted: false, automatic_retry_forbidden: true,
      });
      expect(rik.row.clients_id).toBe(42);
      expect(rik.registeredWith).toEqual([]);
    });

  it("rolls back the explicit client exactly once after registration rejection", async () => {
    const rik = simulatedRik({ refuseRegister: true });
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions });
    await expect(handler({ id: 1, clients_id: 42, replace_client: true,
      distributions: [{ related_table: "sale_invoices", related_id: 77, amount: 1000 }] })).rejects.toMatchObject({
      mutation_occurred: true, client_update: { from: 17, to: 42 }, register_attempted: true, rollback: "restored",
    });
    expect(rik.row.clients_id).toBe(17);
  });

  it("two overlapping replacements: one registers under its own client, the other is refused", async () => {
    const rik = simulatedRik();
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions, readonly });
    const outcomes = await Promise.allSettled([
      handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST }),
      handler({ id: 1, clients_id: 99, replace_client: true, distributions: ACCOUNT_DIST }),
    ]);
    expect(rik.registeredWith).toHaveLength(1);
    const ok = outcomes.filter((o): o is PromiseFulfilledResult<unknown> =>
      o.status === "fulfilled" && (o.value as { isError?: boolean }).isError !== true);
    expect(ok).toHaveLength(1);
    const response = parseMcpResponse((ok[0]!.value as { content: Array<{ text: string }> }).content[0]!.text) as { clients_id_after?: number };
    expect(response.clients_id_after).toBe(rik.registeredWith[0]);
    const audits = vi.mocked(logAudit).mock.calls.map(([entry]) => entry as { details?: { clients_id_after?: number } });
    expect(audits.filter(a => a.details?.clients_id_after !== undefined).map(a => a.details!.clients_id_after)).toEqual([rik.registeredWith[0]]);
    // The registered client is never changed afterwards.
    expect(rik.row.clients_id).toBe(rik.registeredWith[0]);
  });

  it("binds a matching explicit client even without a replacement", async () => {
    const rik = simulatedRik();
    rik.row.clients_id = 42;
    const realConfirm = rik.transactions.confirm;
    rik.transactions.confirm = async (...args) => { rik.row.clients_id = 77; return realConfirm(...args); };
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions, readonly });
    expect(await handler({ id: 1, clients_id: 42, distributions: ACCOUNT_DIST })).toMatchObject({ isError: true });
    expect(rik.registeredWith).toEqual([]);
    expect(rik.row.clients_id).toBe(77);
  });

  it("refuses conflicting client instructions before a blank row can be changed", async () => {
    const rik = simulatedRik();
    rik.row.clients_id = null;
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions, readonly });
    expect(await handler({ id: 1, clients_id: 42, reassign_client_to_invoice: true, distributions: ACCOUNT_DIST }))
      .toMatchObject({ isError: true });
    expect(rik.registeredWith).toEqual([]);
    expect(rik.row.clients_id).toBeNull();
  });

  it("binds the whole row across replacement and the confirm API call", async () => {
    const rik = simulatedRik();
    const realConfirm = rik.transactions.confirm;
    rik.transactions.confirm = async (...args) => { rik.row.date = "2026-06-13"; return realConfirm(...args); };
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions, readonly });
    const result = await handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST });
    expect(result).toMatchObject({ isError: true });
    expect(rik.registeredWith).toEqual([]);
    expect(rik.row.clients_id).toBe(42);
  });

  it("refuses with client_conflict and confirms nothing when the client changes before register", async () => {
    const rik = simulatedRik();
    // Another writer sets client 99 right after the replacement was read back.
    const realConfirm = rik.transactions.confirm;
    rik.transactions.confirm = async (...args) => { rik.row.clients_id = 99; return realConfirm(...args); };
    const { handler } = getCrudToolHarness("confirm_transaction", { transactions: rik.transactions, readonly });
    const result = await handler({ id: 1, clients_id: 42, replace_client: true, distributions: ACCOUNT_DIST }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "client_conflict" });
    expect(rik.registeredWith).toEqual([]);
    expect(rik.row.status).toBe("PROJECT");
  });
});

describe("update_transaction", () => {
  it("rejects non-metadata fields", async () => {
    const { api, handler } = getCrudToolHarness("update_transaction");

    const result = await handler({
      id: 1,
      data: '{"bank_ref_number":"RF123","amount":99.5}',
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      error: "Transaction metadata validation failed",
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("rejects non-string metadata values", async () => {
    const { api, handler } = getCrudToolHarness("update_transaction");

    const result = await handler({
      id: 1,
      data: '{"bank_ref_number":123}',
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      error: "Transaction metadata validation failed",
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("refuses bank_ref_number: it is read-only upstream, so it is never reported as updated", async () => {
    const { api, handler } = getCrudToolHarness("update_transaction");

    const result = await handler({
      id: 1,
      data: '{"bank_ref_number":"RF123","description":"x"}',
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    const payload = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(payload.error).toBe("Transaction metadata validation failed");
    expect(payload.details.join(" ")).toContain("read-only");
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("refuses bank_account_no: readOnly in the spec, a PATCH answers 200 with a null readback (live 2026-12-15)", async () => {
    const { api, handler } = getCrudToolHarness("update_transaction");

    const result = await handler({
      id: 1,
      data: '{"bank_account_no":"EE382200221020145685","description":"x"}',
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    const payload = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(payload.error).toBe("Transaction metadata validation failed");
    expect(payload.details.join(" ")).toMatch(/"bank_account_no" is read-only/);
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("allows safe metadata enrichment fields", async () => {
    const { api, handler } = getCrudToolHarness("update_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue({ id: 1, description: "old" }),
        update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }),
      },
    });

    const result = await handler({
      id: 1,
      data: '{"bank_account_name":"Payer OÜ","description":"CAMT import metadata"}',
    }) as { content: Array<{ text: string }> };

    expect(api.transactions.update).toHaveBeenCalledWith(1, {
      bank_account_name: "Payer OÜ",
      description: "CAMT import metadata",
    });
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "updated",
      entity: "transaction",
      id: 1,
      raw: { code: 1, messages: ["ok"] },
    });
  });
});

describe("send_sale_invoice delivery body", () => {
  it("sends both channel flags, the unselected one false, and refuses a send with no channel before any request", async () => {
    const sendEinvoice = vi.fn().mockResolvedValue({ code: 0, messages: [] });
    const { handler } = getCrudToolHarness("send_sale_invoice", { saleInvoices: { sendEinvoice } });
    await handler({ id: 5, send_einvoice: true });
    expect(sendEinvoice).toHaveBeenCalledWith(5, { send_einvoice: true, send_email: false });

    for (const args of [{ id: 5 }, { id: 5, send_einvoice: false, send_email: false }]) {
      const result = await handler(args) as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "delivery_channel_required" });
    }
    expect(sendEinvoice).toHaveBeenCalledTimes(1);
  });
});

describe("update_* allowlists", () => {
  it("update_client rejects is_active without mutating", async () => {
    const { api, handler } = getCrudToolHarness("update_client");
    const result = await handler({ id: 7, data: '{"is_active":false}' }) as { content: Array<{ text: string }> };
    expect(api.clients.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.error).toBe("Invalid update fields");
    expect(body.details[0]).toMatch(/"is_active".*update_client/);
  });

  it("update_product rejects deactivated_date without mutating", async () => {
    const { api, handler } = getCrudToolHarness("update_product");
    const result = await handler({ id: 7, data: '{"deactivated_date":"2026-01-01"}' }) as { content: Array<{ text: string }> };
    expect(api.products.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.error).toBe("Invalid update fields");
  });

  it("update_journal rejects status without mutating", async () => {
    const { api, handler } = getCrudToolHarness("update_journal");
    const result = await handler({ id: 7, data: '{"status":"CONFIRMED"}' }) as { content: Array<{ text: string }> };
    expect(api.journals.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/"status".*confirm_journal/);
  });

  it("update_sale_invoice rejects registered without mutating", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice");
    const result = await handler({ id: 7, data: '{"registered":true}' }) as { content: Array<{ text: string }> };
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/"registered".*confirm_sale_invoice/);
  });

  it("update_client with empty object reports 'provide at least one field'", async () => {
    const { api, handler } = getCrudToolHarness("update_client");
    const result = await handler({ id: 7, data: "{}" }) as { content: Array<{ text: string }> };
    expect(api.clients.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/at least one field/);
  });

  it("#17 update_client names a sent field the client reads back without", async () => {
    const { handler } = getCrudToolHarness("update_client", {
      clients: {
        update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }),
        get: vi.fn().mockResolvedValue({ id: 7, name: "Näidis OÜ ", email: "new@example.com", is_related_party: false, related_party: null }),
      },
    });
    const result = await handler({ id: 7, data: { name: "Näidis OÜ", email: "new@example.com", is_related_party: true } }) as { content: Array<{ text: string }> };
    const payload = parseToolPayload<UpdateClientPayload>(result.content[0]!.text);
    expect(payload.action).toBe("updated_with_ignored_fields");
    expect(payload.ignored_fields).toEqual([{ field: "is_related_party", sent: true, read_back: false }]);
    expect(payload.warnings?.[0]).toContain("is_related_party");
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ ignored_fields: [{ field: "is_related_party", sent: true, read_back: false }] }),
    }));
  });

  it("#17 update_client keeps its response when every sent field reads back", async () => {
    const { handler } = getCrudToolHarness("update_client", {
      clients: {
        update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }),
        get: vi.fn().mockResolvedValue({ id: 7, email: "new@example.com", related_party: null }),
      },
    });
    const result = await handler({ id: 7, data: { email: " new@example.com", related_party: null } }) as { content: Array<{ text: string }> };
    const payload = parseToolPayload<UpdateClientPayload>(result.content[0]!.text);
    expect(payload).toEqual({ ok: true, action: "updated", entity: "client", id: 7, message: "Updated client 7.", raw: { code: 1, messages: ["ok"] } });
  });

  it("#17 update_client reports a failed readback without failing the update", async () => {
    const { handler } = getCrudToolHarness("update_client", {
      clients: {
        update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }),
        get: vi.fn().mockRejectedValue(new Error("network")),
      },
    });
    const result = await handler({ id: 7, data: { email: "new@example.com" } }) as { content: Array<{ text: string }> };
    const payload = parseToolPayload<UpdateClientPayload>(result.content[0]!.text);
    expect(payload).toMatchObject({ ok: true, action: "updated", readback_unavailable: true });
    expect(payload.ignored_fields).toBeUndefined();
  });

  it("update_client passes through an allowed field", async () => {
    const { api, handler } = getCrudToolHarness("update_client", {
      clients: { update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }) },
    });
    await handler({ id: 7, data: '{"email":"new@example.com"}' });
    expect(api.clients.update).toHaveBeenCalledWith(7, { email: "new@example.com" });
  });
});

describe("update_* post-confirmation audit lock", () => {
  it("update_journal rejects effective_date on a registered journal", async () => {
    const { api, handler } = getCrudToolHarness("update_journal", {
      journals: {
        get: vi.fn().mockResolvedValue({ id: 7, registered: true }),
        update: vi.fn(),
      },
    });
    const result = await handler({ id: 7, data: '{"effective_date":"2026-05-01"}' }) as { content: Array<{ text: string }> };
    expect(api.journals.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/"effective_date".*CONFIRMED journal.*invalidate_journal/);
  });

  it("update_sale_invoice rejects create_date on a CONFIRMED invoice", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" }),
        update: vi.fn(),
      },
    });
    const result = await handler({ id: 7, data: '{"create_date":"2026-05-01"}' }) as { content: Array<{ text: string }> };
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/"create_date".*CONFIRMED sale_invoice.*invalidate_sale_invoice/);
  });

  it("update_sale_invoice allows create_date on a PROJECT invoice", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }),
        update: vi.fn().mockResolvedValue({ code: 1, messages: ["ok"] }),
      },
    });
    await handler({ id: 7, data: '{"create_date":"2026-05-01"}' });
    expect(api.saleInvoices.update).toHaveBeenCalledWith(7, { create_date: "2026-05-01" });
  });

  it("update_purchase_invoice rejects journal_date on a CONFIRMED invoice", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" }),
        update: vi.fn(),
      },
    });
    const result = await handler({ id: 7, data: '{"journal_date":"2026-05-01"}' }) as { content: Array<{ text: string }> };
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
    const body = parseMcpResponse(result.content[0]!.text) as { error: string; details: string[] };
    expect(body.details[0]).toMatch(/"journal_date".*CONFIRMED purchase_invoice.*invalidate_purchase_invoice/);
  });

  it("checks a partial base-currency edit against the other freshly read draft totals", async () => {
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { update, get: vi.fn().mockResolvedValue({
        id: 7, status: "PROJECT", cl_currencies_id: "USD", base_net_price: 80,
        base_vat_price: 19.20, base_gross_price: 99.20, items: [],
      }) },
    });
    await handler({ id: 7, data: { base_vat_price: 40 } });
    expect(update).not.toHaveBeenCalled();
    await handler({ id: 7, data: { base_net_price: 79.99, base_vat_price: 19.21 } });
    expect(update).toHaveBeenCalledOnce();
  });

  it.each([
    ["folded EUR", "EUR", 0, 124, 124, true],
    ["wrong EUR mirrors", "EUR", 24, 124, 125, false],
    ["wrong FX sign", "USD", 24, 124, -100, false],
    ["wrong FX split", "USD", 24, 124, 100, false],
    ["numeric readback", "USD", 24, 124, 99.2, true],
  ] as const)("checks stored base mirrors and signs on partial updates (%s)", async (_name, currency, vat, gross, baseGross, accepted) => {
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: { ...purchaseUpdateReadonly(), getVatInfo: vi.fn().mockResolvedValue({ vat_number: vat ? "EE123456789" : null }) },
      purchaseInvoices: { update, get: vi.fn().mockResolvedValue({
        id: 7, status: "PROJECT", cl_currencies_id: currency, net_price: 100, vat_price: vat, gross_price: gross,
        currency_rate: currency === "EUR" ? 1 : 1.25,
        base_net_price: currency === "EUR" ? 100 : baseGross < 0 ? -80 : "80.00",
        base_vat_price: currency === "EUR" ? baseGross === 125 ? 25 : vat : baseGross < 0 ? -20 : baseGross === 100 ? "20.00" : "19.20",
        items: [{ custom_title: "A", total_net_price: 100, vat_rate_dropdown: vat ? "24" : "-", vat_amount: 24,
          project_no_vat_gross_price: 124 }],
      }) },
    });
    await handler({ id: 7, data: { base_gross_price: baseGross } });
    expect(update).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });

  it.each([
    ["USD", { cl_currencies_id: "EUR", currency_rate: 1 }, false],
    ["USD", { cl_currencies_id: "EUR", currency_rate: 1, base_net_price: 100, base_vat_price: 24, base_gross_price: 124 }, true],
    ["EUR", { vat_price: 20, gross_price: 120 }, false],
    ["USD", { gross_price: -124 }, false],
  ] as const)("rechecks stored header bases after a nominal edit (%s, %j)", async (currency, data, accepted) => {
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { update, get: vi.fn().mockResolvedValue({
        id: 7, status: "PROJECT", cl_currencies_id: currency, net_price: 100, vat_price: 24, gross_price: 124,
        base_net_price: currency === "EUR" ? 100 : 80, base_vat_price: currency === "EUR" ? 24 : 19.2,
        base_gross_price: currency === "EUR" ? 124 : 99.2,
        items: [{ custom_title: "A", total_net_price: 100, vat_rate_dropdown: "24", vat_amount: 24 }],
      }) },
    });
    const response = await handler({ id: 7, data });
    expect(update).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) expect(JSON.stringify(response)).toContain("purchase_totals_mismatch");
  });

  it("update_purchase_invoice re-sends existing items when the caller omits them (PATCH requires items)", async () => {
    const existingItems = [{ custom_title: "Item A", total_net_price: 100 }];
    const updateMock = vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items: existingItems }),
        update: updateMock,
      },
    });

    await handler({ id: 7, data: '{"notes":"updated note"}' });

    expect(updateMock).toHaveBeenCalledTimes(1);
    const patch = updateMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch.notes).toBe("updated note");
    expect(patch.items).toEqual(existingItems.map(item => ({ ...item, cl_fringe_benefits_id: 1, amount: 1 })));
  });

  it("update_purchase_invoice refuses a header-only update that would re-send a reverse charge for a non-VAT company", async () => {
    const update = vi.fn();
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: { ...purchaseUpdateReadonly(), getVatInfo: vi.fn().mockResolvedValue({ vat_number: null }) },
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", vat_price: 0, items: [{ id: 1, custom_title: "Cloud", total_net_price: 100, vat_rate_dropdown: "24", reversed_vat_id: 1 }] }),
        update,
      },
    });
    const result = await handler({ id: 7, data: { notes: "header only" } }) as { content: Array<{ text: string }> };
    expect(update).not.toHaveBeenCalled();
    expect(result.content[0]!.text).toContain("reverse_charge_update_refused");
  });

  it("update_purchase_invoice refuses charged header VAT on a reverse-charge draft (full company), header-only", async () => {
    const update = vi.fn();
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", vat_price: 0, gross_price: 100, items: [{ id: 1, custom_title: "Cloud", total_net_price: 100, vat_rate_dropdown: "24", vat_amount: 24, reversed_vat_id: 1 }] }),
        update,
      },
    });
    const refused = await handler({ id: 7, data: { vat_price: 24, gross_price: 124 } }) as { content: Array<{ text: string }> };
    expect(update).not.toHaveBeenCalled();
    expect(refused.content[0]!.text).toContain("reverse_charge_update_refused");
    await handler({ id: 7, data: { notes: "header only" } });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["all reversed", ["reverse"], 0.01, false],
    ["reverse last", ["ordinary", "reverse"], 23.99, false],
    ["two cents for one charged row", ["reverse", "ordinary"], 24.02, false],
    ["residue already on line", ["reverse", "adjusted"], 23.98, false],
    ["malformed stored VAT", ["reverse", "malformed"], 24, false],
    ["ordinary last", ["reverse", "ordinary"], 23.99, true],
    ["decimal strings", ["reverse", "strings"], 24, true],
  ] as const)("checks the charged-row residue on partial updates (%s)", async (_label, kinds, vat_price, accepted) => {
    const items = kinds.map((kind, index) => ({
      id: index + 1, custom_title: kind, vat_rate_dropdown: "24",
      total_net_price: kind === "strings" ? "100.00" : 100,
      vat_amount: kind === "strings" ? "24.00" : kind === "adjusted" ? 23.99 : kind === "malformed" ? "24x" : 24,
      ...(kind === "reverse" ? { reversed_vat_id: 1 } : {}),
    }));
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items }), update },
    });
    const response = await handler({ id: 7, data: { vat_price } });
    expect(update).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) expect(JSON.stringify(response)).toContain("reverse_charge_update_refused");
    if (accepted) expect(update.mock.calls[0]![1].items).toMatchObject(items);
  });

  it("update_purchase_invoice predicts the VAT of a caller-edited row instead of trusting its copied vat_amount", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const stored = [
      { id: 1, custom_title: "Ordinary", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 100, vat_rate_dropdown: "24", vat_amount: 24 },
      { id: 2, custom_title: "Reverse", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 50, vat_rate_dropdown: "24", vat_amount: 12, reversed_vat_id: 1 },
    ];
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", vat_price: 24, gross_price: 174, items: stored }), update },
    });
    // The ordinary row's net doubles; its copied vat_amount (24) is stale, the header VAT 48 is right.
    await handler({ id: 7, data: { vat_price: 48, gross_price: 298, items: [{ ...stored[0], total_net_price: 200 }, stored[1]] } });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("update_purchase_invoice treats a quantity edit as a changed row when the net comes from unit price × quantity", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const stored = [
      { id: 1, custom_title: "Ordinary", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, unit_net_price: 100, amount: 1, vat_rate_dropdown: "24", vat_amount: 24 },
      { id: 2, custom_title: "Reverse", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 50, vat_rate_dropdown: "24", vat_amount: 12, reversed_vat_id: 1 },
    ];
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", vat_price: 24, gross_price: 174, items: stored }), update },
    });
    // The ordinary row's quantity doubles (no total_net_price): its copied vat_amount (24) is stale, the header VAT 48 is right.
    await handler({ id: 7, data: { vat_price: 48, gross_price: 298, items: [{ ...stored[0], amount: 2 }, stored[1]] } });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("update_purchase_invoice keeps an unchanged unit price × quantity row's stored VAT on a half-cent tie (0.15 × 1.5 = 0.23)", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const stored = [
      { id: 1, custom_title: "Ordinary", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 0.23, vat_rate_dropdown: "24", vat_amount: 0.06 },
      { id: 2, custom_title: "Reverse", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 50, vat_rate_dropdown: "24", vat_amount: 12, reversed_vat_id: 1 },
    ];
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", vat_price: 0.06, gross_price: 50.29, items: stored }), update },
    });
    // The caller re-sends row 1 as unit price × quantity: the same 0.23 net, so its stored VAT 0.06 counts and
    // equals the header VAT 0.06 (a float 0.22 net would predict 0.05 and refuse).
    const { total_net_price: _net, ...asUnit } = stored[0]!;
    await handler({ id: 7, data: { items: [{ ...asUnit, unit_net_price: 0.15, amount: 1.5 }, stored[1]] } });
    expect(update).toHaveBeenCalledTimes(1);
  });

  // GitHub #62: create_purchase_invoice defaults cl_fringe_benefits_id (NOT NULL
  // in the API) but update did not, so the create payload 500'd on update.
  it("checks re-sent row base amounts in the new currency on a header-only update", async () => {
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { update, get: vi.fn().mockResolvedValue({
        id: 7, status: "PROJECT", cl_currencies_id: "USD",
        items: [{ custom_title: "Line", total_net_price: 100, base_total_net_price: 80 }],
      }) },
    });
    await handler({ id: 7, data: { cl_currencies_id: "EUR", currency_rate: 1 } });
    expect(update).not.toHaveBeenCalled();
    await handler({ id: 7, data: { notes: "USD settlement" } });
    expect(update).toHaveBeenCalledOnce();
  });

  it("verifies the supplied row base amount against the line net before updating a purchase draft", async () => {
    const update = vi.fn().mockResolvedValue({ id: 7 });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: { update, get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items: [] }) },
    });
    const row = { custom_title: "Line", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 90 };
    await handler({ id: 7, data: { items: [{ ...row, base_total_net_price: 80 }] } });
    expect(update).not.toHaveBeenCalled();
    await handler({ id: 7, data: { items: [{ ...row, base_total_net_price: 90 }] } });
    expect(update).toHaveBeenCalledOnce();
  });

  it("update_purchase_invoice defaults cl_fringe_benefits_id/amount on caller items like create does", async () => {
    const updateMock = vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items: [] }),
        update: updateMock,
      },
    });

    await handler({
      id: 7,
      data: {
        custom_title: "edited",
        items: [
          { custom_title: "Defaults", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 90 },
          { custom_title: "Explicit", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 10, cl_fringe_benefits_id: 2, amount: 3 },
        ],
      },
    });

    const patch = updateMock.mock.calls[0]![1] as { items: Array<Record<string, unknown>> };
    expect(patch.items[0]).toMatchObject({ cl_fringe_benefits_id: 1, amount: 1, total_net_price: 90 });
    expect(patch.items[1]).toMatchObject({ cl_fringe_benefits_id: 2, amount: 3 });
  });

  it("update_purchase_invoice preserves a nondefault fringe classifier on a header-only PATCH", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const existingItems = [{ id: 11, custom_title: "Benefit", amount: 1, total_net_price: 100, cl_fringe_benefits_id: 7 }];
    const { handler } = getCrudToolHarness("update_purchase_invoice", { purchaseInvoices: {
      get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items: existingItems }), update,
    } });
    await handler({ id: 7, data: { notes: "header only" } });
    expect(update).toHaveBeenCalledWith(7, expect.objectContaining({ notes: "header only", items: existingItems }));
  });

  it("update_purchase_invoice fills cl_fringe_benefits_id on re-sent items the API GET returned without it", async () => {
    const updateMock = vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({
          id: 7,
          status: "PROJECT",
          items: [
            { id: 1, custom_title: "Absent", total_net_price: 100, amount: 2 },
            { id: 2, custom_title: "Null", total_net_price: 5, amount: 1, cl_fringe_benefits_id: null },
          ],
        }),
        update: updateMock,
      },
    });

    await handler({ id: 7, data: '{"notes":"header only"}' });

    const patch = updateMock.mock.calls[0]![1] as { items: Array<Record<string, unknown>> };
    expect(patch.items).toEqual([
      { id: 1, custom_title: "Absent", total_net_price: 100, amount: 2, cl_fringe_benefits_id: 1 },
      { id: 2, custom_title: "Null", total_net_price: 5, amount: 1, cl_fringe_benefits_id: 1 },
    ]);
  });
});

describe("H04 confirmed accounting record update boundaries", () => {
  it.each([
    { entity: "journal" as const, field: "postings", value: [{ accounts_id: 4000, type: "D", amount: 10 }] },
    { entity: "journal" as const, field: "effective_date", value: "2026-07-15" },
    { entity: "journal" as const, field: "document_number", value: "DOC-7" },
    { entity: "journal" as const, field: "clients_id", value: 17 },
    { entity: "journal" as const, field: "is_deleted", value: true },
    { entity: "journal" as const, field: "registered", value: true },
    { entity: "journal" as const, field: "status", value: "CONFIRMED" },
    { entity: "purchase_invoice" as const, field: "items", value: [{ custom_title: "Hosting", total_net_price: 10 }] },
    { entity: "purchase_invoice" as const, field: "gross_price", value: 12.2 },
    { entity: "purchase_invoice" as const, field: "clients_id", value: 17 },
    { entity: "purchase_invoice" as const, field: "liability_accounts_id", value: 2310 },
    { entity: "purchase_invoice" as const, field: "is_deleted", value: true },
    { entity: "purchase_invoice" as const, field: "status", value: "CONFIRMED" },
    { entity: "purchase_invoice" as const, field: "registered", value: true },
    { entity: "purchase_invoice" as const, field: "payment_status", value: "PAID" },
    { entity: "sale_invoice" as const, field: "items", value: [{ products_id: 1, custom_title: "Service", amount: 1 }] },
    { entity: "sale_invoice" as const, field: "gross_price", value: 122 },
    { entity: "sale_invoice" as const, field: "clients_id", value: 17 },
    { entity: "sale_invoice" as const, field: "receivable_accounts_id", value: 1300 },
    { entity: "sale_invoice" as const, field: "is_deleted", value: true },
    { entity: "sale_invoice" as const, field: "status", value: "CONFIRMED" },
    { entity: "sale_invoice" as const, field: "registered", value: true },
    { entity: "sale_invoice" as const, field: "payment_status", value: "PAID" },
  ])("H04 validator rejects $entity field $field on confirmed records", ({ entity, field, value }) => {
    const errors = validateUpdateFields({ [field]: value }, entity, { isConfirmed: true });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`\"${field}\"`);
    expect(errors[0]).toContain(`invalidate_${entity}`);
  });

  it.each([
    { entity: "journal" as const, field: "title", value: "Corrected description" },
    { entity: "purchase_invoice" as const, field: "notes", value: "Internal note" },
    { entity: "sale_invoice" as const, field: "notes", value: "Internal note" },
    { entity: "sale_invoice" as const, field: "invoice_info", value: "Shown on invoice" },
    { entity: "sale_invoice" as const, field: "payment_description", value: "Use reference number" },
    { entity: "sale_invoice" as const, field: "additional_info_content", value: "Additional terms" },
  ])("H04 validator allows confirmed metadata $entity field $field", ({ entity, field, value }) => {
    expect(validateUpdateFields({ [field]: value }, entity, { isConfirmed: true })).toEqual([]);
  });

  it("H04 confirmed journal rejects postings with classified recovery guidance and no update", async () => {
    const { api, handler } = getCrudToolHarness("update_journal", {
      journals: { get: vi.fn().mockResolvedValue({ id: 7, registered: true }) },
    });

    const result = await handler({
      id: 7,
      data: { postings: [{ accounts_id: 4000, type: "D", amount: 10 }] },
    }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(api.journals.update).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      error: "Confirmed journal update contains ledger-bearing fields",
      category: "confirmed_record_immutable",
      next_action: "invalidate_journal, fetch the draft, update it, then explicitly re-confirm",
    });
    expect(body.details).toEqual([expect.stringContaining("invalidate_journal")]);
  });

  it("H04 confirmed purchase invoice rejects caller items unchanged before transport completion", async () => {
    const callerItems = [{ custom_title: "Replacement line", total_net_price: 50 }];
    const originalItems = callerItems.map(item => ({ ...item }));
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({
          id: 7,
          status: "CONFIRMED",
          items: [{ custom_title: "Current line", total_net_price: 10 }],
        }),
      },
    });

    const result = await handler({ id: 7, data: { items: callerItems } }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(callerItems).toEqual(originalItems);
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      error: "Confirmed purchase_invoice update contains ledger-bearing fields",
      category: "confirmed_record_immutable",
      next_action: "invalidate_purchase_invoice, fetch the draft, update it, then explicitly re-confirm",
    });
    expect(body.details).toEqual([expect.stringContaining("invalidate_purchase_invoice")]);
  });

  it("H04 confirmed sale invoice rejects items with classified recovery guidance and no update", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" }) },
    });

    const result = await handler({
      id: 7,
      data: { items: [{ products_id: 1, custom_title: "Service", amount: 1 }] },
    }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(api.saleInvoices.update).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      error: "Confirmed sale_invoice update contains ledger-bearing fields",
      category: "confirmed_record_immutable",
      next_action: "invalidate_sale_invoice, fetch the draft, update it, then explicitly re-confirm",
    });
    expect(body.details).toEqual([expect.stringContaining("invalidate_sale_invoice")]);
  });

  it("H04 confirmed journal forwards title metadata exactly", async () => {
    const { api, handler } = getCrudToolHarness("update_journal", {
      journals: {
        get: vi.fn().mockResolvedValue({ id: 7, registered: true }),
        update: vi.fn().mockResolvedValue({ id: 7, registered: true }),
      },
    });

    await handler({ id: 7, data: { title: "Corrected description" } });

    expect(api.journals.update).toHaveBeenCalledWith(7, { title: "Corrected description" });
  });

  it("H04 confirmed purchase notes clone the current item array and every item object", async () => {
    const currentItems = [
      { custom_title: "Hosting", total_net_price: 10, amount: 1, cl_fringe_benefits_id: 1 },
      { custom_title: "Support", total_net_price: 20, amount: 1, cl_fringe_benefits_id: 1 },
    ];
    const update = vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" });
    const { handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED", items: currentItems }),
        update,
      },
    });

    await handler({ id: 7, data: { notes: "Internal note" } });

    expect(update).toHaveBeenCalledTimes(1);
    const patch = update.mock.calls[0]![1] as { notes: string; items: Array<Record<string, unknown>> };
    expect(patch).toEqual({ notes: "Internal note", items: currentItems });
    expect(patch.items).not.toBe(currentItems);
    patch.items.forEach((item, index) => expect(item).not.toBe(currentItems[index]));
  });

  it("H04 confirmed sale invoice forwards the complete allowed metadata patch", async () => {
    const patch = {
      notes: "Internal note",
      invoice_info: "Shown on invoice",
      payment_description: "Use reference number",
      additional_info_content: "Additional terms",
    };
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" }),
        update: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED" }),
      },
    });

    await handler({ id: 7, data: patch });

    expect(api.saleInvoices.update).toHaveBeenCalledWith(7, patch);
  });

  it("H04 draft journal blocked registered field retains Invalid update fields", async () => {
    const { api, handler } = getCrudToolHarness("update_journal", {
      journals: { get: vi.fn().mockResolvedValue({ id: 7, registered: false }) },
    });

    const result = await handler({ id: 7, data: { registered: true } }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(api.journals.update).not.toHaveBeenCalled();
    expect(body.error).toBe("Invalid update fields");
    expect(body).not.toHaveProperty("category", "confirmed_record_immutable");
  });

  it("H04 draft purchase invoice blocked payment status retains Invalid update fields", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }) },
    });

    const result = await handler({ id: 7, data: { payment_status: "PAID" } }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
    expect(body.error).toBe("Invalid update fields");
    expect(body.details).toEqual([expect.stringMatching(/"payment_status"/)]);
    expect(body).not.toHaveProperty("category", "confirmed_record_immutable");
  });

  it("H04 draft sale invoice blocked status retains Invalid update fields", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }) },
    });

    const result = await handler({ id: 7, data: { status: "CONFIRMED" } }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(api.saleInvoices.update).not.toHaveBeenCalled();
    expect(body.error).toBe("Invalid update fields");
    expect(body).not.toHaveProperty("category", "confirmed_record_immutable");
  });

  it("H04 draft journal forwards effective date and postings exactly", async () => {
    const patch = {
      effective_date: "2026-07-15",
      postings: [{ accounts_id: 4000, type: "D", amount: 10 }, { accounts_id: 4000, type: "C", amount: 10 }],
    };
    const { api, handler } = getCrudToolHarness("update_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 4000, allows_dimensions: false, is_valid: true }]) },
      journals: {
        get: vi.fn().mockResolvedValue({ id: 7, registered: false }),
        update: vi.fn().mockResolvedValue({ id: 7, registered: false }),
      },
    });

    await handler({ id: 7, data: patch });

    expect(api.journals.update).toHaveBeenCalledWith(7, patch);
  });

  it("H04 draft purchase invoice forwards journal date and caller items exactly", async () => {
    const patch = {
      journal_date: "2026-07-15",
      items: [{ custom_title: "Hosting", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 10, amount: 2, cl_fringe_benefits_id: 1, vat_accounts_id: 1510, cl_vat_articles_id: 1 }],
    };
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: purchaseUpdateReadonly(),
      purchaseInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", items: [{ custom_title: "Old" }] }),
        update: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }),
      },
    });

    await handler({ id: 7, data: patch });

    expect(api.purchaseInvoices.update).toHaveBeenCalledWith(7, patch);
  });

  it("H04 draft sale invoice forwards journal date and items exactly", async () => {
    const patch = {
      journal_date: "2026-07-15",
      items: [{ products_id: 1, custom_title: "Service", amount: 1 }],
    };
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      readonly: { getAccounts: vi.fn().mockResolvedValue([]) },
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }),
        update: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT" }),
      },
    });

    await handler({ id: 7, data: patch });

    expect(api.saleInvoices.update).toHaveBeenCalledWith(7, patch);
  });
});

const h05Approval = {
  invoice_id: 7,
  is_vat_registered: true,
  current_vat_price: 23.99,
  current_gross_price: 123.99,
  proposed_vat_price: 24,
  proposed_gross_price: 124,
  correction_required: true,
  approval_digest: "a".repeat(64),
};

describe("H05 correction tool inventory and workflow", () => {
  beforeEach(() => vi.mocked(logAudit).mockClear());

  it("registers one read-only preview and keeps confirmation destructive", () => {
    const server = { registerTool: vi.fn() };
    const api = {
      clients: {}, products: {}, journals: {}, transactions: {}, saleInvoices: {},
      purchaseInvoices: {}, readonly: {},
    };
    registerCrudTools(server as never, api as never);

    const preview = server.registerTool.mock.calls.filter(([name]) => name === "preview_purchase_invoice_totals_correction");
    const confirm = server.registerTool.mock.calls.filter(([name]) => name === "confirm_purchase_invoice");
    expect(preview).toHaveLength(1);
    expect(preview[0]![1]).toMatchObject({
      title: "Preview Purchase Invoice Totals Correction",
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect(confirm).toHaveLength(1);
    expect(confirm[0]![1]).toMatchObject({ annotations: { destructiveHint: true, readOnlyHint: false } });
  });

  it("previews without mutation or audit and returns the exact approval snapshot", async () => {
    const previewTotalsCorrection = vi.fn().mockResolvedValue(h05Approval);
    const { api, handler } = getCrudToolHarness("preview_purchase_invoice_totals_correction", {
      purchaseInvoices: { previewTotalsCorrection },
    });

    const result = await handler({ id: 7 }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(previewTotalsCorrection).toHaveBeenCalledWith(7, true);
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
    expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      action: "previewed",
      entity: "purchase_invoice",
      id: 7,
      raw: h05Approval,
      next_actions: [expect.stringContaining("confirm_purchase_invoice")],
    });
  });

  it("default confirmation binds the scanned draft and retains the empty audit details", async () => {
    const { api, handler } = getCrudToolHarness("confirm_purchase_invoice");

    await handler({ id: 7 });

    expect(api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledWith(7, true, { expectedDraftFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "confirm_purchase_invoice",
      action: "CONFIRMED",
      entity_id: 7,
      details: {},
    }));
  });

  it.each([
    ["missing approval", { id: 7, recalculate_totals: true }],
    ["approval without flag", { id: 7, approved_correction: h05Approval }],
  ])("rejects %s before API calls or audit", async (_label, args) => {
    const { api, handler } = getCrudToolHarness("confirm_purchase_invoice");

    const result = await handler(args) as { isError?: boolean; content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(result.isError).toBe(true);
    expect(body).toMatchObject({
      category: "purchase_invoice_totals_correction",
      code: "correction_preview_required",
    });
    expect(api.purchaseInvoices.previewTotalsCorrection).not.toHaveBeenCalled();
    expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("forwards exact approved correction and records only the digest", async () => {
    const { api, handler } = getCrudToolHarness("confirm_purchase_invoice");

    await handler({ id: 7, recalculate_totals: true, approved_correction: h05Approval });

    expect(api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledWith(7, true, {
      recalculateTotals: true,
      approvedCorrection: h05Approval,
      expectedDraftFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      details: { recalculate_totals: true, approval_digest: h05Approval.approval_digest },
    }));
  });

  it.each([
    {
      label: "PROJECT to CONFIRMED",
      drift: { status: "CONFIRMED" },
      code: "correction_invoice_not_project",
      error: "Purchase invoice totals correction requires a PROJECT draft.",
      nextAction: "Fetch the invoice; if it is confirmed, invalidate it explicitly, then request and approve a new correction preview.",
    },
    {
      label: "EUR to USD",
      drift: { cl_currencies_id: "USD" },
      code: "correction_currency_not_supported",
      error: "Automatic purchase invoice totals correction supports EUR invoices only.",
      nextAction: "Review the currency and base totals manually; do not use automatic totals correction.",
    },
  ] as const)("real public preview/apply rejects fresh $label drift without PATCH or audit", async ({ drift, code, error, nextAction }) => {
    const initialInvoice = {
      id: 7,
      clients_id: 10,
      client_name: "Supplier OÜ",
      number: "PI-7",
      create_date: "2026-03-01",
      journal_date: "2026-03-01",
      term_days: 0,
      status: "PROJECT",
      cl_currencies_id: "EUR",
      net_price: 100,
      vat_price: 23.99,
      gross_price: 123.99,
      currency_rate: 1,
      base_net_price: 100,
      base_vat_price: 23.99,
      base_gross_price: 123.99,
      items: [{
        id: 11,
        custom_title: "Consulting",
        purchase_accounts_id: 5230,
        amount: 1,
        total_net_price: 100,
        vat_amount: 24,
        vat_rate_dropdown: "24",
      }],
    };
    const invoiceGet = vi.fn()
      .mockResolvedValueOnce(initialInvoice)
      .mockResolvedValueOnce(initialInvoice)
      .mockResolvedValue({ ...initialInvoice, ...drift });
    // The handle-free confirm's duplicate scan lists the ledger (Astra D2).
    const get = vi.fn((path: string) => path === "/purchase_invoices"
      ? Promise.resolve({ current_page: 1, total_pages: 1, items: [initialInvoice] })
      : invoiceGet(path));
    const patch = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const purchaseInvoices = new PurchaseInvoicesApi({
      cacheNamespace: `h05-public-${code}`,
      get,
      patch,
    } as never);
    const server = { registerTool: vi.fn() };
    registerPurchaseInvoiceTools(server as never, {
      purchaseInvoices,
      readonly: { getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }) },
    } as never);
    const previewRegistration = server.registerTool.mock.calls.find(([name]) =>
      name === "preview_purchase_invoice_totals_correction");
    const confirmRegistration = server.registerTool.mock.calls.find(([name]) =>
      name === "confirm_purchase_invoice");
    if (!previewRegistration || !confirmRegistration) throw new Error("H05 correction tools were not registered");
    const previewHandler = previewRegistration[2] as (args: { id: number }) => Promise<{
      content: Array<{ text: string }>;
    }>;
    const confirmHandler = confirmRegistration[2] as (args: Record<string, unknown>) => Promise<{
      isError?: boolean;
      content: Array<{ text: string }>;
    }>;

    const previewResult = await previewHandler({ id: 7 });
    const previewBody = parseMcpResponse(previewResult.content[0]!.text) as { raw: typeof h05Approval };
    expect(previewBody.raw).toMatchObject({
      invoice_id: 7,
      approval_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const confirmResult = await confirmHandler({
      id: 7,
      recalculate_totals: true,
      approved_correction: previewBody.raw,
    });

    expect(confirmResult.isError).toBe(true);
    expect(parseMcpResponse(confirmResult.content[0]!.text)).toEqual({
      category: "purchase_invoice_totals_correction",
      code,
      error,
      next_action: nextAction,
    });
    // A non-draft is now refused on the first confirm read, before the scan.
    expect(invoiceGet).toHaveBeenCalledTimes(code === "correction_invoice_not_project" ? 3 : 4);
    expect(invoiceGet).toHaveBeenNthCalledWith(1, "/purchase_invoices/7");
    expect(invoiceGet).toHaveBeenNthCalledWith(2, "/purchase_invoices/7");
    expect(invoiceGet).toHaveBeenNthCalledWith(3, "/purchase_invoices/7");
    if (code !== "correction_invoice_not_project") expect(invoiceGet).toHaveBeenNthCalledWith(4, "/purchase_invoices/7");
    expect(patch).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["JSON string", JSON.stringify(h05Approval)],
    ["extra field", { ...h05Approval, extra: true }],
    ["missing field", (({ proposed_vat_price: _missing, ...rest }) => rest)(h05Approval)],
    ["wrong type", { ...h05Approval, invoice_id: "7" }],
    ["non-finite", { ...h05Approval, proposed_vat_price: Number.POSITIVE_INFINITY }],
    ["malformed digest", { ...h05Approval, approval_digest: "xyz" }],
  ])("strict schema rejects %s approval", (_label, approved_correction) => {
    const { options } = getCrudToolHarness("confirm_purchase_invoice");
    const schema = z.object(options.inputSchema as z.ZodRawShape);

    expect(schema.safeParse({ id: 7, recalculate_totals: true, approved_correction }).success).toBe(false);
  });

  const correctionErrors: Array<[
    PurchaseInvoiceTotalsCorrectionCode,
    string,
    string,
  ]> = [
    ["correction_invoice_not_project", "Purchase invoice totals correction requires a PROJECT draft.", "Fetch the invoice; if it is confirmed, invalidate it explicitly, then request and approve a new correction preview."],
    ["correction_currency_not_supported", "Automatic purchase invoice totals correction supports EUR invoices only.", "Review the currency and base totals manually; do not use automatic totals correction."],
    ["correction_reverse_charge_not_supported", "Automatic totals correction is disabled for reverse-charge purchase invoices.", "Review and preserve the reverse-charge totals manually, then confirm without recalculation only after approval."],
    ["correction_items_missing", "Purchase invoice totals correction requires at least one item.", "Add or repair the invoice items, then request and approve a new correction preview."],
    ["correction_preview_required", "An exact approved purchase invoice totals correction preview is required.", "Call preview_purchase_invoice_totals_correction, obtain approval, and resubmit that preview unchanged."],
    ["correction_preview_mismatch", "The approved purchase invoice totals correction preview no longer matches fresh invoice state.", "Call preview_purchase_invoice_totals_correction again and obtain approval for the new snapshot."],
  ];

  it.each(correctionErrors)("preview maps %s to the exact domain error", async (code, error, nextAction) => {
    const { handler } = getCrudToolHarness("preview_purchase_invoice_totals_correction", {
      purchaseInvoices: {
        previewTotalsCorrection: vi.fn().mockRejectedValue(new PurchaseInvoiceTotalsCorrectionError(code)),
      },
    });

    const result = await handler({ id: 7 }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toEqual({
      category: "purchase_invoice_totals_correction",
      code,
      error,
      next_action: nextAction,
    });
    expect(logAudit).not.toHaveBeenCalled();
  });

  it.each(correctionErrors)("confirmation maps %s to the exact domain error", async (code, error, nextAction) => {
    const { handler } = getCrudToolHarness("confirm_purchase_invoice", {
      purchaseInvoices: {
        confirmWithTotals: vi.fn().mockRejectedValue(new PurchaseInvoiceTotalsCorrectionError(code)),
      },
    });

    const result = await handler({ id: 7 }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toEqual({
      category: "purchase_invoice_totals_correction",
      code,
      error,
      next_action: nextAction,
    });
    expect(logAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["preview_purchase_invoice_totals_correction", "previewTotalsCorrection"],
    ["confirm_purchase_invoice", "confirmWithTotals"],
  ])("%s rethrows non-domain transport errors", async (toolName, method) => {
    const { handler } = getCrudToolHarness(toolName, {
      purchaseInvoices: { [method]: vi.fn().mockRejectedValue(new Error("transport failed")) },
    });

    await expect(handler({ id: 7 })).rejects.toThrow("transport failed");
    expect(logAudit).not.toHaveBeenCalled();
  });
});

describe("D01 external-text sandboxing at CRUD read boundaries", () => {
  const crudRenderCases = [
    ["client", "clients", "list_clients", "get_client", { id: 7, name: "Injected client" }],
    ["product", "products", "list_products", "get_product", { id: 7, name: "Injected product" }],
    ["journal", "journals", "list_journals", "get_journal", { id: 7, title: "Injected journal", postings: [] }],
    ["transaction", "transactions", "list_transactions", "get_transaction", { id: 7, description: "Injected transaction", bank_account_name: "Injected party" }],
    ["sale_invoice", "saleInvoices", "list_sale_invoices", "get_sale_invoice", { id: 7, client_name: "Injected buyer", items: [{ custom_title: "Injected line" }] }],
    ["purchase_invoice", "purchaseInvoices", "list_purchase_invoices", "get_purchase_invoice", { id: 7, client_name: "Injected supplier", items: [{ custom_title: "Injected line" }] }],
  ] as const;

  it.each(crudRenderCases)("sandboxes %s list and get output", async (_entity, apiKey, listTool, getTool, source) => {
    const listApi = { list: vi.fn().mockResolvedValue({ current_page: 1, total_pages: 1, items: [source] }) };
    const listHarness = getCrudToolHarness(listTool, { [apiKey]: listApi } as never);
    const list = await listHarness.handler({ page: 1, view: "full" }) as { content: Array<{ text: string }> };
    const getHarness = getCrudToolHarness(getTool, { [apiKey]: { get: vi.fn().mockResolvedValue(source) } } as never);
    const get = await getHarness.handler({ id: 7 }) as { content: Array<{ text: string }> };
    expect(JSON.stringify(parseMcpResponse(list.content[0]!.text))).toContain("UNTRUSTED_OCR_START:");
    expect(JSON.stringify(parseMcpResponse(get.content[0]!.text))).toContain("UNTRUSTED_OCR_START:");
  });

  it("sandboxes search_client and find_client_by_code raw client records without mutating them", async () => {
    const searchSource = { id: 7, name: "Injected supplier", code: "12345678" };
    const foundSource = { id: 8, name: "Injected found", code: "87654321" };
    const search = getCrudToolHarness("search_client", { clients: { findByName: vi.fn().mockResolvedValue([searchSource]) } });
    const found = getCrudToolHarness("find_client_by_code", { clients: { findByCode: vi.fn().mockResolvedValue(foundSource) } });
    const searchPayload = parseMcpResponse(((await search.handler({ name: "supplier" })) as { content: Array<{ text: string }> }).content[0]!.text) as { raw: Array<{ name: string; code: string }> };
    const foundPayload = parseMcpResponse(((await found.handler({ code: "87654321" })) as { content: Array<{ text: string }> }).content[0]!.text) as { raw: { name: string; code: string } };
    expect(searchPayload.raw[0]!.name).toContain("UNTRUSTED_OCR_START:");
    expect(foundPayload.raw.name).toContain("UNTRUSTED_OCR_START:");
    // structured registry code stays raw; source objects unmutated
    expect(foundPayload.raw.code).toBe("87654321");
    expect(searchSource.name).toBe("Injected supplier");
    expect(foundSource.name).toBe("Injected found");
  });
});

describe("D01 external-text stripping at CRUD write boundaries", () => {
  const marker = (s: string) => `<<UNTRUSTED_OCR_START:deadbeef>>\n${s}\n<<UNTRUSTED_OCR_END:deadbeef>>`;

  it("strips sandbox markers from create_client name before API and audit", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 5 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    await handler({ name: marker("Acme OÜ"), is_client: true, is_supplier: false, is_physical_entity: false, code: "12345678" });
    const arg = create.mock.calls[0]![0] as { name: string };
    expect(arg.name).toBe("Acme OÜ");
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      summary: expect.not.stringContaining("UNTRUSTED_OCR"),
    }));
  });

  it("strips sandbox markers from update_client data.name before API", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const { handler } = getCrudToolHarness("update_client", { clients: { update } });
    await handler({ id: 3, data: JSON.stringify({ name: marker("New Name") }) });
    const arg = update.mock.calls[0]![1] as { name: string };
    expect(arg.name).toBe("New Name");
  });

  it("strips sandbox markers from create_transaction description and bank_account_name", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
    const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
    await handler({ accounts_dimensions_id: 1, type: "D", amount: 10, date: "2026-07-17", description: marker("PAYMENT"), bank_account_name: marker("Bob") });
    const arg = create.mock.calls[0]![0] as { description: string; bank_account_name: string; type: string };
    expect(arg.description).toBe("PAYMENT");
    expect(arg.bank_account_name).toBe("Bob");
    // type "D" (incoming) is honored so the backend debits cash at confirmation.
    expect(arg.type).toBe("D");
  });

  it("create_transaction removes caller-supplied importer markers and refuses one against type (R1-B1)", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
    const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
    const signed = "Synthetic payment\n[e-arveldaja-mcp:camt b=AAAAAAAAAAAAAAAAAAAAAA d=DBIT s=0123456789abcdef]";
    type Result = { isError?: boolean; content: Array<{ text: string }> };
    const refused = await handler({ accounts_dimensions_id: 1, type: "D", amount: 10, date: "2026-07-17", description: signed }) as Result;
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("direction_marker_conflict");
    const wise = await handler({ accounts_dimensions_id: 1, type: "D", amount: 10, date: "2026-07-17", description: "WISE:TRANSFER-123 Refund [source_direction=IN]" }) as Result;
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0]![0] as { description: string }).description).toBe("WISE:TRANSFER-123 Refund");
    expect(wise.content[0]!.text).toContain("markers were removed");
    await handler({ accounts_dimensions_id: 1, amount: 10, date: "2026-07-17", description: signed });
    expect((create.mock.calls[1]![0] as { description: string; type: string })).toMatchObject({ description: "Synthetic payment", type: "C" });
  });

  it("create_transaction removes every trailing importer marker and refuses any that contradicts type (R2-O1)", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
    const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
    type Result = { isError?: boolean; content: Array<{ text: string }> };
    // Two Wise markers: the inner one claims the other direction.
    const doubled = await handler({ accounts_dimensions_id: 1, type: "C", amount: 10, date: "2026-07-17", description: "WISE:T-1 x [source_direction=IN] [source_direction=OUT]" }) as Result;
    expect(doubled.isError).toBe(true);
    expect(doubled.content[0]!.text).toContain("direction_marker_conflict");
    // A CAMT marker under a Wise marker, both agreeing with type: both removed.
    await handler({ accounts_dimensions_id: 1, type: "C", amount: 10, date: "2026-07-17",
      description: "Pay\n[e-arveldaja-mcp:camt b=AAAAAAAAAAAAAAAAAAAAAA d=DBIT s=0123456789abcdef] [source_direction=OUT]" });
    await handler({ accounts_dimensions_id: 1, type: "C", amount: 10, date: "2026-07-17", description: "WISE:T-2 y [source_direction=OUT] [source_direction=OUT]" });
    expect(create.mock.calls.map(([payload]) => (payload as { description: string }).description)).toEqual(["Pay", "WISE:T-2 y"]);
    // The CAMT marker under the Wise one contradicts type: refused.
    const inner = await handler({ accounts_dimensions_id: 1, type: "C", amount: 10, date: "2026-07-17",
      description: "Pay\n[e-arveldaja-mcp:camt b=AAAAAAAAAAAAAAAAAAAAAA d=CRDT s=0123456789abcdef] [source_direction=OUT]" }) as Result;
    expect(inner.isError).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
  });

  describe("create_transaction treats an entity-encoded line break before a CAMT marker as a real one", () => {
    const signedCrdt = "[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]";
    type Result = { isError?: boolean; content: Array<{ text: string }> };
    it.each([
      ["&#10;", signedCrdt],
      ["&#xA;", signedCrdt],
      ["&#Xa;", signedCrdt.toUpperCase().replace("SIG=0123456789ABCDEF", "SIG=0123456789abcdef")],
      ["&#x0a;", signedCrdt.replace("e-arveldaja-mcp:camt", "E-Arveldaja-MCP:CAMT")],
    ])("break %s: refused against type C, stripped with type D", async (lineBreak, marker) => {
      const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
      const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
      const description = `X${lineBreak}${marker}`;
      const refused = await handler({ accounts_dimensions_id: 1, type: "C", amount: 500, date: "2026-03-02", description }) as Result;
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("direction_marker_conflict");
      expect(create).not.toHaveBeenCalled();
      await handler({ accounts_dimensions_id: 1, type: "D", amount: 500, date: "2026-03-02", description });
      expect(create).toHaveBeenCalledTimes(1);
      expect((create.mock.calls[0]![0] as { description: string }).description).toBe("X");
    });

    it.each([
      ["camt after \\n", `Arve 17 padding padding x\n${signedCrdt}`],
      ["camt after &#10;", `Arve 17 padding padding x&#10;${signedCrdt}`],
      ["Wise direction", `${"x".repeat(21)} [source_direction=IN]`],
      ["Wise direction, mixed case", `${"x".repeat(21)} [SOURCE_DIRECTION=in]`],
      ["bare line break", "Arve 17 padding padding\nmore"],
      ["entity line break", "Arve 17 padding padding&#10;more"],
    ])("refuses a ref_number carrying importer-marker text (%s)", async (_label, ref) => {
      const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
      const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
      const refused = await handler({ accounts_dimensions_id: 1, type: "C", amount: 500, date: "2026-03-02", ref_number: ref }) as Result;
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("invalid_ref_number");
      expect(create).not.toHaveBeenCalled();
    });

    it("decodes before the Wise marker too, and reads a marker hidden behind another on its own", async () => {
      const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
      const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
      await handler({ accounts_dimensions_id: 1, type: "D", amount: 5, date: "2026-03-02", description: "WISE:TRANSFER-1 foo [source_direction=IN]&#10;" });
      expect((create.mock.calls[0]![0] as { description: string }).description).toBe("WISE:TRANSFER-1 foo");
      const hidden = await handler({ accounts_dimensions_id: 1, type: "C", amount: 5, date: "2026-03-02",
        description: "WISE:TRANSFER-1 x [source_direction=IN]\n[e-arveldaja-mcp:camt br=ABC dir=DBIT sig=0123456789abcdef]" }) as Result;
      expect(hidden.isError).toBe(true);
      expect(hidden.content[0]!.text).toContain("direction_marker_conflict");
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("refuses a CAMT marker that is not trailing, also after an entity break", async () => {
      const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
      const { handler } = getCrudToolHarness("create_transaction", { transactions: { create } });
      for (const description of [`X&#10;${signedCrdt}&#10;tail`, `X ${signedCrdt} tail`, "X [E-ARVELDAJA-MCP:CAMT unsigned] y"]) {
        const refused = await handler({ accounts_dimensions_id: 1, type: "D", amount: 5, date: "2026-03-02", description }) as Result;
        expect(refused.isError).toBe(true);
        expect(refused.content[0]!.text).toContain("direction_marker_conflict");
      }
      expect(create).not.toHaveBeenCalled();
      // Ordinary text with an entity break and no marker is written unchanged.
      await handler({ accounts_dimensions_id: 1, type: "D", amount: 5, date: "2026-03-02", description: "Line 1&#10;Line 2" });
      expect((create.mock.calls[0]![0] as { description: string }).description).toBe("Line 1&#10;Line 2");
    });
  });

  it("strips sandbox markers from update_transaction data fields before API", async () => {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const { handler } = getCrudToolHarness("update_transaction", {
      transactions: { update, get: vi.fn().mockResolvedValue({ id: 4, description: null }) },
    });
    await handler({ id: 4, data: JSON.stringify({ description: marker("desc"), bank_account_name: marker("party") }) });
    const arg = update.mock.calls[0]![1] as { description: string; bank_account_name: string };
    expect(arg.description).toBe("desc");
    expect(arg.bank_account_name).toBe("party");
  });

  it("strips sandbox markers from create_purchase_invoice client_name and item custom_title", async () => {
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 12 });
    const { handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
        getPurchaseArticles: vi.fn().mockResolvedValue([{ id: 45, accounts_id: 5000, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24" }]),
        getAccounts: vi.fn().mockResolvedValue([{ id: 1510, name_est: "X", allows_dimensions: false, is_valid: true }, { id: 5000, name_est: "Kulu", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });
    await handler({
      ...purchaseInvoiceCreateParams([{ cl_purchase_articles_id: 45, custom_title: marker("Widget"), total_net_price: 100 }]),
      client_name: marker("Supplier OÜ"),
    });
    const arg = createAndSetTotals.mock.calls[0]![0] as { client_name: string; items: Array<{ custom_title: string }> };
    expect(arg.client_name).toBe("Supplier OÜ");
    expect(arg.items[0]!.custom_title).toBe("Widget");
  });

  it("strips sandbox markers from search_client name before matching", async () => {
    const findByName = vi.fn().mockResolvedValue([]);
    const { handler } = getCrudToolHarness("search_client", { clients: { findByName } });
    await handler({ name: marker("Acme") });
    expect(findByName).toHaveBeenCalledWith("Acme");
  });

  // F-MUTATION-BOUNDARY-CANONICAL: the write boundary now strips markers from
  // EVERY field, not only the D01-scoped ones, so a wrapped value round-tripped
  // into any create/update field can never persist a marker.
  it("strips markers from a NON-scoped create_client field (notes)", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 7 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    await handler({ name: "Clean OÜ", notes: marker("hidden note"), is_client: true, is_supplier: false, is_physical_entity: false, code: "12345678" });
    const arg = create.mock.calls[0]![0] as { notes: string };
    expect(arg.notes).toBe("hidden note");
  });

  it("strips markers from NON-scoped create_journal fields (title, document_number)", async () => {
    const create = vi.fn().mockResolvedValue({ code: 0, messages: [], created_object_id: 77 });
    const { handler } = getCrudToolHarness("create_journal", {
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([{ id: 4000, account_code: "4000", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      journals: { create },
    });
    await handler({
      effective_date: "2026-04-24",
      title: marker("Monthly close"),
      document_number: marker("DOC-1"),
      postings: [{ accounts_id: 4000, type: "D", amount: 10 }, { accounts_id: 4000, type: "C", amount: 10 }],
    });
    const arg = create.mock.calls[0]![0] as { title: string; document_number: string };
    expect(arg.title).toBe("Monthly close");
    expect(arg.document_number).toBe("DOC-1");
  });

  it("strips markers from NON-scoped create_purchase_invoice fields (number, notes)", async () => {
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 13 });
    const { handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
        getPurchaseArticles: vi.fn().mockResolvedValue([{ id: 45, accounts_id: 5000, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24" }]),
        getAccounts: vi.fn().mockResolvedValue([{ id: 1510, name_est: "X", allows_dimensions: false, is_valid: true }, { id: 5000, name_est: "Kulu", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });
    await handler({
      ...purchaseInvoiceCreateParams([{ cl_purchase_articles_id: 45, custom_title: "Widget", total_net_price: 100 }]),
      client_name: "Supplier OÜ",
      number: marker("INV-9"),
      notes: marker("secret note"),
    });
    const arg = createAndSetTotals.mock.calls[0]![0] as { number: string; notes: string };
    expect(arg.number).toBe("INV-9");
    expect(arg.notes).not.toContain("UNTRUSTED_OCR");
    expect(arg.notes).toContain("secret note");
  });

  it("cleanly unwraps a wrapped item title even when items arrives as a JSON string (parse-then-clean, no framing newlines left)", async () => {
    // Regression guard: stripping the items JSON STRING before parse would remove
    // only the marker tokens and leave the wrapper's framing newlines inside the
    // title ("\nWidget\n"). Parsing first, then deep-cleaning, recovers "Widget".
    const createAndSetTotals = vi.fn().mockResolvedValue({ id: 14 });
    const { handler } = getCrudToolHarness("create_purchase_invoice", {
      readonly: {
        getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
        getPurchaseArticles: vi.fn().mockResolvedValue([{ id: 45, accounts_id: 5000, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24" }]),
        getAccounts: vi.fn().mockResolvedValue([{ id: 1510, name_est: "X", allows_dimensions: false, is_valid: true }, { id: 5000, name_est: "Kulu", allows_dimensions: false, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
      purchaseInvoices: { createAndSetTotals },
    });
    await handler({
      ...purchaseInvoiceCreateParams([]),
      items: JSON.stringify([{ cl_purchase_articles_id: 45, custom_title: marker("Widget"), total_net_price: 100 }]),
    });
    const arg = createAndSetTotals.mock.calls[0]![0] as { items: Array<{ custom_title: string }> };
    expect(arg.items[0]!.custom_title).toBe("Widget");
  });
});

// ---------------------------------------------------------------------------
// Task 4: cross-mechanism duplicate-posting guard on create_transaction
// ---------------------------------------------------------------------------

describe("create_transaction duplicate-posting guard", () => {
  const BANK_DIMENSION_ID = 100;
  const BANK_ACCOUNT_ID = 1020;
  const DUP_JOURNAL_ID = 555;

  // A registered manual journal that already books a same-dimension, same-amount,
  // same-direction bank posting a couple of days away — the cross-mechanism
  // SUSPECT create_transaction currently cannot see.
  const duplicateJournal = {
    id: DUP_JOURNAL_ID,
    registered: true,
    is_deleted: false,
    effective_date: "2026-07-19",
    title: "Manual bank booking",
    document_number: "DOC-DUP-1",
    operation_type: "MANUAL",
    clients_id: null,
    postings: [
      { accounts_id: BANK_ACCOUNT_ID, accounts_dimensions_id: BANK_DIMENSION_ID, type: "D", amount: 100, is_deleted: false },
      { accounts_id: 5120, accounts_dimensions_id: null, type: "C", amount: 100, is_deleted: false },
    ],
  };

  const createParams = {
    accounts_dimensions_id: BANK_DIMENSION_ID,
    type: "D" as const,
    amount: 100,
    date: "2026-07-20",
    description: "Owner deposit",
  };

  function setupCreateTransaction(options: {
    journals?: unknown[];
    journalsThrows?: boolean;
    bankDimsThrows?: boolean;
    create?: ReturnType<typeof vi.fn>;
    listTransactions?: ReturnType<typeof vi.fn>;
  } = {}) {
    const create = options.create ?? vi.fn().mockResolvedValue({ created_object_id: 42 });
    const listAllWithPostings = options.journalsThrows
      ? vi.fn().mockRejectedValue(new Error("page cap exceeded"))
      : vi.fn().mockResolvedValue(options.journals ?? []);
    const { api, handler } = getCrudToolHarness("create_transaction", {
      transactions: { create, ...(options.listTransactions ? { listAll: options.listTransactions } : {}) },
      readonly: {
        getBankAccounts: options.bankDimsThrows
          ? vi.fn().mockRejectedValue(new Error("bank accounts unavailable"))
          : vi.fn().mockResolvedValue([{ id: 1, accounts_dimensions_id: BANK_DIMENSION_ID }]),
        getAccountDimensions: vi.fn().mockResolvedValue([
          { id: BANK_DIMENSION_ID, accounts_id: BANK_ACCOUNT_ID, is_deleted: false, title_est: "LHV" },
        ]),
      },
      journals: { listAllWithPostings },
    });
    return { api, handler, create };
  }

  it("matching suspect: create still happens and the response carries a POSSIBLE-duplicate warning naming the journal", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [duplicateJournal] });

    const result = await handler(createParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings?: string[];
      possible_duplicate_postings?: Array<{ journal_id: number }>;
    };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /POSSIBLE duplicate/.test(w) && w.includes(String(DUP_JOURNAL_ID)))).toBe(true);
    expect(payload.possible_duplicate_postings).toEqual([
      expect.objectContaining({ journal_id: DUP_JOURNAL_ID }),
    ]);
    // document_number is upstream free text: sandboxed in both the structured
    // row and the warning line.
    const suspect = (payload.possible_duplicate_postings as Array<Record<string, unknown>>)[0]!;
    expect(suspect.document_number).toMatch(/^<<UNTRUSTED_OCR_START:[0-9a-f]+>>\nDOC-DUP-1\n<<UNTRUSTED_OCR_END:/);
    expect(payload.warnings?.some(w => /doc <<UNTRUSTED_OCR_START:[0-9a-f]+>>\nDOC-DUP-1\n/.test(w))).toBe(true);
  });

  it.each([0, -25])("refuses a non-positive amount (%s) before any read or create", async (amount) => {
    const { handler, create, api } = setupCreateTransaction({ journals: [duplicateJournal] });
    const result = await handler({ ...createParams, amount }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "invalid_amount" });
    expect(create).not.toHaveBeenCalled();
    expect(api.journals.listAllWithPostings).not.toHaveBeenCalled();
  });

  // FIX 2: create_transaction has no base_amount input, so a non-EUR row's
  // nominal `amount` is not the EUR-equivalent the scan compares against
  // (journal postings' base_amount is EUR). A non-EUR row whose NOMINAL equals a
  // journal's nominal used to falsely match; now the scan is skipped with a note.
  it("non-EUR: nominal matches a journal but scan is skipped with an advisory note, not flagged", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [duplicateJournal] });

    const result = await handler({ ...createParams, cl_currencies_id: "USD" }) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings?: string[];
      possible_duplicate_postings?: unknown;
    };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
    expect(payload.warnings?.some(w => /non-EUR transaction/.test(w))).toBe(true);
  });

  it("EUR: a real duplicate is still flagged (regression guard for the non-EUR gate)", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [duplicateJournal] });

    const result = await handler({ ...createParams, cl_currencies_id: "EUR" }) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      possible_duplicate_postings?: Array<{ journal_id: number }>;
    };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.possible_duplicate_postings).toEqual([
      expect.objectContaining({ journal_id: DUP_JOURNAL_ID }),
    ]);
  });

  it("no match: creates normally with no warnings key", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [] });

    const result = await handler(createParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("warnings");
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
  });

  it("scan throws: creation still succeeds with a scan-unavailable note", async () => {
    const { handler, create } = setupCreateTransaction({ journalsThrows: true });

    const result = await handler(createParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
  });

  it.each([true, false])("holds unvalued bank postings without losing known matches (match %s)", async includeMatch => {
    const foreign = { ...duplicateJournal, id: 556, cl_currencies_id: "USD",
      postings: duplicateJournal.postings.map(p => ({ ...p, amount: 50 })) };
    const { handler, create } = setupCreateTransaction({ journals: includeMatch ? [foreign, duplicateJournal] : [foreign] });
    const result = await handler({ ...createParams, block_on_duplicate: true }) as {
      isError?: boolean; content: Array<{ text: string }>;
    };
    expect(create).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(parseToolPayload<Record<string, unknown>>(result.content[0]!.text)).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: includeMatch ? [DUP_JOURNAL_ID, 556] : [556],
      details: expect.arrayContaining([expect.objectContaining({ journal_id: 556, amount: null })]),
    });
  });

  it("block path: block_on_duplicate=true refuses creation with a toolError naming the conflicting journal", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [duplicateJournal] });

    const result = await handler({ ...createParams, block_on_duplicate: true }) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      category?: string;
      error?: string;
      conflicting_journal_ids?: number[];
      next_action?: string;
    };

    expect(result.isError).toBe(true);
    expect(payload.category).toBe("possible_duplicate_posting");
    expect(payload.next_action).toContain("Keep it held while any of them may be the same movement");
    expect(payload.conflicting_journal_ids).toEqual([DUP_JOURNAL_ID]);
    expect(create).not.toHaveBeenCalled();
  });

  it("block_on_duplicate=true but scan throws: creation proceeds (no refusal without evidence)", async () => {
    const { handler, create } = setupCreateTransaction({ journalsThrows: true });

    const result = await handler({ ...createParams, block_on_duplicate: true }) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
  });

  // T3-M1: the advisory guard's OWN reference-data fetch (resolveBankDimensions →
  // getBankAccounts / getAccountDimensions) must never fail an otherwise-valid
  // create. A reject there degrades to scan-unavailable, not a thrown tool.
  it("resolveBankDimensions throws: creation still succeeds with a scan-unavailable note", async () => {
    const { handler, create } = setupCreateTransaction({ bankDimsThrows: true });

    const result = await handler(createParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
  });

  it("block_on_duplicate=true but resolveBankDimensions throws: creation proceeds (no refusal without evidence)", async () => {
    const { handler, create } = setupCreateTransaction({ bankDimsThrows: true });

    const result = await handler({ ...createParams, block_on_duplicate: true }) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
  });

  // FIX 5: the operator asked to block on duplicates, but the dimension is not a
  // recognized bank dimension so the guard could not run. The block silently did
  // not apply — surface that the transaction was created WITHOUT the requested
  // protection (fail-safe: never blocks).
  it("block_on_duplicate=true but dimension is not a recognized bank dimension: creates and surfaces a guard note", async () => {
    const { handler, create } = setupCreateTransaction({ journals: [duplicateJournal] });

    const result = await handler({
      ...createParams,
      accounts_dimensions_id: 4242,       // not the resolved BANK_DIMENSION_ID
      block_on_duplicate: true,
    }) as { isError?: boolean; content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as { duplicate_guard_note?: string };

    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.duplicate_guard_note).toMatch(/block.*could not be evaluated|could not be evaluated/i);
  });

  it("block_on_duplicate=true but scan unavailable (bankDims throws): surfaces a guard note too", async () => {
    const { handler, create } = setupCreateTransaction({ bankDimsThrows: true });

    const result = await handler({ ...createParams, block_on_duplicate: true }) as {
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as { duplicate_guard_note?: string };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.duplicate_guard_note).toBeTruthy();
  });

  // A Wise row registered as transaction 700 (WISE:TRANSFER-1) already books
  // the same 100 € inflow on this dimension; the new row is another transfer.
  const wiseRegistration = {
    ...duplicateJournal,
    title: "Wise",
    document_number: null,
    operation_type: "TRANSACTION",
    operations_id: 700,
  };
  const registeredWiseTx = {
    id: 700, status: "CONFIRMED", is_deleted: false, type: "D", amount: 100, date: "2026-07-19",
    accounts_dimensions_id: BANK_DIMENSION_ID, cl_currencies_id: "EUR", description: "WISE:TRANSFER-1 Indrek Seppo",
  };
  const otherWiseParams = { ...createParams, description: "WISE:TRANSFER-2 Indrek Seppo" };

  type CreatedTransactionPayload = {
    warnings?: string[];
    possible_duplicate_postings?: Array<{ journal_id: number; distinct_source_reference?: true }>;
  };

  it("different WISE: reference: annotated as a likely different movement, never hidden, still refused with block_on_duplicate", async () => {
    const { handler, create } = setupCreateTransaction({
      journals: [wiseRegistration],
      listTransactions: vi.fn().mockResolvedValue([registeredWiseTx]),
    });

    const result = await handler(otherWiseParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as CreatedTransactionPayload;
    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.possible_duplicate_postings).toEqual([
      expect.objectContaining({ journal_id: DUP_JOURNAL_ID, distinct_source_reference: true }),
    ]);
    expect(payload.possible_duplicate_postings![0]).not.toHaveProperty("operations_id");
    expect(payload.warnings).toEqual([expect.stringMatching(/^Likely a different movement \(different source reference\): journal 555 /)]);

    const blocked = await handler({ ...otherWiseParams, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: [DUP_JOURNAL_ID],
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("same WISE: reference stays a POSSIBLE duplicate", async () => {
    const { handler } = setupCreateTransaction({
      journals: [wiseRegistration],
      listTransactions: vi.fn().mockResolvedValue([registeredWiseTx]),
    });
    const result = await handler({ ...createParams, description: "WISE:TRANSFER-1 Indrek Seppo" }) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as CreatedTransactionPayload;
    expect(payload.possible_duplicate_postings![0]).not.toHaveProperty("distinct_source_reference");
    expect(payload.warnings?.some(w => /^POSSIBLE duplicate/.test(w))).toBe(true);
  });

  it("transaction identity read rejected: same suspects, same refusal", async () => {
    const { handler, create } = setupCreateTransaction({
      journals: [wiseRegistration],
      listTransactions: vi.fn().mockRejectedValue(new Error("transactions unavailable")),
    });
    const payload = parseMcpResponse(((await handler(otherWiseParams)) as { content: Array<{ text: string }> }).content[0]!.text) as CreatedTransactionPayload;
    expect(payload.possible_duplicate_postings).toEqual([expect.objectContaining({ journal_id: DUP_JOURNAL_ID })]);
    expect(payload.possible_duplicate_postings![0]).not.toHaveProperty("distinct_source_reference");
    expect(payload.warnings?.some(w => /^POSSIBLE duplicate/.test(w))).toBe(true);

    const blocked = await handler({ ...otherWiseParams, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({ conflicting_journal_ids: [DUP_JOURNAL_ID] });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Task 5: cross-mechanism duplicate-posting guard on create_journal
// ---------------------------------------------------------------------------

describe("create_journal duplicate-posting guard", () => {
  const BANK_DIMENSION_ID = 13172505;
  const BANK_ACCOUNT_ID = 1020;
  const EXPENSE_ACCOUNT_ID = 5250;
  const DUP_JOURNAL_ID = 28425144;

  // The exact incident: a registered manual journal already crediting the
  // Wise bank dimension 226.80 EUR one day earlier — a cross-mechanism
  // SUSPECT create_journal currently cannot see.
  const duplicateJournal = {
    id: DUP_JOURNAL_ID,
    registered: true,
    is_deleted: false,
    effective_date: "2026-07-19",
    title: "Manual bank booking",
    document_number: "DOC-DUP-1",
    operation_type: "MANUAL",
    clients_id: null,
    postings: [
      { accounts_id: EXPENSE_ACCOUNT_ID, accounts_dimensions_id: null, type: "D", amount: 226.80, is_deleted: false },
      { accounts_id: BANK_ACCOUNT_ID, accounts_dimensions_id: BANK_DIMENSION_ID, type: "C", amount: 226.80, is_deleted: false },
    ],
  };

  const accounts = [
    { id: 2900, account_code: "2900", is_valid: true, allows_dimensions: false },
    { id: EXPENSE_ACCOUNT_ID, account_code: "5250", is_valid: true, allows_dimensions: false },
    { id: BANK_ACCOUNT_ID, account_code: "1020", is_valid: true, allows_dimensions: true },
  ];
  const accountDimensions = [
    { id: BANK_DIMENSION_ID, accounts_id: BANK_ACCOUNT_ID, is_deleted: false, title_est: "Wise" },
  ];

  const bankJournalParams = {
    effective_date: "2026-07-20",
    title: "Owner reimbursement",
    postings: [
      { accounts_id: EXPENSE_ACCOUNT_ID, type: "D" as const, amount: 226.80 },
      { accounts_id: BANK_ACCOUNT_ID, accounts_dimensions_id: BANK_DIMENSION_ID, type: "C" as const, amount: 226.80 },
    ],
  };

  const nonBankJournalParams = {
    effective_date: "2026-07-20",
    title: "Non-bank accrual",
    postings: [
      { accounts_id: EXPENSE_ACCOUNT_ID, type: "D" as const, amount: 50 },
      { accounts_id: EXPENSE_ACCOUNT_ID, type: "C" as const, amount: 50 },
    ],
  };

  function setupCreateJournal(options: {
    journals?: unknown[];
    journalsThrows?: boolean;
    bankDimsThrows?: boolean;
    create?: ReturnType<typeof vi.fn>;
    listTransactions?: ReturnType<typeof vi.fn>;
  } = {}) {
    const create = options.create ?? vi.fn().mockResolvedValue({ created_object_id: 42 });
    const listAllWithPostings = options.journalsThrows
      ? vi.fn().mockRejectedValue(new Error("page cap exceeded"))
      : vi.fn().mockResolvedValue(options.journals ?? []);
    const { api, handler } = getCrudToolHarness("create_journal", {
      ...(options.listTransactions ? { transactions: { listAll: options.listTransactions } } : {}),
      journals: { create, listAllWithPostings },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue(accounts),
        getAccountDimensions: vi.fn().mockResolvedValue(accountDimensions),
        getBankAccounts: options.bankDimsThrows
          ? vi.fn().mockRejectedValue(new Error("bank accounts unavailable"))
          : vi.fn().mockResolvedValue([{ id: 1, accounts_dimensions_id: BANK_DIMENSION_ID }]),
      },
    }, createTestRuntimeSafetyContext());
    return { api, handler, create, listAllWithPostings };
  }

  it("the incident, third mechanism: matching suspect still creates the journal but warns POSSIBLE duplicate naming it", async () => {
    const { handler, create } = setupCreateJournal({ journals: [duplicateJournal] });

    const result = await handler(bankJournalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      warnings?: string[];
      possible_duplicate_postings?: Array<{ suspects: Array<{ journal_id: number }> }>;
    };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /POSSIBLE duplicate/.test(w) && w.includes(String(DUP_JOURNAL_ID)))).toBe(true);
    expect(payload.possible_duplicate_postings?.some(
      p => p.suspects.some(s => s.journal_id === DUP_JOURNAL_ID),
    )).toBe(true);
  });

  it("sandbox-wraps the suspect journal's document number, not only its title", async () => {
    const { handler } = setupCreateJournal({ journals: [duplicateJournal] });

    const result = await handler(bankJournalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      possible_duplicate_postings?: Array<{ suspects: Array<{ journal_title: string; document_number: string }> }>;
    };

    const suspect = payload.possible_duplicate_postings![0]!.suspects[0]!;
    expect(suspect.document_number).toContain(UNTRUSTED_OCR_START_PREFIX);
    expect(suspect.journal_title).toContain(UNTRUSTED_OCR_START_PREFIX);
  });

  it("non-bank journal: guard is not consulted at all (journals lister not called)", async () => {
    const { handler, create, listAllWithPostings } = setupCreateJournal({ journals: [duplicateJournal] });

    const result = await handler(nonBankJournalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(listAllWithPostings).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty("warnings");
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
  });

  it("keeps the equity approval when the duplicate gate refuses before writing", async () => {
    const { handler, create } = setupCreateJournal({ journals: [duplicateJournal] });
    const data = { ...bankJournalParams, postings: [{ ...bankJournalParams.postings[0], accounts_id: 2900 }, bankJournalParams.postings[1]] };
    const call = async (args: Record<string, unknown>) => parseMcpResponse((await handler(args) as { content: { text: string }[] }).content[0]!.text) as { equity_exception_handle?: string; category?: string };
    const approval = (await call(data)).equity_exception_handle;
    expect(approval).toBeTruthy();
    const approved = { ...data, share_capital_change_confirmed: true, equity_exception_handle: approval };
    expect((await call({ ...approved, block_on_duplicate: true })).category).toBe("possible_duplicate_posting");
    expect(create).not.toHaveBeenCalled();
    await call(approved);
    expect(create).toHaveBeenCalledOnce();
  });

  it("block path: block_on_duplicate=true refuses creation with a toolError naming the conflicting journal", async () => {
    const { handler, create } = setupCreateJournal({ journals: [duplicateJournal] });

    const result = await handler({ ...bankJournalParams, block_on_duplicate: true }) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as {
      category?: string;
      conflicting_journal_ids?: number[];
      next_action?: string;
    };

    expect(result.isError).toBe(true);
    expect(payload.category).toBe("possible_duplicate_posting");
    expect(payload.conflicting_journal_ids).toEqual([DUP_JOURNAL_ID]);
    // Verification first; disabling the guard is never offered as an alternative (Astra T1).
    expect(payload.next_action).not.toContain("to proceed with an advisory warning");
    expect(payload.next_action).toContain("owner explicitly approves the separate booking");
    expect(create).not.toHaveBeenCalled();
  });

  it("block_on_duplicate=true but scan throws: creation proceeds with a scan-unavailable note (no refusal without evidence)", async () => {
    const { handler, create } = setupCreateJournal({ journalsThrows: true });

    const result = await handler({ ...bankJournalParams, block_on_duplicate: true }) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
  });

  // T3-M1: resolveBankDimensions (getBankAccounts / getAccountDimensions) reject
  // must not fail create_journal. A journal with a dimensioned (potential bank)
  // posting degrades to a scan-unavailable note; the journal still creates.
  it("resolveBankDimensions throws on a bank-dimension journal: creation still succeeds with a scan-unavailable note", async () => {
    const { handler, create } = setupCreateJournal({ bankDimsThrows: true });

    const result = await handler(bankJournalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings?.some(w => /Duplicate scan unavailable/.test(w))).toBe(true);
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
  });

  it("resolveBankDimensions throws on a NON-bank journal: creation succeeds with no warnings (fast-path preserved)", async () => {
    const { handler, create } = setupCreateJournal({ bankDimsThrows: true });

    const result = await handler(nonBankJournalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("warnings");
  });

  // The incident's case 2: a journal labelled WISE:TRANSFER-2445917042 against
  // the registration of the Wise row WISE:TRANSFER-2434062345 (same amount and
  // dimension, a different transfer).
  const wiseRegistration = { ...duplicateJournal, title: "Wise", document_number: null, operation_type: "TRANSACTION", operations_id: 700 };
  const registeredWiseTx = {
    id: 700, status: "CONFIRMED", is_deleted: false, type: "C", amount: 226.80, date: "2026-07-19",
    accounts_dimensions_id: BANK_DIMENSION_ID, cl_currencies_id: "EUR", description: "WISE:TRANSFER-2434062345 Indrek Seppo",
  };
  const otherWiseJournal = { ...bankJournalParams, document_number: "WISE:TRANSFER-2445917042" };
  type CreatedJournalPayload = {
    warnings?: string[];
    possible_duplicate_postings?: Array<{ suspects: Array<{ journal_id: number; distinct_source_reference?: true }> }>;
  };

  it("different WISE: document number: annotated as a likely different movement, still refused with block_on_duplicate", async () => {
    const { handler, create } = setupCreateJournal({
      journals: [wiseRegistration],
      listTransactions: vi.fn().mockResolvedValue([registeredWiseTx]),
    });

    const payload = parseMcpResponse(((await handler(otherWiseJournal)) as { content: Array<{ text: string }> }).content[0]!.text) as CreatedJournalPayload;
    expect(create).toHaveBeenCalledTimes(1);
    const suspects = payload.possible_duplicate_postings!.flatMap(p => p.suspects);
    expect(suspects).toEqual([expect.objectContaining({ journal_id: DUP_JOURNAL_ID, distinct_source_reference: true })]);
    expect(suspects[0]).not.toHaveProperty("operations_id");
    expect(payload.warnings?.some(w => w.startsWith(`Likely a different movement (different source reference): journal ${DUP_JOURNAL_ID} `))).toBe(true);
    expect(payload.warnings?.some(w => /POSSIBLE duplicate/.test(w))).toBe(false);

    const blocked = await handler({ ...otherWiseJournal, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: [DUP_JOURNAL_ID],
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("transaction identity read rejected: same suspects, same refusal, no annotation", async () => {
    const { handler, create } = setupCreateJournal({
      journals: [wiseRegistration],
      listTransactions: vi.fn().mockRejectedValue(new Error("transactions unavailable")),
    });

    const payload = parseMcpResponse(((await handler(otherWiseJournal)) as { content: Array<{ text: string }> }).content[0]!.text) as CreatedJournalPayload;
    const suspects = payload.possible_duplicate_postings!.flatMap(p => p.suspects);
    expect(suspects.map(s => s.journal_id)).toEqual([DUP_JOURNAL_ID]);
    expect(suspects[0]).not.toHaveProperty("distinct_source_reference");
    expect(payload.warnings?.some(w => /^POSSIBLE duplicate/.test(w))).toBe(true);

    const blocked = await handler({ ...otherWiseJournal, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({ conflicting_journal_ids: [DUP_JOURNAL_ID] });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Task 9: create_journal document_number source-ref idempotency advisory
// ---------------------------------------------------------------------------

describe("create_journal document_number source-ref advisory", () => {
  const accounts = [
    { id: 4000, account_code: "4000", is_valid: true, allows_dimensions: false },
  ];

  // A plain non-bank journal so the Task 5 bank-posting guard fast-paths out and
  // only the document_number source-ref scan is exercised.
  const journalParams = {
    effective_date: "2026-07-20",
    title: "Wise settlement",
    document_number: "WISE:98765",
    postings: [
      { accounts_id: 4000, type: "D" as const, amount: 50 },
      { accounts_id: 4000, type: "C" as const, amount: 50 },
    ],
  };

  function setup(options: { existingJournals?: unknown[] } = {}) {
    const create = vi.fn().mockResolvedValue({ created_object_id: 555 });
    const listAll = vi.fn().mockResolvedValue(options.existingJournals ?? []);
    const { api, handler } = getCrudToolHarness("create_journal", {
      journals: { create, listAll },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue(accounts),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
      },
    });
    return { api, handler, create, listAll };
  }

  it("warns when a LIVE journal already carries the same document_number, still creating", async () => {
    const { handler, create } = setup({
      existingJournals: [
        { id: 321, effective_date: "2026-07-01", document_number: "WISE:98765", is_deleted: false, registered: true },
      ],
    });

    const result = await handler(journalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as { warnings?: string[] };

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload.warnings).toEqual(
      expect.arrayContaining(["source reference already used by journal 321"]),
    );
  });

  // FIX 5: the advisory is for stable SOURCE references (WISE:/LY:/BANK:…), not
  // plain document numbers that are legitimately reused. A prefix-less number
  // shared with a live journal must NOT warn — and must not even scan.
  it("does NOT warn (or scan) for a plain, non-source-ref document_number shared with a live journal", async () => {
    const { handler, create, listAll } = setup({
      existingJournals: [
        { id: 321, effective_date: "2026-07-01", document_number: "INV-100", is_deleted: false, registered: true },
      ],
    });

    const result = await handler({ ...journalParams, document_number: "INV-100" }) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(listAll).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty("warnings");
  });

  it("does NOT warn when the only journal with that document_number is deleted", async () => {
    const { handler, create } = setup({
      existingJournals: [
        { id: 321, effective_date: "2026-07-01", document_number: "WISE:98765", is_deleted: true, registered: true },
      ],
    });

    const result = await handler(journalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("warnings");
  });

  it("does NOT warn when no journal shares the document_number", async () => {
    const { handler, create } = setup({
      existingJournals: [
        { id: 321, effective_date: "2026-07-01", document_number: "WISE:00000", is_deleted: false, registered: true },
      ],
    });

    const result = await handler(journalParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("warnings");
  });

  it("does NOT scan when no document_number is provided", async () => {
    const { handler, create, listAll } = setup();
    const { document_number: _omit, ...noDocParams } = journalParams;

    const result = await handler(noDocParams) as { content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;

    expect(create).toHaveBeenCalledTimes(1);
    expect(listAll).not.toHaveBeenCalled();
    expect(payload).not.toHaveProperty("warnings");
  });

  it("documents the source-reference intent in the document_number param description", () => {
    const { options } = getCrudToolHarness("create_journal");
    const schema = (options.inputSchema ?? {}) as Record<string, { description?: string }>;
    expect(schema.document_number?.description).toContain("stable source reference");
    expect(schema.document_number?.description).toContain("duplicate detection");
  });
});

describe("P17 create_client legal-entity identity gate", () => {
  beforeEach(() => vi.mocked(logAudit).mockClear());

  it("creates a legal entity with a checksum-valid Estonian registry code", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 5 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    await handler({ name: "Acme OÜ", is_client: false, is_supplier: true, is_physical_entity: false, code: "17133416" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("creates an explicit natural person with no registry code", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 6 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    await handler({ name: "Jaan Tamm", is_client: false, is_supplier: true, is_physical_entity: true });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses a legal entity with a missing registry code, creating nothing", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 7 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    const result = await handler({ name: "Acme OÜ", is_client: false, is_supplier: true, is_physical_entity: false }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "legal_entity_identity_required" });
    expect(create).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("refuses a legal entity with a checksum-invalid registry code", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 8 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    const result = await handler({ name: "Acme OÜ", is_client: false, is_supplier: true, is_physical_entity: false, code: "12345679" }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a VAT-only legal entity (VAT is not a legal-entity identity)", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 9 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    const result = await handler({ name: "Acme OÜ", is_client: false, is_supplier: true, is_physical_entity: false, invoice_vat_no: "EE100731910" }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a foreign legal entity without operator attestation", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 10 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    const result = await handler({ name: "Nonprofit Foreign LLC", is_client: false, is_supplier: true, is_physical_entity: false, cl_code_country: "USA" }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a foreign legal entity with explicit operator attestation", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 11 });
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    await handler({ name: "Nonprofit Foreign LLC", is_client: false, is_supplier: true, is_physical_entity: false, cl_code_country: "USA", foreign_identity_attested: true });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("confirm_transaction receipt-client alignment", () => {
  const SALE_DISTRIBUTION = [{ related_table: "sale_invoices", related_id: 77, amount: 1488 }];
  const PAYER_CLIENT = 2309260;
  const INVOICE_CLIENT = 2327264;

  function registrationJournal(overrides: Record<string, unknown> = {}) {
    return {
      id: 28013080,
      clients_id: INVOICE_CLIENT,
      title: "Laekumine nr 1, LHV",
      effective_date: "2026-09-10",
      operation_type: "TRANSACTION",
      operations_id: 1,
      registered: true,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: 500, type: "D", amount: 1488 },
        { accounts_id: 1210, type: "C", amount: 1488 },
      ],
      ...overrides,
    };
  }

  function confirmedTransaction(clientsId: number) {
    return {
      id: 1,
      accounts_id: 1020,
      accounts_dimensions_id: 500,
      type: "D",
      amount: 1488,
      cl_currencies_id: "EUR",
      date: "2026-09-10",
      status: "CONFIRMED",
      clients_id: clientsId,
      items: [{ accounts_id: 1020, relation_table: "sale_invoices", relation_id: 77, amount: 1488 }],
    };
  }

  function alignmentHarness(overrides: {
    journals?: unknown[];
    listAllJournals?: ReturnType<typeof vi.fn>;
    txAfter?: unknown;
    confirm?: ReturnType<typeof vi.fn>;
  } = {}) {
    return getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn()
          .mockResolvedValueOnce(confirmedTransaction(PAYER_CLIENT))
          .mockResolvedValue(overrides.txAfter ?? confirmedTransaction(INVOICE_CLIENT)),
        update: vi.fn().mockResolvedValue({}),
        confirm: overrides.confirm ?? vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      },
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 77, clients_id: INVOICE_CLIENT, receivable_accounts_id: 1210 }),
      },
      journals: {
        listAll: overrides.listAllJournals
          ?? vi.fn().mockResolvedValue(overrides.journals ?? [registrationJournal()]),
        get: vi.fn().mockResolvedValue(registrationJournal()),
      },
    });
  }

  beforeEach(() => vi.mocked(logAudit).mockClear());

  it("returns the linked-invoice client mismatch as a structured tool error", async () => {
    const mismatch = new LinkedInvoiceClientMismatchError({
      transactionId: 1,
      transactionClientsId: PAYER_CLIENT,
      invoiceTable: "sale_invoices",
      invoiceId: 77,
      invoiceClientsId: INVOICE_CLIENT,
    });
    const { api, handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue(confirmedTransaction(PAYER_CLIENT)),
        confirm: vi.fn().mockRejectedValue(mismatch),
      },
    });

    const result = await handler({ id: 1, distributions: SALE_DISTRIBUTION }) as {
      isError?: boolean; content: Array<{ text: string }>;
    };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      category: "linked_invoice_client_mismatch",
      transaction_id: 1,
      transaction_clients_id: PAYER_CLIENT,
      invoice_table: "sale_invoices",
      invoice_id: 77,
      invoice_clients_id: INVOICE_CLIENT,
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(vi.mocked(logAudit)).not.toHaveBeenCalled();
  });

  it.each(["foreign_missing_base","negative"])("B1 CRUD reports committed ledger proof failure for %s with actual IDs and no retry",async scenario=>{
    const journal=registrationJournal({cl_currencies_id:scenario==="negative"?"EUR":"USD",postings:[
      {accounts_id:1020,accounts_dimensions_id:500,type:"D",amount:scenario==="negative"?-1488:1488,cl_currencies_id:scenario==="negative"?"EUR":"USD"},
      {accounts_id:1210,type:"C",amount:scenario==="negative"?-1488:1488,cl_currencies_id:scenario==="negative"?"EUR":"USD"},
    ]});
    const confirm=vi.fn().mockResolvedValue({code:200,messages:[]});
    const {handler}=alignmentHarness({journals:[journal],confirm});
    const result=await handler({id:1,distributions:SALE_DISTRIBUTION}) as {isError?:boolean;content:Array<{text:string}>};
    expect(confirm).toHaveBeenCalledTimes(1);expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({category:"ledger_posting_mismatch",mutation_occurred:true,automatic_retry_forbidden:true,accounting_status:"needs_review",transaction_id:1,journal_id:28013080,
      details:{amount_proof_reason:scenario==="negative"?"nominal_amount_nonpositive_or_invalid":"foreign_eur_base_unavailable"}});
  });

  it("passes the reassignment approval through and audits the client change", async () => {
    const { api, handler } = alignmentHarness();

    const result = await handler({
      id: 1,
      distributions: SALE_DISTRIBUTION,
      reassign_client_to_invoice: true,
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBeUndefined();
    expect(api.transactions.confirm).toHaveBeenCalledWith(1, [
      { related_table: "sale_invoices", related_id: 77, amount: 1488 },
    ], { reassignClientToInvoice: true });
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      tool: "confirm_transaction",
      details: expect.objectContaining({
        clients_id_before: PAYER_CLIENT,
        clients_id_after: INVOICE_CLIENT,
        ledger_check: "ok",
      }),
    }));
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      ok: true,
      action: "confirmed",
      clients_id_before: PAYER_CLIENT,
      clients_id_after: INVOICE_CLIENT,
      registration_journal_id: 28013080,
    });
  });

  it("omits the client-change audit fields when the ids were already equal", async () => {
    const { handler } = getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue(confirmedTransaction(INVOICE_CLIENT)),
        confirm: vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      },
      saleInvoices: {
        get: vi.fn().mockResolvedValue({ id: 77, clients_id: INVOICE_CLIENT, receivable_accounts_id: 1210 }),
      },
      journals: {
        listAll: vi.fn().mockResolvedValue([registrationJournal()]),
        get: vi.fn().mockResolvedValue(registrationJournal()),
      },
    });

    await handler({ id: 1, distributions: SALE_DISTRIBUTION, reassign_client_to_invoice: true });

    const details = vi.mocked(logAudit).mock.calls[0]![0].details as Record<string, unknown>;
    expect(details).not.toHaveProperty("clients_id_before");
    expect(details).not.toHaveProperty("clients_id_after");
  });

  it("reports a wrong-client ledger entry as a committed mutation that needs reversing", async () => {
    const { handler } = alignmentHarness({
      journals: [registrationJournal({ clients_id: PAYER_CLIENT })],
      txAfter: confirmedTransaction(PAYER_CLIENT),
    });

    const result = await handler({ id: 1, distributions: SALE_DISTRIBUTION }) as {
      isError?: boolean; content: Array<{ text: string }>;
    };

    expect(result.isError).toBe(true);
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, unknown>;
    expect(payload).toMatchObject({
      category: "ledger_client_mismatch",
      mutation_occurred: true,
      transaction_id: 1,
      journal_id: 28013080,
      transaction_clients_id: PAYER_CLIENT,
      invoice_clients_id: INVOICE_CLIENT,
      next_action: "invalidate_transaction 1, then confirm_transaction again with reassign_client_to_invoice: true",
    });
    expect(payload.error).toContain("IS confirmed");
    // The confirm itself is still audited — the mutation did happen.
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      action: "CONFIRMED",
      details: expect.objectContaining({ ledger_check: "ledger_client_mismatch" }),
    }));
  });

  it("reports a missing registration journal after a committed confirm", async () => {
    const { handler } = alignmentHarness({ journals: [] });

    const result = await handler({ id: 1, distributions: SALE_DISTRIBUTION }) as {
      isError?: boolean; content: Array<{ text: string }>;
    };

    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({
      category: "registration_journal_not_found",
      mutation_occurred: true,
      transaction_id: 1,
    });
  });

  it("warns instead of failing when the ledger check itself cannot run", async () => {
    const { handler } = alignmentHarness({
      listAllJournals: vi.fn().mockRejectedValue(new HttpError("fetch failed", "network", "GET", "/journals")),
    });

    const result = await handler({ id: 1, distributions: SALE_DISTRIBUTION }) as {
      isError?: boolean; content: Array<{ text: string }>;
    };

    expect(result.isError).toBeUndefined();
    const payload = parseMcpResponse(result.content[0]!.text) as { ok: boolean; warnings: string[] };
    expect(payload.ok).toBe(true);
    expect(payload.warnings[0]).toContain("IS confirmed");
    expect(payload.warnings[0]).toContain("could not run");
  });
});

describe("confirm_transaction inter-account duplicate guard (MEDIUM-4)", () => {
  // Real transfer LHV (dim 100) -> SEB (dim 200), already booked by journal 9
  // (e.g. the SEB mirror leg was confirmed first). Confirming the LHV row
  // against SEB would book it a second time.
  const bookedTransfer = {
    id: 9, registered: true, is_deleted: false, effective_date: "2026-03-20", title: "Transfer", document_number: null,
    postings: [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 500, is_deleted: false },
      { accounts_id: 1020, accounts_dimensions_id: 200, type: "D", amount: 500, is_deleted: false },
    ],
  };

  function interAccountHarness(journals: unknown[], txOverrides: Record<string, unknown> = {}) {
    return getCrudToolHarness("confirm_transaction", {
      transactions: {
        get: vi.fn().mockResolvedValue({ id: 31, clients_id: 5, type: "C", amount: 500, date: "2026-03-21", accounts_dimensions_id: 100, ...txOverrides }),
        listAll: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({}),
        confirm: vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      },
      readonly: {
        getAccounts: vi.fn().mockResolvedValue([{ id: 1020, account_code: "1020", allows_dimensions: true, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([
          { id: 100, accounts_id: 1020, is_deleted: false, title_est: "LHV" },
          { id: 200, accounts_id: 1020, is_deleted: false, title_est: "SEB" },
        ]),
        getBankAccounts: vi.fn().mockResolvedValue([
          { id: 1, accounts_dimensions_id: 100 },
          { id: 2, accounts_dimensions_id: 200 },
        ]),
      },
      journals: { listAllWithPostings: vi.fn().mockResolvedValue(journals), listAll: vi.fn().mockResolvedValue([]) },
    });
  }

  const args = { id: 31, distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: 200, amount: 500 }] };

  function camtHarness(distributions = args.distributions) {
    const row = { status: "PROJECT", description: "[e-arveldaja-mcp:camt iban=EE123]", cl_currencies_id: "EUR" };
    const { api, handler } = interAccountHarness([bookedTransfer], row);
    api.readonly.getBankAccounts.mockResolvedValue([
      { id: 1, accounts_dimensions_id: 100, account_no: "EE111" },
      { id: 2, accounts_dimensions_id: 200, account_no: "EE222" },
    ]);
    const patch = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const real = new TransactionsApi({
      cacheNamespace: "manual-camt", get: () => api.transactions.get(31), patch,
    } as unknown as HttpClient);
    api.transactions.confirm.mockImplementation(real.confirm.bind(real));
    const call = async (digest?: string) => {
      const response = await handler({ ...args, distributions, camt_review_digest: digest }) as { content: Array<{ text: string }> };
      return parseToolPayload<{ category?: string; camt_review_digest?: string; next_action?: string }>(response.content[0]!.text);
    };
    return { api, patch, call };
  }

  it.each([{ bank_accounts_id: 2 }, { accounts_id: 1030 }])("withholds CAMT approval for an inconsistent source %j", async fields => {
    const { api, call, patch } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([]);
    api.transactions.get.mockResolvedValue({ ...await api.transactions.get(31), ...fields });
    expect((await call()).camt_review_digest).toBeUndefined();
    expect(patch).not.toHaveBeenCalled();
  });

  it.each(["bank identity", "IBAN", "ambiguous link"])("rechecks the CAMT %s under the same GL dimension", async change => {
    const { api, patch, call } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([]);
    const source = { id: 1, accounts_dimensions_id: 100, account_no: "EE111" };
    const target = { id: 2, accounts_dimensions_id: 200, account_no: "EE222" };
    api.readonly.getBankAccounts.mockResolvedValue([source, target]);
    const first = await call();
    expect(first.camt_review_digest).toBeDefined();
    api.readonly.getBankAccounts.mockResolvedValue([source, change === "IBAN" ? { ...target, account_no: "EE333" } :
      change === "bank identity" ? { ...target, id: 3 } : target, ...(change === "ambiguous link" ? [{ ...target, id: 4 }] : [])]);
    await call(first.camt_review_digest);
    expect(patch).not.toHaveBeenCalled();
  });

  it("holds repeated CAMT target dimensions that would hide the full mirror amount", async () => {
    const { call, patch } = camtHarness([200, 300].map(amount => ({ ...args.distributions[0]!, amount })));
    const first = await call();
    expect(first.camt_review_digest).toBeUndefined();
    expect(first.next_action).toContain("one consolidated distribution");
    const refusal = await call("a".repeat(64));
    expect(patch).not.toHaveBeenCalled();
    expect(refusal.next_action).toContain("one consolidated distribution");
  });

  // Each leg's confirm registers the whole transfer (one journal touching both banks), so the hint texts say
  // "confirm only one leg". Row 31 left LHV, row 41 is the same money arriving on SEB, row 32 is another LHV payment.
  describe("the second leg after the first", () => {
    function ledger() {
      const row = (id: number, dim: number, type: "C" | "D", dir: "DBIT" | "CRDT") => ({
        id, status: "PROJECT", is_deleted: false, clients_id: 5, type, amount: 500, cl_currencies_id: "EUR", date: "2026-03-20",
        accounts_dimensions_id: dim, description: `Transfer [source_direction=${dir}]`,
      });
      const rows = [row(31, 100, "C", "DBIT"), row(32, 100, "C", "DBIT"), row(41, 200, "D", "CRDT")];
      const journals: unknown[] = [];
      const { api, handler } = interAccountHarness(journals);
      api.transactions.get.mockImplementation(async (id: number) => rows.find(candidate => candidate.id === id));
      api.transactions.listAll.mockImplementation(async () => rows);
      api.transactions.confirm.mockImplementation(async (id: number, [line]: Array<{ related_sub_id: number; amount: number }>) => {
        const tx = rows.find(candidate => candidate.id === id)!;
        tx.status = "CONFIRMED";
        journals.push({
          id: 900 + id, registered: true, is_deleted: false, effective_date: tx.date, title: "Transfer", document_number: null,
          operation_type: "TRANSACTION", operations_id: id,
          postings: [
            { accounts_id: 1020, accounts_dimensions_id: tx.accounts_dimensions_id, type: tx.type, amount: tx.amount, is_deleted: false },
            { accounts_id: 1020, accounts_dimensions_id: line!.related_sub_id, type: tx.type === "C" ? "D" : "C", amount: line!.amount, is_deleted: false },
          ],
        });
        return { code: 200, messages: [] };
      });
      const confirm = async (id: number, target: number, block?: boolean) => {
        const response = await handler({
          id, distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: target, amount: 500 }],
          ...(block ? { block_on_duplicate: true } : {}),
        }) as { content: Array<{ text: string }> };
        return parseToolPayload<{ category?: string; conflicting_journal_ids?: number[]; existing_inter_account_journal_ids?: number[]; warnings?: string[] }>(response.content[0]!.text);
      };
      return { journals, confirm };
    }

    it("is refused without any flag, and nothing is registered", async () => {
      const { journals, confirm } = ledger();
      await confirm(31, 200);
      expect(await confirm(41, 100)).toMatchObject({ category: "possible_duplicate_posting", conflicting_journal_ids: [931] });
      expect(journals).toHaveLength(1);
      // Another LHV payment is its own transfer: the journal registers row 31 of the same account.
      await confirm(32, 200);
      expect(journals).toHaveLength(2);
    });

    it("is refused with block_on_duplicate: true, and nothing is registered", async () => {
      const { journals, confirm } = ledger();
      await confirm(31, 200, true);
      const second = await confirm(41, 100, true);
      expect(second).toMatchObject({ category: "possible_duplicate_posting", conflicting_journal_ids: [931] });
      expect(journals).toHaveLength(1);
    });

    it("block_on_duplicate: true also refuses a separate transfer of the same amount and date", async () => {
      const { journals, confirm } = ledger();
      await confirm(31, 200, true);
      expect(await confirm(32, 200, true)).toMatchObject({ category: "possible_duplicate_posting", conflicting_journal_ids: [931] });
      expect(journals).toHaveLength(1);
    });
  });

  it("retains duplicate evidence in the initial CAMT refusal and gives no bypass advice on a digest retry", async () => {
    const { api, call, patch } = camtHarness();
    const refusal = await call();
    expect(refusal.camt_review_digest).toBeUndefined();
    expect(refusal).toMatchObject({ category: "camt_marker_unverified",
      existing_inter_account_journal_ids: [9], conflicting_journal_ids: [9] });
    api.journals.listAllWithPostings.mockResolvedValue([]);
    const clean = await call();
    expect(clean.camt_review_digest).toBeDefined();
    api.journals.listAllWithPostings.mockResolvedValue([bookedTransfer]);
    const retry = await call(clean.camt_review_digest);
    expect(retry.category).toBe("possible_duplicate_posting");
    expect(retry.next_action).not.toContain("without block_on_duplicate");
    expect(patch).not.toHaveBeenCalled();
  });

  it("a journal that differs only as a fee can is a warning the CAMT digest acknowledges", async () => {
    const transfer = (id: number, amount: number) => ({ ...bookedTransfer, id, postings: [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount }, { accounts_id: 1020, accounts_dimensions_id: 200, type: "D", amount },
    ] });
    const { api, call, patch } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([transfer(9, 490)]);
    const first = await call() as { camt_review_digest?: string; warnings?: string[]; fee_differing_journal_ids?: number[] };
    expect(first.fee_differing_journal_ids).toEqual([9]);
    expect(first.warnings?.join(" ")).toContain("journal(s) 9 already move a slightly different amount");
    expect(first.camt_review_digest).toBeDefined();
    // Another such journal appeared after the review: the owner has not seen it.
    api.journals.listAllWithPostings.mockResolvedValue([transfer(9, 490), transfer(10, 495)]);
    const second = await call(first.camt_review_digest);
    expect(patch).not.toHaveBeenCalled();
    expect(second.camt_review_digest).toBeDefined();
    expect(second.camt_review_digest).not.toBe(first.camt_review_digest);
    // An exact duplicate still refuses.
    api.journals.listAllWithPostings.mockResolvedValue([transfer(9, 490), transfer(10, 495), bookedTransfer]);
    expect((await call(second.camt_review_digest)).category).toBe("possible_duplicate_posting");
    expect(patch).not.toHaveBeenCalled();
    api.journals.listAllWithPostings.mockResolvedValue([transfer(9, 490), transfer(10, 495)]);
    await call(second.camt_review_digest);
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("a journal that differs as an exchange rate can is bound to the CAMT digest and worded as not yet confirmed", async () => {
    const booked = (id: number, amount: number) => ({ ...bookedTransfer, id, operation_type: "TRANSACTION", operations_id: 70 + id, postings: [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount }, { accounts_id: 1020, accounts_dimensions_id: 200, type: "D", amount },
    ] });
    const { api, call, patch } = camtHarness();
    const rows = await api.transactions.listAll() as Array<Record<string, unknown>>;
    api.transactions.listAll.mockResolvedValue([...rows, ...[79, 80].map(id => ({
      id, status: "CONFIRMED", is_deleted: false, type: "D", date: bookedTransfer.effective_date, amount: 540, base_amount: 500,
      cl_currencies_id: "USD", accounts_dimensions_id: 200,
    }))]);
    api.journals.listAllWithPostings.mockResolvedValue([booked(9, 500.05)]);
    const first = await call() as { camt_review_digest?: string; warnings?: string[]; exchange_differing_journal_ids?: number[] };
    expect(first.exchange_differing_journal_ids).toEqual([9]);
    // Nothing is confirmed yet, so the warning must not say it is.
    expect(first.warnings?.join(" ")).toContain("confirming books it twice");
    expect(first.warnings?.join(" ")).not.toContain("now booked twice");
    expect(first.camt_review_digest).toBeDefined();
    // Another such journal appeared after the review: the owner has not seen it.
    api.journals.listAllWithPostings.mockResolvedValue([booked(9, 500.05), booked(10, 500.04)]);
    const second = await call(first.camt_review_digest);
    expect(patch).not.toHaveBeenCalled();
    expect(second.camt_review_digest).toBeDefined();
    expect(second.camt_review_digest).not.toBe(first.camt_review_digest);
    await call(second.camt_review_digest);
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("binds a CAMT digest to the bank map when the other bank uses a different GL", async () => {
    const { api, call, patch } = camtHarness([{ ...args.distributions[0]!, related_id: 1030 }]);
    api.journals.listAllWithPostings.mockResolvedValue([]);
    api.readonly.getAccounts.mockResolvedValue([1020, 1030].map(id => ({ id, allows_dimensions: true, is_valid: true })));
    api.readonly.getAccountDimensions.mockResolvedValue([{ id: 100, accounts_id: 1020 }, { id: 200, accounts_id: 1030 }]);
    const { camt_review_digest } = await call();
    expect(camt_review_digest).toBeDefined();
    api.readonly.getBankAccounts.mockResolvedValue([{ id: 1, accounts_dimensions_id: 100 }]);
    expect((await call(camt_review_digest)).category).toBe("duplicate_scan_unavailable");
    expect((await call()).camt_review_digest).toBeUndefined();
    expect(patch).not.toHaveBeenCalled();
  });

  it.each(["dimensions", "empty mapping", "account dimensions", "journal", "debit", "credit"] as const)("fails closed if a CAMT digest duplicate scan is unavailable at %s", async stage => {
    const { api, call, patch } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([]);
    api.journals.listAllWithPostings.mockRejectedValueOnce(new Error("offline"));
    expect((await call()).camt_review_digest).toBeUndefined();
    const { camt_review_digest } = await call();
    expect(camt_review_digest).toBeDefined();
    if (stage === "dimensions") api.readonly.getBankAccounts.mockRejectedValueOnce(new Error("offline"));
    else if (stage === "empty mapping") api.readonly.getBankAccounts.mockResolvedValueOnce([]);
    else if (stage === "account dimensions") api.readonly.getAccountDimensions.mockRejectedValueOnce(new Error("offline"));
    else {
      const journals = api.journals.listAllWithPostings.mockResolvedValue([]);
      if (stage !== "journal") journals.mockResolvedValueOnce([]);
      if (stage === "credit") journals.mockResolvedValueOnce([]);
      journals.mockRejectedValueOnce(new Error("offline"));
    }
    const retry = await call(camt_review_digest);
    expect(patch).not.toHaveBeenCalled();
    expect(retry.category).toBe("duplicate_scan_unavailable");
    expect(api.transactions.withConfirmLock).toHaveBeenCalledWith(31, expect.any(Function));
  });

  it("allows a clean manual CAMT retry after checking both bank sides under the transaction lock", async () => {
    const { api, call, patch } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([]);
    const { camt_review_digest } = await call();
    expect(camt_review_digest).toBeDefined();
    api.journals.listAllWithPostings.mockClear();
    await call(camt_review_digest);
    expect(api.journals.listAllWithPostings).toHaveBeenCalledTimes(3);
    expect(api.transactions.withConfirmLock.mock.invocationCallOrder[0]!).toBeLessThan(api.journals.listAllWithPostings.mock.invocationCallOrder[0]!);
    expect(patch).toHaveBeenCalledWith("/transactions/31/register", args.distributions);
  });

  it.each(["ambiguous", "invalid date", "different date", "missing amount"] as const)("holds an incomplete CAMT scan on %s", async stage => {
    const { api, call, patch } = camtHarness();
    api.journals.listAllWithPostings.mockResolvedValue([]);
    const { camt_review_digest } = await call();
    expect(camt_review_digest).toBeDefined();
    const resolver = vi.spyOn(BookingGuard.prototype, "resolveInterAccount");
    try {
      if (stage === "ambiguous") resolver.mockReturnValueOnce({ status: "ambiguous_refless" });
      else api.transactions.get.mockResolvedValueOnce({
        ...await api.transactions.get(31),
        ...(stage === "missing amount" ? { amount: null } : { date: stage === "different date" ? "2026-03-05" : "bad" }),
      });
      const refusal = await call(camt_review_digest);
      expect(patch).not.toHaveBeenCalled();
      expect(["duplicate_scan_unavailable", "transaction_material_drift"]).toContain(refusal.category);
    } finally { resolver.mockRestore(); }
  });

  it("warns (Lane B, ±3 days) and confirms once the owner named the journal as another transfer", async () => {
    const { api, handler } = interAccountHarness([bookedTransfer]);
    const payload = parseMcpResponse(((await handler({ ...args, acknowledged_duplicate_journal_ids: [9] })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(payload.existing_inter_account_journal_ids ?? payload.extra?.existing_inter_account_journal_ids).toEqual([9]);
    expect((payload.warnings as string[]).some(w => /inter-account journal/.test(w))).toBe(true);
  });

  it("refuses before any mutation with block_on_duplicate", async () => {
    const { api, handler } = interAccountHarness([bookedTransfer]);
    const result = await handler({ ...args, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    const refusal = parseMcpResponse(result.content[0]!.text) as { next_action?: string };
    expect(refusal).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: [9],
      existing_inter_account_journal_ids: [9],
    });
    // Disabling the guard is never offered as an alternative to verification (Astra T1).
    expect(refusal.next_action).not.toContain("to proceed with an advisory warning");
    expect(refusal.next_action).toContain("owner explicitly approves the separate booking");
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("confirms nothing when the transaction cannot be read for the check", async () => {
    const { api, handler } = interAccountHarness([bookedTransfer]);
    api.transactions.get.mockRejectedValueOnce(new Error("network"));
    const result = await handler(args) as { isError?: boolean; content: Array<{ text: string }> };
    const payload = parseMcpResponse(result.content[0]!.text) as any;
    expect(payload).toMatchObject({ category: "duplicate_scan_unavailable", register_attempted: false, mutation_occurred: false });
    expect(payload.next_action).toContain("Send the same confirm again later");
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("confirms silently when no transfer is booked yet, even with block_on_duplicate", async () => {
    const { api, handler } = interAccountHarness([]);
    const payload = parseMcpResponse(((await handler({ ...args, block_on_duplicate: true })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(payload.warnings).toBeUndefined();
  });

  // A one-sided bank posting on the TARGET dimension (SEB, dim 200) on its
  // CREDIT side: the same side an incoming LHV row would hand SEB, the opposite
  // of what an outgoing LHV row would.
  const targetCreditPosting = {
    id: 12, registered: true, is_deleted: false, effective_date: "2026-03-21", title: "Manual SEB entry", document_number: null,
    postings: [
      { accounts_id: 1020, accounts_dimensions_id: 200, type: "C", amount: 500, is_deleted: false },
      { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 500, is_deleted: false },
    ],
  };

  it("scans both target posting sides for an unsigned row whose direction is unknown", async () => {
    // An unsigned stored "C" proves nothing, so the row's side is unknown.
    const { api, handler } = interAccountHarness([targetCreditPosting]);
    const payload = parseMcpResponse(((await handler(args)) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    const suspects = (payload.possible_duplicate_postings ?? payload.extra?.possible_duplicate_postings) as Array<{ journal_id: number }>;
    expect(suspects.map(s => s.journal_id)).toEqual([12]);

    const blocked = await handler({ ...args, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: [12],
    });
  });

  it("scans only the opposite target side for a signed outgoing row", async () => {
    const { api, handler } = interAccountHarness([targetCreditPosting], {
      description: "Transfer to SEB\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]",
    });
    const payload = parseMcpResponse(((await handler({ ...args, block_on_duplicate: true })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(payload).not.toHaveProperty("possible_duplicate_postings");
    expect(payload.warnings).toBeUndefined();
  });

  // Another LHV statement row (transaction 40, bank reference LHV-REF-1) was
  // confirmed against SEB three days later: the journal registers that row, so it
  // does not refuse, but it stays a suspect of the ±7 day posting scan. This row carries LHV-REF-2.
  const otherLhvRegistration = {
    id: 14, registered: true, is_deleted: false, effective_date: "2026-03-24", title: "LHV to SEB", document_number: null,
    operation_type: "TRANSACTION", operations_id: 40,
    postings: [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 500, is_deleted: false },
      { accounts_id: 1020, accounts_dimensions_id: 200, type: "D", amount: 500, is_deleted: false },
    ],
  };
  const otherLhvTx = {
    id: 40, status: "CONFIRMED", is_deleted: false, type: "C", amount: 500, date: "2026-03-24",
    accounts_dimensions_id: 100, cl_currencies_id: "EUR", bank_ref_number: "LHV-REF-1",
  };
  type ConfirmedTransactionPayload = {
    warnings?: string[];
    possible_duplicate_postings?: Array<{ journal_id: number; distinct_source_reference?: true }>;
    extra?: { possible_duplicate_postings?: Array<{ journal_id: number; distinct_source_reference?: true }> };
  };

  it("annotates a suspect with a different CAMT reference on the same bank and still refuses with block_on_duplicate", async () => {
    const { api, handler } = interAccountHarness([otherLhvRegistration], { bank_ref_number: "LHV-REF-2" });
    Object.assign(api.transactions, { listAll: vi.fn().mockResolvedValue([otherLhvTx]) });

    const payload = parseMcpResponse(((await handler(args)) as { content: Array<{ text: string }> }).content[0]!.text) as ConfirmedTransactionPayload;
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    const suspects = payload.possible_duplicate_postings ?? payload.extra?.possible_duplicate_postings;
    expect(suspects).toEqual([expect.objectContaining({ journal_id: 14, distinct_source_reference: true })]);
    expect(payload.warnings?.some(w => w.startsWith("Likely a different movement (different source reference): journal 14 "))).toBe(true);

    const blocked = await handler({ ...args, block_on_duplicate: true }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(blocked.isError).toBe(true);
    expect(parseMcpResponse(blocked.content[0]!.text)).toMatchObject({
      category: "possible_duplicate_posting",
      conflicting_journal_ids: [14],
    });
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
  });

  it("keeps the same CAMT reference a plain suspect", async () => {
    const { api, handler } = interAccountHarness([otherLhvRegistration], { bank_ref_number: "LHV-REF-1" });
    Object.assign(api.transactions, { listAll: vi.fn().mockResolvedValue([otherLhvTx]) });
    const payload = parseMcpResponse(((await handler(args)) as { content: Array<{ text: string }> }).content[0]!.text) as ConfirmedTransactionPayload;
    const suspects = payload.possible_duplicate_postings ?? payload.extra?.possible_duplicate_postings;
    expect(suspects).toEqual([expect.objectContaining({ journal_id: 14 })]);
    expect(suspects![0]).not.toHaveProperty("distinct_source_reference");
  });
});

// ---------------------------------------------------------------------------
// CRUD remediation: M1 / M4 / N5 / M5 / F3 and minors
// ---------------------------------------------------------------------------

describe("M1 update_transaction preserves importer markers", () => {
  function harness(stored: Record<string, unknown>) {
    const update = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const get = vi.fn().mockResolvedValue({ id: 9, ...stored });
    const h = getCrudToolHarness("update_transaction", { transactions: { update, get } });
    return { ...h, update, get };
  }

  it("reads the stored row fresh before merging", async () => {
    const { api, handler, get } = harness({ description: "x" });
    await handler({ id: 9, data: { description: "y" } });
    expect(api.transactions.invalidateListCache).toHaveBeenCalled();
    expect(vi.mocked(api.transactions.invalidateListCache).mock.invocationCallOrder[0]!)
      .toBeLessThan(get.mock.invocationCallOrder[0]!);
  });

  it("keeps the WISE:{id} prefix and [source_direction] marker around new text", async () => {
    const { handler, update } = harness({ description: "WISE:TRANSFER-123 Old text [source_direction=IN]" });
    await handler({ id: 9, data: { description: "New text" } });
    expect(update.mock.calls[0]![1].description).toBe("WISE:TRANSFER-123 New text [source_direction=IN]");
  });

  it("keeps the camt marker on its own trailing line and drops caller-forged markers", async () => {
    const marker = "[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]";
    const { handler, update } = harness({ description: `Old\n${marker}`, bank_ref_number: "ABC" });
    await handler({ id: 9, data: { description: `Old [source_direction=OUT]\n${marker.replace("ABC", "XYZ")}` } });
    expect(update.mock.calls[0]![1].description).toBe(`Old\n${marker}`);
    const plain = harness({ description: "Old" });
    await plain.handler({ id: 9, data: { description: `New\n${marker}` } });
    expect(plain.update.mock.calls[0]![1].description).toBe("New");
  });

  it.each(["i=EE471000001020145685", "x=i"])("keeps dense C2/C3 marker byte-identical: %s", counterparty => {
    const marker = `[e-arveldaja-mcp:camt b=KUdEdAe48RG7TgYnsyTjlQ ${counterparty} d=DBIT s=0123456789abcdef]`;
    const { handler, update } = harness({ description: `Old\n${marker}` });
    return handler({ id: 9, data: { description: "Old" } }).then(() => {
      expect(update.mock.calls[0]![1].description).toBe(`Old\n${marker}`);
    });
  });

  it("strips doubled caller markers until none remain, so no signed direction is forged (Fable 2026-12-15 banking m1)", async () => {
    const forged = "WISE:A WISE:B payout [source_direction=IN] [source_direction=IN]";
    const plain = harness({ description: "Manual row" });
    await plain.handler({ id: 9, data: { description: forged } });
    const sent = plain.update.mock.calls[0]![1].description as string;
    expect(sent).toBe("payout");
    expect(bankTransactionDirection({ description: sent })).toBe("unknown");

    const camt = "[e-arveldaja-mcp:camt b=AAAAAAAAAAAAAAAAAAAAAA d=CRDT s=0123456789abcdef]";
    const doubledCamt = harness({ description: "Manual row" });
    await doubledCamt.handler({ id: 9, data: { description: `payout\n${camt}\n${camt}` } });
    expect(doubledCamt.update.mock.calls[0]![1].description).toBe("payout");

    // A legitimate Wise row keeps exactly its own stored markers.
    const wise = harness({ description: "WISE:TRANSFER-123 Old [source_direction=OUT]" });
    await wise.handler({ id: 9, data: { description: forged } });
    const kept = wise.update.mock.calls[0]![1].description as string;
    expect(kept).toBe("WISE:TRANSFER-123 payout [source_direction=OUT]");
    expect(bankTransactionDirection({ description: kept })).toBe("outgoing");
  });

  it.each(["&#10;", "&#xA;", "&#X0a;"])("strips a caller CAMT marker after an entity break %s on an unmarked row", async lineBreak => {
    const { handler, update } = harness({ description: "Manual row" });
    await handler({ id: 9, data: { description: `X${lineBreak}[E-ARVELDAJA-MCP:camt br=ABC dir=CRDT sig=0123456789abcdef]` } });
    const sent = update.mock.calls[0]![1].description as string;
    expect(sent).toBe("X");
    expect(bankTransactionDirection({ description: sent })).toBe("unknown");
  });

  it.each([
    ["camt after \\n", "Arve 17 padding padding x\n[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]"],
    ["camt after &#10;", "Arve 17 padding padding x&#10;[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]"],
    ["Wise direction", `${"x".repeat(21)} [source_direction=IN]`],
  ])("refuses a ref_number carrying importer-marker text on an unmarked row (%s)", async (_label, ref) => {
    for (const data of [{ description: null, ref_number: ref }, { ref_number: ref }]) {
      const { handler, update } = harness({ description: "Manual row" });
      const refused = await handler({ id: 9, data }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("invalid_ref_number");
      expect(update).not.toHaveBeenCalled();
    }
  });

  it("checks the description as stored after an over-cap ref_number is woven in", () => {
    // The weave never carries marker text (refused above); this pins the final
    // check on the woven description: an ordinary over-cap ref is woven and accepted.
    const result = buildTransactionMetadataUpdate({ description: "Manual row" } as never, { ref_number: "RF1234567890123456789012" });
    expect(result).toMatchObject({ ok: true, payload: { ref_number: "RF123456789012345678", description: "Manual row RF1234567890123456789012" } });
  });

  it("reads a stored marker after an entity break: kept on edit, byte-identical when sent back unchanged", async () => {
    const camt = "[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]";
    for (const stored of [`Arve 17&#10;${camt}`, "WISE:TRANSFER-1 Arve 17 [source_direction=IN]&#10;"]) {
      const same = harness({ description: stored, bank_ref_number: "ABC" });
      const unchanged = await same.handler({ id: 9, data: { description: stored } }) as { isError?: boolean };
      expect(unchanged.isError).toBeFalsy();
      expect(same.update.mock.calls[0]![1].description).toBe(stored);
    }
    // An edit of a CAMT row whose stored marker follows an entity break is still seen as a CAMT row.
    const camtEdit = harness({ description: `Arve 17&#10;${camt}`, bank_ref_number: "ABC" });
    const refused = await camtEdit.handler({ id: 9, data: { description: "Changed" } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("camt_identity_would_break");
    // A stored Wise direction after an entity break is kept on an edit; the caller's opposite one is dropped.
    const wise = harness({ description: "WISE:TRANSFER-1 Old [source_direction=OUT]&#10;" });
    await wise.handler({ id: 9, data: { description: "new [source_direction=IN]&#10;" } });
    const sent = wise.update.mock.calls[0]![1].description as string;
    expect(sent).toBe("WISE:TRANSFER-1 new [source_direction=OUT]");
    expect(bankTransactionDirection({ description: sent })).toBe("outgoing");
    // A Wise-marked description edit with an entity-break caller marker on an unmarked row is stripped.
    const plain = harness({ description: "Manual row" });
    await plain.handler({ id: 9, data: { description: "new [source_direction=IN]&#10;" } });
    expect(plain.update.mock.calls[0]![1].description).toBe("new");
  });

  it("refuses a non-trailing caller CAMT marker; a genuine CAMT row sent back unchanged keeps its marker", async () => {
    const marker = "[e-arveldaja-mcp:camt br=ABC dir=CRDT sig=0123456789abcdef]";
    const plain = harness({ description: "Manual row" });
    const refused = await plain.handler({ id: 9, data: { description: `X&#10;${marker}&#10;tail` } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("direction_marker_conflict");
    expect(plain.update).not.toHaveBeenCalled();

    const genuine = harness({ description: `Old\n${marker}`, bank_ref_number: "ABC" });
    await genuine.handler({ id: 9, data: { description: `Old\n${marker}` } });
    expect(genuine.update.mock.calls[0]![1].description).toBe(`Old\n${marker}`);
    // The caller's copy of the stored marker after an entity break is replaced by the stored one.
    const entity = harness({ description: `Old\n${marker}`, bank_ref_number: "ABC" });
    await entity.handler({ id: 9, data: { description: `Old&#10;${marker}` } });
    expect(entity.update.mock.calls[0]![1].description).toBe(`Old\n${marker}`);
    // A genuine row whose bank text held a (escaped) marker-like line is not refused when sent back unchanged.
    const escaped = `Old\n\\[e-arveldaja-mcp:camt x]\n${marker}`;
    const bodyMarker = harness({ description: escaped, bank_ref_number: "ABC" });
    await bodyMarker.handler({ id: 9, data: { description: escaped } });
    expect(bodyMarker.update.mock.calls[0]![1].description).toBe(escaped);
  });

  it("stripImporterMarkers removes every marker layer", () => {
    expect(stripImporterMarkers("WISE:A WISE:B payout [source_direction=IN] [source_direction=IN]", { wisePrefix: true }).text).toBe("payout");
    expect(stripImporterMarkers("WISE:A payout [source_direction=IN] [source_direction=OUT]")).toEqual({
      text: "WISE:A payout", markerDirections: ["outgoing", "incoming"],
    });
  });

  it("keeps only the markers when the description is cleared", async () => {
    const { handler, update } = harness({ description: "WISE:FEE:9 Wise teenustasu [source_direction=OUT]" });
    await handler({ id: 9, data: { description: null } });
    expect(update.mock.calls[0]![1].description).toBe("WISE:FEE:9 [source_direction=OUT]");
  });

  it("refuses when text plus preserved markers exceed 150 chars (no truncation)", async () => {
    const { handler, update } = harness({ description: "WISE:TRANSFER-1 x [source_direction=IN]" });
    const result = await handler({ id: 9, data: { description: "a".repeat(140) } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "description_too_long" });
    expect(update).not.toHaveBeenCalled();
  });

  it("canonicalizes an over-cap ref_number and weaves the full value before the marker", async () => {
    const { handler, update } = harness({ description: "WISE:TRANSFER-1 Pay [source_direction=OUT]" });
    const fullRef = "RF1234567890123456789012345";
    await handler({ id: 9, data: { ref_number: `  ${fullRef} ` } });
    const body = update.mock.calls[0]![1];
    expect(body.ref_number).toBe(fullRef.slice(0, 20));
    expect(body.description).toBe(`WISE:TRANSFER-1 Pay ${fullRef} [source_direction=OUT]`);
  });

  // Review r2 #3: the API ignores bank_ref_number, so a CAMT row's identity is only its signed marker.
  const camtEntry = {
    date: "2026-07-01", amount: 100, currency: "USD", direction: "CRDT" as const,
    counterparty_name: "Payer", description: "Invoice 5", bank_reference: "BREF-1",
    duplicate: false, duplicate_transaction_ids: [],
  };
  const camtStored = () => ({
    description: buildCamtDescriptionWithMetadata(camtEntry.description, camtEntry)!, date: camtEntry.date, type: "D", amount: 100,
    cl_currencies_id: "USD", base_amount: 80, ref_number: null, bank_account_no: null, bank_account_name: "Payer", bank_ref_number: null,
    accounts_dimensions_id: 100, status: "PROJECT",
  });
  /** The stored row after the PATCH as the live API applies it (bank_ref_number ignored). */
  const applied = (stored: Record<string, unknown>, body: Record<string, unknown>) => {
    const { bank_ref_number: _ignored, ...kept } = body;
    return { id: 9, ...stored, ...kept } as unknown as Transaction;
  };
  const reimportIds = (row: Transaction) => findDuplicateTransactionIds(camtEntry, buildDuplicateLookup([row], 100), new Set(), 100);

  it("refuses an edit that would break a CAMT row's signed identity, with no PATCH (review r2 #3)", async () => {
    expect(reimportIds(applied(camtStored(), {}))).toEqual([9]);
    // What the old PATCH (new text + bank_ref_number) left once the API dropped bank_ref_number: re-importable.
    const marker = camtStored().description.split("\n").pop()!;
    expect(reimportIds(applied(camtStored(), { description: `Invoice 5 (paid)\n${marker}`, bank_ref_number: "BREF-1" }))).toEqual([]);
    for (const data of [
      { description: "Invoice 5 (paid)" }, { description: null }, { ref_number: "RF18" }, { bank_account_name: "Other" },
    ]) {
      const { handler, update } = harness(camtStored());
      const result = await handler({ id: 9, data }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "camt_identity_would_break" });
      expect(update).not.toHaveBeenCalled();
    }
  });

  it("a value-preserving edit on a CAMT row is sent without bank_ref_number and the row stays a duplicate on re-import (review r2 #3)", async () => {
    const stored = camtStored();
    const { handler, update } = harness(stored);
    const result = await handler({ id: 9, data: { description: "Invoice 5", ref_number: "  ", bank_account_name: "Payer" } }) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    const body = update.mock.calls[0]![1];
    expect(body).not.toHaveProperty("bank_ref_number");
    expect(body.description).toBe(stored.description);
    expect(reimportIds(applied(stored, body))).toEqual([9]);
  });

  it("refuses an identity edit on a hash-only CAMT row", async () => {
    const entry = {
      date: "2026-07-01", amount: 10, currency: "EUR", direction: "CRDT" as const,
      counterparty_name: "Payer", counterparty_iban: "EE382200221020145685",
      description: "Invoice 5", bank_reference: "B".repeat(90),
      duplicate: false, duplicate_transaction_ids: [],
    };
    const description = buildCamtDescriptionWithMetadata(entry.description, entry)!;
    expect(description).not.toMatch(/ br=/);
    const stored = {
      description, date: entry.date, type: "D", amount: 10, cl_currencies_id: "EUR",
      ref_number: null, bank_account_no: entry.counterparty_iban, bank_account_name: "Payer", bank_ref_number: null,
    };
    const { handler, update } = harness(stored);
    const result = await handler({ id: 9, data: { bank_account_name: "Other" } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "camt_identity_would_break" });
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses a caller-supplied bank_ref_number (even blank) on a hash-only CAMT row", async () => {
    const entry = {
      date: "2026-07-01", amount: 10, currency: "EUR", direction: "CRDT" as const,
      counterparty_name: "Payer", counterparty_iban: "EE382200221020145685",
      description: "Invoice 5", bank_reference: "B".repeat(90),
      duplicate: false, duplicate_transaction_ids: [],
    };
    const description = buildCamtDescriptionWithMetadata(entry.description, entry)!;
    const stored = {
      description, date: entry.date, type: "D", amount: 10, cl_currencies_id: "EUR",
      ref_number: null, bank_account_no: entry.counterparty_iban, bank_account_name: "Payer", bank_ref_number: null,
    };
    for (const blank of [null, "", "  "]) {
      const { handler, update } = harness(stored);
      const result = await handler({ id: 9, data: { description: "Edited", bank_ref_number: blank } }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Transaction metadata validation failed" });
      expect(update).not.toHaveBeenCalled();
    }
  });
});

describe("M4/N5 update_purchase_invoice validation and fresh read", () => {
  it("reads the invoice fresh before merging", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { update: vi.fn().mockResolvedValue({}) },
    });
    await handler({ id: 7, data: { notes: "n" } });
    expect(vi.mocked(api.purchaseInvoices.invalidateListCache).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(api.purchaseInvoices.get).mock.invocationCallOrder[0]!);
  });

  it("refuses VAT fields on caller items for a non-VAT company", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: { ...purchaseUpdateReadonly(), getVatInfo: vi.fn().mockResolvedValue({ vat_number: null }) },
    });
    const result = await handler({
      id: 7,
      data: { items: [{ custom_title: "X", cl_purchase_articles_id: 66, purchase_accounts_id: 7910, total_net_price: 10, vat_accounts_id: 1510 }] },
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "manual_review_required" });
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
  });

  it("applies non-VAT defaults and requires dimensions on dimensioned accounts", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      readonly: {
        getVatInfo: vi.fn().mockResolvedValue({ vat_number: null }),
        getPurchaseArticles: vi.fn().mockResolvedValue([]),
        getAccounts: vi.fn().mockResolvedValue([{ id: 5120, allows_dimensions: true, is_valid: true }]),
        getAccountDimensions: vi.fn().mockResolvedValue([
          { id: 1, accounts_id: 5120, is_deleted: false },
          { id: 2, accounts_id: 5120, is_deleted: false },
        ]),
      },
    });
    const result = await handler({
      id: 7,
      data: { items: [{ custom_title: "X", cl_purchase_articles_id: 66, purchase_accounts_id: 5120, total_net_price: 10 }] },
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Account validation failed" });
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
  });

  it("refuses to edit a VOID invoice", async () => {
    const { api, handler } = getCrudToolHarness("update_purchase_invoice", {
      purchaseInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "VOID" }) },
    });
    const result = await handler({ id: 7, data: { notes: "n" } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "void_record_immutable" });
    expect(api.purchaseInvoices.update).not.toHaveBeenCalled();
  });
});

describe("update_sale_invoice / update_journal draft validation", () => {
  it("update_sale_invoice refuses a VOID invoice", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      saleInvoices: { get: vi.fn().mockResolvedValue({ id: 7, status: "VOID" }) },
    });
    const result = await handler({ id: 7, data: { notes: "n" } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "void_record_immutable" });
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("update_sale_invoice validates draft items like create (missing required fields)", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice", {
      readonly: { getAccounts: vi.fn().mockResolvedValue([]) },
    });
    await expect(handler({ id: 7, data: { items: [{ custom_title: "No product" }] } })).rejects.toThrow(/products_id/);
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("update_sale_invoice rejects server-computed totals", async () => {
    const { api, handler } = getCrudToolHarness("update_sale_invoice");
    const result = await handler({ id: 7, data: { base_gross_price: 10 } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Invalid update fields" });
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("update_journal refuses unbalanced draft postings", async () => {
    const { api, handler } = getCrudToolHarness("update_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue([{ id: 4000, allows_dimensions: false, is_valid: true }]) },
    });
    const result = await handler({ id: 7, data: { postings: [{ accounts_id: 4000, type: "D", amount: 10 }] } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Posting validation failed" });
    expect(api.journals.update).not.toHaveBeenCalled();
  });

  it("update_journal rejects server-managed number / operation_type", async () => {
    const { api, handler } = getCrudToolHarness("update_journal");
    const result = await handler({ id: 7, data: { operation_type: "ENTRY" } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Invalid update fields" });
    expect(api.journals.update).not.toHaveBeenCalled();
  });
});

describe("create_journal remediation", () => {
  const accounts = [{ id: 4000, allows_dimensions: false, is_valid: true }, { id: 1020, allows_dimensions: true, is_valid: true }];

  it("refuses unbalanced postings before any write", async () => {
    const create = vi.fn();
    const { handler } = getCrudToolHarness("create_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue(accounts) },
      journals: { create },
    });
    const result = await handler({ effective_date: "2026-07-01", postings: [{ accounts_id: 4000, type: "D", amount: 10 }] }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "Posting validation failed" });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses sub-cent posting amounts at input and balances on whole cents", async () => {
    const { parsePostings, validatePostingsBalanced } = await import("./crud/shared.js");
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1.005 }, { accounts_id: 1020, type: "C", amount: 1 }]))
      .toThrow(/"postings" item 1 field "amount" has more than 2 decimals \(1\.005\)/);
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1, base_amount: 0.905 }]))
      .toThrow(/field "base_amount" has more than 2 decimals/);
    expect(parsePostings([{ accounts_id: 4000, type: "D", amount: "12.34" }, { accounts_id: 1020, type: "C", amount: 0.1 + 0.2, base_amount: 0.1 + 0.2 }]))
      .toEqual([{ accounts_id: 4000, type: "D", amount: 12.34 }, { accounts_id: 1020, type: "C", amount: 0.3, base_amount: 0.3 }]);
    // A foreign amount may carry a third decimal (KWD); its EUR base stays whole cents (R1-A3).
    expect(parsePostings([{ accounts_id: 4000, type: "D", amount: 1.005, base_amount: 3.27 }], "KWD"))
      .toEqual([{ accounts_id: 4000, type: "D", amount: 1.005, base_amount: 3.27 }]);
    expect(parsePostings([{ accounts_id: 4000, type: "D", amount: 1.005, cl_currencies_id: "BHD", base_amount: 2.45 }]))
      .toMatchObject([{ amount: 1.005 }]);
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1.0005 }], "KWD")).toThrow(/more than 3 decimals \(1\.0005\) for currency KWD/);
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1.005, base_amount: 3.275 }], "KWD")).toThrow(/field "base_amount" has more than 2 decimals/);
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1e30 }])).toThrow(/field "amount" is out of range/);
    // A caller that bypasses parsePostings is still balanced on canonical cents.
    expect(validatePostingsBalanced([{ accounts_id: 4000, type: "D", amount: 1.005 } as never, { accounts_id: 1020, type: "C", amount: 1 } as never]))
      .toMatch(/unbalanced: debit 1\.005 != credit 1\.000/);
    expect(validatePostingsBalanced([{ accounts_id: 4000, type: "D", amount: 0.1 + 0.2 } as never, { accounts_id: 1020, type: "C", amount: 0.3 } as never]))
      .toBeUndefined();
  });

  it("allows a third decimal only for three-decimal currencies and balances foreign amounts exactly (R2-O2)", async () => {
    const { parsePostings, validatePostingsBalanced } = await import("./crud/shared.js");
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1.004 }, { accounts_id: 1020, type: "C", amount: 1 }], "USD"))
      .toThrow(/field "amount" has more than 2 decimals \(1\.004\)\. USD postings are booked in whole cents/);
    expect(() => parsePostings([{ accounts_id: 4000, type: "D", amount: 1.004, cl_currencies_id: "USD" }])).toThrow(/more than 2 decimals/);
    const kwd = (debit: number, credit: number) => validatePostingsBalanced(parsePostings([
      { accounts_id: 4000, type: "D", amount: debit }, { accounts_id: 1020, type: "C", amount: credit },
    ], "KWD"));
    expect(kwd(1.005, 1.005)).toBeUndefined();
    // Both round to 1.00 in cents, but are not equal.
    expect(kwd(1.004, 1.001)).toMatch(/unbalanced: debit 1\.004 != credit 1\.001/);
    // With EUR base amounts the EUR side decides.
    expect(validatePostingsBalanced(parsePostings([
      { accounts_id: 4000, type: "D", amount: 1.004, base_amount: 3.27 }, { accounts_id: 1020, type: "C", amount: 1.001, base_amount: 3.27 },
    ], "KWD"))).toBeUndefined();
  });

  it("create_journal refuses a sub-cent posting before any write", async () => {
    const create = vi.fn();
    const { handler } = getCrudToolHarness("create_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue(accounts) },
      journals: { create },
    });
    await expect(handler({ effective_date: "2026-07-01", postings: [{ accounts_id: 4000, type: "D", amount: 1.005 }, { accounts_id: 1020, type: "C", amount: 1 }] }))
      .rejects.toThrow(/more than 2 decimals/);
    expect(create).not.toHaveBeenCalled();
  });

  it("balances mixed-currency postings on EUR base amounts", async () => {
    const { validatePostingsBalanced } = await import("./crud/shared.js");
    const usdDebit = { accounts_id: 4000, type: "D", amount: 100, base_amount: 90 } as never;
    expect(validatePostingsBalanced([usdDebit, { accounts_id: 1020, type: "C", amount: 90 } as never])).toBeUndefined();
    expect(validatePostingsBalanced([usdDebit, { accounts_id: 1020, type: "C", amount: 100 } as never])).toMatch(/unbalanced/);
  });

  function bankHarness(journals: unknown[]) {
    const create = vi.fn().mockResolvedValue({ created_object_id: 1 });
    const listAllWithPostings = vi.fn().mockResolvedValue(journals);
    const h = getCrudToolHarness("create_journal", {
      readonly: {
        getAccounts: vi.fn().mockResolvedValue(accounts),
        getAccountDimensions: vi.fn().mockResolvedValue([{ id: 100, accounts_id: 1020, is_deleted: false, title_est: "LHV" }]),
        getBankAccounts: vi.fn().mockResolvedValue([{ id: 1, accounts_dimensions_id: 100 }]),
      },
      journals: { create, listAllWithPostings, listAll: vi.fn().mockResolvedValue([]) },
    });
    return { ...h, create, listAllWithPostings };
  }
  const bankJournal = {
    id: 555, registered: true, is_deleted: false, effective_date: "2026-07-01", title: "t", postings: [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "D", amount: 92, is_deleted: false },
      { accounts_id: 4000, type: "C", amount: 92, is_deleted: false },
    ],
  };

  it("does not compare a non-EUR nominal posting amount against EUR postings", async () => {
    const { handler, create, listAllWithPostings } = bankHarness([bankJournal]);
    const result = await handler({
      effective_date: "2026-07-01", cl_currencies_id: "USD", block_on_duplicate: true,
      postings: [{ accounts_id: 1020, accounts_dimensions_id: 100, type: "D", amount: 92 }, { accounts_id: 4000, type: "C", amount: 92 }],
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(listAllWithPostings).not.toHaveBeenCalled();
  });

  it("uses base_amount and a fresh journal read when blocking, and never sends block_on_duplicate", async () => {
    const { api, handler, create } = bankHarness([bankJournal]);
    const result = await handler({
      effective_date: "2026-07-01", cl_currencies_id: "USD", block_on_duplicate: true,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: 100, type: "D", amount: 100, base_amount: 92 },
        { accounts_id: 4000, type: "C", amount: 100, base_amount: 92 },
      ],
    }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "possible_duplicate_posting" });
    expect(api.journals.invalidateListCache).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    const ok = bankHarness([]);
    await ok.handler({
      effective_date: "2026-07-01", block_on_duplicate: false,
      postings: [{ accounts_id: 4000, type: "D", amount: 1 }, { accounts_id: 4000, type: "C", amount: 1 }],
    });
    expect(ok.create.mock.calls[0]![0]).not.toHaveProperty("block_on_duplicate");
  });
});

describe("F3 / minors on transactions", () => {
  it("create_transaction reads journals fresh when blocking and never sends tool-only flags", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 42 });
    const { api, handler } = getCrudToolHarness("create_transaction", {
      transactions: { create },
      readonly: {
        getBankAccounts: vi.fn().mockResolvedValue([{ id: 1, accounts_dimensions_id: 100 }]),
        getAccountDimensions: vi.fn().mockResolvedValue([{ id: 100, accounts_id: 1020, is_deleted: false, title_est: "LHV" }]),
      },
    });
    await handler({ accounts_dimensions_id: 100, type: "D", amount: 5, date: "2026-07-01", block_on_duplicate: true });
    expect(vi.mocked(api.journals.invalidateListCache).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(api.journals.listAllWithPostings).mock.invocationCallOrder[0]!);
    expect(create.mock.calls[0]![0]).not.toHaveProperty("block_on_duplicate");
    expect(create.mock.calls[0]![0].type).toBe("D");
  });

  it.each(["delete_transaction", "batch_delete_transactions"] as const)("warns after %s if the audit write fails", async tool => {
    const { handler } = getCrudToolHarness(tool, {
      transactions: { get: vi.fn().mockResolvedValue({ id: 2, status: "PROJECT" }), delete: vi.fn() },
    });
    vi.mocked(logAudit).mockReturnValueOnce(false);
    const response = await handler(tool === "delete_transaction" ? { id: 2 } : { ids: [2], reason: "cleanup" }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(response.content[0]!.text) as { results?: unknown[]; deleted_count?: number; action?: string };
    expect(body.results?.[0] ?? body).toMatchObject({ id: 2, audit_warning: expect.stringContaining("manually") });
    expect(body.deleted_count ?? body.action).toBe(tool === "delete_transaction" ? "deleted" : 1);
  });

  it("delete_transaction also refuses an unverified draft before deleting", async () => {
    const del = vi.fn();
    const { handler } = getCrudToolHarness("delete_transaction", {
      transactions: { get: vi.fn().mockResolvedValue({ id: 2, status: "VOID" }), delete: del },
    });
    expect(await handler({ id: 2 })).toMatchObject({ isError: true });
    expect(del).not.toHaveBeenCalled();
  });

  it("batch_delete_transactions re-reads each row under lock and only deletes a live matching draft", async () => {
    const del = vi.fn();
    const invalidateItemCache = vi.fn();
    const get = vi.fn(async (id: number) => ({
      id: id === 4 ? 44 : id, status: id === 2 ? "VOID" : id === 5 ? "CONFIRMED" : "PROJECT", is_deleted: id === 3,
    }));
    const { handler, api } = getCrudToolHarness("batch_delete_transactions", {
      transactions: { invalidateItemCache, get, delete: del },
    });
    await handler({ ids: [1, 2, 3, 4, 5], reason: "duplicates" });
    expect(del.mock.calls).toEqual([[1]]);
    expect(api.transactions.withConfirmLock).toHaveBeenCalledTimes(5);
    expect(invalidateItemCache.mock.calls).toEqual(get.mock.calls);
    get.mock.invocationCallOrder.forEach((read, i) => expect(invalidateItemCache.mock.invocationCallOrder[i]).toBeLessThan(read));
  });

  it("batch_delete_transactions reports indeterminate deletes separately and audits them", async () => {
    vi.mocked(logAudit).mockClear();
    const indeterminate = new MutationIndeterminateError({
      operation: "delete", entity: "transaction", entityId: 2, businessKey: "transaction:2",
      affectedCaches: ["/transactions"], cause: new Error("socket hang up"), nextAction: "re-read",
    });
    const { handler } = getCrudToolHarness("batch_delete_transactions", {
      transactions: {
        get: vi.fn(async (id: number) => ({ id, status: "PROJECT" })),
        delete: vi.fn().mockRejectedValueOnce(indeterminate).mockRejectedValueOnce(new Error("400")),
      },
    });
    const result = await handler({ ids: [2, 3], reason: "cleanup" }) as { content: Array<{ text: string }> };
    const body = parseMcpResponse(result.content[0]!.text) as any;
    expect(body.indeterminate_count).toBe(1);
    expect(body.failed_count).toBe(1);
    expect(body.results[0]).toMatchObject({ id: 2, status: "indeterminate", may_have_occurred: true });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "MUTATION_INDETERMINATE", entity_id: 2 }));
  });

  it.each([
    ["flagged 409 \"No such object.\"", "skipped_missing", new HttpError("gone", 409, "GET", "/transactions/2", { upstream_not_found: true })],
    ["404", "skipped_missing", new HttpError("gone", 404, "GET", "/transactions/2")],
    ["unflagged 409", "lookup_failed", new HttpError("conflict", 409, "GET", "/transactions/2")],
  ])("batch_delete_transactions treats a %s lookup as %s", async (_label, expected, error) => {
    const del = vi.fn();
    const { handler } = getCrudToolHarness("batch_delete_transactions", {
      transactions: { get: vi.fn().mockRejectedValue(error), delete: del },
    });
    const body = parseMcpResponse(((await handler({ ids: [2], reason: "cleanup" })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(body.results[0]).toMatchObject({ id: 2, status: expected });
    expect(del).not.toHaveBeenCalled();
  });

  it.each([
    ["flagged 409 \"No such object.\"", "skipped_missing", new HttpError("gone", 409, "GET", "/journals/5", { upstream_not_found: true })],
    ["404", "skipped_missing", new HttpError("gone", 404, "GET", "/journals/5")],
    ["unflagged 409", "lookup_failed", new HttpError("conflict", 409, "GET", "/journals/5")],
  ])("batch_confirm_journals treats a %s lookup as %s", async (_label, expected, error) => {
    const confirm = vi.fn();
    const { handler } = getCrudToolHarness("batch_confirm_journals", {
      journals: { listAllCached: vi.fn().mockResolvedValue([]), get: vi.fn().mockRejectedValue(error), confirm },
    });
    const body = parseMcpResponse(((await handler({ ids: [5], reason: "r" })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(body.results[0]).toMatchObject({ id: 5, status: expected });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("batch_confirm_journals reports indeterminate confirms separately", async () => {
    const indeterminate = new MutationIndeterminateError({
      operation: "confirm", entity: "journal", entityId: 5, businessKey: "journal:5",
      affectedCaches: ["/journals"], cause: new Error("timeout"), nextAction: "re-read",
    });
    const { handler } = getCrudToolHarness("batch_confirm_journals", {
      journals: {
        listAllCached: vi.fn().mockResolvedValue([{ id: 5, registered: false }]),
        confirm: vi.fn().mockRejectedValue(indeterminate),
      },
      readonly: { getAccounts: vi.fn().mockResolvedValue([]) },
    });
    const body = parseMcpResponse(((await handler({ ids: [5], reason: "r" })) as { content: Array<{ text: string }> }).content[0]!.text) as any;
    expect(body.indeterminate_count).toBe(1);
    expect(body.failed_count).toBe(0);
  });
});

describe("batches stop at a 429 cooldown", () => {
  const blocked = (options: object = {}) => new HttpError("refused; try again after 2026-12-23T12:05:00Z", 429, "GET", "/x",
    { code: "rate_limit_cooldown", retry_not_before: "2026-12-23T12:05:00.000Z", ...options });
  const payload = (result: unknown) => parseToolPayload<{
    failed_count: number; lookup_failed_count: number;
    stopped_early?: { reason: string; retry_not_before: string; not_attempted_ids: number[] };
    results: Array<{ id: number; status: string }>;
  }>((result as { content: Array<{ text: string }> }).content[0]!.text);
  const stopped = (ids: number[]) => ({ reason: "rate_limited", retry_not_before: "2026-12-23T12:05:00.000Z", not_attempted_ids: ids });

  it.each(["lookup", "write"] as const)("batch_confirm_journals: a refused %s ends the batch and names the rest", async step => {
    const get = vi.fn(async (id: number) => {
      if (step === "lookup" && id === 6) throw blocked();
      return { id, registered: id === 5, postings: [] };
    });
    const confirm = vi.fn().mockRejectedValue(blocked());
    const { handler } = getCrudToolHarness("batch_confirm_journals", {
      journals: { get, confirm }, readonly: { getAccounts: vi.fn().mockResolvedValue([]) },
    });
    const body = payload(await handler({ ids: [5, 6, 7, 8], reason: "r" }));
    expect(body.results.map(row => [row.id, row.status])).toEqual([
      [5, "skipped_already_confirmed"], [6, step === "lookup" ? "lookup_failed" : "failed"],
    ]);
    expect(body.stopped_early).toMatchObject(stopped([7, 8]));
    expect(confirm).toHaveBeenCalledTimes(step === "lookup" ? 0 : 1);
  });

  it.each(["lookup", "write"] as const)("batch_delete_transactions: a refused %s ends the batch and names the rest", async step => {
    const get = vi.fn(async (id: number) => {
      if (step === "lookup" && id === 6) throw blocked();
      return { id, status: id === 5 ? "CONFIRMED" : "PROJECT", is_deleted: false };
    });
    const remove = vi.fn().mockRejectedValue(blocked());
    const { handler } = getCrudToolHarness("batch_delete_transactions", { transactions: { get, delete: remove } });
    const body = payload(await handler({ ids: [5, 6, 7, 8], reason: "r" }));
    expect(body.results.map(row => [row.id, row.status])).toEqual([
      [5, "skipped_confirmed"], [6, step === "lookup" ? "lookup_failed" : "failed"],
    ]);
    expect(body.results[1]).not.toHaveProperty("cause");
    expect(body.stopped_early).toMatchObject(stopped([7, 8]));
    expect(remove).toHaveBeenCalledTimes(step === "lookup" ? 0 : 1);
  });

  it("goes on after any other refusal of one row", async () => {
    const get = vi.fn().mockRejectedValue(new HttpError("conflict", 409, "GET", "/journals/5"));
    const { handler } = getCrudToolHarness("batch_confirm_journals", { journals: { get } });
    const body = payload(await handler({ ids: [5, 6], reason: "r" }));
    expect(body.lookup_failed_count).toBe(2);
    expect(body).not.toHaveProperty("stopped_early");
  });
});

describe("M5 create_client / update_client identity guards", () => {
  beforeEach(() => vi.mocked(logAudit).mockClear());
  const base = { name: "Acme OÜ", is_client: false, is_supplier: true, is_physical_entity: false, code: "17133416" };

  it("refuses a duplicate registry code with the existing client ids, reading fresh", async () => {
    const create = vi.fn();
    const { api, handler } = getCrudToolHarness("create_client", {
      clients: { create, listAll: vi.fn().mockResolvedValue([{ id: 31, code: " 17133416 ", name: "Acme" }, { id: 32, code: "17133416", is_deleted: true }]) },
    });
    const result = await handler(base) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "duplicate_client", existing_client_ids: [31] });
    expect(api.clients.invalidateListCache).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses the company's own VAT number (self-match)", async () => {
    const create = vi.fn();
    const { handler } = getCrudToolHarness("create_client", { clients: { create } });
    const result = await handler({ ...base, invoice_vat_no: "ee 123456789" }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "client_self_match" });
    expect(create).not.toHaveBeenCalled();
  });

  it("creates with allow_duplicate and strips tool-only flags from the payload", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 40 });
    const { handler } = getCrudToolHarness("create_client", {
      clients: { create, listAll: vi.fn().mockResolvedValue([{ id: 31, code: "17133416" }]) },
    });
    await handler({ ...base, allow_duplicate: true, foreign_identity_attested: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).not.toHaveProperty("allow_duplicate");
    expect(create.mock.calls[0]![0]).not.toHaveProperty("foreign_identity_attested");
  });

  it("update_client runs the P17 gate on identity changes", async () => {
    const { api, handler } = getCrudToolHarness("update_client", {
      clients: { get: vi.fn().mockResolvedValue({ id: 7, name: "Acme", code: "17133416", is_physical_entity: false, cl_code_country: "EST" }) },
    });
    const result = await handler({ id: 7, data: { code: "12345679" } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ error: "legal_entity_identity_required" });
    expect(api.clients.update).not.toHaveBeenCalled();
  });

  it("update_client refuses a code another live client uses, excluding itself", async () => {
    const { api, handler } = getCrudToolHarness("update_client", {
      clients: {
        get: vi.fn().mockResolvedValue({ id: 7, name: "Acme", code: "12345678", is_physical_entity: false, cl_code_country: "EST" }),
        listAll: vi.fn().mockResolvedValue([{ id: 7, code: "17133416" }, { id: 8, code: "17133416" }]),
      },
    });
    const result = await handler({ id: 7, data: { code: "17133416" } }) as { content: Array<{ text: string }> };
    expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "duplicate_client", existing_client_ids: [8] });
    expect(api.clients.update).not.toHaveBeenCalled();
  });

  it("update_client skips the identity checks for non-identity fields", async () => {
    const { api, handler } = getCrudToolHarness("update_client", {
      clients: { get: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    });
    await handler({ id: 7, data: { email: "a@b.ee" } });
    // No identity pre-read: the only read is the #17 readback after the update.
    expect(api.clients.get).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.clients.update).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(api.clients.get).mock.invocationCallOrder[0]!);
    expect(api.clients.update).toHaveBeenCalledWith(7, { email: "a@b.ee" });
  });
});

describe("invoice update requires positive PROJECT evidence for ledger-bearing fields", () => {
  // Live-shaped: a booked, paid invoice whose read-back carries no usable status.
  const unverifiedStatuses: Array<[string, Record<string, unknown>]> = [
    ["omitted", { id: 7, payment_status: "PAID" }],
    ["empty string", { id: 7, status: "", payment_status: "PAID" }],
    ["null", { id: 7, status: null, payment_status: "PAID" }],
    ["unknown", { id: 7, status: "ARCHIVED", payment_status: "" }],
  ];

  for (const [toolName, entity, apiKey, metadataPatch] of [
    ["update_purchase_invoice", "purchase_invoice", "purchaseInvoices", { notes: "Internal note" }],
    ["update_sale_invoice", "sale_invoice", "saleInvoices", { notes: "Internal note", invoice_info: "Shown on invoice" }],
  ] as const) {
    for (const [label, invoice] of unverifiedStatuses) {
      it(`${toolName} refuses journal_date when status is ${label}`, async () => {
        const { api, handler } = getCrudToolHarness(toolName, {
          [apiKey]: { get: vi.fn().mockResolvedValue({ ...invoice, items: [] }), update: vi.fn() },
        });
        const result = await handler({ id: 7, data: { journal_date: "2026-05-01" } }) as { isError?: boolean; content: Array<{ text: string }> };
        expect(result.isError).toBe(true);
        expect(api[apiKey].update).not.toHaveBeenCalled();
        const body = parseMcpResponse(result.content[0]!.text) as { category: string; details: string[] };
        expect(body.category).toBe("invoice_status_unverified");
        expect(body.details[0]).toMatch(new RegExp(`"journal_date".*non-PROJECT.*${entity}`));
      });

      it(`${toolName} still forwards the metadata allowlist when status is ${label}`, async () => {
        const { api, handler } = getCrudToolHarness(toolName, {
          [apiKey]: { get: vi.fn().mockResolvedValue(invoice), update: vi.fn().mockResolvedValue({ id: 7 }) },
        });
        await handler({ id: 7, data: metadataPatch });
        expect(api[apiKey].update).toHaveBeenCalledWith(7, expect.objectContaining(metadataPatch));
      });
    }

    it(`${toolName} refuses a VOID paid invoice`, async () => {
      const { api, handler } = getCrudToolHarness(toolName, {
        [apiKey]: { get: vi.fn().mockResolvedValue({ id: 7, status: "VOID", payment_status: "PAID" }), update: vi.fn() },
      });
      const result = await handler({ id: 7, data: { journal_date: "2026-05-01" } }) as { content: Array<{ text: string }> };
      expect(api[apiKey].update).not.toHaveBeenCalled();
      expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "void_record_immutable" });
    });

    it(`${toolName} refuses journal_date on a CONFIRMED paid invoice with the confirmed category`, async () => {
      const { api, handler } = getCrudToolHarness(toolName, {
        [apiKey]: { get: vi.fn().mockResolvedValue({ id: 7, status: "CONFIRMED", payment_status: "PAID", items: [] }), update: vi.fn() },
      });
      const result = await handler({ id: 7, data: { journal_date: "2026-05-01" } }) as { content: Array<{ text: string }> };
      expect(api[apiKey].update).not.toHaveBeenCalled();
      expect(parseMcpResponse(result.content[0]!.text)).toMatchObject({ category: "confirmed_record_immutable" });
    });

    it(`${toolName} allows journal_date on a PROJECT invoice`, async () => {
      const { api, handler } = getCrudToolHarness(toolName, {
        [apiKey]: { get: vi.fn().mockResolvedValue({ id: 7, status: "PROJECT", payment_status: "" }), update: vi.fn().mockResolvedValue({ id: 7 }) },
      });
      await handler({ id: 7, data: { journal_date: "2026-05-01" } });
      expect(api[apiKey].update).toHaveBeenCalledWith(7, expect.objectContaining({ journal_date: "2026-05-01" }));
    });
  }
});

// Equity guards on create_journal (src/equity-journal-guard.ts)
describe("create_journal equity guards", () => {
  const equityChart = [
    { id: 1020, name_est: "Pank", account_type_est: "Varad", allows_dimensions: false, is_valid: true },
    { id: 2650, name_est: "Dividendivõlg", account_type_est: "Kohustused", allows_dimensions: false, is_valid: true },
    { id: 2900, name_est: "Osakapital või aktsiakapital nimiväärtuses", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 2950, name_est: "Sissemaksmata osakapital", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 2960, name_est: "Eelmiste perioodide jaotamata kasum (kahjum)", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
  ];
  const ledger = [{
    id: 1, effective_date: "2025-12-01", registered: true, is_deleted: false,
    postings: [{ accounts_id: 2960, type: "C", amount: 415.19 }, { accounts_id: 1020, type: "D", amount: 415.19 }],
  }];
  const harness = (runtime: RuntimeSafetyContext = createTestRuntimeSafetyContext()) => getCrudToolHarness("create_journal", {
    readonly: { getAccounts: vi.fn().mockResolvedValue(equityChart), getAccountDimensions: vi.fn().mockResolvedValue([]) },
    journals: {
      create: vi.fn().mockResolvedValue({ code: 0, messages: [], created_object_id: 77 }),
      listAllWithPostings: vi.fn().mockResolvedValue(ledger),
    },
  }, runtime);
  const handleOf = (result: unknown) =>
    (parseMcpResponse((result as { content: Array<{ text: string }> }).content[0]!.text) as { equity_exception_handle?: string }).equity_exception_handle;
  const shareCapitalFix = {
    effective_date: "2026-05-02",
    postings: [{ accounts_id: 2950, type: "D", amount: 2500 }, { accounts_id: 2900, type: "C", amount: 2500 }],
  };
  const dividend = (amount: number) => ({
    effective_date: "2026-06-12",
    postings: [{ accounts_id: 2960, type: "D", amount }, { accounts_id: 2650, type: "C", amount }],
  });

  it("holds a share-capital journal without owner confirmation and writes nothing", async () => {
    const { api, handler } = harness();
    const result = await handler(shareCapitalFix) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("share_capital_change_requires_confirmation");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("creates a share-capital journal once confirmed, without sending the flag to the API", async () => {
    const { api, handler } = harness();
    const handle = handleOf(await handler(shareCapitalFix));
    const result = await handler({ ...shareCapitalFix, share_capital_change_confirmed: true, equity_exception_handle: handle }) as { isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(api.journals.create).toHaveBeenCalledWith({
      effective_date: "2026-05-02", cl_currencies_id: "EUR",
      postings: [{ accounts_id: 2950, type: "D", amount: 2500 }, { accounts_id: 2900, type: "C", amount: 2500 }],
    });
  });

  it("holds a dividend over retained earnings and names the shortfall", async () => {
    const { api, handler } = harness();
    const result = await handler(dividend(500)) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("dividend_exceeds_retained_earnings");
    expect(result.content[0]!.text).toContain("-84.81");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("records an acknowledged over-limit payout with a warning", async () => {
    const { api, handler } = harness();
    const handle = handleOf(await handler(dividend(500)));
    const result = await handler({ ...dividend(500), dividend_over_limit_acknowledged: true, equity_exception_handle: handle }) as { content: Array<{ text: string }> };
    expect(api.journals.create).toHaveBeenCalledTimes(1);
    expect(result.content[0]!.text).toContain("exceeds retained earnings by 84.81");
  });

  it("creates a covered dividend with a ledger-floor advisory", async () => {
    const { api, handler } = harness();
    const result = await handler(dividend(400)) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(api.journals.create).toHaveBeenCalledTimes(1);
    expect(result.content[0]!.text).toContain("prepare_dividend_package");
  });

  it("holds a storno-signed dividend C 2960 -500 / D 2650 -500 like the positive one (Astra full2 A1)", async () => {
    const { api, handler } = harness();
    const result = await handler({
      effective_date: "2026-06-12",
      postings: [{ accounts_id: 2960, type: "C", amount: -500 }, { accounts_id: 2650, type: "D", amount: -500 }],
    }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("dividend_exceeds_retained_earnings");
    expect(result.content[0]!.text).toContain("-84.81");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("holds a negative share-capital posting (Astra full2 A1)", async () => {
    const { api, handler } = harness();
    const result = await handler({
      effective_date: "2026-05-02",
      postings: [{ accounts_id: 2900, type: "D", amount: -2500 }, { accounts_id: 1020, type: "C", amount: -2500 }],
    }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("share_capital_change_requires_confirmation");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("holds a dividend paid straight from the bank when it exceeds retained earnings", async () => {
    const { api, handler } = harness();
    const result = await handler({
      effective_date: "2026-06-12",
      postings: [{ accounts_id: 2960, type: "D", amount: 500 }, { accounts_id: 1020, type: "C", amount: 500 }],
    }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("dividend_exceeds_retained_earnings");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("holds a foreign-currency dividend without a EUR value", async () => {
    const { api, handler } = harness();
    const result = await handler({ ...dividend(50000), cl_currencies_id: "USD" }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("dividend_capacity_check_unavailable");
    expect(result.content[0]!.text).toContain("base_amount");
    expect(api.journals.create).not.toHaveBeenCalled();
  });

  it("holds a dividend when the ledger cannot be read", async () => {
    const { api, handler } = getCrudToolHarness("create_journal", {
      readonly: { getAccounts: vi.fn().mockResolvedValue(equityChart), getAccountDimensions: vi.fn().mockResolvedValue([]) },
      journals: { create: vi.fn(), listAllWithPostings: vi.fn().mockRejectedValue(new Error("boom")) },
    });
    const result = await handler(dividend(100)) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("dividend_capacity_check_unavailable");
    expect(result.content[0]!.text).toContain("boom");
    expect(api.journals.create).not.toHaveBeenCalled();
  });
});

describe("equity guards on draft updates and registration (A1, A4)", () => {
  const chart = [
    { id: 2940, name_est: "Reserv", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 1020, name_est: "Pank", account_type_est: "Varad", allows_dimensions: false, is_valid: true },
    { id: 2650, name_est: "Dividendivõlg", account_type_est: "Kohustused", allows_dimensions: false, is_valid: true },
    { id: 2900, name_est: "Osakapital või aktsiakapital nimiväärtuses", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 2950, name_est: "Sissemaksmata osakapital", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 2960, name_est: "Eelmiste perioodide jaotamata kasum (kahjum)", account_type_est: "Omakapital", allows_dimensions: false, is_valid: true },
    { id: 5000, name_est: "Kulud", account_type_est: "Kulud", allows_dimensions: false, is_valid: true },
  ];
  type P = { accounts_id: number; type: "D" | "C"; amount: number };
  type J = { id: number; effective_date: string; registered: boolean; is_deleted: boolean; title?: string; document_number?: string; postings: P[] };
  const dividendPostings = (amount: number): P[] => [
    { accounts_id: 2960, type: "D", amount }, { accounts_id: 2650, type: "C", amount },
  ];
  // Registered retained earnings 415.19 (journal 1); drafts are confirmed in place.
  function ledger(drafts: J[]) {
    const store = new Map<number, J>([[1, {
      id: 1, effective_date: "2025-12-01", registered: true, is_deleted: false,
      postings: [{ accounts_id: 2960, type: "C", amount: 415.19 }, { accounts_id: 1020, type: "D", amount: 415.19 }],
    }]]);
    for (const d of drafts) store.set(d.id, structuredClone(d));
    const journals = {
      get: vi.fn(async (id: number) => structuredClone(store.get(id)!)),
      delete: vi.fn().mockResolvedValue({ code: 0 }),
      invalidate: vi.fn().mockResolvedValue({ code: 0 }),
      listAllWithPostings: vi.fn(async () => [...store.values()].map(j => structuredClone(j))),
      listAllCached: vi.fn(async () => [...store.values()].map(({ postings: _p, ...rest }) => ({ ...rest }))),
      invalidateListCache: vi.fn(),
      update: vi.fn(async () => ({ code: 0, messages: [] })),
      confirm: vi.fn(async (id: number) => { store.get(id)!.registered = true; return { code: 0, messages: [] }; }),
      create: vi.fn(async (payload: Omit<J, "id" | "registered" | "is_deleted">) => {
        const id = 100 + store.size;
        store.set(id, { ...structuredClone(payload), id, registered: false, is_deleted: false });
        return { code: 0, messages: [], created_object_id: id };
      }),
    };
    const readonly = { getAccounts: vi.fn().mockResolvedValue(chart), getAccountDimensions: vi.fn().mockResolvedValue([]) };
    return { journals, readonly, store };
  }
  const draft = (id: number, postings: P[], effective_date = "2026-06-12"): J =>
    ({ id, effective_date, registered: false, is_deleted: false, postings });
  const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;
  const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

  it.each([[2960, 2940], [2940, 1020], [2940, 2960]])("guards reserve movements D %i C %i on create and registration", async (debit, credit) => {
    const row = draft(10, [{ accounts_id: debit, type: "D", amount: 1000 }, { accounts_id: credit, type: "C", amount: 1000 }]);
    const l = ledger([row]);
    const api = { journals: l.journals, readonly: l.readonly };
    const created = await getCrudToolHarness("create_journal", api).handler({ effective_date: row.effective_date, postings: row.postings, title: "Reserve" });
    expect(isError(created)).toBe(true);
    expect(l.journals.create).not.toHaveBeenCalled();
    expect(isError(await getCrudToolHarness("confirm_journal", api).handler({ id: 10 }))).toBe(true);
    expect(l.journals.confirm).not.toHaveBeenCalled();
  });

  it.each(["invalidate", "delete"] as const)("holds %s of a credit covering a later dividend", async action => {
    const l = ledger([{ ...draft(10, dividendPostings(200)), registered: true }]);
    const { handler } = getCrudToolHarness(`${action}_journal`, { journals: l.journals, readonly: l.readonly });
    expect(text(await handler({ id: 1 }))).toContain("later_retained_earnings_shortfall");
    expect(l.journals[action]).not.toHaveBeenCalled();
    l.store.delete(10);
    expect(isError(await handler({ id: 1 }))).toBe(false);
    expect(l.journals[action]).toHaveBeenCalledOnce();
  });

  it.each(["confirm", "invalidate", "delete"] as const)("reports indeterminate %s without a retry", async action => {
    const l = ledger([draft(10, dividendPostings(200))]);
    l.journals[action].mockRejectedValueOnce(new Error("timeout"));
    const { handler } = getCrudToolHarness(`${action}_journal`, { journals: l.journals, readonly: l.readonly });
    expect(parseMcpResponse(text(await handler({ id: action === "confirm" ? 10 : 1 })))).toMatchObject({
      category: "mutation_indeterminate", retry: "never", mutation_may_have_occurred: true,
    });
    expect(l.journals[action]).toHaveBeenCalledOnce();
  });

  it("update_journal holds share-capital postings on a draft without confirmation", async () => {
    const l = ledger([draft(10, [{ accounts_id: 5000, type: "D", amount: 1 }, { accounts_id: 1020, type: "C", amount: 1 }])]);
    const { handler } = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly });
    const postings = [{ accounts_id: 2950, type: "D", amount: 2500 }, { accounts_id: 2900, type: "C", amount: 2500 }];
    const held = await handler({ id: 10, data: { postings } });
    expect(isError(held)).toBe(true);
    expect(text(held)).toContain("share_capital_change_requires_confirmation");
    expect(text(held)).toContain("The draft was not changed.");
    expect(l.journals.update).not.toHaveBeenCalled();
  });

  it("update_journal holds new dividend postings over retained earnings (-84.81)", async () => {
    const l = ledger([draft(10, [{ accounts_id: 5000, type: "D", amount: 1 }, { accounts_id: 1020, type: "C", amount: 1 }])]);
    const { handler } = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly });
    const held = await handler({ id: 10, data: { postings: dividendPostings(500) } });
    expect(text(held)).toContain("dividend_exceeds_retained_earnings");
    expect(text(held)).toContain("-84.81");
    expect(l.journals.update).not.toHaveBeenCalled();
  });

  it("update_journal holds a dividend draft moved before the journal that made retained earnings (-500)", async () => {
    const l = ledger([draft(10, dividendPostings(300))]);
    const { handler } = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly });
    const held = await handler({ id: 10, data: { effective_date: "2025-11-30" } });
    expect(text(held)).toContain("dividend_exceeds_retained_earnings");
    expect(text(held)).toContain("-300");
    expect(l.journals.update).not.toHaveBeenCalled();
  });

  it("update_journal changes only the title of a dividend draft without a ledger scan", async () => {
    const l = ledger([draft(10, dividendPostings(500))]);
    const { handler } = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly });
    const result = await handler({ id: 10, data: { title: "Dividend 2026" } });
    expect(isError(result)).toBe(false);
    expect(l.journals.update).toHaveBeenCalledWith(10, { title: "Dividend 2026" });
    expect(l.journals.listAllWithPostings).not.toHaveBeenCalled();
  });

  it("confirm_journal registers one 300 draft and holds the second (-184.81)", async () => {
    const l = ledger([draft(10, dividendPostings(300)), draft(11, dividendPostings(300))]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    const first = await handler({ id: 10 });
    expect(isError(first)).toBe(false);
    expect(text(first)).toContain("115.19 EUR left");
    const second = await handler({ id: 11 });
    expect(isError(second)).toBe(true);
    expect(text(second)).toContain("dividend_exceeds_retained_earnings");
    expect(text(second)).toContain("-184.81");
    expect(text(second)).toContain("The journal was not registered.");
    expect(l.journals.confirm).toHaveBeenCalledTimes(1);
    expect(l.journals.confirm).toHaveBeenCalledWith(10);
  });

  it("confirm_journal registers exactly one of two concurrent 300 drafts against 415.19 (Astra rr1 A1)", async () => {
    const l = ledger([draft(10, dividendPostings(300)), draft(11, dividendPostings(300))]);
    // Synchronized ledger reads: each read waits for the other one (or 50 ms), so both
    // checks see the same ledger unless the second check waits for the first registration.
    const read = l.journals.listAllWithPostings.getMockImplementation()!;
    let arrived = 0;
    let bothArrived!: () => void;
    const barrier = new Promise<void>(resolve => { bothArrived = resolve; });
    l.journals.listAllWithPostings.mockImplementation(async () => {
      if (++arrived === 2) bothArrived();
      await Promise.race([barrier, new Promise(resolve => setTimeout(resolve, 50))]);
      return read();
    });
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    const results = await Promise.all([handler({ id: 10 }), handler({ id: 11 })]);
    expect(results.filter(isError)).toHaveLength(1);
    expect(text(results.find(isError))).toContain("-184.81");
    expect(l.journals.confirm).toHaveBeenCalledTimes(1);
  });

  it("confirm_journal holds a storno-signed dividend draft exactly like the positive one (Astra full2 A1)", async () => {
    const storno: P[] = [{ accounts_id: 2960, type: "C", amount: -500 }, { accounts_id: 2650, type: "D", amount: -500 }];
    const l = ledger([draft(10, dividendPostings(500)), draft(11, storno)]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    for (const id of [10, 11]) {
      const held = await handler({ id });
      expect(isError(held)).toBe(true);
      expect(text(held)).toContain("dividend_exceeds_retained_earnings");
      expect(text(held)).toContain("-84.81");
    }
    expect(l.journals.confirm).not.toHaveBeenCalled();
  });

  // Astra full2 A2: an in-process draft update must not slip between confirm's read and its registration.
  function applyingUpdates(l: ReturnType<typeof ledger>, delayMs: number) {
    l.journals.update.mockImplementation((async (id: number, data: { postings?: P[] }) => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      if (data.postings) l.store.get(id)!.postings = structuredClone(data.postings);
      return { code: 0, messages: [] };
    }) as never);
  }
  const registeredRetainedEarnings = (l: ReturnType<typeof ledger>) => Math.round([...l.store.values()]
    .filter(j => j.registered)
    .flatMap(j => j.postings)
    .filter(p => p.accounts_id === 2960)
    .reduce((sum, p) => sum + (p.type === "C" ? p.amount : -p.amount), 0) * 100) / 100;

  for (const tool of ["confirm_journal", "batch_confirm_journals"] as const) {
    it(`${tool} never registers an updated 300 validated against its stale 100 (Astra full2 A2)`, async () => {
      const l = ledger([draft(10, dividendPostings(100)), draft(11, dividendPostings(200))]);
      applyingUpdates(l, 20);
      const update = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly }).handler;
      const confirm = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly }).handler;
      const confirmA = tool === "confirm_journal"
        ? () => confirm({ id: 10 })
        : () => getCrudToolHarness("batch_confirm_journals", { journals: l.journals, readonly: l.readonly }).handler({ ids: [10], reason: "race" });
      const updated = update({ id: 10, data: { postings: dividendPostings(300) } });
      await new Promise(resolve => setTimeout(resolve, 1));
      const confirmedB = confirm({ id: 11 });
      await new Promise(resolve => setTimeout(resolve, 1));
      await Promise.all([updated, confirmedB, confirmA()]);
      expect(isError(await updated)).toBe(false);
      // 415.19 registered; 300 + 200 would leave -84.81. One of them must be held.
      expect(registeredRetainedEarnings(l)).toBeGreaterThanOrEqual(0);
      expect(l.journals.confirm).toHaveBeenCalledTimes(1);
    });
  }

  it("confirm_journal checks a draft that changes from ordinary to a dividend mid-confirm (Astra full2 A2)", async () => {
    const l = ledger([draft(10, [{ accounts_id: 5000, type: "D", amount: 50 }, { accounts_id: 1020, type: "C", amount: 50 }])]);
    applyingUpdates(l, 0);
    // The confirm's read is slow: its snapshot is taken at call time and arrives 20 ms later.
    const read = l.journals.get.getMockImplementation()!;
    let first = true;
    l.journals.get.mockImplementation(async (id: number) => {
      const snapshot = await read(id);
      if (first) { first = false; await new Promise(resolve => setTimeout(resolve, 20)); }
      return snapshot;
    });
    const confirm = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly }).handler;
    const update = getCrudToolHarness("update_journal", { journals: l.journals, readonly: l.readonly }).handler;
    const confirmed = confirm({ id: 10 });
    await new Promise(resolve => setTimeout(resolve, 1));
    const updated = await update({ id: 10, data: { postings: dividendPostings(300) } });
    expect(isError(await confirmed)).toBe(false);
    // The update waited for the registration and then met a registered journal.
    expect(isError(updated)).toBe(true);
    expect(text(updated)).toContain("confirmed_record_immutable");
    expect(l.store.get(10)!.postings[0]!.accounts_id).toBe(5000);
  });

  it("confirm_journal confirms an ordinary journal without a ledger scan", async () => {
    const l = ledger([draft(12, [{ accounts_id: 5000, type: "D", amount: 50 }, { accounts_id: 1020, type: "C", amount: 50 }])]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    const result = await handler({ id: 12 });
    expect(isError(result)).toBe(false);
    expect(l.journals.confirm).toHaveBeenCalledWith(12);
    expect(l.journals.listAllWithPostings).not.toHaveBeenCalled();
  });

  it("reports a later loss without declaring a covered dividend excessive", async () => {
    const l = ledger([
      draft(10, dividendPostings(300)),
      { ...draft(11, [{ accounts_id: 2960, type: "D", amount: 400 }, { accounts_id: 5000, type: "C", amount: 400 }], "2026-12-31"), registered: true },
    ]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    const held = await handler({ id: 10 });
    expect(text(held)).toContain("later_retained_earnings_shortfall");
    expect(text(held)).not.toMatch(/unlawful|exceeds retained earnings/i);
    expect(l.journals.confirm).not.toHaveBeenCalled();
  });

  it("checks a backdated dividend against the lowest later registered daily balance", async () => {
    const l = ledger([
      draft(10, dividendPostings(300), "2026-05-01"),
      { ...draft(11, dividendPostings(300)), registered: true },
      { ...draft(12, [{ accounts_id: 2960, type: "C", amount: 300 }, { accounts_id: 1020, type: "D", amount: 300 }], "2026-07-01"), registered: true },
    ]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly });
    const held = await handler({ id: 10 });
    expect(l.journals.confirm).not.toHaveBeenCalled();
    expect(text(held)).toContain("later_retained_earnings_shortfall");
    expect(text(held)).toContain("2026-06-12");
    expect(text(held)).toContain("-184.81");
    // A credit on the payout date covers it, regardless of the list order.
    l.store.get(12)!.effective_date = "2026-06-12";
    await handler({ id: 10 });
    expect(l.journals.confirm).toHaveBeenCalledWith(10);
  });

  it("batch confirmation uses the fresh journal when the cached list says registered", async () => {
    const l = ledger([draft(10, dividendPostings(100))]);
    l.journals.listAllCached.mockResolvedValue([{ ...l.store.get(10)!, registered: true }]);
    const { handler } = getCrudToolHarness("batch_confirm_journals", { journals: l.journals, readonly: l.readonly });
    const result = parseToolPayload<BatchConfirmJournalsPayload>(text(await handler({ ids: [10], reason: "month end" })));
    expect(result.confirmed_count).toBe(1);
    expect(l.journals.confirm).toHaveBeenCalledWith(10);
  });

  it("batch_confirm_journals holds the draft that would overdraw retained earnings", async () => {
    const l = ledger([
      draft(12, [{ accounts_id: 5000, type: "D", amount: 50 }, { accounts_id: 1020, type: "C", amount: 50 }]),
      draft(10, dividendPostings(300)),
      draft(11, dividendPostings(300)),
    ]);
    const { handler } = getCrudToolHarness("batch_confirm_journals", { journals: l.journals, readonly: l.readonly });
    const result = parseToolPayload<BatchConfirmJournalsPayload>(text(await handler({ ids: [12, 10, 11], reason: "month end" })));
    expect(result.confirmed_count).toBe(2);
    expect(result.held_count).toBe(1);
    expect(result.results).toEqual([
      { id: 12, status: "confirmed" },
      { id: 10, status: "confirmed" },
      expect.objectContaining({ id: 11, status: "held_equity_guard", category: "dividend_exceeds_retained_earnings" }),
    ]);
    expect(result.results[2]!.error).toContain("confirm_journal");
    expect(l.journals.confirm).toHaveBeenCalledTimes(2);
  });

  it("reads the ledger fresh before the floor (A4)", async () => {
    // 1000 in the cached view; 800 of dividends registered elsewhere leave 200 once the cache is dropped.
    const l = ledger([]);
    let fresh = false;
    l.journals.invalidateListCache.mockImplementation(() => { fresh = true; });
    l.journals.listAllWithPostings.mockImplementation(async () => [{
      id: 1, effective_date: "2025-12-01", registered: true, is_deleted: false,
      postings: [{ accounts_id: 2960, type: "C", amount: fresh ? 200 : 1000 }, { accounts_id: 1020, type: "D", amount: fresh ? 200 : 1000 }],
    }]);
    const { handler } = getCrudToolHarness("create_journal", {
      journals: { ...l.journals, create: vi.fn() }, readonly: l.readonly,
    });
    const held = await handler({ effective_date: "2026-06-12", postings: dividendPostings(500) });
    expect(text(held)).toContain("dividend_exceeds_retained_earnings");
    expect(text(held)).toContain("-300");
  });

  describe("single-use equity exception handle (A3)", () => {
    type Refusal = { category?: string; equity_exception_handle?: string; handle_error?: string; exception_detail?: string; additional_exceptions?: unknown[] };
    const payload = (r: unknown) => parseMcpResponse(text(r)) as Refusal;
    const tools = (l: ReturnType<typeof ledger>, runtime: RuntimeSafetyContext) => ({
      create: getCrudToolHarness("create_journal", { journals: l.journals, readonly: l.readonly }, runtime).handler,
      confirm: getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly }, runtime).handler,
    });
    const dividendJournal = (amount: number) => ({ effective_date: "2026-06-12", postings: dividendPostings(amount) });

    it.each(["client", "amount", "currency", "project"])("binds the journal %s even with identical EUR amounts", async change => {
      const l = ledger([]);
      const { create } = tools(l, createTestRuntimeSafetyContext());
      const request = (changed: boolean) => ({
        effective_date: "2026-06-12", clients_id: changed && change === "client" ? 88 : 77,
        postings: [{ accounts_id: 2940, type: "D" }, { accounts_id: 2650, type: "C" }].map(row => ({
          ...row, amount: changed && change === "amount" ? 105 : 100, base_amount: 90,
          cl_currencies_id: changed && change === "currency" ? "GBP" : "USD",
          projects_project_id: changed && change === "project" ? 2 : 1,
        })),
      });
      const handle = payload(await create(request(false))).equity_exception_handle;
      expect(handle).toBeTruthy();
      const retry = { ...request(true), equity_review_acknowledged: true };
      const result = payload(await create({ ...retry, equity_exception_handle: handle }));
      expect(result.handle_error).toBe("equity_exception_mismatch");
      expect(l.journals.create).not.toHaveBeenCalled();
      expect(isError(await create({ ...retry, equity_exception_handle: result.equity_exception_handle }))).toBe(false);
    });

    it("holds the same draft's confirmation after a client-only change", async () => {
      const l = ledger([draft(11, dividendPostings(500))]);
      const { confirm } = tools(l, createTestRuntimeSafetyContext());
      const handle = payload(await confirm({ id: 11 })).equity_exception_handle;
      expect(handle).toBeTruthy();
      Object.assign(l.store.get(11)!, { clients_id: 88 });
      const changed = await confirm({ id: 11, dividend_over_limit_acknowledged: true, equity_exception_handle: handle });
      expect(payload(changed).handle_error).toBe("equity_exception_mismatch");
      expect(l.journals.confirm).not.toHaveBeenCalled();
    });

    it("labels the internal year-end reserve allocation separately from payouts", async () => {
      const l = ledger([draft(11, [
        { accounts_id: 2970, type: "D", amount: 1000 },
        { accounts_id: 2960, type: "C", amount: 500 },
        { accounts_id: 2940, type: "C", amount: 500 },
      ])]);
      const { confirm } = tools(l, createTestRuntimeSafetyContext());
      const held = payload(await confirm({id:11}));
      expect(held.category).toBe("reserve_allocation_requires_review");
      expect(held.equity_exception_handle).toBeTruthy();
      expect(isError(await confirm({id:11, equity_review_acknowledged:true, equity_exception_handle:held.equity_exception_handle}))).toBe(false);
    });

    it("requires a fresh owner decision for reserve release on each step", async () => {
      const l = ledger([]);
      const { create, confirm } = tools(l, createTestRuntimeSafetyContext());
      const request = { ...dividendJournal(100), postings: [{ accounts_id: 2940, type: "D", amount: 100 }, { accounts_id: 2960, type: "C", amount: 100 }], equity_review_acknowledged: true };
      const blocked = payload(await create(request));
      expect(blocked.category).toBe("reserve_payout_requires_review");
      expect(blocked.equity_exception_handle).toBeTruthy();
      expect(isError(await create({ ...request, equity_exception_handle: blocked.equity_exception_handle }))).toBe(false);
      expect(l.journals.create.mock.calls[0]![0]).not.toHaveProperty("equity_review_acknowledged");
      const id = 101;
      const hold = payload(await confirm({ id }));
      expect(hold.equity_exception_handle).toBeTruthy();
      expect(isError(await confirm({ id, equity_review_acknowledged: true, equity_exception_handle: hold.equity_exception_handle }))).toBe(false);
    });

    it.each(["invalidate_transaction","invalidate_journal","delete_journal"])("allows a reviewed correction only against the same floor on %s", async tool => {
      const l = ledger([{ ...draft(10, dividendPostings(200)), registered: true }]);
      Object.assign(l.store.get(1)!, { operation_type: "TRANSACTION", operations_id: 88 });
      const invalidate = vi.fn().mockResolvedValue({ code: 0 });
      const { handler } = getCrudToolHarness(tool, { transactions: { invalidate }, journals: l.journals, readonly: l.readonly }, createTestRuntimeSafetyContext());
      const id = tool === "invalidate_transaction" ? 88 : 1;
      const call = (handle?: string) => handler({ id, equity_review_acknowledged: true, equity_exception_handle: handle });
      const blocked = payload(await call());
      expect(blocked.category).toBe("later_retained_earnings_shortfall");
      expect(blocked.equity_exception_handle).toBeTruthy();
      l.store.get(10)!.postings = dividendPostings(201);
      const changed = payload(await call(blocked.equity_exception_handle));
      expect(changed.handle_error).toBe("equity_exception_mismatch");
      expect(isError(await call(changed.equity_exception_handle))).toBe(false);
      expect(isError(await call(changed.equity_exception_handle))).toBe(true);
      expect(id === 88 ? invalidate : tool === "delete_journal" ? l.journals.delete : l.journals.invalidate).toHaveBeenCalledOnce();
    });

    it.each([
      ["PROJECT", "transaction_not_confirmed"],
      ["CONFIRMED", "transaction_journal_unverified"],
    ])("refuses invalidate_transaction with no registered journal for a %s row as %s", async (status, category) => {
      const l = ledger([]);
      const invalidate = vi.fn().mockResolvedValue({ code: 0 });
      const get = vi.fn().mockResolvedValue({ id: 77, status });
      const { handler } = getCrudToolHarness("invalidate_transaction", { transactions: { invalidate, get }, journals: l.journals, readonly: l.readonly }, createTestRuntimeSafetyContext());
      const result = await handler({ id: 77 });
      expect(isError(result)).toBe(true);
      const body = payload(result) as { category?: string; error?: string };
      expect(body.category).toBe(category);
      if (status === "PROJECT") expect(body.error).toContain("delete_transaction");
      expect(invalidate).not.toHaveBeenCalled();
    });

    it.each(["initial balance", "later amount", "later date"])("requires fresh approval after a changed %s", async change => {
      const l = ledger([{ ...draft(11, dividendPostings(200), "2026-07-12"), registered: true }]);
      const { create } = tools(l, createTestRuntimeSafetyContext());
      const request = dividendJournal(300);
      const handle = payload(await create(request)).equity_exception_handle;
      expect(handle).toBeDefined();
      if (change === "initial balance") {
        // Same later shortfall, but a different as-of balance.
        l.store.set(12, { ...draft(12, dividendPostings(50), "2026-05-01"), registered: true });
        l.store.get(11)!.postings = dividendPostings(150);
      } else if (change === "later amount") l.store.get(11)!.postings = dividendPostings(210);
      else l.store.get(11)!.effective_date = "2026-07-13";
      const retry = { ...request, dividend_over_limit_acknowledged: true };
      const refused = payload(await create({ ...retry, equity_exception_handle: handle }));
      expect(l.journals.create).not.toHaveBeenCalled();
      expect(refused.handle_error).toBe("equity_exception_mismatch");
      expect(refused.equity_exception_handle).not.toBe(handle);
      const accepted = await create({ ...retry, equity_exception_handle: refused.equity_exception_handle });
      expect(isError(accepted)).toBe(false);
      expect(l.journals.create).toHaveBeenCalledTimes(1);
    });

    it("refuses the flag on a first call and returns a handle; nothing is created", async () => {
      const l = ledger([]);
      const { create } = tools(l, createTestRuntimeSafetyContext());
      const first = payload(await create({ ...dividendJournal(500), dividend_over_limit_acknowledged: true }));
      expect(first.category).toBe("dividend_exceeds_retained_earnings");
      expect(first.equity_exception_handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.exception_detail).toContain("flag alone is not accepted");
      expect(l.journals.create).not.toHaveBeenCalled();
    });

    it("creates with the flag and the handle; another amount is a mismatch and burns the handle", async () => {
      const l = ledger([]);
      const { create } = tools(l, createTestRuntimeSafetyContext());
      const handle = payload(await create(dividendJournal(500))).equity_exception_handle;
      const mismatch = payload(await create({ ...dividendJournal(600), dividend_over_limit_acknowledged: true, equity_exception_handle: handle }));
      expect(mismatch.handle_error).toBe("equity_exception_mismatch");
      expect(mismatch.equity_exception_handle).not.toBe(handle);
      const reused = payload(await create({ ...dividendJournal(500), dividend_over_limit_acknowledged: true, equity_exception_handle: handle }));
      expect(reused.handle_error).toBe("plan_handle_consumed");
      expect(l.journals.create).not.toHaveBeenCalled();
      const fresh = payload(await create(dividendJournal(500))).equity_exception_handle;
      const created = await create({ ...dividendJournal(500), dividend_over_limit_acknowledged: true, equity_exception_handle: fresh });
      expect(isError(created)).toBe(false);
      expect(text(created)).toContain("exceeds retained earnings by 84.81");
      expect(l.journals.create).toHaveBeenCalledTimes(1);
      expect(l.journals.create.mock.calls[0]![0]).not.toHaveProperty("equity_exception_handle");
    });

    it("a create handle does not register the draft; confirm's own handle does", async () => {
      const l = ledger([]);
      const { create, confirm } = tools(l, createTestRuntimeSafetyContext());
      const createHandle = payload(await create(dividendJournal(500))).equity_exception_handle;
      const created = await create({ ...dividendJournal(500), dividend_over_limit_acknowledged: true, equity_exception_handle: createHandle });
      const id = (parseMcpResponse(text(created)) as { id: number }).id;
      const freshCreateHandle = payload(await create(dividendJournal(500))).equity_exception_handle;
      const wrongStep = payload(await confirm({ id, dividend_over_limit_acknowledged: true, equity_exception_handle: freshCreateHandle }));
      expect(wrongStep.handle_error).toBe("equity_exception_mismatch");
      expect(l.journals.confirm).not.toHaveBeenCalled();
      const confirmHandle = payload(await confirm({ id })).equity_exception_handle;
      const done = await confirm({ id, dividend_over_limit_acknowledged: true, equity_exception_handle: confirmHandle });
      expect(isError(done)).toBe(false);
      expect(l.journals.confirm).toHaveBeenCalledWith(id);
    });

    it("an expired handle is refused with a new one", async () => {
      const l = ledger([]);
      const runtime = createTestRuntimeSafetyContext();
      const { create } = tools(l, runtime);
      const handle = payload(await create(dividendJournal(500))).equity_exception_handle;
      runtime.advanceTime(600_001);
      const expired = payload(await create({ ...dividendJournal(500), dividend_over_limit_acknowledged: true, equity_exception_handle: handle }));
      expect(expired.handle_error).toBe("plan_handle_expired");
      expect(expired.equity_exception_handle).toBeDefined();
      expect(l.journals.create).not.toHaveBeenCalled();
    });

    it("confirm_journal registers the second 300 draft with the acknowledgement and its handle (184.81 short)", async () => {
      const l = ledger([draft(10, dividendPostings(300)), draft(11, dividendPostings(300))]);
      const { confirm } = tools(l, createTestRuntimeSafetyContext());
      await confirm({ id: 10 });
      const handle = payload(await confirm({ id: 11 })).equity_exception_handle;
      const done = await confirm({ id: 11, dividend_over_limit_acknowledged: true, equity_exception_handle: handle });
      expect(isError(done)).toBe(false);
      expect(text(done)).toContain("184.81");
      expect(l.journals.confirm).toHaveBeenCalledTimes(2);
    });

    it("share capital and an over-limit dividend in one journal: one refusal lists both, one handle covers both", async () => {
      const l = ledger([]);
      const { create } = tools(l, createTestRuntimeSafetyContext());
      const journal = { effective_date: "2026-06-12", postings: [
        { accounts_id: 2950, type: "D", amount: 2500 }, { accounts_id: 2900, type: "C", amount: 2500 }, ...dividendPostings(500),
      ] };
      const first = payload(await create(journal));
      expect(first.category).toBe("share_capital_change_requires_confirmation");
      expect(first.additional_exceptions).toEqual([expect.objectContaining({ category: "dividend_exceeds_retained_earnings" })]);
      const onlyShare = payload(await create({ ...journal, share_capital_change_confirmed: true, equity_exception_handle: first.equity_exception_handle }));
      expect(onlyShare.category).toBe("dividend_exceeds_retained_earnings");
      const done = await create({ ...journal, share_capital_change_confirmed: true, dividend_over_limit_acknowledged: true, equity_exception_handle: onlyShare.equity_exception_handle });
      expect(isError(done)).toBe(false);
      expect(l.journals.create).toHaveBeenCalledTimes(1);
    });

    it("an ordinary journal never touches the plan store", async () => {
      const l = ledger([]);
      const runtime = createTestRuntimeSafetyContext();
      const { create } = tools(l, runtime);
      await create({ effective_date: "2026-06-12", postings: [{ accounts_id: 5000, type: "D", amount: 5 }, { accounts_id: 1020, type: "C", amount: 5 }] });
      expect(runtime.planStore.stats).toEqual({ active: 0, tombstones: 0 });
    });

    it("without a runtime a flagged exception is refused, never accepted on the flag alone", async () => {
      const l = ledger([]);
      const { handler } = getCrudToolHarness("create_journal", { journals: l.journals, readonly: l.readonly });
      const result = payload(await handler({ ...dividendJournal(500), dividend_over_limit_acknowledged: true }));
      expect(result.category).toBe("runtime_safety_context_required");
      expect(l.journals.create).not.toHaveBeenCalled();
    });
  });

  it("does not drop the journals cache for a journal without equity postings (A4)", async () => {
    const l = ledger([]);
    const { handler } = getCrudToolHarness("create_journal", {
      journals: { ...l.journals, create: vi.fn().mockResolvedValue({ code: 0, messages: [], created_object_id: 5 }) }, readonly: l.readonly,
    });
    await handler({ effective_date: "2026-06-12", postings: [{ accounts_id: 5000, type: "D", amount: 5 }, { accounts_id: 1020, type: "C", amount: 5 }] });
    expect(l.journals.invalidateListCache).not.toHaveBeenCalled();
  });

  it("holds a payout netted in its own journal by a result credit while retained earnings are below zero (Fable A1)", async () => {
    const l = ledger([
      { id: 5, effective_date: "2026-01-10", registered: true, is_deleted: false, postings: [
        { accounts_id: 2960, type: "D", amount: 1000 }, { accounts_id: 1020, type: "C", amount: 1000 }] },
      draft(10, [...dividendPostings(500), { accounts_id: 9000, type: "D", amount: 500 }, { accounts_id: 2970, type: "C", amount: 500 }]),
    ]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly }, createTestRuntimeSafetyContext());
    const held = await handler({ id: 10 });
    expect(isError(held)).toBe(true);
    expect(parseMcpResponse(text(held))).toMatchObject({
      category: "dividend_exceeds_retained_earnings", retained_earnings: { balance_after: -584.81 },
    });
    expect(l.journals.confirm).not.toHaveBeenCalled();
  });

  it("points a floor refusal on prepare_dividend_package's own draft at the books, not at a new package (Fable A5)", async () => {
    const l = ledger([{ ...draft(10, dividendPostings(500)), document_number: "DIV-2026-06-12-7" }]);
    const { handler } = getCrudToolHarness("confirm_journal", { journals: l.journals, readonly: l.readonly }, createTestRuntimeSafetyContext());
    const refusal = parseMcpResponse(text(await handler({ id: 10 }))) as { category: string; next_action: string };
    expect(refusal.category).toBe("dividend_exceeds_retained_earnings");
    expect(refusal.next_action).toContain("register the previous financial year's close");
    // Astra T3: the close goes through the guarded year-end workflow, never a hand-made journal.
    expect(refusal.next_action).toContain("through prepare_year_end_close");
    expect(refusal.next_action).toContain("Never book the close by hand with create_journal");
    expect(refusal.next_action).not.toContain("book it from the approved annual report");
    // Astra re-review C2: a later confirm would rest on the old capacity check; a fresh package is required.
    expect(refusal.next_action).toContain("run prepare_dividend_package again (fresh preview with the full capacity check");
    expect(refusal.next_action).not.toContain("confirm it again once the close is registered");
    expect(refusal.next_action).not.toContain("Book a new dividend with prepare_dividend_package");
    // Astra round 3 C2: a package draft is never released by the acknowledgement flag; no retry advice.
    expect(refusal.next_action).not.toMatch(/retry/i);
    expect(refusal.next_action).not.toContain("dividend_over_limit_acknowledged");
    expect(refusal.next_action).not.toContain("equity_exception_handle");
    // Astra round 4 C2: the flag without a handle must not be told to come back with the handle either.
    const flagged = parseMcpResponse(text(await handler({ id: 10, dividend_over_limit_acknowledged: true }))) as {
      category: string; next_action: string; exception_detail?: string;
    };
    expect(flagged.category).toBe("dividend_exceeds_retained_earnings");
    expect(flagged.exception_detail).toContain("delete it and run prepare_dividend_package again");
    expect(flagged.exception_detail).not.toContain("pass the equity_exception_handle");
    expect(flagged.next_action).not.toMatch(/retry/i);
    const hand = ledger([{ ...draft(11, dividendPostings(500)), document_number: "DIV-001" }]);
    const other = getCrudToolHarness("confirm_journal", { journals: hand.journals, readonly: hand.readonly }, createTestRuntimeSafetyContext()).handler;
    const handAction = (parseMcpResponse(text(await other({ id: 11 }))) as { next_action: string }).next_action;
    expect(handAction).toContain("Book a new dividend with prepare_dividend_package");
    // A non-package booking keeps the acknowledgement route (already-paid payout, prior-period correction).
    expect(handAction).toContain("retry the same call with the flag and the equity_exception_handle");
    const handFlagged = parseMcpResponse(text(await other({ id: 11, dividend_over_limit_acknowledged: true }))) as { exception_detail?: string };
    expect(handFlagged.exception_detail).toContain("pass the equity_exception_handle from this refusal");
  });

  it("batch_confirm_journals issues no equity_exception_handle it never returns (Fable A4)", async () => {
    const l = ledger([draft(10, dividendPostings(500))]);
    const runtime = createTestRuntimeSafetyContext();
    const issued = vi.spyOn(runtime.planStore, "issue");
    const { handler } = getCrudToolHarness("batch_confirm_journals", { journals: l.journals, readonly: l.readonly }, runtime);
    const result = parseToolPayload<BatchConfirmJournalsPayload>(text(await handler({ ids: [10], reason: "month end" })));
    expect(result.results).toEqual([expect.objectContaining({ id: 10, status: "held_equity_guard" })]);
    expect(issued).not.toHaveBeenCalled();
  });

  it("batch_confirm_journals re-reads each journal without dropping the journals list cache (Fable A6)", async () => {
    const ordinary = (id: number) => draft(id, [{ accounts_id: 5000, type: "D", amount: 5 }, { accounts_id: 1020, type: "C", amount: 5 }]);
    const l = ledger([ordinary(12), ordinary(13)]);
    const invalidateItemCache = vi.fn();
    const { handler } = getCrudToolHarness("batch_confirm_journals", { journals: { ...l.journals, invalidateItemCache }, readonly: l.readonly });
    const result = parseToolPayload<BatchConfirmJournalsPayload>(text(await handler({ ids: [12, 13], reason: "month end" })));
    expect(result.confirmed_count).toBe(2);
    expect(l.journals.invalidateListCache).not.toHaveBeenCalled();
    expect(invalidateItemCache.mock.calls).toEqual([[12], [13]]);
    // Each confirm is preceded by its fresh read.
    expect(l.journals.get.mock.calls).toEqual([[12], [13]]);
  });
});
