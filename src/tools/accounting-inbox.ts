import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { takeLhvMcpTip } from "../lhv/lhv-tip.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { buildSourceUpdates } from "../source-updates.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "crypto";
import { open, opendir, realpath, stat } from "fs/promises";
import { basename, extname, resolve } from "path";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { canonicalBusinessText, toMcpJson } from "../mcp-json.js";
import { desandboxText, sandboxExternalText } from "../external-text-renderer.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import { currentToolProfile, isGuidedProfile, isProfileUnavailableBlocker, isToolVisibleForProfile, projectActionForCurrentProfile, remapGuidedBankFacade } from "../tool-profile.js";
import { parseCSV, parseCSVLine } from "../csv.js";
import { receiptInboxReviewItem } from "../receipts/presenter.js";
import { EXPECTED_STATEMENT_HEADERS, LIGHTYEAR_MAX_CSV_SIZE, REQUIRED_GAINS_HEADERS } from "../lightyear/csv.js";
import { lightyearAccountFromFileName } from "../lightyear/file-names.js";
import { uniqueActivePostingDimensions } from "../wise/preflight.js";
import { arrayAt, isRecord, numberAt, recordAt, stringArrayAt, stringAt } from "../record-utils.js";
import { batch, mutate, readOnly } from "../annotations.js";
import { getAllowedRoots, isPathWithinRoot, resolveFilePath } from "../file-validation.js";
import { logAudit } from "../audit-log.js";
import { roundMoney } from "../money.js";
import { creationGatingSignalWarning, WRONG_COMPANY_SIGNALS } from "../invoice-extraction-fallback.js";
import { signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { loadProvenBankDirection } from "../bank-transaction-journal-direction.js";
import type { AccountDimension, BankAccount, Transaction } from "../types/api.js";
import { jsonObjectInput, parseJsonObject, type ApiContext } from "./crud-tools.js";
import { DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT, DEFAULT_OWNER_PAYABLE_ACCOUNT } from "../accounting-defaults.js";
import {
  bookOwnerExpenseFromProjection,
  computeOwnerExpenseJournalProjection,
  type OwnerExpenseJournalProjection,
  type OwnerExpenseReimbursementParams,
} from "./estonian-tax.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { ExecutionPlanInput, PlanRecord } from "../plan-store.js";
import { camtContainmentIdentity, camtDuplicateStructuredCorroborators, camtMovementIdentity, storedBankReferenceLookupKey } from "../camt/duplicate-identity.js";
import { extractCamtDescriptionMetadata } from "../camt/marker-identity.js";
import { recordRetainedCamtStatements } from "../camt/statement-context.js";
import { createAccountingOperations } from "../accounting-operations.js";
import { buildOwnerExpenseVatReviewGuidance, inputVatQuestion, isAccountChoiceQuestion, ownerExpenseQuestionEffect, Q_OWNER_CAR_M1, Q_OWNER_CAR_PRIVATE_USE_EXCLUDED, type ReviewGuidance } from "../estonian-accounting-guidance.js";
import { isStrictDate } from "../strict-date.js";
import { ownerReceiptKey, ownerReceiptHold, ownerPurchaseHold, withOwnerReceiptLock } from "../receipts/owner-booking.js";
import {
  getAccountingRulesPath,
  hasAnyAutoBookingRuleActionField,
  normalizeAutoBookingRuleMatch,
  saveAutoBookingRule,
  savedRuleLosingFields,
  duplicateRuleFiles,
  ruleFileInTheWay,
  unreadableSavedRule,
  describeAccountingRuleScope,
  type AccountingRuleScope,
} from "../accounting-rules.js";

/** The rule store's field names that save_auto_booking_rule calls differently. */
const PUBLIC_RULE_ARG_NAME: Record<string, string> = {
  purchase_account_id: "purchase_accounts_id",
  liability_account_id: "liability_accounts_id",
};

/** Payload of save_auto_booking_rule. */
export interface SaveAutoBookingRulePayload extends AccountingRuleScope {
  saved: true;
  path: string;
  action: "inserted" | "updated";
  match: string;
  category?: string;
  note: string;
}
import { toolError } from "../tool-error.js";
import { projectWorkflowResponse, remapHiddenGranularTool, remapHiddenGranularWorkflowEnvelope, workflowFromAccountingInboxPayload, type WorkflowEnvelope } from "../workflow-response.js";
import { createPublicWorkflowStateDetail, WorkflowStateStoreError, type PublicWorkflowStateDetail } from "../workflow-state-store.js";
import { incompleteDayNotice, runAccountingInboxDryRunPipeline } from "./accounting-inbox-autopilot-service.js";
import {
  buildCamtReviewAcknowledgementExecuteResponse,
  buildCamtReviewAcknowledgementPrepareResponse,
  isCamtJournalReviewItem,
} from "./camt-review-acknowledgement-action.js";
import { isAcknowledgeableCamtReviewCode, isCamtAckRefusalCode } from "../camt/review-acknowledgement.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { FILE_REFERENCE_OPERATIONS, FileReferenceStoreError, type IssueFileReferenceInput } from "../file-reference-store.js";
import {
  captureFileInputSnapshot, capturePlanBoundFileInputSnapshot, FileInputSnapshotError,
  planBoundFileReference, storedSourceBindings, type FileInputSnapshot,
} from "../file-input-snapshot.js";
import { INVOICE_DOCUMENT_EXTENSIONS, MAX_INVOICE_DOCUMENT_SIZE, materializeSnapshot } from "../documents/operations.js";
import { parseDocument } from "../document-parser.js";
import { decimalShiftWarning } from "../ocr-decimal-shift.js";
import { buyerEvidenceUnreadable, pageCoverageGap } from "./document-text-hazards.js";
import { resolveOwnCompanyIdentifiers } from "./own-company-identity.js";
import { extractReceiptFieldsFromText } from "./receipt-extraction.js";
import { CAMT_MAX_FILE_SIZE, normalizeAccountIdentity } from "../camt/executor.js";
import { camtDateDay, countCamtStatements, preflightCamt053Xml } from "../camt/parser.js";
import type { CamtStatementMetadata } from "../camt/types.js";
import { groupCamtStatementFiles, type CamtStatementFingerprint } from "../camt/statement-duplicates.js";
import { coveredBy, findSupersededFiles, groupByDigest, type DigestedFile } from "../file-digest-groups.js";
import {
  buildBankDimensionCandidates,
  normalizeIban,
  pickSingleCandidateByIban,
  pickSingleCandidateByPattern,
  projectBankResolution,
  resolveBankAccountSync,
  type BankDimensionCandidate,
  noBankDimensionHint,
} from "../resolution/bank-account-resolution.js";

const MIN_AUTO_BOOKING_RULE_MATCH_LENGTH = 3;

// Plan-store domain for the NARROW server-executed owner-expense continuation.
// continue_accounting_workflow mutates ONLY through this gate: a plan handle minted
// by action='prepare_action' (owner-expense, params present) and consumed once by
// action='execute_review_action', canonicalPlanJson drift-bound to the reviewed
// booking params. No other review type gains a server-exec path.
const OWNER_EXPENSE_CONTINUATION_DOMAIN = "owner_expense_continuation";

// The review types the resolver knows how to plan an action for. Surfaced as a
// fixed list on the unsupported-review-type contract so a caller that emitted a
// foreign review_type learns which types are actionable — without ever echoing
// the (untrusted) foreign value or the caller-supplied id back into the
// unwrapped resolution.
const SUPPORTED_REVIEW_TYPES = [
  "receipt_review",
  "classification_group",
  "camt_possible_duplicate",
  "camt_journal_review",
] as const;

const RECEIPT_EXTENSIONS = new Set([".pdf", ".jpg", ".jpeg", ".png"]);
const DEFAULT_SCAN_DEPTH = 2;
const MAX_SCAN_DEPTH = 4;
export const MAX_SCANNED_FILES = 1500;
const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".turbo",
]);
const AUTO_BOOKING_CATEGORIES = [
  "saas_subscriptions",
  "bank_fees",
  "tax_payments",
  "salary_payroll",
  "owner_transfers",
  "card_purchases",
  "revenue_without_invoice",
  "unknown",
] as const;

interface InboxFileCandidate {
  path: string;
  name: string;
  modified_at: string;
  size_bytes: number;
  detected_iban?: string;
  incomplete_day?: CamtStatementMetadata["incomplete_day"];
  /** CAMT only: "analyzed" (hashed, statement read), "hash_only" (hashed, the
   * statement period/account could not be analyzed), "not_analyzed". */
  analysis?: "analyzed" | "hash_only" | "not_analyzed" | "not_a_statement";
  sha256?: string;
  /** CAMT only: a byte-identical copy of camt_files[duplicate_of], or a statement
   * whose every movement is in camt_files[superseded_by] (same account, period
   * inside it); no steps either way. */
  coverage?: "duplicate" | "superseded";
  duplicate_of?: number;
  stands_in_for?: number[];
  superseded_by?: number;
  /** Set on a kept statement: the indices of the statements it supersedes. */
  covers?: number[];
  statement?: { from: string; to: string; currency: string };
  overlaps_with?: Array<{ index: number; from: string; to: string }>;
}

interface CamtOverlapSummary {
  analyzed: number;
  duplicate_count: number;
  overlap_pair_count: number;
  /** Present when > 0: statements fully contained in another one (no steps). */
  superseded_count?: number;
  budget_exceeded?: true;
}

/** Bounds the inbox CAMT hash/parse pass (actual bytes read). */
const CAMT_ANALYSIS_BUDGET = Object.freeze({ maxFiles: 40, maxBytes: 32 * 1024 * 1024 });
/** Same bound for hashing detected Lightyear CSVs; over it, no copy is recognised. */
const LIGHTYEAR_ANALYSIS_BUDGET = CAMT_ANALYSIS_BUDGET;

interface ReceiptFolderCandidate {
  path: string;
  receipt_file_count: number;
  sample_files: string[];
  last_modified_at?: string;
}

export interface RecommendedStep {
  step: number;
  tool: string;
  purpose: string;
  recommended: boolean;
  suggested_args: Record<string, unknown>;
  missing_inputs: string[];
  reason: string;
}

interface InboxQuestion {
  id: string;
  question: string;
  recommendation: string;
  candidates?: BankDimensionCandidate[];
}

interface ScannedFileInfo {
  path: string;
  name: string;
  extension: string;
  modified_at: string;
  size_bytes: number;
}

interface PreparedInboxData {
  workspacePath: string;
  scan: {
    max_depth: number;
    scanned_directories: number;
    scanned_candidate_files: number;
    inspected_entries: number;
    entry_limit: number;
    truncated: boolean;
    continuation_guidance?: string;
  };
  camtFiles: InboxFileCandidate[];
  camtOverlap: CamtOverlapSummary;
  /** Kept CAMT files that stand in for byte-identical copies: path -> SHA-256.
   * Their step file references are bound to these bytes. */
  camtDigestBindings: Map<string, string>;
  wiseFiles: InboxFileCandidate[];
  lightyearFiles: LightyearFileCandidate[];
  /** True when the Lightyear files were too many/large to hash: no copy is recognised. */
  lightyearAnalysisBudgetExceeded: boolean;
  receiptFolders: ReceiptFolderCandidate[];
  defaults: ReturnType<typeof buildBankDefaults>;
  steps: RecommendedStep[];
  questions: InboxQuestion[];
  liveApiDefaultsAvailable: boolean;
}

interface ReviewResolutionResult {
  review_type: "receipt_review" | "classification_group" | "camt_possible_duplicate" | "camt_journal_review" | "unknown";
  status: "ready_for_action" | "needs_answers" | "unsupported_review_type";
  recommendation: string;
  compliance_basis: string[];
  unresolved_questions: string[];
  policy_hint?: string;
  suggested_workflow?: string;
  suggested_tools?: string[];
  next_step_summary: string;
  error?: string;
  supported_review_types?: string[];
}

interface ReviewActionPreparationResult {
  status: "needs_answers" | "ready_for_approval" | "no_direct_action";
  recommendation: string;
  unresolved_questions: string[];
  proposed_action?: {
    type: "tool_call" | "rule_save";
    tool: string;
    args: Record<string, unknown>;
    approval_required: boolean;
  };
  suggested_workflow?: string;
  suggested_tools?: string[];
  next_step_summary: string;
}

function dateIso(value: Date): string {
  return value.toISOString();
}

function extractFirstIban(text: string): string | undefined {
  const match = text.match(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/);
  return normalizeIban(match?.[0]);
}

function isSetupModeApiError(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "mode" in error &&
    (error as { mode?: unknown }).mode === "setup";
}

