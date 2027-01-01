import { z } from "zod";
import { isCanonicalStoreHandle } from "./handle-store-core.js";
import type { ToolExposureConfig } from "./config.js";
import { renderVatMetadataTokens } from "./estonian-tax-rules.js";
import { toolMeta } from "./tool-catalog.js";
import { exposureForProfile, isToolVisibleForProfile, type ToolProfile } from "./tool-profile.js";
import {
  parseAbsolutePath,
  parseExactBoolean,
  parseFiniteNumber,
  parseIdentifier,
  parseIsoDate,
  parseJsonObject,
  parseMonth,
  parsePositiveInteger,
} from "./prompt-arguments.js";

export interface SetupPromptOptions {
  offlineTools?: readonly string[];
  note?: string;
}

/**
 * A capability-selected workflow section. It renders only when every
 * `advertisedTools` entry is registered on the active tool surface and none of
 * `unlessTools` is — so a workflow can carry one section per surface (e.g. the
 * guided façade vs the standard granular tools) and exactly the matching one
 * renders. Static command mirrors render the same condition as prose.
 */
export interface PromptVariant {
  name: string;
  advertisedTools: readonly string[];
  unlessTools?: readonly string[];
}

export interface PromptDefinition {
  name: string;
  slug: string;
  description: string;
  argsSchema: z.ZodRawShape | undefined;
  setupOptions: SetupPromptOptions | undefined;
  featurePredicate: (toolExposure: ToolExposureConfig | undefined) => boolean;
  /**
   * The prompt is registered only when at least one of these tools is on the
   * active surface (empty = always). Keeps a workflow whose tools are all absent
   * (e.g. Lightyear or supplier creation on a guided profile) out of prompts/list.
   */
  requiredTools: readonly string[];
  variants: readonly PromptVariant[];
}

export interface PromptToolSurfaceOptions {
  /** Active tool profile; defaults to the `standard` compatibility profile. */
  toolProfile?: ToolProfile;
  /** Normalized tool-exposure flags; absent flags use the registration defaults. */
  toolExposure?: ToolExposureConfig;
  /** Setup mode registers the credential-management tools unconditionally. */
  setupMode?: boolean;
}

/** True when the named tool is registered (appears in tools/list) on the surface. */
export type PromptToolAvailability = (tool: string) => boolean;

/**
 * Derive the registered tool set for a profile + exposure combination from the
 * tool catalog, mirroring the registration gates (profile visibility, granular
 * and setup exposure, opt-out feature groups). Prompts are registered after the
 * tools, but server instructions are built before them, so both use this
 * derivation; `prompt-tool-surface.test.ts` pins it to the real tools/list.
 */
export function promptToolAvailability(options: PromptToolSurfaceOptions = {}): PromptToolAvailability {
  const profile = options.toolProfile ?? "standard";
  const exposure = profile === "full" && options.toolExposure === undefined
    ? exposureForProfile("full", {} as ToolExposureConfig)
    : options.toolExposure;
  return (tool: string): boolean => {
    let meta: ReturnType<typeof toolMeta>;
    try {
      meta = toolMeta(tool);
      if (!isToolVisibleForProfile(tool, profile)) return false;
    } catch {
      return false;
    }
    if (meta.granular_of && exposure?.exposeGranularTools !== true) return false;
    switch (meta.feature) {
      case "setup":
        return tool === "get_setup_instructions" || tool === "send_feedback" || options.setupMode === true || exposure?.exposeSetupTools === true;
      case "sales": return exposure?.enableSales !== false;
      case "products": return exposure?.enableProducts !== false;
      case "tax": return exposure?.enableTaxTools !== false;
      case "annual_report": return exposure?.enableAnnualReport !== false;
      case "lightyear": return exposure?.enableLightyear !== false;
      case "reference_admin": return exposure?.enableReferenceAdmin !== false;
      default: return true;
    }
  };
}

export function promptVariantEnabled(variant: PromptVariant, hasTool: PromptToolAvailability): boolean {
  return variant.advertisedTools.every(hasTool) && !(variant.unlessTools ?? []).some(hasTool);
}

type StringParser<T> = (value: string) => T;

