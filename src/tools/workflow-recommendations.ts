import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readOnly } from "../annotations.js";
import { normalizeGoal, workflowIntent } from "./workflow-intent.js";
import { registerTool } from "../mcp-compat.js";
import { toolResponse } from "../tool-response.js";
import { buildWorkflowEnvelope } from "../workflow-response.js";
import { getToolExposureConfig, type ToolExposureConfig, type CredentialSetupInfo } from "../config.js";
import { readWorkflowInstructions } from "../workflow-instructions.js";
import { currentToolProfile, projectActionForProfile, type ToolProfile } from "../tool-profile.js";
import { toolMeta } from "../tool-catalog.js";
import { resolvePromptSurface, type PromptToolAvailability } from "../prompt-registry.js";
import {
  ESTONIAN_VAT_METADATA,
  VAT_REGISTRATION_THRESHOLD_DISPLAY,
  VAT_REGISTRATION_THRESHOLD_EUR,
} from "../estonian-tax-rules.js";

type RiskMode = "automatic" | "confirm_once" | "dry_run" | "accountant_review" | "read_only";

interface WorkflowGuide {
  id: string;
  prompt: string;
  prompt_arguments?: Record<string, string>;
  title: string;
  summary: string;
  when_to_use: string[];
  required_inputs: string[];
  primary_tools: string[];
  risk_policy: {
    default_mode: RiskMode;
    interrupt_when: string[];
  };
  next_actions: Array<WorkflowAction & {
    /** Surface alternative: dropped when this tool is registered. */
    unless_tool?: string;
  }>;
  keywords: string[];
}

interface WorkflowAction {
  tool: string;
  args: Record<string, unknown>;
  why: string;
}

