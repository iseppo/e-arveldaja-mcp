import { wrapUntrustedOcr } from "../mcp-json.js";
import { buildBatchExecutionContract } from "../batch-execution.js";
import { buildWorkflowEnvelope } from "../workflow-response.js";
import { cappedWarnings, createOperationSummary, type OperationSummaryV1 } from "../operation-summary.js";
import { ResponseBudgetError } from "../response-budget.js";
import { PlanStoreError } from "../plan-store.js";
import type { CompactReviewItem, CompactWarning } from "../operation-outcome.js";
import { currentToolProfile, isToolVisibleForProfile } from "../tool-profile.js";
import { boundedRecoveryList } from "./recovery-list.js";
import { bankRecovery } from "./bank-recovery.js";
import type { PartialClassificationMutation } from "./classification-types.js";
import { DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION, PARTLY_SETTLED_NEXT_ACTION } from "../banking/transaction-material-snapshot.js";
import type {
  ApplyClassificationsResult,
  ApplyClassificationGroupResult,
  InvoiceMatchedRow,
  UnmatchedAnalysisResult,
} from "./classification-operations.js";

// OUTPUT layer for the classification path. The only classification module that
// shapes MCP envelopes. It owns ALL wrapUntrustedOcr sandboxing (the analyze
// double-wrap of counterparty/description, the compact surfaces) plus the
// workflow / batch-execution builders. The typed operation returns UNWRAPPED
// domain data. standard/full keep the byte-identical FULL envelope;
// guided/guided-sales receive the token-lean compact presenter.

// --- FULL analyze envelope (standard/full — byte-identical to the tool) -------

/**
 * Reproduce the classify_unmatched_transactions FULL envelope exactly, including
 * the pre-refactor DOUBLE-wrap of transaction description/bank_account_name
 * (wrapped once in the former toClassifiedResult, again in sanitizedGroups) and
 * the single-wrap of counterparty fields. Key order matches the pre-refactor
 * handler so the standard/full public surface is unchanged.
 */
export function renderUnmatchedAnalysisFull(input: { result: UnmatchedAnalysisResult }): Record<string, unknown> {
  const { result } = input;
  // display_counterparty and each transaction's description/bank_account_name
  // originate from bank-statement import and are attacker-controllable at the
  // counterparty layer. Wrap at the MCP boundary so classify output reaching the
  // LLM is sandboxed. apply_transaction_classifications re-fetches transactions
  // by id, so wrapped text in the JSON payload never participates in lookups.
  const sanitizedGroups = result.groups.map(group => ({
    ...group,
    // normalized_counterparty is derived from imported bank-statement text and
    // would otherwise leak unwrapped via the `...group` spread. Wrap it with the
    // same OCR sandbox as display_counterparty.
    normalized_counterparty: wrapUntrustedOcr(group.normalized_counterparty) ?? group.normalized_counterparty,
    display_counterparty: wrapUntrustedOcr(group.display_counterparty) ?? group.display_counterparty,
    transactions: group.transactions.map(transaction => {
      // First wrap reproduces the former toClassifiedResult; the second
      // reproduces sanitizedGroups — the pre-refactor double-wrap byte-for-byte.
      const innerDescription = wrapUntrustedOcr(transaction.description ?? undefined);
      const innerBankAccountName = wrapUntrustedOcr(transaction.bank_account_name ?? undefined);
      return {
        ...transaction,
        description: wrapUntrustedOcr(innerDescription ?? undefined),
        bank_account_name: wrapUntrustedOcr(innerBankAccountName ?? undefined),
      };
    }),
  }));

  return {
    schema_version: 1,
    accounts_dimensions_id: result.accountsDimensionsId,
    period: {
      from: result.dateFrom ?? "all",
      to: result.dateTo ?? "all",
    },
    total_unconfirmed: result.totalUnconfirmed,
    total_unmatched: result.totalUnmatched,
    category_counts: result.categoryCounts,
    groups: sanitizedGroups,
    // F6: rows taken out of classification (never dropped): open-invoice
    // payments first, then the ledger check's rows.
    total_partitioned_out: result.totalPartitionedOut,
    invoice_matched: result.invoiceMatched.map(wrapInvoiceMatchedRow),
    already_booked: result.alreadyBooked.map(wrapPartitionedRow),
    own_transfers: result.ownTransfers.map(wrapPartitionedRow),
    possible_duplicates: result.possibleDuplicates.map(wrapPartitionedRow),
    ...(result.ledgerContextUnavailable !== undefined ? { ledger_context_unavailable: result.ledgerContextUnavailable } : {}),
  };
}

