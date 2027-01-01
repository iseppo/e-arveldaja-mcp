import { describe, expect, it, vi } from "vitest";
import { parseMcpResponse } from "../mcp-json.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { toolResponseEnvelope } from "../tool-response.js";
import { registerWorkflowRecommendationTools, type CompactWorkflow } from "./workflow-recommendations.js";
import type { ToolExposureConfig } from "../config.js";
import { ESTONIAN_VAT_METADATA, VAT_REGISTRATION_THRESHOLD_DISPLAY } from "../estonian-tax-rules.js";
import { runWithToolProfile, type ToolProfile } from "../tool-profile.js";
import { enabledPromptDefinitions, promptToolAvailability } from "../prompt-registry.js";

const ALL_ENABLED: ToolExposureConfig = {
  enableLightyear: true,
  exposeGranularTools: false,
  exposeSetupTools: false,
  enableTaxTools: true,
  enableReferenceAdmin: true,
  enableAnnualReport: true,
  enableSales: true,
  enableProducts: true,
};

function getRecommendWorkflowHarness(exposure?: Partial<ToolExposureConfig>, options: { setupMode?: boolean } = {}) {
  const server = { registerTool: vi.fn() };
  registerWorkflowRecommendationTools(server as never, { ...ALL_ENABLED, ...exposure }, options);
  const call = server.registerTool.mock.calls.find(([name]) => name === "recommend_workflow");
  if (!call) throw new Error("recommend_workflow tool was not registered");
  return {
    options: call[1] as { inputSchema?: Record<string, unknown> },
    handler: call[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>,
  };
}

describe("recommend_workflow", () => {
  it("registers a discoverability tool with a structured goal input", () => {
    const { options } = getRecommendWorkflowHarness();

    expect(options.inputSchema).toHaveProperty("goal");
    // interaction_style replaces the misleading risk_tolerance; the deprecated
    // option is still advertised for the compatibility window.
    expect(options.inputSchema).toHaveProperty("interaction_style");
    expect(options.inputSchema).toHaveProperty("risk_tolerance");
  });

  it("echoes the resolved interaction_style and no longer defaults a risk_tolerance echo", async () => {
    const { handler } = getRecommendWorkflowHarness();
    const payload = parseMcpResponse((await handler({ goal: "import bank statement CAMT file" })).content[0]!.text) as Record<string, any>;
    expect(payload.interaction_style).toBe("guided");
    // With no risk_tolerance supplied, it is not echoed back.
    expect(payload.risk_tolerance).toBeUndefined();
  });

  it("still ACCEPTS deprecated risk_tolerance and maps careful→detailed (detail depth only)", async () => {
    const { handler } = getRecommendWorkflowHarness();
    const careful = parseMcpResponse((await handler({ goal: "import bank statement CAMT file", risk_tolerance: "careful" })).content[0]!.text) as Record<string, any>;
    expect(careful.interaction_style).toBe("detailed");
    expect(careful.risk_tolerance).toBe("careful"); // echoed back when supplied
    const fast = parseMcpResponse((await handler({ goal: "import bank statement CAMT file", risk_tolerance: "fast" })).content[0]!.text) as Record<string, any>;
    expect(fast.interaction_style).toBe("concise");
  });

  it("interaction_style / risk_tolerance NEVER change which workflow or steps are recommended", async () => {
    const { handler } = getRecommendWorkflowHarness();
    const baseline = parseMcpResponse((await handler({ goal: "import bank statement CAMT file" })).content[0]!.text) as Record<string, any>;
    for (const args of [
      { interaction_style: "concise" as const },
      { interaction_style: "detailed" as const },
      { risk_tolerance: "fast" as const },
      { risk_tolerance: "careful" as const },
    ]) {
      const payload = parseMcpResponse((await handler({ goal: "import bank statement CAMT file", ...args })).content[0]!.text) as Record<string, any>;
      expect(payload.recommended_workflow.id).toBe(baseline.recommended_workflow.id);
      expect(payload.next_actions).toEqual(baseline.next_actions);
      expect(payload.risk_policy).toEqual(baseline.risk_policy);
    }
  });

  it("explicit interaction_style overrides the deprecated risk_tolerance mapping", async () => {
    const { handler } = getRecommendWorkflowHarness();
    const payload = parseMcpResponse((await handler({ goal: "import bank statement CAMT file", interaction_style: "concise", risk_tolerance: "careful" })).content[0]!.text) as Record<string, any>;
    expect(payload.interaction_style).toBe("concise");
  });

  it("recommends the CAMT import workflow for bank statement goals", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "import bank statement CAMT file", risk_tolerance: "balanced" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload).toMatchObject({
      ok: true,
      action: "recommended",
      entity: "workflow",
      recommended_workflow: {
        id: "import-camt",
        prompt: "import-camt",
      },
      risk_policy: {
        default_mode: "dry_run",
      },
    });
    expect(payload.raw.primary_tools).toContain("process_camt053");
    expect(payload.raw.primary_tools).not.toContain("import_camt053");
    expect(payload.raw.primary_tools).not.toContain("parse_camt053");
    expect(payload.next_actions[0]).toMatchObject({
      tool: "process_camt053",
      args: { mode: "dry_run" },
    });
    expect(payload.workflow).toMatchObject({
      contract: "workflow_action_v1",
      summary: expect.stringContaining("Recommended Import CAMT Bank Statement"),
      needs_decision: [],
      needs_review: [],
      recommended_next_action: {
        kind: "tool_call",
        tool: "process_camt053",
        approval_required: false,
      },
    });
    expect(payload.workflow.available_actions[0]).toMatchObject({
      kind: "tool_call",
      tool: "process_camt053",
    });
  });

  it("returns a compact catalog when no goal is provided", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({});
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.ok).toBe(true);
    expect(payload.available_workflows.map((workflow: any) => workflow.id)).toEqual([
      "vat-registration-threshold",
      "setup-credentials",
      "setup-e-arveldaja",
      "accounting-inbox",
      "resolve-accounting-review",
      "prepare-accounting-review-action",
      "book-invoice",
      "receipt-batch",
      "import-camt",
      "import-wise",
      "classify-unmatched",
      "reconcile-bank",
      "month-end-close",
      "year-end-check",
      "new-supplier",
      "company-overview",
      "lightyear-booking",
    ]);
    expect(payload.workflow).toMatchObject({
      contract: "workflow_action_v1",
      recommended_next_action: {
        kind: "answer_question",
        question: "What accounting task should be handled next?",
      },
    });
    expect(payload.workflow.recommended_next_action.tool).toBeUndefined();
    expect(JSON.stringify(payload.workflow)).not.toContain("<describe the user's accounting goal>");
  });

  it("recommends company overview starting with monthly draft checks", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "financial overview dashboard" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({
      id: "company-overview",
    });
    expect(payload.next_actions[0]).toMatchObject({
      tool: "month_end_close_checklist",
      args: { month: "<YYYY-MM>" },
    });
    expect(payload.next_actions[0].args).not.toHaveProperty("as_of_date");
    expect(payload.workflow.recommended_next_action).toMatchObject({
      kind: "tool_call",
      tool: "month_end_close_checklist",
      args: { month: "<YYYY-MM>" },
    });
  });

  it.each([
    ["check KMKR 40 000 threshold with finantskäive", "vat-registration-threshold"],
    ["close March month end", "month-end-close"],
    ["book Lightyear CSV dividends and trades", "lightyear-booking"],
    ["set up API credentials from apikey file", "setup-credentials"],
    ["create a new supplier from registry code", "new-supplier"],
    ["resolve accountant review item", "resolve-accounting-review"],
    ["prepare approved review action", "prepare-accounting-review-action"],
  ])("recommends %s as %s", async (goal, expectedWorkflowId) => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({
      id: expectedWorkflowId,
    });
    expect(payload.workflow.recommended_next_action.label).not.toMatch(/^Run /);
  });

  it("derives current VAT recommendation guidance from canonical metadata", async () => {
    const { handler } = getRecommendWorkflowHarness();
    const payload = parseMcpResponse(
      (await handler({ goal: "check KMKR threshold with finantskäive" })).content[0]!.text,
    ) as Record<string, any>;

    expect(payload.recommended_workflow.summary).toContain(VAT_REGISTRATION_THRESHOLD_DISPLAY);
    expect(payload.recommended_workflow.summary).toContain(ESTONIAN_VAT_METADATA.registration.scope_effective_from);
    expect(payload.recommended_workflow.summary).toContain(ESTONIAN_VAT_METADATA.verified_at);
  });

  it.each(["", " failita", " ilma CSV-ta", " without a file", " ilma väljavõtteta", " fileless"])(
    "starts a monthly Lightyear import with the host connector when no file is specified%s", async suffix => {
    const { handler } = getRecommendWorkflowHarness();
    const result = await handler({ goal: "Tee Lightyeari novembri koondkanne" + suffix });
    const payload = parseMcpResponse(result.content[0]!.text) as {
      recommended_workflow: { id: string };
      next_actions?: { args?: { file_path?: string } }[];
      workflow: unknown;
    };
    expect(payload.recommended_workflow.id).toBe("lightyear-booking");
    expect(payload.next_actions?.[0]?.args?.file_path).toBeUndefined();
    expect(JSON.stringify(payload.workflow)).toContain("listActivity");
  });

  it.each(["Vaata Lightyeari dividende ilma CSV-ta", "Check Lightyear interest without a file", "Näita Lightyeari saldot"])(
    "keeps a read-only request independent of ledger and file inputs: %s", async goal => {
      const { handler } = getRecommendWorkflowHarness();
      const result = await handler({ goal });
      const payload = parseMcpResponse(result.content[0]!.text) as { next_actions?: unknown[]; workflow: unknown };
      expect(payload.next_actions ?? []).toHaveLength(0);
      expect(JSON.stringify(payload.workflow)).toContain("read-only");
    });

  it("uses file_path for the Lightyear statement next action (M25)", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "book Lightyear CSV dividends and trades" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({ id: "lightyear-booking" });
    // parse_lightyear_statement's own parameter is file_path — the recommendation
    // must not drift to statement_path.
    expect(payload.next_actions[0]).toMatchObject({
      tool: "parse_lightyear_statement",
      args: { file_path: expect.any(String) },
    });
    expect(payload.next_actions[0].args).not.toHaveProperty("statement_path");
  });

  it("recommends accounting_inbox as the merged entry point for workspace triage", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "scan this workspace and triage accounting inbox files" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({
      id: "accounting-inbox",
    });
    expect(payload.raw.primary_tools).toContain("accounting_inbox");
    expect(payload.raw.primary_tools).not.toContain("run_accounting_inbox_dry_runs");
    expect(payload.next_actions[0]).toMatchObject({
      tool: "accounting_inbox",
      args: { mode: "dry_run" },
    });
    expect(payload.workflow.recommended_next_action).toMatchObject({
      kind: "tool_call",
      tool: "accounting_inbox",
      args: { mode: "dry_run" },
    });
  });

  it("recommends reconcile_bank_transactions as the merged bank reconciliation entry point", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "reconcile unmatched bank transactions and match payments" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({
      id: "reconcile-bank",
    });
    expect(payload.raw.primary_tools).toContain("reconcile_bank_transactions");
    // Astra S1: confidence is never an alternative to the owner's approval.
    expect(JSON.stringify(payload)).toContain("regardless of confidence");
    expect(JSON.stringify(payload)).not.toContain("high-confidence or approved");
    expect(payload.raw.primary_tools).not.toContain("reconcile_transactions");
    expect(payload.raw.primary_tools).not.toContain("auto_confirm_exact_matches");
    expect(payload.next_actions[0]).toMatchObject({
      tool: "reconcile_bank_transactions",
      args: { mode: "suggest", min_confidence: 30 },
    });
    expect(payload.workflow.recommended_next_action).toMatchObject({
      kind: "tool_call",
      tool: "reconcile_bank_transactions",
      args: { mode: "suggest", min_confidence: 30 },
    });
  });

  it("recommends the merged classification wrapper without legacy primitives as primary tools", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "classify unmatched bank transactions into expense groups" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.raw.primary_tools).toContain("classify_bank_transactions");
    expect(payload.raw.primary_tools).not.toContain("apply_transaction_classifications");
    expect(payload.raw.primary_tools).not.toContain("apply_unmatched_transaction_classifications");
  });

  it("recommends receipt_batch as the merged receipt workflow entry point", async () => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await handler({ goal: "process a folder of receipts and book expenses" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({
      id: "receipt-batch",
    });
    expect(payload.raw.primary_tools).toContain("receipt_batch");
    expect(payload.raw.primary_tools).not.toContain("process_receipt_batch");
    expect(payload.raw.primary_tools).not.toContain("scan_receipt_folder");
    expect(payload.next_actions[0]).toMatchObject({
      tool: "receipt_batch",
      args: { mode: "dry_run" },
    });
    expect(payload.workflow.recommended_next_action).toMatchObject({
      kind: "tool_call",
      tool: "receipt_batch",
      args: { mode: "dry_run" },
    });
  });

  it("drops receivables aging from the company-overview recommendation when sales is disabled", async () => {
    const { handler } = getRecommendWorkflowHarness({ enableSales: false });

    const result = await handler({ goal: "financial overview dashboard" });
    const payload = parseMcpResponse(result.content[0]!.text) as Record<string, any>;

    expect(payload.recommended_workflow).toMatchObject({ id: "company-overview" });
    expect(payload.raw.primary_tools).not.toContain("compute_receivables_aging");
    expect(payload.raw.primary_tools).toContain("compute_payables_aging");
  });

  it("omits the lightyear-booking workflow entirely when Lightyear is disabled", async () => {
    const { handler } = getRecommendWorkflowHarness({ enableLightyear: false });

    const listed = parseMcpResponse((await handler({})).content[0]!.text) as Record<string, any>;
    expect(listed.available_workflows.map((workflow: any) => workflow.id)).not.toContain("lightyear-booking");

    const recommended = parseMcpResponse(
      (await handler({ goal: "book Lightyear CSV dividends and trades" })).content[0]!.text,
    ) as Record<string, any>;
    expect(recommended.recommended_workflow?.id).not.toBe("lightyear-booking");
  });

  it("omits the VAT threshold workflow entirely when tax tools are disabled", async () => {
    const { handler } = getRecommendWorkflowHarness({ enableTaxTools: false });

    const listed = parseMcpResponse((await handler({})).content[0]!.text) as Record<string, any>;
    expect(listed.available_workflows.map((workflow: any) => workflow.id)).not.toContain("vat-registration-threshold");

    const recommended = parseMcpResponse(
      (await handler({ goal: "check KMKR 40 000 threshold" })).content[0]!.text,
    ) as Record<string, any>;
    expect(recommended.recommended_workflow?.id).not.toBe("vat-registration-threshold");
  });

  it.each(["standard", "full"] as const)("resolves book-invoice VAT status through limited_vat before extraction on %s", async (profile) => {
    const { handler } = getRecommendWorkflowHarness();

    const result = await runWithToolProfile(profile, () => handler({ goal: "book this supplier invoice PDF" }));
    const payload = parseToolPayload<ReturnType<typeof toolResponseEnvelope>>(result.content[0]!.text);

    expect(payload.recommended_workflow).toMatchObject({
      id: "book-invoice",
    });
    expect(payload.raw).toMatchObject({ primary_tools: expect.arrayContaining(["limited_vat"]) });
    expect(payload.next_actions).toMatchObject([{
      tool: "limited_vat",
      args: { mode: "status" },
      why: expect.stringContaining("none/limited/full"),
    }, {
      tool: "extract_pdf_invoice",
      args: { file_path: "<absolute invoice PDF/image path>" },
    }]);
  });

  it.each(["standard", "custom"] as const)("does not claim get_vat_info resolves full versus limited status when tax tools are disabled on %s", async (profile) => {
    const { handler } = getRecommendWorkflowHarness({ enableTaxTools: false });
    const result = await runWithToolProfile(profile, () => handler({ goal: "book this supplier invoice PDF" }));
    const payload = parseToolPayload<ReturnType<typeof toolResponseEnvelope>>(result.content[0]!.text);
    expect(payload.next_actions).toMatchObject([{
      tool: "get_vat_info", args: {},
      why: expect.stringContaining("cannot distinguish full from limited"),
    }, {
      tool: "extract_pdf_invoice",
      why: expect.stringContaining("resolve unknown VAT status before approving VAT treatment"),
    }]);
    expect(payload.next_actions).not.toContainEqual(expect.objectContaining({ tool: "limited_vat" }));
  });
  interface RecommendPayload {
    available_workflows: CompactWorkflow[];
    recommended_workflow: CompactWorkflow;
    raw: CompactWorkflow;
    next_actions: Array<{ tool: string; args: Record<string, unknown>; why: string }>;
  }

  async function callOnProfile(profile: ToolProfile, args: Record<string, unknown>, options: { setupMode?: boolean } = {}) {
    const { handler } = getRecommendWorkflowHarness(undefined, options);
    const result = await runWithToolProfile(profile, () => handler(args));
    return parseMcpResponse(result.content[0]!.text) as RecommendPayload;
  }

  describe.each(["standard", "guided", "guided-sales", "full"] as const)("intent boundaries on %s", profile => {
    it.each([
      "Tee kliendile müügiarve", "Koosta arve kliendile", "Create a sales invoice",
      "Send the customer an invoice PDF", "Create an invoice for ACME", "Maksa omanikule dividende",
      "Prepare a dividend for shareholders", "Import CSV", "Show Wise and Lightyear balances",
      "Arvesta ilmaga", "How is the weather?", "Tee arve", "Tee müügi- ja ostuarved",
      "Review Wise activity in transaction-history.csv", "Review Wise CSV", "check LHV statement",
      "do not import bank statement", "Kontrolli ostuarvet", "do not book this invoice PDF",
      "send invoice PDF", "review a supplier invoice", "Ära impordi pangaväljavõtet",
      "Ära kirjenda tšekke", "Do not classify my bank transactions", "check LHV balance",
      "Show Wise transactions without connecting to MCP", "Import LHV statement without using the connection",
      "Review Lightyear CSV via MCP", "Import Wise CSV via Wise MCP", "Import LHV CAMT XML via LHV MCP",
      "Show Lightyear activity without CSV or MCP", "Ära kasuta Wise MCP-d",
    ])("abstains without unrelated alternatives for %s", async goal => {
      const result = await callOnProfile(profile, { goal });
      expect(result).toMatchObject({
        action: "no_match", alternatives: [], next_actions: [],
        workflow: { recommended_next_action: { kind: "answer_question" } },
      });
      expect(result.recommended_workflow).toBeUndefined();
      expect(result.available_workflows).toBeUndefined();
    });

    it.each([
      ["Impordi panga väljavõte", "import-camt"],
      ["Loe sisse pangaväljavõte", "import-camt"],
      ["Lõpeta novembrikuu raamatupidamine", "month-end-close"],
      ["Sulge eelmise kuu raamatupidamine", "month-end-close"],
      ["Tee veebruari kuulõpp", "month-end-close"],
      ["Tee mu raamatupidamine ära", "accounting-inbox"],
      ["Do my bookkeeping", "accounting-inbox"],
      ["Kirjenda ostuarve PDF-ist", "book-invoice"],
      ["Kirjenda tarnija arve", "book-invoice"],
      ["Näita e-arveldaja saldot", "company-overview"],
      ["Töötle kaustas olevad tšekid", "receipt-batch"],
    ])("finds the workflow for %s", async (goal, id) => {
      expect((await callOnProfile(profile, { goal })).recommended_workflow.id).toBe(id);
    });

    it.each(["Kontrolli Wise’i makseid", "Kontrolli Wise makseid", "Vaata Wise'i teenustasusid",
      "Näita Wise saldot, ära loo mustandeid", "Show Wise fees, do not import"])("reviews %s", async goal => {
      expect(await callOnProfile(profile, { goal })).toMatchObject({
        recommended_workflow: { id: "import-wise", default_mode: "read_only", prompt_arguments: { source: "wise_mcp" } },
        alternatives: [], next_actions: [],
      });
    });

    it.each(["Impordi LHV ühendusest novembri tehingud", "Import my LHV statement", "LHV MCP without an XML file"])(
      "checks LHV account and dates first for %s", async goal => {
        const result = await callOnProfile(profile, { goal });
        expect(result).toMatchObject({
          recommended_workflow: { id: "import-camt", default_mode: "dry_run", summary: expect.stringContaining("LHV") },
          alternatives: [], next_actions: [],
          workflow: { recommended_next_action: { kind: "review_item", recommendation: expect.stringContaining("statement_period") } },
        });
        expect(JSON.stringify(result)).not.toContain("XML path");
      });

    it("keeps an explicit LHV file on the ordinary CAMT preview", async () => {
      const result = await callOnProfile(profile, { goal: "Impordi LHV CAMT XML failist" });
      expect(result.next_actions[0]?.args.file_path).toContain("XML");
    });

    it("keeps bank fees away from Wise", async () => {
      const result = await callOnProfile(profile, { goal: "LHV bank transfer fee" });
      expect(result.recommended_workflow?.id).not.toBe("import-wise");
      expect(JSON.stringify(result)).not.toContain("import-wise");
    });

    it.each([
      ["Show Lightyear balance", "lightyear_mcp"], ["Show Lightyear fees", "lightyear_mcp"],
      ["Näita Lightyeari saldot, ära kirjenda", "lightyear_mcp"],
      ["Don't book Lightyear dividends, just check the balance", "lightyear_mcp"],
      ["Kontrolli Lightyeari CSV saldot", "csv_file"],
      ["Review my Lightyear activity offline", "csv_file"],
      ["Check Lightyear holdings without connecting to MCP", "csv_file"],
      ["Show Lightyear transactions without using the connection", "csv_file"],
      ["Näita Lightyeari saldot ilma ühenduseta", "csv_file"],
      ["Näita Lightyeari tegevust, ära kasuta MCP-d", "csv_file"],
      ["Näita Lightyeari väljavõtet MCP kaudu", "lightyear_mcp"],
      ["Review Lightyear account statement via MCP", "lightyear_mcp"],
    ])("keeps the provider, source and read-only intent for %s", async (goal, source) => {
      const result = await callOnProfile(profile, { goal });
      if (profile.startsWith("guided")) {
        expect(result).toMatchObject({ action: "no_match", message: expect.stringContaining("Lightyear") });
        expect(result.recommended_workflow).toBeUndefined();
      } else {
        expect(result.recommended_workflow).toMatchObject({
          id: "lightyear-booking", default_mode: "read_only", prompt_arguments: { mode: "review", source },
        });
        expect(JSON.stringify(result)).not.toMatch(/book_lightyear|save_lightyear|import-wise/);
        if (source === "csv_file") expect(JSON.stringify(result)).not.toContain("listAccounts");
      }
      expect(result).toMatchObject({ alternatives: [], next_actions: [] });
    });
  });

  it("explains an unavailable provider without leaking a competing import", async () => {
    const { handler } = getRecommendWorkflowHarness({ enableLightyear: false });
    const result = await handler({ goal: "book Lightyear CSV dividends and trades" });
    expect(parseToolPayload<RecommendPayload>(result.content[0]!.text)).toMatchObject({
      action: "no_match", message: expect.stringContaining("Lightyear"), alternatives: [], next_actions: [],
    });
    expect(result.content[0]!.text).not.toContain("import-wise");
  });

  it.each(["guided", "guided-sales"] as const)("finds possible salary drafts before classifying on %s", async profile => {
    const result = await callOnProfile(profile, { goal: "Kontrolli palgaarvestuse jääki" });
    expect(result.recommended_workflow).toMatchObject({
      prompt: "classify-unmatched", default_mode: "read_only",
      summary: expect.stringContaining("Väljamaksete arvestus"),
    });
    expect(result.next_actions).toMatchObject([
      { tool: "search_accounting_records", args: { entity: "transactions", status: "PROJECT" } },
      { tool: "classify_bank_transactions", args: { mode: "classify", accounts_dimensions_id: expect.any(String) } },
    ]);
    expect(result).toMatchObject({ alternatives: [], workflow: { recommended_next_action: { approval_required: false } } });
    expect(JSON.stringify(result)).not.toContain("analyze_unconfirmed_transactions");
  });

  it.each(["standard", "custom", "full"] as const)("checks payroll evidence without applying classifications on %s", async profile => {
    const result = await callOnProfile(profile, { goal: "salary payment from last month" });
    expect(result.next_actions).toMatchObject([{ tool: "analyze_unconfirmed_transactions", args: {} }]);
    expect(result.recommended_workflow.default_mode).toBe("read_only");
    expect(result.recommended_workflow.summary).toContain("owner_sentence_et");
    expect(JSON.stringify(result)).not.toContain("search_accounting_records");
  });

  it.each(["guided", "standard"] as const)("checks depreciation against the asset on %s", async profile => {
    const result = await callOnProfile(profile, { goal: "Kontrolli põhivara amortisatsiooni" });
    expect(result.recommended_workflow.default_mode).toBe("read_only");
    expect(result.recommended_workflow.summary).toContain("acquisition");
    expect(result.next_actions).toMatchObject([profile === "guided"
      ? { tool: "search_accounting_records", args: { entity: "journals" } }
      : { tool: "list_journals", args: { registered: true } }]);
  });

  it.each(["standard", "guided"] as const)("checks existing payroll links beyond drafts on %s", async profile => {
    const result = await callOnProfile(profile, { goal: "Kas töötasu on palgaarvestuses juba seotud?" });
    expect(result.next_actions[0]?.tool).toBe(profile === "standard" ? "list_transactions" : "search_accounting_records");
    expect(result.next_actions[0]?.args).toEqual(profile === "standard" ? {} : { entity: "transactions" });
  });

  it("preserves Wise review and import when salary is mentioned", async () => {
    const review = await callOnProfile("guided", { goal: "Show my Wise salary payments without a file" });
    expect(review.recommended_workflow.prompt_arguments).toEqual({ source: "wise_mcp" });
    const csv = await callOnProfile("guided", { goal: "Import Wise CSV with payroll" });
    expect(csv.recommended_workflow.id).toBe("import-wise");
  });

  it("does not treat a supplier name alone as a salary request", async () => {
    const result = await callOnProfile("guided", { goal: "book supplier invoice from Palk OÜ" });
    expect(result.recommended_workflow.id).toBe("book-invoice");
  });

  it("omits alternatives for concise replies and unrelated workflows for a single match", async () => {
    expect(await callOnProfile("guided", { goal: "import bank statement CAMT file", interaction_style: "concise" }))
      .toMatchObject({ alternatives: [] });
    expect(await callOnProfile("guided", { goal: "camt" })).toMatchObject({ alternatives: [] });
  });

  it.each(["Draft verified Wise payments without a CSV", "Koosta Wise MCP kaudu mustandid",
    "Prepare Wise drafts", "Koosta Wise'i mustandid"])("routes explicit Wise drafts for %s", async goal => {
    const result = await callOnProfile("guided", { goal });
    expect(result.recommended_workflow).toMatchObject({ prompt_arguments: { source: "wise_drafts" }, default_mode: "dry_run" });
    expect(result.next_actions).toEqual([]);
  });

  it.each([
    ["guided", "Import a bank statement from Wise MCP"],
    ["guided", "Ära koosta Wise MCP kaudu mustandeid"],
    ["standard", "Show Wise activity without drafts"],
    ["guided-sales", "Vaata Wise’i kontojääki"],
    ["standard", "Check my Wise balances"],
    ["full", "Show recent Wise activity"],
    ["guided", "Vaata Wise'i tehinguid ilma failita"],
    ["standard", "Import Wise transactions without a CSV"],
    ["full", "Vaata Wise MCP kaudu viimase kuu tehinguid"],
    ["guided", "Show my last Wise transactions"],
    ["standard", "Wise’i konto väljavõte ilma failita"],
    ["standard", "Wise konto jäägid"],
    ["guided", "Wise'i hiljutised maksed"],
    ["guided", "Check my Wise account without downloading a CSV"],
    ["standard", "Wise'i kontotehingud"],
    ["standard", "wiseMCP activity"],
    ["guided", "Näita Wise'i ülekandeid"],
    ["guided", "Millal jõuab Wise'i ülekanne kohale?"],
    ["standard", "Look up Wise transfer 1234"],
    ["full", "when will my Wise transfer arrive?"],
    ["standard", "Was my Wise transfer funded?"],
    ["standard", "Wise transfer funding for 1234"],
    ["guided", "Wise'i ülekande rahastamine"],
    ["guided", "Wise MCP without using a CSV export"],
    ["standard", "Wise activity, no CSV"],
  ] as const)("recommends only the read-only Wise prompt on %s for %s", async (profile, goal) => {
    const payload = await callOnProfile(profile, { goal });
    expect(payload).toMatchObject({
      recommended_workflow: {
        id: "import-wise", prompt: "import-wise", prompt_arguments: { source: "wise_mcp" },
        default_mode: "read_only", primary_tools: [], summary: expect.stringContaining("CSV"),
      },
      next_actions: [],
      raw: { primary_tools: [], next_actions: [] },
      workflow: {
        recommended_next_action: { kind: "review_item", approval_required: false, recommendation: expect.stringContaining("wise_mcp") },
        approval_previews: [],
      },
    });
    expect(JSON.stringify(payload)).not.toMatch(/import_wise_transactions|process_bank_input|"tool":/);
  });

  it.each([
    ["guided", "Import Wise activity in transaction-history.csv"],
    ["standard", "Import Wise CSV in e-arveldaja MCP"],
    ["guided", "Import Wise CSV without using Wise MCP"],
    ["standard", "Impordi Wise'i maksed CSV failist e-arveldaja MCP kaudu"],
    ["standard", "Import recent Wise payments"],
    ["guided", "Import Wise transfers from last month"],
  ] as const)("preserves Wise CSV preview on %s for %s", async (profile, goal) => {
    const payload = await callOnProfile(profile, { goal });
    expect(payload.recommended_workflow).toMatchObject({ id: "import-wise", default_mode: "dry_run" });
    expect(payload.recommended_workflow).not.toHaveProperty("prompt_arguments");
    expect(payload.next_actions[0]?.tool).toBe(profile === "guided" ? "process_bank_input" : "import_wise_transactions");
  });

  it.each(["guided", "guided-sales", "standard", "full"] as const)(
    "lists exactly the workflows whose prompt is registered on %s, naming only registered tools",
    async (profile) => {
      const listed = await callOnProfile(profile, {});
      const ids = listed.available_workflows.map(workflow => workflow.prompt);
      const prompts = enabledPromptDefinitions(ALL_ENABLED, { toolProfile: profile, setupMode: false }).map(definition => definition.name);
      expect([...ids].sort()).toEqual([...prompts].sort());
      const hasTool = promptToolAvailability({ toolProfile: profile, toolExposure: ALL_ENABLED, setupMode: false });
      for (const workflow of listed.available_workflows) {
        for (const tool of workflow.primary_tools) expect(hasTool(tool), `${workflow.id}: ${tool}`).toBe(true);
        if (!hasTool("list_account_dimensions")) {
          expect(workflow.required_inputs.join(" "), workflow.id).not.toContain("list_account_dimensions");
        }
      }
    },
  );

  it.each(["guided", "guided-sales", "standard", "full"] as const)("routes a read-only year check on %s", async profile => {
    for (const goal of ["aastakontroll", "year-end check", "majandusaasta kontroll"]) {
      const payload = await callOnProfile(profile, { goal });
      expect(payload.recommended_workflow).toMatchObject({ id: "year-end-check", prompt: "year-end-check" });
      expect(payload.next_actions).toEqual([expect.objectContaining({
        tool: "run_accounting_report", args: { report: "year_check", year: "<YYYY>" },
      })]);
    }
  });

  it.each(["guided", "guided-sales", "standard", "full"] as const)("starts annual reports with whole-year evidence on %s", async profile => {
    for (const goal of ["Aita aastaaruanne teha", "Võrdle majandusaasta aruannet", "andmesild", "review annual report"]) {
      const payload = await callOnProfile(profile, { goal });
      expect(payload.recommended_workflow).toMatchObject({ id: "annual-report-review", prompt: "year-end-check" });
      expect(payload.next_actions).toMatchObject([{ tool: "run_accounting_report",
        args: { report: "year_check", coverage: "complete", annual_review: {} } }]);
    }
  });

  it.each([
    ["Import CAMT XML for the annual report", "import-camt"],
    ["Reconcile bank transactions for the annual report", "reconcile-bank"],
    ["Match payments for the annual report", "reconcile-bank"],
    ["Sobita maksed aastaaruande jaoks", "reconcile-bank"],
    ["Reconcile the annual report with the ledger", "annual-report-review"],
    ["Check that the annual report and ledger match", "annual-report-review"],
    ["Classify transactions for the annual report", "classify-unmatched"],
    ["Impordi kviitungid aastaaruande jaoks", "receipt-batch"],
    ["Read only annual report review", "annual-report-review"],
  ])("prioritizes an explicit task in %s", async (goal, id) => {
    const payload = await callOnProfile("full", { goal });
    expect(payload.recommended_workflow.id).toBe(id);
  });

  it("routes month-end close on guided to run_accounting_report month_end", async () => {
    const payload = await callOnProfile("guided", { goal: "month end close" });
    expect(payload.recommended_workflow.id).toBe("month-end-close");
    expect(payload.raw.primary_tools).toEqual(["run_accounting_report"]);
    expect(payload.next_actions).toEqual([{
      tool: "run_accounting_report",
      args: { report: "month_end", month: "<YYYY-MM>" },
      why: "Start with the month-end checklist to identify blockers before computing reports.",
    }]);
  });

  it.each(["what else stands out at year end", "close the year 2026", "aastalõpp"])("routes the year-end goal %s to prepare_year_end_close", async (goal) => {
    const payload = await callOnProfile("standard", { goal });
    expect(payload.recommended_workflow).toMatchObject({ id: "year-end-close", prompt: "month-end-close" });
    expect(payload.next_actions).toEqual([expect.objectContaining({ tool: "prepare_year_end_close", args: { year: "<YYYY>" } })]);
  });

  it("falls back to the financial-year-end month's checklist when the year-end tools are not registered (Astra S1)", async () => {
    const { handler } = getRecommendWorkflowHarness({ enableAnnualReport: false });
    const payload = parseToolPayload<RecommendPayload>((await runWithToolProfile("standard", () => handler({ goal: "year end close" }))).content[0]!.text);
    expect(payload.recommended_workflow.id).toBe("year-end-close");
    expect(payload.next_actions.map(action => [action.tool, action.args])).toEqual([["month_end_close_checklist", { month: "<financial-year-end YYYY-MM>" }]]);
    expect(payload.next_actions[0]!.why).toContain("which month the financial year ends in");
    const guided = await callOnProfile("guided", { goal: "year end close" });
    expect(guided.next_actions.map(action => [action.tool, action.args])).toEqual([["run_accounting_report", { report: "month_end", month: "<financial-year-end YYYY-MM>" }]]);
  });

  it("still routes a month-end goal to the month-end workflow", async () => {
    expect((await callOnProfile("standard", { goal: "month end close" })).recommended_workflow.id).toBe("month-end-close");
  });

  it("keeps the granular month-end checklist on full without the guided alternative", async () => {
    const payload = await callOnProfile("full", { goal: "month end close" });
    expect(payload.next_actions.map(action => action.tool)).toEqual(["month_end_close_checklist"]);
  });

  it("routes company overview on guided-sales to run_accounting_report month_end", async () => {
    const payload = await callOnProfile("guided-sales", { goal: "financial overview dashboard" });
    expect(payload.recommended_workflow.id).toBe("company-overview");
    expect(payload.next_actions).toEqual([expect.objectContaining({
      tool: "run_accounting_report",
      args: { report: "month_end", month: "<YYYY-MM>" },
    })]);
  });

  const overviewGoals = ["Tee juhi kuuülevaade novembri kohta", "Juhi ülevaade novembrist", "kuu ülevaade", "monthly overview", "Management overview for November", "Prepare the manager's monthly overview",
    "Tee mulle novembri ülevaade", "kuuaruanne juhile", "Management overview for November 2026", "2026. aasta novembri ülevaade"];
  it.each(["management overview of 2026", "Juhi ülevaade 2026. aasta kohta", "juhi kuuülevaade kogu aasta kohta", "käibemaksu ülevaade novembri kohta"])("does not answer %j with one month", async goal => {
    expect((await callOnProfile("guided", { goal })).recommended_workflow?.id).not.toBe("month-overview");
  });
  it.each(["guided", "guided-sales", "standard", "full"] as const)("routes a manager's month to one report on %s", async profile => {
    for (const goal of overviewGoals) {
      const payload = await callOnProfile(profile, { goal });
      expect(payload.recommended_workflow, goal).toMatchObject({ id: "month-overview", prompt: "company-overview", default_mode: "read_only" });
      expect(payload.next_actions).toEqual([expect.objectContaining({ tool: "run_accounting_report", args: { report: "month_overview", month: "<YYYY-MM>" } })]);
    }
  });
  it("falls back to the company overview where the report is not registered", async () => {
    for (const goal of overviewGoals) expect((await callOnProfile("custom", { goal })).recommended_workflow.id).toBe("company-overview");
  });

  it("routes CAMT import on guided to process_bank_input and drops the unregistered dimension hint", async () => {
    const payload = await callOnProfile("guided", { goal: "import bank statement CAMT file" });
    expect(payload.recommended_workflow.id).toBe("import-camt");
    expect(payload.raw.primary_tools).toEqual(["process_bank_input"]);
    expect(payload.next_actions[0]).toMatchObject({
      tool: "process_bank_input",
      args: { file_path: "<absolute CAMT.053 XML path>", accounts_dimensions_id: "<bank dimension id>" },
    });
    expect(payload.raw.required_inputs).toEqual(["absolute CAMT.053 XML path or matching inbox file_ref", "optional bank account dimension id"]);
  });

  it("names credential tools only when they are registered (setup mode vs configured)", async () => {
    const configured = await callOnProfile("standard", { goal: "set up API credentials from apikey file" });
    expect(configured.recommended_workflow.id).toBe("setup-credentials");
    expect(configured.raw.primary_tools).toEqual(["get_setup_instructions", "list_connections"]);

    const setup = await callOnProfile("standard", { goal: "set up API credentials from apikey file" }, { setupMode: true });
    expect(setup.raw.primary_tools).toEqual([
      "get_setup_instructions", "import_apikey_credentials", "list_stored_credentials", "remove_stored_credentials", "list_connections",
    ]);
  });

  it("uses confirm_once for the setup-e-arveldaja workflow", async () => {
    const payload = await callOnProfile("standard", { goal: "setup e-arveldaja" });
    expect(payload.recommended_workflow).toMatchObject({ id: "setup-e-arveldaja", default_mode: "confirm_once" });
  });
});
