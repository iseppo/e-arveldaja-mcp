import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile, readdir, realpath, stat } from "fs/promises";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { getAllowedRoots, resolveFilePath, validateFilePath } from "../file-validation.js";
import { parseDocument } from "../document-parser.js";
import {
  classifyReceiptDocument,
  extractReceiptFieldsFromText,
  hasAutoBookableReceiptFields,
  suggestBookingInternal,
} from "./receipt-extraction.js";
import { resolveSupplierInternal } from "./supplier-resolution.js";
import { registerReceiptInboxTools } from "./receipt-inbox.js";
import { parseMcpResponse, parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { ReceiptBatchFullPayload } from "../receipts/presenter.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { HttpError } from "../http-client.js";
import { fixturePurchaseReadback } from "../__fixtures__/purchase-readback.js";
import { draftFingerprint } from "../purchase-invoice-draft-fingerprint.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";

// Behavior tests exercise the granular constituent tools directly, so register
// with the full surface exposed (default hides them behind the merged tools).
const EXPOSE_GRANULAR = { enableLightyear: true, exposeGranularTools: true, exposeSetupTools: true, enableTaxTools: true, enableReferenceAdmin: true, enableAnnualReport: true, enableSales: true, enableProducts: true };

// The in-memory receipt filesystem has no persistent owner journals or locks.
vi.mock("../receipts/owner-booking.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../receipts/owner-booking.js")>(),
  ownerReceiptHold: vi.fn().mockResolvedValue(undefined),
  withOwnerReceiptLock: <T>(_key: string, run: () => Promise<T>) => run(),
}));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  const readFileMock = vi.fn();
  return {
    ...actual,
    open: vi.fn().mockImplementation(async (path: unknown) => {
      const isFile = String(path).toLowerCase().endsWith(".pdf");
      return {
        fd: 42,
        // fstat size tracks the served bytes: the capped read refuses a size mismatch.
        stat: vi.fn().mockImplementation(async () => ({
          isDirectory: () => !isFile,
          isFile: () => isFile,
          dev: 1,
          ino: isFile ? 3 : 2,
          size: isFile ? Buffer.from(await readFileMock(path)).length : 0,
          mtimeMs: 0,
        })),
        // Positional FileHandle.read over the bytes readFileMock serves for this path.
        read: vi.fn().mockImplementation(async (buffer: Buffer, offset: number, length: number, position: number) => {
          const bytes = Buffer.from(await readFileMock(path));
          const bytesRead = position >= bytes.length
            ? 0
            : bytes.copy(buffer, offset, position, Math.min(bytes.length, position + length));
          return { bytesRead, buffer };
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    }),
    readFile: readFileMock,
    readdir: vi.fn(),
    realpath: vi.fn(),
    stat: vi.fn(),
  };
});

vi.mock("../file-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../file-validation.js")>()),
  getAllowedRoots: vi.fn(),
  resolveFilePath: vi.fn(),
  validateFilePath: vi.fn(),
}));

vi.mock("../document-parser.js", () => ({
  parseDocument: vi.fn(),
}));

vi.mock("./receipt-extraction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./receipt-extraction.js")>()),
  classifyReceiptDocument: vi.fn(),
  extractReceiptFieldsFromText: vi.fn(),
  hasAutoBookableReceiptFields: vi.fn(),
  suggestBookingInternal: vi.fn(),
}));

vi.mock("./supplier-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supplier-resolution.js")>()),
  resolveSupplierInternal: vi.fn(),
}));

const parsedReceiptPage = { pages: [{ pageNum: 1, textItems: [{ text: "Supplier", x: 0, y: 1, width: 150, height: 10 }] }] };

const ORIGINAL_RULES_FILE = process.env.EARVELDAJA_RULES_FILE;

async function receiptRealpath(path: unknown): Promise<string> {
  const value = String(path);
  if (value === "/proc/self/fd/42" || value === "/dev/fd/42") {
    throw Object.assign(new Error("descriptor namespace unavailable"), { code: "ENOENT" });
  }
  return value;
}

const rulesDirs: string[] = [];

// Point the accounting-rules loader at a temp rules file; afterEach removes it
// even when the test fails.
function useRulesFile(content: string): void {
  const rulesDir = mkdtempSync(join(tmpdir(), "earv-rules-"));
  rulesDirs.push(rulesDir);
  const rulesFile = join(rulesDir, "accounting-rules.md");
  writeFileSync(rulesFile, content, "utf-8");
  process.env.EARVELDAJA_RULES_FILE = rulesFile;
  resetAccountingRulesCache();
}

// A /tmp/receipts folder holding one PDF, with path validation passing through.
function mockReceiptFolder(options: { fileName?: string; mtime?: string; bytes?: string } = {}): void {
  vi.mocked(realpath).mockImplementation(receiptRealpath as any);
  vi.mocked(readdir).mockResolvedValue([{ name: options.fileName ?? "receipt.pdf", isFile: () => true }] as any);
  vi.mocked(stat).mockImplementation(async (path) => {
    if (String(path) === "/tmp/receipts") return { isDirectory: () => true, isFile: () => false, dev: 1, ino: 2 } as any;
    return {
      isDirectory: () => false,
      isFile: () => true,
      dev: 1,
      ino: 3,
      size: 512,
      mtime: new Date(options.mtime ?? "2026-03-20T10:00:00.000Z"),
    } as any;
  });
  vi.mocked(readFile).mockResolvedValue(Buffer.from(options.bytes ?? "receipt pdf") as any);
  vi.mocked(resolveFilePath).mockImplementation((path) => path);
  vi.mocked(getAllowedRoots).mockReturnValue(["/tmp"]);
  vi.mocked(validateFilePath).mockImplementation(async (path) => path);
}