/** The counterparty is remitter-controlled bank-statement text. */
function wrapPartitionedRow<T extends { counterparty?: string }>(row: T): T {
  return row.counterparty !== undefined ? { ...row, counterparty: wrapUntrustedOcr(row.counterparty) ?? row.counterparty } : row;
}

/** The invoice number and the matched order/cart reference can come from a PDF. */
function wrapInvoiceMatchedRow(row: InvoiceMatchedRow): InvoiceMatchedRow {
  return {
    ...wrapPartitionedRow(row),
    ...(row.invoice_number !== undefined ? { invoice_number: wrapUntrustedOcr(row.invoice_number) ?? row.invoice_number } : {}),
    ...(row.matched_reference !== undefined ? { matched_reference: wrapUntrustedOcr(row.matched_reference) ?? row.matched_reference } : {}),
  };
}

/** One aggregate warning per non-empty partition list, so the size stays constant. */
function partitionWarnings(result: UnmatchedAnalysisResult): CompactWarning[] {
  const invoiceList = (rows: InvoiceMatchedRow[]) => rows.slice(0, 5)
    .map(row => `${row.transaction_id} → ${row.invoice_type === "sale_invoice" ? "sale" : "purchase"} invoice ${row.invoice_id ?? "?"} by ${row.matched_by}`)
    .join("; ");
  const residual = result.invoiceMatched.filter(row => row.matched_by === "partial_payment_residual");
  const matched = result.invoiceMatched.filter(row => row.matched_by !== "partial_payment_residual");
  const warnings: CompactWarning[] = matched.length > 0
    ? [{
        code: "invoice_matched",
        message: `${matched.length} transaction(s) may pay an open invoice and were not classified; reconcile them with reconcile_bank_transactions mode="suggest" (${invoiceList(matched)}${matched.length > 5 ? "; …" : ""})`,
      }]
    : [];
  const selfIban = (row: UnmatchedAnalysisResult["ownTransfers"][number]) => row.reasons.includes("counterparty_iban_is_source");
  const lists: Array<[string, Array<{ transaction_id: number }>, string]> = [
    ["invoice_partly_paid", residual, `may pay the rest of a partly paid invoice (${invoiceList(residual)}). ${PARTLY_SETTLED_NEXT_ACTION}`],
    ["already_booked", result.alreadyBooked, "already booked by a journal carrying their bank reference; verify, then delete the PROJECT row after the owner approves"],
    ["counterparty_iban_is_source", result.ownTransfers.filter(selfIban), "show the source account as counterparty. Verify the statement and correct the row before booking"],
    ["own_transfers", result.ownTransfers.filter(row => !selfIban(row)), "transfers between own accounts; reconcile with reconcile_bank_transactions mode=\"inter_account_dry_run\""],
    [DIRECTION_TYPE_CONFLICT, result.possibleDuplicates.filter(row => row.code === DIRECTION_TYPE_CONFLICT),
      `have a statement marker that contradicts the direction stored in e-arveldaja. ${DIRECTION_TYPE_CONFLICT_NEXT_ACTION}`],
    ["possible_duplicates", result.possibleDuplicates.filter(row => row.code !== DIRECTION_TYPE_CONFLICT), "may already be booked by a journal; compare before deleting or classifying"],
  ];
  warnings.push(...lists
    .filter(([, rows]) => rows.length > 0)
    .map(([code, rows, text]) => {
      const shown = rows.slice(0, 5).map(row => row.transaction_id).join(", ");
      return {
        code,
        message: `${rows.length} transaction(s) ${text} (${shown}${rows.length > 5 ? ", …" : ""})`,
      };
    }));
  if (result.ledgerContextUnavailable !== undefined) {
    warnings.push({ code: "ledger_context_unavailable", message: result.ledgerContextUnavailable });
  }
  return warnings;
}

