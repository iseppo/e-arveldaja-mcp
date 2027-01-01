import { describe, it, expect, vi } from "vitest";
import { registerWiseImportTools } from "../tools/wise-import.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { WiseImportCompactPayload, WiseImportFullPayload } from "./presenter.js";
import { runWithToolProfile } from "../tool-profile.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));

const CSV_HEADER = [
  "ID", "Status", "Direction", "Created on", "Finished on",
  "Source fee amount", "Source fee currency", "Target fee amount", "Target fee currency",
  "Source name", "Source amount (after fees)", "Source currency",
  "Target name", "Target amount (after fees)", "Target currency",
  "Exchange rate", "Reference", "Batch", "Created by", "Category", "Note",
].join(",");

function oneRowCsv(): string {
  const row = [
    "WISE-1", "COMPLETED", "OUT", "2026-01-10 10:00:00", "2026-01-10 10:00:00",
    "0", "EUR", "0", "EUR",
    "MyCo OÜ", "100", "EUR",
    "Acme OÜ", "100", "EUR",
    "1", "inv-1", "", "", "General", "note",
  ].join(",");
  return `${CSV_HEADER}\n${row}\n`;
}

const inline = (csv: string): string => `base64:csv:${Buffer.from(csv, "utf8").toString("base64")}`;

function setup() {
  const server = { registerTool: vi.fn() } as any;
  const create = vi.fn().mockResolvedValue({ created_object_id: 9001 });
  const api = {
    clients: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([{ id: 77, name: "Wise" }]), findByName: vi.fn().mockResolvedValue([]) },
    readonly: {
      // The Wise account (dimension 5) is a linked bank account.
      getAccountDimensions: vi.fn().mockResolvedValue([
        { id: 5, accounts_id: 1010, title_est: "Wise", is_deleted: false },
        { id: 9, accounts_id: 8610, title_est: "Muud finantskulud", is_deleted: false },
      ]),
      getBankAccounts: vi.fn().mockResolvedValue([{ accounts_dimensions_id: 5, account_name_est: "Wise EUR" }]),
      getInvoiceInfo: vi.fn().mockResolvedValue({}),
      getVatInfo: vi.fn().mockResolvedValue({}),
    },
    journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    transactions: {
      connectionFingerprint: "wise-compact-test",
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      create,
      update: vi.fn().mockResolvedValue({}),
      withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
    },
    purchaseInvoices: undefined,
  } as any;
  registerWiseImportTools(server, api, createTestRuntimeSafetyContext());
  const registration = server.registerTool.mock.calls.find(([name]: [string]) => name === "import_wise_transactions");
  const handler = registration[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
  return { api, handler };
}

async function call<T = WiseImportCompactPayload>(handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>, args: Record<string, unknown>): Promise<T> {
  return parseToolPayload<T>((await handler(args)).content[0]!.text);
}

describe("Wise compact profile routing", () => {
  it("standard profile keeps the full envelope (no compact summary)", async () => {
    const { handler } = setup();
    const payload = await call<WiseImportFullPayload>(handler, { file_path: inline(oneRowCsv()), accounts_dimensions_id: 5, execute: false });
    expect(payload.mode).toBe("DRY_RUN");
    expect(payload.execution).toBeDefined();
    expect(payload.results).toBeDefined();
    // Full-envelope summary is a counts object, not the compact operation_summary_v1.
    expect(payload.summary).not.toHaveProperty("contract");
  });

  it("guided profile returns the compact operation summary with a plan handle on dry run", async () => {
    const { handler } = setup();
    await runWithToolProfile("guided", async () => {
      const payload = await call(handler, { file_path: inline(oneRowCsv()), accounts_dimensions_id: 5, execute: false });
      expect(payload.summary.contract).toBe("operation_summary_v1");
      expect(payload.summary.status).toBe("ready_for_approval");
      expect(typeof payload.summary.plan_handle).toBe("string");
      expect(payload.summary.scope!.account).toBe("5");
      expect(payload.summary.counts!.would_create).toBe(1);
      // Free-form counterparty is OCR-wrapped in the sample.
      expect(payload.summary.samples![0]).toMatchObject({ counterparty: expect.stringMatching(/UNTRUSTED_OCR_START/) });
      // No unbounded per-row array leaks into the compact surface.
      expect(payload).not.toHaveProperty("results");
      expect(payload).not.toHaveProperty("execution");
    });
  });

  it("guided execute issues an operation-result handle and references get_operation_result_page", async () => {
    const { api, handler } = setup();
    const args = { file_path: inline(oneRowCsv()), accounts_dimensions_id: 5 };
    await runWithToolProfile("guided", async () => {
      const dry = await call(handler, { ...args, execute: false });
      const planHandle = dry.summary.plan_handle!;
      // The guided profile must be able to execute using ONLY what the compact
      // dry run returned: import_wise_transactions is not registered there, so
      // if the digest is missing from this summary the Wise statement can never
      // be booked at all. Take both approval artifacts from next_action.
      const next = dry.summary.next_action!;
      expect(next.tool).toBe("process_bank_input");
      expect(next.approval_required).toBe(true);
      expect(next.args.plan_handle).toBe(planHandle);
      const digest = next.args.approved_command_digest as string;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      // This statement was supplied inline (base64), so the source cannot be
      // echoed into args — the summary has to say so, or the caller pastes an
      // incomplete call and hits "exactly one of file_ref or file_path".
      expect(next.args.file_path).toBeUndefined();
      expect(next.args.file_ref).toBeUndefined();
      expect(dry.summary.message).toContain("add the same file_path");
      const exec = await call(handler, { ...args, execute: true, plan_handle: planHandle, approved_command_digest: digest });
      expect(exec.summary.contract).toBe("operation_summary_v1");
      expect(exec.summary.status).toBe("completed");
      expect(exec.summary.details!.tool).toBe("get_operation_result_page");
      expect(typeof exec.summary.details!.args.operation_handle).toBe("string");
      expect(api.transactions.create).toHaveBeenCalledTimes(1);
    });
  });
});