async function validateWorkspacePath(workspacePath?: string): Promise<string> {
  const resolved = workspacePath ? resolveFilePath(workspacePath) : resolve(process.cwd());
  const real = await realpath(resolved);
  const info = await stat(real);
  if (!info.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${real}`);
  }

  const roots = getAllowedRoots();
  if (!roots.some(root => isPathWithinRoot(real, root))) {
    throw new Error(
      `Workspace path outside allowed directories. Allowed roots: ${roots.join(", ")}. ` +
      "Set EARVELDAJA_ALLOWED_PATHS to override.",
    );
  }

  return real;
}

async function readFileSnippet(filePath: string, maxBytes = 4096): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

interface WorkspaceScanResult {
  files: ScannedFileInfo[];
  scanned_directories: number;
  inspected_entries: number;
  entry_limit: number;
  truncated: boolean;
  continuation_guidance?: string;
}

export async function scanWorkspaceFiles(
  root: string,
  maxDepth: number,
  // Test seam: production callers always use the default budget.
  entryLimit: number = MAX_SCANNED_FILES,
): Promise<WorkspaceScanResult> {
  const files: ScannedFileInfo[] = [];
  let scannedDirectories = 0;
  let inspectedEntries = 0;
  let truncated = false;

  async function walk(current: string, depth: number): Promise<void> {
    if (truncated || inspectedEntries >= entryLimit) {
      truncated = true;
      return;
    }
    scannedDirectories += 1;

    // Stream the directory with opendir (lazy, buffered reads) instead of
    // readdir, which would materialize — and, with an added sort, O(n log n)
    // process — the ENTIRE directory before the budget could stop it. Streaming
    // lets a pathologically large directory be abandoned after ~the budget is
    // reached without reading the rest, which is the point of the cap. Entries
    // therefore arrive in filesystem order (no total sort is possible while
    // streaming), so which entries are inspected before truncation is not
    // ordered — acceptable: the finding is about bounding traversal, not
    // selecting a deterministic prefix. The async iterator closes the dir handle
    // on normal completion and on the early `return` below.
    const dir = await opendir(current);
    for await (const entry of dir) {
      // Count EVERY traversed entry against the budget — not only matching
      // candidate files. Otherwise a workspace full of non-matching files never
      // consumes the cap and traversal cost is unbounded.
      if (inspectedEntries >= entryLimit) {
        truncated = true;
        return;
      }
      inspectedEntries += 1;

      const entryPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (IGNORED_DIRECTORY_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(entryPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      const extension = extname(entry.name).toLowerCase();
      if (![".xml", ".csv", ...RECEIPT_EXTENSIONS].includes(extension)) continue;

      const info = await stat(entryPath);
      files.push({
        path: entryPath,
        name: basename(entryPath),
        extension,
        modified_at: dateIso(info.mtime),
        size_bytes: info.size,
      });
    }
  }

  await walk(root, 0);
  return {
    files,
    scanned_directories: scannedDirectories,
    inspected_entries: inspectedEntries,
    entry_limit: entryLimit,
    truncated,
    ...(truncated
      ? { continuation_guidance: "Re-run accounting_inbox with a narrower workspace_path." }
      : {}),
  };
}

function looksLikeCamtFileName(name: string): boolean {
  return /(camt|statement|konto|väljavõte|valjavote)/i.test(name);
}

async function detectCamtFiles(files: ScannedFileInfo[]): Promise<InboxFileCandidate[]> {
  const candidates: InboxFileCandidate[] = [];
  for (const file of files.filter(candidate => candidate.extension === ".xml")) {
    const snippet = await readFileSnippet(file.path);
    const nameLooksRight = looksLikeCamtFileName(file.name);
    if (
      nameLooksRight ||
      /BkToCstmrStmt|urn:iso:std:iso:20022:tech:xsd:camt\.053|<Document/i.test(snippet)
    ) {
      candidates.push({
        path: file.path,
        name: file.name,
        modified_at: file.modified_at,
        size_bytes: file.size_bytes,
        detected_iban: extractFirstIban(snippet),
      });
    }
  }
  return candidates.sort((a, b) => b.modified_at.localeCompare(a.modified_at));
}

/**
 * Hash every detected CAMT file (the import's own bounded reader) and group
 * byte-identical copies; statements of the same account and currency whose
 * periods intersect are reported as overlapping (information only). Bounded by
 * `budget` on the bytes actually read: when exceeded, no file is deduplicated.
 * Returns annotated copies of `camtFiles` (same order).
 */
export async function analyzeInboxCamtFiles(
  camtFiles: InboxFileCandidate[],
  runtimeSafetyContext: RuntimeSafetyContext,
  // Test seam: production callers always use the default budget.
  budget: { maxFiles: number; maxBytes: number } = CAMT_ANALYSIS_BUDGET,
): Promise<{ files: InboxFileCandidate[]; summary: CamtOverlapSummary; bindings: Map<string, string> }> {
  // The analyzed files by camt_files index: the fingerprint, and the statement
  // when its account and period could be read.
  const analyzed = new Map<number, {
    fingerprint: CamtStatementFingerprint;
    incompleteDay?: CamtStatementMetadata["incomplete_day"];
    statement?: { from: string; to: string; currency: string };
    notAStatement?: boolean;
    /** Movement identities of an analyzed statement (multiset). */
    identities?: string[];
    /** camtMovementIdentity of each movement: the acknowledgement identity (B3b). */
    acknowledgementIdentities?: string[];
  }>();
  let bytesRead = 0;
  let budgetExceeded = camtFiles.length > budget.maxFiles;
  for (const [index, file] of camtFiles.entries()) {
    if (budgetExceeded) break;
    if (bytesRead + file.size_bytes > budget.maxBytes) {
      budgetExceeded = true;
      break;
    }
    let snapshot: FileInputSnapshot;
    try {
      snapshot = await captureFileInputSnapshot({ file_path: file.path }, {
        runtimeSafetyContext,
        operation: FILE_REFERENCE_OPERATIONS.camt,
        allowedExtensions: [".xml"],
        maxSize: CAMT_MAX_FILE_SIZE,
      });
    } catch {
      continue; // not_analyzed; the file stays recommended
    }
    // A file that grew after the scan's stat counts with its real size.
    bytesRead += snapshot.identity.size_bytes;
    if (bytesRead > budget.maxBytes) {
      budgetExceeded = true;
      break;
    }
    let accountKey: string | undefined;
    let incompleteDay: CamtStatementMetadata["incomplete_day"];
    let period: { from: string; to: string } | undefined;
    let statement: { from: string; to: string; currency: string } | undefined;
    let identities: string[] | undefined;
    let acknowledgementIdentities: string[] | undefined;
    let notAStatement = false;
    try {
      const preflight = preflightCamt053Xml(snapshot.text());
      if (preflight.ok) {
        const { statement_metadata: metadata, entries } = preflight.value;
        incompleteDay = metadata.incomplete_day;
        const identity = normalizeAccountIdentity(metadata.iban);
        const currency = metadata.currency ?? "EUR";
        const entryDates = entries.map(entry => entry.date).sort();
        const from = metadata.period.from !== undefined ? camtDateDay(metadata.period.from) : entryDates[0];
        const to = metadata.period.to !== undefined ? camtDateDay(metadata.period.to) : entryDates[entryDates.length - 1];
        if (identity !== undefined && from !== undefined && to !== undefined && from <= to) {
          accountKey = `${identity}:${currency}`;
          period = { from, to };
          statement = { from, to, currency };
          identities = entries.map(camtContainmentIdentity);
          acknowledgementIdentities = entries.map(camtMovementIdentity);
        }
      }
    } catch {
      // Structural parse failure: overlap is not analyzed; bytes still dedupe.
      // Only an XML with no <Stmt> at all is "not a statement"; every other
      // failure keeps its import steps.
      notAStatement = countCamtStatements(snapshot.text()) === 0;
    }
    analyzed.set(index, {
      fingerprint: {
        index,
        path: file.path,
        modifiedAt: file.modified_at,
        digest: snapshot.identity.digest_sha256,
        ...(accountKey !== undefined ? { accountKey } : {}),
        ...(period !== undefined ? { period } : {}),
      },
      ...(statement !== undefined ? { statement } : {}),
      ...(incompleteDay ? { incompleteDay } : {}),
      ...(notAStatement ? { notAStatement } : {}),
      ...(identities !== undefined ? { identities } : {}),
      ...(acknowledgementIdentities !== undefined ? { acknowledgementIdentities } : {}),
    });
  }

  if (budgetExceeded) {
    return {
      files: camtFiles.map(file => ({ ...file, analysis: "not_analyzed" as const })),
      summary: { analyzed: 0, duplicate_count: 0, overlap_pair_count: 0, budget_exceeded: true },
      bindings: new Map(),
    };
  }

  const grouped = new Map(groupCamtStatementFiles([...analyzed.values()].map(entry => entry.fingerprint)).map(info => [info.index, info]));
  // A statement whose every movement is in another kept statement of the same
  // account and a containing period is superseded by it (byte copies excluded).
  const statements = [...analyzed.values()].flatMap(entry => {
    const { fingerprint } = entry;
    if (grouped.get(fingerprint.index)!.duplicate_of !== undefined) return [];
    if (entry.identities === undefined || fingerprint.accountKey === undefined || fingerprint.period === undefined) return [];
    return [{ ...fingerprint, scopeKey: fingerprint.accountKey, period: fingerprint.period,
      identities: entry.identities, partialDay: entry.incompleteDay?.date,
      creationDay: entry.incompleteDay?.reason === "early_creation"
        ? entry.incompleteDay.incomplete_from ?? entry.incompleteDay.date : undefined }];
  });
  // A partial export can never displace a final statement. Resolve final
  // statements first, then consider partials from the latest day backwards.
  // Only a retained file can cover another, so every link is direct.
  const complete = statements.filter(file => !file.partialDay);
  const superseded = findSupersededFiles(complete);
  const retained = complete.filter(file => !superseded.has(file.index)).sort((a, b) => a.path.localeCompare(b.path));
  const partials = statements.filter(file => file.partialDay)
    .sort((a, b) => b.partialDay!.localeCompare(a.partialDay!) || a.path.localeCompare(b.path));
  for (const file of partials) {
    const cover = file.identities.length > 0 && retained.find(other =>
      other.scopeKey === file.scopeKey && other.period.from <= file.period.from && other.period.to >= file.period.to &&
      other.period.to >= file.partialDay! && (!other.partialDay || (other.creationDay !== undefined && other.creationDay > file.partialDay!)) &&
      coveredBy(file.identities, other.identities));
    if (cover) superseded.set(file.index, cover.index);
    else retained.push(file);
  }
  // B3b: the statements kept for import, so a journal-review acknowledgement
  // applies only to a movement that occurs once across all of them.
  recordRetainedCamtStatements(
    [...analyzed.values()].map(entry => entry.fingerprint.digest),
    new Map([...analyzed.values()].flatMap(entry => entry.acknowledgementIdentities !== undefined &&
      grouped.get(entry.fingerprint.index)!.duplicate_of === undefined && !superseded.has(entry.fingerprint.index)
      ? [[entry.fingerprint.digest, entry.acknowledgementIdentities] as const]
      : [])),
  );
  const covers = new Map<number, number[]>();
  for (const [index, cover] of [...superseded.entries()].sort(([left], [right]) => left - right)) {
    const list = covers.get(cover);
    if (list) list.push(index);
    else covers.set(cover, [index]);
  }
  const bindings = new Map<string, string>();
  let overlapPairs = 0;
  const files = camtFiles.map((file, index): InboxFileCandidate => {
    const entry = analyzed.get(index);
    if (entry === undefined) return { ...file, analysis: "not_analyzed" };
    const sha256 = entry.fingerprint.digest;
    const info = grouped.get(index)!;
    const statement = entry.statement;
    const supersededBy = superseded.get(index);
    const covered = covers.get(index);
    // A changed or removed kept file re-opens its copies and the statements it supersedes.
    if (info.stands_in_for !== undefined || covered !== undefined) bindings.set(file.path, sha256);
    // Each overlapping pair is listed on both files: count it on the first.
    overlapPairs += info.overlaps_with?.filter(other => other.index > index).length ?? 0;
    return {
      ...file,
      analysis: statement !== undefined ? "analyzed" : entry.notAStatement ? "not_a_statement" : "hash_only",
      sha256,
      ...(info.duplicate_of !== undefined ? { coverage: "duplicate" as const, duplicate_of: info.duplicate_of } : {}),
      ...(supersededBy !== undefined ? { coverage: "superseded" as const, superseded_by: supersededBy } : {}),
      ...(info.stands_in_for !== undefined ? { stands_in_for: info.stands_in_for } : {}),
      ...(covered !== undefined ? { covers: covered } : {}),
      ...(statement !== undefined && info.duplicate_of === undefined ? { statement } : {}),
      ...(entry.incompleteDay ? { incomplete_day: entry.incompleteDay } : {}),
      ...(info.overlaps_with !== undefined ? { overlaps_with: info.overlaps_with } : {}),
    };
  });
  return {
    files,
    summary: {
      analyzed: analyzed.size,
      duplicate_count: files.filter(file => file.duplicate_of !== undefined).length,
      overlap_pair_count: overlapPairs,
      ...(superseded.size > 0 ? { superseded_count: superseded.size } : {}),
    },
    bindings,
  };
}

async function detectWiseCsvFiles(files: ScannedFileInfo[]): Promise<InboxFileCandidate[]> {
  const candidates: InboxFileCandidate[] = [];
  for (const file of files.filter(candidate => candidate.extension === ".csv")) {
    const lowerName = file.name.toLowerCase();
    if (lowerName === "transaction-history.csv" || lowerName.includes("wise")) {
      candidates.push({
        path: file.path,
        name: file.name,
        modified_at: file.modified_at,
        size_bytes: file.size_bytes,
      });
      continue;
    }

    const snippet = await readFileSnippet(file.path, 2048);
    if (
      snippet.includes("Source amount (after fees)") &&
      snippet.includes("Target amount (after fees)") &&
      snippet.includes("Exchange rate")
    ) {
      candidates.push({
        path: file.path,
        name: file.name,
        modified_at: file.modified_at,
        size_bytes: file.size_bytes,
      });
    }
  }
  return candidates.sort((a, b) => b.modified_at.localeCompare(a.modified_at));
}

interface LightyearFileCandidate {
  kind: "account_statement" | "capital_gains";
  name: string;
  path: string;
  modified_at: string;
  size_bytes: number;
  /** Set on a byte-identical copy (same kind) of lightyear_files[duplicate_of]. */
  duplicate_of?: number;
  /** Set on a kept file: the lightyear_files indices of its byte-identical copies. */
  stands_in_for?: number[];
  /** Account statement whose every row is in lightyear_files[superseded_by]. */
  superseded_by?: number;
  /** Set on a kept account statement: the indices of the statements it supersedes. */
  covers?: number[];
  /**
   * Private: the analysed digest of a kept file that stands in for copies or
   * covers superseded statements. Its file_ref is bound to these bytes, so a
   * changed kept file cannot hide rows of the files it replaced (like CAMT).
   */
  bound_sha256?: string;
}

/** A detected Lightyear export as accounting_inbox reports it under detected_inputs.lightyear_files. */
export type InboxLightyearFilePayload = {
  kind: LightyearFileCandidate["kind"];
  display_path: string;
  display_name: string;
  /** Absent on a copy (`coverage: "duplicate"`), on a superseded statement and when the Lightyear tools are not visible. */
  file_ref?: string;
  coverage?: "duplicate" | "superseded";
  duplicate_of?: number;
  stands_in_for?: number[];
  superseded_by?: number;
  covers?: number[];
  modified_at: string;
  size_bytes: number;
};

/**
 * Hash the detected Lightyear CSVs (the Lightyear tools' own bounded reader)
 * and mark byte-identical copies of the same kind, so only the kept file gets a
 * file_ref. Bounded like the CAMT analysis: over budget, nothing is marked.
 */
async function analyzeInboxLightyearFiles(
  lightyearFiles: LightyearFileCandidate[],
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<{ files: LightyearFileCandidate[]; budgetExceeded: boolean }> {
  const budget = LIGHTYEAR_ANALYSIS_BUDGET;
  if (lightyearFiles.length > budget.maxFiles) return { files: lightyearFiles, budgetExceeded: true };
  const digested: DigestedFile[] = [];
  const sha256ByIndex = new Map<number, string>();
  // Account-statement rows as canonical JSON of the statement columns (a multiset).
  const rowIdentities = new Map<number, string[]>();
  const accountByIndex = new Map<number, string>();
  let bytesRead = 0;
  for (const [index, file] of lightyearFiles.entries()) {
    if (bytesRead + file.size_bytes > budget.maxBytes) return { files: lightyearFiles, budgetExceeded: true };
    let snapshot: FileInputSnapshot;
    try {
      snapshot = await captureFileInputSnapshot({ file_path: file.path }, {
        runtimeSafetyContext,
        operation: file.kind === "account_statement"
          ? FILE_REFERENCE_OPERATIONS.lightyearStatement
          : FILE_REFERENCE_OPERATIONS.lightyearGains,
        allowedExtensions: [".csv"],
        maxSize: LIGHTYEAR_MAX_CSV_SIZE,
      });
    } catch {
      continue; // not hashed; the file keeps its file_ref
    }
    bytesRead += snapshot.identity.size_bytes;
    if (bytesRead > budget.maxBytes) return { files: lightyearFiles, budgetExceeded: true };
    sha256ByIndex.set(index, snapshot.identity.digest_sha256);
    // A statement belongs to one Lightyear account (its own USD pool): copies and
    // supersession only within the account its file name proves; unknown keeps the file.
    const account = file.kind === "account_statement" ? lightyearAccountFromFileName(file.path) : "";
    if (account === null) continue;
    // Copies are only ever of the same kind (and statement account).
    digested.push({ index, path: file.path, modifiedAt: file.modified_at, digest: `${file.kind}:${account}:${snapshot.identity.digest_sha256}` });
    if (file.kind === "account_statement") {
      accountByIndex.set(index, account);
      let parsed: string[][];
      try {
        parsed = parseCSV(snapshot.text().replace(/^\uFEFF/, ""));
      } catch {
        continue; // malformed CSV: never supersedes or is superseded; its import reports the error
      }
      const rows = parsed.slice(1)
        .map(row => row.slice(0, EXPECTED_STATEMENT_HEADERS.length).map(cell => cell.trim()))
        .filter(row => row.some(cell => cell !== ""));
      rowIdentities.set(index, rows.map(row => JSON.stringify(row)));
    }
  }
  const grouped = new Map(groupByDigest(digested).map(info => [info.index, info]));
  // An account statement whose every row is in another kept statement of the
  // same proven Lightyear account is superseded by it (byte copies excluded).
  const superseded = findSupersededFiles(digested.flatMap(file => {
    const identities = rowIdentities.get(file.index);
    if (identities === undefined || grouped.get(file.index)?.duplicate_of !== undefined) return [];
    return [{ ...file, scopeKey: `account_statement:${accountByIndex.get(file.index)!}`, identities }];
  }));
  return {
    files: lightyearFiles.map((file, index) => {
      const info = grouped.get(index);
      const covered = [...superseded.entries()].filter(([, cover]) => cover === index).map(([covered]) => covered).sort((left, right) => left - right);
      return {
        ...file,
        ...(info?.duplicate_of !== undefined ? { duplicate_of: info.duplicate_of } : {}),
        ...(info?.stands_in_for !== undefined ? { stands_in_for: info.stands_in_for } : {}),
        ...(superseded.has(index) ? { superseded_by: superseded.get(index)! } : {}),
        ...(covered.length > 0 ? { covers: covered } : {}),
        ...(info?.stands_in_for !== undefined || covered.length > 0 ? { bound_sha256: sha256ByIndex.get(index)! } : {}),
      };
    }),
    budgetExceeded: false,
  };
}

/**
 * Lightyear CSV exports, recognised by the header row the Lightyear parsers
 * themselves require (not by file name). Files already taken as Wise CSVs are
 * never reported again. Report-only: no inbox steps are built from them.
 */
async function detectLightyearCsvFiles(
  files: ScannedFileInfo[],
  wiseFiles: InboxFileCandidate[],
): Promise<LightyearFileCandidate[]> {
  const wisePaths = new Set(wiseFiles.map(file => file.path));
  const candidates: LightyearFileCandidate[] = [];
  for (const file of files.filter(candidate => candidate.extension === ".csv" && !wisePaths.has(candidate.path))) {
    // Only the header line: the 2 KiB snippet can end inside a quoted field.
    const headerLine = (await readFileSnippet(file.path, 2048)).replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
    let firstRow: string[];
    try {
      firstRow = parseCSVLine(headerLine).map(header => header.trim());
    } catch {
      continue; // not a recognisable Lightyear header
    }
    const kind = EXPECTED_STATEMENT_HEADERS.every((header, index) => firstRow[index] === header)
      ? "account_statement" as const
      : REQUIRED_GAINS_HEADERS.every(header => firstRow.includes(header))
        ? "capital_gains" as const
        : undefined;
    if (kind === undefined) continue;
    candidates.push({ kind, name: file.name, path: file.path, modified_at: file.modified_at, size_bytes: file.size_bytes });
  }
  return candidates.sort((a, b) => b.modified_at.localeCompare(a.modified_at));
}

/** The Lightyear tools are registered AND visible on this session's surface. */
function lightyearToolsVisible(exposure: ToolExposureConfig): boolean {
  const profile = currentToolProfile();
  return exposure.enableLightyear &&
    isToolVisibleForProfile("parse_lightyear_statement", profile) &&
    isToolVisibleForProfile("book_lightyear_trades", profile);
}

interface InboxReferenceContext {
  fileReferenceStore: { issue(input: IssueFileReferenceInput): string | undefined };
}

/** Per response so a full store never hides the scan or fails a later request. */
function inboxReferences(context: RuntimeSafetyContext) {
  let full = false;
  return {
    fileReferenceStore: {
      issue(input: IssueFileReferenceInput) {
        try {
          return context.fileReferenceStore.issue(input, { refreshNearExpiry: true });
        } catch (error) {
          if (!(error instanceof FileReferenceStoreError && error.code === "file_reference_capacity_exceeded")) throw error;
          full = true;
          return undefined;
        }
      },
    },
    note(): { file_references_note?: string } {
      return full ? { file_references_note: "File reference capacity reached. Some files have no reference. Wait up to ten minutes and rescan before acting on them." } : {};
    },
  };
}

function publicLightyearFile(
  file: LightyearFileCandidate,
  runtimeSafetyContext: InboxReferenceContext,
  toolsVisible: boolean,
): InboxLightyearFilePayload {
  return {
    kind: file.kind,
    display_path: sandboxExternalText(file.path),
    display_name: sandboxExternalText(file.name),
    // A byte-identical copy or a superseded statement gets no file_ref: the kept file stands in for it.
    ...(toolsVisible && file.duplicate_of === undefined && file.superseded_by === undefined
      ? {
          file_ref: runtimeSafetyContext.fileReferenceStore.issue({
            canonicalPath: file.path,
            kind: "file",
            operation: file.kind === "account_statement"
              ? FILE_REFERENCE_OPERATIONS.lightyearStatement
              : FILE_REFERENCE_OPERATIONS.lightyearGains,
            ...(file.bound_sha256 !== undefined ? { expectedSha256: file.bound_sha256 } : {}),
          }),
        }
      : {}),
    ...(file.duplicate_of !== undefined ? { coverage: "duplicate" as const, duplicate_of: file.duplicate_of } : {}),
    ...(file.superseded_by !== undefined ? { coverage: "superseded" as const, superseded_by: file.superseded_by } : {}),
    ...(file.stands_in_for !== undefined ? { stands_in_for: file.stands_in_for } : {}),
    ...(file.covers !== undefined ? { covers: file.covers } : {}),
    modified_at: file.modified_at,
    size_bytes: file.size_bytes,
  };
}

function detectReceiptFolders(files: ScannedFileInfo[]): ReceiptFolderCandidate[] {
  const folders = new Map<string, ReceiptFolderCandidate>();
  for (const file of files) {
    if (!RECEIPT_EXTENSIONS.has(file.extension)) continue;
    const folderPath = resolve(file.path, "..");
    const existing = folders.get(folderPath);
    if (existing) {
      existing.receipt_file_count += 1;
      if (existing.sample_files.length < 5) existing.sample_files.push(file.name);
      if (!existing.last_modified_at || file.modified_at > existing.last_modified_at) {
        existing.last_modified_at = file.modified_at;
      }
    } else {
      folders.set(folderPath, {
        path: folderPath,
        receipt_file_count: 1,
        sample_files: [file.name],
        last_modified_at: file.modified_at,
      });
    }
  }

  return [...folders.values()]
    .sort((a, b) =>
      b.receipt_file_count - a.receipt_file_count ||
      (b.last_modified_at ?? "").localeCompare(a.last_modified_at ?? "")
    );
}

function buildBankDefaults(
  bankAccounts: BankAccount[],
  accountDimensions: AccountDimension[],
  overrides: {
    bank_account_dimension_id?: number;
    wise_account_dimension_id?: number;
    wise_inter_account_dimension_id?: number;
    receipt_matching_dimension_id?: number;
  },
) {
  const candidates = buildBankDimensionCandidates(bankAccounts, accountDimensions);
  const wiseCandidate = overrides.wise_account_dimension_id !== undefined
    ? candidates.find(candidate => candidate.accounts_dimensions_id === overrides.wise_account_dimension_id)
    : pickSingleCandidateByPattern(candidates, /\bwise\b/i);

  const localBankCandidates = candidates.filter(candidate => candidate.accounts_dimensions_id !== wiseCandidate?.accounts_dimensions_id);

  // The bank-level default = override → unique-local-bank-by-count (rungs 1/4 of
  // the shared resolver; the inbox supplies no statement IBAN or saved-default
  // port, so rungs 2/3 stay dark). The adapter
  // projects the three-way result back to today's `number | undefined`
  // (resolved → value; ambiguous | not_found → undefined → question), so the
  // emitted default is byte-identical to the former `override ?? uniqueLocalBank`.
  const suggestedBankDimensionId = projectBankResolution(resolveBankAccountSync({
    candidates: localBankCandidates,
    override: overrides.bank_account_dimension_id,
  }));
  const suggestedReceiptDimensionId = overrides.receipt_matching_dimension_id ?? suggestedBankDimensionId;
  const feeDimensions = accountDimensions.filter(dimension =>
    dimension.accounts_id === DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT &&
    !dimension.is_deleted &&
    dimension.id !== undefined
  );
  const suggestedWiseFeeDimensionId = feeDimensions.length === 1 ? feeDimensions[0]!.id : undefined;
  // Wise transfer counterpart: a valid override (one of the other bank
  // accounts) or the single other bank account; otherwise undefined and the
  // inbox asks. A non-candidate override is ignored so the question stays.
  // Only bank accounts the Wise import can book against count: those with
  // exactly one active posting dimension (its configured bank dimensions).
  const postingDimensions = uniqueActivePostingDimensions(accountDimensions);
  const interCandidates = localBankCandidates.filter(candidate => postingDimensions.has(candidate.accounts_dimensions_id));
  const interOverride = overrides.wise_inter_account_dimension_id;
  const suggestedWiseInterAccountDimensionId = projectBankResolution(resolveBankAccountSync({
    candidates: interCandidates,
    override: interOverride !== undefined &&
      interCandidates.some(candidate => candidate.accounts_dimensions_id === interOverride)
      ? interOverride
      : undefined,
  }));

  return {
    candidates,
    local_bank_candidates: localBankCandidates,
    wise_inter_account_candidates: interCandidates,
    wise_candidate: wiseCandidate,
    suggested_bank_dimension_id: suggestedBankDimensionId,
    suggested_receipt_dimension_id: suggestedReceiptDimensionId,
    suggested_wise_dimension_id: wiseCandidate?.accounts_dimensions_id,
    suggested_wise_fee_dimension_id: suggestedWiseFeeDimensionId,
    suggested_wise_inter_account_dimension_id: suggestedWiseInterAccountDimensionId,
    bank_dimension_from_override: overrides.bank_account_dimension_id !== undefined,
  };
}

function resolveSuggestedCamtDimensionId(
  file: InboxFileCandidate,
  defaults: ReturnType<typeof buildBankDefaults>,
): number | undefined {
  // Per-CAMT order: unique statement IBAN → explicit default (override) →
  // unique-local-bank-by-count (the last two through the shared resolver).
  // A statement whose IBAN names exactly one local bank account goes to that
  // account even when a default dimension was given: the default is for
  // statements (and receipts) that do not name their account. Importing it
  // under the default would only fail the import's own IBAN check.
  const ibanMatch = pickSingleCandidateByIban(defaults.local_bank_candidates, file.detected_iban);
  if (ibanMatch) return ibanMatch.accounts_dimensions_id;
  return projectBankResolution(resolveBankAccountSync({
    candidates: defaults.local_bank_candidates,
    override: defaults.bank_dimension_from_override ? defaults.suggested_bank_dimension_id : undefined,
    statementIban: file.detected_iban,
  }));
}

function buildCamtImportReason(
  file: InboxFileCandidate,
  dimensionId: number | undefined,
  defaults: ReturnType<typeof buildBankDefaults>,
): string {
  if (dimensionId === undefined) {
    return "A bank account dimension is still needed before the statement can be imported safely.";
  }

  const ibanMatch = pickSingleCandidateByIban(defaults.local_bank_candidates, file.detected_iban);
  if (ibanMatch) {
    const overridden = defaults.bank_dimension_from_override && defaults.suggested_bank_dimension_id !== dimensionId
      ? ` (the default bank dimension ${defaults.suggested_bank_dimension_id} applies only to statements that do not name their account)`
      : "";
    return `Matched CAMT statement IBAN ${file.detected_iban} to ${ibanMatch.label} (${dimensionId})${overridden}. Run dry first, then ask for approval before execute=true.`;
  }

  if (defaults.bank_dimension_from_override) {
    return `Using the explicit bank dimension override ${dimensionId}. Run dry first, then ask for approval before execute=true.`;
  }

  return `Recommended default bank dimension: ${dimensionId}. Run dry first, then ask for approval before execute=true.`;
}

function buildMissingDimensionQuestion(
  id: string,
  question: string,
  candidates: BankDimensionCandidate[],
): InboxQuestion {
  const topCandidates = candidates.slice(0, 3);
  const recommendation = topCandidates.length === 0
    ? `No clear default was found. ${noBankDimensionHint()}`
    : `Recommended default: ${topCandidates[0]!.label} (${topCandidates[0]!.accounts_dimensions_id}).`;
  return {
    id,
    question,
    recommendation,
    candidates: topCandidates.length > 0 ? topCandidates : undefined,
  };
}

export function buildRecommendedSteps(params: {
  camtFiles: InboxFileCandidate[];
  wiseFiles: InboxFileCandidate[];
  receiptFolders: ReceiptFolderCandidate[];
  defaults: ReturnType<typeof buildBankDefaults>;
}): { steps: RecommendedStep[]; questions: InboxQuestion[] } {
  const { camtFiles, wiseFiles, receiptFolders, defaults } = params;
  const steps: RecommendedStep[] = [];
  const questions: InboxQuestion[] = [];
  let stepNumber = 1;

  // A byte-identical copy of another detected statement gets no steps (never a
  // recommended:false step, which the dry-run autopilot would treat as a
  // skipped prerequisite and defer classification on).
  // The same holds for a statement superseded by a larger one.
  const steppedCamtFiles = camtFiles.filter(file =>
    file.duplicate_of === undefined && file.superseded_by === undefined && file.analysis !== "not_a_statement");
  for (const file of steppedCamtFiles) {
    const standInNote = (file.stands_in_for !== undefined
      ? ` This file stands in for byte-identical file(s) at camt_files index ${file.stands_in_for.join(", ")}; if it was changed or removed, re-run accounting_inbox so the duplicates are reconsidered.`
      : "") + (file.covers !== undefined
      ? ` This statement contains every movement of the statement(s) at camt_files index ${file.covers.join(", ")}, which are left out; if it was changed or removed, re-run accounting_inbox so they are reconsidered.`
      : "");
    steps.push({
      step: stepNumber++,
      tool: "parse_camt053",
      purpose: "Preview the bank statement safely before importing anything.",
      recommended: true,
      suggested_args: { file_path: file.path },
      missing_inputs: [],
      reason: `Detected CAMT statement ${file.name}. Start with a read-only parse so the user sees what will be imported.${standInNote}${file.incomplete_day ? " " + file.incomplete_day.message : ""}`,
    });

    const dimensionId = resolveSuggestedCamtDimensionId(file, defaults);
    const missingInputs = dimensionId === undefined ? ["accounts_dimensions_id"] : [];
    steps.push({
      step: stepNumber++,
      tool: "import_camt053",
      purpose: "Dry-run import of the statement after preview.",
      recommended: dimensionId !== undefined,
      suggested_args: {
        file_path: file.path,
        ...(dimensionId !== undefined ? { accounts_dimensions_id: dimensionId } : {}),
        execute: false,
      },
      missing_inputs: missingInputs,
      reason: `${buildCamtImportReason(file, dimensionId, defaults)}${standInNote}${file.incomplete_day ? " " + file.incomplete_day.message : ""}`,
    });
  }

  if (steppedCamtFiles.some(file => resolveSuggestedCamtDimensionId(file, defaults) === undefined)) {
    questions.push(buildMissingDimensionQuestion(
      "camt_accounts_dimensions_id",
      "Which bank account dimension should be used for the detected CAMT statement(s)?",
      defaults.local_bank_candidates,
    ));
  }

  for (const file of wiseFiles) {
    const wiseDimensionId = defaults.suggested_wise_dimension_id;
    const missingInputs = wiseDimensionId === undefined ? ["accounts_dimensions_id"] : [];
    const suggestedArgs: Record<string, unknown> = {
      file_path: file.path,
      execute: false,
    };
    if (wiseDimensionId !== undefined) suggestedArgs.accounts_dimensions_id = wiseDimensionId;
    if (defaults.suggested_wise_fee_dimension_id !== undefined) {
      suggestedArgs.fee_account_dimensions_id = defaults.suggested_wise_fee_dimension_id;
    }
    const interAccountDimensionId = wiseDimensionId !== undefined
      ? defaults.suggested_wise_inter_account_dimension_id
      : undefined;
    if (interAccountDimensionId !== undefined) suggestedArgs.inter_account_dimension_id = interAccountDimensionId;

    steps.push({
      step: stepNumber++,
      tool: "import_wise_transactions",
      purpose: "Dry-run import of the Wise CSV.",
      recommended: wiseDimensionId !== undefined,
      suggested_args: suggestedArgs,
      missing_inputs: missingInputs,
      reason: wiseDimensionId !== undefined
        ? `Recommended Wise bank dimension: ${wiseDimensionId}. ${
            defaults.suggested_wise_fee_dimension_id !== undefined
              ? `Fee dimension ${defaults.suggested_wise_fee_dimension_id} also looks safe.`
              : "Wise fees may still need a manual fee dimension if auto-detection is not unique."
          }${interAccountDimensionId !== undefined ? ` Inter-account counterpart: ${interAccountDimensionId}.` : ""}`
        : "A Wise bank account dimension is still needed before the CSV can be imported safely.",
    });
  }

  if (wiseFiles.length > 0 && defaults.suggested_wise_dimension_id === undefined) {
    questions.push(buildMissingDimensionQuestion(
      "wise_accounts_dimensions_id",
      "Which bank account dimension should be used for the detected Wise CSV?",
      defaults.candidates.filter(candidate => /\bwise\b/i.test(candidate.label)),
    ));
  }

  // Several other own bank accounts: the Wise transfer counterpart cannot be
  // picked by count, so ask. The Wise step stays runnable — transfer rows
  // without own-account evidence are held per row
  // (wise_transfer_counterpart_unresolved), and a CSV without transfers needs
  // no answer.
  if (
    wiseFiles.length > 0 &&
    defaults.suggested_wise_dimension_id !== undefined &&
    defaults.suggested_wise_inter_account_dimension_id === undefined &&
    defaults.wise_inter_account_candidates.length > 1
  ) {
    const topCandidates = defaults.wise_inter_account_candidates.slice(0, 3);
    questions.push({
      id: "wise_inter_account_dimension_id",
      question: "Which own bank account do the Wise transfers go to and from (the Wise inter-account counterpart)?",
      recommendation: "Needed only if the Wise CSV has own-account transfers; transfer rows without own-account evidence on another bank are held (not imported) until it is known. Ask the owner; no candidate is preferred. Answer with wise_inter_account_dimension_id.",
      candidates: topCandidates,
    });
  }

  // Emit one dry-run step per discovered receipt folder, not just the first, so
  // no folder's receipts are silently skipped. Sort by path for a deterministic,
  // reproducible step order (detectReceiptFolders orders by file count, which is
  // fine for picking a "primary" but non-deterministic to depend on for output).
  const sortedReceiptFolders = [...receiptFolders].sort((a, b) => a.path.localeCompare(b.path));
  for (const [folderIndex, folder] of sortedReceiptFolders.entries()) {
    const dimensionId = defaults.suggested_receipt_dimension_id;
    const missingInputs = dimensionId === undefined ? ["accounts_dimensions_id"] : [];
    const folderScope = `Folder ${folderIndex + 1}/${sortedReceiptFolders.length} (${folder.path}): ${folder.receipt_file_count} eligible receipt file(s).`;
    steps.push({
      step: stepNumber++,
      tool: "process_receipt_batch",
      purpose: `Dry-run receipt processing for folder ${folder.path}.`,
      recommended: dimensionId !== undefined,
      suggested_args: {
        folder_path: folder.path,
        ...(dimensionId !== undefined ? { accounts_dimensions_id: dimensionId } : {}),
        execution_mode: "dry_run",
      },
      missing_inputs: missingInputs,
      reason: dimensionId !== undefined
        ? `${folderScope} Recommended receipt matching bank dimension: ${dimensionId}.`
        : `${folderScope} A bank account dimension is still needed to match receipts against outgoing bank transactions.`,
    });
  }

  if (receiptFolders.length > 0 && defaults.suggested_receipt_dimension_id === undefined) {
    questions.push(buildMissingDimensionQuestion(
      "receipt_accounts_dimensions_id",
      "Which bank account dimension should receipts be matched against by default?",
      defaults.local_bank_candidates,
    ));
  }

  if (defaults.suggested_receipt_dimension_id !== undefined) {
    steps.push({
      step: stepNumber++,
      tool: "classify_unmatched_transactions",
      purpose: "Find remaining unmatched expenses after imports and receipt processing.",
      recommended: true,
      suggested_args: {
        accounts_dimensions_id: defaults.suggested_receipt_dimension_id,
      },
      missing_inputs: [],
      reason: "Use this after bank imports and receipt processing are materially clear. The autopilot will defer it automatically if current dry runs still show pending imports, receipt matches, or review-only receipt work.",
    });
  }

  if (defaults.candidates.length >= 2) {
    steps.push({
      step: stepNumber++,
      tool: "reconcile_inter_account_transfers",
      purpose: "Dry-run inter-account transfer cleanup after bank imports.",
      recommended: true,
      suggested_args: {
        execute: false,
      },
      missing_inputs: [],
      reason: "If you import multiple bank sources, this is the safest way to clear internal transfers before reviewing true leftovers.",
    });
  }

  return { steps, questions };
}

function lightyearSummarySentence(files: LightyearFileCandidate[], toolsVisible: boolean): string | undefined {
  if (files.length === 0) return undefined;
  const statements = files.filter(file => file.kind === "account_statement").length;
  const gains = files.length - statements;
  const copies = files.filter(file => file.duplicate_of !== undefined).length;
  const superseded = files.filter(file => file.superseded_by !== undefined).length;
  const found = `Found ${files.length} Lightyear export(s) (${statements} account statement(s), ${gains} capital-gains file(s))` +
    (copies > 0 ? `, of which ${copies} identical cop${copies === 1 ? "y" : "ies"} of another export (use the kept file only)` : "") +
    (superseded > 0 ? `${copies > 0 ? " and" : ", of which"} ${superseded} account statement(s) whose every row is in a larger statement (coverage=superseded, use the exact original month for a monthly journal)` : "");
  return toolsVisible
    ? `${found}; book them with the lightyear-booking workflow (parse_lightyear_statement, then book_lightyear_trades / book_lightyear_distributions dry run). Use one original Account Statement CSV per period. For a monthly journal, select the exact full month separately if its file_ref is missing. Request a Capital Gains CSV only for sales at the broker's cost, exported with the company's method. Calculated FIFO and weighted average use reconciled opening holdings.`
    : `${found}. Lightyear tools are not enabled in this profile (EARVELDAJA_DISABLE_LIGHTYEAR or a guided profile).`;
}

function buildUserSummary(params: {
  camtFiles: InboxFileCandidate[];
  camtDuplicateCount: number;
  wiseFiles: InboxFileCandidate[];
  lightyearFiles: LightyearFileCandidate[];
  lightyearToolsVisible: boolean;
  receiptFolders: ReceiptFolderCandidate[];
  questions: InboxQuestion[];
  steps: RecommendedStep[];
  liveApiDefaultsAvailable: boolean;
}): string {
  const parts: string[] = [];
  const lightyearSentence = lightyearSummarySentence(params.lightyearFiles, params.lightyearToolsVisible);
  if (params.camtFiles.length === 0 && params.wiseFiles.length === 0 && params.receiptFolders.length === 0) {
    const nothing = "I did not find any likely CAMT statements, Wise CSV files, or receipt folders in the scanned workspace.";
    return lightyearSentence === undefined ? nothing : `${nothing} ${lightyearSentence}`;
  }

  parts.push(
    `Found ${params.camtFiles.length} CAMT file(s), ${params.wiseFiles.length} Wise CSV file(s), ` +
    `and ${params.receiptFolders.length} receipt folder(s).`
  );
  const notice = incompleteDayNotice(params.camtFiles);
  if (notice) parts.push(notice);
  if (params.camtDuplicateCount > 0) {
    parts.push(`${params.camtDuplicateCount} CAMT file(s) are byte-identical copies of another and are left out of the steps.`);
  }
  const supersededCount = params.camtFiles.filter(file => file.superseded_by !== undefined).length;
  if (supersededCount > 0) {
    parts.push(`${supersededCount} CAMT statement(s) are fully contained in a larger statement of the same account and are left out of the steps.`);
  }
  const notAStatementCount = params.camtFiles.filter(file => file.analysis === "not_a_statement").length;
  if (notAStatementCount > 0) {
    parts.push(`${notAStatementCount} XML file(s) contain no CAMT statement and are not importable.`);
  }
  if (lightyearSentence !== undefined) parts.push(lightyearSentence);

  const readySteps = params.steps.filter(step => step.recommended && step.missing_inputs.length === 0);
  if (readySteps.length > 0) {
    parts.push(`You can start immediately with ${readySteps.length} safe dry-run step(s).`);
  }

  if (params.questions.length > 0) {
    // The Wise counterpart question is deliberately neutral, and a dimension
    // question without candidates has nothing to recommend.
    const withoutDefault = params.questions.filter(question =>
      question.id === "wise_inter_account_dimension_id" || (question.candidates ?? []).length === 0).length;
    parts.push(withoutDefault === 0
      ? `${params.questions.length} small decision(s) are still needed. Each one includes a recommended default so the user only needs to confirm or correct it.`
      : withoutDefault === params.questions.length
        ? `${params.questions.length} small decision(s) are still needed. None has a recommended default: ask the owner to choose.`
        : `${params.questions.length} small decision(s) are still needed. ${params.questions.length - withoutDefault} include a recommended default to confirm or correct; ${withoutDefault} have none: ask the owner to choose.`
    );
  } else {
    parts.push("No essential setup questions are blocking the first dry-run pass.");
  }

  if (!params.liveApiDefaultsAvailable) {
    parts.push("I could still scan the workspace, but live bank-account defaults were unavailable because credentials are not configured yet.");
  }

  return parts.join(" ");
}

function pickNextRecommendedAction(steps: RecommendedStep[]): RecommendedStep | undefined {
  return steps.find(step => step.recommended && step.missing_inputs.length === 0);
}

// The caller-facing "what to run next" fields — `recommended_steps[]` and
// `next_recommended_action` — sit OUTSIDE the workflow_action_v1 envelope, so the
// shared envelope remap (remapHiddenGranularWorkflowEnvelope) does not reach
// them. When a step names a hidden granular constituent (parse_camt053,
// import_camt053, process_receipt_batch, classify_unmatched_transactions) it
// would point the caller at a tool absent from tools/list under the default
// exposure. Rewrite such steps to the merged entry point + mode, mirroring the
// envelope remap, but only when the granular tools are actually hidden: with
// EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1 the granular names are valid and the
// power-user mode prefers them. Past-tense `executed_steps` telemetry keeps the
// real internal delegate (like the envelope's informational `delegated_tool`).
export interface BlockedRecommendedAction {
  blocker: Record<string, unknown>;
  proposals: Array<Record<string, unknown>>;
  safeActionContext: Array<Record<string, unknown>>;
  next_actions: Array<Record<string, unknown>>;
}

export function projectPublicRecommendedSteps(
  rawSteps: RecommendedStep[],
  runtimeSafetyContext: InboxReferenceContext,
  exposure: ToolExposureConfig,
  digestBindings: ReadonlyMap<string, string>,
): { steps: RecommendedStep[]; blocked?: BlockedRecommendedAction } {
  const steps: RecommendedStep[] = [];
  let blocked: BlockedRecommendedAction | undefined;
  const blockedProposals: Array<Record<string, unknown>> = [];
  const safeActionContext: Array<Record<string, unknown>> = [];
  const guidedBankFacade = isGuidedProfile(currentToolProfile());
  for (const rawStep of rawSteps) {
    const legacyRemap = exposure.exposeGranularTools
      ? undefined
      : remapHiddenGranularTool(rawStep.tool, rawStep.suggested_args);
    const legacyStep = legacyRemap
      ? { ...rawStep, tool: legacyRemap.tool, suggested_args: legacyRemap.args }
      : rawStep;
    // Guided profiles recommend the unified process_bank_input façade instead of
    // the merged process_camt053 / import_wise_transactions (which are not guided-
    // visible). The bank_input file reference is minted downstream in
    // publicSuggestedArgs. Standard/full keep the camt/wise recommendation and
    // their camt_input/wise_input references byte-identical.
    const bankRemap = guidedBankFacade ? remapGuidedBankFacade(legacyStep.tool, legacyStep.suggested_args) : undefined;
    const normalizedStep = bankRemap
      ? { ...legacyStep, tool: bankRemap.tool, suggested_args: bankRemap.args }
      : legacyStep;
    const publicStep = publicRecommendedStep(normalizedStep, guidedBankFacade, runtimeSafetyContext, digestBindings);
    if ("file_ref" in publicStep.suggested_args && !publicStep.suggested_args.file_ref) continue;
    const projected = projectActionForCurrentProfile({
      kind: "tool_call",
      label: publicStep.purpose,
      why: publicStep.reason,
      tool: publicStep.tool,
      args: publicStep.suggested_args,
      approval_required: false,
      step: publicStep.step,
      recommended: publicStep.recommended,
      missing_inputs: publicStep.missing_inputs,
    });
    if (isRecord(projected) && projected.status === "needs_review") {
      const proposal = {
        ...(projected.proposal as Record<string, unknown>),
        step: publicStep.step,
        label: publicStep.purpose,
        why: publicStep.reason,
      };
      blockedProposals.push(proposal);
      blocked ??= {
        blocker: projected.blocker as Record<string, unknown>,
        proposals: blockedProposals,
        safeActionContext,
        next_actions: projected.next_actions as Array<Record<string, unknown>>,
      };
      continue;
    }
    safeActionContext.push(projected as Record<string, unknown>);
    steps.push({
      ...publicStep,
      tool: typeof projected.tool === "string" ? projected.tool : publicStep.tool,
      suggested_args: isRecord(projected.args) ? projected.args : publicStep.suggested_args,
    });
  }

  if (!blocked) return { steps };
  // Only a profile blocker is fixed by get_setup_instructions; any other
  // blocker (e.g. a Wise fee conflict) keeps the remaining safe steps and
  // carries its own message for the owner.
  if (!isProfileUnavailableBlocker(blocked.blocker)) return { steps, blocked };
  return {
    steps: [{
      step: 1,
      tool: "get_setup_instructions",
      purpose: "Review the unavailable advanced accounting proposal and choose a broader profile before continuing.",
      recommended: true,
      suggested_args: {},
      missing_inputs: [],
      reason: String(blocked.blocker.message ?? "The proposed action is unavailable in this profile."),
    }],
    blocked,
  };
}

/** The payload fields of a recommended action the profile does not expose. */
function blockedProjectionFields(blocked: BlockedRecommendedAction): Record<string, unknown> {
  return {
    status: "needs_review",
    blocker: blocked.blocker,
    accounting_proposal: blocked.proposals[0],
    accounting_proposals: blocked.proposals,
    safe_action_context: blocked.safeActionContext,
    suggested_tools: isProfileUnavailableBlocker(blocked.blocker) ? ["get_setup_instructions"] : [],
    next_actions: blocked.next_actions,
  };
}

function publicInboxFile(
  file: InboxFileCandidate,
  runtimeSafetyContext: InboxReferenceContext,
  operation: string,
): Record<string, unknown> {
  return {
    display_path: sandboxExternalText(file.path),
    display_name: sandboxExternalText(file.name),
    file_ref: runtimeSafetyContext.fileReferenceStore.issue({
      canonicalPath: file.path,
      kind: "file",
      operation,
    }),
    modified_at: file.modified_at,
    size_bytes: file.size_bytes,
    ...(file.detected_iban !== undefined ? { detected_iban: file.detected_iban } : {}),
    // CAMT analysis: indices, enums, a hex digest, validated dates and currency only.
    ...(file.analysis !== undefined ? { analysis: file.analysis } : {}),
    ...(file.sha256 !== undefined ? { sha256: file.sha256 } : {}),
    ...(file.coverage === "duplicate" ? { coverage: file.coverage, duplicate_of: file.duplicate_of } : {}),
    ...(file.coverage === "superseded" ? { coverage: file.coverage, superseded_by: file.superseded_by } : {}),
    ...(file.stands_in_for !== undefined ? { stands_in_for: file.stands_in_for } : {}),
    ...(file.covers !== undefined ? { covers: file.covers } : {}),
    ...(file.statement !== undefined ? { statement: file.statement } : {}),
    ...(file.incomplete_day ? { incomplete_day: file.incomplete_day } : {}),
    ...(file.overlaps_with !== undefined ? { overlaps_with: file.overlaps_with } : {}),
  };
}

function publicReceiptFolder(
  folder: ReceiptFolderCandidate,
  runtimeSafetyContext: InboxReferenceContext,
): Record<string, unknown> {
  return {
    display_path: sandboxExternalText(folder.path),
    file_ref: runtimeSafetyContext.fileReferenceStore.issue({
      canonicalPath: folder.path,
      kind: "directory",
      operation: FILE_REFERENCE_OPERATIONS.receipt,
    }),
    receipt_file_count: folder.receipt_file_count,
    sample_files: folder.sample_files.map(name => sandboxExternalText(name)),
    ...(folder.last_modified_at !== undefined ? { last_modified_at: folder.last_modified_at } : {}),
  };
}

function publicRecommendedStep(
  step: RecommendedStep,
  guided: boolean,
  runtimeSafetyContext: InboxReferenceContext,
  digestBindings: ReadonlyMap<string, string>,
): RecommendedStep {
  const suggestedArgs = publicSuggestedArgs(step.tool, guided, step.suggested_args, runtimeSafetyContext, digestBindings);
  return {
    ...step,
    purpose: sandboxExternalText(step.purpose),
    suggested_args: suggestedArgs,
    reason: sandboxExternalText(step.reason),
  };
}

/** The file-reference operation a statement file of `tool` is referenced
 * under. Guided profiles have only process_bank_input for statements, which
 * reads refs under bank_input (a camt_input / wise_input ref would be
 * refused); elsewhere each import tool has its own operation. */
function fileReferenceOperationFor(tool: string, guided: boolean): string {
  const target = (guided ? remapGuidedBankFacade(tool, {})?.tool : undefined) ?? tool;
  return target === "process_bank_input"
    ? FILE_REFERENCE_OPERATIONS.bank
    : target === "import_wise_transactions"
      ? FILE_REFERENCE_OPERATIONS.wise
      : FILE_REFERENCE_OPERATIONS.camt;
}

function publicSuggestedArgs(
  tool: string,
  guided: boolean,
  args: Record<string, unknown>,
  runtimeSafetyContext: InboxReferenceContext,
  // Paths whose reference must be bound to the scanned bytes (a kept CAMT file
  // standing in for byte-identical copies).
  digestBindings: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const suggestedArgs = { ...args };
  const directFilePath = typeof suggestedArgs.file_path === "string" ? suggestedArgs.file_path : undefined;
  const directFolderPath = typeof suggestedArgs.folder_path === "string" ? suggestedArgs.folder_path : undefined;
  if (directFilePath !== undefined) {
    const operation = fileReferenceOperationFor(tool, guided);
    delete suggestedArgs.file_path;
    const expectedSha256 = digestBindings.get(directFilePath);
    suggestedArgs.file_ref = runtimeSafetyContext.fileReferenceStore.issue({
      canonicalPath: directFilePath,
      kind: "file",
      operation,
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    });
  }
  if (directFolderPath !== undefined) {
    delete suggestedArgs.folder_path;
    suggestedArgs.file_ref = runtimeSafetyContext.fileReferenceStore.issue({
      canonicalPath: directFolderPath,
      kind: "directory",
      operation: FILE_REFERENCE_OPERATIONS.receipt,
    });
  }
  return suggestedArgs;
}

function publicSourceDocuments(args: Record<string, unknown>): string[] {
  return [args.file_path, args.folder_path]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(value => sandboxExternalText(value));
}

function publicQuestion(question: InboxQuestion): InboxQuestion {
  return {
    ...question,
    question: sandboxExternalText(question.question),
    recommendation: sandboxExternalText(question.recommendation),
    candidates: question.candidates?.map(candidate => ({
      ...candidate,
      label: sandboxExternalText(candidate.label),
      match_reason: sandboxExternalText(candidate.match_reason),
    })),
  };
}

const REVIEW_TYPED_DATE_KEY = /(?:^|_)(?:date|datetime|timestamp|at|date_from|date_to)$/;
const REVIEW_TYPED_DATE_VALUE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/;
function isCanonicalReviewOpaqueValue(key: string, value: string): boolean {
  // CAMT acknowledgement identities (#10b): lowercase SHA-256 hex only.
  if (key === "sha256" || key === "movement_identity" || key === "statement_digest") return /^[0-9a-f]{64}$/.test(value);
  if (key !== "file_ref" && key !== "plan_handle") return false;
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try {
    const decoded = Buffer.from(value, "base64url");
    return decoded.byteLength === 32 && decoded.toString("base64url") === value;
  } catch {
    return false;
  }
}

function isReviewMachineEnum(key: string, value: string): boolean {
  switch (key) {
    case "review_type":
      return value === "receipt_review" || value === "classification_group" ||
        value === "camt_possible_duplicate" || value === "camt_journal_review" || value === "unknown";
    // CAMT journal-review acknowledgement machine fields (#10b).
    case "code":
      return value === "camt_journal_review";
    case "review_code":
      return isAcknowledgeableCamtReviewCode(value);
    case "direction":
      return value === "CRDT" || value === "DBIT";
    case "refused":
      return isCamtAckRefusalCode(value);
    case "source_tool":
      return value === "receipt_batch" || value === "process_receipt_batch" ||
        value === "classify_bank_transactions" || value === "classify_unmatched_transactions" ||
        value === "import_camt053";
    case "source":
      return value === "local_rules" || value === "supplier_history" ||
        value === "keyword_match" || value === "fallback" || value === "category_default" ||
        value === "receipt_batch" || value === "process_receipt_batch" ||
        value === "classify_bank_transactions" || value === "classify_unmatched_transactions" ||
        value === "import_camt053";
    case "status":
      return value === "PROJECT" || value === "CONFIRMED" || value === "VOID" ||
        value === "UNKNOWN" || value === "ready_for_action" || value === "needs_answers" ||
        value === "unsupported_review_type" || value === "ready_for_approval" ||
        value === "no_direct_action" ||
        // receipt_batch row statuses
        value === "matched" || value === "created" || value === "skipped_duplicate" ||
        value === "needs_review" || value === "failed" || value === "dry_run_preview" ||
        value === "already_attached" || value === "likely_already_booked";
    case "classification":
      return value === "purchase_invoice" || value === "payment_receipt" ||
        value === "owner_paid_expense_reimbursement" || value === "unclassifiable";
    case "confidence":
      return value === "low" || value === "medium" || value === "high";
    case "type":
      return value === "C" || value === "D" || value === "tool_call" || value === "rule_save";
    case "apply_mode":
      return value === "purchase_invoice" || value === "account_distribution" || value === "review_only";
    case "category":
      return (AUTO_BOOKING_CATEGORIES as readonly string[]).includes(value);
    case "currency":
      return /^[A-Z]{3}$/.test(value);
    case "file_type":
      return value === "pdf" || value === "jpg" || value === "png";
    case "extension":
      return value === ".pdf" || value === ".jpg" || value === ".jpeg" || value === ".png";
    default:
      return false;
  }
}

// Exported for focused trust-boundary tests; public MCP responses call the
// same projector.
export function sandboxReviewFields(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    // Review payloads originate with a caller/import. Treat every string as
    // external text, not a perpetually incomplete field-name allowlist. The
    // only exceptions are opaque server references/digests and structurally
    // typed ISO date values; numeric IDs and amounts are non-strings already.
    if (key && isCanonicalReviewOpaqueValue(key, value)) return value;
    if (key && isReviewMachineEnum(key, value)) return value;
    if (key && REVIEW_TYPED_DATE_KEY.test(key) && REVIEW_TYPED_DATE_VALUE.test(value)) return value;
    return sandboxExternalText(value);
  }
  if (Array.isArray(value)) return value.map(item => sandboxReviewFields(item, key));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [
    childKey,
    sandboxReviewFields(child, childKey),
  ]));
}

// Where a reviewer gets the OCR text / provenance a compact receipt review item
// omits, named with tools visible on the active profile.
function receiptReviewDetailHint(): string {
  return isGuidedProfile(currentToolProfile())
    ? "call process_accounting_document mode='prepare' with this file_ref to re-extract this one receipt"
    : "rerun receipt_batch with detail='full', or call extract_pdf_invoice on that one file, for the OCR text and field provenance";
}

function projectResolverInput(
  resolverInput: Record<string, unknown>,
  runtimeSafetyContext: InboxReferenceContext,
): { resolver_input: Record<string, unknown>; source_documents: string[] } {
  // A receipt review carries the batch row; emit its compact review projection
  // (no OCR text, provenance or candidate lists) instead of the whole row.
  const receiptItem = stringAt(resolverInput, "review_type") === "receipt_review" ? recordAt(resolverInput, "item") : undefined;
  if (receiptItem !== undefined) {
    resolverInput = { ...resolverInput, item: receiptInboxReviewItem(receiptItem, receiptReviewDetailHint()) };
  }
  const projected = sandboxReviewFields(resolverInput) as Record<string, unknown>;
  const item = recordAt(resolverInput, "item");
  const file = item ? recordAt(item, "file") : undefined;
  const rawPath = file ? stringAt(file, "path") : undefined;
  const rawName = file ? stringAt(file, "name") : undefined;
  const sourceDocuments = rawPath ? [sandboxExternalText(rawPath)] : [];
  if (file && rawPath) {
    const projectedItem = recordAt(projected, "item") ?? {};
    const projectedFile = recordAt(projectedItem, "file") ?? {};
    const { path: _rawPath, name: _rawName, sha256: _digest, ...fileMetadata } = projectedFile;
    projectedItem.file = {
      ...fileMetadata,
      display_path: sandboxExternalText(rawPath),
      ...(rawName !== undefined ? { display_name: sandboxExternalText(rawName) } : {}),
      file_ref: runtimeSafetyContext.fileReferenceStore.issue({
        canonicalPath: rawPath,
        kind: "file",
        operation: FILE_REFERENCE_OPERATIONS.receipt,
        expectedSha256: stringAt(file, "sha256"),
      }),
    };
    projected.item = projectedItem;
  }
  return { resolver_input: projected, source_documents: sourceDocuments };
}

function publicFollowUp<T extends {
  summary: string;
  recommendation?: string;
  compliance_basis?: string[];
  follow_up_questions?: string[];
  policy_hint?: string;
  resolver_input?: Record<string, unknown>;
}>(item: T, runtimeSafetyContext: InboxReferenceContext): T & { source_documents?: string[] } {
  const resolverProjection = item.resolver_input
    ? projectResolverInput(item.resolver_input, runtimeSafetyContext)
    : undefined;
  return {
    ...item,
    summary: sandboxExternalText(item.summary),
    ...(item.recommendation !== undefined ? { recommendation: sandboxExternalText(item.recommendation) } : {}),
    ...(item.compliance_basis !== undefined
      ? { compliance_basis: item.compliance_basis.map(value => sandboxExternalText(value)) }
      : {}),
    ...(item.follow_up_questions !== undefined
      ? { follow_up_questions: item.follow_up_questions.map(value => sandboxExternalText(value)) }
      : {}),
    ...(item.policy_hint !== undefined ? { policy_hint: sandboxExternalText(item.policy_hint) } : {}),
    ...(resolverProjection ?? {}),
  };
}

function buildPreparedInboxPayload(
  prepared: PreparedInboxData,
  runtimeSafetyContext: InboxReferenceContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): Record<string, unknown> {
  // Project every caller-facing structured action through the selected profile
  // after paths become opaque refs. This remaps safe granular aliases and fails
  // closed if a future/advanced action is not public in a guided profile.
  const projected = projectPublicRecommendedSteps(prepared.steps, runtimeSafetyContext, exposure, prepared.camtDigestBindings);
  const steps = projected.steps;
  const questions = prepared.questions.map(publicQuestion);
  // Like the standard refs, detected refs stay unbound (not sha-bound).
  const guided = isGuidedProfile(currentToolProfile());
  const lightyearVisible = lightyearToolsVisible(exposure);
  return {
    workspace_path: sandboxExternalText(prepared.workspacePath),
    scan: prepared.scan,
    detected_inputs: {
      camt_files: prepared.camtFiles.map(file => publicInboxFile(file, runtimeSafetyContext, fileReferenceOperationFor("process_camt053", guided))),
      wise_csv_files: prepared.wiseFiles.map(file => publicInboxFile(file, runtimeSafetyContext, fileReferenceOperationFor("import_wise_transactions", guided))),
      receipt_folders: prepared.receiptFolders.map(folder => publicReceiptFolder(folder, runtimeSafetyContext)),
      lightyear_files: prepared.lightyearFiles.map(file => publicLightyearFile(file, runtimeSafetyContext, lightyearVisible)),
    },
    camt_overlap: prepared.camtOverlap,
    ...(prepared.lightyearAnalysisBudgetExceeded ? { lightyear_analysis: "budget_exceeded" as const } : {}),
    defaults: {
      live_api_defaults_available: prepared.liveApiDefaultsAvailable,
      suggested_bank_dimension_id: prepared.defaults.suggested_bank_dimension_id,
      suggested_receipt_matching_dimension_id: prepared.defaults.suggested_receipt_dimension_id,
      suggested_wise_account_dimension_id: prepared.defaults.suggested_wise_dimension_id,
      suggested_wise_fee_dimension_id: prepared.defaults.suggested_wise_fee_dimension_id,
      bank_dimension_candidates: prepared.defaults.candidates,
    },
    recommended_steps: steps,
    questions,
    next_question: questions[0],
    next_recommended_action: pickNextRecommendedAction(steps),
    ...(projected.blocked ? blockedProjectionFields(projected.blocked) : {}),
    assistant_guidance: [
      "Ask only the questions listed under questions, and always start with the recommendation.",
      "Run dry-run steps before any execute=true mutation.",
      "Summarize work as: done automatically, needs one decision, and needs accountant review.",
      ...(incompleteDayNotice(prepared.camtFiles)
        ? ["Show the incomplete_day warning for each retained CAMT file. Known rows can be imported after approval. Obtain a final statement including that day before treating it as covered."]
        : []),
      ...(prepared.camtOverlap.duplicate_count > 0 || prepared.camtOverlap.overlap_pair_count > 0
        ? ["CAMT files marked coverage=duplicate are byte-identical copies of the camt_files entry named by duplicate_of; they are listed for transparency only. Importing one is harmless but unnecessary, and the user may still import one explicitly. Statements listed in overlaps_with are both kept: rows in the overlap are deduplicated on import, and reference-less rows there may surface as possible-duplicate review."]
        : []),
      ...((prepared.camtOverlap.superseded_count ?? 0) > 0
        ? ["CAMT files marked coverage=superseded contain only movements that are also in the camt_files entry named by superseded_by (same account, period inside it); importing that statement covers them, so they get no steps. A statement with even one movement of its own is never superseded."]
        : []),
      ...(prepared.liveApiDefaultsAvailable
        ? []
        : ["Live bank-account defaults were unavailable because credentials are not configured yet. File scanning still works, but bank dimension defaults may need manual confirmation."]),
    ],
    user_summary: buildUserSummary({
      camtFiles: prepared.camtFiles,
      camtDuplicateCount: prepared.camtOverlap.duplicate_count,
      wiseFiles: prepared.wiseFiles,
      lightyearFiles: prepared.lightyearFiles,
      lightyearToolsVisible: lightyearVisible,
      receiptFolders: prepared.receiptFolders,
      questions: prepared.questions,
      steps: prepared.steps,
      liveApiDefaultsAvailable: prepared.liveApiDefaultsAvailable,
    }),
  };
}

async function prepareAccountingInbox(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  params: {
    workspace_path?: string;
    max_depth?: number;
    bank_account_dimension_id?: number;
    receipt_matching_dimension_id?: number;
    wise_account_dimension_id?: number;
    wise_inter_account_dimension_id?: number;
  },
): Promise<PreparedInboxData> {
  const root = await validateWorkspacePath(params.workspace_path);
  const depth = params.max_depth ?? DEFAULT_SCAN_DEPTH;
  const { files, scanned_directories, inspected_entries, entry_limit, truncated, continuation_guidance } =
    await scanWorkspaceFiles(root, depth);
  let bankAccounts: BankAccount[] = [];
  let accountDimensions: AccountDimension[] = [];
  let liveApiDefaultsAvailable = true;
  try {
    [bankAccounts, accountDimensions] = await Promise.all([
      api.readonly.getBankAccounts(),
      api.readonly.getAccountDimensions(),
    ]);
  } catch (error) {
    if (!isSetupModeApiError(error)) throw error;
    liveApiDefaultsAvailable = false;
  }

  const [detectedCamtFiles, wiseFiles] = await Promise.all([
    detectCamtFiles(files),
    detectWiseCsvFiles(files),
  ]);
  const lightyearAnalysis = await analyzeInboxLightyearFiles(await detectLightyearCsvFiles(files, wiseFiles), runtimeSafetyContext);
  const lightyearFiles = lightyearAnalysis.files;
  const camtAnalysis = await analyzeInboxCamtFiles(detectedCamtFiles, runtimeSafetyContext);
  const camtFiles = camtAnalysis.files;
  const receiptFolders = detectReceiptFolders(files);
  const defaults = buildBankDefaults(bankAccounts, accountDimensions, {
    bank_account_dimension_id: params.bank_account_dimension_id,
    receipt_matching_dimension_id: params.receipt_matching_dimension_id,
    wise_account_dimension_id: params.wise_account_dimension_id,
    wise_inter_account_dimension_id: params.wise_inter_account_dimension_id,
  });
  const { steps, questions } = buildRecommendedSteps({
    camtFiles,
    wiseFiles,
    receiptFolders,
    defaults,
  });

  return {
    workspacePath: root,
    scan: {
      max_depth: depth,
      scanned_directories,
      scanned_candidate_files: files.length,
      inspected_entries,
      entry_limit,
      truncated,
      ...(continuation_guidance !== undefined ? { continuation_guidance } : {}),
    },
    camtFiles,
    camtOverlap: camtAnalysis.summary,
    camtDigestBindings: camtAnalysis.bindings,
    wiseFiles,
    lightyearFiles,
    lightyearAnalysisBudgetExceeded: lightyearAnalysis.budgetExceeded,
    receiptFolders,
    defaults,
    steps,
    questions,
    liveApiDefaultsAvailable,
  };
}

function reviewGuidanceFromRecord(record: Record<string, unknown>): ReviewGuidance | undefined {
  const guidance = recordAt(record, "review_guidance");
  if (!guidance) return undefined;

  const recommendation = stringAt(guidance, "recommendation");
  if (!recommendation) return undefined;

  return {
    recommendation,
    compliance_basis: stringArrayAt(guidance, "compliance_basis"),
    follow_up_questions: stringArrayAt(guidance, "follow_up_questions"),
    policy_hint: stringAt(guidance, "policy_hint"),
  };
}

// bank_ref_number and bank_account_no are readOnly in the OpenAPI Transactions
// schema (a PATCH answers 200 and stores nothing, live 2026-12-15), so they are
// never patched; what the deleted row carries of them is reported as lost.
const CAMT_DUPLICATE_PATCH_FIELDS = [
  "ref_number",
  "bank_account_name",
  "description",
] as const;
const CAMT_READ_ONLY_BANK_FIELDS = ["bank_ref_number", "bank_account_no"] as const;

/** The bank reference / IBAN the deleted duplicate carries (its own field or its
 * CAMT marker) that the kept row has in neither: cleanup cannot copy them. */
function camtMetadataNotKept(kept: Transaction, duplicate: Transaction): Partial<Pick<Transaction, "bank_ref_number" | "bank_account_no">> {
  const keptMarker = extractCamtDescriptionMetadata(kept.description);
  const duplicateMarker = extractCamtDescriptionMetadata(duplicate.description);
  const lost: Partial<Pick<Transaction, "bank_ref_number" | "bank_account_no">> = {};
  for (const field of CAMT_READ_ONLY_BANK_FIELDS) {
    const normalize = (value: string | null | undefined) =>
      field === "bank_account_no" ? (value ?? "").replace(/\s+/g, "").toUpperCase() : (value ?? "").trim();
    const value = duplicate[field]?.trim() || duplicateMarker[field]?.trim();
    if (!value) continue;
    if (normalize(kept[field]) === normalize(value) || normalize(keptMarker[field]) === normalize(value)) continue;
    lost[field] = value;
  }
  return lost;
}

/**
 * Prove that the PROJECT transaction `cleanup_camt_possible_duplicate` is about
 * to DELETE is genuinely the same bank entry as the CONFIRMED transaction it
 * keeps. The tool previously gated deletion on status alone (CONFIRMED kept /
 * PROJECT deleted), so a wrong `delete_transaction_id` — an LLM slip, or an id
 * smuggled in through prompt-injected CAMT text — would have irreversibly
 * deleted an unrelated PROJECT transaction.
 *
 * Identity has two layers, both mirroring the system's OWN possible-duplicate
 * proposal logic in camt-import.ts so the destructive gate can never accept a
 * pair the proposer would not have surfaced:
 *
 *  1. The coarse candidate key (`buildPossibleDuplicateCandidateKey`, scoped to
 *     `accounts_dimensions_id`): bank dimension + date + direction + currency +
 *     rounded amount. Direction is the SIGNED importer marker
 *     (`signedBankTransactionDirection`), never the stored `type` — an old
 *     row may carry a wrong "C", which would pass an incoming refund as the
 *     duplicate of a same-amount outgoing payment. The CONFIRMED kept row
 *     may instead prove it through its registration journal
 *     (`options.keptDirection`, from `loadProvenBankDirection`); the PROJECT
 *     candidate has no journal and stays marker-only. Each of
 *     these must be PRESENT on both rows and equal — a missing field can never
 *     prove identity, so it fails CLOSED (no `?? EUR`/`?? null` collapsing two
 *     different rows to one identity).
 *  2. Structured corroboration (`camtDuplicateStructuredCorroborators`): at least
 *     one of reference number / counterparty IBAN / counterparty name must match.
 *     Without this, two same-day same-amount card purchases from different
 *     merchants share the coarse key and the wrong one could be deleted. The
 *     proposer's free-text `description` corroborator is deliberately excluded
 *     (metadata-wrapped/length-capped once persisted, and the lowest-entropy
 *     signal), so the gate is strictly more conservative than the proposer.
 *  3. Bank-reference divergence: when BOTH rows resolve a bank reference —
 *     `storedBankReferenceLookupKey`, i.e. the direct `bank_ref_number` OR a
 *     trust-validated reference recovered from CAMT description metadata — and
 *     the two keys differ, that is dispositive proof of two different entries →
 *     mismatch. The reference is not a required corroborator (the kept row
 *     routinely lacks one — that is what the cleanup enriches), so this only ever
 *     tightens the gate; reusing the codebase's own key derivation keeps it from
 *     drifting from how references are compared everywhere else.
 *
 * RESIDUAL (inherent, human-gated): two genuinely distinct same-merchant,
 * same-day, same-amount purchases where the kept row resolves NO bank reference
 * (no direct field and no recoverable CAMT metadata) are indistinguishable from a
 * true duplicate by any field available here — the only discriminator is the
 * reference the kept row lacks. `cleanup_camt_possible_duplicate` is therefore
 * surfaced as an approval-required action, never auto-executed.
 */
function compareCamtDuplicateIdentity(
  kept: Transaction,
  candidate: Transaction,
  options?: { keptDirection: "incoming" | "outgoing" | undefined },
):
  | { matches: true; identity: string; corroboration: string[] }
  | { matches: false; reasons: string[] } {
  const reasons: string[] = [];

  const keptDimension = Number.isFinite(kept.accounts_dimensions_id) ? kept.accounts_dimensions_id : undefined;
  const candidateDimension = Number.isFinite(candidate.accounts_dimensions_id) ? candidate.accounts_dimensions_id : undefined;
  if (keptDimension === undefined || candidateDimension === undefined || keptDimension !== candidateDimension) {
    reasons.push("bank dimension missing or differs");
  }

  const keptDate = typeof kept.date === "string" ? kept.date.trim() : "";
  const candidateDate = typeof candidate.date === "string" ? candidate.date.trim() : "";
  if (!keptDate || !candidateDate || keptDate !== candidateDate) {
    reasons.push("date missing or differs");
  }

  // A stored "C" may be wrong on old rows, so it cannot tell an incoming refund
  // from an outgoing payment. This gate deletes a row: only the signed
  // importer marker (or, for the kept CONFIRMED row, its registration journal)
  // proves direction; an unproven row can never prove identity.
  const keptDirection = options ? options.keptDirection : signedBankTransactionDirection(kept);
  const candidateDirection = signedBankTransactionDirection(candidate);
  if (!keptDirection || !candidateDirection || keptDirection !== candidateDirection) {
    reasons.push("signed direction missing or differs");
  }

  const keptCurrency = typeof kept.cl_currencies_id === "string" ? kept.cl_currencies_id.trim() : "";
  const candidateCurrency = typeof candidate.cl_currencies_id === "string" ? candidate.cl_currencies_id.trim() : "";
  if (!keptCurrency || !candidateCurrency || keptCurrency !== candidateCurrency) {
    reasons.push("currency missing or differs");
  }

  const keptAmount = Number.isFinite(kept.amount) ? roundMoney(kept.amount) : undefined;
  const candidateAmount = Number.isFinite(candidate.amount) ? roundMoney(candidate.amount) : undefined;
  if (keptAmount === undefined || candidateAmount === undefined || keptAmount !== candidateAmount) {
    reasons.push("amount missing or differs");
  }

  const keptRefKey = storedBankReferenceLookupKey(kept);
  const candidateRefKey = storedBankReferenceLookupKey(candidate);
  if (keptRefKey && candidateRefKey && keptRefKey !== candidateRefKey) {
    reasons.push("bank reference differs");
  }

  const corroboration = camtDuplicateStructuredCorroborators(kept, candidate);
  if (corroboration.length === 0) {
    reasons.push("no corroborating counterparty match (reference, IBAN, or counterparty)");
  }

  if (reasons.length > 0) return { matches: false, reasons };

  const identity = [keptDimension, keptDate, keptDirection, keptCurrency, keptAmount!.toFixed(2)].join("|");
  return { matches: true, identity, corroboration };
}

function hasConcreteRuleOverrideField(ruleOverride: Record<string, unknown> | undefined): boolean {
  if (!ruleOverride) return false;
  return hasAnyAutoBookingRuleActionField({
    purchase_article_id: numberAt(ruleOverride, "purchase_article_id"),
    purchase_account_id: numberAt(ruleOverride, "purchase_account_id"),
    purchase_account_dimensions_id: numberAt(ruleOverride, "purchase_account_dimensions_id"),
    liability_account_id: numberAt(ruleOverride, "liability_account_id"),
    vat_rate_dropdown: stringAt(ruleOverride, "vat_rate_dropdown"),
    reversed_vat_id: numberAt(ruleOverride, "reversed_vat_id"),
  });
}

function extractTransactionPatchFields(record: Record<string, unknown> | undefined): Partial<Transaction> {
  if (!record) return {};

  const patch: Partial<Transaction> = {};
  for (const field of CAMT_DUPLICATE_PATCH_FIELDS) {
    const value = record[field];
    // CAMT metadata is textual; allow legacy numeric references but drop structured
    // values instead of turning them into junk like "[object Object]".
    if (value === undefined || value === null) continue;
    const coerced = typeof value === "string"
      // The value round-tripped through the LLM as a sandbox-wrapped review
      // field; strip EVERY wrapper layer and any residual delimiter before it is
      // written to the ledger, otherwise a nested/forged <<UNTRUSTED_OCR_*>>
      // marker persists. desandboxText preserves internal whitespace (CAMT
      // descriptions/refs are stored verbatim apart from the markers).
      ? desandboxText(value)
      : (typeof value === "number" && Number.isFinite(value))
        ? String(value)
        : typeof value === "bigint"
          ? value.toString()
          : undefined;
    if (coerced === undefined) continue;
    if (coerced.trim()) {
      patch[field] = coerced.trim();
    }
  }
  return patch;
}

function findConfirmedPossibleDuplicateMatches(item: Record<string, unknown>): Record<string, unknown>[] {
  return arrayAt(item, "existing_transactions")
    .filter(isRecord)
    .filter(candidate => stringAt(candidate, "status") === "CONFIRMED");
}

function extractRuleBookingFields(reviewItem: Record<string, unknown>): Record<string, unknown> | undefined {
  const item = recordAt(reviewItem, "item");
  const group = recordAt(reviewItem, "group");
  const suggestion = recordAt(group ?? item ?? {}, "suggested_booking");
  if (!suggestion) return undefined;
  const source = stringAt(suggestion, "source");
  if (source !== "supplier_history" && source !== "local_rules") {
    return undefined;
  }

  const fields: Record<string, unknown> = {};
  // `match` and `category` are intentionally absent from this whitelist — they are
  // derived from the counterparty label and group category at the call site, not
  // from the suggested_booking payload.

  // Number fields — silently drop if the value is present but not a finite number.
  for (const key of ["purchase_article_id", "purchase_account_id", "purchase_account_dimensions_id", "liability_account_id", "reversed_vat_id"] as const) {
    const value = suggestion[key];
    if (value === undefined) continue;
    if (typeof value === "number" && Number.isFinite(value)) fields[key] = value;
    // malformed (non-number, non-undefined) → silently dropped so the save flow runs with well-typed ones
  }

  // String fields — silently drop if the value is present but not a string.
  for (const key of ["vat_rate_dropdown", "reason"] as const) {
    const value = suggestion[key];
    if (value === undefined) continue;
    if (typeof value === "string") fields[key] = value;
    // malformed → silently dropped
  }

  return Object.keys(fields).length > 0 ? fields : undefined;
}

function mergeRuleOverrides(
  reviewItem: Record<string, unknown>,
  explicitOverride?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const merged = {
    ...(extractRuleBookingFields(reviewItem) ?? {}),
    ...(explicitOverride ?? {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Both ways out of a held input-VAT question: this one bill, or a saved rule for every bill of the supplier. */
function inputVatNextStep(ruleAnswers: boolean, otherQuestions: boolean): string {
  return "Ask the owner which VAT treatment is right. (1) For this bill only: book this one document with that treatment " +
    "(process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface). " +
    (ruleAnswers
      ? "(2) When the answer is the same for every bill of this supplier: prepare the action again with save_as_rule=true and rule_override_json " +
        "{\"match\": \"<the supplier's full name in e-arveldaja>\", \"vat_rate_dropdown\": \"-\"} (\"-\" = never deduct, the document's VAT rate = always deduct)" +
        `${otherQuestions ? ", plus purchase_article_id or purchase_account_id when the account is open too" : ""}; after approval save the rule and run the batch again.`
      : "A saved rule does not settle this supplier, because its VAT was deducted in half before.");
}

/** The questions an explicit rule override leaves open: a VAT rate answers the held input-VAT question, an account or article the account questions beside it. */
function questionsLeftByRule(questions: readonly string[], ruleOverride: Record<string, unknown> | undefined): string[] {
  const vat = inputVatQuestion(questions);
  const rate = canonicalBusinessText(stringAt(ruleOverride ?? {}, "vat_rate_dropdown") ?? "");
  if (!vat?.ruleAnswers || !(rate === "-" || Number(rate) > 0)) return [...questions];
  const accountChosen = ["purchase_article_id", "purchase_account_id"].some(key => numberAt(ruleOverride ?? {}, key) !== undefined);
  return questions.filter(question => question !== vat.question && !(accountChosen && isAccountChoiceQuestion(question)));
}

export function resolveReviewItemPlan(
  reviewItem: Record<string, unknown>,
): ReviewResolutionResult {
  const reviewType = stringAt(reviewItem, "review_type");
  const item = recordAt(reviewItem, "item");
  const group = recordAt(reviewItem, "group");

  if (reviewType === "receipt_review" && item) {
    const guidance = reviewGuidanceFromRecord(item);
    const file = recordAt(item, "file");
    const classification = stringAt(item, "classification") ?? "needs_review";
    // Continuation accepts both the new opaque reference and legacy raw-path
    // payloads, but never echoes either caller-supplied locator into prose.
    const hasFileLocation = Boolean(
      stringAt(file ?? {}, "file_ref") ?? stringAt(file ?? {}, "path"),
    );
    const isOwnerExpense = classification === "owner_paid_expense_reimbursement";
    // Owner-paid expenses book through the plan-gated continuation on every
    // profile (it needs no tax-group tool): prepare_action mints a drift-bound
    // plan handle for the full journal, execute_review_action books it.
    const ownerExpenseSummary = ownerExpensePageCoverageHeld(reviewItem)
      ? OWNER_EXPENSE_PAGE_COVERAGE_MESSAGE
      : "After the missing VAT/business-use answers are known, call continue_accounting_workflow action='prepare_action' with this review item and the answers under item.owner_expense (it asks for any that are missing); after the user approves the returned journal, book it with action='execute_review_action' and the returned plan_handle. Do not force it through purchase-invoice booking.";
    const vatQuestion = inputVatQuestion(guidance?.follow_up_questions ?? []);
    return {
      review_type: "receipt_review",
      status: (guidance?.follow_up_questions.length ?? 0) > 0 ? "needs_answers" : "ready_for_action",
      recommendation: guidance?.recommendation ?? "Review the receipt manually before booking.",
      compliance_basis: guidance?.compliance_basis ?? [],
      unresolved_questions: guidance?.follow_up_questions ?? [],
      policy_hint: guidance?.policy_hint,
      suggested_workflow: isOwnerExpense ? undefined : "book-invoice",
      suggested_tools: isOwnerExpense
        ? ["continue_accounting_workflow"]
        : ["receipt_batch"],
      next_step_summary: isOwnerExpense
        ? ownerExpenseSummary
        : vatQuestion
        ? inputVatNextStep(vatQuestion.ruleAnswers, (guidance?.follow_up_questions.length ?? 0) > 1)
        : `Resolve the missing receipt facts first${hasFileLocation ? " for the referenced receipt" : ""}, then either book it via book-invoice for one document or rerun receipt_batch for the folder.`,
    };
  }

  if (reviewType === "classification_group" && group) {
    const guidance = reviewGuidanceFromRecord(group);
    return {
      review_type: "classification_group",
      status: (guidance?.follow_up_questions.length ?? 0) > 0 ? "needs_answers" : "ready_for_action",
      recommendation: guidance?.recommendation ?? "Do not auto-book this group until its real accounting treatment is clear.",
      compliance_basis: guidance?.compliance_basis ?? [],
      unresolved_questions: guidance?.follow_up_questions ?? [],
      policy_hint: guidance?.policy_hint,
      suggested_workflow: "classify-unmatched",
      suggested_tools: ["classify_bank_transactions"],
      next_step_summary: "Decide the real treatment of this transaction group first. Only after that should you either book it manually, save a stable rule, or rerun the classification/apply flow.",
    };
  }

  if (reviewType === "camt_journal_review" && item) {
    return {
      review_type: "camt_journal_review",
      status: "ready_for_action",
      recommendation: "Compare the named journal with the statement row (date, amount, direction, counterparty). If it books this row, nothing has to be created; if the movement is not booked yet, create the transaction manually.",
      compliance_basis: [],
      unresolved_questions: [],
      suggested_tools: ["continue_accounting_workflow"],
      next_step_summary: "Only if the owner confirms the journal books this row: call continue_accounting_workflow action='prepare_action' with this review item, then, after approval, action='execute_review_action' with the returned plan_handle. That records the check so later statement imports do not raise the row again; nothing is booked.",
    };
  }

  if (reviewType === "camt_possible_duplicate" && item) {
    const guidance = reviewGuidanceFromRecord(item);
    const newTransactionId = numberAt(item, "new_transaction_api_id");
    const confirmedMatches = findConfirmedPossibleDuplicateMatches(item);
    const confirmedMatch = confirmedMatches.length === 1 ? confirmedMatches[0] : undefined;
    const unresolvedQuestions = confirmedMatches.length > 1
      ? ["Which confirmed transaction is the authoritative older row to keep before any duplicate cleanup is executed?"]
      : [];
    return {
      review_type: "camt_possible_duplicate",
      status: unresolvedQuestions.length > 0 ? "needs_answers" : "ready_for_action",
      recommendation: guidance?.recommendation ?? "Prefer the better-documented row and avoid keeping both as duplicates.",
      compliance_basis: guidance?.compliance_basis ?? [],
      unresolved_questions: unresolvedQuestions,
      policy_hint: guidance?.policy_hint,
      suggested_workflow: "import-camt",
      suggested_tools: confirmedMatch && newTransactionId !== undefined
        ? ["cleanup_camt_possible_duplicate"]
        : newTransactionId !== undefined
          ? ["delete_transaction"]
          : ["process_camt053"],
      next_step_summary: confirmedMatches.length > 1
        ? `Multiple confirmed transactions match this CAMT row${newTransactionId !== undefined ? ` alongside new PROJECT transaction ${newTransactionId}` : ""}. Choose the authoritative older row first; only then should any metadata patching or deletion happen.`
        : confirmedMatch && newTransactionId !== undefined
        ? `Default cleanup: keep confirmed transaction ${numberAt(confirmedMatch, "id")}, fill its missing fields from the suggested patch, and after the owner approves delete new PROJECT transaction ${newTransactionId} with cleanup_camt_possible_duplicate.`
        : confirmedMatch
          ? `Default cleanup: keep confirmed transaction ${numberAt(confirmedMatch, "id")} as the booking of this bank movement. Approval creates this row too. After execute, remove the new row with cleanup_camt_possible_duplicate once the owner approves.`
          : "No automatic cleanup should happen yet; compare the old row and the CAMT row, choose the one with stronger bank-reference/source-document traceability with the owner, and delete the other only after the owner approves." +
            (newTransactionId === undefined ? " Approving the import plan creates the CAMT row too." : ""),
    };
  }

  // A recognized review_type only reaches this fallback when its required
  // payload (`item` for receipt_review/camt_possible_duplicate, `group` for
  // classification_group) is missing. That is a supplied-data problem, not an
  // unsupported type — telling the caller to change the type would be wrong.
  // `reviewType` here is exactly one of the SUPPORTED_REVIEW_TYPES literals (the
  // `.includes` guard validated it), so naming it is safe; the caller-supplied
  // `id` is never echoed into this unwrapped response.
  if (reviewType !== undefined && (SUPPORTED_REVIEW_TYPES as readonly string[]).includes(reviewType)) {
    const requiredPayloadKey = reviewType === "classification_group" ? "group" : "item";
    return {
      review_type: reviewType as ReviewResolutionResult["review_type"],
      status: "needs_answers",
      error: `This ${reviewType} review item is missing its required "${requiredPayloadKey}" payload.`,
      supported_review_types: [...SUPPORTED_REVIEW_TYPES],
      recommendation: `Re-emit this review item from its source tool with the "${requiredPayloadKey}" payload populated.`,
      compliance_basis: [],
      unresolved_questions: [
        `Re-emit this review item with its "${requiredPayloadKey}" payload so the ${reviewType} review can be actioned.`,
      ],
      suggested_workflow: undefined,
      suggested_tools: [],
      next_step_summary: "Supply the missing review payload before preparing any action.",
    };
  }

  // Genuinely foreign / unrecognized review_type. Emit a fixed, actionable
  // contract with NO caller-supplied value interpolated — the foreign type and
  // the id are untrusted text and this response is emitted unwrapped.
  return {
    review_type: "unknown",
    status: "unsupported_review_type",
    error: "This review item has an unsupported review_type.",
    supported_review_types: [...SUPPORTED_REVIEW_TYPES],
    recommendation: "Re-emit the item from its source tool with a supported review_type before preparing any action.",
    compliance_basis: [],
    unresolved_questions: [
      `Re-emit this review item with a supported type — one of ${SUPPORTED_REVIEW_TYPES.join(", ")}.`,
    ],
    suggested_workflow: undefined,
    suggested_tools: [],
    next_step_summary: "Correct the review type before preparing any action.",
  };
}

function prepareReviewAction(
  reviewItem: Record<string, unknown>,
  options: {
    saveAsRule?: boolean;
    ruleOverride?: Record<string, unknown>;
  } = {},
): ReviewActionPreparationResult {
  const resolution = resolveReviewItemPlan(reviewItem);
  const savesVatAnswer = options.saveAsRule === true && inputVatQuestion(resolution.unresolved_questions) !== undefined;
  const unresolvedQuestions = savesVatAnswer
    ? questionsLeftByRule(resolution.unresolved_questions, options.ruleOverride)
    : resolution.unresolved_questions;
  // The receipt's own supplier name is document text, so the owner's rule names the supplier explicitly.
  if (savesVatAnswer && unresolvedQuestions.length === 0 && !canonicalBusinessText(stringAt(options.ruleOverride ?? {}, "match") ?? "")) {
    unresolvedQuestions.push("What is the supplier's full name in e-arveldaja? Pass it as match in rule_override_json.");
  }
  if (unresolvedQuestions.length > 0) {
    return {
      status: "needs_answers",
      recommendation: resolution.recommendation,
      unresolved_questions: unresolvedQuestions,
      suggested_workflow: resolution.suggested_workflow,
      suggested_tools: resolution.suggested_tools,
      next_step_summary: resolution.next_step_summary,
    };
  }

  const reviewType = resolution.review_type;
  const item = recordAt(reviewItem, "item");
  const group = recordAt(reviewItem, "group");

  if (reviewType === "camt_possible_duplicate" && item) {
    const newTransactionId = numberAt(item, "new_transaction_api_id");
    const confirmedMatches = findConfirmedPossibleDuplicateMatches(item);
    const confirmedMatch = confirmedMatches.length === 1 ? confirmedMatches[0] : undefined;
    const keepTransactionId = confirmedMatch ? numberAt(confirmedMatch, "id") : undefined;
    if (newTransactionId !== undefined && keepTransactionId !== undefined) {
      const metadataNotKept = confirmedMatch ? recordAt(confirmedMatch, "metadata_not_kept") : undefined;
      const lostFields = metadataNotKept ? CAMT_READ_ONLY_BANK_FIELDS.filter(field => metadataNotKept[field] != null) : [];
      return {
        status: "ready_for_approval",
        recommendation: resolution.recommendation,
        unresolved_questions: [],
        proposed_action: {
          type: "tool_call",
          tool: "cleanup_camt_possible_duplicate",
          args: {
            keep_transaction_id: keepTransactionId,
            delete_transaction_id: newTransactionId,
            patch_missing_fields: extractTransactionPatchFields(
              confirmedMatch ? recordAt(confirmedMatch, "suggested_patch_missing_fields") : undefined,
            ),
          },
          approval_required: true,
        },
        suggested_workflow: resolution.suggested_workflow,
        suggested_tools: ["cleanup_camt_possible_duplicate"],
        ...(lostFields.length > 0 ? { metadata_not_kept: metadataNotKept } : {}),
        next_step_summary: `With approval, fill the missing CAMT metadata onto confirmed transaction ${keepTransactionId} where needed and then delete duplicate PROJECT transaction ${newTransactionId}.` +
          (lostFields.length > 0
            ? ` The statement's ${lostFields.join(" and ")} cannot be copied (read-only in the e-arveldaja API) and will not be on the kept transaction; tell the owner before approval.`
            : ""),
      };
    }
  }

  if (options.saveAsRule) {
    const mergedRuleOverride = mergeRuleOverrides(reviewItem, options.ruleOverride);
    // Canonicalize a marker-/whitespace-only wrapped vat_rate_dropdown to nothing
    // (mergedRuleOverride is a fresh object, safe to mutate): otherwise it would
    // pass the readiness guard below as the sole "concrete" field yet canonicalize
    // to "" at persist, reporting a ready/saved rule with no effective action.
    if (mergedRuleOverride && typeof mergedRuleOverride.vat_rate_dropdown === "string") {
      const cleanedVat = canonicalBusinessText(mergedRuleOverride.vat_rate_dropdown);
      if (cleanedVat) mergedRuleOverride.vat_rate_dropdown = cleanedVat;
      else delete mergedRuleOverride.vat_rate_dropdown;
    }
    // Prefer the resolved/normalized counterparty label over the raw OCR
    // `extracted.supplier_name` so a prompt-injected supplier name can't land
    // in `accounting-rules.md` as a rule match key unless the user types it in.
    // Canonicalize: the display_counterparty can be a sandbox-wrapped value
    // round-tripped from a wrapped classify/review response, so strip markers
    // before it becomes the proposed rule KEY (saveAutoBookingRule canonicalizes
    // again at persist, but the proposed/echoed key must also be marker-free).
    const rawMatch = stringAt(mergedRuleOverride ?? {}, "match") ??
      stringAt(item ?? {}, "display_counterparty") ??
      stringAt(group ?? {}, "display_counterparty");
    const match = rawMatch !== undefined ? canonicalBusinessText(rawMatch) || undefined : undefined;
    const category = stringAt(mergedRuleOverride ?? {}, "category") ??
      stringAt(group ?? {}, "category");
    if (match) {
      const ruleArgs: Record<string, unknown> = {
        match,
        ...(category ? { category } : {}),
      };
      // The rule-override store uses the legacy singular field names, but the
      // outbound args target the public save_auto_booking_rule tool, whose
      // account params were pluralized (purchase_accounts_id / liability_accounts_id)
      // in the 1.0 contract pass. Read internal, emit the public param name.
      for (const key of [
        "purchase_article_id",
        "purchase_account_id",
        "purchase_account_dimensions_id",
        "liability_account_id",
        "vat_rate_dropdown",
        "reversed_vat_id",
        "reason",
      ]) {
        const value = (mergedRuleOverride ?? {})[key];
        if (value !== undefined) {
          // Canonicalize the echoed free-text so proposed_action.args carries no
          // sandbox marker (persistence is protected again in saveAutoBookingRule).
          const cleaned = (key === "reason" || key === "vat_rate_dropdown") && typeof value === "string"
            ? canonicalBusinessText(value)
            : value;
          ruleArgs[PUBLIC_RULE_ARG_NAME[key] ?? key] = cleaned;
        }
      }
      const hasConcreteRuleField = hasConcreteRuleOverrideField(mergedRuleOverride);
      return {
        status: hasConcreteRuleField ? "ready_for_approval" : "no_direct_action",
        recommendation: resolution.recommendation,
        unresolved_questions: [],
        proposed_action: hasConcreteRuleField
          ? {
              type: "rule_save",
              tool: "save_auto_booking_rule",
              args: ruleArgs,
              approval_required: true,
            }
          : undefined,
        suggested_workflow: resolution.suggested_workflow,
        suggested_tools: ["save_auto_booking_rule"],
        next_step_summary: hasConcreteRuleField
          ? `With approval, save this stable treatment into ${getAccountingRulesPath()} so the same counterparty needs fewer questions next time.${savesVatAnswer ? " Then run the batch again: this bill follows the rule." : ""}`
          : "A rule could be saved here, but at least one concrete booking field still needs to be chosen first.",
      };
    }
  }

  return {
    status: "no_direct_action",
    recommendation: resolution.recommendation,
    unresolved_questions: [],
    suggested_workflow: resolution.suggested_workflow,
    suggested_tools: resolution.suggested_tools,
    next_step_summary: resolution.next_step_summary,
  };
}