// --- FULL apply envelope (standard/full — byte-identical to the tool) ---------

export interface ApplyClassificationsFullInput {
  readonly result: ApplyClassificationsResult;
  /** The original classifications_json input echoed into workflow suggested_args
   * (string or object, exactly as the caller passed it). */
  readonly classificationsJson: unknown;
}

/**
 * The approval summary of an apply: purchase-invoice groups and direct GL
 * confirmations (history-based account_distribution, no invoice) are counted
 * separately, so the summary names the effect execute will have.
 */
function directConfirmationCount(result: ApplyClassificationsResult): number {
  return result.results.filter(group => group.status === "dry_run_preview" && group.direct_confirmation === true).length;
}

/** Execute creates one purchase invoice per transaction, so a group can hold several. */
function plannedInvoiceCount(result: ApplyClassificationsResult): number {
  return result.results.reduce((total, group) => total + (group.would_create_invoices ?? 0), 0);
}

function applyClassificationsMessage(result: ApplyClassificationsResult): string {
  const { dryRun, summary } = result;
  if (!dryRun) return `Applied ${summary.applied} classification group(s), skipped ${summary.skipped}, and failed ${summary.failed}.`;
  const direct = directConfirmationCount(result);
  const groups = result.results.filter(group => group.status === "dry_run_preview").length - direct;
  const directPart = direct > 0
    ? `, confirm the bank transactions of ${direct} group(s) directly to an account (no purchase invoice)`
    : "";
  return `Classification dry run would create ${plannedInvoiceCount(result)} purchase invoice(s) in ${groups} group(s)${directPart}, skip ${summary.skipped}, and fail ${summary.failed}.`;
}

export function renderApplyClassificationsFull(input: ApplyClassificationsFullInput): Record<string, unknown> {
  const { result, classificationsJson } = input;
  const { mode, dryRun, summary } = result;
  // `counterparty` is bank-statement text a remitter controls, and `notes`
  // interpolates it into prose. The analysis renderer already sandboxes the same
  // value; this envelope returned it raw, so the identical payload reached the
  // model unfenced through apply / dry_run_apply on the default profile.
  // The apply path re-fetches transactions by id, so wrapped display text here
  // never participates in a lookup.
  // The note entries are server-authored prose and stay unfenced; the one that
  // interpolates the remitter-controlled counterparty sandboxes it where it
  // enters the sentence (classification-operations.ts), so clean operator
  // guidance is not buried in sandbox markers.
  const results = result.results.map(row => ({
    ...row,
    ...(typeof row.counterparty === "string" ? { counterparty: wrapUntrustedOcr(row.counterparty) } : {}),
  }));
  // P0-2: the dry-run's next step is execute_apply, which REQUIRES the
  // consume-once plan_handle minted here. Echo it into the suggested_args so the
  // reviewed → execute hop carries the binding (a bare classifications_json can
  // no longer authorize a mutation).
  const workflowArgs = {
    classifications_json: classificationsJson,
    execute: true,
    ...(result.planHandle !== undefined ? { plan_handle: result.planHandle } : {}),
  };
  const workflowSummary = applyClassificationsMessage(result);
  const workflow = buildWorkflowEnvelope({
    summary: workflowSummary,
    dry_run_steps: dryRun
      ? [{
          tool: "apply_transaction_classifications",
          summary: workflowSummary,
          suggested_args: workflowArgs,
          preview: { ...summary, direct_confirmation: directConfirmationCount(result), would_create: plannedInvoiceCount(result) },
        }]
      : [],
  });

  return {
    mode,
    dry_run: dryRun,
    summary,
    ...(result.planHandle !== undefined ? { plan_handle: result.planHandle } : {}),
    workflow,
    results,
    execution: buildBatchExecutionContract({
      mode,
      summary,
      results: results.filter(result =>
        result.status === "applied" ||
        result.status === "dry_run_preview"
      ),
      skipped: results.filter(result => result.status === "skipped"),
      errors: results.filter(result => result.status === "failed"),
    }),
  };
}

