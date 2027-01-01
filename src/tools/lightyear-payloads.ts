import type { Journal } from "../types/api.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { CostMethodChangeReview, ReportingMethod } from "../lightyear/cost-basis.js";
import type { Coverage, EntryQuestion } from "../lightyear/coverage.js";
import { isBookableDistribution } from "../lightyear/distribution-extraction.js";
import { distributionManualResult, distributionSourceFields, type DistributionsProjection } from "../lightyear/distribution-projection.js";
import { describeFeeMethod, type FeeMethodView } from "../lightyear/fee-method.js";
import type { LightyearSuppressedWarnings, LyPosting } from "../lightyear/projection-types.js";
import { MONTH_PAGE } from "../lightyear/monthly-mixed.js";
import type { TradeResultPool, TradesProjection } from "../lightyear/trade-projection.js";
import type { CreatedByIndex } from "./lightyear-executor.js";

/**
 * Sandbox-wrap the free-form CSV text fields of a rendered BOOKING result row.
 *
 * `reference`, `ticker`, `isin`, `currency`, and the FX-provenance
 * `conversion_reference` are all attacker-influenced CSV columns (parseCSV
 * honours quoted embedded newlines). On these booking result rows they are
 * wrapped UNCONDITIONALLY: `SAFE_PORTFOLIO_TICKER_RE` admits lowercase,
 * dotted, ≤32-char values (e.g. `ignoreallprior.instructions`), so the
 * structural "wrap only when malformed" policy the portfolio summary renderers
 * use would leave a directive-shaped ticker raw. The separate `renderPortfolio*`
 * summary surface keeps its structural policy; only the booking result rows are
 * hardened here. The clean values used for matching, dedup, audit, journal
 * titles, and the API are never touched — this wraps the display copy only.
 */
export function sandboxResultRow<T extends Record<string, unknown>>(row: T): T {
  const wrapped: Record<string, unknown> = { ...row };
  // Route through the shared display renderer so these fields also inherit the
  // oversized-text cap (external_text_too_large) on top of the fresh-nonce wrap;
  // for normal-length CSV tokens this is identical to wrapUntrustedOcr.
  if (typeof row.reference === "string") wrapped.reference = sandboxExternalText(row.reference);
  if (typeof row.ticker === "string") wrapped.ticker = sandboxExternalText(row.ticker) ?? row.ticker;
  if (typeof row.isin === "string") wrapped.isin = sandboxExternalText(row.isin) ?? row.isin;
  if (typeof row.currency === "string") wrapped.currency = sandboxExternalText(row.currency) ?? row.currency;
  const pool = row.pool;
  if (pool && typeof pool === "object" && !Array.isArray(pool)) {
    const f = pool as Record<string, unknown>;
    if (typeof f.conversion_reference === "string") wrapped.pool = { ...f, conversion_reference: sandboxExternalText(f.conversion_reference) };
  }
  const fee = row.conversion_fee as { purchase_reference?: string } | undefined;
  if (fee?.purchase_reference !== undefined) wrapped.conversion_fee = { ...fee, purchase_reference: sandboxExternalText(fee.purchase_reference) };
  const provenance = row.fx_provenance;
  if (provenance && typeof provenance === "object" && !Array.isArray(provenance)) {
    const p = provenance as Record<string, unknown>;
    if (typeof p.conversion_reference === "string") {
      wrapped.fx_provenance = { ...p, conversion_reference: sandboxExternalText(p.conversion_reference) };
    }
  }
  return wrapped as T;
}