function parsedString<T>(parser: StringParser<T>, requirement: string) {
  return z.string().transform((value, context) => {
    try {
      return parser(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: `Expected ${requirement}`,
      });
      return z.NEVER;
    }
  });
}

function optionalPositiveId(description: string) {
  return parsedString(parsePositiveInteger, "a canonical positive integer")
    .optional()
    .describe(description);
}

function optionalFiniteNumber(description: string, range: { min?: number; max?: number } = {}) {
  return parsedString(value => parseFiniteNumber(value, range), "a canonical finite decimal number")
    .optional()
    .describe(description);
}

function absolutePath(description: string) {
  return parsedString(parseAbsolutePath, "a bounded absolute path")
    .describe(description);
}

function optionalAbsolutePath(description: string) {
  return parsedString(parseAbsolutePath, "a bounded absolute path")
    .optional()
    .describe(description);
}

function optionalFileReference(description: string) {
  return z.string().refine(isCanonicalStoreHandle, "Expected an inbox file reference").optional().describe(description);
}

function optionalDate(description: string) {
  return parsedString(parseIsoDate, "a real date in YYYY-MM-DD format")
    .optional()
    .describe(description);
}

function jsonObject(description: string) {
  return parsedString(parseJsonObject, "a bounded JSON object")
    .describe(description);
}

function optionalJsonObject(description: string) {
  return parsedString(parseJsonObject, "a bounded JSON object")
    .optional()
    .describe(description);
}

function enabled(): boolean {
  return true;
}

const taxEnabled = (toolExposure: ToolExposureConfig | undefined): boolean =>
  toolExposure?.enableTaxTools !== false;
const lightyearEnabled = (toolExposure: ToolExposureConfig | undefined): boolean =>
  toolExposure?.enableLightyear !== false;
const NO_VARIANTS: readonly PromptVariant[] = Object.freeze([]);
const NO_REQUIRED_TOOLS: readonly string[] = Object.freeze([]);

/** Standard/full granular section vs the guided façade section of one workflow. */
function surfaceVariants(standardTool: string, guidedTool: string): PromptVariant[] {
  return [
    { name: "standard", advertisedTools: [standardTool] },
    { name: "guided", advertisedTools: [guidedTool], unlessTools: [standardTool] },
  ];
}

const BALANCE_VARIANT: PromptVariant = { name: "balance-pages", advertisedTools: ["run_accounting_report"] };
const COMPANY_OVERVIEW_VARIANTS: readonly PromptVariant[] = [
  { name: "month-overview", advertisedTools: ["run_accounting_report"] },
  BALANCE_VARIANT,
  ...surfaceVariants("compute_balance_sheet", "run_accounting_report"),
  { name: "sales", advertisedTools: ["compute_receivables_aging"] },
];
const LIMITED_VAT_VARIANT: PromptVariant = { name: "limited-vat", advertisedTools: ["limited_vat"] };
const ANNUAL_WORKSHEET_VARIANT: PromptVariant = { name: "annual-worksheet", advertisedTools: ["generate_annual_report_data"] };
const LIGHTYEAR_VARIANTS: readonly PromptVariant[] = [
  { name: "foreign-tax-credit", advertisedTools: ["check_foreign_tax_credit"] },
];
const MONTH_END_VARIANTS: readonly PromptVariant[] = [
  BALANCE_VARIANT,
  ...surfaceVariants("month_end_close_checklist", "run_accounting_report"),
  LIMITED_VAT_VARIANT,
  { name: "sales", advertisedTools: ["confirm_sale_invoice"] },
  { name: "guided-sales", advertisedTools: ["manage_sale_invoice"], unlessTools: ["confirm_sale_invoice"] },
  { name: "year-end", advertisedTools: ["prepare_year_end_close", "save_annual_report_account_rule"] },
  { name: "dividend", advertisedTools: ["prepare_dividend_package"] },
];
const CREDENTIAL_TOOL_VARIANTS: readonly PromptVariant[] = [
  { name: "credential-tools", advertisedTools: ["import_apikey_credentials", "list_stored_credentials", "remove_stored_credentials"] },
  { name: "no-credential-tools", advertisedTools: ["get_setup_instructions"], unlessTools: ["import_apikey_credentials"] },
];
const PREPARE_REVIEW_ACTION_VARIANTS: readonly PromptVariant[] = surfaceVariants("confirm_journal", "inspect_accounting_record");
const RESOLVE_REVIEW_VARIANTS: readonly PromptVariant[] = surfaceVariants("create_transaction", "continue_accounting_workflow");
const RECONCILE_VARIANTS: readonly PromptVariant[] = [
  ...surfaceVariants("confirm_transaction", "reconcile_bank_transactions"),
  { name: "alignment-report", advertisedTools: ["run_accounting_report"] },
];