// --- COMPACT presenters (guided / guided-sales) ------------------------------
//
// The scalar summary (counts, ≤3 samples, clean groups OMITTED) is approximately
// CONSTANT between 10 and 100 clean groups. Unresolved (review-only) groups
// surface as warnings; PARTIAL MUTATIONS and processing FAILURES surface as
// blockers, first, never hidden. All free text (counterparty) is
// wrapUntrustedOcr-wrapped here; NO raw bank-statement text enters the compact
// summary.
//
// Store constraint: classify has no execution-plan / result store, so a page
// handle cannot be handed back (verified). Mirroring the sibling receipt-batch
// domain (Task 8), the apply dry_run_apply compact INLINES the SAME reviewed
// classifications_json for execute_apply (self-completable, approval_required),
// and a completed execute_apply points at continue_accounting_workflow. The
// analysis compact likewise inlines a ready-to-send classifications_json (only
// the auto-bookable groups, reduced to the fields apply reads) into its
// dry_run_apply next_action, bounded by RESPONSE_BUDGETS.batch.hard; past that
// bound it omits next_action and emits a narrow-the-range warning instead.

export interface ClassificationAnalysisCompactInput {
  readonly result: UnmatchedAnalysisResult;
  readonly accountsDimensionsId: number;
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly connectionName?: string;
}