const WORKFLOWS: WorkflowGuide[] = [
  {
    id: "vat-registration-threshold",
    prompt: "vat-registration-threshold",
    title: "Check VAT Registration Threshold",
    summary: `Check the ${VAT_REGISTRATION_THRESHOLD_DISPLAY} VAT registration threshold for non-VAT companies under the scope effective ${ESTONIAN_VAT_METADATA.registration.scope_effective_from}, with separate financial, insurance, and real-estate turnover buckets for manual incidental/non-incidental judgment. Facts verified ${ESTONIAN_VAT_METADATA.verified_at}.`,
    when_to_use: ["VAT registration threshold", "KMKR threshold", `${VAT_REGISTRATION_THRESHOLD_DISPLAY} turnover`, "non-VAT company turnover", "financial turnover"],
    required_inputs: ["calendar year", "optional financial/insurance/real-estate turnover buckets"],
    primary_tools: ["check_vat_registration_threshold"],
    risk_policy: {
      default_mode: "accountant_review",
      interrupt_when: ["financial turnover may be incidental", "real-estate turnover may be incidental or fixed-asset disposal", "turnover place of supply may be outside Estonia"],
    },
    next_actions: [{
      tool: "check_vat_registration_threshold",
      args: { year: "<YYYY>" },
      why: "Start with confirmed sale invoices, then add financial, insurance, real-estate, social-exempt, or incidental turnover buckets for review.",
    }],
    keywords: ["vat registration threshold", "VAT registration", "KMKR", "käibemaksukohustus", "käibemaksukohustuslane", VAT_REGISTRATION_THRESHOLD_DISPLAY.replace(/ EUR$/, ""), String(VAT_REGISTRATION_THRESHOLD_EUR), "financial turnover", "finantskäive", "maksuvaba käive"],
  },
  {
    id: "setup-credentials",
    prompt: "setup-credentials",
    title: "Setup Credentials",
    summary: "Inspect credential setup, verify an apikey file, and save credentials to local or global .env storage.",
    when_to_use: ["first-time setup", "apikey import", "credentials not configured", "change stored credentials"],
    required_inputs: ["optional apikey file path", "optional local/global storage scope"],
    primary_tools: ["get_setup_instructions", "import_apikey_credentials", "list_stored_credentials", "remove_stored_credentials", "list_connections"],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["multiple candidate apikey files", "storage scope not chosen", "replacing or removing stored credentials"],
    },
    next_actions: [{
      tool: "get_setup_instructions",
      args: {},
      why: "Start by inspecting the active setup mode, credential search paths, and supported import options.",
    }],
    keywords: ["setup credentials", "set up credentials", "apikey", "api key", "credential", "credentials", "env", "import key", "configure api", "storage scope"],
  },
  {
    id: "setup-e-arveldaja",
    prompt: "setup-e-arveldaja",
    title: "Setup E-Arveldaja",
    summary: "Explain the supported e-arveldaja credential paths and restart requirement.",
    when_to_use: ["setup explanation", "how to configure API access", "server is in setup mode"],
    required_inputs: [],
    primary_tools: ["get_setup_instructions", "import_apikey_credentials"],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["credentials need importing", "multiple candidate files"],
    },
    next_actions: [{
      tool: "get_setup_instructions",
      args: {},
      why: "Read the current setup state and explain the exact credential paths for this machine.",
    }],
    keywords: ["setup e-arveldaja", "configure e-arveldaja", "setup mode", "how configure", "setup help", "restart mcp"],
  },
  {
    id: "accounting-inbox",
    prompt: "accounting-inbox",
    title: "Accounting Inbox",
    summary: "Start here when the user has a mixed workspace and wants the server to detect likely accounting inputs.",
    when_to_use: ["mixed folder", "not sure what to do first", "month of documents", "workspace triage"],
    required_inputs: ["optional workspace path"],
    primary_tools: ["accounting_inbox", "continue_accounting_workflow"],
    risk_policy: {
      default_mode: "automatic",
      interrupt_when: ["missing bank dimension", "new accounting treatment", "duplicate cleanup", "accountant judgment"],
    },
    next_actions: [{
      tool: "accounting_inbox",
      args: { mode: "dry_run" },
      why: "Scans the workspace and automatically runs only safe discovery steps through the merged workflow entry point.",
    }],
    keywords: ["inbox", "workspace", "folder", "triage", "scan", "autopilot", "what can be done"],
  },
  {
    id: "resolve-accounting-review",
    prompt: "resolve-accounting-review",
    title: "Resolve Accounting Review",
    summary: "Turn one accounting review item into a recommendation, compliance basis, unresolved questions, and next workflow.",
    when_to_use: ["review item", "accountant review", "needs review", "compliance basis", "classification group"],
    required_inputs: ["review_item_json"],
    primary_tools: ["continue_accounting_workflow"],
    risk_policy: {
      default_mode: "accountant_review",
      interrupt_when: ["unresolved accounting judgment", "missing source evidence"],
    },
    next_actions: [{
      tool: "continue_accounting_workflow",
      args: { action: "resolve_review", review_item_json: "<review item JSON>" },
      why: "Resolve the review item through the merged continuation tool before preparing any mutation.",
    }],
    keywords: ["resolve review", "review item", "accountant review", "needs accountant review", "compliance", "basis", "resolver input", "resolve accountant"],
  },
  {
    id: "prepare-accounting-review-action",
    prompt: "prepare-accounting-review-action",
    title: "Prepare Accounting Review Action",
    summary: "Prepare the concrete action for an already-resolved review item, such as duplicate cleanup or saving a booking rule.",
    when_to_use: ["prepare approved action", "cleanup duplicate", "save rule", "proposed action", "after review resolution"],
    required_inputs: ["review_item_json", "optional save_as_rule", "optional rule_override_json"],
    primary_tools: ["continue_accounting_workflow"],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["approval missing", "rule fields incomplete", "destructive duplicate cleanup"],
    },
    next_actions: [{
      tool: "continue_accounting_workflow",
      args: { action: "prepare_action", review_item_json: "<review item JSON>" },
      why: "Prepare one explicit proposed action so the user can approve the exact tool call.",
    }],
    keywords: ["prepare review action", "prepare action", "approved review", "proposed action", "save rule", "cleanup duplicate", "duplicate cleanup"],
  },
  {
    id: "book-invoice",
    prompt: "book-invoice",
    title: "Book Purchase Invoice from Document",
    summary: "Extract, validate, duplicate-check, book, upload, and confirm a purchase invoice from a PDF/image.",
    when_to_use: ["purchase invoice PDF", "supplier invoice", "book one invoice", "attach source document"],
    required_inputs: ["absolute invoice PDF/image path"],
    primary_tools: [
      "limited_vat",
      "get_vat_info",
      "extract_pdf_invoice",
      "validate_invoice_data",
      "resolve_supplier",
      "detect_duplicate_purchase_invoice",
      "suggest_booking",
      "create_purchase_invoice_from_pdf",
      "confirm_purchase_invoice",
      "process_accounting_document",
    ],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["OCR missing required fields", "new supplier", "duplicate risk", "new VAT/account treatment"],
    },
    next_actions: [
      {
        tool: "limited_vat",
        args: { mode: "status" },
        why: "Resolve none/limited/full VAT status before deciding VAT treatment; only full permits ordinary input-VAT deduction. Resolve unknown status before approval.",
      },
      {
        tool: "get_vat_info",
        args: {},
        why: "Read the raw VAT number; get_vat_info alone cannot distinguish full from limited registration. Establish none/limited/full from current owner or EMTA evidence before approving VAT treatment; none/limited do not allow ordinary input-VAT deduction.",
        unless_tool: "limited_vat",
      },
      {
        tool: "extract_pdf_invoice",
        args: { file_path: "<absolute invoice PDF/image path>" },
        why: "Extract the document for review; resolve unknown VAT status before approving VAT treatment.",
      },
      {
        tool: "process_accounting_document",
        args: { mode: "prepare", file_path: "<absolute invoice PDF/image path>" },
        why: "Extract and duplicate-check the document so the user can review source-derived fields before booking.",
        unless_tool: "extract_pdf_invoice",
      },
    ],
    keywords: ["invoice", "supplier invoice", "purchase invoice", "book invoice", "book one invoice", "arve", "attach document"],
  },
  {
    id: "receipt-batch",
    prompt: "receipt-batch",
    title: "Process Receipt Batch",
    summary: "OCR a folder of receipts/invoices, preview auto-bookable items, and leave confirmation behind explicit approval.",
    when_to_use: ["folder of receipts", "many PDFs/images", "expense receipts", "batch booking"],
    required_inputs: ["absolute receipt folder path", "optional bank account dimension id (discover with list_account_dimensions when omitted)"],
    primary_tools: ["receipt_batch"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["new supplier", "OCR uncertainty", "missing VAT/account treatment", "owner expense ambiguity"],
    },
    next_actions: [{
      tool: "receipt_batch",
      args: {
        mode: "dry_run",
        folder_path: "<absolute receipt folder path>",
        accounts_dimensions_id: "<bank account dimension id used when matching bank transactions>",
      },
      why: "Batch receipt processing should separate high-confidence candidates from review items through the merged receipt entry point first.",
    }],
    keywords: ["receipt batch", "folder of receipts", "receipts", "receipt", "batch", "ocr", "expenses", "folder", "images", "many invoices"],
  },
  {
    id: "import-camt",
    prompt: "import-camt",
    title: "Import CAMT Bank Statement",
    summary: "Parse ISO 20022 CAMT.053 bank statements, detect duplicates, and import bank transactions.",
    when_to_use: ["LHV/Swedbank/SEB/Coop/Luminor CAMT XML", "bank statement import", "bank transactions"],
    required_inputs: ["absolute CAMT.053 XML path or matching inbox file_ref", "optional bank account dimension id (discover with list_account_dimensions when omitted)"],
    primary_tools: ["process_camt053", "process_bank_input"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["possible duplicate", "unknown bank dimension", "inter-account transfer ambiguity"],
    },
    next_actions: [{
      tool: "process_camt053",
      args: { mode: "dry_run", file_path: "<absolute CAMT.053 XML path>", accounts_dimensions_id: "<bank dimension id>" },
      why: "Imports should preview duplicate decisions through the merged CAMT entry point before creating transactions.",
    }],
    keywords: ["camt", "bank statement", "transaction import", "pangatehingute import"],
  },
  {
    id: "import-wise",
    prompt: "import-wise",
    title: "Import Wise Transactions",
    summary: "Import regular Wise transaction-history CSV exports with fee splitting and transfer safeguards. Use source=wise_mcp for read-only Wise MCP review.",
    when_to_use: ["Wise CSV", "transaction-history.csv", "Wise fees", "Wise bank account"],
    required_inputs: ["absolute Wise transaction-history.csv path or matching inbox file_ref", "optional Wise bank account dimension id (discover with list_account_dimensions when omitted)", "optional fee expense dimension id"],
    primary_tools: ["import_wise_transactions", "process_bank_input"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["missing fee dimension", "ambiguous transfer target", "unsupported CSV export"],
    },
    next_actions: [{
      tool: "import_wise_transactions",
      args: { file_path: "<absolute Wise transaction-history.csv path>", accounts_dimensions_id: "<Wise bank dimension id>", execute: false },
      why: "Wise imports should show skipped rows, fees, and transfer handling before execution.",
    }],
    keywords: ["wise", "transaction-history"],
  },
  {
    id: "classify-unmatched",
    prompt: "classify-unmatched",
    title: "Classify Unmatched Transactions",
    summary: "Group unmatched bank transactions, preview purchase-invoice bookings, and apply approved groups only.",
    when_to_use: ["unmatched expenses", "classify bank transactions", "auto-book bank rows", "expense groups"],
    required_inputs: ["optional bank account dimension id (discover with list_account_dimensions when omitted)", "optional date range"],
    primary_tools: ["classify_bank_transactions", "continue_accounting_workflow"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["review-only category", "missing currency rate", "new booking treatment", "failed group"],
    },
    next_actions: [{
      tool: "classify_bank_transactions",
      args: { mode: "classify", accounts_dimensions_id: "<bank dimension id>" },
      why: "Classify unmatched bank rows before previewing any invoice creation or transaction confirmation.",
    }],
    keywords: ["classify", "unmatched", "unmatched transactions", "bank rows", "auto book", "expense groups", "classification"],
  },
  {
    id: "reconcile-bank",
    prompt: "reconcile-bank",
    title: "Reconcile Bank Transactions",
    summary: "Match unconfirmed bank transactions to invoices, transfers, or accounts.",
    when_to_use: ["unmatched bank transactions", "match payments", "confirm transactions", "reconcile"],
    required_inputs: ["optional mode", "optional transaction id"],
    primary_tools: ["reconcile_bank_transactions"],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["partial payment", "cross-currency match", "multiple candidates", "inter-account transfer"],
    },
    next_actions: [{
      tool: "reconcile_bank_transactions",
      args: { mode: "suggest", min_confidence: 30 },
      why: "Show plausible matches through the merged bank reconciliation entry point first, then confirm only matches whose exact effects the owner has approved, regardless of confidence.",
    }],
    keywords: ["reconcile", "match", "unconfirmed", "payment", "bank transaction", "partial", "confirm"],
  },
  {
    id: "month-end-close",
    prompt: "month-end-close",
    title: "Month-End Close",
    summary: "Run the month-end checklist, find blockers, missing documents, duplicates, and financial statements.",
    when_to_use: ["month-end close", "close a month", "period checklist", "missing documents", "trial balance"],
    required_inputs: ["month in YYYY-MM format"],
    primary_tools: ["month_end_close_checklist", "find_missing_documents", "detect_duplicate_purchase_invoice", "compute_trial_balance", "compute_profit_and_loss", "compute_balance_sheet", "run_accounting_report"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["ledger blockers", "imbalanced statements", "duplicates", "missing source documents"],
    },
    next_actions: [{
      tool: "month_end_close_checklist",
      args: { month: "<YYYY-MM>" },
      why: "Start with the checklist to identify blockers before computing reports.",
    }, {
      tool: "run_accounting_report",
      args: { report: "month_end", month: "<YYYY-MM>" },
      why: "Start with the month-end checklist to identify blockers before computing reports.",
      unless_tool: "month_end_close_checklist",
    }],
    keywords: ["month end", "month-end", "close month", "close March", "closing", "checklist", "trial balance", "missing documents", "duplicates", "period close"],
  },
  {
    id: "year-end-check",
    prompt: "year-end-check",
    title: "Year-End Check",
    summary: "Review the books for a financial year, group questions and explain what could not be checked.",
    when_to_use: ["year-end check", "review the year's books", "aastakontroll"],
    required_inputs: ["year the financial year ends in (YYYY)"],
    primary_tools: ["run_accounting_report"],
    risk_policy: { default_mode: "read_only", interrupt_when: ["uncertain dates", "missing evidence", "correction requested"] },
    next_actions: [{
      tool: "run_accounting_report",
      args: { report: "year_check", year: "<YYYY>" },
      why: "Start with a read-only review of the financial year. Ask for extra company facts only where needed.",
    }],
    keywords: ["year end check", "year check", "check the financial year", "review the year's books", "aastakontroll", "aasta kontroll", "majandusaasta kontroll"],
  },
  {
    id: "annual-report-review",
    prompt: "year-end-check",
    title: "Prepare and compare the annual report",
    summary: "Check the period and reconcile the books before reviewing RIK forms. No closing entries, signing or submission.",
    when_to_use: ["annual report preparation", "compare RIK forms"],
    required_inputs: ["year the financial year ends in (YYYY)"],
    primary_tools: ["run_accounting_report", "generate_annual_report_data"],
    risk_policy: { default_mode: "read_only", interrupt_when: ["uncertain period", "missing evidence", "statement differences"] },
    next_actions: [{
      tool: "run_accounting_report",
      args: { report: "year_check", year: "<YYYY>", coverage: "complete", annual_review: {} },
      why: "Confirm the period. Resume incomplete reads and resolve gaps before comparing RIK forms. e-arveldaja handles its own closing entries.",
    }],
    keywords: [],
  },
  {
    // Shares the month-end prompt (its year-end section); listed under month-end-close only.
    id: "year-end-close",
    prompt: "month-end-close",
    title: "Year-End Review and Close",
    summary: "Preview the financial-year close (the year e-arveldaja's own close titles define, else the calendar year): unresolved items, balance check, year-end review warnings and the RIK closing entries (nothing is booked by the preview).",
    when_to_use: ["year-end close", "what stands out at year end", "close the financial year", "annual closing"],
    required_inputs: ["year the financial year ends in (YYYY)", "the financial year's last month (YYYY-MM) when it does not end in December"],
    primary_tools: ["prepare_year_end_close", "execute_year_end_close", "generate_annual_report_data", "month_end_close_checklist", "run_accounting_report"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["unresolved items", "blocked or mismatched closing entries", "year-end review warnings", "imbalanced balance sheet"],
    },
    next_actions: [{
      tool: "prepare_year_end_close",
      args: { year: "<YYYY>" },
      why: "Read-only preview of the year: unresolved items, review warnings and the proposed closing entries for owner approval.",
    }, {
      tool: "month_end_close_checklist",
      args: { month: "<financial-year-end YYYY-MM>" },
      why: "Ask the owner which month the financial year ends in and check that month. This checks one month only. A preview of closing entries needs the annual report tools.",
      unless_tool: "prepare_year_end_close",
    }, {
      tool: "run_accounting_report",
      args: { report: "month_end", month: "<financial-year-end YYYY-MM>" },
      why: "Ask the owner which month the financial year ends in and check that month. This checks one month only. A preview of closing entries needs the annual report tools.",
      unless_tool: "month_end_close_checklist",
    }],
    keywords: ["year end", "year-end", "end of year", "close year", "close the year", "year close", "annual close", "financial year", "aastalõpp", "aasta lõpp", "majandusaasta lõpp", "aasta sulgemine", "lõpetamiskanded", "lõpetamiskandeid"],
  },
  {
    id: "new-supplier",
    prompt: "new-supplier",
    title: "Create New Supplier",
    summary: "Check for existing clients, resolve Estonian registry details when possible, and create a supplier after review.",
    when_to_use: ["new supplier", "registry code", "create supplier", "add vendor", "new vendor"],
    required_inputs: ["supplier name or 8-digit Estonian registry code"],
    primary_tools: ["find_client_by_code", "search_client", "resolve_supplier", "create_client"],
    risk_policy: {
      default_mode: "confirm_once",
      interrupt_when: ["possible existing supplier", "name-only lookup", "missing VAT or bank details"],
    },
    next_actions: [{
      tool: "search_client",
      args: { name: "<supplier name>" },
      why: "Check for existing supplier candidates before creating a duplicate.",
    }],
    keywords: ["new supplier", "create supplier", "add supplier", "vendor", "new vendor", "registry code", "äriregister", "business registry", "client record"],
  },
  {
    id: "company-overview",
    prompt: "company-overview",
    title: "Company Overview",
    summary: "Build a financial dashboard using balance sheet, P&L, receivables, and payables.",
    when_to_use: ["financial overview", "dashboard", "company status", "P&L", "balance sheet"],
    required_inputs: ["optional reporting date and period start"],
    primary_tools: ["month_end_close_checklist", "compute_balance_sheet", "compute_profit_and_loss", "compute_receivables_aging", "compute_payables_aging", "run_accounting_report"],
    risk_policy: {
      default_mode: "automatic",
      interrupt_when: ["unconfirmed transactions materially affect the period", "reporting period unclear"],
    },
    next_actions: [{
      tool: "month_end_close_checklist",
      args: { month: "<YYYY-MM>" },
      why: "Check the reporting month once before reading the reports. It also counts drafts from earlier months.",
    }, {
      tool: "run_accounting_report",
      args: { report: "month_end", month: "<YYYY-MM>" },
      why: "Check the reporting month once before reading the reports. It also counts drafts from earlier months.",
      unless_tool: "month_end_close_checklist",
    }],
    keywords: ["overview", "dashboard", "report", "balance", "profit", "loss", "aging", "financial", "saldo", "saldot", "bilanss", "kasumiaruanne", "ülevaade"],
  },
  {
    // Shares the company overview prompt (its section for one month); needs run_accounting_report.
    id: "month-overview",
    prompt: "company-overview",
    title: "Monthly Overview for the Manager",
    summary: "One month in one answer: result, cash, overdue invoices, unusual costs and what may still change them. Nothing is changed.",
    when_to_use: ["monthly overview", "management overview", "juhi kuuülevaade"],
    required_inputs: ["month in YYYY-MM format"],
    primary_tools: ["run_accounting_report"],
    risk_policy: { default_mode: "read_only", interrupt_when: ["month unclear"] },
    next_actions: [{
      tool: "run_accounting_report",
      args: { report: "month_overview", month: "<YYYY-MM>" },
      why: "Returns every figure of the month from one read. Continue with balance_handle while balance_progress is pending.",
    }],
    keywords: [],
  },
  {
    id: "lightyear-booking",
    prompt: "lightyear-booking",
    title: "Lightyear Booking",
    summary: "Use connected Lightyear activity or CSV exports for trades and income after dry-run review.",
    when_to_use: ["Lightyear account statement", "investment trades", "dividends", "capital gains", "broker CSV"],
    required_inputs: ["Connected Lightyear MCP activity or Lightyear AccountStatement CSV (one complete calendar month for a monthly journal)", "investment account", "broker cash account", "reconciled opening holdings for MCP and calculated FIFO or weighted average, or Capital Gains CSV exported with the company's method", "booking accounts"],
    primary_tools: ["parse_lightyear_statement", "parse_lightyear_capital_gains", "lightyear_portfolio_summary", "book_lightyear_trades", "book_lightyear_distributions", "book_lightyear_fx_revaluation"],
    risk_policy: {
      default_mode: "dry_run",
      interrupt_when: ["missing gain/loss account", "missing income account", "withheld tax without tax account", "FX pairing warning"],
    },
    next_actions: [{
      tool: "parse_lightyear_statement",
      args: { file_path: "<absolute Lightyear AccountStatement CSV path>" },
      why: "Without a file, use lightyear-booking with listAccounts and listActivity, passing mcp_activity instead of file_path. Otherwise parse the statement first so trades, distributions, FX warnings, and skipped entries are visible before booking.",
    }],
    keywords: ["lightyear", "investment", "investments", "trades", "capital gains", "broker", "portfolio"],
  },
];