const PROMPT_DEFINITIONS = [
  {
    name: "vat-registration-threshold",
    slug: "vat-registration-threshold",
    description: renderVatMetadataTokens("Check whether a non-VAT-registered company is approaching or exceeding the {{E_ARVELDAJA_VAT:THRESHOLD_DISPLAY}} VAT registration threshold (scope effective {{E_ARVELDAJA_VAT:SCOPE_EFFECTIVE_DATE}}, facts verified {{E_ARVELDAJA_VAT:VERIFIED_DATE}}), with financial/insurance/real-estate turnover separated for review."),
    argsSchema: {
      year: parsedString(
        value => parsePositiveInteger(value, { min: 2000, max: 2100 }),
        "a calendar year from 2000 through 2100",
      ).optional().describe("Calendar year to check; defaults to current year"),
      financial_turnover: optionalFiniteNumber("Optional financial-services turnover to include if not incidental", { min: 0 }),
      insurance_turnover: optionalFiniteNumber("Optional insurance-services turnover to include if not incidental", { min: 0 }),
      real_estate_turnover: optionalFiniteNumber("Optional real-estate turnover to include if not incidental", { min: 0 }),
      exempt_social_turnover: optionalFiniteNumber("Optional healthcare/education or similar exempt turnover to show as not counted", { min: 0 }),
      incidental_excluded_turnover: optionalFiniteNumber("Optional finance/insurance/real-estate turnover already judged incidental and excluded", { min: 0 }),
      taxable_turnover_adjustment: optionalFiniteNumber("Optional signed adjustment to sale-invoice taxable/0% turnover"),
      manual_bucket_source: z.enum(["outside_sale_invoices", "included_in_sale_invoices"]).optional()
        .describe("Whether manual bucket amounts are outside sale invoices or already included there"),
    },
    setupOptions: {
      note: "VAT threshold checking needs live VAT status and sale invoices from e-arveldaja, so it cannot run before credentials are configured.",
    },
    featurePredicate: taxEnabled,
    requiredTools: ["check_vat_registration_threshold"],
    variants: NO_VARIANTS,
  },
  {
    name: "setup-credentials",
    slug: "setup-credentials",
    description: "Inspect the current e-arveldaja credential setup, import credentials from an apikey file, and explain the required restart and next steps.",
    argsSchema: {
      file_path: optionalAbsolutePath("Optional absolute path to an apikey*.txt file to import"),
      storage_scope: z.enum(["local", "global"]).optional()
        .describe("Optional target scope: local for this folder only, global for any folder"),
    },
    setupOptions: undefined,
    featurePredicate: enabled,
    requiredTools: NO_REQUIRED_TOOLS,
    variants: CREDENTIAL_TOOL_VARIANTS,
  },
  {
    name: "setup-e-arveldaja",
    slug: "setup-e-arveldaja",
    description: "Explain how to configure e-arveldaja API credentials, including supported environment variables, apikey import, storage scope, restart, and first verification.",
    argsSchema: undefined,
    setupOptions: undefined,
    featurePredicate: enabled,
    requiredTools: NO_REQUIRED_TOOLS,
    variants: CREDENTIAL_TOOL_VARIANTS,
  },
  {
    name: "accounting-inbox",
    slug: "accounting-inbox",
    description: "Scan a workspace for likely accounting inputs, propose the next safe dry-run steps, and ask only the smallest necessary follow-up questions.",
    argsSchema: {
      workspace_path: optionalAbsolutePath("Optional folder to scan for CAMT statements, Wise CSV files, and receipt folders"),
      bank_account_dimension_id: optionalPositiveId("Optional default bank-account dimension ID for receipt suggestions and for CAMT statements whose IBAN does not name one bank account"),
      receipt_matching_dimension_id: optionalPositiveId("Optional bank-account dimension ID used specifically for receipt matching"),
      wise_account_dimension_id: optionalPositiveId("Optional bank-account dimension ID used specifically for Wise suggestions"),
      wise_inter_account_dimension_id: optionalPositiveId("Optional own bank-account dimension ID that Wise transfers go to and from (the Wise inter-account counterpart)"),
    },
    setupOptions: undefined,
    featurePredicate: enabled,
    requiredTools: ["accounting_inbox"],
    variants: NO_VARIANTS,
  },
  {
    name: "resolve-accounting-review",
    slug: "resolve-accounting-review",
    description: "FIRST PASS of a two-step review flow. Calls `continue_accounting_workflow` with action='resolve_review' to surface the recommendation, compliance basis, unresolved questions, and suggested workflow.",
    argsSchema: {
      review_item_json: jsonObject("Complete autopilot.needs_accountant_review[*].resolver_input object with review_type and the nested item or classification group"),
    },
    setupOptions: undefined,
    featurePredicate: enabled,
    requiredTools: ["continue_accounting_workflow"],
    variants: RESOLVE_REVIEW_VARIANTS,
  },
  {
    name: "prepare-accounting-review-action",
    slug: "prepare-accounting-review-action",
    description: "SECOND PASS of the review flow: continue_accounting_workflow action='prepare_action' emits a concrete proposed_action for explicit approval.",
    argsSchema: {
      review_item_json: jsonObject("Complete autopilot.needs_accountant_review[*].resolver_input object with review_type and the nested item or classification group"),
      save_as_rule: parsedString(parseExactBoolean, "exactly true or false").optional()
        .describe("Optional hint to prepare a save_auto_booking_rule action when the treatment is stable"),
      rule_override_json: optionalJsonObject("Optional JSON object with explicit rule fields such as purchase_article_id, purchase_account_id, liability_account_id, vat_rate_dropdown, reversed_vat_id, reason, match, or category"),
    },
    setupOptions: undefined,
    featurePredicate: enabled,
    requiredTools: ["continue_accounting_workflow"],
    variants: PREPARE_REVIEW_ACTION_VARIANTS,
  },
  {
    name: "book-invoice",
    slug: "book-invoice",
    description: "Book a purchase invoice from a source document. Extracts invoice data, validates it, resolves the supplier, suggests booking accounts, previews the booking, and creates + confirms the invoice after approval.",
    argsSchema: {
      file_path: absolutePath("Absolute path to the invoice document file (PDF/JPG/PNG)"),
    },
    setupOptions: {
      offlineTools: ["process_accounting_document", "extract_pdf_invoice", "validate_invoice_data"],
      note: "Supplier resolution, duplicate detection, booking suggestions, invoice creation, and confirmation all require configured e-arveldaja credentials.",
    },
    featurePredicate: enabled,
    requiredTools: ["extract_pdf_invoice", "process_accounting_document"],
    variants: [...surfaceVariants("extract_pdf_invoice", "process_accounting_document"), LIMITED_VAT_VARIANT],
  },
  {
    name: "receipt-batch",
    slug: "receipt-batch",
    description: "Scan a receipt folder, preview auto-bookable results, and only create purchase invoices after explicit approval.",
    argsSchema: {
      folder_path: optionalAbsolutePath("Absolute path to the receipt folder. Omit when using file_ref."),
      file_ref: optionalFileReference("Receipt folder reference from Accounting Inbox"),
      accounts_dimensions_id: optionalPositiveId("Optional bank-account dimension ID (the integer id of the bank account's dimension, not the account number) used for bank transaction matching; if omitted, the workflow proposes one and asks you to confirm it"),
      date_from: optionalDate("Optional receipt modified-date lower bound (YYYY-MM-DD)"),
      date_to: optionalDate("Optional receipt modified-date upper bound (YYYY-MM-DD)"),
    },
    setupOptions: {
      offlineTools: ["receipt_batch"],
      note: "Full receipt processing, supplier resolution, duplicate checks, bank matching, and invoice creation all require configured credentials.",
    },
    featurePredicate: enabled,
    requiredTools: ["receipt_batch"],
    variants: [...surfaceVariants("list_account_dimensions", "receipt_batch"), LIMITED_VAT_VARIANT],
  },
  {
    name: "import-camt",
    slug: "import-camt",
    description: "Preview bank transactions from connected LHV MCP or a CAMT.053 file. Create transactions only after approval.",
    argsSchema: {
      file_path: optionalAbsolutePath("Absolute path to a CAMT.053 XML file or saved LHV JSON statement. Omit for a connected LHV request."),
      file_ref: optionalFileReference("Statement file reference from the accounting inbox"),
      accounts_dimensions_id: optionalPositiveId("Optional bank-account dimension ID (integer dimension id, not the account number); if omitted, a unique bank account is resolved automatically or you are asked to confirm one"),
      date_from: optionalDate("Optional statement-entry lower bound (YYYY-MM-DD)"),
      date_to: optionalDate("Optional statement-entry upper bound (YYYY-MM-DD)"),
    },
    setupOptions: {
      offlineTools: ["process_camt053", "process_bank_input"],
      note: "Parsing the statement file can be done locally, but the import preview and transaction creation require configured e-arveldaja credentials.",
    },
    featurePredicate: enabled,
    requiredTools: ["process_camt053", "process_bank_input"],
    variants: surfaceVariants("process_camt053", "process_bank_input"),
  },
  {
    name: "import-wise",
    slug: "import-wise",
    description: "Review Wise activity (wise_mcp), draft independently verified EUR payments (wise_drafts), or preview a Wise CSV import.",
    argsSchema: {
      source: z.enum(["wise_mcp", "wise_drafts", "csv_file"]).optional().describe("wise_mcp for read-only review, wise_drafts for verified EUR drafts, csv_file for regular Wise CSV import."),
      file_path: optionalAbsolutePath("Absolute path to the regular Wise transaction-history.csv export"),
      file_ref: optionalFileReference("Statement file reference from the accounting inbox"),
      accounts_dimensions_id: optionalPositiveId("Optional bank-account dimension ID of the Wise account (integer dimension id, not the account number); if omitted, a unique Wise account is resolved automatically or you are asked to confirm one"),
      fee_account_dimensions_id: optionalPositiveId("Optional dimension ID of the Wise fee expense account (normally an 8610 dimension); auto-detected when unique"),
      inter_account_dimension_id: optionalPositiveId("Optional other own bank account dimension for Wise inter-account transfers; fallback for transfer rows without own-account evidence; with 3+ bank accounts such rows are held (not imported) until it is given"),
      date_from: optionalDate("Optional transaction-date lower bound (YYYY-MM-DD)"),
      date_to: optionalDate("Optional transaction-date upper bound (YYYY-MM-DD)"),
      skip_jar_transfers: parsedString(parseExactBoolean, "exactly true or false").optional()
        .describe("Skip Jar transfers (default true)"),
    },
    setupOptions: {
      note: "A connected Wise MCP can show activity independently. Import previews and writes require live e-arveldaja credentials.",
    },
    featurePredicate: enabled,
    requiredTools: ["import_wise_transactions", "process_bank_input"],
    variants: surfaceVariants("import_wise_transactions", "process_bank_input"),
  },
  {
    name: "classify-unmatched",
    slug: "classify-unmatched",
    description: "Classify unmatched bank transactions, preview generated purchase-invoice bookings, and only apply them after approval.",
    argsSchema: {
      accounts_dimensions_id: optionalPositiveId("Optional bank-account dimension ID (integer dimension id, not the account number) whose unmatched transactions are classified; if omitted, the workflow proposes one and asks you to confirm it"),
      date_from: optionalDate("Optional transaction-date lower bound (YYYY-MM-DD)"),
      date_to: optionalDate("Optional transaction-date upper bound (YYYY-MM-DD)"),
    },
    setupOptions: {
      note: "This workflow depends on live unmatched bank transactions and e-arveldaja booking data, so it cannot run before credentials are configured.",
    },
    featurePredicate: enabled,
    requiredTools: ["classify_bank_transactions"],
    variants: surfaceVariants("list_account_dimensions", "classify_bank_transactions"),
  },
  {
    name: "reconcile-bank",
    slug: "reconcile-bank",
    description: "Match bank transactions to invoices. Preview exact matches and confirm only after approval.",
    argsSchema: {
      mode: z.enum(["auto", "review", "transaction"]).optional()
        .describe('Reconciliation mode: "auto" (default), "review", or "transaction"'),
      transaction_id: optionalPositiveId('Specific bank transaction ID when mode is "transaction"'),
      target_accounts_dimensions_id: optionalPositiveId("Optional target own-bank account dimension for one-sided inter-account reconciliation; provide when there are 3+ bank accounts and the IBAN is missing"),
    },
    setupOptions: {
      note: "Bank reconciliation requires live transactions, invoices, and journals from e-arveldaja, so it cannot run in setup mode.",
    },
    featurePredicate: enabled,
    requiredTools: ["reconcile_bank_transactions"],
    variants: RECONCILE_VARIANTS,
  },
  {
    name: "month-end-close",
    slug: "month-end",
    description: "Run the month-end close checklist: check for blockers, find missing documents, detect duplicates, and generate financial statements.",
    argsSchema: {
      month: parsedString(parseMonth, "a calendar month in YYYY-MM format")
        .describe('Month in YYYY-MM format, e.g. "2026-03"'),
    },
    setupOptions: {
      note: "Month-end checks rely on live e-arveldaja invoices, transactions, journals, and reports, so this workflow stays blocked until credentials are configured.",
    },
    featurePredicate: enabled,
    requiredTools: ["month_end_close_checklist", "run_accounting_report"],
    variants: MONTH_END_VARIANTS,
  },
  {
    name: "year-end-check",
    slug: "year-end-check",
    description: "Review a financial year without changing the books. Show up to ten questions, missing evidence and remaining work.",
    argsSchema: {
      year: parsedString(
        value => parsePositiveInteger(value, { min: 2000, max: 2200 }),
        "a financial year from 2000 through 2200",
      ).describe("Year in which the financial year ends (YYYY)"),
    },
    setupOptions: {
      note: "The year-end check needs the company's books. Configure credentials before running it.",
    },
    featurePredicate: enabled,
    requiredTools: ["run_accounting_report"],
    variants: [LIMITED_VAT_VARIANT, ANNUAL_WORKSHEET_VARIANT],
  },
  {
    name: "new-supplier",
    slug: "new-supplier",
    description: "Create a new supplier client record after an existing-client check, Estonian registry lookup (or foreign-identity attestation), and explicit approval.",
    argsSchema: {
      identifier: parsedString(parseIdentifier, "a bounded identifier without control characters")
        .describe("Supplier name or 8-digit Estonian registry code"),
    },
    setupOptions: {
      note: "Existing-client lookup, supplier resolution, and client creation are API-backed steps, so this workflow cannot complete before credentials are configured.",
    },
    featurePredicate: enabled,
    requiredTools: ["create_client"],
    variants: NO_VARIANTS,
  },
  {
    name: "company-overview",
    slug: "company-overview",
    description: "Get a compact dashboard overview of the company's current financial state.",
    argsSchema: undefined,
    setupOptions: {
      note: "This dashboard depends on live company settings and financial reports from e-arveldaja, so it cannot run before credentials are configured.",
    },
    featurePredicate: enabled,
    requiredTools: ["compute_balance_sheet", "run_accounting_report"],
    variants: COMPANY_OVERVIEW_VARIANTS,
  },
  {
    name: "lightyear-booking",
    slug: "lightyear-booking",
    description: "Review Lightyear balances and activity read-only (mode=review), or preview trades and distributions for booking after approval. Use connected Lightyear activity or an original CSV.",
    argsSchema: {
      mode: z.enum(["review", "booking"]).optional().describe("Use review for read-only checks without ledger setup. Booking includes preview and approval steps."),
      source: z.enum(["auto", "lightyear_mcp", "csv_file"]).optional().describe("Default auto uses authorised connected activity unless a file is supplied."),
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("Calendar month YYYY-MM to review or closed month to import."),
      file_path: optionalAbsolutePath("Absolute path to Lightyear AccountStatement CSV file"),
      file_ref: optionalFileReference("Statement file reference from the accounting inbox"),
      capital_gains_path: optionalAbsolutePath("Absolute path to Lightyear CapitalGainsStatement CSV for sales at the broker's cost (exported with FIFO or average cost)"),
      capital_gains_file_ref: optionalFileReference("Capital gains file reference from the accounting inbox"),
      investment_account: optionalPositiveId("Investment account required for trade drafts (e.g. 1550)"),
      broker_account: optionalPositiveId("Broker cash account required for booking (e.g. 1120)"),
      income_account: optionalPositiveId("Dividend income account (dividends from shares → 8330); Interest and fund Distribution rows use the tool's interest_account (8400) and fund_distribution_account (8320)"),
      gain_loss_account: optionalPositiveId("Realized gain account for sell gains (default: auto-detect 'Tulu aktsiatelt ja osadelt', standard 8330)"),
      loss_account: optionalPositiveId("Realized loss account for sell losses (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335)"),
      trade_fee_account: optionalPositiveId("Expensed TRADE fee account for book_lightyear_trades (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335). Do not reuse this for distributions."),
      distribution_fee_account: optionalPositiveId("Platform fee account for book_lightyear_distributions (default: auto-detect 'Muud finantskulud', standard 8610). Distinct from trade_fee_account."),
      tax_account: optionalPositiveId("Withheld tax account for distributions"),
      investment_dimension_id: optionalPositiveId("Optional dimension ID for the investment account"),
      broker_dimension_id: optionalPositiveId("Optional dimension ID for the broker account"),
    },
    setupOptions: {
      note: "Lightyear booking needs live e-arveldaja journal creation and duplicate checks, so it cannot run before credentials are configured.",
    },
    featurePredicate: lightyearEnabled,
    requiredTools: ["book_lightyear_trades"],
    variants: LIGHTYEAR_VARIANTS,
  },
] as const satisfies readonly PromptDefinition[];