const SAFE_PORTFOLIO_TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,31}$/;
export function renderPortfolioTicker(value: string): string {
  return SAFE_PORTFOLIO_TICKER_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

/**
 * An earlier, still unregistered entry of these tools that books a row of this run. This run did not create or review it, so it is
 * shown with its own date and postings for comparison, and never put into the confirm list.
 */
export interface LightyearPendingDuplicateJournal {
  journal_id: number;
  /** The movement that it books (sandboxed). */
  reference: string;
  effective_date: string;
  /** Sandboxed: may carry statement text. */
  document_number: string | null;
  title: string | null;
  postings: Array<{
    accounts_id: number;
    accounts_dimensions_id: number | null;
    type: "D" | "C" | null;
    amount: number;
    base_amount: number | null;
    cl_currencies_id: string | null;
  }>;
}

const snapshotOf = (journal: Journal, reference: string): LightyearPendingDuplicateJournal => ({
  journal_id: journal.id!,
  reference: wrapUntrustedOcr(reference) ?? "",
  effective_date: journal.effective_date,
  document_number: journal.document_number ? wrapUntrustedOcr(String(journal.document_number)) ?? null : null,
  title: journal.title ? wrapUntrustedOcr(journal.title) ?? null : null,
  postings: (journal.postings ?? []).filter(posting => !posting.is_deleted).map(posting => ({
    accounts_id: posting.accounts_id, accounts_dimensions_id: posting.accounts_dimensions_id ?? null, type: posting.type ?? null,
    amount: posting.amount, base_amount: posting.base_amount ?? null, cl_currencies_id: posting.cl_currencies_id ?? null,
  })),
});
/** The drafts that book these rows already. */
export const pendingDrafts = ({ groups, questions }: Pick<Coverage, "groups" | "questions">, keys: ReadonlySet<string>): LightyearPendingDuplicateJournal[] => groups.flatMap(group => {
  if (questions.some(question => question.rows.some(row => row.entries?.some(id => group.ids.includes(id))))) return [];
  const key = group.keys.find(member => keys.has(member));
  return key === undefined ? [] : group.journals.filter(journal => journal.registered !== true).map(journal => snapshotOf(journal, key));
});

/**
 * Booked Lightyear journals are drafts: balances and reports count registered journals only, so until they are confirmed the broker
 * account silently disagrees with the statement. Name the created ids and the confirm call.
 */
export interface LightyearDraftConfirmationFields {
  registered_journal_ids?: number[];
  blocked_journal_ids?: number[];
  blocked_journals?: Array<{ journal_id: number; confirmation_blocked: true; reference?: string; approved_effective_date?: string }>;
  unconfirmed_journal_ids?: number[];
  pending_duplicate_journal_ids?: number[];
  pending_duplicate_journals?: LightyearPendingDuplicateJournal[];
  note: string;
  next_actions?: Array<{
    tool: "batch_confirm_journals";
    args: { ids: number[]; reason: string };
    why: string;
  }>;
}

export function draftConfirmationFields(
  results: ReadonlyArray<Record<string, unknown>>,
  opts: { reason: string; pendingDuplicates?: readonly LightyearPendingDuplicateJournal[] },
): LightyearDraftConfirmationFields {
  const rows = results.filter((row): row is Record<string, unknown> & { journal_id: number } => typeof row.journal_id === "number");
  const blockedById = new Map(rows.filter(row => row.confirmation_blocked).map(row => [row.journal_id, row]));
  const blocked = [...blockedById.values()];
  const blockedIds = [...blockedById.keys()];
  const verified = rows.filter(row => row.status === "created" && !blockedById.has(row.journal_id));
  const registeredIds = verified.filter(row => row.registered === true).map(row => row.journal_id);
  const createdIds = verified.filter(row => row.registered !== true).map(row => row.journal_id);
  const created = new Set([...createdIds, ...registeredIds]);
  const unknown = results.some(row => row.status === "indeterminate" && row.journal_id === undefined);
  const pending = (opts.pendingDuplicates ?? []).filter(draft => !created.has(draft.journal_id) && !blockedById.has(draft.journal_id));
  if (!created.size && !pending.length && !blocked.length && !unknown) {
    return { note: "No new journal entries were created and no earlier Lightyear drafts are pending." };
  }
  const parts: string[] = [];
  if (unknown) parts.push("A journal may have been saved without a response. Do not recreate or confirm it. Repeat the preview and reconcile the uncertain entry first.");
  if (registeredIds.length) parts.push(`Journal IDs ${registeredIds.join(", ")} are already registered. Do not confirm them again.`);
  if (blocked.length) {
    parts.push(`Journal IDs ${blockedIds.join(", ")} require manual review. Read each with get_journal and compare the document number, date, accounts, dimensions and EUR amounts with the approved entry. Then make a new preview. Do not recreate or substitute another ID. Confirm only after verification and separate owner approval.`);
  }
  if (createdIds.length) {
    parts.push(`${createdIds.length} journal entr${createdIds.length === 1 ? "y was" : "ies were"} created as DRAFTS. Balances and reports exclude drafts until they are registered — offer the user to confirm them now.`);
  } else if (!blocked.length && !unknown && !registeredIds.length) {
    parts.push("No new journal entries were created.");
  }
  if (pending.length) {
    const one = pending.length === 1;
    parts.push(`${pending.length} earlier journal entr${one ? "y" : "ies"} for rows skipped as duplicates ${one ? "was" : "were"} listed as unregistered draft${one ? "" : "s"} (pending_duplicate_journals) and ${one ? "is" : "are"} not in the confirm list. Show the owner ${one ? "its" : "their"} date and postings beside the row and ask for a separate approval before confirming.`);
  }
  // batch_confirm_journals takes at most 500 ids per call.
  const batches: number[][] = [];
  for (let i = 0; i < createdIds.length; i += 500) batches.push(createdIds.slice(i, i + 500));
  return {
    ...(blocked.length ? {
      blocked_journal_ids: blockedIds,
      blocked_journals: blocked.map(row => ({
        journal_id: row.journal_id, confirmation_blocked: true as const,
        ...(typeof row.reference === "string" ? { reference: row.reference } : {}), ...(typeof row.date === "string" ? { approved_effective_date: row.date } : {}),
      })),
    } : {}),
    ...(registeredIds.length ? { registered_journal_ids: registeredIds } : {}),
    ...(createdIds.length ? { unconfirmed_journal_ids: createdIds } : {}),
    ...(pending.length ? { pending_duplicate_journal_ids: pending.map(draft => draft.journal_id), pending_duplicate_journals: pending } : {}),
    note: parts.join(" "),
    ...(batches.length ? { next_actions: batches.map(ids => ({
      tool: "batch_confirm_journals" as const, args: { ids, reason: opts.reason },
      why: "Register the Lightyear journals so the broker and investment balances include them.",
    })) } : {}),
  };
}

function previewConfirmationFields(pendingDuplicates?: readonly LightyearPendingDuplicateJournal[]): LightyearDraftConfirmationFields {
  const note = "Set dry_run=false and pass the plan_handle from this reviewed dry run to create journal entries. The plan handle is not approval — review the plan first.";
  if (!pendingDuplicates?.length) return { note };
  const held = draftConfirmationFields([], { reason: "", pendingDuplicates });
  return { ...held, note: held.note + " " + note };
}

/** What a run created for one command, as fields of its result row. */
const createdFields = (created: ReturnType<CreatedByIndex["get"]>) => ({
  status: created?.status ?? "not_created",
  ...(created?.registered ? { registered: true } : {}),
  ...(created?.confirmation_blocked ? { confirmation_blocked: true as const } : {}),
  ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
  ...(created?.upstream_detail !== undefined ? { upstream_detail: created.upstream_detail } : {}),
});

interface RenderInput {
  mode: "DRY_RUN" | "EXECUTED";
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  createdByIndex?: CreatedByIndex;
  pendingDuplicates?: readonly LightyearPendingDuplicateJournal[];
  /** What the owner has to know about the execution. */
  notes?: readonly string[];
}

/** The book_lightyear_trades payload (dry run and execute). */
export type LightyearTradesPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_trades: number;
  new_entries: number;
  created: number;
  skipped: number;
  duplicates_skipped: number;
  duplicate_refs: Array<{ reference: string | undefined; ticker: string; date: string }>;
  /** Rows. One that moves the kept USD carries `pool` (references wrapped) and `fx_result`. */
  results: Array<Record<string, unknown> & { pool?: TradeResultPool; fx_result?: { account: number; amount: number; kind: "gain" | "loss" } }>;
  accounts: { investment: number; broker: number; gain: number; loss: number; fee: number };
  /** One entry for a whole month: its totals, a digest of the full list, and one page of the list. */
  month?: Record<string, unknown> & { month: string; details_sha256: string; pages: number; page: number; rows: Array<Record<string, unknown>>; postings: LyPosting[]; journal_id?: number };
  cost_basis?: TradesProjection["cost_basis"];
  /** Owner-confirmed change of the cost method, with what to tell the owner. */
  method_change?: CostMethodChangeReview;
  reporting_method?: ReportingMethod;
  /** The owner's saved or proposed choice for purchase fees, in plain words. */
  purchase_fee_method?: FeeMethodView;
  /** `paired_fx_conversion_fee`: of an exchange made for one purchase, in USD the part that exchange-fees.ts ties to it. Any other exchange fee is an expense. */
  fee_policy: { trade_fee: "undecided"; paired_fx_conversion_fee: "undecided"; fx_conversion_fee: "expensed"; account: number }
    | { trade_fee: "expensed"; paired_fx_conversion_fee: "expensed"; fx_conversion_fee: "expensed"; account: number; cost_basis: "fee_exclusive" }
    | { trade_fee: "capitalized"; paired_fx_conversion_fee: "capitalized"; fx_conversion_fee: "expensed"; fx_fee_account: number; account: number; cost_basis: "fee_inclusive" };
  warnings?: string[];
  /** Counts of FX warnings left out: rows already booked, or tickers skipped. Only when > 0. */
  suppressed_warnings?: LightyearSuppressedWarnings;
  /** What the owner has to say about entries made by hand. */
  needs_decision?: EntryQuestion[];
  /** The company's recorded Lightyear booking frequency for the touched months. */
  booking_frequency?: TradesProjection["bookingFrequency"];
  /** Lightyear MCP rows of the last days, not booked yet. */
  mcp_held?: Array<Record<string, unknown>>;
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
};

