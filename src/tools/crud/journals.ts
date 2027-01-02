import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../../mcp-json.js";
import { desandboxAllStrings, renderExternalEntity } from "../../external-text-renderer.js";
import { readOnly, create, mutate, destructive } from "../../annotations.js";
import { logAudit } from "../../audit-log.js";
import { toolError } from "../../tool-error.js";
import { toolResponse } from "../../tool-response.js";
import { equityReviewParam, lifecycleHandler, uncertainLifecycle } from "./lifecycle-handler.js";
import { isNotFoundHttpError, isRateLimitCooldownError } from "../../http-client.js";
import { applyListView, viewParam } from "../../list-views.js";
import { validatePostingDimensions } from "../../account-validation.js";
import {
  annotateDistinctSourceReferences,
  findDuplicateBankPostings,
  formatDuplicatePostingWarnings,
  journalSourceReferenceIdentity,
  renderDuplicatePostingSuspects,
  resolveBankDimensionsSafe,
  DUPLICATE_SCAN_WINDOW_DAYS,
  type BankDimensionInfo,
  type DuplicatePostingCandidate,
  type DuplicatePostingScanResult,
} from "../../bank-posting-duplicate-guard.js";
import { rateLimitBatchStop, type ApiContext, type RateLimitBatchStop } from "./shared.js";
import type { Account, Posting } from "../../types/api.js";
import type { RuntimeSafetyContext } from "../../runtime-safety-context.js";
import {
  coerceId,
  idParam,
  isoDateString,
  jsonObjectArrayInput,
  jsonObjectInput,
  pageParam,
  serverPageCounts,
  parseJsonObject,
  parsePostings,
  validatePostingsBalanced,
  validateUpdateFields,
} from "./shared.js";
import { isMutationIndeterminate, requireCreatedId } from "../../mutation-outcome.js";
import { stopBeforeNextItem } from "../../invocation-stop.js";
import { CompanySwitchConfirmationRequiredError } from "../../connection-safety.js";
import { JOURNAL_TITLE_MAX_LENGTH, journalTitleLengthMessage } from "../../api/journals.api.js";
import { salaryJournalCheck } from "../../banking/salary-payment-guard.js";
import { acquireEquityLock, equityJournalGuardApplies, evaluateEquityJournalPolicy, evaluateJournalRemoval, type EquityPolicyFlags, withEquityLock } from "../../equity-journal-policy.js";

// The JournalsApi boundary refuses the same titles; checking here first keeps
// the tool's structured error and hint instead of a generic HTTP error.
function journalTitleLengthError(title: unknown) {
  const message = journalTitleLengthMessage(title);
  if (message === undefined) return undefined;
  return toolError({
    error: message,
    hint: "Shorten the title and retry. Put longer explanations in the attached source document instead.",
  });
}

const shareCapitalConfirmedParam = z.boolean().optional().describe(
  "Set true only after the owner confirmed that this share-capital change mirrors a business-register (äriregister) change. " +
  "Historical share-capital entries usually look wrong only when read without the opening-balance (INITIAL) journal: check that first. " +
  "Works only with the equity_exception_handle from the refusal.",
);
const dividendAcknowledgedParam = z.boolean().optional().describe(
  "Set true only after the owner reviewed the shortfall: to record a dividend already paid although it exceeds retained earnings " +
  "(ÄS §157), once the owner decided how the excess is returned or set off; or for a non-dividend correction against retained " +
  "earnings (prior-period error, RPS §10). Never use it to book a new dividend: use prepare_dividend_package. " +
  "Works only with the equity_exception_handle from the refusal.",
);
const equityExceptionHandleParam = z.string().optional().describe(
  "Single-use handle from an equity refusal of these exact postings; pass it with the flag after the owner confirmed.",
);
// Per-connection, per-journal FIFO over a draft's fresh read, equity check and write
// (Astra full2 A2): update_journal and confirm_journal/batch_confirm_journals on the
// same journal id serialize, so a confirm never registers postings other than the
// ones it checked. Taken before the equity lock. This process only.
const journalLockTails = new Map<string, Promise<void>>();

async function acquireJournalLock(api: Pick<ApiContext, "journals">, id: number): Promise<() => void> {
  const key = `${api.journals.connectionFingerprint || "__unscoped_journal__"}:${id}`;
  const previous = journalLockTails.get(key) ?? Promise.resolve();
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const tail = previous.then(() => gate);
  journalLockTails.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    open();
    if (journalLockTails.get(key) === tail) journalLockTails.delete(key);
  };
}

async function withJournalLock<T>(api: Pick<ApiContext, "journals">, id: number, run: () => Promise<T>): Promise<T> {
  const release = await acquireJournalLock(api, id);
  try {
    return await run();
  } finally {
    release();
  }
}

/** Audit detail of an accepted equity exception. */
const equityAudit = (exceptions: readonly string[]) =>
  exceptions.length > 0 ? { equity_exception: { categories: exceptions, acknowledged: true } } : {};

/** Postings the guard reads: deleted rows of a fetched draft do not count. */
function livePostings(postings: readonly Posting[] | undefined): Posting[] {
  return (postings ?? []).filter(p => p.is_deleted !== true);
}