// The client uses its own Wise connection. No e-arveldaja tool can fetch
// activities or turn display amounts into an authoritative statement.
const WISE_REVIEW: WorkflowGuide = {
  id: "import-wise",
  prompt: "import-wise",
  prompt_arguments: { source: "wise_mcp" },
  title: "Review Wise activity and balances",
  summary: "Use the connected Wise MCP for read-only review. Full imports require the regular Wise transaction-history CSV.",
  when_to_use: ["Wise MCP", "recent Wise activity", "current Wise balances", "transfer lookup, funding records or arrival estimates"],
  required_inputs: ["connected Wise MCP", "intended Wise profile", "date range for activities"],
  primary_tools: [],
  risk_policy: { default_mode: "read_only", interrupt_when: ["ambiguous profile", "incomplete coverage", "booking requested"] },
  next_actions: [],
  keywords: [],
};

const WISE_DRAFTS: WorkflowGuide = {
  ...WISE_REVIEW,
  prompt_arguments: { source: "wise_drafts" },
  when_to_use: ["explicit request to prepare verified Wise drafts"],
  title: "Preview verified Wise payments as drafts",
  summary: "Only independently verified, fee-free third-party EUR payments and outgoing foreign-currency card payments settled in EUR (booked at the EUR debited, fee not separated) qualify. Review and approve the exact drafts before creation.",
  required_inputs: [...WISE_REVIEW.required_inputs, "selected EUR balance and bank dimension", "owner-verified payment details"],
  risk_policy: { default_mode: "dry_run", interrupt_when: ["missing independent verification", "ledger conflict", "missing final approval"] },
};