export function renderClassificationAnalysisCompact(
  input: ClassificationAnalysisCompactInput,
): { summary: OperationSummaryV1 } {
  const { result } = input;
  const groups = result.groups;
  const unresolvedGroups = groups.filter(group => group.apply_mode === "review_only");
  const historyGroups = groups.filter(group => group.apply_mode === "account_distribution");

  const counts: Record<string, number> = {
    unconfirmed: result.totalUnconfirmed,
    unmatched: result.totalUnmatched,
    groups: groups.length,
    unresolved: unresolvedGroups.length,
    history_distribution: historyGroups.length,
    partitioned_out: result.totalPartitionedOut,
    invoice_matched: result.invoiceMatched.length,
    already_booked: result.alreadyBooked.length,
    own_transfers: result.ownTransfers.length,
    possible_duplicates: result.possibleDuplicates.length,
    ...result.categoryCounts,
  };

  // Unresolved (review-only) groups surface as warnings (3 + an "N more"
  // notice); the counterparty is the only free text and is OCR-sandbox-wrapped.
  const warnings: CompactWarning[] = cappedWarnings(
    "needs_review",
    unresolvedGroups.map(group => ({
      item_id: wrapUntrustedOcr(group.display_counterparty) ?? "",
      code: "needs_review",
      // Unresolved bank history and payroll guidance: server-authored (counts and account ids only).
      message: `Group classified as ${group.category} needs manual review before booking (apply_mode ${group.apply_mode}).${group.suggested_booking.counterparty_history ? ` ${group.suggested_booking.reason}` : ""}${group.payroll_guidance ? ` ${group.payroll_guidance.next_action}` : ""}${group.rules_error ? ` ${group.rules_error}` : ""}`,
    })),
    "the standard/full profile lists every group; or narrow date_from/date_to to see them here.",
  );
  // A history-based group is auto-bookable through the plan-bound apply; the
  // proposed account and its evidence are shown so the approval names them.
  const historyWarnings: CompactWarning[] = cappedWarnings(
    "history_distribution",
    historyGroups.map(group => {
      const history = group.suggested_booking.transaction_history;
      const dimension = group.suggested_booking.purchase_account_dimensions_id;
      return {
        item_id: wrapUntrustedOcr(group.display_counterparty) ?? "",
        code: "history_distribution",
        message: `${group.transactions.length} transaction(s) would be confirmed to account ${group.suggested_booking.purchase_account_id}${dimension !== undefined ? ` dimension ${dimension}` : ""}: all ${history?.history_total ?? 0} earlier confirmed rows of this counterparty were booked there (journals ${history?.last_journal_ids.join(", ") ?? ""}).`,
      };
    }),
    "the standard/full profile lists every group; or narrow date_from/date_to to see them here.",
  );

  const samples = groups.slice(0, 3).map((group, index) => ({
    i: index,
    category: group.category,
    apply_mode: group.apply_mode,
    counterparty: wrapUntrustedOcr(group.display_counterparty),
    transactions: group.transactions.length,
    total_amount: group.total_amount,
  }));

  const ledgerWarnings = partitionWarnings(result);
  const status: OperationSummaryV1["status"] = unresolvedGroups.length > 0 || ledgerWarnings.length > 0 ? "needs_review" : "completed";
  const message = `Classified ${result.totalUnmatched} unmatched transaction(s) into ${groups.length} group(s); ${unresolvedGroups.length} need manual review.`
    + (historyGroups.length > 0 ? ` ${historyGroups.length} group(s) can be booked from consistent booking history after one approval.` : "")
    + (result.totalPartitionedOut > 0
      ? ` ${result.totalPartitionedOut} more were taken out: ${result.invoiceMatched.length} may pay an open invoice, ${result.alreadyBooked.length} already booked, ${result.ownTransfers.length} own transfer(s), ${result.possibleDuplicates.length} possible duplicate(s).`
      : "");

  const period = {
    ...(input.dateFrom !== undefined ? { from: input.dateFrom } : {}),
    ...(input.dateTo !== undefined ? { to: input.dateTo } : {}),
  };
  const scope = {
    ...(input.connectionName ? { connection: input.connectionName } : {}),
    account: String(input.accountsDimensionsId),
    ...(period.from !== undefined || period.to !== undefined ? { period } : {}),
  } as OperationSummaryV1["scope"];

  // Store-less next step: the guided caller never sees the full groups, so the
  // dry_run_apply next_action INLINES a ready-to-send classifications_json with
  // only the auto-bookable groups, reduced to the fields apply reads (apply
  // re-fetches every transaction by id and re-resolves the booking server-side).
  // Counterparty text is OCR-sandbox-wrapped; apply canonicalizes it (M10).
  // Review-only groups stay out (apply would skip them) and surface as warnings.
  // When nothing is auto-bookable there is no apply step, so no next_action.
  const bookableGroups = groups.filter(group => group.apply_mode !== "review_only");
  const applyGroups = bookableGroups.map(group => ({
    category: group.category,
    apply_mode: group.apply_mode,
    normalized_counterparty: wrapUntrustedOcr(group.normalized_counterparty) ?? "",
    display_counterparty: wrapUntrustedOcr(group.display_counterparty) ?? "",
    recurring: group.recurring,
    similar_amounts: group.similar_amounts,
    total_amount: group.total_amount,
    reasons: group.reasons,
    suggested_booking: {
      ...(group.suggested_booking.purchase_article_id !== undefined ? { purchase_article_id: group.suggested_booking.purchase_article_id } : {}),
      ...(group.suggested_booking.purchase_account_id !== undefined ? { purchase_account_id: group.suggested_booking.purchase_account_id } : {}),
      ...(group.suggested_booking.purchase_account_dimensions_id !== undefined ? { purchase_account_dimensions_id: group.suggested_booking.purchase_account_dimensions_id } : {}),
    },
    transactions: group.transactions.map(transaction => ({
      ...(transaction.id !== undefined ? { id: transaction.id } : {}),
      amount: transaction.amount,
      date: transaction.date,
    })),
  }));
  const build = (inlineGroups: boolean, extraWarnings: CompactWarning[] = []) => createOperationSummary({
    status,
    message,
    counts,
    scope,
    warnings: [...extraWarnings, ...ledgerWarnings, ...historyWarnings, ...warnings],
    samples,
    // Without the inlined groups a dry_run_apply call cannot succeed, and a
    // re-classify with the same dates would return the same oversized result,
    // so the fallback carries no next_action — only the narrow-the-range warning.
    ...(bookableGroups.length > 0 && inlineGroups
      ? {
          next_action: {
            tool: "classify_bank_transactions",
            args: { mode: "dry_run_apply", classifications_json: { groups: applyGroups } },
            approval_required: false,
          },
        }
      : {}),
  }, { budget: "batch", measureEnvelope: "summary" });

  try {
    return { summary: build(true) };
  } catch (error) {
    if (!(error instanceof ResponseBudgetError) && !(error instanceof PlanStoreError)) throw error;
    // Too many groups to inline within the hard response budget (or the
    // summary's structural size limits): point at a narrower re-classify
    // instead of failing the whole classify call.
    return {
      summary: build(false, [{
        code: "classifications_too_large",
        message: `${bookableGroups.length} auto-bookable group(s) are too many to inline; re-run classify_bank_transactions mode="classify" with the same accounts_dimensions_id and a narrower date_from/date_to range (choose the dates), then continue from that response.`,
      }]),
    };
  }
}