const accountingInboxInputShape = {
  workspace_path: z.string().optional().describe("Optional folder to scan. Defaults to the current workspace."),
  max_depth: z.number().int().min(0).max(MAX_SCAN_DEPTH).optional().describe("Optional scan depth (default 2, max 4)."),
  bank_account_dimension_id: z.number().optional().describe("Optional default bank account dimension for receipt suggestions and for CAMT statements whose IBAN does not name one bank account (a statement IBAN that does keeps its own account)."),
  receipt_matching_dimension_id: z.number().optional().describe("Optional bank account dimension to use specifically for receipt matching suggestions."),
  wise_account_dimension_id: z.number().optional().describe("Optional bank account dimension to use specifically for Wise suggestions."),
  wise_inter_account_dimension_id: z.number().optional().describe("Optional own bank account dimension that Wise transfers go to and from (answers the wise_inter_account_dimension_id question; becomes the Wise step's inter_account_dimension_id). Ignored unless it is one of the other bank accounts."),
};

type AccountingInboxToolParams = {
  workspace_path?: string;
  max_depth?: number;
  bank_account_dimension_id?: number;
  receipt_matching_dimension_id?: number;
  wise_account_dimension_id?: number;
  wise_inter_account_dimension_id?: number;
};

// Reduce the review/decision rows of a v1 workflow envelope to safe, inert
// workflow-state detail rows for the workflow handle. Fail-closed: any row that
// cannot be reduced to the allowlisted public shape is skipped, never thrown.
// Values are stored RAW (the page tool sandboxes on read, like every other
// store), so nothing here re-wraps already-sandboxed text.
function workflowStateDetailItems(workflow: unknown): PublicWorkflowStateDetail[] {
  if (!isRecord(workflow)) return [];
  const rows = [...arrayAt(workflow, "needs_review"), ...arrayAt(workflow, "needs_decision")];
  const items: PublicWorkflowStateDetail[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const candidate: Record<string, unknown> = {};
    const itemId = stringAt(row, "item_id") ?? stringAt(row, "id");
    if (itemId !== undefined) candidate.item_id = itemId;
    const code = stringAt(row, "code");
    if (code !== undefined) candidate.code = code;
    const message = stringAt(row, "summary") ?? stringAt(row, "message") ?? stringAt(row, "question");
    if (message !== undefined) candidate.message = message;
    const severity = stringAt(row, "severity");
    if (severity !== undefined) candidate.severity = severity;
    const status = stringAt(row, "status");
    if (status !== undefined) candidate.status = status;
    if (Object.keys(candidate).length === 0) continue;
    try { items.push(createPublicWorkflowStateDetail(candidate)); } catch { /* skip unrepresentable rows */ }
  }
  return items;
}