// Goal-only checks share an existing prompt. Keep unrelated import and booking
// suggestions out of these read-only lookups, including their alternatives.
function ledgerReview(goal: string, hasTool: PromptToolAvailability): WorkflowGuide | undefined {
  const words = " " + goal.replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  if (/ (?:wise(?:mcp|i|is|ist)?|lightyear\p{L}*|csv|camt|xml|pdf|invoices?|arve[dt]?|import\p{L}*|impordi\p{L}*|closing|month end|year end|sulge\p{L}*) /u.test(words)) return;
  // A supplier's legal name alone is not evidence that a row pays salary.
  const narrative = words.replace(/ (?:palk|palga|töötasu|salary|payroll) (?:oü|ltd)(?= )/g, " ");
  if (/ (?:payroll|salary|salaries|wages?|palgaarvest\p{L}*|palgamakse\p{L}*|palgajää\p{L}*|palk|palga|töötasu\p{L}*) /u.test(narrative)) {
    const checkLinks = / (?:seotud|seos\p{L}*|juba|linked|already|confirmed|kinnitatud) /u.test(narrative);
    const next_actions = checkLinks ? [{
      tool: hasTool("list_transactions") ? "list_transactions" : "search_accounting_records",
      args: hasTool("list_transactions") ? {} : { entity: "transactions" },
      why: "Read payroll_links: linked, not_linked or unknown per confirmed salary row. Open unknown and not_linked rows, and any payroll row not named there, in transaction detail (salary_payments). Check pending drafts separately.",
    }] : hasTool("analyze_unconfirmed_transactions") ? [{
      tool: "analyze_unconfirmed_transactions", args: {}, why: "Check draft IDs and payroll guidance.",
    }] : [{
      tool: "search_accounting_records", args: { entity: "transactions", status: "PROJECT" },
      why: "Find the draft ID, payee and bank dimension.",
    }, {
      tool: "classify_bank_transactions", args: { mode: "classify", accounts_dimensions_id: "<draft bank dimension id>" },
      why: "Check payroll guidance for that draft.",
    }];
    return {
      id: "payroll-review", prompt: "classify-unmatched", title: "Check salary payments",
      summary: "Verify existing links in payroll_links of the bank list or in transaction items (salary_payments). A row not named in payroll_links was not checked. Show owner_sentence_et when present. Verify amount or history hints with the owner. Keep salary drafts for linking in Personnel → Salary calculation (Personal → Väljamaksete arvestus). Never post or delete them.",
      when_to_use: ["salary payments and remainders"], required_inputs: [],
      primary_tools: next_actions.map(action => action.tool), next_actions,
      risk_policy: { default_mode: "read_only", interrupt_when: ["unclear payee or payment purpose"] }, keywords: [],
    };
  }
  if (/ (?:depreciation|amorti[sz]ation|amortisatsioon\p{L}*|\p{L}*kulum) /u.test(words)) {
    const lookup = hasTool("list_journals")
      ? { tool: "list_journals", args: { registered: true } }
      : { tool: "search_accounting_records", args: { entity: "journals" } };
    return {
      id: "depreciation-review", prompt: "month-end-close", title: "Check depreciation",
      summary: "Verify the asset against its acquisition or ledger account. Check registered postings for the period before concluding whether depreciation is booked.",
      when_to_use: ["asset depreciation"], required_inputs: ["asset and period"],
      primary_tools: [lookup.tool, hasTool("get_journal") ? "get_journal" : "inspect_accounting_record"],
      next_actions: [{ ...lookup, why: "Check journal pages, including earlier periods for the acquisition." }],
      risk_policy: { default_mode: "read_only", interrupt_when: ["unclear asset or period"] }, keywords: [],
    };
  }
}