export interface ApplyClassificationsCompactInput {
  readonly result: ApplyClassificationsResult;
  /** The reviewed classifications_json the caller sent; the dry_run_apply compact
   * inlines it into the execute_apply next_action so the guided flow is
   * self-completable. */
  readonly classificationsJson: unknown;
  readonly accountsDimensionsId?: number;
  readonly connectionName?: string;
}

// The operation's partial-mutation next_action assumes the granular record
// tools (read/confirm/invalidate a single invoice or transaction). The guided
// profiles register none of them, so they get wording that names only
// registered tools and routes the completing step to standard/full.
function granularRecordToolsVisible(): boolean {
  try {
    return isToolVisibleForProfile("confirm_transaction", currentToolProfile());
  } catch {
    return false;
  }
}

function partialMutationNextAction(partial: PartialClassificationMutation): string {
  if (granularRecordToolsVisible()) return partial.next_action;
  return `Before any further action, read purchase invoice ${partial.created_invoice_id} and transaction `
    + `${partial.attempted_transaction_id} with inspect_accounting_record (entity "purchase_invoices" / "transactions"). `
    + "Completing the step (confirming or invalidating that invoice, or confirming the transaction against it) needs the "
    + "standard or full profile (EARVELDAJA_PROFILE); this profile cannot. Continue only after explicit approval.";
}

function directOutcome(item: NonNullable<ApplyClassificationGroupResult["direct_partials"]>[number]): string {
  const client = item.client_update;
  return `Transaction ${item.transaction_id} confirmation ${item.confirmation === "not_attempted" ? "not attempted" : item.confirmation}` +
    (client ? `, client ${client.to} ${client.outcome === "updated" ? "updated" : "update uncertain"}` : "");
}