export interface BatchConfirmJournalResult {
  id: number;
  status: "confirmed" | "skipped_already_confirmed" | "skipped_missing" | "lookup_failed" | "failed" | "indeterminate" | "held_equity_guard"
    | "held_salary_payment";
  error?: string;
  may_have_occurred?: true;
  /** Equity-guard category when status is held_equity_guard; the payroll route code when held_salary_payment. */
  category?: string;
  /** held_salary_payment: link the bank payment to the payroll calculation in e-arveldaja. */
  next_action?: string;
  /** Advisory warnings of a confirmed journal (a payroll-liability debit without salary evidence). */
  warnings?: string[];
}

/** Output of batch_confirm_journals. */
export interface BatchConfirmJournalsPayload {
  requested: number;
  confirmed_count: number;
  skipped_count: number;
  lookup_failed_count: number;
  failed_count: number;
  indeterminate_count: number;
  held_count: number;
  reason: string;
  /** Set when a 429 cooldown ended the batch before every ID was tried. */
  stopped_early?: RateLimitBatchStop;
  results: BatchConfirmJournalResult[];
}

export function registerJournalTools(server: McpServer, api: ApiContext, runtimeSafetyContext?: RuntimeSafetyContext): void {
  // =====================
  // JOURNALS
  // =====================

  registerTool(server, "list_journals",
    "List journal headers by page. Keep the default brief view to find entries, then get_journal for the postings of the few that matter; view='full' on a long list gets cut off. Trace advances through later drawdowns and remaining balances, depreciation to the acquisition, and salary to bank allocations.",
    {
      ...pageParam.shape,
      ...viewParam,
      date_from: isoDateString("Only journals with effective_date >= this (YYYY-MM-DD). Filters by effective_date; narrowed server-side.").optional(),
      date_to: isoDateString("Only journals with effective_date <= this (YYYY-MM-DD). Filters by effective_date; narrowed server-side.").optional(),
      registered: z.boolean().optional().describe("Only registered (true) or unregistered (false) journals"),
      operation_type: z.string().optional().describe("Filter by operation_type (e.g. INITIAL for UI-managed opening balances, ENTRY, TRANSACTION, SALE_INVOICE, PURCHASE_INVOICE)"),
      document_number_contains: z.string().optional().describe("Case-insensitive substring match on document_number"),
      clients_id: z.number().int().positive().optional().describe("Filter by clients_id"),
      per_page: z.number().int().min(1).max(500).optional().describe("Items per page when filtering (default 100, max 500)"),
    },
    { ...readOnly, title: "List Journals" },
    async (params) => {
      const hasFilter = params.date_from !== undefined
        || params.date_to !== undefined
        || params.registered !== undefined
        || params.operation_type !== undefined
        || params.document_number_contains !== undefined
        || params.clients_id !== undefined;
      if (!hasFilter) {
        const result = await api.journals.list({ page: params.page, modified_since: params.modified_since });
        const stripped = result.items.map(({ postings: _postings, ...rest }) => rest);
        // Always emit the same superset shape as the client-side path so callers
        // get a stable envelope regardless of which filter route was taken.
        const compact = {
          ...result,
          current_page: result.current_page,
          total_pages: result.total_pages,
          ...serverPageCounts(result),
          items: renderExternalEntity("journal", applyListView("journal", stripped, params.view)),
          filtered_client_side: false,
          warnings: [],
        };
        return { content: [{ type: "text", text: toMcpJson(compact) }] };
      }
      // The /journals endpoint supports effective-date and operation_type filters;
      // registered / clients_id /
      // document_number are applied client-side below over the narrowed set.
      const hasServerFilter = params.modified_since !== undefined
        || params.date_from !== undefined
        || params.date_to !== undefined
        || params.operation_type !== undefined;
      const all = hasServerFilter
        ? await api.journals.listAll({
            modified_since: params.modified_since,
            start_date: params.date_from,
            end_date: params.date_to,
            operation_type: params.operation_type,
          })
        : await api.journals.listAllCached();
      const docContains = params.document_number_contains?.toLowerCase();
      const filtered = all.filter((j) => {
        if (params.date_from && (!j.effective_date || j.effective_date < params.date_from)) return false;
        if (params.date_to && (!j.effective_date || j.effective_date > params.date_to)) return false;
        if (params.registered !== undefined && j.registered !== params.registered) return false;
        if (params.operation_type && j.operation_type !== params.operation_type) return false;
        if (params.clients_id !== undefined && j.clients_id !== params.clients_id) return false;
        if (docContains && !(j.document_number ?? "").toLowerCase().includes(docContains)) return false;
        return true;
      });
      const perPage = params.per_page ?? 100;
      // pageParam doesn't constrain `page` to positive integers, so defensively
      // floor + clamp here.
      const requestedPage = Math.max(1, Math.floor(params.page ?? 1));
      const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
      // out_of_range is surfaced so an LLM caller that over-paginates doesn't
      // mistake "past the end" for "legitimately empty page" silently.
      const outOfRange = requestedPage > totalPages;
      const start = (requestedPage - 1) * perPage;
      const stripped = filtered.slice(start, start + perPage)
        .map(({ postings: _postings, ...rest }) => rest);
      const items = renderExternalEntity("journal", applyListView("journal", stripped, params.view));
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            current_page: requestedPage,
            total_pages: totalPages,
            total_items: filtered.length,
            page_items: items.length,
            per_page: perPage,
            filtered_client_side: true,
            out_of_range: outOfRange,
            items,
            warnings: [],
          }),
        }],
      };
    });

  registerTool(server, "get_journal", "Get a journal entry by ID (includes postings)", idParam.shape, { ...readOnly, title: "Get Journal" }, async ({ id }) => {
    const result = await api.journals.get(id);
    return { content: [{ type: "text", text: toMcpJson(renderExternalEntity("journal", result)) }] };
  });

  registerTool(server, "create_journal",
    "Create a journal entry with postings. Equity guards: a journal touching share capital (2900) or unpaid share capital (2950) is held until " +
    "share_capital_change_confirmed is true; a dividend-shaped journal (debit retained earnings/result 2960/2970, credit an asset or liability) is held when it would " +
    "take the registered retained-earnings balance below zero. An owner exception needs the flag plus the single-use equity_exception_handle the refusal returns. " +
    "For a new dividend use prepare_dividend_package (full ÄS §157 check).", {
    title: z.string().optional().describe(`Journal entry title (max ${JOURNAL_TITLE_MAX_LENGTH} characters — the API rejects longer titles)`),
    effective_date: isoDateString("Entry date (YYYY-MM-DD)"),
    clients_id: z.number().optional().describe("Related client ID"),
    document_number: z.string().optional().describe("Document number. Recommended for imported or mechanism-crossing entries: a stable source reference (e.g. WISE:{id}, LY:{ref}, BANK:{stmt-ref}) — used for duplicate detection."),
    cl_currencies_id: z.string().optional().describe("Currency (default EUR)"),
    postings: jsonObjectArrayInput.describe(
      "Postings [{accounts_id, type: 'D'|'C', amount, accounts_dimensions_id?, base_amount?, projects_project_id?, projects_location_id?, projects_person_id?}]. " +
      "accounts_dimensions_id is REQUIRED when accounts_id has sub-accounts. " +
      "base_amount = EUR equivalent for non-EUR entries. " +
      "projects_* fields link the posting to project tracking dimensions."
    ),
    block_on_duplicate: z.boolean().optional().describe("Refuse creation when a bank posting looks like an already-booked duplicate (default false: warn only)."),
    share_capital_change_confirmed: shareCapitalConfirmedParam,
    equity_review_acknowledged: equityReviewParam,
    dividend_over_limit_acknowledged: dividendAcknowledgedParam,
    equity_exception_handle: equityExceptionHandleParam,
  }, { ...create, title: "Create Journal" }, async (rawParams) => {
    const params = desandboxAllStrings(rawParams);
    const titleError = journalTitleLengthError(params.title);
    if (titleError) return titleError;
    const postings = parsePostings(params.postings, params.cl_currencies_id);
    const [accounts, accountDimensions] = await Promise.all([
      api.readonly.getAccounts({ fresh: true }),
      api.readonly.getAccountDimensions(),
    ]);
    const postingErrors = validatePostingDimensions(postings, accounts, accountDimensions);
    if (postingErrors.length > 0) {
      return toolError({ error: "Account validation failed", details: postingErrors });
    }
    const balanceError = validatePostingsBalanced(postings);
    if (balanceError) {
      return toolError({ error: "Posting validation failed", details: [balanceError] });
    }
    // B5: a salary payment is never booked D payroll liability / C bank.
    const salary = await salaryJournalCheck(api, accounts, {
      title: params.title, document_number: params.document_number, cl_currencies_id: params.cl_currencies_id, postings,
    });
    if (salary.refusal) return toolError(salary.refusal);

    // The equity check through the create holds the connection's equity lock (Astra rr1 A1).
    const releaseEquityLock = await acquireEquityLock(api, equityJournalGuardApplies(postings, accounts, params.cl_currencies_id));
    try {
      const isEurJournal = (params.cl_currencies_id ?? "EUR").toUpperCase() === "EUR";

      // Cross-mechanism duplicate guard (Task 5): consult only when at least one
      // posting touches a known bank-account dimension — the exact shape of the
      // incident this guard exists for (a manual journal crediting a bank
      // dimension directly, later re-booked by a reconcile). Fast-pathed: a
      // journal with no bank-dimension posting never triggers a journals scan.
      const bankDimsResult = await resolveBankDimensionsSafe(api);
      const bankDimById = new Map(bankDimsResult.dimensions.map(d => [d.dimensionId, d]));
      const postingScans: Array<{
        dim: BankDimensionInfo;
        candidate: DuplicatePostingCandidate;
        scan: DuplicatePostingScanResult;
      }> = [];
      // T3-M1: reference-data resolution failed. We can no longer tell which
      // postings are bank postings, so if ANY posting carries a dimension (a
      // potential bank posting) surface a single scan-unavailable note through the
      // existing emit path; the fast-path (no dimensioned posting → no note) holds.
      if (!bankDimsResult.scanAvailable) {
        const firstDimPosting = postings.find(p => p.accounts_dimensions_id != null);
        if (firstDimPosting) {
          postingScans.push({
            dim: { dimensionId: firstDimPosting.accounts_dimensions_id!, accountId: -1, title: "" },
            candidate: {
              accountId: -1,
              dimensionId: firstDimPosting.accounts_dimensions_id!,
              amount: firstDimPosting.base_amount ?? firstDimPosting.amount,
              direction: firstDimPosting.type === "D" ? "D" : "C",
              date: params.effective_date,
            },
            scan: {
              scan_available: false,
              scan_note: bankDimsResult.scanNote,
              window_days: DUPLICATE_SCAN_WINDOW_DAYS,
              suspects: [],
            },
          });
        }
      }
      // The scan compares against journal postings' EUR base_amount, so a
      // non-EUR posting without an explicit base_amount has no comparable value
      // (isEurJournal is computed with the equity guards above).
      // A blocking scan gates the write: read journals live, not from cache.
      if (params.block_on_duplicate === true) api.journals.invalidateListCache();
      for (const posting of postings) {
        if (posting.accounts_dimensions_id == null) continue;
        const dim = bankDimById.get(posting.accounts_dimensions_id);
        if (!dim) continue;
        const eurAmount = posting.base_amount ?? (isEurJournal ? posting.amount : undefined);
        const candidate: DuplicatePostingCandidate = {
          accountId: dim.accountId,
          dimensionId: dim.dimensionId,
          amount: eurAmount ?? posting.amount,
          direction: posting.type === "D" ? "D" : "C",
          date: params.effective_date,
        };
        const scan: DuplicatePostingScanResult = eurAmount === undefined
          ? {
              scan_available: false,
              scan_note: "Cross-mechanism duplicate scan skipped: non-EUR posting without base_amount (no EUR-equivalent available to compare).",
              window_days: DUPLICATE_SCAN_WINDOW_DAYS,
              suspects: [],
            }
          : await annotateDistinctSourceReferences(
              await findDuplicateBankPostings(api, candidate, { windowOnly: true }),
              () => journalSourceReferenceIdentity(params.document_number, dim.dimensionId),
              () => api.transactions.listAll(),
            );
        postingScans.push({ dim, candidate, scan });
      }

      if (params.block_on_duplicate === true) {
        const conflicting = new Map<number, { journal_id: number; journal_title: string; date: string; amount: number | null }>();
        for (const ps of postingScans) {
          if (!ps.scan.scan_available) continue;
          for (const suspect of ps.scan.suspects) {
            if (conflicting.has(suspect.journal_id)) continue;
            conflicting.set(suspect.journal_id, {
              journal_id: suspect.journal_id,
              journal_title: wrapUntrustedOcr(suspect.journal_title) ?? "",
              date: suspect.date,
              amount: suspect.amount,
            });
          }
        }
        if (conflicting.size > 0) {
          const journalIds = [...conflicting.keys()];
          return toolError({
            error: "Possible duplicate bank posting",
            category: "possible_duplicate_posting",
            conflicting_journal_ids: journalIds,
            details: [...conflicting.values()],
            next_action: `Verify journal(s) ${journalIds.join(", ")} before creating this journal. Keep it held while any of them may be the same movement. Retry without block_on_duplicate only when fresh evidence (source document, bank statement) shows every listed journal is a different movement and the owner explicitly approves the separate booking.`,
          });
        }
      }

      // Equity guards (src/equity-journal-policy.ts), shared with update/confirm.
      const equity = await evaluateEquityJournalPolicy(api, accounts, {
        postings,
        clients_id: params.clients_id,
        document_number: params.document_number,
        effective_date: params.effective_date,
        cl_currencies_id: params.cl_currencies_id,
        share_capital_change_confirmed: params.share_capital_change_confirmed,
        dividend_over_limit_acknowledged: params.dividend_over_limit_acknowledged,
        equity_review_acknowledged: params.equity_review_acknowledged,
        equity_exception_handle: params.equity_exception_handle,
        stage: "create",
      }, runtimeSafetyContext);
      if (!equity.ok) return toolError(equity.refusal);
      const equityWarnings = equity.warnings;

      // Tool-only flags never reach the API payload.
      const {
        block_on_duplicate: _blockOnDuplicate,
        share_capital_change_confirmed: _shareCapitalConfirmed,
        dividend_over_limit_acknowledged: _dividendAcknowledged,
        equity_review_acknowledged: _equityReview,
        equity_exception_handle: _equityExceptionHandle,
        ...journalFields
      } = params;
      const result = await api.journals.create({
        ...journalFields,
        cl_currencies_id: params.cl_currencies_id ?? "EUR",
        postings,
      });
      requireCreatedId(result, "journal", "Look for it with list_journals (same date and title).");
      logAudit({
        tool: "create_journal", action: "CREATED", entity_type: "journal",
        entity_id: result.created_object_id,
        summary: `Created journal "${params.title ?? ""}" on ${params.effective_date}`,
        details: {
          effective_date: params.effective_date, title: params.title,
          document_number: params.document_number,
          ...equityAudit(equity.exceptions),
          postings: postings.map(p => ({
            accounts_id: p.accounts_id,
            type: p.type,
            amount: p.amount,
            accounts_dimensions_id: p.accounts_dimensions_id,
            base_amount: p.base_amount,
            projects_project_id: p.projects_project_id,
            projects_location_id: p.projects_location_id,
            projects_person_id: p.projects_person_id,
          })),
        },
      });

      // Collect advisory warnings across all bank-dimension postings, deduped by
      // journal_id so a journal that shows up as a suspect against more than one
      // posting (e.g. an inter-account transfer touching two bank dimensions) is
      // only reported once.
      const seenJournalIds = new Set<number>();
      let scanUnavailableNoteAdded = false;
      const warnings: string[] = [...salary.warnings, ...equityWarnings];
      const possibleDuplicatePostings: Array<{
        accounts_id: number;
        accounts_dimensions_id: number;
        amount: number;
        direction: "D" | "C";
        suspects: Array<Record<string, unknown>>;
      }> = [];
      for (const ps of postingScans) {
        const newSuspects = ps.scan.suspects.filter(s => !seenJournalIds.has(s.journal_id));
        newSuspects.forEach(s => seenJournalIds.add(s.journal_id));
        const filteredScan: DuplicatePostingScanResult = { ...ps.scan, suspects: newSuspects };
        const lines = formatDuplicatePostingWarnings(filteredScan, ps.candidate, t => wrapUntrustedOcr(t) ?? "");
        for (const line of lines) {
          if (!ps.scan.scan_available && ps.scan.scan_note && line === ps.scan.scan_note) {
            if (scanUnavailableNoteAdded) continue;
            scanUnavailableNoteAdded = true;
          }
          warnings.push(line);
        }
        if (newSuspects.length > 0) {
          possibleDuplicatePostings.push({
            accounts_id: ps.dim.accountId,
            accounts_dimensions_id: ps.dim.dimensionId,
            amount: ps.candidate.amount,
            direction: ps.candidate.direction,
            suspects: renderDuplicatePostingSuspects(newSuspects),
          });
        }
      }

      // Source-ref idempotency advisory (Task 9): when the caller stamps a stable
      // document_number (WISE:{id}, LY:{ref}, BANK:{stmt-ref}), surface an advisory
      // if a LIVE (non-deleted) journal already carries the same source reference.
      // Creation still proceeds — this is a soft signal, not a block. Cheap fields
      // only (listAll, no postings); a scan failure never blocks creation.
      //
      // Gate to SOURCE-reference-shaped values (`PREFIX:...`) only. Plain document
      // numbers (e.g. "INV-100") are legitimately reused across journals, so
      // scanning them produces false-positive advisories; the guard is meant for
      // stable mechanism-crossing references that carry a `WISE:`/`LY:`/`BANK:`-style
      // prefix.
      const isSourceRefShaped = /^[A-Za-z][\w-]*:/.test(params.document_number ?? "");
      if (params.document_number && isSourceRefShaped) {
        try {
          // Advisory only, after the write: an incremental refresh is enough.
          const existingJournals = await api.journals.listAll({ reportOnly: true });
          const priorLive = existingJournals.find(j =>
            j.is_deleted !== true &&
            j.id !== result.created_object_id &&
            j.document_number === params.document_number,
          );
          if (priorLive?.id != null) {
            warnings.push(`source reference already used by journal ${priorLive.id}`);
          }
        } catch {
          // Advisory only: an unavailable journals scan must never fail creation.
        }
      }

      return toolResponse({
        action: "created",
        entity: "journal",
        id: result.created_object_id,
        message: `Created journal${params.title ? ` "${params.title}"` : ""} on ${params.effective_date}.`,
        raw: result,
        ...(warnings.length > 0
          ? {
              warnings,
              ...(possibleDuplicatePostings.length > 0
                ? { extra: { possible_duplicate_postings: possibleDuplicatePostings } }
                : {}),
            }
          : {}),
      });
    } finally {
      releaseEquityLock();
    }
  });

  registerTool(server, "update_journal",
    "Update draft journal fields. Server-managed fields are rejected; registered effective_date requires invalidate_journal first. " +
    "A draft whose postings, date or currency change meets the create_journal equity guards.", {
    id: coerceId.describe("Journal ID"),
    data: jsonObjectInput.describe("Object with fields to update."),
    share_capital_change_confirmed: shareCapitalConfirmedParam,
    equity_review_acknowledged: equityReviewParam,
    dividend_over_limit_acknowledged: dividendAcknowledgedParam,
    equity_exception_handle: equityExceptionHandleParam,
  }, { ...mutate, title: "Update Journal" }, async ({ id, data, share_capital_change_confirmed, dividend_over_limit_acknowledged, equity_review_acknowledged, equity_exception_handle }) => {
    const parsed = desandboxAllStrings(parseJsonObject(data, "data"));
    const titleError = journalTitleLengthError(parsed.title);
    if (titleError) return titleError;
    return withJournalLock(api, id, async () => {
      // Fresh read: the registered gate must not act on a cached snapshot.
      api.journals.invalidateListCache();
      const current = await api.journals.get(id);
      const isConfirmed = current.registered === true;
      const equityWarnings: string[] = [];
      let equityExceptions: string[] = [];
      const updateErrors = validateUpdateFields(parsed, "journal", { isConfirmed });
      if (updateErrors.length > 0) {
        if (isConfirmed && Object.keys(parsed).length > 0) {
          return toolError({
            category: "confirmed_record_immutable",
            error: "Confirmed journal update contains ledger-bearing fields",
            details: updateErrors,
            next_action: "invalidate_journal, fetch the draft, update it, then explicitly re-confirm",
          });
        }
        return toolError({ error: "Invalid update fields", details: updateErrors });
      }
      // Draft postings get the same validation as create_journal.
      if (parsed.postings !== undefined) {
        const postings = parsePostings(parsed.postings, (parsed.cl_currencies_id as string | null | undefined) ?? current.cl_currencies_id);
        const [accounts, accountDimensions] = await Promise.all([
          api.readonly.getAccounts(),
          api.readonly.getAccountDimensions(),
        ]);
        const postingErrors = validatePostingDimensions(postings, accounts, accountDimensions);
        if (postingErrors.length > 0) {
          return toolError({ error: "Account validation failed", details: postingErrors });
        }
        const balanceError = validatePostingsBalanced(postings);
        if (balanceError) {
          return toolError({ error: "Posting validation failed", details: [balanceError] });
        }
        parsed.postings = postings;
      }
      // A draft whose ledger-bearing fields change meets the same equity guards
      // as create_journal, evaluated on the merged draft. A title-only edit is not.
      const guarded = !isConfirmed && ["postings", "effective_date", "cl_currencies_id", "currency_rate", "clients_id", "subclients_id"]
        .some(field => parsed[field] !== undefined);
      const accounts = guarded ? await api.readonly.getAccounts({ fresh: true }) : undefined;
      const mergedPostings = livePostings((parsed.postings as Posting[] | undefined) ?? current.postings);
      const mergedCurrency = (parsed.cl_currencies_id as string | null | undefined) ?? current.cl_currencies_id;
      // B5: the merged draft meets the create_journal salary-payment check when its postings or text change.
      if (!isConfirmed && (guarded || parsed.title !== undefined || parsed.document_number !== undefined)) {
        const chart = accounts ?? await api.readonly.getAccounts({ fresh: true });
        const salary = await salaryJournalCheck(api, chart, {
          id,
          title: (parsed.title as string | null | undefined) ?? current.title,
          document_number: (parsed.document_number as string | null | undefined) ?? current.document_number,
          cl_currencies_id: mergedCurrency,
          postings: mergedPostings,
        });
        if (salary.refusal) return toolError(salary.refusal);
        // Astra r2: an edit that keeps the payout (the merged draft still debits the liability against a bank) cannot
        // drop the evidence the draft already carries, e.g. by renaming "Palk" to "March payment".
        if (salary.warnings.length > 0) {
          const before = await salaryJournalCheck(api, chart, { ...current, id, postings: livePostings(current.postings) });
          if (before.refusal) {
            return toolError({
              ...before.refusal,
              error: `Journal ${id} debits the payroll liability and credits a bank account, and the draft is a salary payment; ` +
                "this edit keeps the payout and would only remove the salary evidence. Nothing was written.",
            });
          }
        }
        equityWarnings.push(...salary.warnings);
      }
      // Equity check through the update under the connection's equity lock (Astra rr1 A1).
      const outcome = await withEquityLock(api,
        accounts !== undefined && equityJournalGuardApplies(mergedPostings, accounts, mergedCurrency),
        async () => {
          if (accounts !== undefined) {
            const equity = await evaluateEquityJournalPolicy(api, accounts, {
              ...current,
              ...parsed,
              postings: mergedPostings,
              effective_date: String(parsed.effective_date ?? current.effective_date),
              cl_currencies_id: mergedCurrency,
              share_capital_change_confirmed,
              dividend_over_limit_acknowledged,
              equity_review_acknowledged,
              equity_exception_handle,
              stage: "update",
              entity_id: id,
            }, runtimeSafetyContext);
            if (!equity.ok) return { refusal: equity.refusal };
            equityWarnings.push(...equity.warnings);
            equityExceptions = equity.exceptions;
          }
          return { result: await api.journals.update(id, parsed) };
        });
      if ("refusal" in outcome) return toolError(outcome.refusal);
      const { result } = outcome;
      logAudit({
        tool: "update_journal", action: "UPDATED", entity_type: "journal", entity_id: id,
        summary: `Updated journal ${id}`,
        details: { fields_changed: Object.keys(parsed), ...equityAudit(equityExceptions) },
      });
      return toolResponse({
        action: "updated",
        entity: "journal",
        id,
        message: `Updated journal ${id}.`,
        raw: result,
        ...(equityWarnings.length > 0 ? { warnings: equityWarnings } : {}),
      });
    });
  });

  const removalParams = { ...idParam.shape, equity_review_acknowledged: equityReviewParam, equity_exception_handle: equityExceptionHandleParam };
  function guardedRemoval(action: "delete" | "invalidate") {
    return ({ id, ...flags }: { id: number } & EquityPolicyFlags) => withJournalLock(api, id, () => withEquityLock(api, true, async () => {
      api.journals.invalidateListCache();
      const journal = await api.journals.get(id);
      if (journal?.id !== id) return toolError("Journal identity could not be verified. Nothing was changed.");
      const equity = await evaluateJournalRemoval(api, journal, `${action}_journal`, id, flags, runtimeSafetyContext);
      if (!equity.ok) return toolError(equity.refusal);
      return lifecycleHandler(`${action}_journal`, action === "delete" ? "Deleted" : "Invalidated", "journal",
        key => api.journals[action](key), equity.exceptions)({ id });
    }));
  }

  registerTool(server, "delete_journal", "Delete a journal entry", removalParams, { ...destructive, title: "Delete Journal" }, guardedRemoval("delete"));

  registerTool(server, "confirm_journal",
    "Confirm/register a journal entry. IRREVERSIBLE — use invalidate_journal to reverse if needed. " +
    "A draft meets the create_journal equity guards (share capital, retained-earnings floor) before it is registered.", {
    ...idParam.shape,
    share_capital_change_confirmed: shareCapitalConfirmedParam,
    equity_review_acknowledged: equityReviewParam,
    dividend_over_limit_acknowledged: dividendAcknowledgedParam,
    equity_exception_handle: equityExceptionHandleParam,
  }, { ...destructive, title: "Confirm Journal" }, async ({ id, share_capital_change_confirmed, dividend_over_limit_acknowledged, equity_review_acknowledged, equity_exception_handle }) => {
    return withJournalLock(api, id, async () => {
      // Fresh read under the journal lock: the guard must see the draft as it will be registered.
      api.journals.invalidateListCache();
      const journal = await api.journals.get(id);
      const accounts = journal.registered === true ? undefined : await api.readonly.getAccounts({ fresh: true });
      // B5: a salary payment is never registered D payroll liability / C bank.
      const salary = accounts === undefined ? undefined
        : await salaryJournalCheck(api, accounts, { ...journal, id, postings: livePostings(journal.postings) });
      if (salary?.refusal) return toolError(salary.refusal);
      // Equity check through registration under the connection's equity lock (Astra rr1 A1).
      const outcome = await withEquityLock(api,
        accounts !== undefined && equityJournalGuardApplies(livePostings(journal.postings), accounts, journal.cl_currencies_id),
        async () => {
          let warnings: string[] = [];
          let exceptions: string[] = [];
          if (accounts !== undefined) {
            const equity = await evaluateEquityJournalPolicy(api, accounts, {
              ...journal,
              postings: livePostings(journal.postings),
              share_capital_change_confirmed,
              dividend_over_limit_acknowledged,
              equity_review_acknowledged,
              equity_exception_handle,
              stage: "confirm",
              entity_id: id,
            }, runtimeSafetyContext);
            if (!equity.ok) return { refusal: equity.refusal };
            warnings = [...(salary?.warnings ?? []), ...equity.warnings];
            exceptions = equity.exceptions;
          }
          try {
            return { result: await api.journals.confirm(id), warnings, exceptions };
          } catch (error) {
            return { uncertain: uncertainLifecycle("confirm_journal", "journal", id, error) };
          }
        });
      if ("refusal" in outcome) return toolError(outcome.refusal);
      if (outcome.uncertain) return outcome.uncertain;
      const { result, warnings, exceptions } = outcome;
      logAudit({
        tool: "confirm_journal", action: "CONFIRMED", entity_type: "journal", entity_id: id,
        summary: `Confirmed journal ${id}`,
        details: equityAudit(exceptions),
      });
      return toolResponse({
        action: "confirmed",
        entity: "journal",
        id,
        message: `Confirmed journal ${id}.`,
        raw: result,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    });
  });

  registerTool(server, "batch_confirm_journals",
    "Confirm/register multiple journals. IRREVERSIBLE per success; already-registered rows are skipped; failures and indeterminate outcomes are reported per ID.",
    {
      ids: z.array(z.number().int().positive()).min(1).max(500).describe("Journal IDs (positive integers, 1-500 entries)"),
      reason: z.string().min(1).max(500).describe("Short audit note for the batch confirmation. Required, max 500 chars."),
    },
    { ...destructive, title: "Batch Confirm Journals" },
    async ({ ids, reason }) => {
      const unique = [...new Set(ids)];
      // A cached list can say "registered" after an invalidation elsewhere.
      // Use one fresh detail read under the journal lock for both status and postings.
      const results: BatchConfirmJournalResult[] = [];
      let accounts: Account[] | undefined;
      let stoppedEarly: RateLimitBatchStop | undefined;
      for (const [index, id] of unique.entries()) {
        if (stopBeforeNextItem(unique.length - index, "journals")) break;
        // Equity guards with no flags: an exception is confirmed alone with confirm_journal.
        // A guarded draft holds the connection's equity lock from its check through its confirm (Astra rr1 A1).
        let releaseEquityLock: () => void = () => {};
        let readingJournal = true;
        let salaryWarnings: string[] = [];
        // The journal lock (Astra full2 A2) spans the fresh read through the confirm.
        const releaseJournalLock = await acquireJournalLock(api, id);
        try {
          // Fresh read of this journal only; the 500-id batch keeps the list cache (Fable A6).
          api.journals.invalidateItemCache(id);
          const journal = await api.journals.get(id);
          readingJournal = false;
          if (journal.registered === true) {
            releaseJournalLock();
            results.push({ id, status: "skipped_already_confirmed", error: "Journal is already registered — nothing to confirm." });
            continue;
          }
          accounts ??= await api.readonly.getAccounts({ fresh: true });
          // B5: a salary payment is held like an equity exception; the rest of the batch goes on.
          const salary = await salaryJournalCheck(api, accounts, { ...journal, id, postings: livePostings(journal.postings) });
          if (salary.refusal) {
            releaseJournalLock();
            results.push({
              id,
              status: "held_salary_payment",
              category: String(salary.refusal.category),
              error: String(salary.refusal.error),
              next_action: String(salary.refusal.next_action),
            });
            continue;
          }
          salaryWarnings = salary.warnings;
          releaseEquityLock = await acquireEquityLock(api,
            equityJournalGuardApplies(livePostings(journal.postings), accounts, journal.cl_currencies_id));
          const equity = await evaluateEquityJournalPolicy(api, accounts, {
            ...journal,
            postings: livePostings(journal.postings),
            stage: "confirm",
            entity_id: id,
            // No runtime: this tool never returns an equity_exception_handle (Fable A4).
          });
          if (!equity.ok) {
            releaseEquityLock();
            releaseJournalLock();
            results.push({
              id,
              status: "held_equity_guard",
              category: String(equity.refusal.category),
              error: `${String(equity.refusal.error)}. Not registered; confirm it alone with confirm_journal after the owner reviewed it.`,
            });
            continue;
          }
        } catch (error: unknown) {
          releaseEquityLock();
          releaseJournalLock();
          results.push({
            id,
            status: readingJournal && isNotFoundHttpError(error) ? "skipped_missing" : "lookup_failed",
            error: error instanceof Error ? error.message : String(error),
          });
          if (isRateLimitCooldownError(error)) {
            stoppedEarly = rateLimitBatchStop(error, unique.slice(index + 1));
            break;
          }
          continue;
        }
        try {
          await api.journals.confirm(id);
          logAudit({
            tool: "batch_confirm_journals", action: "CONFIRMED", entity_type: "journal", entity_id: id,
            summary: `Confirmed journal ${id}: ${reason}`,
            details: { reason },
          });
          results.push({ id, status: "confirmed", ...(salaryWarnings.length > 0 ? { warnings: salaryWarnings } : {}) });
        } catch (error: unknown) {
          // The company-switch stop ends the whole batch (nothing was sent).
          if (error instanceof CompanySwitchConfirmationRequiredError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          if (isMutationIndeterminate(error)) {
            // The confirm may have committed: never report it as a plain failure.
            logAudit({
              tool: "batch_confirm_journals", action: "MUTATION_INDETERMINATE", entity_type: "journal", entity_id: id,
              summary: `Confirm of journal ${id} is indeterminate: ${reason}`,
              details: { reason, operation: "confirm", mutation_may_have_occurred: true, next_action: `Freshly read journal ${id} before retrying.` },
            });
            results.push({ id, status: "indeterminate", may_have_occurred: true, error: message });
          } else {
            results.push({ id, status: "failed", error: message });
          }
          if (isRateLimitCooldownError(error)) {
            stoppedEarly = rateLimitBatchStop(error, unique.slice(index + 1));
            break;
          }
        } finally {
          releaseEquityLock();
          releaseJournalLock();
        }
      }
      const confirmed = results.filter(r => r.status === "confirmed").length;
      const skipped = results.filter(r =>
        r.status === "skipped_already_confirmed" || r.status === "skipped_missing",
      ).length;
      const lookupFailed = results.filter(r => r.status === "lookup_failed").length;
      const failed = results.filter(r => r.status === "failed").length;
      const indeterminate = results.filter(r => r.status === "indeterminate").length;
      const held = results.filter(r => r.status === "held_equity_guard" || r.status === "held_salary_payment").length;
      const payload: BatchConfirmJournalsPayload = {
        requested: unique.length,
        confirmed_count: confirmed,
        skipped_count: skipped,
        lookup_failed_count: lookupFailed,
        failed_count: failed,
        indeterminate_count: indeterminate,
        held_count: held,
        reason,
        ...(stoppedEarly ? { stopped_early: stoppedEarly } : {}),
        results,
      };
      return {
        content: [{
          type: "text",
          text: toMcpJson(payload),
        }],
      };
    });

  registerTool(server, "invalidate_journal",
    "Invalidate (reverse) a confirmed journal entry. Returns it to unconfirmed status for editing or deletion. RPS § 10: corrections must stay traceable — tell the user to record why the entry was reversed and what replaces it.",
    removalParams, { ...destructive, title: "Invalidate Journal" }, guardedRemoval("invalidate"));
}
