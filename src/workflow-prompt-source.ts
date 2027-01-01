import { readFileSync } from "fs";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { todayInTallinn } from "./local-date.js";
import { resolve } from "path";
import { getProjectRoot } from "./paths.js";
import { renderPromptSurface, renderRuntimeFeatureSections } from "./prompt-surface.js";
import {
  PROMPT_REGISTRY,
  promptToolAvailability,
  promptVariantEnabled,
  type PromptToolAvailability,
  type PromptToolSurfaceOptions,
  type PromptVariant,
  type WorkflowPromptSlug,
} from "./prompt-registry.js";
import { renderVatMetadataTokens } from "./estonian-tax-rules.js";
import { isStrictDate, parseStrictMonth } from "./strict-date.js";
import { getMonthLastDay } from "./date-utils.js";

export function workflowPromptSourcePath(slug: WorkflowPromptSlug): string {
  return `workflows/${slug}.md`;
}

export function readWorkflowPromptSource(slug: WorkflowPromptSlug): string {
  return readFileSync(resolve(getProjectRoot(), workflowPromptSourcePath(slug)), "utf8").trimEnd();
}

function requirePlainRecord(value: unknown): Record<string, unknown> {
  try {
    if (typeof value !== "object"
      || value === null
      || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error("Prompt surface data must be canonical JSON");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new Error("Prompt surface data must be canonical JSON");
  }
}

function ownDataValue(args: Record<string, unknown>, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(args, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    throw new Error("Prompt surface data must be canonical JSON");
  }
}

function lastDayOfMonth(month: string): string | undefined {
  if (!parseStrictMonth(month)) return undefined;
  return `${month}-${String(getMonthLastDay(month)).padStart(2, "0")}`;
}

function deriveWorkflowRunData(args: Record<string, unknown>): Record<string, unknown> {
  const derived: Record<string, unknown> = {};
  const month = ownDataValue(args, "month");
  const mode = ownDataValue(args, "mode");
  const transactionId = ownDataValue(args, "transaction_id");
  const identifier = ownDataValue(args, "identifier");

  if (typeof month === "string") {
    const dateTo = lastDayOfMonth(month);
    if (dateTo) {
      derived.date_from = `${month}-01`;
      derived.date_to = dateTo;
      derived.calendar_year_date_from = `${month.slice(0, 4)}-01-01`;
    }
  }
  if (mode === "transaction" && typeof transactionId === "number") {
    derived.requested_transaction_id = transactionId;
  } else if (mode === "transaction") {
    derived.required_input = {
      field: "transaction_id",
      reason: "required_when_mode_is_transaction",
    };
  }
  if (typeof identifier === "string" && !/^\d{8}$/.test(identifier.trim())) {
    derived.supplier_search = {
      name: identifier,
      tool: "search_client",
    };
  }
  return derived;
}

export function buildWorkflowRunData(args: unknown): {
  arguments: Record<string, unknown>;
  derived: Record<string, unknown>;
} {
  const runArguments = requirePlainRecord(args);
  return {
    arguments: runArguments,
    derived: deriveWorkflowRunData(runArguments),
  };
}

// Resolve each boundary separately. A Tallinn calendar day can last 23 or 25 hours.
function tallinnMidnight(day: string): number {
  const utc = Date.parse(day + "T00:00:00Z");
  for (const hours of [2, 3]) {
    const instant = utc - hours * 3_600_000;
    if (todayInTallinn(new Date(instant)) === day && todayInTallinn(new Date(instant - 1)) !== day) return instant;
  }
  throw new McpError(ErrorCode.InvalidParams, "Unsupported Tallinn date for Wise activity review");
}

function wiseWorkflow(body: string, data: ReturnType<typeof buildWorkflowRunData>): string {
  const args = data.arguments;
  const source = ownDataValue(args, "source");
  const drafts = body.indexOf("\n# Draft verified Wise payments\n");
  const csv = body.indexOf("\n# Import Wise Transactions\n");
  if (!body.startsWith("# Review Wise activity\n") || drafts < 0 || csv <= drafts) throw new Error("Missing Wise workflow section");
  if (source !== "wise_mcp" && source !== "wise_drafts") {
    return source === "csv_file" || ownDataValue(args, "file_path") || ownDataValue(args, "file_ref")
      ? body.slice(csv + 1) : body;
  }
  const allowed = ["source", "date_from", "date_to"];
  if (source === "wise_drafts") allowed.push("accounts_dimensions_id");
  if (Object.keys(args).some(key => !allowed.includes(key))) {
    throw new McpError(ErrorCode.InvalidParams, "Fileless Wise requests cannot include CSV import arguments");
  }
  const from = ownDataValue(args, "date_from");
  const to = ownDataValue(args, "date_to");
  if (typeof from === "string" && typeof to === "string") {
    if (!isStrictDate(from) || !isStrictDate(to) || from > to || to === "9999-12-31") {
      throw new McpError(ErrorCode.InvalidParams, "Invalid Wise activity date range");
    }
    const tomorrow = new Date(Date.parse(to + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
    data.derived.wise_window = {
      since: new Date(tallinnMidnight(from)).toISOString(),
      until: new Date(tallinnMidnight(tomorrow) - 1).toISOString(),
    };
  }
  return source === "wise_drafts" ? body.slice(drafts + 1, csv).trimEnd() : body.slice(0, drafts).trimEnd();
}

export function buildLightyearReviewPrompt(args: unknown, setupMode = false): string | undefined {
  const data = buildWorkflowRunData(args);
  const keys = Object.keys(data.arguments);
  const source = ownDataValue(data.arguments, "source");
  const legacyReview = setupMode && keys.length === 1 && source === "lightyear_mcp";
  if (!legacyReview && ownDataValue(data.arguments, "mode") !== "review") return;
  const hasFile = keys.includes("file_path") || keys.includes("file_ref");
  if (keys.some(key => !["mode", "source", "month", "file_path", "file_ref"].includes(key))
    || (source === "lightyear_mcp" && hasFile)
    || (keys.includes("file_path") && keys.includes("file_ref"))) {
    throw new McpError(ErrorCode.InvalidParams, "Lightyear review accepts one statement source and no booking arguments");
  }
  // Stop at the next heading, even when a new booking section is inserted.
  const body = readWorkflowPromptSource("lightyear-booking");
  const review = body.match(/^## Read-only Lightyear review\n[\s\S]*?(?=^#+ )/m)?.[0];
  if (!review?.includes("\n- CSV: ") || !review.includes("\n- Connected: ")) {
    throw new Error("Missing isolated Lightyear review instructions");
  }
  const csv = source === "csv_file" || hasFile;
  return renderPromptSurface(review.replace(csv ? /^- Connected: .*\n/m : /^- CSV: .*\n/m, "").trimEnd(), data);
}

export function buildWorkflowPromptSourceText(
  slug: WorkflowPromptSlug,
  args: unknown,
  variants?: readonly PromptVariant[],
  surface: PromptToolSurfaceOptions | PromptToolAvailability = {},
): string {
  if (slug === "lightyear-booking") {
    const review = buildLightyearReviewPrompt(args);
    if (review) return review;
  }
  const promptVariants = variants
    ?? PROMPT_REGISTRY.find(definition => definition.slug === slug)?.variants
    ?? [];
  // Each capability section renders only when its tools are on the active
  // surface, so the MCP prompt names only tools that are in tools/list.
  const hasTool = typeof surface === "function" ? surface : promptToolAvailability(surface);
  const source = readWorkflowPromptSource(slug);
  // The read-only route already returned above. Its instruction to stop before
  // booking contradicts the booking route and wastes the two-file input budget.
  const body = slug === "lightyear-booking"
    ? source.replace(/^## Read-only Lightyear review\n[\s\S]*?(?=^#+ )/m,
      "For balance or activity questions only, use mode=review and stop before booking. Verify company, account and period. Never place orders.\n\n")
    : source;
  const workflowBody = renderRuntimeFeatureSections(
    renderVatMetadataTokens(body),
    promptVariants.map(variant => ({
      name: variant.name,
      advertisedTools: variant.advertisedTools,
      ...(variant.unlessTools ? { unlessTools: variant.unlessTools } : {}),
      enabled: promptVariantEnabled(variant, hasTool),
    })),
  ).replace(/\n{3,}/g, "\n\n");
  const data = buildWorkflowRunData(args);
  const trustedBody = `Canonical workflow source: ${workflowPromptSourcePath(slug)}

${slug === "import-wise" ? wiseWorkflow(workflowBody, data) : workflowBody}
`;
  return renderPromptSurface(trustedBody, data);
}