// Route the emitted v1 workflow envelope to the profile-appropriate output.
// Guided/guided-sales receive the compact `workflow_action_v2` envelope backed by
// a scope-bound workflow handle (the page reference stays latent until guided
// adopts get_workflow_page); standard/full receive the exact same v1 object,
// byte-for-byte. A workflow handle never records or implies approval.
// The accounting_inbox input that answers each bank-dimension question.
const QUESTION_ANSWER_INPUTS: Readonly<Record<string, string>> = {
  camt_accounts_dimensions_id: "bank_account_dimension_id",
  wise_accounts_dimensions_id: "wise_account_dimension_id",
  wise_inter_account_dimension_id: "wise_inter_account_dimension_id",
  receipt_accounts_dimensions_id: "receipt_matching_dimension_id",
};

function emitWorkflowEnvelope(
  v1Workflow: unknown,
  runtimeSafetyContext: RuntimeSafetyContext,
  rerunArgs: Record<string, unknown> = {},
): unknown {
  if (!isRecord(v1Workflow)) return v1Workflow;
  // Standard/full discard the v2 projection, so skip the detail-item reduction and
  // the store round-trip entirely for them — their output stays byte-identical v1.
  if (!isGuidedProfile(currentToolProfile())) return v1Workflow;
  try {
    return projectWorkflowResponse(
      v1Workflow as unknown as WorkflowEnvelope,
      runtimeSafetyContext.workflowStateStore,
      {
        items: workflowStateDetailItems(v1Workflow),
        questionRerun: { tool: "accounting_inbox", args: rerunArgs, inputs: QUESTION_ANSWER_INPUTS },
      },
    );
  } catch {
    // A workflow-state store failure (e.g. workflow_state_capacity_exceeded) must
    // never fail the guided tool call: degrade to the plain v1 envelope (no
    // workflow_handle). The normal path still always mints a handle and emits v2.
    return v1Workflow;
  }
}