for (const definition of PROMPT_DEFINITIONS) {
  if (definition.setupOptions) {
    if ("offlineTools" in definition.setupOptions && definition.setupOptions.offlineTools) {
      Object.freeze(definition.setupOptions.offlineTools);
    }
    Object.freeze(definition.setupOptions);
  }
  Object.freeze(definition.requiredTools);
  for (const variant of definition.variants) {
    Object.freeze(variant.advertisedTools);
    if (variant.unlessTools) Object.freeze(variant.unlessTools);
    Object.freeze(variant);
  }
  Object.freeze(definition.variants);
  Object.freeze(definition);
}

export const PROMPT_REGISTRY = Object.freeze(PROMPT_DEFINITIONS);

export type WorkflowPromptName = typeof PROMPT_REGISTRY[number]["name"];
export type WorkflowPromptSlug = typeof PROMPT_REGISTRY[number]["slug"];
export type RegisteredPromptDefinition = typeof PROMPT_REGISTRY[number];

export const PROMPT_NAMES: readonly WorkflowPromptName[] = Object.freeze(
  PROMPT_REGISTRY.map(definition => definition.name),
);

export const PROMPT_SLUGS: readonly WorkflowPromptSlug[] = Object.freeze(
  PROMPT_REGISTRY.map(definition => definition.slug),
);

/**
 * Prompts enabled on the active surface: the exposure feature predicate holds
 * AND at least one of the prompt's `requiredTools` is registered, so prompts/list
 * never advertises a workflow whose tools are all absent from tools/list.
 */
export function enabledPromptDefinitions(
  toolExposure?: ToolExposureConfig,
  surface: Omit<PromptToolSurfaceOptions, "toolExposure"> = {},
): readonly RegisteredPromptDefinition[] {
  return resolvePromptSurface({ ...surface, toolExposure }).definitions;
}

/** Registration and recommendations use the same predicate for selecting
 * workflows and for choosing the tools named within each workflow. */
export function resolvePromptSurface(options: PromptToolSurfaceOptions) {
  const hasTool = promptToolAvailability(options);
  const definitions = PROMPT_REGISTRY.filter(definition => definition.featurePredicate(options.toolExposure)
    && (definition.requiredTools.length === 0 || definition.requiredTools.some(hasTool)));
  return { hasTool, definitions };
}