function supplierClient(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: "Runikon Retail OU",
    is_supplier: true,
    is_client: false,
    cl_code_country: "EST",
    is_member: false,
    send_invoice_to_email: false,
    send_invoice_to_accounting_email: false,
    is_deleted: false,
    ...overrides,
  };
}

function mockResolvedSupplier(client = supplierClient(), matchType = "exact_name"): void {
  vi.mocked(resolveSupplierInternal).mockResolvedValue({ found: true, created: false, match_type: matchType, client } as any);
}

const SOFTWARE_ACCOUNT = { id: 5230, name_est: "Software expense", name_eng: "Software expense", account_type_est: "Kulud", account_type_eng: "Expenses" };
const SOFTWARE_ARTICLE = { id: 501, name_est: "Software", name_eng: "Software", accounts_id: 5230, vat_accounts_id: 1510, cl_vat_articles_id: 1, is_disabled: false, priority: 1 };

function createdDraftInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 9001,
    clients_id: 7,
    client_name: "Runikon Retail OU",
    number: "POS-23-081972",
    create_date: "2026-03-20",
    cl_currencies_id: "EUR",
    gross_price: 124,
    bank_ref_number: null,
    status: "PROJECT",
    ...overrides,
  };
}

function createReceiptBatchApi(options: {
  clients?: unknown[];
  accounts?: unknown[];
  purchaseArticles?: unknown[];
  transactions?: unknown[];
  purchaseInvoices?: Record<string, unknown>;
  readonly?: Record<string, unknown>;
  transactionMethods?: Record<string, unknown>;
} = {}) {
  return {
    journals: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    clients: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue(options.clients ?? []) },
    purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]), ...options.purchaseInvoices },
    readonly: {
      getAccounts: vi.fn().mockResolvedValue(options.accounts ?? []),
      getPurchaseArticles: vi.fn().mockResolvedValue(options.purchaseArticles ?? []),
      getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
      ...options.readonly,
    },
    transactions: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue(options.transactions ?? []),
      get: vi.fn(async (id: number) => (options.transactions as any[] | undefined)?.find(tx => tx.id === id)),
      ...options.transactionMethods,
    },
  } as any;
}