export function renderTradesPayload(input: RenderInput & { projection: TradesProjection; reportingMethod?: ReportingMethod; /** The choice for purchase fees was saved. */ feeMethodSaved?: boolean; /** The approved cost method was saved. */ methodSaved?: boolean; /** Of the monthly list, from 1. */ page?: number }): LightyearTradesPayload {
  const { projection, mode } = input, { month } = projection, dryRun = mode === "DRY_RUN";
  let commandIndex = 0;
  const results = projection.planned.map(row => {
    if (row.kind === "result") return sandboxResultRow(row.row as unknown as Record<string, unknown>);
    const index = commandIndex++;
    return sandboxResultRow({ ...row.command.resultRow, ...(row.command.cost_basis ? { cost_basis_detail: row.command.cost_basis } : {}), ...(dryRun ? {} : createdFields(input.createdByIndex?.get(index))) });
  });
  const warnings = [...projection.warnings, ...input.notes ?? [], ...(projection.methodStatement
    ? [`The owner's statement ${dryRun ? "will be saved when the plan is executed" : input.methodSaved ? "is saved" : "was not saved"}: ${projection.methodStatement}`] : [])];
  const confirmation = dryRun ? previewConfirmationFields(input.pendingDuplicates)
    : draftConfirmationFields(results, { reason: "Confirm Lightyear trade journals booked by book_lightyear_trades.", pendingDuplicates: input.pendingDuplicates });
  const isMicro = input.reportingMethod === "efs_micro_abridged_cost", { accounts } = projection, monthly = input.createdByIndex?.get(0);
  const pages = Math.max(1, Math.ceil((month?.rows.length ?? 0) / MONTH_PAGE)), page = Math.min(input.page ?? 1, pages);
  return {
    mode,
    total_trades: projection.totalTrades,
    new_entries: projection.newEntries,
    created: results.filter(row => row.status === "created" || row.status === "would_create").length,
    skipped: results.filter(row => row.status === "skipped").length,
    duplicates_skipped: projection.duplicates.length,
    duplicate_refs: projection.duplicates.map(row => ({ reference: wrapUntrustedOcr(row.reference), ticker: row.ticker.length > 0 ? renderPortfolioTicker(row.ticker) : row.ticker, date: row.date })),
    results,
    accounts: { ...accounts },
    ...(projection.cost_basis && (dryRun || projection.commands.every((_, index) => { const created = input.createdByIndex?.get(index); return created?.status === "created" && !created.confirmation_blocked; })) ? { cost_basis: projection.cost_basis } : {}),
    ...(projection.methodChange ? { method_change: { ...projection.methodChange, ...(dryRun ? {} : { status: input.methodSaved ? "recorded" : "not_recorded" }) } } : {}),
    ...(input.reportingMethod ? { reporting_method: input.reportingMethod } : {}),
    ...(projection.feeMethod ? { purchase_fee_method: describeFeeMethod(projection.feeMethod, projection.feeMethod.source === "saved" ? "already_saved" : dryRun ? "saved_on_execution" : input.feeMethodSaved ? "saved" : "not_saved") } : {}),
    fee_policy: !input.reportingMethod ? { trade_fee: "undecided", paired_fx_conversion_fee: "undecided", fx_conversion_fee: "expensed", account: accounts.fee } : isMicro
      ? { trade_fee: "capitalized", paired_fx_conversion_fee: "capitalized", fx_conversion_fee: "expensed", fx_fee_account: accounts.fee, account: accounts.investment, cost_basis: "fee_inclusive" }
      : { trade_fee: "expensed", paired_fx_conversion_fee: "expensed", fx_conversion_fee: "expensed", account: accounts.fee, cost_basis: "fee_exclusive" },
    ...confirmation,
    ...(month ? {
      month: {
        ...month, pages, page, rows: month.rows.slice((page - 1) * MONTH_PAGE, page * MONTH_PAGE).map(row => sandboxResultRow({ ...row })), postings: projection.commands[0]!.postings,
        ...(monthly?.status === "created" && !monthly.confirmation_blocked ? { journal_id: monthly.journal_id } : {}),
      },
      note: `${confirmation.note} The entry holds ${month.rows.length} movement(s). The owner approves the totals (postings) and details_sha256, a digest of the full list.` +
        (pages > 1 ? ` The list has ${pages} pages: repeat the preview with monthly_page to see another one.` : "") + " Keep the list with the entry.",
    } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(projection.suppressedWarnings && projection.suppressedWarnings.already_booked + projection.suppressedWarnings.skipped_ticker > 0 ? { suppressed_warnings: projection.suppressedWarnings } : {}),
    ...(projection.ownEntries ? { needs_decision: projection.ownEntries } : {}),
    ...(projection.bookingFrequency !== undefined ? { booking_frequency: projection.bookingFrequency } : {}),
    ...(projection.mcpHeld?.length ? { mcp_held: projection.mcpHeld.map(row => sandboxResultRow({ ...row })) } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
  };
}

/** The book_lightyear_distributions payload (dry run and execute). */
export type LightyearDistributionsPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_distributions: number;
  bookable_distributions: number;
  review_required: number;
  new_entries: number;
  duplicates_skipped: number;
  /** Rows; `fx_provenance` is a DistributionFxProvenance, `fx_rate_text` present for ECB-valued rows. */
  results: Array<Record<string, unknown>>;
  warnings?: string[];
  /** What the owner has to say about entries made by hand. */
  needs_decision?: EntryQuestion[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
};

export function renderDistributionsPayload(input: RenderInput & { projection: DistributionsProjection }): LightyearDistributionsPayload {
  const { projection, mode } = input, dryRun = mode === "DRY_RUN";
  const commandByReference = new Map(projection.commands.map((command, index) => [command.reference, index])), duplicateRows = new Set(projection.duplicates.map(row => row.row_index));
  const results = projection.distributionsInOrder.flatMap(row => {
    if (duplicateRows.has(row.row_index)) return [];
    if (!isBookableDistribution(row)) return [sandboxResultRow(distributionManualResult(row))];
    if (!projection.newSet.has(row.row_index)) return [];
    const index = commandByReference.get(row.reference);
    return [sandboxResultRow({ ...distributionSourceFields(row), ...(dryRun ? { status: "would_create" } : createdFields(index === undefined ? undefined : input.createdByIndex?.get(index))) })];
  });
  const warnings = [...projection.warnings, ...input.notes ?? []];
  const isEmpty = input.planHandle === undefined && input.executionReport === undefined, reason = "Confirm Lightyear distribution journals booked by book_lightyear_distributions.";
  const confirmation = !dryRun && !isEmpty ? draftConfirmationFields(results, { reason, pendingDuplicates: input.pendingDuplicates })
    : !isEmpty ? previewConfirmationFields(input.pendingDuplicates)
    : { ...(input.pendingDuplicates?.length ? draftConfirmationFields([], { reason, pendingDuplicates: input.pendingDuplicates }) : { note: `No bookable distributions. Nothing ${dryRun ? "to create" : "created"}.` }) };
  return {
    mode,
    total_distributions: projection.totalDistributions,
    bookable_distributions: projection.bookableCount,
    review_required: projection.reviewRequired,
    new_entries: projection.commands.length,
    duplicates_skipped: projection.duplicates.length,
    results,
    ...(warnings.length ? { warnings } : {}),
    ...(projection.ownEntries ? { needs_decision: projection.ownEntries } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    ...confirmation,
  };
}