export function renderApplyClassificationsCompact(
  input: ApplyClassificationsCompactInput,
): { summary: OperationSummaryV1 } {
  const { result } = input;
  const { dryRun, summary: statusSummary, results } = result;
  const partialMutationCount = results.reduce(
    (total, group) => total + (group.partial_mutations?.length ?? 0) + (group.creation_partial ? 1 : 0)
      + (group.linked_pairs?.length && !group.partial_mutations?.length && !group.creation_partial ? 1 : 0)
      + (group.direct_partials?.length ?? 0),
    0,
  );

  const counts: Record<string, number> = {
    applied: statusSummary.applied,
    skipped: statusSummary.skipped,
    dry_run_preview: statusSummary.dry_run_preview,
    failed: statusSummary.failed,
    ...(partialMutationCount > 0 ? { partial_mutations: partialMutationCount } : {}),
  };

  // Blockers are NEVER hidden and come first: partial mutations (a created
  // invoice with an incomplete downstream mutation) and processing failures.
  const blockers: CompactReviewItem[] = [];
  for (const group of results) {
    if (group.linked_pairs?.length) {
      const { list, omitted } = boundedRecoveryList(group.linked_pairs.map(pair => `transaction ${pair.transaction_id} → invoice ${pair.invoice_id}`));
      blockers.push({
        item_id: String(group.linked_pairs[0]!.transaction_id), code: "classification_already_confirmed", severity: "blocker",
        message: `Already confirmed: ${list}. ${omitted ? `${omitted} further pairs omitted. ` : ""}Do not repeat these bookings.`,
      });
    }
    for (const item of group.direct_partials ?? []) {
      blockers.push({
        item_id: String(item.transaction_id), code: "classification_direct_partial", severity: "blocker",
        message: `${directOutcome(item)}. Check the transaction, client and journal before further action. Never retry automatically.`,
      });
    }
    if (group.direct_partials?.length && group.linked_transaction_ids?.length) {
      const { list, omitted } = boundedRecoveryList(group.linked_transaction_ids.map(String));
      blockers.push({
        item_id: String(group.linked_transaction_ids[0]), code: "classification_already_confirmed", severity: "blocker",
        message: `Already confirmed transactions: ${list}. ${omitted ? `${omitted} further IDs omitted. ` : ""}Do not repeat these bookings.`,
      });
    }
    for (const refusal of group.review_reasons ?? []) {
      blockers.push({
        item_id: String(refusal.transaction_id),
        code: refusal.code,
        message: refusal.next_action,
        severity: "blocker",
        account_number: refusal.account_number,
        ...("upstream_detail" in refusal ? { upstream_detail: refusal.upstream_detail } : {}),
      });
    }
    for (const partial of group.partial_mutations ?? []) {
      blockers.push({
        item_id: `invoice-${partial.created_invoice_id}`,
        code: partial.category,
        message: `Transaction ${partial.attempted_transaction_id}: ${partial.failed_stage} left invoice ${partial.created_invoice_id} (${partial.created_invoice_status}) in an incomplete state. ${partial.changed_fields?.length ? `Changed: ${partial.changed_fields.join(", ")}. ` : ""}${partial.bank_partial ? bankRecovery(partial.bank_partial) + " " : ""}${partialMutationNextAction(partial)}`,
        severity: "blocker",
      });
    }
  }
  if (!dryRun) {
    for (const group of results.filter(candidate => candidate.status === "failed")) {
      if (group.creation_partial) {
        const { created_invoice_id: id, cleanup } = group.creation_partial;
        const attempted = group.creation_partial.attempted_transaction_id ?? (group.transactions.length === 1 ? group.transactions[0] : undefined);
        blockers.push({
          item_id: id ? `invoice-${id}` : `classification-${attempted ?? "unknown"}`,
          code: "classification_creation_partial",
          severity: "blocker",
          message: (attempted ? `Transaction ${attempted}. ` : "") + (id === undefined
            ? "Invoice creation may have succeeded. Check the supplier, date and amount against existing invoices."
            : `Invoice ${id} follow-up failed (cleanup ${cleanup}). ` + (cleanup === "deleted"
              ? "The draft was deleted. Resolve the cause and obtain fresh approval."
              : "Inspect the invoice and its attachments before taking further action.")) + " Automatic retry is forbidden.",
        });
        continue;
      }
      if (group.direct_partials?.length || group.partial_mutations?.length) continue;
      blockers.push({
        item_id: wrapUntrustedOcr(group.counterparty) ?? group.category,
        code: "classification_apply_failed",
        message: `Classification group ${group.category} failed to apply. Re-preview before retrying; a prior preview is not approval.`,
        severity: "blocker",
      });
    }
  }

  const warnings: CompactWarning[] = cappedWarnings(
    "skipped",
    results
      .filter(group => group.status === "skipped")
      .map(group => ({
        item_id: wrapUntrustedOcr(group.counterparty) ?? "",
        code: "skipped",
        message: `Classification group ${group.category} was skipped and not booked.${group.notes?.length ? ` ${group.notes.join(" ")}` : ""}`,
      })),
    "the standard/full profile lists every group; re-preview to review them.",
  );

  // A group counts as applied when every row it attempted was linked, but a row
  // skipped inside it (no EUR rate, review needed) was never attempted: name each
  // such transaction so it is not left silently unresolved. The response budget
  // may drop some of these warnings: counts.transactions_not_booked keeps the
  // total and the truncation notice names the inspection route.
  const unbookedRows = dryRun ? [] : results
    .filter(group => group.status === "applied")
    .flatMap(group => {
      const linked = new Set(group.linked_transaction_ids ?? []);
      const groupNotes = group.notes ?? [];
      return group.transactions.filter(id => !linked.has(id)).map(id => {
        const note = groupNotes.find(candidate => new RegExp(`\\b${id}\\b`).test(candidate));
        return {
          item_id: String(id),
          code: "transaction_not_booked",
          message: `Transaction ${id} in classification group ${group.category} was not booked.${note ? ` ${note}` : ""}`,
        };
      });
    });
  warnings.push(...unbookedRows);
  if (unbookedRows.length > 0) counts.transactions_not_booked = unbookedRows.length;
  const unbookedInspection = `${unbookedRows.length} transaction(s) in applied groups were not booked (counts.transactions_not_booked). `
    + "The groups' transactions are the ones you selected in classifications_json; read each one with "
    + (granularRecordToolsVisible() ? "get_transaction" : "inspect_accounting_record (entity \"transactions\")")
    + ": a transaction still PROJECT was not booked and stays unresolved.";

  const samples = results.slice(0, 3).map((group, index) => ({
    i: index,
    status: group.status,
    category: group.category,
    counterparty: wrapUntrustedOcr(group.counterparty),
    transactions: group.transactions.length,
  }));

  // A preview in which no group would be booked has nothing to approve.
  const nothingToApply = dryRun && !results.some(group => group.status === "dry_run_preview");
  const status: OperationSummaryV1["status"] = dryRun
    ? nothingToApply ? "needs_review" : "ready_for_approval"
    : (statusSummary.failed > 0 || partialMutationCount > 0 || unbookedRows.length > 0)
      ? "partial"
      : "completed";
  const message = applyClassificationsMessage(result) +
    (nothingToApply ? " Nothing to approve: no group can be booked. See the reason for each group." : "");

  const scope = {
    ...(input.connectionName ? { connection: input.connectionName } : {}),
    ...(input.accountsDimensionsId !== undefined ? { account: String(input.accountsDimensionsId) } : {}),
  } as OperationSummaryV1["scope"];

  // dry_run_apply → execute_apply carries the SAME reviewed classifications_json
  // (self-completable, approval_required). Inbox continuation requires prior state.
  const next_action = dryRun && !nothingToApply
    ? {
        tool: "classify_bank_transactions",
        args: {
          mode: "execute_apply",
          classifications_json: input.classificationsJson,
          // P0-2: the consume-once handle bound to this reviewed effect; without
          // it execute_apply fails closed (plan_handle_required).
          ...(result.planHandle !== undefined ? { plan_handle: result.planHandle } : {}),
        },
        approval_required: true,
      }
    : undefined;

  const summaryInput = {
    status,
    message,
    counts,
    ...(scope && Object.keys(scope).length > 0 ? { scope } : {}),
    warnings,
    blockers,
    samples,
    ...(next_action !== undefined ? { next_action } : {}),
  };
  const options = { budget: "batch", measureEnvelope: "summary", warningHints: { transaction_not_booked: unbookedInspection } } as const;
  const summary = createOperationSummary(summaryInput, options);
  if (partialMutationCount && (summary.blockers?.length ?? 0) < blockers.length) {
    const entries = results.flatMap(group => {
      const partial = group.creation_partial;
      const rows = (group.partial_mutations ?? []).map(item =>
        `${item.created_invoice_id} ${item.created_invoice_status} (transaction ${item.attempted_transaction_id})${item.bank_partial ? " " + bankRecovery(item.bank_partial) : ""}`);
      if (partial) rows.unshift(`${partial.created_invoice_id ?? "ID unknown"} ${partial.cleanup} (transaction ${partial.attempted_transaction_id ?? "unknown"})`);
      for (const pair of group.linked_pairs ?? []) rows.push(`Transaction ${pair.transaction_id} confirmed against invoice ${pair.invoice_id}`);
      if (group.direct_partials?.length) {
        rows.push(...group.direct_partials.map(directOutcome));
        for (const id of group.linked_transaction_ids ?? []) rows.push(`Transaction ${id} confirmed`);
      }
      return rows;
    });
    const { list, omitted } = boundedRecoveryList(entries);
    const recovery: CompactReviewItem = {
      item_id: "classification", code: "classification_recovery_summary", severity: "blocker",
      message: `Never retry automatically. Detailed blockers abbreviated. IDs and outcomes: ${list}. ` +
        (omitted ? `${omitted} further outcomes omitted. ` : "") +
        "Check the selected transactions and invoices against live records. Reconcile unknown IDs by supplier, date and amount.",
    };
    return { summary: createOperationSummary({ ...summaryInput, counts: { ...counts, omitted_recovery_rows: omitted },
      blockers: [recovery, ...blockers] }, options) };
  }

  return { summary };
}