function registerProcessReceiptBatch(api: unknown) {
  const server = { registerTool: vi.fn() } as any;
  registerReceiptInboxTools(server, api as any, createTestRuntimeSafetyContext(), EXPOSE_GRANULAR);
  const registration = server.registerTool.mock.calls.find(([name]: [string]) => name === "process_receipt_batch");
  if (!registration) throw new Error("Tool was not registered");
  return registration[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

afterEach(() => {
  if (ORIGINAL_RULES_FILE === undefined) {
    delete process.env.EARVELDAJA_RULES_FILE;
  } else {
    process.env.EARVELDAJA_RULES_FILE = ORIGINAL_RULES_FILE;
  }
  resetAccountingRulesCache();
  for (const dir of rulesDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// P0-3: create / create_and_confirm now require BOTH the SHA-256 manifest AND
// the consume-once plan handle minted by the matching dry_run on the same tool
// handler (its plan store lives on that handler's runtime context). Run a real
// dry_run through the handler and return the approved manifest + per-effect
// handles so an execute call can present the one the reviewer approved.
async function dryRunApproval(
  handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>,
  args: Record<string, unknown>,
): Promise<{ approved_manifest: unknown; plan_handles: { create: string; create_and_confirm: string } }> {
  const dry = parseToolPayload<ReceiptBatchFullPayload>((await handler({ ...args, execution_mode: "dry_run" })).content[0]!.text);
  if (!dry.approved_manifest || !dry.plan_handles) throw new Error("dry_run did not mint a plan handle");
  return { approved_manifest: dry.approved_manifest, plan_handles: dry.plan_handles };
}

describe("process_receipt_batch rollback handling", () => {
  // DOC-1: a rule rate "-" on a bill that charges VAT is held; before, the batch deducted that VAT.
  it.each([["24", false], ["-", true]] as const)("prefers accounting-rules.md over generic fallback suggestions in dry run (rule rate %s)", async (rate, held) => {
    useRulesFile(`# Accounting Rules

## Auto Booking
| match | category | purchase_article_id | purchase_account_id | vat_rate_dropdown | reason |
| --- | --- | --- | --- | --- | --- |
| Runikon Retail OÜ | saas_subscriptions | 999 | 5510 | ${rate} | Supplier-specific receipt rule |
`);

    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OÜ",
      invoice_number: "POS-23-081972",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [{ id: 5510, name_est: "Erikulu", name_eng: "Special expense", account_type_est: "Kulud", account_type_eng: "Expenses" }],
      purchaseArticles: [{ id: 999, name_est: "Erikulu", name_eng: "Special expense", accounts_id: 5510, vat_accounts_id: 1510, cl_vat_articles_id: 11, is_disabled: false, priority: 1 }],
    });
    const handler = registerProcessReceiptBatch(api);
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: false,
    });
    const payload = parseToolPayload<ReceiptBatchFullPayload>(result.content[0]!.text);

    expect(payload.results[0]!.booking_suggestion).toMatchObject({
      source: "local_rules",
      item: {
        cl_purchase_articles_id: 999,
        purchase_accounts_id: 5510,
        vat_rate_dropdown: rate,
      },
    });
    if (held) {
      expect(payload.results[0]).toMatchObject({ status: "needs_review", llm_fallback: { confidence_signals: expect.arrayContaining(["input_vat_deduction_unclear"]) } });
      return;
    }
    expect(payload.workflow).toMatchObject({
      contract: "workflow_action_v1",
      recommended_next_action: {
        kind: "approve_tool_call",
        tool: "process_receipt_batch",
        args: {
          folder_path: "/tmp/receipts",
          accounts_dimensions_id: 100,
          execution_mode: "create",
        },
      },
      approval_previews: [
        expect.objectContaining({
          title: "Approve receipt batch booking",
          accounting_impact: expect.arrayContaining(["1 purchase invoice"]),
          source_documents: ["/tmp/receipts"],
        }),
      ],
    });
  });

  it("does not apply the receipt file-date window to bank transactions (M08)", async () => {
    // Regression guard: a June-dated bank row must remain eligible for matching
    // even when the receipt FILE window (date_from/date_to) is July-only. If the
    // handler ever mapped date_from/date_to onto the bank filter again, the June
    // transaction would be dropped and no bank_match candidate would surface.
    mockReceiptFolder({ mtime: "2026-07-15T10:00:00.000Z" });
    vi.mocked(parseDocument).mockResolvedValue({ text: "ignored", pageCount: 1, result: parsedReceiptPage } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Supplier OÜ", invoice_number: "INV-1", invoice_date: "2026-07-15",
      total_net: 100, total_vat: 24, total_gross: 124, currency: "EUR", description: "Service",
      ref_number: "REF-JUNE", raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: { custom_title: "Service", amount: 1, total_net_price: 100, cl_purchase_articles_id: 501, purchase_accounts_id: 5230 },
      source: "fallback", suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier(supplierClient({ name: "Supplier OU" }));

    const api = createReceiptBatchApi({
      // June-dated PROJECT/type-C row: exact_amount(50)+client_id(15)+reference(20)=85 ≥ 70.
      // Its date is OUTSIDE the July file window on purpose.
      transactions: [
        { id: 1, accounts_dimensions_id: 100, status: "PROJECT", type: "C", date: "2026-06-30", amount: 124, clients_id: 7, ref_number: "REF-JUNE" },
      ],
    });
    const handler = registerProcessReceiptBatch(api);

    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: false,
      // ONLY the receipt file window is bounded (July); NO accounting bounds.
      date_from: "2026-07-01",
      date_to: "2026-07-31",
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    // The June bank row survived the July file window and matched.
    expect(payload.results[0]!.bank_match?.candidate?.transaction_id).toBe(1);
  });

  it("merges VAT-only local rules into an existing fallback booking suggestion", async () => {
    useRulesFile(`# Accounting Rules

## Auto Booking
| match | category | vat_rate_dropdown | reversed_vat_id | reason |
| --- | --- | --- | --- | --- |
| Runikon Retail OÜ | saas_subscriptions | - | 1 | VAT-only override |
`);

    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OÜ",
      invoice_number: "POS-23-081973",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_rate_dropdown: "24",
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
      suggested_account: {
        id: 5230,
        name_est: "Software expense",
        name_eng: "Software expense",
        account_type_est: "Kulud",
        account_type_eng: "Expenses",
      },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
    });
    const handler = registerProcessReceiptBatch(api);
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: false,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.results[0]!.booking_suggestion).toMatchObject({
      source: "local_rules",
      item: {
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_rate_dropdown: "-",
        reversed_vat_id: 1,
      },
    });
  });

  it("clears stale purchase-account dimensions when a local rule switches the account", async () => {
    useRulesFile(`# Accounting Rules

## Auto Booking
| match | category | purchase_article_id | purchase_account_id | reason |
| --- | --- | --- | --- | --- |
| Runikon Retail OÜ | saas_subscriptions | 999 | 5510 | Switch expense account |
`);

    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OÜ",
      invoice_number: "POS-23-081974",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        purchase_accounts_dimensions_id: 777,
        vat_rate_dropdown: "24",
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
      suggested_account: {
        id: 5230,
        name_est: "Software expense",
        name_eng: "Software expense",
        account_type_est: "Kulud",
        account_type_eng: "Expenses",
      },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT, { id: 5510, name_est: "Special expense", name_eng: "Special expense", account_type_est: "Kulud", account_type_eng: "Expenses" }],
      purchaseArticles: [SOFTWARE_ARTICLE, { id: 999, name_est: "Special expense", name_eng: "Special expense", accounts_id: 5510, vat_accounts_id: 1510, cl_vat_articles_id: 11, is_disabled: false, priority: 1 }],
    });
    const handler = registerProcessReceiptBatch(api);
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: false,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.results[0]!.booking_suggestion).toMatchObject({
      source: "local_rules",
      item: {
        cl_purchase_articles_id: 999,
        purchase_accounts_id: 5510,
      },
    });
    expect(payload.results[0]!.booking_suggestion.item.purchase_accounts_dimensions_id).toBeUndefined();
  });

  it("applies liability-account-only overrides without discarding an existing fallback booking suggestion", async () => {
    useRulesFile(`# Accounting Rules

## Auto Booking
| match | category | liability_account_id | reason |
| --- | --- | --- | --- |
| Runikon Retail OÜ | saas_subscriptions | 2315 | Liability override |
`);

    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OÜ",
      invoice_number: "POS-23-081974",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_rate_dropdown: "24",
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
      suggested_account: {
        id: 5230,
        name_est: "Software expense",
        name_eng: "Software expense",
        account_type_est: "Kulud",
        account_type_eng: "Expenses",
      },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
    });
    const handler = registerProcessReceiptBatch(api);
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: false,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.results[0]!.booking_suggestion).toMatchObject({
      source: "local_rules",
      suggested_liability_account_id: 2315,
      item: {
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
      },
    });
  });

  it.each([
    { label: "definitive upload rejection", error: new HttpError("upload failed", 409, "PUT", "/purchase_invoices/9001/document_user"), indeterminate: false },
    { label: "indeterminate upload failure", error: new Error("upload failed"), indeterminate: true },
  ])("handles $label without confusing rejection and uncertainty", async ({ error, indeterminate }) => {
    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OU",
      invoice_number: "POS-23-081972",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_accounts_id: 1510,
        cl_vat_articles_id: 1,
        vat_rate_dropdown: "24",
      },
      source: "supplier_history",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: {
        createAndSetTotals: vi.fn().mockResolvedValue(createdDraftInvoice()),
        uploadDocument: vi.fn().mockRejectedValue(error),
        confirmWithTotals: vi.fn().mockResolvedValue({}),
        invalidate: vi.fn().mockResolvedValue({}),
        discardCreatedInvoice: vi.fn().mockResolvedValue("deleted"),
      },
    });
    const handler = registerProcessReceiptBatch(api);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 100 });
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: true,
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    if (indeterminate) {
      expect(payload.summary).toMatchObject({ failed: 0, created: 0, matched: 0, needs_review: 1 });
      expect(payload.results[0]).toMatchObject({
        status: "needs_review",
        creation_partial: { created_invoice_id: 9001, mutation_occurred: true, automatic_retry_forbidden: true, cleanup: "unknown" },
        created_invoice: { id: 9001, status: "PROJECT", confirmed: false },
      });
      expect(payload.results[0].created_invoice).not.toHaveProperty("uploaded_document");
      expect(payload.results[0].notes.join(" ")).toContain("source_document_upload_unknown");
      expect(api.purchaseInvoices.uploadDocument).toHaveBeenCalledTimes(1);
      expect(api.purchaseInvoices.discardCreatedInvoice).not.toHaveBeenCalled();
      expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
      return;
    }

    expect(payload.summary.failed).toBe(1);
    expect(payload.summary.created).toBe(0);
    expect(payload.summary.matched).toBe(0);
    expect(payload.results[0]!.status).toBe("failed");
    expect(payload.results[0]!.error).toContain("upload failed");
    expect(payload.execution).toMatchObject({
      contract: "batch_execution_v1",
      mode: "EXECUTED",
      summary: {
        dry_run: false,
        scanned_files: 1,
        skipped_invalid_files: 0,
        created: 0,
        matched: 0,
        skipped_duplicate: 0,
        failed: 1,
        needs_review: 0,
        dry_run_preview: 0,
      },
      results: [],
      skipped: [],
      errors: [
        expect.objectContaining({
          classification: "purchase_invoice",
          status: "failed",
          error: expect.stringContaining("upload failed"),
        }),
      ],
      needs_review: [],
    });
    // The interpolated API error fragment is untrusted-OCR-wrapped inside the
    // note (#9); the server-authored template text stays clean.
    expect(payload.results[0]!.notes).toEqual(expect.arrayContaining([
      expect.stringMatching(/Deleted unconfirmed created purchase invoice 9001 because source document upload failed: <<UNTRUSTED_OCR_START:([0-9a-f]{32})>>\nupload failed\n<<UNTRUSTED_OCR_END:\1>>\./),
    ]));
    expect(api.purchaseInvoices.discardCreatedInvoice).toHaveBeenCalledWith(9001, expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(api.purchaseInvoices.invalidate).not.toHaveBeenCalled();
    expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it("legacy execute=true creates and uploads without confirming (#19)", async () => {
    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OU",
      invoice_number: "POS-23-081972",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_accounts_id: 1510,
        cl_vat_articles_id: 1,
        vat_rate_dropdown: "24",
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier();

    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: {
        createAndSetTotals: vi.fn().mockResolvedValue(createdDraftInvoice()),
        uploadDocument: vi.fn().mockResolvedValue({}),
        confirmWithTotals: vi.fn().mockResolvedValue({}),
        invalidate: vi.fn().mockResolvedValue({}),
      },
    });
    const handler = registerProcessReceiptBatch(api);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 100 });
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: true,
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.summary.created).toBe(1);
    expect(payload.results[0]!.status).toBe("created");
    expect(payload.results[0]!.created_invoice).toEqual(expect.objectContaining({
      id: 9001,
      // created_invoice.number echoes the OCR-extracted invoice number, so it is
      // sandbox-wrapped at output; assert the raw value is present inside.
      number: expect.stringContaining("POS-23-081972"),
      status: "PROJECT",
      confirmed: false,
      uploaded_document: true,
    }));
    expect(payload.results[0]!.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("Legacy execute=true maps to execution_mode=\"create\""),
      expect.stringContaining("Created purchase invoice was left unconfirmed"),
    ]));
    expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it("H05 execution_mode=create_and_confirm uses the default-preserving confirmation call", async () => {
    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Runikon Retail OU",
      invoice_number: "POS-23-081972",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: 24,
      total_gross: 124,
      currency: "EUR",
      description: "Software expense",
      raw_text: "Runikon invoice",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "Software expense",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_accounts_id: 1510,
        cl_vat_articles_id: 1,
        vat_rate_dropdown: "24",
      },
      source: "supplier_history",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier();

    let storedInvoice: any;
    let uploadedDocument: { name: string; contents: string } | undefined;
    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: {
        createAndSetTotals: vi.fn(async (body: any, vat: number | undefined, gross: number | undefined) => {
          storedInvoice = { ...fixturePurchaseReadback(body, vat, gross, true, 9001), base_document_files_id: null };
          return structuredClone(storedInvoice);
        }),
        get: vi.fn(async () => structuredClone(storedInvoice)),
        uploadDocument: vi.fn(async (_id: number, name: string, contents: string) => {
          uploadedDocument = { name, contents };
          storedInvoice.base_document_files_id = 19001;
          return {};
        }),
        getDocument: vi.fn(async () => {
          if (!uploadedDocument) throw new Error("No source document was uploaded");
          return { ...uploadedDocument };
        }),
        confirmWithTotals: vi.fn(async () => {
          storedInvoice.status = "CONFIRMED";
          return {};
        }),
        invalidate: vi.fn().mockResolvedValue({}),
      },
      transactionMethods: { get: vi.fn(), confirm: vi.fn() },
    });
    const handler = registerProcessReceiptBatch(api);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 100 });
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execution_mode: "create_and_confirm",
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create_and_confirm,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(payload.summary.created).toBe(1);
    expect(payload.results[0]!.status).toBe("created");
    expect(payload.results[0]!.created_invoice).toEqual(expect.objectContaining({
      id: 9001,
      // created_invoice.number echoes the OCR-extracted invoice number, so it is
      // sandbox-wrapped at output; assert the raw value is present inside.
      number: expect.stringContaining("POS-23-081972"),
      status: "CONFIRMED",
      confirmed: true,
      uploaded_document: true,
    }));
    expect((await api.purchaseInvoices.createAndSetTotals.mock.results[0]!.value).base_document_files_id).toBeNull();
    expect((await api.purchaseInvoices.get.mock.results[0]!.value).base_document_files_id).toBe(19001);
    expect(api.purchaseInvoices.getDocument).toHaveBeenCalledWith(9001);
    expect(uploadedDocument?.contents).toBe(Buffer.from("receipt pdf").toString("base64"));
    expect(api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledWith(9001, true, {
      expectedDraftFingerprint: draftFingerprint(await api.purchaseInvoices.get.mock.results[0]!.value),
    });
  });

  it("preserves supplier-history reverse charge in its canonical shape when OCR misses invoice VAT totals", async () => {
    mockReceiptFolder();

    vi.mocked(parseDocument).mockResolvedValue({
      text: "ignored",
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "OpenAI Ireland Limited",
      invoice_number: "INV-2026-03",
      invoice_date: "2026-03-20",
      due_date: "2026-03-20",
      total_net: 100,
      total_vat: undefined,
      total_gross: 100,
      currency: "EUR",
      description: "OpenAI API credits",
      raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: {
        custom_title: "OpenAI API credits",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_accounts_id: 1510,
        cl_vat_articles_id: 1,
        vat_rate_dropdown: "24",
        reversed_vat_id: 1,
      },
      source: "supplier_history",
      suggested_purchase_article: { id: 501, name: "Software" },
      matched_invoice_id: 12,
      matched_invoice_number: "OA-2026-02",
    } as any);
    mockResolvedSupplier(supplierClient({ name: "OpenAI Ireland Limited", cl_code_country: "IRL" }));

    const api = createReceiptBatchApi({
      clients: [supplierClient({ name: "OpenAI Ireland Limited", cl_code_country: "IRL" })],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: {
        createAndSetTotals: vi.fn().mockResolvedValue(createdDraftInvoice({ client_name: "OpenAI Ireland Limited", number: "INV-2026-03", gross_price: 100 })),
        uploadDocument: vi.fn().mockResolvedValue({}),
        confirmWithTotals: vi.fn().mockResolvedValue({}),
      },
    });
    const handler = registerProcessReceiptBatch(api);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 100 });
    await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: true,
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create,
    });

    expect(api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledTimes(1);
    expect(api.purchaseInvoices.createAndSetTotals.mock.calls[0]![0].items[0]).toMatchObject({
      vat_rate_dropdown: "0",
      vat_accounts_id: null,
      vat_accounts_dimensions_id: null,
      cl_vat_articles_id: null,
      reversed_vat_id: 1,
    });
  });

  it("contract gate (#19): foreign-supplier reverse-charge default does not auto-create+confirm at execute=true", async () => {
    // Foreign supplier, no explicit reverse-charge phrase, no supplier
    // history with reversed_vat_id. applyReverseChargeAutoDetection sets
    // the default; the row's confidence drops to medium with the
    // foreign_reverse_charge_default_unverified signal; the contract
    // gate routes it to needs_review instead of create+confirm.
    mockReceiptFolder({ fileName: "anthropic.pdf", mtime: "2026-04-20T10:00:00.000Z", bytes: "anthropic pdf" });
    // raw_text intentionally contains NO reverse-charge phrasing in any
    // of the supported languages — we want Case 3 (foreign-supplier
    // default) to fire, not Case 2 (phrase_match), so the contract gate
    // can be exercised on the unverified-default path.
    const plainText = "Anthropic invoice for Claude Max subscription, USD 100, no VAT mentioned.";
    vi.mocked(parseDocument).mockResolvedValue({
      text: plainText,
      pageCount: 1, result: parsedReceiptPage,
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Anthropic, PBC",
      invoice_number: "ANT-001",
      invoice_date: "2026-04-20",
      due_date: "2026-04-20",
      total_net: 100,
      total_vat: 0,
      total_gross: 100,
      currency: "USD",
      description: "Claude Max subscription",
      raw_text: plainText,
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    // Fresh object per call: applyReverseChargeAutoDetection mutates the
    // suggestion in place (sets reversed_vat_id / reverse_charge_reason). The
    // dry_run projection and the create projection each call this once, and in
    // production suggestBookingInternal returns a new object every time — a
    // shared mockResolvedValue object would carry the first run's mutation into
    // the second and suppress the foreign_reverse_charge_default_unverified signal.
    vi.mocked(suggestBookingInternal).mockImplementation(async () => ({
      item: {
        custom_title: "Claude Max subscription",
        amount: 1,
        total_net_price: 100,
        cl_purchase_articles_id: 501,
        purchase_accounts_id: 5230,
        vat_rate_dropdown: "0",
      },
      source: "fallback",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any));
    mockResolvedSupplier(supplierClient({ id: 200, name: "Anthropic", cl_code_country: "USA" }), "name_normalized");

    const api = createReceiptBatchApi({
      clients: [supplierClient({ id: 200, name: "Anthropic", cl_code_country: "USA" })],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: {
        createAndSetTotals: vi.fn(),
        uploadDocument: vi.fn(),
        confirmWithTotals: vi.fn(),
        invalidate: vi.fn(),
      },
      readonly: { getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Seppo AI OÜ" }) },
    });
    const handler = registerProcessReceiptBatch(api);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 100 });
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execute: true,
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create,
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
    expect(api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
    expect(payload.summary.created).toBe(0);
    expect(payload.summary.needs_review).toBe(1);
    expect(payload.results[0]!.status).toBe("needs_review");
    expect(payload.results[0]!.llm_fallback.confidence).toBe("medium");
    expect(payload.results[0]!.llm_fallback.confidence_signals).toEqual(
      expect.arrayContaining(["foreign_reverse_charge_default_unverified"]),
    );
    // The row carries the auto-applied reverse-charge flag and reason so a
    // reviewer sees what was assumed; only the create/confirm step is
    // gated.
    expect(payload.results[0]!.booking_suggestion.reverse_charge_reason)
      .toBe("foreign_supplier_default");
    expect(payload.results[0]!.booking_suggestion.item.reversed_vat_id).toBe(7);
  });

  it("threads parser OCR quality metadata into receipt confidence signals", async () => {
    mockReceiptFolder({ mtime: "2026-04-20T10:00:00.000Z" });
    vi.mocked(parseDocument).mockResolvedValue({
      text: "Acme OÜ\nInvoice INV-1\nTotal 12.00 EUR",
      pageCount: 1,
      ocrPartialFailure: true,
      result: {
        pages: [{
          pageNum: 1,
          textItems: [
            { text: "Acme OÜ", x: 0, y: 0, width: 50, height: 10, confidence: 0.92 },
            { text: "Total 12.00 EUR", x: 0, y: 20, width: 80, height: 10, confidence: 0.51 },
          ],
        }],
      },
    } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockImplementation((text, _fileName, options) => ({
      supplier_name: "Acme OÜ",
      invoice_number: "INV-1",
      invoice_date: "2026-04-20",
      total_gross: 12,
      currency: "EUR",
      raw_text: text,
      min_ocr_confidence: options?.minOcrConfidence,
      partial_ocr_failure: options?.partialOcrFailure,
    } as any));
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(false);

    const api = createReceiptBatchApi({
      readonly: { getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Seppo AI OÜ" }) },
    });
    const handler = registerProcessReceiptBatch(api);
    const result = await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 100,
      execution_mode: "dry_run",
    });
    const payload = parseMcpResponse(result.content[0]!.text);

    expect(extractReceiptFieldsFromText).toHaveBeenCalledWith(
      expect.any(String),
      "receipt.pdf",
      expect.objectContaining({
        minOcrConfidence: 0.51,
        partialOcrFailure: true,
      }),
    );
    expect(payload.results[0]!.llm_fallback.confidence).toBe("medium");
    expect(payload.results[0]!.llm_fallback.confidence_signals).toEqual(
      expect.arrayContaining(["low_ocr_confidence", "partial_ocr_failure"]),
    );
  });
});

describe("process_receipt_batch own-company identity protection (M09)", () => {
  // Build a fully-mocked, otherwise-bookable batch; `getInvoiceInfo` is supplied
  // per test so we can exercise available / transient-failure / absent-endpoint.
  function setup(getInvoiceInfo: unknown) {
    mockReceiptFolder({ mtime: "2026-07-15T10:00:00.000Z" });
    vi.mocked(parseDocument).mockResolvedValue({ text: "ignored", pageCount: 1, result: parsedReceiptPage } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue({
      supplier_name: "Supplier OÜ", invoice_number: "INV-1", invoice_date: "2026-07-15",
      total_net: 100, total_vat: 24, total_gross: 124, currency: "EUR", description: "Service", raw_text: "ignored",
    } as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: { custom_title: "Service", amount: 1, total_net_price: 100, cl_purchase_articles_id: 501, purchase_accounts_id: 5230 },
      source: "fallback", suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier(supplierClient({ name: "Supplier OU" }));

    const create = vi.fn().mockResolvedValue({ id: 900, number: "INV-1", status: "PROJECT" });
    const api = createReceiptBatchApi({
      purchaseInvoices: { create, createAndSetTotals: create, uploadDocument: vi.fn(), invalidate: vi.fn() },
      readonly: getInvoiceInfo === undefined ? {} : { getInvoiceInfo },
    });
    const handler = registerProcessReceiptBatch(api);
    return { handler, api, create };
  }

  it("holds every receipt (dry_run) when invoice_info fails twice and no registry code derives from our VAT", async () => {
    const getInvoiceInfo = vi.fn().mockRejectedValue(new HttpError("temporary", 503, "GET", "/invoice_info"));
    const { handler } = setup(getInvoiceInfo);
    const result = await handler({ folder_path: "/tmp/receipts", accounts_dimensions_id: 10 });
    const payload = parseMcpResponse(result.content[0]!.text);
    expect(getInvoiceInfo).toHaveBeenCalledTimes(2);
    expect(getInvoiceInfo.mock.calls[1]![0]).toEqual({ fresh: true });
    expect(payload.protection_state).toBeUndefined();
    expect(payload.results[0]).toMatchObject({ status: "needs_review", supplier_resolution: { code: "own_company_identity_unavailable" } });
    expect(resolveSupplierInternal).not.toHaveBeenCalled();
  });

  it("still refuses a create without the dry-run manifest when invoice_info transiently fails", async () => {
    const { handler, create } = setup(vi.fn().mockRejectedValue(new HttpError("temporary", 503, "GET", "/invoice_info")));
    const result = await handler({ folder_path: "/tmp/receipts", accounts_dimensions_id: 10, execution_mode: "create" });
    const payload = parseMcpResponse(result.content[0]!.text);
    expect(payload).toMatchObject({ category: "approved_manifest_required" });
    expect(create).not.toHaveBeenCalled();
  });

  it("books a manifest-valid receipt when the fresh retry of a failed identity read succeeds", async () => {
    const getInvoiceInfo = vi.fn().mockResolvedValue({ invoice_company_name: "My Company OÜ" });
    const { handler, create } = setup(getInvoiceInfo);
    const approval = await dryRunApproval(handler, { folder_path: "/tmp/receipts", accounts_dimensions_id: 10 });

    getInvoiceInfo.mockRejectedValueOnce(new HttpError("temporary", 503, "GET", "/invoice_info"));
    const result = parseMcpResponse((await handler({
      folder_path: "/tmp/receipts",
      accounts_dimensions_id: 10,
      execution_mode: "create",
      approved_manifest: approval.approved_manifest,
      plan_handle: approval.plan_handles.create,
    })).content[0]!.text);
    expect(result.protection_state).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("stays best-effort (continues) when the invoice_info endpoint is absent", async () => {
    // A permanently-absent endpoint is a known static config — VAT-based
    // self-match still protects booking, so the batch must NOT fail closed.
    const { handler } = setup(undefined);
    const result = await handler({ folder_path: "/tmp/receipts", accounts_dimensions_id: 10 });
    const payload = parseMcpResponse(result.content[0]!.text);
    expect(payload.protection_state).toBeUndefined();
    expect(payload.mode).toBe("DRY_RUN");
    expect(payload.results).toHaveLength(1);
  });
});

describe("process_receipt_batch currency-equivalent cross-check (F-CURRENCY-EQUIVALENT)", () => {
  // Anonymised synthetic EUR card charge printing a USD conversion: the
  // extractor (mocked here to its real output) picks EUR 100.
  const AMBIGUOUS_TEXT = "Example Shop\nReceipt R-55\nDate 2026-03-20\nCard conversion: USD 110.00\nTOTAL 100.00 EUR";
  const EXTRACTED = {
    supplier_name: "Runikon Retail OU",
    invoice_number: "R-55",
    invoice_date: "2026-03-20",
    total_net: 100,
    total_vat: 0,
    total_gross: 100,
    currency: "EUR",
    description: "Card purchase",
    raw_text: AMBIGUOUS_TEXT,
  };

  function priorInvoices(currency: string) {
    return [1, 2, 3, 4].map(n => createdDraftInvoice({
      id: 800 + n, number: `H-${n}`, create_date: `2026-02-0${n}`, cl_currencies_id: currency, gross_price: 40 + n, status: "CONFIRMED",
    }));
  }

  async function runDryRun(options: { history: unknown[]; transactions?: unknown[]; extracted?: Record<string, unknown> }) {
    mockReceiptFolder();
    vi.mocked(parseDocument).mockResolvedValue({ text: AMBIGUOUS_TEXT, pageCount: 1, result: parsedReceiptPage } as any);
    vi.mocked(classifyReceiptDocument).mockReturnValue("purchase_invoice");
    const extracted = { ...EXTRACTED, ...options.extracted };
    vi.mocked(extractReceiptFieldsFromText).mockReturnValue(extracted as any);
    vi.mocked(hasAutoBookableReceiptFields).mockReturnValue(true);
    vi.mocked(suggestBookingInternal).mockResolvedValue({
      item: { custom_title: "Card purchase", amount: 1, total_net_price: 100, cl_purchase_articles_id: 501, purchase_accounts_id: 5230, vat_rate_dropdown: "-" },
      source: "supplier_history",
      suggested_purchase_article: { id: 501, name: "Software" },
    } as any);
    mockResolvedSupplier();
    const api = createReceiptBatchApi({
      clients: [supplierClient()],
      accounts: [SOFTWARE_ACCOUNT],
      purchaseArticles: [SOFTWARE_ARTICLE],
      purchaseInvoices: { listAll: vi.fn().mockResolvedValue(options.history) },
      transactions: options.transactions ?? [],
    });
    const handler = registerProcessReceiptBatch(api);
    const payload = parseMcpResponse((await handler({ folder_path: "/tmp/receipts", accounts_dimensions_id: 100, execute: false })).content[0]!.text);
    return { payload, extracted };
  }

  it("routes an ambiguous EUR receipt to review when the supplier's history is all USD", async () => {
    const { payload } = await runDryRun({ history: priorInvoices("USD") });
    const result = payload.results[0]!;
    expect(result.status).toBe("needs_review");
    expect(result.llm_fallback.confidence_signals).toContain("currency_equivalent_ambiguity");
    const notes = JSON.stringify(result.notes);
    expect(notes).toContain("currency_equivalent_ambiguity");
    expect(notes).toContain("extraction picked EUR");
    // The extracted currency is reported unchanged.
    expect(result.extracted.currency).toBe("EUR");
    expect(result.extracted.total_gross).toBe(100);
  });

  it("routes it to review when a candidate Wise payment converted to USD", async () => {
    const { payload } = await runDryRun({
      history: [],
      transactions: [{
        id: 61, accounts_dimensions_id: 100, status: "PROJECT", type: "C", date: "2026-03-20", amount: 101.5, cl_currencies_id: "EUR",
        clients_id: 7, description: "WISE:CARD-9 Example Shop [110 USD @ 1.0837] [source_direction=OUT]",
      }],
    });
    const result = payload.results[0]!;
    expect(result.status).toBe("needs_review");
    expect(JSON.stringify(result.notes)).toContain("candidate payment transaction(s) 61 match the USD figure");
  });

  it("ignores a same-day USD payment to another client (no supplier link)", async () => {
    const { payload } = await runDryRun({
      history: [],
      transactions: [{
        id: 62, accounts_dimensions_id: 100, status: "PROJECT", type: "C", date: "2026-03-20", amount: 110, cl_currencies_id: "USD", clients_id: 99,
      }],
    });
    const result = payload.results[0]!;
    expect(result.llm_fallback.confidence_signals).not.toContain("currency_equivalent_ambiguity");
    expect(result.status).not.toBe("needs_review");
  });

  it("adds nothing when the supplier's history agrees with the extracted EUR", async () => {
    const { payload } = await runDryRun({ history: priorInvoices("EUR") });
    const result = payload.results[0]!;
    expect(result.llm_fallback.confidence_signals).not.toContain("currency_equivalent_ambiguity");
    expect(JSON.stringify(result.notes ?? [])).not.toContain("currency_equivalent_ambiguity");
    expect(result.status).not.toBe("needs_review");
  });
});