/**
 * The v1 workflow's needs_review repeats every autopilot.needs_accountant_review
 * item verbatim. Keep each repeated item as a reference ({id, source, summary})
 * to the autopilot entry; the envelope's actions were already built from the
 * full items. Items without an id, and the guided v2 projection, are unchanged.
 */
function dedupeAutopilotReviewItems(workflow: unknown, publicAutopilot: Record<string, unknown>): unknown {
  if (!isRecord(workflow) || !Array.isArray(workflow.needs_review)) return workflow;
  const autopilotIds = new Set(arrayAt(publicAutopilot, "needs_accountant_review")
    .map(item => (isRecord(item) ? stringAt(item, "id") : undefined))
    .filter((id): id is string => id !== undefined));
  if (autopilotIds.size === 0) return workflow;
  return {
    ...workflow,
    needs_review: workflow.needs_review.map(item => {
      const id = isRecord(item) ? stringAt(item, "id") : undefined;
      return id !== undefined && autopilotIds.has(id)
        ? { id, source: stringAt(item as Record<string, unknown>, "source"), summary: stringAt(item as Record<string, unknown>, "summary"), see: "autopilot.needs_accountant_review" }
        : item;
    }),
  };
}

/** Presentation-only connected-source offers, outside the workflow envelope and every plan. */
function inboxSourceUpdates(api: ApiContext, prepared: PreparedInboxData, exposure: ToolExposureConfig) {
  return buildSourceUpdates(api, lightyearToolsVisible(exposure)
    ? { fileAccounts: prepared.lightyearFiles.flatMap(file => lightyearAccountFromFileName(file.path) ?? []) }
    : null);
}

async function buildAccountingInboxScanResponse(
  api: ApiContext,
  params: AccountingInboxToolParams,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const prepared = await prepareAccountingInbox(api, runtimeSafetyContext, params);
  const references = inboxReferences(runtimeSafetyContext);
  const payload = buildPreparedInboxPayload(prepared, references, exposure);
  Object.assign(payload, references.note());
  // §7: presentation-only LHV MCP pointer, outside the workflow state.
  const tips = await takeLhvMcpTip(api);
  const sourceUpdates = await inboxSourceUpdates(api, prepared, exposure);

  return {
    content: [{
      type: "text",
      text: toMcpJson({
        ...payload,
        // The double remapHiddenGranularWorkflowEnvelope is intentional and idempotent:
        // buildWorkflowEnvelope already remaps for guided/guided-sales, and a second
        // pass here is a no-op (no blocked actions remain after the first) while still
        // covering standard/full, which build the envelope unremapped.
        workflow: emitWorkflowEnvelope(
          remapHiddenGranularWorkflowEnvelope(workflowFromAccountingInboxPayload(payload)),
          runtimeSafetyContext,
          { mode: "scan", ...params },
        ),
        ...(tips !== undefined ? { tips } : {}),
        ...(sourceUpdates !== undefined ? { source_updates: sourceUpdates } : {}),
      }),
    }],
  };
}