// Match only deliberate synonyms. Incidental words in descriptions, tool
// names and input hints used to outweigh a named provider or an invoice type.
function scoreWorkflow(workflow: WorkflowGuide, goal: string): number {
  const words = " " + goal + " ";
  if (words.includes(" " + normalizeGoal(workflow.id) + " ")) return 100;
  const phrases = new Set(workflow.keywords.map(normalizeGoal));
  let score = 0;
  for (const phrase of phrases) {
    if (words.includes(" " + phrase + " ")) score += phrase.split(" ").length;
  }
  return score;
}

export interface UnmatchedWorkflow {
  action: "no_match";
  message: string;
  next_actions: [];
  alternatives: [];
  workflow: ReturnType<typeof buildWorkflowEnvelope>;
}

function explainGap(gap: string | undefined, hasTool: PromptToolAvailability): string {
  switch (gap) {
    case "sales": {
      const tool = ["manage_sale_invoice", "create_sale_invoice"].find(name => hasTool(name));
      return "No dedicated sales invoice workflow." + (tool
        ? ` For a new sales invoice, inspect ${tool} and obtain approval before creating a draft.`
        : " Sales invoice creation is unavailable on this profile.");
    }
    case "dividend": return "No dedicated owner dividend workflow." + (hasTool("prepare_dividend_package")
      ? " Review the proposed owner distribution with prepare_dividend_package before any payment."
      : " The dividend preparation tool is unavailable on this profile.");
    case "provider": return "Several providers were named. Choose one account and task first.";
    case "invoice_direction": return "Specify a purchase from a supplier or a sale to a customer.";
    case "source": return "Specify the source and whether the goal is review or booking.";
    case "review": return "No dedicated read-only workflow matches the selected source. Keep all changes on hold.";
    case "lightyear-booking": return "The Lightyear workflow is unavailable on this profile.";
    default: return "No matching workflow is available for this goal on the current profile.";
  }
}

