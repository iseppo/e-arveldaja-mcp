import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../../mcp-json.js";
import { desandboxAllStrings, renderExternalEntity } from "../../external-text-renderer.js";
import { readOnly, create, mutate, destructive } from "../../annotations.js";
import { logAudit } from "../../audit-log.js";
import { toolError } from "../../tool-error.js";
import { toolResponse } from "../../tool-response.js";
import { lifecycleHandler } from "./lifecycle-handler.js";
import { isNotFoundHttpError } from "../../http-client.js";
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
import type { ApiContext } from "./shared.js";
import {
  coerceId,
  idParam,
  isoDateString,
  jsonObjectArrayInput,
  jsonObjectInput,
  pageParam,
  parseJsonObject,
  parsePostings,
  validatePostingsBalanced,
  validateUpdateFields,
} from "./shared.js";
import { isMutationIndeterminate } from "../../mutation-outcome.js";
import { JOURNAL_TITLE_MAX_LENGTH, journalTitleLengthMessage } from "../../api/journals.api.js";
import { detectDividendShape, retainedEarningsFloor, shareCapitalAccountsTouched } from "../../equity-journal-guard.js";
import { loadJournalsWithOpeningBalance } from "../../opening-balance-journal.js";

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

export function registerJournalTools(server: McpServer, api: ApiContext): void {
  // =====================
  // JOURNALS
  // =====================

  registerTool(server, "list_journals",
    "List journal entries. Paginated. Brief view omits postings; use view='full' for headers or get_journal for postings.",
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
        const result = await api.journals.list(params);
        const stripped = result.items.map(({ postings: _postings, ...rest }) => rest);
        // Always emit the same superset shape as the client-side path so callers
        // get a stable envelope regardless of which filter route was taken.
        const perPage = params.per_page ?? result.items.length;
        const compact = {
          ...result,
          current_page: result.current_page,
          total_pages: result.total_pages,
          total_items: (result as { total_items?: number }).total_items
            ?? result.items.length,
          per_page: (result as { per_page?: number }).per_page ?? perPage,
          items: renderExternalEntity("journal", applyListView("journal", stripped, params.view)),
          filtered_client_side: false,
          out_of_range: false,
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
    "take the registered retained-earnings balance below zero. For a new dividend use prepare_dividend_package (full ÄS §157 check).", {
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
    share_capital_change_confirmed: z.boolean().optional().describe(
      "Set true only after the owner confirmed that this share-capital change mirrors a business-register (äriregister) change. " +
      "Historical share-capital entries usually look wrong only when read without the opening-balance (INITIAL) journal: check that first.",
    ),
    dividend_over_limit_acknowledged: z.boolean().optional().describe(
      "Set true only after the owner reviewed the shortfall: to record a dividend already paid although it exceeds retained earnings " +
      "(ÄS §157), once the owner decided how the excess is returned or set off; or for a non-dividend correction against retained " +
      "earnings (prior-period error, RPS §10). Never use it to book a new dividend: use prepare_dividend_package.",
    ),
  }, { ...create, title: "Create Journal" }, async (rawParams) => {
    const params = desandboxAllStrings(rawParams);
    const titleError = journalTitleLengthError(params.title);
    if (titleError) return titleError;
    const postings = parsePostings(params.postings);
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

    // Equity guards (src/equity-journal-guard.ts). A live 2026 incident: an
    // agent "corrected" correct 2018 share-capital entries it read without the
    // opening journal, and booked a paid dividend over retained earnings.
    const shareCapitalAccounts = shareCapitalAccountsTouched(postings, accounts);
    if (shareCapitalAccounts.length > 0 && params.share_capital_change_confirmed !== true) {
      return toolError({
        error: "Share-capital change needs owner confirmation",
        category: "share_capital_change_requires_confirmation",
        accounts: shareCapitalAccounts,
        details: [
          "Share capital changes only with a business-register entry (founding, increase, decrease, payment of unpaid capital).",
          "Before correcting earlier share-capital entries, read the account with the opening-balance (INITIAL) journal: " +
          "compute_account_balance with include_entries. Entries that look wrong alone often net to the registered capital.",
        ],
        next_action: "Show the owner the registered share capital and the proposed postings. Retry with " +
          "share_capital_change_confirmed: true only after the owner confirms the business-register change. Nothing was written.",
      });
    }
    const equityWarnings: string[] = [];
    const isEurJournal = (params.cl_currencies_id ?? "EUR").toUpperCase() === "EUR";
    const dividendShape = detectDividendShape(postings, accounts, params.cl_currencies_id);
    if (dividendShape) {
      const acknowledged = params.dividend_over_limit_acknowledged === true;
      let floor: ReturnType<typeof retainedEarningsFloor> | undefined;
      let unavailableReason: string | undefined;
      try {
        const { journals } = await loadJournalsWithOpeningBalance(api);
        floor = retainedEarningsFloor(journals, accounts, params.effective_date, dividendShape.netDecrease);
      } catch (error) {
        unavailableReason = `Ledger read failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (!unavailableReason && dividendShape.amountUnverified) {
        unavailableReason = "A foreign-currency debit on retained earnings has no base_amount (EUR value); pass base_amount.";
      }
      if (!unavailableReason && floor && floor.unverified_journal_ids.length > 0) {
        unavailableReason = `Journals ${floor.unverified_journal_ids.join(", ")} carry a foreign 2960/2970 posting without base_amount.`;
      }
      if (unavailableReason || !floor) {
        if (!acknowledged) {
          return toolError({
            error: "Retained-earnings check unavailable for a dividend-shaped journal",
            category: "dividend_capacity_check_unavailable",
            dividend_shape: dividendShape,
            reason: wrapUntrustedOcr(unavailableReason ?? "unknown") ?? "",
            next_action: "Book a new dividend with prepare_dividend_package. Nothing was written.",
          });
        }
        equityWarnings.push("Dividend-shaped journal: the retained-earnings check was unavailable; booked on the owner's acknowledgement.");
      } else if (dividendShape.netDecrease > 0 && floor.balance_after < 0) {
        if (!acknowledged) {
          return toolError({
            error: "Dividend exceeds retained earnings",
            category: "dividend_exceeds_retained_earnings",
            dividend_shape: dividendShape,
            retained_earnings: floor,
            details: [
              `Registered retained earnings on ${floor.as_of} are ${floor.balance_before.toFixed(2)} EUR; ` +
              `this journal reduces them by ${floor.dividend.toFixed(2)} EUR, leaving ${floor.balance_after.toFixed(2)} EUR.`,
              "ÄS §157 lg 1: a dividend may not exceed distributable profit. An unlawful payout must be returned or set off.",
              "Only registered journals count: if last year's close (D 9000 / K 2970, D 2970 / K 2960) is still a draft, register it first. " +
              "If this is not a distribution but a correction against retained earnings (prior-period error), ask the owner before acknowledging.",
            ],
            next_action: "Tell the owner now. Book a new dividend with prepare_dividend_package. To record a payout that already " +
              "happened, retry with dividend_over_limit_acknowledged: true after the owner decided how the excess is returned or set off. " +
              "Nothing was written.",
          });
        }
        equityWarnings.push(
          `Dividend exceeds retained earnings by ${(-floor.balance_after).toFixed(2)} EUR (ÄS §157 lg 1); booked on the owner's acknowledgement. ` +
          "Document how the excess is returned or set off.",
        );
      } else {
        equityWarnings.push(
          `Dividend-shaped journal: registered retained earnings on ${floor.as_of} cover it (${floor.balance_after.toFixed(2)} EUR left). ` +
          "This is a ledger floor only; the full ÄS §157 check (approved report, net-assets floor) is prepare_dividend_package.",
        );
      }
    }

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
            await findDuplicateBankPostings(api, candidate),
            () => journalSourceReferenceIdentity(params.document_number, dim.dimensionId),
            () => api.transactions.listAll(),
          );
      postingScans.push({ dim, candidate, scan });
    }

    if (params.block_on_duplicate === true) {
      const conflicting = new Map<number, { journal_id: number; journal_title: string; date: string; amount: number }>();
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
          next_action: `Verify journal(s) ${journalIds.join(", ")} before creating this journal, or retry without block_on_duplicate to proceed with an advisory warning.`,
        });
      }
    }

    // Tool-only flags never reach the API payload.
    const {
      block_on_duplicate: _blockOnDuplicate,
      share_capital_change_confirmed: _shareCapitalConfirmed,
      dividend_over_limit_acknowledged: _dividendAcknowledged,
      ...journalFields
    } = params;
    const result = await api.journals.create({
      ...journalFields,
      cl_currencies_id: params.cl_currencies_id ?? "EUR",
      postings,
    });
    logAudit({
      tool: "create_journal", action: "CREATED", entity_type: "journal",
      entity_id: result.created_object_id,
      summary: `Created journal "${params.title ?? ""}" on ${params.effective_date}`,
      details: {
        effective_date: params.effective_date, title: params.title,
        document_number: params.document_number,
        ...(params.share_capital_change_confirmed === true ? { share_capital_change_confirmed: true } : {}),
        ...(params.dividend_over_limit_acknowledged === true ? { dividend_over_limit_acknowledged: true } : {}),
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
    const warnings: string[] = [...equityWarnings];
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
        const existingJournals = await api.journals.listAll();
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
  });

  registerTool(server, "update_journal", "Update draft journal fields. Server-managed fields are rejected; registered effective_date requires invalidate_journal first.", {
    id: coerceId.describe("Journal ID"),
    data: jsonObjectInput.describe("Object with fields to update."),
  }, { ...mutate, title: "Update Journal" }, async ({ id, data }) => {
    const parsed = desandboxAllStrings(parseJsonObject(data, "data"));
    const titleError = journalTitleLengthError(parsed.title);
    if (titleError) return titleError;
    // Fresh read: the registered gate must not act on a cached snapshot.
    api.journals.invalidateListCache();
    const current = await api.journals.get(id);
    const isConfirmed = current.registered === true;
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
      const postings = parsePostings(parsed.postings);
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
    const result = await api.journals.update(id, parsed);
    logAudit({
      tool: "update_journal", action: "UPDATED", entity_type: "journal", entity_id: id,
      summary: `Updated journal ${id}`,
      details: { fields_changed: Object.keys(parsed) },
    });
    return toolResponse({
      action: "updated",
      entity: "journal",
      id,
      message: `Updated journal ${id}.`,
      raw: result,
    });
  });

  registerTool(server, "delete_journal", "Delete a journal entry", idParam.shape, { ...destructive, title: "Delete Journal" }, lifecycleHandler("delete_journal", "Deleted", "journal", (id) => api.journals.delete(id)));

  registerTool(server, "confirm_journal", "Confirm/register a journal entry. IRREVERSIBLE — use invalidate_journal to reverse if needed.", idParam.shape, { ...destructive, title: "Confirm Journal" }, lifecycleHandler("confirm_journal", "Confirmed", "journal", (id) => api.journals.confirm(id)));

  registerTool(server, "batch_confirm_journals",
    "Confirm/register multiple journals. IRREVERSIBLE per success; already-registered rows are skipped; failures and indeterminate outcomes are reported per ID.",
    {
      ids: z.array(z.number().int().positive()).min(1).max(500).describe("Journal IDs (positive integers, 1-500 entries)"),
      reason: z.string().min(1).max(500).describe("Short audit note for the batch confirmation. Required, max 500 chars."),
    },
    { ...destructive, title: "Batch Confirm Journals" },
    async ({ ids, reason }) => {
      const unique = [...new Set(ids)];
      // Bulk pre-fetch via listAllCached so a 500-ID batch doesn't make 500 serial
      // GET calls (~50s at 10 req/sec). Falls back to per-ID lookup for IDs not
      // present in the aggregate (e.g. brand-new journals created after the
      // cache was populated).
      const allJournals = await api.journals.listAllCached();
      const byId = new Map(allJournals.filter(j => j.id != null).map(j => [j.id!, j]));
      const results: Array<{
        id: number;
        status: "confirmed" | "skipped_already_confirmed" | "skipped_missing" | "lookup_failed" | "failed" | "indeterminate";
        error?: string;
        may_have_occurred?: true;
      }> = [];
      for (const id of unique) {
        // Pre-check lets us categorize already-registered journals (which the API
        // rejects) separately from real failures, matching the delete-batch shape.
        let alreadyRegistered = false;
        const cachedJournal = byId.get(id);
        if (cachedJournal) {
          alreadyRegistered = cachedJournal.registered === true;
        } else {
          try {
            const existing = await api.journals.get(id);
            alreadyRegistered = existing.registered === true;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            const isNotFound = isNotFoundHttpError(error);
            results.push({
              id,
              status: isNotFound ? "skipped_missing" : "lookup_failed",
              error: message,
            });
            continue;
          }
        }
        if (alreadyRegistered) {
          results.push({
            id,
            status: "skipped_already_confirmed",
            error: "Journal is already registered — nothing to confirm.",
          });
          continue;
        }
        try {
          await api.journals.confirm(id);
          logAudit({
            tool: "batch_confirm_journals", action: "CONFIRMED", entity_type: "journal", entity_id: id,
            summary: `Confirmed journal ${id}: ${reason}`,
            details: { reason },
          });
          results.push({ id, status: "confirmed" });
        } catch (error: unknown) {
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
        }
      }
      const confirmed = results.filter(r => r.status === "confirmed").length;
      const skipped = results.filter(r =>
        r.status === "skipped_already_confirmed" || r.status === "skipped_missing",
      ).length;
      const lookupFailed = results.filter(r => r.status === "lookup_failed").length;
      const failed = results.filter(r => r.status === "failed").length;
      const indeterminate = results.filter(r => r.status === "indeterminate").length;
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            requested: unique.length,
            confirmed_count: confirmed,
            skipped_count: skipped,
            lookup_failed_count: lookupFailed,
            failed_count: failed,
            indeterminate_count: indeterminate,
            reason,
            results,
          }),
        }],
      };
    });

  registerTool(server, "invalidate_journal",
    "Invalidate (reverse) a confirmed journal entry. Returns it to unconfirmed status for editing or deletion. RPS § 10: corrections must stay traceable — tell the user to record why the entry was reversed and what replaces it.",
    idParam.shape, { ...mutate, title: "Invalidate Journal" }, lifecycleHandler("invalidate_journal", "Invalidated", "journal", (id) => api.journals.invalidate(id)));
}