async function buildAccountingInboxDryRunResponse(
  api: ApiContext,
  params: AccountingInboxToolParams,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const prepared = await prepareAccountingInbox(api, runtimeSafetyContext, params);
  const operations = createAccountingOperations(api, runtimeSafetyContext);
  const autopilot = await runAccountingInboxDryRunPipeline({ prepared, operations });
  // A step of a CAMT / Wise tool gets its file reference the way detected_inputs
  // does (bank_input on guided profiles); the step keeps naming the tool that ran.
  const guided = isGuidedProfile(currentToolProfile());
  const references = inboxReferences(runtimeSafetyContext);
  const publicStepResult = (step: typeof autopilot.executed_steps[number]) => ({
    ...step,
    purpose: sandboxExternalText(step.purpose),
    summary: sandboxExternalText(step.summary),
    suggested_args: publicSuggestedArgs(step.tool, guided, step.suggested_args, references, prepared.camtDigestBindings),
    source_documents: publicSourceDocuments(step.suggested_args),
  });
  const publicAutopilot: Record<string, unknown> = {
    ...autopilot,
    executed_steps: autopilot.executed_steps.map(publicStepResult),
    skipped_steps: autopilot.skipped_steps.map(publicStepResult),
    needs_one_decision: autopilot.needs_one_decision.map(item => publicFollowUp(item, references)),
    needs_accountant_review: autopilot.needs_accountant_review.map(item => publicFollowUp(item, references)),
  };
  const preparedPayload = buildPreparedInboxPayload(prepared, references, exposure);
  preparedPayload.next_question = autopilot.next_question
    ? publicFollowUp(autopilot.next_question, references)
    : undefined;
  const nextProjection = autopilot.next_recommended_action
    ? projectPublicRecommendedSteps([autopilot.next_recommended_action], references, exposure, prepared.camtDigestBindings)
    : { steps: [] as RecommendedStep[] };
  const nextRecommendedAction = nextProjection.steps[0];
  if (!isRecord(preparedPayload.blocker)) {
    preparedPayload.next_recommended_action = nextRecommendedAction;
    if (nextProjection.blocked) {
      Object.assign(preparedPayload, blockedProjectionFields(nextProjection.blocked));
      preparedPayload.recommended_steps = nextProjection.steps;
    }
  }
  publicAutopilot.next_recommended_action = preparedPayload.next_recommended_action;
  Object.assign(preparedPayload, references.note());

  const payload = {
    ...references.note(),
    prepared_inbox: preparedPayload,
    autopilot: publicAutopilot,
    ...(isRecord(preparedPayload.blocker)
      ? {
          status: "needs_review",
          blocker: preparedPayload.blocker,
          accounting_proposal: preparedPayload.accounting_proposal,
          accounting_proposals: preparedPayload.accounting_proposals,
          safe_action_context: preparedPayload.safe_action_context,
          suggested_tools: ["get_setup_instructions"],
          next_actions: preparedPayload.next_actions,
        }
      : {}),
  };
  const workflow = dedupeAutopilotReviewItems(emitWorkflowEnvelope(
    remapHiddenGranularWorkflowEnvelope(workflowFromAccountingInboxPayload(payload)),
    runtimeSafetyContext,
    { mode: "dry_run", ...params },
  ), publicAutopilot);
  const sourceUpdates = await inboxSourceUpdates(api, prepared, exposure);

  return {
    content: [{
      type: "text",
      text: toMcpJson({
        ...payload,
        workflow,
        ...(sourceUpdates !== undefined ? { source_updates: sourceUpdates } : {}),
      }),
    }],
  };
}

const reviewResolutionAssistantGuidance = [
  "Start with the recommendation and keep the conversation recommendation-first.",
  "Ask only unresolved_questions, and only if the payload itself does not already answer them.",
  "Do not execute any mutating follow-up without explicit approval.",
];

const reviewActionAssistantGuidance = [
  "If proposed_action is present, ask for explicit approval before executing it.",
  "If status is needs_answers, gather only unresolved_questions before preparing the action again.",
  "Prefer saving a rule only after the treatment has been confirmed as stable and repeatable.",
];

function parseRequiredJsonObject(input: unknown, label: string): Record<string, unknown> {
  if (input === undefined) {
    throw new Error(`"${label}" is required`);
  }
  return parseJsonObject(input, label);
}

function buildReviewResolutionResponse(
  reviewItem: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }> } {
  const resolution = resolveReviewItemPlan(reviewItem);
  const sandboxed = sandboxReviewFields(resolution) as ReviewResolutionResult;
  const publicResolution: ReviewResolutionResult = {
    ...sandboxed,
    // These fields are selected from server-owned literals, never echoed from
    // the caller. Keep the machine contract directly consumable.
    review_type: resolution.review_type,
    status: resolution.status,
    suggested_workflow: resolution.suggested_workflow,
    suggested_tools: resolution.suggested_tools,
    next_step_summary: resolution.next_step_summary,
    error: resolution.error,
    supported_review_types: resolution.supported_review_types,
  };

  const projectedTools = (publicResolution.suggested_tools ?? []).map((tool) =>
    projectActionForCurrentProfile({
      kind: "tool_call",
      label: `Use ${tool}`,
      why: publicResolution.next_step_summary,
      tool,
      args: {},
      approval_required: true,
    })
  );
  const blockedTools = projectedTools.filter((projected) => isRecord(projected) && projected.status === "needs_review");
  if (blockedTools.length > 0) {
    const accountingProposals = blockedTools.map((blocked) => (blocked as Record<string, unknown>).proposal);
    const safeActionContext = projectedTools.filter((projected) => !(isRecord(projected) && projected.status === "needs_review"));
    const firstBlocked = blockedTools[0] as Record<string, unknown>;
    return {
      content: [{
        type: "text",
        text: toMcpJson({
          ...publicResolution,
          status: "needs_review",
          blocker: firstBlocked.blocker,
          accounting_proposal: accountingProposals[0],
          accounting_proposals: accountingProposals,
          safe_action_context: safeActionContext,
          suggested_tools: ["get_setup_instructions"],
          next_actions: firstBlocked.next_actions,
          next_step_summary: (firstBlocked.blocker as Record<string, unknown>).message,
          assistant_guidance: reviewResolutionAssistantGuidance,
        }),
      }],
    };
  }
  publicResolution.suggested_tools = projectedTools.map((projected, index) =>
    isRecord(projected) && typeof projected.tool === "string"
      ? projected.tool
      : publicResolution.suggested_tools![index]!
  );

  return {
    content: [{
      type: "text",
      text: toMcpJson({
        ...publicResolution,
        assistant_guidance: reviewResolutionAssistantGuidance,
      }),
    }],
  };
}

function buildReviewActionResponse(
  reviewItem: Record<string, unknown>,
  options: {
    saveAsRule?: boolean;
    ruleOverride?: Record<string, unknown>;
  } = {},
): { content: Array<{ type: "text"; text: string }> } {
  const prepared = prepareReviewAction(reviewItem, options);
  const sandboxed = sandboxReviewFields(prepared) as ReviewActionPreparationResult;
  const publicPrepared: ReviewActionPreparationResult = {
    ...sandboxed,
    status: prepared.status,
    suggested_workflow: prepared.suggested_workflow,
    suggested_tools: prepared.suggested_tools,
    next_step_summary: prepared.next_step_summary,
    ...(prepared.proposed_action && sandboxed.proposed_action
      ? {
          proposed_action: {
            ...sandboxed.proposed_action,
            type: prepared.proposed_action.type,
            tool: prepared.proposed_action.tool,
            approval_required: prepared.proposed_action.approval_required,
          },
        }
      : {}),
  };

  const projectedAction = publicPrepared.proposed_action
    ? projectActionForCurrentProfile({
        ...publicPrepared.proposed_action,
        kind: "tool_call",
        label: `Use ${publicPrepared.proposed_action.tool}`,
        why: publicPrepared.next_step_summary,
        tool: publicPrepared.proposed_action.tool,
        args: isRecord(publicPrepared.proposed_action.args) ? publicPrepared.proposed_action.args : {},
        approval_required: publicPrepared.proposed_action.approval_required,
      })
    : undefined;
  if (isRecord(projectedAction) && projectedAction.status === "needs_review") {
    return {
      content: [{
        type: "text",
        text: toMcpJson({
          ...publicPrepared,
          status: "needs_review",
          blocker: projectedAction.blocker,
          accounting_proposal: projectedAction.proposal,
          proposed_action: undefined,
          suggested_tools: ["get_setup_instructions"],
          next_actions: projectedAction.next_actions,
          assistant_guidance: reviewActionAssistantGuidance,
        }),
      }],
    };
  }

  return {
    content: [{
      type: "text",
      text: toMcpJson({
        ...publicPrepared,
        assistant_guidance: reviewActionAssistantGuidance,
      }),
    }],
  };
}

// --- server-executed owner-expense continuation (plan-gated mutation) --------
//
// The ONLY mutating path in continue_accounting_workflow. Everything below is
// confined to receipt_review items classified owner_paid_expense_reimbursement
// that additionally carry the reviewed booking params under item.owner_expense.
// Every OTHER review type stays read-only (planning-only), unchanged.

function isOwnerExpenseReviewItem(reviewItem: Record<string, unknown>): boolean {
  if (stringAt(reviewItem, "review_type") !== "receipt_review") return false;
  const item = recordAt(reviewItem, "item");
  return item !== undefined && stringAt(item, "classification") === "owner_paid_expense_reimbursement";
}

// The answer shape of an owner-expense review item: every answer lives under
// review_item_json.item.owner_expense and is resent with action='prepare_action'.
// The booking fields below are required; payable_account is required too (no
// silent default — the owner debt may sit on the default 2110 or on a
// per-person account such as 1360). Each review follow-up question is answered
// on its own under question_answers[question_id]; vat_deduction_mode is the
// booking decision those questions feed and answers none of them by itself.
const OWNER_EXPENSE_ANSWER_QUESTIONS: Readonly<Record<string, string>> = {
  owner_client_id: "Which owner paid this expense? Give the owner's e-arveldaja client id (owner_client_id).",
  effective_date: "What is the expense date (effective_date, YYYY-MM-DD)?",
  description: "What short description should the journal carry (description)?",
  net_amount: "What is the net amount without VAT, in EUR (net_amount)?",
  vat_rate: "What VAT rate is on the receipt, as a decimal fraction (vat_rate, e.g. 0.24; 0 when there is no VAT)?",
  expense_account: "Which expense account should be debited (expense_account)?",
  payable_account: `Which account holds the debt to the owner (payable_account)? The server default is ${DEFAULT_OWNER_PAYABLE_ACCOUNT}; confirm it or name the company's owner-payable account. When that account has dimensions (one per person or lender, such as 1360), also give payable_account_dimension_id.`,
};

const OWNER_EXPENSE_VAT_ANSWER_QUESTION =
  "Given the answers to the review questions, how is the input VAT deducted (vat_deduction_mode)? 'full' (business use, VAT deductible), 'partial' (with deductible_vat_amount), or 'none' (VAT not deductible).";

interface OwnerExpenseMissingAnswer {
  field: string;
  question: string;
  question_id?: string;
  expected_answer?: string;
}

interface OwnerExpenseAnswers {
  decisions: Record<string, boolean>;
  // Present only when every required booking field is supplied.
  params?: OwnerExpenseReimbursementParams;
  missing: OwnerExpenseMissingAnswer[];
  // Review questions answered `false`: the question's premise does not hold.
  blocked: OwnerExpenseMissingAnswer[];
}

function parseVatDeductionMode(value: string | undefined): "none" | "full" | "partial" | undefined {
  return value === "none" || value === "full" || value === "partial" ? value : undefined;
}

const OWNER_EXPENSE_QUESTION_ANSWER_SHAPE =
  "true, false, or { \"answer\": true|false, \"note\": \"optional text\" }. A plain text answer is not accepted. Depending on the question, an answer can block the booking or limit the VAT deduction to 'partial'/'none'.";

// The decision of one review-question answer: only a boolean, or an object with
// a boolean `answer`, decides it. The object's `note` is never interpreted.
function ownerExpenseQuestionDecision(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (isRecord(value) && typeof value.answer === "boolean") return value.answer;
  return undefined;
}

// Stable id of one review follow-up question: a hash of its canonical text, so
// a sandbox-wrapped round trip of the same question keeps the same id.
function ownerExpenseQuestionId(question: string): string {
  return `q_${createHash("sha256").update(desandboxText(question).trim()).digest("hex").slice(0, 12)}`;
}

// Read the owner-expense answers from item.owner_expense and list what is still
// missing. A needs_answers item reaches ready exactly when `missing` and
// `blocked` are both empty.
async function readOwnerExpenseAnswers(api: ApiContext | undefined, reviewItem: Record<string, unknown>, supplied: readonly string[]): Promise<OwnerExpenseAnswers> {
  const item = recordAt(reviewItem, "item");
  const oe = (item !== undefined ? recordAt(item, "owner_expense") : undefined) ?? {};

  const owner_client_id = numberAt(oe, "owner_client_id");
  const rawDate = stringAt(oe, "effective_date");
  const effective_date = rawDate && isStrictDate(rawDate) ? rawDate : undefined;
  const description = stringAt(oe, "description");
  const net_amount = numberAt(oe, "net_amount");
  const vat_rate = numberAt(oe, "vat_rate");
  const expense_account = numberAt(oe, "expense_account");
  const payable_account = numberAt(oe, "payable_account");
  const vat_deduction_mode = parseVatDeductionMode(stringAt(oe, "vat_deduction_mode"));
  const followUpQuestions = [...supplied];
  if (api && expense_account !== undefined) {
    const account = (await api.readonly.getAccounts({ fresh: true })).find(entry => entry.id === expense_account);
    const derived = buildOwnerExpenseVatReviewGuidance({
      description: desandboxText(description ?? ""),
      accountName: account?.name_est ?? account?.name_eng,
    });
    const known = new Set(supplied.map(ownerExpenseQuestionId));
    followUpQuestions.push(...derived.follow_up_questions.filter(question => !known.has(ownerExpenseQuestionId(question))));
  }
  const required: Record<string, unknown> = {
    owner_client_id, effective_date, description, net_amount, vat_rate, expense_account, payable_account,
  };
  const missing: OwnerExpenseMissingAnswer[] = Object.entries(required)
    .filter(([, value]) => value === undefined)
    .map(([field]) => ({ field, question: OWNER_EXPENSE_ANSWER_QUESTIONS[field]! }));

  // Every review question needs its own structured decision: `true`/`false`
  // (or `{ answer, note? }`). Free text is never interpreted as a decision — a
  // plain string ("No, personal use") leaves the question open. What a decision
  // means comes from the server-owned question semantics: it proceeds, limits
  // the VAT deduction, or blocks. A question without server semantics blocks
  // on "no" (conservative); a "yes" to it proceeds.
  const questionAnswers = recordAt(oe, "question_answers") ?? {};
  const decisions: Record<string, boolean> = {};
  const blocked: OwnerExpenseMissingAnswer[] = [];
  const vatLimiting: OwnerExpenseMissingAnswer[] = [];
  const vatExcluded: OwnerExpenseMissingAnswer[] = [];
  for (const question of followUpQuestions) {
    const questionId = ownerExpenseQuestionId(question);
    const entry = { field: `question_answers.${questionId}`, question_id: questionId, question };
    const decision = ownerExpenseQuestionDecision(Object.hasOwn(questionAnswers, questionId) ? questionAnswers[questionId] : undefined);
    if (decision === undefined) {
      missing.push({ ...entry, expected_answer: OWNER_EXPENSE_QUESTION_ANSWER_SHAPE });
      continue;
    }
    decisions[questionId] = decision;
    const semantics = ownerExpenseQuestionEffect(desandboxText(question).trim());
    const effect = decision
      ? semantics?.on_true ?? "proceed"
      : semantics?.on_false ?? "block";
    if (effect === "block") blocked.push(entry);
    else if (effect === "limit_vat") vatLimiting.push(entry);
    else if (effect === "no_vat") vatExcluded.push(entry);
  }
  // A VAT-excluding answer allows only vat_deduction_mode 'none'.
  if (vatExcluded.length > 0 && vat_deduction_mode !== undefined && vat_deduction_mode !== "none") {
    missing.push({
      field: "vat_deduction_mode",
      question: `vat_deduction_mode '${vat_deduction_mode}' conflicts with the answer to review question(s) ${vatExcluded.map(entry => entry.question_id).join(", ")}: this input VAT is not deductible at all (KMS § 30 lg 1, e.g. guest reception or staff consumption). Use 'none'.`,
    });
  }
  // A VAT-limiting answer rules out a full deduction.
  if (vatLimiting.length > 0 && vatExcluded.length === 0 && vat_deduction_mode === "full") {
    missing.push({
      field: "vat_deduction_mode",
      question: `vat_deduction_mode 'full' conflicts with the answer to review question(s) ${vatLimiting.map(entry => entry.question_id).join(", ")}, which limit the input-VAT deduction (KMS § 29 lg 4, § 30 lg 1–4, § 32). Use 'partial' with deductible_vat_amount (e.g. the 50% passenger-car cap or the business share) or 'none'.`,
    });
  }
  if (followUpQuestions.length > 0 && vat_deduction_mode === undefined) {
    missing.push({ field: "vat_deduction_mode", question: OWNER_EXPENSE_VAT_ANSWER_QUESTION });
  }
  if (
    owner_client_id === undefined || effective_date === undefined || description === undefined ||
    net_amount === undefined || vat_rate === undefined || expense_account === undefined ||
    payable_account === undefined
  ) {
    return { missing, blocked, decisions };
  }

  const vat_amount = numberAt(oe, "vat_amount");
  const deductible_vat_amount = numberAt(oe, "deductible_vat_amount");
  const vat_account = numberAt(oe, "vat_account");
  const document_number = stringAt(oe, "document_number");
  const expense_account_dimension_id = numberAt(oe, "expense_account_dimension_id");
  const payable_account_dimension_id = numberAt(oe, "payable_account_dimension_id");

  return {
    missing,
    blocked,
    decisions,
    params: {
      owner_client_id,
      effective_date,
      description,
      net_amount,
      vat_rate,
      expense_account,
      payable_account,
      ...(vat_amount !== undefined ? { vat_amount } : {}),
      ...(vat_deduction_mode !== undefined ? { vat_deduction_mode } : {}),
      ...(deductible_vat_amount !== undefined ? { deductible_vat_amount } : {}),
      ...(vat_account !== undefined ? { vat_account } : {}),
      ...(document_number !== undefined ? { document_number } : {}),
      ...(expense_account_dimension_id !== undefined ? { expense_account_dimension_id } : {}),
      ...(payable_account_dimension_id !== undefined ? { payable_account_dimension_id } : {}),
    },
  };
}

// An account with dimensions takes entries only on one of them. When the answers
// name such an account without its dimension, ask for it (listing the account's
// dimensions) instead of preparing a journal the API would refuse.
async function missingDimensionAnswers(api: ApiContext, params: OwnerExpenseReimbursementParams): Promise<OwnerExpenseMissingAnswer[]> {
  const dimensions = (await api.readonly.getAccountDimensions({ fresh: true })).filter(dimension => dimension.is_deleted !== true);
  const missing: OwnerExpenseMissingAnswer[] = [];
  const ask = (account: number, given: number | undefined, field: string, role: string) => {
    if (given !== undefined) return;
    const own = dimensions.filter(dimension => dimension.accounts_id === account);
    if (own.length === 0) return;
    const listed = own.map(dimension => `${dimension.id} (${dimension.title_est ?? dimension.title_eng ?? "untitled"})`).join(", ");
    missing.push({ field, question: `Account ${account} (${role}) has dimensions, so the entry must name one. Which dimension (${field})? Dimensions of ${account}: ${listed}.` });
  };
  ask(params.expense_account, params.expense_account_dimension_id, "expense_account_dimension_id", "expense");
  ask(params.payable_account ?? DEFAULT_OWNER_PAYABLE_ACCOUNT, params.payable_account_dimension_id, "payable_account_dimension_id", "debt to the owner");
  return missing;
}

function replacementJournal(reviewItem: Record<string, unknown>) {
  const owner = recordAt(recordAt(reviewItem, "item") ?? {}, "owner_expense");
  return owner ? numberAt(owner, "replaces_deleted_journal_id") : undefined;
}

function exceedsCarCap(answers: OwnerExpenseAnswers, projection: OwnerExpenseJournalProjection) {
  return answers.decisions[ownerExpenseQuestionId(Q_OWNER_CAR_M1)] === true &&
    answers.decisions[ownerExpenseQuestionId(Q_OWNER_CAR_PRIVATE_USE_EXCLUDED)] === false &&
    Math.round(100 * projection.deductible_vat_amount) * 2 > Math.round(100 * projection.vat_amount);
}

// Bind the effective post-validation journal and rederive it from fresh state before writing.
function ownerExpenseProjectionFingerprint(projection: OwnerExpenseJournalProjection): PlanRecord {
  return stripUndefinedDeep({ action: "owner_expense_reimbursement", ...projection }) as PlanRecord;
}

// The whole journal, for the approval card. Every material value is shown —
// journal date, document number, currency, the resolved VAT deduction mode and
// its deductible/non-deductible split, the VAT/expense/payable accounts, and the
// full D/C posting list with each posting's purpose — so approval is informed.
// Receipt/OCR-origin free text (description, document number) stays sandboxed on
// output; the numeric ledger effect is trusted server-derived data.
function ownerExpenseBookingPreview(projection: OwnerExpenseJournalProjection): Record<string, unknown> {
  const p = projection;
  return {
    journal_date: p.journal_date,
    document_number: p.document_number === null ? null : sandboxExternalText(p.document_number),
    currency: p.currency,
    owner_client_id: p.owner_client_id,
    description: sandboxExternalText(p.title),
    net_amount: p.net_amount,
    vat_rate: p.vat_rate,
    vat_amount: p.vat_amount,
    vat_deduction_mode: p.vat_deduction_mode,
    deductible_vat_amount: p.deductible_vat_amount,
    non_deductible_vat_amount: p.non_deductible_vat_amount,
    vat_account: p.vat_account,
    expense_account: p.expense_account,
    expense_debit_amount: p.expense_debit_amount,
    payable_account: p.payable_account,
    payable_account_dimension_id: p.payable_account_dimension_id,
    total: p.total,
    vat_registered_company: p.vat_registered,
    postings: p.postings.map(posting => ({
      side: posting.side,
      account_id: posting.account_id,
      dimension_id: posting.dimension_id,
      amount: posting.amount,
      purpose: posting.purpose,
    })),
  };
}

// The original batch's hold remains binding. Omitted notes cannot prove coverage:
// independently parse the receipt before issuing a handle and again before booking.
function ownerExpensePageCoverageHeld(reviewItem: Record<string, unknown>): boolean {
  const item = recordAt(reviewItem, "item");
  if (item === undefined) return false;
  const signals = recordAt(item, "llm_fallback")?.confidence_signals;
  if (Array.isArray(signals) && signals.includes("page_coverage_incomplete")) return true;
  const notes = item.notes;
  return Array.isArray(notes) && notes.some(note => typeof note === "string" && desandboxText(note).startsWith("page_coverage_incomplete"));
}

// #65 part 3: the batch read a gross, VAT or date word with low OCR confidence
// (low_field_ocr_confidence). The owner-expense answers carry the values, so this
// is reported, not held. The warning is server-authored: only the field names are
// taken from the batch note (the review item is caller-supplied text).
const LOW_FIELD_OCR_NOTE_FIELDS: Record<string, string> = { gross: "total_gross", VAT: "total_vat", "invoice date": "invoice_date" };

function ownerExpenseLowFieldOcrWarning(reviewItem: Record<string, unknown>): string | undefined {
  const item = recordAt(reviewItem, "item");
  if (item === undefined) return undefined;
  const notes = Array.isArray(item.notes) ? item.notes : [];
  const note = notes
    .map(entry => typeof entry === "string" ? desandboxText(entry) : "")
    .find(entry => entry.startsWith("low_field_ocr_confidence"));
  const signals = recordAt(item, "llm_fallback")?.confidence_signals;
  if (note === undefined && !(Array.isArray(signals) && signals.includes("low_field_ocr_confidence"))) return undefined;
  const named = /and the (.+?) (?:was|were) read with low confidence/.exec(note ?? "")?.[1]?.split(", ") ?? [];
  const fields = named.map(name => LOW_FIELD_OCR_NOTE_FIELDS[name]).filter((field): field is string => field !== undefined);
  return creationGatingSignalWarning("low_field_ocr_confidence", { low_field_ocr_confidence_fields: fields });
}