export type CompactWorkflow = ReturnType<typeof compactWorkflow>;

function compactWorkflow(workflow: WorkflowGuide) {
  return {
    id: workflow.id,
    prompt: workflow.prompt,
    ...(workflow.prompt_arguments ? { prompt_arguments: workflow.prompt_arguments } : {}),
    title: workflow.title,
    summary: workflow.summary,
    when_to_use: workflow.when_to_use,
    required_inputs: workflow.required_inputs,
    primary_tools: workflow.primary_tools,
    default_mode: workflow.risk_policy.default_mode,
  };
}

/** True when `token` is a catalog tool name (registered on some surface). */
function isCatalogTool(token: string): boolean {
  try { toolMeta(token); return true; } catch { return false; }
}

/**
 * Project a recipe onto the active surface, or `null` when its prompt is not
 * registered there. The workflow is visible iff `prompts/list` carries its
 * prompt (the same `resolvePromptSurface` gate), and it names only tools
 * registered on that surface: next actions are first projected to the guided
 * façades, an action with `unless_tool` is a surface alternative dropped when
 * that tool is registered, and an input hint naming an absent tool is cut.
 */
function surfaceWorkflow(
  workflow: WorkflowGuide,
  enabledPrompts: ReadonlySet<string>,
  hasTool: PromptToolAvailability,
  profile: ToolProfile,
): WorkflowGuide | null {
  if (!enabledPrompts.has(workflow.prompt)) return null;
  const seen = new Set<string>();
  const next_actions = workflow.next_actions
    .filter(action => !(action.unless_tool && hasTool(action.unless_tool)))
    .map(({ unless_tool: _unless, ...action }) => projectActionForProfile(action, profile))
    .filter((action): action is WorkflowAction => typeof action.tool === "string" && hasTool(action.tool))
    .filter(action => {
      const key = `${action.tool}:${JSON.stringify(action.args)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    ...workflow,
    required_inputs: workflow.required_inputs.map(input => input.replace(/ \(([^)]*)\)/g, (hint, text: string) =>
      (text.match(/[a-z]+(?:_[a-z0-9]+)+/g) ?? []).some(token => isCatalogTool(token) && !hasTool(token)) ? "" : hint)),
    primary_tools: workflow.primary_tools.filter(hasTool),
    next_actions,
  };
}

export function registerWorkflowRecommendationTools(
  server: McpServer,
  exposure: ToolExposureConfig = getToolExposureConfig(),
  options: { setupMode?: boolean; setupInfo?: CredentialSetupInfo } = {},
): void {
  registerTool(server, "recommend_workflow",
    "Recommend an e-arveldaja workflow for a goal. To read instructions without prompts/get, call again with the prompt name and its arguments. Read every part before acting.",
    {
      goal: z.string().optional().describe("Natural-language goal, such as 'book this invoice PDF' or 'import bank statement'. Omit to list common workflows."),
      prompt: z.string().optional().describe("Read a listed prompt instead of routing a goal."),
      prompt_arguments: z.record(z.string(), z.string()).optional().describe("Same string arguments as prompts/get. Preserve recommended mode and source."),
      cursor: z.string().optional().describe("Repeat prompt and arguments with next_cursor for the next part."),
      interaction_style: z.enum(["concise", "guided", "detailed"]).optional().describe("How much explanation/detail to include. Affects response depth ONLY — it never changes which workflow or steps are recommended, and never any safety behavior."),
      risk_tolerance: z.enum(["fast", "balanced", "careful"]).optional().describe("DEPRECATED — use interaction_style. Accepted for compatibility and mapped to detail depth only (fast→concise, balanced→guided, careful→detailed); it controls no safety behavior."),
    },
    { ...readOnly, title: "Recommend Workflow" },
    async ({ goal, interaction_style, risk_tolerance, prompt, prompt_arguments, cursor }) => {
      // interaction_style controls DETAIL DEPTH only (never workflow selection or
      // safety). risk_tolerance is deprecated: mapped ONLY to a detail depth.
      const mappedFromRisk = risk_tolerance === "fast" ? "concise"
        : risk_tolerance === "careful" ? "detailed"
        : risk_tolerance === "balanced" ? "guided"
        : undefined;
      const resolvedInteractionStyle = interaction_style ?? mappedFromRisk ?? "guided";
      const surface = { toolProfile: currentToolProfile(), setupMode: options.setupMode === true };
      const { definitions, hasTool } = resolvePromptSurface({ ...surface, toolExposure: exposure });
      if (prompt !== undefined || prompt_arguments !== undefined || cursor !== undefined) {
        return readWorkflowInstructions({ goal, prompt, prompt_arguments, cursor }, { definitions, hasTool }, surface, options.setupInfo);
      }
      const enabledPrompts = new Set<string>(definitions.map(definition => definition.name));
      const visibleWorkflows = WORKFLOWS
        .map(workflow => surfaceWorkflow(workflow, enabledPrompts, hasTool, surface.toolProfile))
        .filter((workflow): workflow is WorkflowGuide => workflow !== null);
      const normalizedGoal = normalizeGoal(goal);
      if (!goal?.trim()) {
        return toolResponse({
          action: "listed",
          entity: "workflow",
          message: "Listed common e-arveldaja workflows. Pass goal to get a single recommendation.",
          raw: null,
          extra: {
            interaction_style: resolvedInteractionStyle,
            ...(risk_tolerance !== undefined ? { risk_tolerance } : {}),
            // One entry per prompt: a goal-only route (year-end-close) shares its prompt.
            available_workflows: visibleWorkflows
              .filter((workflow, index) => visibleWorkflows.findIndex(other => other.prompt === workflow.prompt) === index)
              .map(compactWorkflow),
            workflow: buildWorkflowEnvelope({
              summary: "Listed common e-arveldaja workflows. Pass goal to get a single recommendation.",
              fallback_actions: [{
                kind: "answer_question",
                label: "Describe the accounting goal",
                question: "What accounting task should be handled next?",
                why: "A concrete goal lets the server choose one workflow and its first safe action.",
                approval_required: false,
              }],
            }),
          },
        });
      }

      const route = workflowIntent(normalizedGoal);
      // Without the report the ordinary overview is the closest read-only answer.
      const intent = route && "id" in route && route.id === "month-overview" && !hasTool("run_accounting_report") ? { id: "company-overview" } : route;
      const lookup = !intent && ledgerReview(normalizedGoal, hasTool);
      const ranked = intent || lookup ? [] : visibleWorkflows
        .map(workflow => ({ workflow, score: scoreWorkflow(workflow, normalizedGoal) }))
        .filter(entry => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.workflow.id.localeCompare(b.workflow.id));
      const selected = intent ? ("id" in intent && visibleWorkflows.find(workflow => workflow.id === intent.id))
        : lookup ? surfaceWorkflow(lookup, enabledPrompts, hasTool, surface.toolProfile)
        : ranked[0]?.score !== ranked[1]?.score && ranked[0]?.workflow;
      if (!selected) {
        const message = explainGap(intent && ("gap" in intent ? intent.gap : intent.id), hasTool);
        const result: UnmatchedWorkflow = {
          action: "no_match", message, alternatives: [], next_actions: [],
          workflow: buildWorkflowEnvelope({
            summary: message,
            fallback_actions: [{
              kind: "answer_question", label: "Clarify the task", why: message,
              question: "Which accounting task and source should be handled first?", approval_required: false,
            }],
          }),
        };
        return toolResponse({
          action: result.action, entity: "workflow", message, raw: null, next_actions: result.next_actions,
          extra: { workflow: result.workflow, alternatives: result.alternatives, interaction_style: resolvedInteractionStyle,
            ...(risk_tolerance !== undefined ? { risk_tolerance } : {}) },
        });
      }

      const variant = intent && "variant" in intent ? intent.variant : undefined;
      const connectedLhv = variant === "lhv_mcp";
      const reviewWise = variant === "wise_mcp" || variant === "wise_drafts";
      const draftWise = variant === "wise_drafts";
      const csvReview = variant === "csv_review";
      const lightyearReview = csvReview || variant === "lightyear_review";
      const connected = selected.id === "lightyear-booking" && (variant === "lightyear_mcp" ||
        (!intent && !/ (?:csv|file|fail|offline) /.test(" " + normalizedGoal + " ")));
      const best: WorkflowGuide = reviewWise ? (draftWise ? WISE_DRAFTS : WISE_REVIEW)
        : connectedLhv ? {
          ...selected, title: "Preview a connected LHV statement",
          summary: "Verify the authorised LHV connection, IBAN and completed dates before previewing transactions.",
          when_to_use: ["LHV import without a file"], required_inputs: ["authorised LHV account", "completed statement period"],
          next_actions: [],
        } : lightyearReview ? {
          ...selected, title: "Review Lightyear activity or balances",
          summary: csvReview ? "Review only the supplied Lightyear CSV." : "Use the connected Lightyear account for a read-only check.",
          prompt_arguments: { source: csvReview ? "csv_file" : "lightyear_mcp", mode: "review" },
          when_to_use: ["read-only Lightyear activity and balances"],
          required_inputs: [csvReview ? "authorised Lightyear CSV" : "authorised Lightyear account"],
          primary_tools: [], next_actions: [], risk_policy: { default_mode: "read_only", interrupt_when: ["ambiguous account"] },
        } : connected ? { ...selected, next_actions: [] } : selected;
      return toolResponse({
        action: "recommended",
        entity: "workflow",
        id: best.id,
        message: `Recommended ${best.title}: ${best.summary}`,
        raw: best,
        next_actions: best.next_actions,
        extra: {
          interaction_style: resolvedInteractionStyle,
          ...(risk_tolerance !== undefined ? { risk_tolerance } : {}),
          recommended_workflow: compactWorkflow(best),
          risk_policy: best.risk_policy,
          alternatives: resolvedInteractionStyle === "concise" ? [] :
            ranked.slice(1, 4).map(entry => compactWorkflow(entry.workflow)),
          workflow: buildWorkflowEnvelope({
            summary: `Recommended ${best.title}: ${best.summary}`,
            recommended_step: best.next_actions[0],
            fallback_actions: connectedLhv ? [{
              kind: "review_item",
              label: "Verify the LHV account and period",
              recommendation: "Use import-camt. Match the authorised LHV connection by IBAN. Fetch through yesterday in Tallinn at the latest with get_account_statement, includeBalances: true, limit: 10000. Split ranges on hasMore. Preview each complete answer unchanged with statement_period matching its exact fetch dates. Ask for CAMT only if the connection is unavailable.",
              why: "A connected import needs a complete statement and the exact range before preview.",
              approval_required: false,
            }] : csvReview ? [{
              kind: "review_item",
              label: "Review the supplied Lightyear CSV",
              recommendation: "Use the read-only review section for the authorised local CSV. Respect offline scope and report any coverage gaps.",
              why: "A local file review needs no connection or ledger change.",
              approval_required: false,
            }] : lightyearReview ? [{
              kind: "review_item",
              label: "Review Lightyear in the connected client",
              recommendation: "Use listAccounts and the requested read-only balance or activity tools. No draft or ledger accounts needed.",
              why: "Only the requested account data is needed.",
              approval_required: false,
            }] : connected ? [{
              kind: "review_item",
              label: "Choose the Lightyear account and period",
              recommendation: "Use lightyear-booking with source=auto. For authorised connected imports read listAccounts and all listActivity pages, then pass mcp_activity to parse_lightyear_statement.",
              why: "Check coverage before asking for a missing statement.",
              approval_required: false,
            }] : reviewWise ? [{
              kind: "review_item",
              label: "Review Wise in the connected client",
              recommendation: draftWise
                ? "Use the import-wise prompt with source=wise_drafts. Verify every payment separately before preview."
                : "Use the import-wise prompt with source=wise_mcp. Verify the intended profile and report any gaps.",
              why: "Activity display amounts cannot support accounting entries.",
              approval_required: false,
            }] : [],
          }),
        },
      });
    }
  );
}