const OWNER_EXPENSE_PAGE_COVERAGE_MESSAGE = "This receipt was held because not every page of its document was read (page_coverage_incomplete). Answering the VAT or business-use questions does not clear that. Re-read the whole document (rerun receipt_batch on the complete file) and review the fresh result before preparing an owner-expense journal. Nothing was prepared or written.";

async function checkOwnerExpenseReceipt(
  api: ApiContext, reviewItem: Record<string, unknown>, runtime: RuntimeSafetyContext, approved?: ExecutionPlanInput,
): Promise<{ identity: PlanRecord; digest: string; binding: PlanRecord; evidence: OwnerReceiptEvidence; warning?: string; decimalWarning?: string } | { error: CallToolResult }> {
  const file = recordAt(recordAt(reviewItem, "item") ?? {}, "file") ?? {};
  const ref = stringAt(file, "file_ref");
  // Never recover from a stale or wrong-scope reference via a display path.
  const unavailable = () => ({ error: ownerExpenseError("owner_expense_source_unavailable",
    "Could not verify the original receipt. For an expired reference rerun receipt_batch in dry_run mode on the same folder. Verify the fresh receipt against the original before carrying answers to its new item.file.file_ref. If the reference store is at capacity, wait up to ten minutes and review a smaller selection. Nothing was booked.") });
  const drift = () => ({ error: ownerExpenseError("plan_drift",
    "The receipt, extracted values or OCR warnings changed after preparation. Review the original and prepare the journal again.") });
  if (ref === undefined && file.file_reference_capacity_exceeded === true) {
    return { error: ownerExpenseError("file_reference_capacity_exceeded",
      "The receipt has no bound reference. Wait up to ten minutes and rerun receipt_batch for a smaller selection before preparing this journal.") };
  }
  if (!ref || file.path !== undefined) return unavailable();
  const source = { file_ref: ref };
  const operation = FILE_REFERENCE_OPERATIONS.receipt;
  try {
    // At prepare, only a content-bound receipt from a server review qualifies.
    // At execute, only that exact reference can use its private plan binding.
    const stored = storedSourceBindings(approved?.privatePayload)[0];
    if (approved) {
      if (!isRecord(stored) || stored.file_ref !== ref || approved.sourceIdentities.length !== 1) return drift();
    } else if (!runtime.fileReferenceStore.resolveBound(ref, { kind: "file", operation }).expectedSha256) {
      return unavailable();
    }
    const snapshot = await capturePlanBoundFileInputSnapshot(source, stored, {
      runtimeSafetyContext: runtime, operation,
      allowedExtensions: INVOICE_DOCUMENT_EXTENSIONS, maxSize: MAX_INVOICE_DOCUMENT_SIZE,
    });
    if (approved && canonicalPlanJson(approved.sourceIdentities[0]!.source) !== canonicalPlanJson(snapshot.identity)) {
      return drift();
    }
    const binding = planBoundFileReference(source, snapshot, operation);
    if (!binding) return unavailable();
    const material = await materializeSnapshot(snapshot, source, runtime);
    try {
      const parsed = await parseDocument(material.path);
      if (!parsed.result?.pages?.length || parsed.ocrPartialFailure || pageCoverageGap(parsed)) {
        return { error: ownerExpenseError("page_coverage_incomplete", OWNER_EXPENSE_PAGE_COVERAGE_MESSAGE) };
      }
      // Rebuild buyer evidence from the bound receipt on both passes. Caller
      // answers and the reimbursement classification cannot clear a buyer hold.
      api.clients.invalidateListCache();
      const clients = await api.clients.listAll().catch(() => []);
      const own = await resolveOwnCompanyIdentifiers(api, clients, { fresh: true });
      const extracted = extractReceiptFieldsFromText(parsed.text, material.fileName, {
        ...own,
        textItems: parsed.result.pages.flatMap(page =>
          (page.textItems ?? []).map(item => ({ ...item, pageNum: page.pageNum }))),
      });
      const buyerHold = buyerEvidenceUnreadable(parsed) ? "buyer_ownership_unverified"
        : WRONG_COMPANY_SIGNALS.find(signal => extracted[signal] === true);
      if (buyerHold) return { error: ownerExpenseError(buyerHold,
        `${creationGatingSignalWarning(buyerHold, extracted)} Nothing was booked.`) };
      if (extracted.currency_issue) {
        return { error: ownerExpenseError("foreign_currency_unsupported",
          extracted.currency_issue === "conflict"
            ? "The receipt shows conflicting currencies. Resolve the original amounts before booking. Nothing was booked."
            : "The receipt names an unsupported currency. This continuation books EUR receipts only. Nothing was booked.") };
      }
      const warning = extracted.low_field_ocr_confidence
        ? creationGatingSignalWarning("low_field_ocr_confidence", extracted)
        : ownerExpenseLowFieldOcrWarning(reviewItem);
      const decimalWarning = decimalShiftWarning(extracted)?.message;
      const evidence = {
        total_gross: extracted.total_gross ?? null, total_net: extracted.total_net ?? null,
        total_vat: extracted.total_vat ?? null, invoice_date: extracted.invoice_date ?? null,
        currency: extracted.currency ?? null,
      };
      const identity = { source: { ...snapshot.identity }, evidence, warning: warning ?? null, decimalWarning: decimalWarning ?? null };
      if (approved && canonicalPlanJson(approved.sourceIdentities[0]) !== canonicalPlanJson(identity)) return drift();
      return { identity, digest: snapshot.identity.digest_sha256, binding, evidence, warning, decimalWarning };
    } finally {
      await material.cleanup();
    }
  } catch (error) {
    if (error instanceof FileInputSnapshotError && error.code === "file_input_changed" && approved) return drift();
    if (error instanceof FileReferenceStoreError || error instanceof FileInputSnapshotError) return unavailable();
    return { error: ownerExpenseError("owner_expense_read_failed",
      "Could not read the receipt or extract its fields. Check the document and rerun the receipt review. Nothing was booked.") };
  }
}

export interface OwnerReceiptEvidence {
  total_gross: number | null;
  total_net: number | null;
  total_vat: number | null;
  invoice_date: string | null;
  currency: string | null;
}

function ownerExpenseReceiptMismatches(receipt: OwnerReceiptEvidence, journal: OwnerExpenseJournalProjection): string[] {
  // Compare the full printed VAT. Deductibility changes the debit split only.
  const differences: string[] = [];
  if (receipt.total_gross !== null && receipt.total_gross !== journal.total) differences.push("gross");
  if (receipt.total_net !== null && receipt.total_net !== journal.net_amount) differences.push("net");
  if (receipt.total_vat !== null && receipt.total_vat !== journal.vat_amount) differences.push("VAT");
  if (receipt.invoice_date !== null && receipt.invoice_date !== journal.journal_date) differences.push("date");
  if (receipt.currency !== null && receipt.currency !== journal.currency) differences.push("currency");
  return differences;
}

function ownerExpenseError(code: string, message: string): CallToolResult {
  return {
    content: [{
      type: "text",
      text: toMcpJson({ status: "error", error_code: code, error: message }),
    }],
  };
}

function ownerExpenseNotServerExecutableResponse(): CallToolResult {
  return {
    content: [{
      type: "text",
      text: toMcpJson({
        status: "not_server_executable",
        error: "This review item's action is not server-executable via continue_accounting_workflow. Only owner-paid expense reimbursements and CAMT journal-review acknowledgements run through action='execute_review_action'; prepare and approve every other action with its own visible tool.",
        supported_server_executable_actions: ["owner_expense_reimbursement", "acknowledge_camt_journal_review"],
      }),
    }],
  };
}

export interface OwnerExpenseApprovalPayload {
  review_type: "receipt_review";
  status: "ready_for_approval";
  recommendation: ReviewResolutionResult["recommendation"];
  compliance_basis: ReviewResolutionResult["compliance_basis"];
  plan_handle: string;
  receipt_evidence: OwnerReceiptEvidence;
  replaces_deleted_journal_id?: number;
  receipt_evidence_warning?: string;
  low_field_ocr_confidence_warning?: string;
  ocr_decimal_shift_warning?: string;
  proposed_action: {
    type: "owner_expense_reimbursement";
    server_executable: true;
    execute_via: { tool: "continue_accounting_workflow"; action: "execute_review_action" };
    booking_preview: ReturnType<typeof ownerExpenseBookingPreview>;
    approval_required: true;
  };
  next_step_summary: string;
  assistant_guidance: typeof reviewActionAssistantGuidance;
}

// action='prepare_action' for a param-bearing owner-expense item: resolve the
// FULL effective journal from live state, mint a consume-once plan handle bound
// to that exact projection, and return the whole journal on the approval card.
// Books NOTHING. The plan handle is NOT approval. If the projection cannot be
// resolved (e.g. VAT deduction still needs confirmation, or an account is
// invalid) NO handle is minted — the resolution error is returned instead, so a
// handle only ever exists for a fully-resolved, reviewable journal.
async function buildOwnerExpenseContinuationPrepareResponse(
  reviewItem: Record<string, unknown>,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<CallToolResult> {
  if (ownerExpensePageCoverageHeld(reviewItem)) {
    return ownerExpenseError("page_coverage_incomplete", OWNER_EXPENSE_PAGE_COVERAGE_MESSAGE);
  }
  const resolution = resolveReviewItemPlan(reviewItem);
  const answers = await readOwnerExpenseAnswers(api, reviewItem, resolution.unresolved_questions);
  const ocrWarning = ownerExpenseLowFieldOcrWarning(reviewItem);
  const ocrWarningField = ocrWarning !== undefined ? { low_field_ocr_confidence_warning: ocrWarning } : {};
  // Recommendation/compliance text and the review questions are echoed from the
  // caller's review item; the booking-field questions are server-authored.
  const sandboxedResolution = sandboxReviewFields({
    recommendation: resolution.recommendation,
    compliance_basis: resolution.compliance_basis,
  }) as Pick<ReviewResolutionResult, "recommendation" | "compliance_basis">;
  const publicEntry = (entry: OwnerExpenseMissingAnswer): OwnerExpenseMissingAnswer => entry.question_id !== undefined
    ? { ...entry, question: sandboxReviewFields(entry.question) as string }
    : entry;
  const needsAnswers = (missing: OwnerExpenseMissingAnswer[], blocked: OwnerExpenseMissingAnswer[] = []): CallToolResult => {
    const publicMissing = missing.map(publicEntry);
    const publicBlocked = blocked.map(publicEntry);
    return {
      content: [{
        type: "text",
        text: toMcpJson({
          review_type: "receipt_review",
          status: "needs_answers",
          ...sandboxedResolution,
          unresolved_questions: [...publicBlocked, ...publicMissing].map(entry => entry.question),
          missing_answers: publicMissing,
          ...(publicBlocked.length > 0 ? { blocked_answers: publicBlocked } : {}),
          answer_input: "review_item_json.item.owner_expense",
          ...ocrWarningField,
          next_step_summary: publicBlocked.length > 0
            ? "A review question was answered false (see blocked_answers), so this receipt cannot be booked as an owner reimbursement as it stands. Resolve the issue (e.g. obtain a proper source document) and re-answer, or book it another way; nothing is prepared until then."
            : "Ask the user only these questions, put each answer at review_item_json.item.owner_expense.<field> (see missing_answers; review questions go under question_answers.<question_id>), then call continue_accounting_workflow action='prepare_action' again with the updated item to get an approval plan_handle.",
          assistant_guidance: reviewActionAssistantGuidance,
        }),
      }],
    };
  };
  // A handle only exists for a fully-answered item: every review question, the
  // VAT decision, and every booking field must be answered first.
  const params = answers.params;
  if (answers.missing.length > 0 || answers.blocked.length > 0 || params === undefined) {
    return needsAnswers(answers.missing, answers.blocked);
  }
  const dimensionAnswers = await missingDimensionAnswers(api, params);
  if (dimensionAnswers.length > 0) return needsAnswers(dimensionAnswers);
  const projected = await computeOwnerExpenseJournalProjection(api, params);
  if (!projected.ok) return projected.error;
  if (exceedsCarCap(answers, projected.projection)) return needsAnswers([{
    field: "deductible_vat_amount", question: "For an M1 car with private use, enter no more than 50% of the receipt VAT. Apply any further limits before approval.",
  }]);
  const receipt = await checkOwnerExpenseReceipt(api, reviewItem, runtimeSafetyContext);
  if ("error" in receipt) return receipt.error;
  const mismatches = ownerExpenseReceiptMismatches(receipt.evidence, projected.projection);
  if (mismatches.includes("currency")) return ownerExpenseError("foreign_currency_unsupported",
    "This continuation books EUR receipts only. Have an accountant review the exchange rate and record the foreign-currency expense manually. Nothing was booked.");
  if (mismatches.length) return ownerExpenseError("owner_expense_receipt_mismatch",
    `The proposed journal differs from the reviewed receipt (${mismatches.join(", ")}). Check the original and resolve differences with the owner before preparing again.${mismatches.includes("VAT") ? " If rounding explains the difference, enter the full printed VAT in item.owner_expense.vat_amount." : ""} Nothing was booked.`);
  const receiptKey = await ownerReceiptKey(api, receipt.digest);
  const replacement = replacementJournal(reviewItem);
  const hold = await ownerReceiptHold(receiptKey, api, replacement)
    ?? await ownerPurchaseHold(api, receipt.digest, projected.projection);
  if (hold) return ownerExpenseError(hold.code, hold.message);
  const normalizedArgs = { ...ownerExpenseProjectionFingerprint(projected.projection), receiptKey, replacement: replacement ?? null, decisions: answers.decisions };
  const snapshot: PlanRecord = { ...normalizedArgs, destructive: false };
  const planInput: ExecutionPlanInput = {
    normalizedArgs,
    sourceIdentities: [receipt.identity],
    liveSnapshot: snapshot,
    commands: [{ id: "owner-expense-continuation", category: "owner_expense_reimbursement", reviewProjection: snapshot }],
    counts: {},
    totals: {},
    exclusions: [],
    reviews: [],
    privatePayload: { ...normalizedArgs, source_paths: [receipt.binding] },
  };
  const planHandle = runtimeSafetyContext.planStore.issue(OWNER_EXPENSE_CONTINUATION_DOMAIN, planInput);

  return {
    content: [{
      type: "text",
      text: toMcpJson({
        review_type: "receipt_review",
        status: "ready_for_approval",
        recommendation: sandboxedResolution.recommendation,
        compliance_basis: sandboxedResolution.compliance_basis,
        plan_handle: planHandle,
        receipt_evidence: receipt.evidence,
        ...(replacement !== undefined ? { replaces_deleted_journal_id: replacement } : {}),
        ...(Object.values(receipt.evidence).includes(null) ? {
          receipt_evidence_warning: "Fields shown as null could not be verified against the receipt. Review these fields on the original with the owner before approving.",
        } : {}),
        ...(receipt.warning ? { low_field_ocr_confidence_warning: receipt.warning } : {}),
        ...(receipt.decimalWarning ? { ocr_decimal_shift_warning: receipt.decimalWarning } : {}),
        proposed_action: {
          type: "owner_expense_reimbursement",
          server_executable: true,
          execute_via: { tool: "continue_accounting_workflow", action: "execute_review_action" },
          booking_preview: ownerExpenseBookingPreview(projected.projection),
          approval_required: true,
        },
        next_step_summary: "With approval, call continue_accounting_workflow action='execute_review_action' with this plan_handle to book the owner-paid expense as an owner-payable journal.",
        assistant_guidance: reviewActionAssistantGuidance,
      } satisfies OwnerExpenseApprovalPayload),
    }],
  };
}

// action='execute_review_action': the plan-gated mutation. Fail-closed on a
// non-owner-expense item ("not server-executable"), a missing/replayed/expired
// handle, or plan_drift — all with ZERO side effect BEFORE any api call. Only a
// consumed, drift-matched handle reaches the shared booking core.
async function buildOwnerExpenseExecuteResponse(
  reviewItem: Record<string, unknown>,
  planHandle: string | undefined,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<CallToolResult> {
  // 1. Server-executable ONLY for owner-expense continuations.
  if (!isOwnerExpenseReviewItem(reviewItem)) {
    return ownerExpenseNotServerExecutableResponse();
  }
  if (ownerExpensePageCoverageHeld(reviewItem)) {
    return ownerExpenseError("page_coverage_incomplete", OWNER_EXPENSE_PAGE_COVERAGE_MESSAGE);
  }
  const item = recordAt(reviewItem, "item");
  const questions = (item ? reviewGuidanceFromRecord(item)?.follow_up_questions : undefined) ?? [];
  // Reject malformed submissions without using the account API before a
  // handle has been consumed. Only the second pass can authorize booking.
  const submitted = await readOwnerExpenseAnswers(undefined, reviewItem, questions);
  const params = submitted.params;
  // The same readiness prepare enforced: an item whose review questions are
  // unanswered (or answered false) is never booked, whatever handle it carries.
  if (params !== undefined && (submitted.missing.length > 0 || submitted.blocked.length > 0)) {
    return ownerExpenseError(
      "owner_expense_answers_incomplete",
      "This owner-expense review item still has unanswered or blocking review answers. Call action='prepare_action' with the answered item first.",
    );
  }
  if (params === undefined) {
    return ownerExpenseError(
      "owner_expense_params_invalid",
      "This owner-expense review item is missing the required booking params under item.owner_expense (owner_client_id, effective_date, description, net_amount, vat_rate, expense_account, payable_account).",
    );
  }
  // 2. The plan handle is mandatory — it is not itself approval, but the mutation
  //    is unreachable without a consumed, drift-matched handle.
  if (planHandle === undefined) {
    return ownerExpenseError(
      "plan_handle_required",
      "action='execute_review_action' requires a plan_handle from a prior action='prepare_action'.",
    );
  }
  // 3. Consume-once. The handle is burned before every validation; a
  //    missing/replayed/expired/scope-drifted handle fails closed here.
  let storedPlan;
  try {
    storedPlan = runtimeSafetyContext.planStore.consume(planHandle, OWNER_EXPENSE_CONTINUATION_DOMAIN);
  } catch (error) {
    const code = (error as { code?: string }).code ?? "plan_handle_invalid";
    return ownerExpenseError(code, "The reviewed owner-expense execution plan could not be consumed.");
  }
  const receipt = await checkOwnerExpenseReceipt(api, reviewItem, runtimeSafetyContext, storedPlan);
  if ("error" in receipt) return receipt.error;
  const answers = await readOwnerExpenseAnswers(api, reviewItem, questions);
  if (answers.missing.length || answers.blocked.length) {
    return ownerExpenseError("owner_expense_answers_incomplete",
      "The current account or description requires additional VAT review. Prepare the journal again before approval.");
  }
  // 4. Re-derive the FULL effective journal from FRESH live state. A resolution
  //    failure now (e.g. an account went invalid, VAT registration changed) fails
  //    closed with its structured error — still ZERO side effect, before any write.
  const freshProjection = await computeOwnerExpenseJournalProjection(api, params);
  if (!freshProjection.ok) return freshProjection.error;
  if (exceedsCarCap(answers, freshProjection.projection)) {
    return ownerExpenseError("owner_expense_answers_incomplete", "The deduction exceeds the M1 private-use 50% cap. Prepare the journal again.");
  }
  // 5. Drift-bind to the reviewed projection: the fresh effective journal must be
  //    byte-identical to the one the operator approved. A changed VAT deduction
  //    mode, payable/VAT account, posting, or amount re-derives differently and is
  //    rejected here with ZERO side effect, before any api call.
  const receiptKey = await ownerReceiptKey(api, receipt.digest);
  const replacement = replacementJournal(reviewItem);
  const freshFingerprint = { ...ownerExpenseProjectionFingerprint(freshProjection.projection), receiptKey, replacement: replacement ?? null, decisions: answers.decisions };
  if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(freshFingerprint)) {
    return ownerExpenseError(
      "plan_drift",
      "The reviewed owner-expense journal no longer matches the freshly resolved effective booking.",
    );
  }
  // 6. Mutation: book the exact drift-matched projection (same code path as the
  //    standalone tool). bookOwnerExpenseFromProjection echoes expense.description
  //    as clean desandboxed text — correct for the standalone tool (parity-pinned),
  //    but here that text is receipt/OCR-origin. Pass the rewrapDescription hook so
  //    ONLY the echoed display description is re-wrapped as untrusted text (the
  //    persisted journal title + audit stay clean).
  return withOwnerReceiptLock(receiptKey, async () => {
    const hold = await ownerReceiptHold(receiptKey, api, replacement)
      ?? await ownerPurchaseHold(api, receipt.digest, freshProjection.projection);
    if (hold) return ownerExpenseError(hold.code, hold.message);
    try {
      return await bookOwnerExpenseFromProjection(api, freshProjection.projection, { receiptKey, replacesDeletedJournalId: replacement, rewrapDescription: sandboxExternalText });
    } catch (error) {
      const after = await ownerReceiptHold(receiptKey, api);
      if (after) return ownerExpenseError(after.code, after.message);
      throw error;
    }
  });
}

function workflowContinuationError(code: string, message: string): CallToolResult {
  return {
    content: [{
      type: "text",
      text: toMcpJson({ status: "error", error_code: code, error: message }),
    }],
  };
}

// Item ids are server-built stable ids (`tool:hex`); a caller-derived id that is
// not token-shaped is never echoed raw.
const SAFE_WORKFLOW_ITEM_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

// action='next' with a workflow_handle: resolve item_id inside the stored
// (inert, scope-bound) workflow state and return the item after it — or the
// first item when no item_id is given. Reads only; records no answer and grants
// no approval.
function buildWorkflowHandleNextResponse(
  workflowHandle: string,
  itemId: string | undefined,
  runtimeSafetyContext: RuntimeSafetyContext,
): CallToolResult {
  let stored;
  try {
    stored = runtimeSafetyContext.workflowStateStore.inspect(workflowHandle);
  } catch (error) {
    if (error instanceof WorkflowStateStoreError) return workflowContinuationError(error.code, error.message);
    throw error;
  }
  const items = (stored.items as readonly unknown[]).filter(isRecord);
  let start = 0;
  if (itemId !== undefined) {
    const index = items.findIndex(item => item.item_id === itemId);
    if (index < 0) {
      return workflowContinuationError("workflow_item_not_found", "item_id does not name an item of this workflow state.");
    }
    start = index + 1;
  }
  const next = items[start];
  const nextItemId = next && typeof next.item_id === "string" && SAFE_WORKFLOW_ITEM_ID.test(next.item_id)
    ? next.item_id
    : undefined;
  return {
    content: [{
      type: "text",
      text: toMcpJson({
        message: next ? "Next workflow item." : "No further workflow items remain in this workflow state.",
        workflow_handle: workflowHandle,
        workflow: stored.workflow,
        status: stored.status,
        remaining_items: items.length - start,
        ...(next
          ? {
              next_item: {
                ...(nextItemId !== undefined ? { item_id: nextItemId } : {}),
                review_data: sandboxExternalText(JSON.stringify(next)),
              },
            }
          : {}),
        ...(nextItemId !== undefined
          ? {
              next_action: {
                tool: "continue_accounting_workflow",
                args: { action: "next", workflow_handle: workflowHandle, item_id: nextItemId },
                approval_required: false,
              },
            }
          : {}),
        note: "The workflow handle is inert state: an answer is not stored, and nothing is approved or booked by this call.",
      }),
    }],
  };
}

// Text fields of an action/approval preview that a caller-supplied workflow can
// carry; the machine fields (kind, tool, args, execute_*) stay raw.
const ECHOED_WORKFLOW_TEXT_KEYS = ["label", "why", "question", "recommendation", "title", "summary", "duplicate_risk", "accounting_impact", "source_documents"];
const ECHOED_ROW_TOKEN_KEYS = new Set(["id", "item_id", "code", "severity", "status"]);

// action='next' echoes a workflow the caller supplied: sandbox its text before
// it is re-emitted, exactly as review payloads are (sandboxReviewFields).
function sandboxEchoedWorkflow(workflow: unknown): unknown {
  if (!isRecord(workflow)) return workflow;
  const sandboxAction = (action: unknown): unknown => {
    if (!isRecord(action)) return action;
    const next: Record<string, unknown> = { ...action };
    for (const key of ECHOED_WORKFLOW_TEXT_KEYS) {
      if (next[key] !== undefined) next[key] = sandboxReviewFields(next[key], key);
    }
    return next;
  };
  const sandboxRow = (row: unknown): unknown => {
    if (!isRecord(row)) return sandboxReviewFields(row);
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [
      key,
      typeof value === "string" && ECHOED_ROW_TOKEN_KEYS.has(key) && SAFE_WORKFLOW_ITEM_ID.test(value)
        ? value
        : sandboxReviewFields(value, key),
    ]));
  };
  const next: Record<string, unknown> = { ...workflow };
  if (typeof next.summary === "string") next.summary = sandboxExternalText(next.summary);
  for (const key of ["done", "needs_decision", "needs_review"]) {
    if (Array.isArray(next[key])) next[key] = (next[key] as unknown[]).map(sandboxRow);
  }
  if (next.recommended_next_action !== undefined) next.recommended_next_action = sandboxAction(next.recommended_next_action);
  for (const key of ["available_actions", "approval_previews"]) {
    if (Array.isArray(next[key])) next[key] = (next[key] as unknown[]).map(sandboxAction);
  }
  return next;
}

export function registerAccountingInboxTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  // accounting_inbox is the single inbox entry point: mode="scan" plans,
  // mode="dry_run" runs the safe dry-run pipeline. (The former
  // prepare_accounting_inbox / run_accounting_inbox_dry_runs tools were exact
  // aliases of these two modes and have been removed.)
  registerTool(server,
    "accounting_inbox",
    "To find accounting files, set workspace_path to the supplied allowed folder. Skip the scan for a known ledger entry. For existing ledger questions use record lookups. scan recommends steps, dry_run also previews.",
    {
      mode: z.enum(["scan", "dry_run"]).optional().describe("Workflow phase. scan plans; dry_run runs safe dry-run steps."),
      ...accountingInboxInputShape,
    },
    { ...readOnly, openWorldHint: true, title: "Accounting Inbox" },
    async ({ mode, ...params }) => {
      return mode === "dry_run"
        ? buildAccountingInboxDryRunResponse(api, params, runtimeSafetyContext, exposure)
        : buildAccountingInboxScanResponse(api, params, runtimeSafetyContext, exposure);
    },
  );

  registerTool(server,
    "continue_accounting_workflow",
    "Continue an accounting workflow response, resolve a review item, or prepare an approval action.",
    {
      action: z.enum(["next", "resolve_review", "prepare_action", "execute_review_action"]).optional().describe("next reads workflow_handle (+ item_id) or workflow_state_json; resolve_review/prepare_action read review_item_json; execute_review_action books a prepared owner-expense continuation or records a prepared CAMT journal-review acknowledgement with plan_handle."),
      workflow_handle: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque server-issued workflow handle from a compact workflow_action_v2 response. Carries inert prior workflow state; never approval or mutation authority."),
      plan_handle: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("For action='execute_review_action': the consume-once plan handle minted by action='prepare_action' for a server-executed owner-expense continuation or CAMT journal-review acknowledgement. Drift-bound to the reviewed booking params; not itself approval."),
      item_id: z.string().max(128).optional().describe("Stable id of a workflow item (from a workflow_action_v2 blocker or page item); action='next' returns the item after it."),
      workflow_state_json: jsonObjectInput.optional().describe("Previous v1 workflow response; required for action='next' without workflow_handle."),
      review_item_json: jsonObjectInput.optional().describe("Review item object for action='resolve_review' or action='prepare_action'."),
      save_as_rule: z.boolean().optional().describe("For action='prepare_action', prepare save_auto_booking_rule when appropriate."),
      rule_override_json: jsonObjectInput.optional().describe("Optional explicit rule fields for action='prepare_action'."),
    },
    // Annotated `mutate` (not readOnly): action='execute_review_action' performs a
    // real, plan-gated owner-expense booking. next/resolve_review/prepare_action stay
    // behaviorally read-only for every other review type.
    { ...mutate, title: "Continue Accounting Workflow" },
    async ({ action, workflow_handle, item_id, workflow_state_json, review_item_json, save_as_rule, rule_override_json, plan_handle }) => {
      if (action === "resolve_review") {
        const reviewItem = parseRequiredJsonObject(review_item_json, "review_item_json");
        return buildReviewResolutionResponse(reviewItem);
      }

      if (action === "execute_review_action") {
        const reviewItem = parseRequiredJsonObject(review_item_json, "review_item_json");
        if (isCamtJournalReviewItem(reviewItem)) {
          return buildCamtReviewAcknowledgementExecuteResponse(reviewItem, plan_handle, api, runtimeSafetyContext);
        }
        return buildOwnerExpenseExecuteResponse(reviewItem, plan_handle, api, runtimeSafetyContext);
      }

      if (action === "prepare_action") {
        const reviewItem = parseRequiredJsonObject(review_item_json, "review_item_json");
        // Owner-expense server-executed continuation: a fully-answered item
        // (item.owner_expense) mints a plan handle; an item with open answers
        // returns needs_answers naming the missing owner_expense fields. A rule
        // save and every other review type keep the read-only planning below.
        if (isOwnerExpenseReviewItem(reviewItem) && !save_as_rule) {
          return buildOwnerExpenseContinuationPrepareResponse(reviewItem, api, runtimeSafetyContext);
        }
        // A CAMT journal review the owner checked (#10b): plan an acknowledgement.
        if (isCamtJournalReviewItem(reviewItem) && !save_as_rule) {
          return buildCamtReviewAcknowledgementPrepareResponse(reviewItem, api, runtimeSafetyContext);
        }
        const ruleOverride = rule_override_json
          ? parseJsonObject(rule_override_json, "rule_override_json")
          : undefined;
        return buildReviewActionResponse(reviewItem, {
          saveAsRule: save_as_rule,
          ruleOverride,
        });
      }

      if (workflow_handle !== undefined) {
        return buildWorkflowHandleNextResponse(workflow_handle, item_id, runtimeSafetyContext);
      }
      const workflowState = parseRequiredJsonObject(workflow_state_json, "workflow_state_json");
      // A compact workflow_action_v2 response carries no v1 actions to rebuild
      // from; reading it as v1 would falsely report "no workflow action pending".
      const suppliedWorkflow = isRecord(workflowState.workflow) ? workflowState.workflow : workflowState;
      if (stringAt(suppliedWorkflow, "contract") === "workflow_action_v2") {
        return workflowContinuationError(
          "workflow_action_v2_not_accepted",
          "workflow_state_json holds a compact workflow_action_v2 response. Continue it with its next_action, or call action='next' with its workflow_handle (and item_id) instead.",
        );
      }
      const v1Workflow = remapHiddenGranularWorkflowEnvelope(sandboxEchoedWorkflow(
        isRecord(workflowState.workflow)
          ? workflowState.workflow
          : workflowFromAccountingInboxPayload(workflowState),
      ));
      // Derive the human label from the v1 envelope's recommended action so the
      // message is identical across profiles; the emitted envelope may then be
      // projected to the compact v2 form for guided/guided-sales.
      const nextAction = isRecord(v1Workflow)
        ? recordAt(v1Workflow, "recommended_next_action")
        : undefined;
      const actionLabel = nextAction
        ? stringAt(nextAction, "label") ?? stringAt(nextAction, "tool") ?? stringAt(nextAction, "kind")
        : undefined;
      const workflow = emitWorkflowEnvelope(v1Workflow, runtimeSafetyContext);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            message: actionLabel
              ? `Next action: ${actionLabel}.`
              : "Next action: no workflow action is currently pending.",
            workflow,
          }),
        }],
      };
    },
  );

  // Granular constituent of continue_accounting_workflow (action="resolve_review");
  // listed in tools/list only when EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1.
  if (exposure.exposeGranularTools) registerTool(server,
    "resolve_accounting_review_item",
    "Resolve one accounting review item into recommendation, questions, and next workflow/tool.",
    {
      review_item_json: jsonObjectInput.describe("Complete autopilot.needs_accountant_review[*].resolver_input with review_type and the nested item or classification group."),
    },
    { ...readOnly, title: "Resolve Accounting Review Item" },
    async ({ review_item_json }) => {
      const reviewItem = parseJsonObject(review_item_json, "review_item_json");
      return buildReviewResolutionResponse(reviewItem);
    },
  );

  // Granular constituent of continue_accounting_workflow (action="prepare_action");
  // listed in tools/list only when EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1.
  if (exposure.exposeGranularTools) registerTool(server,
    "prepare_accounting_review_action",
    "Prepare the concrete approval action for one resolved accounting review item.",
    {
      review_item_json: jsonObjectInput.describe("Complete autopilot.needs_accountant_review[*].resolver_input with review_type and the nested item or classification group."),
      save_as_rule: z.boolean().optional().describe("Prefer preparing save_auto_booking_rule when appropriate."),
      rule_override_json: jsonObjectInput.optional().describe("Optional explicit rule fields for save_auto_booking_rule."),
    },
    { ...readOnly, title: "Prepare Accounting Review Action" },
    async ({ review_item_json, save_as_rule, rule_override_json }) => {
      const reviewItem = parseJsonObject(review_item_json, "review_item_json");
      const ruleOverride = rule_override_json
        ? parseJsonObject(rule_override_json, "rule_override_json")
        : undefined;
      return buildReviewActionResponse(reviewItem, {
        saveAsRule: save_as_rule,
        ruleOverride,
      });
    },
  );

  registerTool(server,
    "cleanup_camt_possible_duplicate",
    "Apply any missing CAMT metadata (reference number, counterparty name, description) onto the kept older transaction and then delete the newly imported duplicate PROJECT transaction. The bank reference and counterparty IBAN are read-only in the API and cannot be copied: metadata_not_kept names what the deleted row carried of them.",
    {
      keep_transaction_id: z.number().int().describe("Existing authoritative transaction ID to keep"),
      delete_transaction_id: z.number().int().describe("New duplicate PROJECT transaction ID to delete"),
      patch_missing_fields: z.object({
        ref_number: z.string().optional(),
        bank_account_name: z.string().optional(),
        description: z.string().optional(),
      }).optional().describe("Optional CAMT metadata to fill only if the kept transaction still lacks those values"),
    },
    { ...batch, title: "Cleanup CAMT Possible Duplicate" },
    async ({ keep_transaction_id, delete_transaction_id, patch_missing_fields }) => {
      if (keep_transaction_id === delete_transaction_id) {
        throw new Error("keep_transaction_id and delete_transaction_id must be different transactions");
      }

      // The keep/delete gate below is destructive: decide it on a fresh read,
      // not a cached row that predates a confirm/delete made elsewhere.
      api.transactions.invalidateListCache();
      api.journals.invalidateListCache();
      const keptTransaction = await api.transactions.get(keep_transaction_id);
      if (keptTransaction.is_deleted) {
        throw new Error(`Cannot keep transaction ${keep_transaction_id} because it is already deleted`);
      }
      if (keptTransaction.status !== "CONFIRMED") {
        throw new Error(
          `Refusing to keep transaction ${keep_transaction_id} because its status is ${keptTransaction.status ?? "UNKNOWN"} instead of CONFIRMED`,
        );
      }

      const duplicateTransaction = await api.transactions.get(delete_transaction_id);
      if (duplicateTransaction.is_deleted) {
        throw new Error(`Cannot delete transaction ${delete_transaction_id} because it is already deleted`);
      }
      // A missing status is not proof of PROJECT — never delete on it.
      if (duplicateTransaction.status !== "PROJECT") {
        throw new Error(
          `Refusing to delete transaction ${delete_transaction_id} because its status is ${duplicateTransaction.status ?? "UNKNOWN"} instead of PROJECT`,
        );
      }

      const identityCheck = compareCamtDuplicateIdentity(keptTransaction, duplicateTransaction, {
        keptDirection: await loadProvenBankDirection(api, keptTransaction),
      });
      if (!identityCheck.matches) {
        throw new Error(
          `Refusing to clean up transactions ${keep_transaction_id} and ${delete_transaction_id}: ` +
          `CAMT duplicate identity mismatch (${identityCheck.reasons.join("; ")}). ` +
          `Only a PROJECT transaction that matches the kept one on bank dimension, date, signed direction, ` +
          `currency, and amount — with at least one corroborating counterparty field — may be deleted ` +
          `as its duplicate.`,
        );
      }

      const metadataNotKept = camtMetadataNotKept(keptTransaction, duplicateTransaction);
      const lostReport = Object.keys(metadataNotKept).length === 0 ? {} : {
        metadata_not_kept: Object.fromEntries(Object.entries(metadataNotKept).map(([key, value]) => [key, sandboxExternalText(value)])),
        metadata_not_kept_note: "The deleted row's bank reference / counterparty IBAN could not be copied (read-only in the e-arveldaja API); the kept transaction does not carry them.",
      };
      const appliedPatch: Partial<Transaction> = {};
      const requestedPatch = patch_missing_fields ?? {};
      for (const field of CAMT_DUPLICATE_PATCH_FIELDS) {
        const rawCandidate = requestedPatch[field];
        if (typeof rawCandidate !== "string" || !rawCandidate.trim()) continue;
        // These values were handed to the model as sandbox-wrapped review fields
        // and come back through the caller, so strip the markers before they
        // reach the ledger — exactly as extractTransactionPatchFields does. Left
        // wrapped, a ref_number would be stored truncated to the 20-char cap as
        // "<<UNTRUSTED_OCR_STAR" and break CAMT deduplication on that reference.
        const candidateValue = desandboxText(rawCandidate);
        if (!candidateValue.trim()) continue;

        const currentValue = keptTransaction[field];
        if (typeof currentValue === "string" && currentValue.trim()) continue;
        if (currentValue !== undefined && currentValue !== null && currentValue !== "") continue;

        appliedPatch[field] = candidateValue;
      }

      if (Object.keys(appliedPatch).length > 0) {
        await api.transactions.update(keep_transaction_id, appliedPatch);
        logAudit({
          tool: "cleanup_camt_possible_duplicate",
          action: "UPDATED",
          entity_type: "transaction",
          entity_id: keep_transaction_id,
          summary: `Enriched transaction ${keep_transaction_id} with missing CAMT metadata before duplicate cleanup`,
          details: appliedPatch,
        });
      }

      let deleteResult: unknown;
      let deleteError: string | undefined;
      let deletionUnknown = false;
      try {
        deleteResult = await api.transactions.delete(delete_transaction_id);
      } catch (err) {
        deletionUnknown = classifyMutationFailure(err) === "indeterminate";
        deleteError = err instanceof Error ? err.message : String(err);
        logAudit({
          tool: "cleanup_camt_possible_duplicate",
          action: deletionUnknown ? "MUTATION_INDETERMINATE" : "DELETE_FAILED",
          entity_type: "transaction",
          entity_id: delete_transaction_id,
          summary: `CAMT deletion ${delete_transaction_id} ${deletionUnknown ? "unconfirmed" : "failed"}. Kept transaction ${keep_transaction_id} ${Object.keys(appliedPatch).length ? "updated" : "unchanged"}.`,
          details: { kept_transaction_id: keep_transaction_id, error: deleteError },
        });
      }

      if (deleteError !== undefined) {
        return {
          content: [{
            type: "text",
            text: toMcpJson({
              cleaned: false,
              keep_transaction_id,
              delete_transaction_id,
              updated_keep_transaction: Object.keys(appliedPatch).length > 0,
              applied_patch: appliedPatch,
              ...lostReport,
              deleted: deletionUnknown ? null : false,
              deletion_status: deletionUnknown ? "indeterminate" : "failed",
              partial: true,
              error: deleteError,
              note: (Object.keys(appliedPatch).length ? "The kept transaction was updated." : "No patch was applied.") +
                " Deletion was not confirmed. Inspect both transaction IDs before any further action. Never retry automatically or use another deletion route. Get explicit approval for any revised cleanup.",
            }),
          }],
        };
      }

      logAudit({
        tool: "cleanup_camt_possible_duplicate",
        action: "DELETED",
        entity_type: "transaction",
        entity_id: delete_transaction_id,
        summary: `Deleted duplicate CAMT transaction ${delete_transaction_id} after preserving transaction ${keep_transaction_id}`,
        details: {
          kept_transaction_id: keep_transaction_id,
          identity: identityCheck.identity,
          corroboration: identityCheck.corroboration,
          ...(Object.keys(metadataNotKept).length > 0 ? { metadata_not_kept: Object.keys(metadataNotKept) } : {}),
        },
      });

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            cleaned: true,
            keep_transaction_id,
            delete_transaction_id,
            updated_keep_transaction: Object.keys(appliedPatch).length > 0,
            applied_patch: appliedPatch,
            ...lostReport,
            deleted: true,
            partial: false,
            delete_result: deleteResult,
            note: Object.keys(appliedPatch).length > 0
              ? "The older transaction was enriched with missing CAMT metadata before deleting the duplicate PROJECT row."
              : "No missing CAMT metadata had to be added; the duplicate PROJECT row was deleted.",
          }),
        }],
      };
    },
  );

  registerTool(server,
    "save_auto_booking_rule",
    "Save or update one stable counterparty auto-booking default. A save writes the whole rule: to change one field, pass the saved ones too. Use only after the treatment has been confirmed and approved.",
    {
      match: z.string().min(1).describe("Counterparty match text, usually the name stem; a VAT rule (vat_rate_dropdown) needs the supplier's full name in e-arveldaja"),
      category: z.enum(AUTO_BOOKING_CATEGORIES).optional().describe("Optional classification category such as saas_subscriptions or bank_fees"),
      purchase_article_id: z.number().int().optional().describe("Optional purchase article ID"),
      purchase_accounts_id: z.number().int().optional().describe("Optional purchase account ID"),
      purchase_account_dimensions_id: z.number().int().optional().describe("Optional purchase account dimension ID"),
      liability_accounts_id: z.number().int().optional().describe("Optional liability account ID"),
      vat_rate_dropdown: z.string().optional().describe("Optional VAT rate dropdown value"),
      reversed_vat_id: z.number().int().optional().describe("Optional reverse-charge VAT flag"),
      reason: z.string().optional().describe("Optional short explanation for the rule"),
      replace_existing: z.boolean().optional().describe("True only when the owner approved losing the saved rule's fields that are left out here, or an unreadable rule"),
    },
    { ...mutate, title: "Save Auto-Booking Rule" },
    async ({ match, category, purchase_article_id, purchase_accounts_id, purchase_account_dimensions_id, liability_accounts_id, vat_rate_dropdown, reversed_vat_id, reason, replace_existing }) => {
      // Public params use the plural FK convention; the persisted rule store and
      // its downstream consumers keep the legacy singular field names.
      const purchase_account_id = purchase_accounts_id;
      const liability_account_id = liability_accounts_id;
      // Canonicalize the free text up front so the length guard and error message
      // operate on marker-free text (a marker-only match then fails the friendly
      // "too short" check, not an opaque schema error). saveAutoBookingRule
      // canonicalizes again at the persist boundary — this is defense in depth.
      const cleanMatch = canonicalBusinessText(match);
      const cleanReason = reason !== undefined ? canonicalBusinessText(reason) : undefined;
      // Canonicalize vat_rate_dropdown BEFORE the concrete-field guard: a
      // marker-/whitespace-only wrapped value would otherwise pass the guard as
      // the sole "concrete" field, then canonicalize to "" at persist and save a
      // rule with no effective booking action. Empty after canonicalization →
      // undefined, so it no longer counts as a concrete field.
      const cleanVatRateDropdown = vat_rate_dropdown !== undefined
        ? (canonicalBusinessText(vat_rate_dropdown) || undefined)
        : undefined;
      if (!hasConcreteRuleOverrideField({
        purchase_article_id,
        purchase_account_id,
        purchase_account_dimensions_id,
        liability_account_id,
        vat_rate_dropdown: cleanVatRateDropdown,
        reversed_vat_id,
      })) {
        throw new Error("save_auto_booking_rule requires at least one concrete booking field besides match/category/reason");
      }

      // Guard against 1–2 char stems (e.g. "AS", "OÜ") that would substring-match
      // every Estonian company. findAutoBookingRule uses String.includes, so a
      // short normalized stem silently hijacks unrelated counterparties.
      if (normalizeAutoBookingRuleMatch(cleanMatch).length < MIN_AUTO_BOOKING_RULE_MATCH_LENGTH) {
        throw new Error(
          `save_auto_booking_rule match "${cleanMatch}" is too short after normalization (need at least ${MIN_AUTO_BOOKING_RULE_MATCH_LENGTH} characters) — use a more specific counterparty stem to avoid accidental matches.`,
        );
      }

      const rule = {
        match: cleanMatch,
        category,
        purchase_article_id,
        purchase_account_id,
        purchase_account_dimensions_id,
        liability_account_id,
        vat_rate_dropdown: cleanVatRateDropdown,
        reversed_vat_id,
        reason: cleanReason,
      };
      const duplicates = duplicateRuleFiles(rule);
      if (duplicates) {
        return toolError({
          error: `Nothing was saved. Several files hold a rule for this match and category: ${duplicates.join(", ")}. ` +
            "Ask the owner which one is right, delete the others or move them out of this folder, then repeat the call. replace_existing does not choose between them.",
          error_code: "auto_booking_rule_duplicated",
        });
      }
      // replace_existing means replacing this same rule, so it never writes over another file content.
      const inTheWay = ruleFileInTheWay(rule);
      if (inTheWay) {
        return toolError({
          error: `Nothing was saved. This rule would be written to ${inTheWay.path}, but that file already holds ` +
            `${inTheWay.holds === "another_rule" ? "a rule for another counterparty or category" : "a text that is not a booking rule"}. ` +
            "Rename or move that file, then repeat the call. replace_existing does not write over it.",
          error_code: "auto_booking_rule_file_in_use",
        });
      }
      const unreadable = unreadableSavedRule(rule);
      if (unreadable && !(unreadable.replaceable && replace_existing === true)) {
        return toolError({
          error: `Nothing was saved. The saved rule for this match cannot be read (${unreadable.file}: ${unreadable.problem}), so the fields it holds are unknown. ` +
            `Fix or delete it first${unreadable.replaceable ? ", or, when the owner approves losing what it holds, repeat the call with replace_existing: true" : ""}.`,
          error_code: "auto_booking_rule_unreadable",
        });
      }
      const losing = replace_existing === true ? undefined : savedRuleLosingFields(rule);
      if (losing) {
        const publicName = (field: string) => PUBLIC_RULE_ARG_NAME[field] ?? field;
        const dropped = losing.dropped.map(publicName);
        return toolError({
          error: `Nothing was saved. A rule for this match and category exists, and this save would drop its ${dropped.join(", ")}. ` +
            "Repeat the call with the fields of saved_rule that stay, or, when the owner approves dropping them, with replace_existing: true.",
          error_code: "auto_booking_rule_fields_dropped",
          dropped_fields: dropped,
          saved_rule: Object.fromEntries(Object.entries(losing.rule).map(([field, value]) => [publicName(field), value])),
        });
      }

      const result = saveAutoBookingRule(rule);

      const payload: SaveAutoBookingRulePayload = {
        saved: true,
        path: result.path,
        action: result.action,
        match: result.match,
        category: result.category,
        ...describeAccountingRuleScope(),
        note: "The accounting knowledge store was updated (see 'path'). Review the diff if you want to fine-tune the wording or IDs.",
      };
      return {
        content: [{
          type: "text",
          text: toMcpJson(payload),
        }],
      };
    },
  );
}
