/**
 * The replay routes: one per (tool, mode, delegated tool, detail) a replay case
 * may request, each with a strict runtime schema of its dry-run answer
 * (wrapper and inner payload; unknown keys fail). The route is chosen from the
 * case's request, never from the payload, and the recording, the capture and
 * the replay are all validated against it before anything is unwrapped.
 *
 * The count-consistency rules (each headline count equals its listed rows)
 * are refinements of the inner payload schemas. The CAMT compact envelope is
 * no route: it drops the journal ids of skipped rows, so a CAMT case must ask
 * for detail="full".
 */
import { z } from "zod";
import { CROSS_SOURCE_AMBIGUOUS } from "../../src/camt/day-reconciliation.js";
import { CAMT_HELD_NEW_ROW_CODES } from "../../src/camt/projection.js";
import { echoableSourcePath } from "../../src/file-input-snapshot.js";
import { isCanonicalStoreHandle } from "../../src/handle-store-core.js";
import {
  camtImportFullPayloadSchema,
  lightyearDistributionsPayloadSchema,
  lightyearTradesPayloadSchema,
  orderCostBasisSchema,
  tradeResultPoolSchema,
  processCamt053PayloadSchema,
  reconcileExactMatchWrapperSchema,
  reconcileInterAccountWrapperSchema,
  reconExactMatchPayloadSchema,
  reconInterAccountPayloadSchema,
  wiseImportFullPayloadSchema,
} from "./payload-schemas.js";

/** The decision payload a route answers with: the normaliser that reads it. */
export type InnerShape = "camt" | "wise" | "inter_account" | "exact_match" | "lightyear_trades" | "lightyear_distributions";

export const ROUTE_IDS = [
  "process_camt053/dry_run",
  "import_camt053",
  "import_wise_transactions",
  "reconcile_bank_transactions/dry_run_auto_confirm",
  "reconcile_bank_transactions/inter_account_dry_run",
  "reconcile_inter_account_transfers",
  "auto_confirm_exact_matches",
  "book_lightyear_trades",
  "book_lightyear_distributions",
] as const;
export type RouteId = typeof ROUTE_IDS[number];

export interface ReplayRoute {
  id: RouteId;
  tool: string;
  /** The merged entry point's mode and delegated tool; absent for a granular tool. */
  wrapper?: { mode: string; delegate: string };
  /** CAMT: the only accepted detail. */
  detail?: "full";
  inner: InnerShape;
  /** The whole answer: the wrapper with its `result`, or the granular payload. */
  schema: z.ZodType;
  /**
   * The names of the answer variants when the schema is a union of them (branch order): each successful dry-run
   * return of the producer is one variant, and the fixture coverage requires every branch.
   */
  variants?: readonly string[];
}

type Issue = { message: string; path?: PropertyKey[] };
type Refinement<T> = (value: T) => Issue[];

/** Attaches count rules to a schema: each rule's issues become validation issues. */
function refined<S extends z.ZodType>(schema: S, rule: Refinement<z.infer<S>>): S {
  return schema.superRefine((value, ctx) => {
    for (const issue of rule(value)) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path ?? [] });
  }) as S;
}

const equalCount = (label: string, count: number | undefined, listed: number, path: PropertyKey[] = []): Issue[] =>
  count === listed ? [] : [{ message: `${label} ${String(count ?? "absent")} ≠ ${listed} listed`, path }];

// --- volatile anchors: presence and content ----------------------------------------
//
// The comparator ignores the plan handle and the input file (exemptions.ts: per-process values), so the route
// fixes whether each is there and that it is usable. Without these rules an answer missing its handle, or holding
// an empty one, would replay identical to the real one while the owner could not execute it (the executors refuse
// a missing or empty handle: src/banking/reconciliation/executor.ts, src/tools/lightyear-investments.ts,
// src/wise/executor.ts).

/**
 * Plan-handle presence: a plan-issuing dry run carries a canonical plan_handle (isCanonicalStoreHandle, the plan
 * store's own check), a no-plan dry run carries none.
 * Whether a dry run issues a plan, per producer (registered tools only: mintPlanHandles:false is passed by
 * src/accounting-operations.ts and the inbox autopilot, never by a replay route):
 *  - CAMT (src/camt/operations.ts): issued iff projection.descriptors is non-empty, i.e. execution.results is;
 *    a statement with nothing to create issues no plan;
 *  - Wise (src/wise/executor.ts): issued iff there are commands and approvedCommandDigest is set, i.e. the
 *    answer has approved_command_digest; without one no plan;
 *  - exact match and inter-account (src/banking/reconciliation/executor.ts prepareExactConfirm, prepareInterAccount):
 *    always issued, also with no proposed confirmation or pair;
 *  - Lightyear: trade_run and distribution_run always (plan_handle: canonical handle); monthly_inspection,
 *    opening_question and zero_bookable never (the key is omitted, so it is an unknown key there).
 */
const planAnchor = (issued: (payload: never) => boolean) => (payload: unknown): Issue[] => {
  const handle = (payload as { plan_handle?: unknown }).plan_handle;
  if (!issued(payload as never)) {
    return handle === undefined ? [] : [{ message: "a dry run that issues no plan names a plan_handle", path: ["plan_handle"] }];
  }
  if (isCanonicalStoreHandle(handle)) return [];
  const what = handle === undefined ? "no" : handle === "" ? "an empty" : "a non-canonical";
  return [{ message: `a plan-issuing dry run has ${what} plan_handle`, path: ["plan_handle"] }];
};
/**
 * A plan handle the executor would accept (the Lightyear variants that always issue one): the canonical encoding
 * of 32 bytes, the same check ExecutionPlanStore.consume runs (src/handle-store-core.ts isCanonicalStoreHandle),
 * so a truncated, padded, blank or non-canonical handle is refused before the comparator exempts its value.
 */
const PLAN_HANDLE = z.string().refine(isCanonicalStoreHandle, { message: "the plan_handle is not a canonical 32-byte handle" });

/** An input-file anchor is absent (a no-file variant: inline content or a file_ref) or a non-empty path. */
const fileAnchor = (read: (payload: Record<string, unknown>) => unknown, path: PropertyKey[]) => (payload: unknown): Issue[] => {
  const value = read(payload as Record<string, unknown>);
  return value === undefined || (typeof value === "string" && value.length > 0) ? [] : [{ message: "the input-file anchor is empty", path }];
};

// --- dry-run narrowing ------------------------------------------------------------------
//
// The payload types describe dry run and execute; a route is a dry run on the
// full profile, so keys only execute (or a guided profile, or another mode)
// can emit are removed: such a key in a replay answer is an unknown key and
// fails. Each removal names the producer line that proves it.

/** Rebuilds `schema` without the key at each path (`a.b[].c`; every union member that has it). */
function omitPaths<S extends z.ZodType>(schema: S, paths: readonly string[]): S {
  let out: z.ZodType = schema;
  for (const path of paths) out = rewritePath(out, path.split("."), path, undefined);
  return out as S;
}

/** Rebuilds `schema` with the array at each path always empty (the producer never puts an item there). */
function emptyArrayPaths<S extends z.ZodType>(schema: S, paths: readonly string[]): S {
  let out: z.ZodType = schema;
  for (const path of paths) out = rewritePath(out, path.split("."), path, () => z.array(z.never()));
  return out as S;
}

type Def = { type: string; innerType?: z.ZodType; options?: z.ZodType[]; element?: z.ZodType };
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** Omits the key at the end of `segments`, or (with `replace`) swaps its schema; optional/nullable kept. */
function rewritePath(schema: z.ZodType, segments: string[], full: string, replace: ((child: z.ZodType) => z.ZodType) | undefined): z.ZodType {
  const def = defOf(schema);
  if (def.type === "optional") return rewritePath(def.innerType!, segments, full, replace).optional();
  if (def.type === "nullable") return rewritePath(def.innerType!, segments, full, replace).nullable();
  if (def.type === "union") {
    const options = def.options!;
    const hits = options.map(option => { try { return rewritePath(option, segments, full, replace); } catch { return null; } });
    if (hits.every(hit => hit === null)) throw new Error(`narrowing: no union member has ${full}`);
    return z.union(options.map((option, index) => hits[index] ?? option) as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  }
  if (def.type === "array") return z.array(rewritePath(def.element!, segments, full, replace));
  if (!(schema instanceof z.ZodObject)) throw new Error(`narrowing: ${full} passes through a ${def.type}`);
  const [head, ...rest] = segments;
  const array = head!.endsWith("[]");
  const key = array ? head!.slice(0, -2) : head!;
  if (!(key in schema.shape)) throw new Error(`narrowing: no key ${key} on the way to ${full}`);
  const child = schema.shape[key] as z.ZodType;
  if (rest.length === 0 && !array) {
    if (replace === undefined) return schema.omit({ [key]: true } as never);
    const inner = defOf(child);
    const wrapped = inner.type === "optional" ? replace(inner.innerType!).optional() : replace(child);
    return schema.extend({ [key]: wrapped });
  }
  return schema.extend({ [key]: array ? rewriteArrayElement(child, rest, full, replace) : rewritePath(child, rest, full, replace) });
}

function rewriteArrayElement(schema: z.ZodType, rest: string[], full: string, replace: ((child: z.ZodType) => z.ZodType) | undefined): z.ZodType {
  const def = defOf(schema);
  if (def.type === "optional") return rewriteArrayElement(def.innerType!, rest, full, replace).optional();
  if (def.type === "nullable") return rewriteArrayElement(def.innerType!, rest, full, replace).nullable();
  if (def.type !== "array") throw new Error(`narrowing: ${full} expects an array`);
  return z.array(rewritePath(def.element!, rest, full, replace));
}

/** src/batch-execution.ts buildBatchExecutionContract throws on an execution report unless the batch was EXECUTED. */
const EXECUTION_REPORT = ["execution.execution_report"];
/**
 * src/camt/operations.ts (dry run) builds rows with camtResultRow(descriptor, "would_create") and
 * camtPossibleDuplicateRow(descriptor), without the created API id that src/camt/executor.ts passes.
 * src/camt/presenter.ts renderCamtImportPayload sets summary.failed_count / indeterminate_count /
 * not_attempted_count only on an executed run with unwritten rows.
 */
const CAMT_INCOMPLETE_COUNTS = ["failed_count", "indeterminate_count", "not_attempted_count"].map(key => `summary.${key}`);
const CAMT_EXECUTE_ONLY = [...EXECUTION_REPORT, ...CAMT_INCOMPLETE_COUNTS, "sample[].api_id", "execution.results[].api_id", "execution.needs_review[].new_transaction_api_id"];
/**
 * renderCamtImportPayload and renderWiseImportFull call buildWorkflowEnvelope with summary, needs_review and dry_run_steps only:
 * done and needs_decision stay empty, so no action comes from a question (question), and no CAMT review item
 * carries a `recommendation` for actionFromReviewItem to copy (nor a Wise review: WiseTransferReview has none).
 */
const DRY_RUN_WORKFLOW_IMPOSSIBLE = ["workflow.recommended_next_action.question", "workflow.recommended_next_action.recommendation",
  "workflow.available_actions[].question", "workflow.available_actions[].recommendation"];
const DRY_RUN_WORKFLOW_EMPTY = ["workflow.done", "workflow.needs_decision"];
/**
 * src/wise/executor.ts: interAccountResults are pushed only inside `if (executeRequested)` and the presenter
 * (src/wise/presenter.ts renderWiseImportFull) adds inter_account_reconciliation only with results or on execute;
 * created rows get api_id, and skip/error rows draft_id, outcome_unknown, transaction_id and review_reason, only in
 * the executor; a dry run displays no already-imported/journalized skip, the only kinds with auto_match.
 */
const WISE_EXECUTE_ONLY = [...EXECUTION_REPORT, "inter_account_reconciliation", "results[].api_id", "execution.results[].api_id",
  ...["skipped", "errors"].flatMap(list => ["draft_id", "outcome_unknown", "transaction_id", "review_reason", "auto_match"].map(key => `execution.${list}[].${key}`))];
/**
 * src/banking/reconciliation/presenter.ts reconExecutionStatus: the executed run's status, and an incomplete item's
 * execution_status / failure_code (reconItemOutcome), come only from an execution report (execute only);
 * execution.summary follows summary (withContractLinks).
 */
const RECON_EXECUTION_OUTCOME = ["status", "summary.status",
  ...["errors[]", "execution.errors[]"].flatMap(list => ["execution_status", "failure_code", "failure_detail"].map(key => `${list}.${key}`))];
/**
 * src/banking/reconciliation/presenter.ts renderExactMatchPayload: ledger_checks and the status keys come only
 * with input.ledgerChecks, which src/tools/bank-reconciliation.ts passes only on execute; a dry-run error row is
 * a projection skip ({ transaction_id?, reason }, src/banking/reconciliation/types.ts ExactMatchProjection.skipped).
 */
const EXACT_EXECUTE_ONLY = [
  ...EXECUTION_REPORT, "ledger_checks", "accounting_status", "mutation_occurred", "automatic_retry_forbidden", ...RECON_EXECUTION_OUTCOME,
  ...["results[]", "execution.results[]"].flatMap(list => ["failure_code", "failure_detail"].map(key => `${list}.${key}`)),
  ...["errors[]", "execution.errors[]"].flatMap(list => ["journal_id", "mutation_occurred", "automatic_retry_forbidden", "accounting_status"].map(key => `${list}.${key}`)),
];
/**
 * src/banking/reconciliation/executor.ts executeInterAccount (execute only) sets a pair's registration_journal_id,
 * linkage_evidence and incoming_note, an already-handled row's mirror_deleted, and the errors with journal_id or an
 * account-binding refusal (account_number, upstream_detail); runInterAccountMatching errors carry transaction_ids,
 * code and reason only.
 */
const INTER_EXECUTE_ONLY = [
  ...EXECUTION_REPORT, ...RECON_EXECUTION_OUTCOME,
  ...["pairs[]", "one_sided[]", "execution.results[]"].flatMap(list => ["failure_code", "failure_detail"].map(key => `${list}.${key}`)),
  ...["pairs[]", "execution.results[]"].flatMap(list => ["registration_journal_id", "linkage_evidence", "incoming_note"].map(key => `${list}.${key}`)),
  ...["already_handled[]", "execution.skipped[]"].map(list => `${list}.mirror_deleted`),
  ...["errors[]", "execution.errors[]"].flatMap(list => ["journal_id", "account_number", "upstream_detail"].map(key => `${list}.${key}`)),
];
/** buildBatchExecutionContract gets no needs_review from buildInterAccountPayload; renderExactMatchPayload's skipped are its salary_payment_rows. */
const INTER_EMPTY = ["execution.needs_review"];
/**
 * src/tools/lightyear-investments.ts render*Payload: execution_report only with input.executionReport, usd_pool_notes only
 * from historyNotes (both passed by the EXECUTED renders only).
 * A dry run takes previewConfirmationFields, i.e. draftConfirmationFields over no result rows: no created ids
 * (unconfirmed_journal_ids, next_actions) and no result row to give a blocked journal its approved date.
 */
const LIGHTYEAR_EXECUTE_ONLY = ["execution_report", "unconfirmed_journal_ids", "next_actions", "blocked_journals[].approved_effective_date", "usd_pool_notes",
  // loadPendingDuplicateJournals in preview (no includeAll) lists a draft only when it is logged in the pool, unreadable,
  // ambiguous, a retry candidate or unresolved; every case but a clean logged draft sets confirmation_blocked, and
  // draftConfirmationFields moves blocked drafts to blocked_journals. A listed pending draft therefore never has these.
  ...["confirmation_blocked", "recorded_journal_id", "history_guidance", "snapshot_mismatch", "postings_unavailable"].map(key => `pending_duplicate_journals[].${key}`)];
/**
 * renderTradesPayload: the month journal id comes from createdByIndex (execute), and a result row is marked
 * confirmation_blocked only by the execute branch (no projection row carries it), so renderMonthlyRegister
 * cannot copy one in a dry run.
 */
const LIGHTYEAR_TRADES_EXECUTE_ONLY = [...LIGHTYEAR_EXECUTE_ONLY, "mixed_summary.journal_id", "monthly_summary.journal_id", "method_change.status",
  "monthly_register.months[].events[].confirmation_blocked"];
/**
 * src/workflow-response.ts remapHiddenGranularWorkflowEnvelope adds these only for an action
 * src/tool-profile.ts projectActionForProfile blocked on a guided profile; replay runs profile full.
 */
const BLOCKED_WORKFLOW = ["status", "blocker", "proposal", "blocked_proposals", "safe_action_context", "action_proposals"].map(key => `workflow.${key}`);
/** src/tools/bank-reconciliation.ts lifts the delegated result's execute-only status to the envelope. */
const RECON_WRAPPER_EXECUTE_ONLY = ["status"];
/** src/tools/bank-reconciliation.ts: tips only in suggest mode. */
const RECON_SUGGEST_ONLY = ["tips"];
/**
 * src/tools/bank-reconciliation.ts builds the dry-run workflow from one dry_run_step (summary, args, preview): no
 * done, needs_decision or needs_review list, no question action, and recon args carry no file_path/folder_path for
 * sourceDocuments (src/workflow-response.ts) to list.
 */
const RECON_WORKFLOW_IMPOSSIBLE = DRY_RUN_WORKFLOW_IMPOSSIBLE;
const RECON_WORKFLOW_EMPTY = [...DRY_RUN_WORKFLOW_EMPTY, "workflow.needs_review", "workflow.approval_previews[].source_documents"];

// --- execution contract links ----------------------------------------------------
//
// buildBatchExecutionContract (src/batch-execution.ts) types `summary` as an open record and
// buildWorkflowEnvelope (src/workflow-response.ts) types `needs_review` as unknown[]; every route's presenter passes
// its own `summary` object and its execution.needs_review list (src/camt/presenter.ts, src/wise/presenter.ts,
// src/banking/reconciliation/presenter.ts). The route names them with those schemas and requires each copy to equal
// its source within the answer, so neither copy is an unchecked second source.

/** Canonical JSON (object keys sorted): equality of two parsed values. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** execution.summary named as the payload's summary, workflow.needs_review as execution.needs_review; each copy equal to its source. */
function withContractLinks<S extends z.ZodObject>(schema: S, opts: { workflowNeedsReview: boolean }): S {
  const shape = schema.shape as Record<string, z.ZodType>;
  const execution = shape.execution as z.ZodObject;
  const needsReview = (execution.shape.needs_review as z.ZodArray<z.ZodType>).element;
  let out: z.ZodType = rewritePath(schema, ["execution", "summary"], "execution.summary", () => shape.summary!);
  if (opts.workflowNeedsReview) out = rewritePath(out, ["workflow", "needs_review"], "workflow.needs_review", () => z.array(needsReview));
  type Linked = { summary: unknown; execution: { summary: unknown; needs_review: unknown[] }; workflow?: { needs_review: unknown[] } };
  return refined(out as z.ZodType<Linked>, (payload: Linked) => [
    ...canonicalJson(payload.execution.summary) === canonicalJson(payload.summary) ? [] : [{ message: "execution.summary is not the payload's summary", path: ["execution", "summary"] }],
    ...!opts.workflowNeedsReview || canonicalJson(payload.workflow?.needs_review) === canonicalJson(payload.execution.needs_review) ? []
      : [{ message: "workflow.needs_review is not execution.needs_review", path: ["workflow", "needs_review"] }],
  ]) as unknown as S;
}

// --- inner payloads (mode DRY_RUN) ------------------------------------------------

type CamtFull = z.infer<typeof camtImportFullPayloadSchema>;
type CamtSkipped = CamtFull["execution"]["skipped"][number];

/** src/camt/presenter.ts isHeldNewRow: a nonquiet held new row (counted in held_new_row_count). */
const isHeldNewRow = (row: CamtSkipped): boolean => row.skip_code === CROSS_SOURCE_AMBIGUOUS
  ? row.quiet_cross_source !== true
  : typeof row.skip_code === "string" && CAMT_HELD_NEW_ROW_CODES.includes(row.skip_code);

/**
 * CAMT: every headline count equals its rows. execution.needs_review is the
 * authoritative hold list; each review category the summary counts matches it,
 * and held_new_row_count is exactly the nonquiet held subset of the skipped
 * rows (absent at zero). The camt_held_row reviews add the quiet cross-source
 * skips that still need review after the balance check, so they lie between.
 */
const camtCounts: Refinement<Pick<CamtFull, "summary" | "execution" | "created_count" | "skipped_count" | "error_count">> = payload => {
  const { summary, execution } = payload;
  const reviews = execution.needs_review;
  const skipped = execution.skipped;
  const possible = reviews.filter(row => "existing_transactions" in row && Array.isArray(row.existing_transactions)).length;
  const journal = reviews.filter(row => "code" in row && row.code === "camt_journal_review").length;
  const held = reviews.filter(row => "code" in row && row.code === "camt_held_row").length;
  const nonquiet = skipped.filter(isHeldNewRow).length;
  const quiet = skipped.filter(row => row.quiet_cross_source === true).length;
  return [
    ...equalCount("summary.skipped_count", summary.skipped_count, skipped.length, ["summary", "skipped_count"]),
    ...equalCount("summary.created_count", summary.created_count, execution.results.length, ["summary", "created_count"]),
    ...equalCount("created_count", payload.created_count, summary.created_count, ["created_count"]),
    ...equalCount("skipped_count", payload.skipped_count, summary.skipped_count, ["skipped_count"]),
    ...equalCount("error_count", payload.error_count, summary.error_count, ["error_count"]),
    ...equalCount("summary.possible_duplicate_count", summary.possible_duplicate_count, possible, ["summary", "possible_duplicate_count"]),
    ...equalCount("summary.journal_review_count", summary.journal_review_count, journal, ["summary", "journal_review_count"]),
    ...(nonquiet === 0 ? summary.held_new_row_count === undefined : summary.held_new_row_count === nonquiet) ? []
      : [{ message: `summary.held_new_row_count ${String(summary.held_new_row_count ?? "absent")} ≠ ${nonquiet} nonquiet held rows in execution.skipped`, path: ["summary", "held_new_row_count"] }],
    ...held >= nonquiet && held <= nonquiet + quiet ? []
      : [{ message: `${held} listed camt_held_row reviews outside ${nonquiet}..${nonquiet + quiet} (nonquiet held rows .. plus quiet cross-source skips)`, path: ["execution", "needs_review"] }],
  ];
};

const camtRules = (payload: CamtFull): Issue[] => [...camtCounts(payload), ...planAnchor((p: CamtFull) => p.execution.results.length > 0)(payload)];
/**
 * src/camt/operations.ts: a dry run passes no `unwritten` rows to renderCamtImportPayload (only src/camt/executor.ts does, after a
 * partial execute), so execution.errors stays empty and execution.needs_review has no camt_row_not_written item (the only branch with stop_code).
 */
const camtDryRunOnly = <S extends z.ZodType>(schema: S): S => {
  const dropNotWritten = (child: z.ZodType): z.ZodType => {
    const members = defOf(defOf(child).element!).options!.filter(member => !(member instanceof z.ZodObject && "stop_code" in member.shape));
    return z.array(z.union(members as [z.ZodType, z.ZodType, ...z.ZodType[]]));
  };
  return rewritePath(emptyArrayPaths(schema, ["execution.errors"]), ["execution", "needs_review"], "execution.needs_review", dropNotWritten) as S;
};
const camtInner = refined(withContractLinks(emptyArrayPaths(omitPaths(camtDryRunOnly(camtImportFullPayloadSchema.extend({ mode: z.literal("DRY_RUN") })),
  [...CAMT_EXECUTE_ONLY, ...DRY_RUN_WORKFLOW_IMPOSSIBLE]), DRY_RUN_WORKFLOW_EMPTY), { workflowNeedsReview: true }), camtRules);
const camtProcessedInner = refined(
  withContractLinks(emptyArrayPaths(omitPaths(camtDryRunOnly(processCamt053PayloadSchema.shape.result.extend({ mode: z.literal("DRY_RUN") })),
    [...CAMT_EXECUTE_ONLY, ...BLOCKED_WORKFLOW, ...DRY_RUN_WORKFLOW_IMPOSSIBLE]), DRY_RUN_WORKFLOW_EMPTY), { workflowNeedsReview: true }),
  camtRules,
);

type WiseFull = z.infer<typeof wiseImportFullPayloadSchema>;
const wiseInner = refined(withContractLinks(emptyArrayPaths(omitPaths(wiseImportFullPayloadSchema.extend({ mode: z.literal("DRY_RUN") }),
  [...WISE_EXECUTE_ONLY, ...DRY_RUN_WORKFLOW_IMPOSSIBLE]), DRY_RUN_WORKFLOW_EMPTY), { workflowNeedsReview: true }), (payload: WiseFull) => [
  ...equalCount("summary.needs_review", payload.summary.needs_review, payload.execution.needs_review.length, ["summary", "needs_review"]),
  // skipped_details groups every skip row, errors included (src/wise/presenter.ts summarizeWiseSkippedEntries(skipped)).
  ...equalCount("summary.skipped + summary.error_count", payload.summary.skipped + payload.summary.error_count,
    payload.skipped_details.reduce((sum, group) => sum + group.count, 0), ["summary", "skipped"]),
  ...equalCount("summary.created", payload.summary.created, payload.created, ["summary", "created"]),
  ...equalCount("skipped", payload.skipped, payload.summary.skipped, ["skipped"]),
  ...planAnchor((p: WiseFull) => p.approved_command_digest !== undefined)(payload),
  // src/wise/presenter.ts names its source exactly one way: source_file_ref, source_file, or a reviewed MCP source to resubmit.
  ...[payload.source_file_ref, payload.source_file, payload.source_resubmission_required].filter(value => value !== undefined).length === 1 ? []
    : [{ message: "the answer names its source not exactly once (source_file_ref, source_file, source_resubmission_required)", path: ["source_file"] }],
  ...fileAnchor(p => p.source_file, ["source_file"])(payload),
]);

type InterFull = z.infer<typeof reconInterAccountPayloadSchema>;
const INTER_LISTS = [
  ["pairs", "matched_pairs"], ["one_sided", "matched_one_sided"], ["ambiguous_pairs", "skipped_ambiguous"], ["already_handled", "skipped_already_handled"],
  ["ambiguous_refless", "needs_review_ambiguous_refless"], ["cross_currency_review", "needs_review_cross_currency"], ["errors", "error_count"],
] as const;
const interInner = refined(withContractLinks(emptyArrayPaths(omitPaths(reconInterAccountPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), INTER_EXECUTE_ONLY), INTER_EMPTY),
  { workflowNeedsReview: false }), (payload: InterFull) =>
  [...INTER_LISTS.flatMap(([list, count]) => equalCount(`summary.${count}`, payload.summary[count], payload[list].length, ["summary", count])),
    ...planAnchor(() => true)(payload)]);

type ExactFull = z.infer<typeof reconExactMatchPayloadSchema>;
const exactInner = refined(withContractLinks(omitPaths(reconExactMatchPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), EXACT_EXECUTE_ONLY),
  { workflowNeedsReview: false }), (payload: ExactFull) => [
  ...canonicalJson(payload.execution.skipped) === canonicalJson(payload.salary_payment_rows) ? [] : [{ message: "execution.skipped is not salary_payment_rows", path: ["execution", "skipped"] }],
  ...equalCount("summary.auto_confirmed", payload.summary.auto_confirmed, payload.results.filter(row => row.status === "would_confirm").length, ["summary", "auto_confirmed"]),
  ...equalCount("summary.skipped", payload.summary.skipped, payload.errors.length + payload.salary_payment_rows.length, ["summary", "skipped"]),
  ...equalCount("summary.third_party_payer_reviews", payload.summary.third_party_payer_reviews, payload.third_party_payer_reviews.length, ["summary", "third_party_payer_reviews"]),
  ...equalCount("auto_confirmed", payload.auto_confirmed, payload.summary.auto_confirmed, ["auto_confirmed"]),
  ...equalCount("skipped", payload.skipped, payload.summary.skipped, ["skipped"]),
  ...equalCount("total_unconfirmed", payload.total_unconfirmed, payload.summary.total_unconfirmed, ["total_unconfirmed"]),
  ...planAnchor(() => true)(payload),
]);

// --- Lightyear rows: the concrete producer fields (the producer types declare open records) ---
//
// LightyearTradesPayload.results, LightyearDistributionsPayload.results, mcp_held and booking_frequency are
// typed Record<string, unknown> by the producer; a dry-run row is built from named fields only, so the route
// replaces each open record with the rows its producers emit (every key named, unknown keys fail).

const ROW_BASE = { reference: z.string(), ticker: z.string(), type: z.string(), date: z.string(), eur_amount: z.number() };
const FX_RESULT = z.strictObject({ account: z.number(), amount: z.number(), kind: z.enum(["gain", "loss"]) });
/** Valuation fields of a planned trade (src/lightyear/trade-projection.ts TradeResultRow). */
const TRADE_VALUATION = { cost_basis: z.number().optional(), gain_loss: z.number().optional(), lightyear_capital_gains_eur: z.number().optional() };
/**
 * Dry-run trade rows (src/tools/lightyear-investments.ts renderTradesPayload; execute-only status, journal ids and
 * upstream_detail come only from createdByIndex):
 *  - would_create: a command's resultRow (computeTradesProjection, conversionPlannedRows, groupMonthlyBuys,
 *    groupMonthlyMixed) plus cost_basis_detail when the command carries reconciled lots;
 *  - would_record: a journal-free conversion (conversionPlannedRows: no fee and no FX, so no fx_result);
 *  - skipped: a projection hold (skip_reason, candidate_journal_ids on a reference mismatch), a row of a day that belongs to
 *    the other source (closedDayRows, src/lightyear/trade-planner.ts), or a hold keeping the command's valuation
 *    (src/lightyear/cross-source.ts holdTradeCommands; it refuses pool commands and reconciled lots);
 *  - duplicate: a row of such a day that the other source booked (journal_id, skip_reason).
 */
export const lightyearTradeRowSchema = z.union([
  z.strictObject({ ...ROW_BASE, status: z.literal("would_create"), ...TRADE_VALUATION, pool: tradeResultPoolSchema.optional(), fx_result: FX_RESULT.optional(),
    cost_basis_detail: orderCostBasisSchema.optional() }),
  // src/lightyear/trade-projection.ts:449,477-481: a conversion's base row has ticker "", and its pool names the conversion
  // and the relief only (no ECB comparison, which the sell and buy branches add).
  z.strictObject({ ...ROW_BASE, ticker: z.literal(""), status: z.literal("would_record"),
    pool: tradeResultPoolSchema.omit({ pool_ecb_eur: true, ecb: true, fx_rate_text: true }).extend({ kind: z.enum(["conversion_in", "conversion_out"]), conversion_reference: z.string() }) }),
  z.strictObject({ ...ROW_BASE, status: z.literal("skipped"), skip_reason: z.string(), candidate_journal_ids: z.array(z.number()).optional(), ...TRADE_VALUATION }),
  z.strictObject({ ...ROW_BASE, status: z.literal("duplicate"), journal_id: z.number(), skip_reason: z.string() }),
]);
/** The monthly inspection's one row: groupMonthlyBuys' resultRow marked duplicate of the existing monthly journal. */
const monthlyInspectionRow = z.strictObject({ ...ROW_BASE, ticker: z.literal(""), type: z.literal("Monthly"), status: z.literal("duplicate"), journal_id: z.number(), cost_basis: z.number() });
/** src/tools/lightyear-investments.ts bookingFrequencyView. */
const BOOKING_FREQUENCY = z.enum(["per_trade", "monthly"]);
const bookingFrequencySchema = refined(z.strictObject({
  lightyear_account: z.string().nullable(),
  decided: z.boolean(),
  history: z.array(z.strictObject({ frequency: BOOKING_FREQUENCY, effective_from: z.string() })),
  months: z.array(z.strictObject({ month: z.string(), frequency: BOOKING_FREQUENCY.nullable() })),
  note: z.string().optional(),
}), view => [
  ...view.decided === view.history.length > 0 ? [] : [{ message: `decided ${view.decided} disagrees with ${view.history.length} history entries`, path: ["decided"] }],
  ...(view.note !== undefined) === !view.decided ? [] : [{ message: "note is present exactly when no frequency is recorded", path: ["note"] }],
]);
/** src/lightyear/mcp-activity.ts perTradeHeld. */
const mcpHeldRow = z.strictObject({ reference: z.string(), type: z.string(), date: z.string(), ticker: z.string(), ccy: z.string(), amount: z.number(), reason: z.string() });

const lightyearTradesConcrete = lightyearTradesPayloadSchema.extend({
  mode: z.literal("DRY_RUN"),
  results: z.array(lightyearTradeRowSchema),
  booking_frequency: bookingFrequencySchema.optional(),
  mcp_held: z.array(mcpHeldRow).optional(),
});

type TradesFull = z.infer<typeof lightyearTradesConcrete>;
/**
 * Variant `trade_run` (src/tools/lightyear-investments.ts, the renderTradesPayload answer after
 * planStore.issue): always a plan handle; every duplicate is listed in duplicate_refs.
 */
const tradeRun = refined(omitPaths(lightyearTradesConcrete.extend({ plan_handle: PLAN_HANDLE }), LIGHTYEAR_TRADES_EXECUTE_ONLY), (payload: TradesFull) =>
  equalCount("duplicates_skipped", payload.duplicates_skipped, payload.duplicate_refs.length, ["duplicates_skipped"]));
/**
 * Variant `monthly_inspection` (src/tools/lightyear-investments.ts `built.inspection`: a dry run whose monthly
 * journal already exists and inspectMonthlyDuplicate proves it): no plan handle, the one monthly row marked
 * duplicate with the inspected journal id, monthly_summary.journal_id that same id, created and new_entries 0, and
 * pending_duplicate_journal_ids that id alone when it is unregistered (no pending snapshots: the inspection does
 * not load them). Its duplicate count is the duplicate rows plus the listed refs.
 */
const MONTHLY_INSPECTION_ABSENT = ["plan_handle", "pending_duplicate_journals", "blocked_journal_ids", "blocked_journals",
  // renderTradesPayload gets no register and no reportingMethod (src/tools/lightyear-investments.ts `built.inspection`);
  // monthly_eur_buys refuses reporting_method, cost_basis (it needs reporting_method; method_change is part of it), mcp_activity, monthly_register and
  // skip_tickers (lightyear-investments.ts argument checks), so no cost basis, MCP hold or suppressed skip; monthlySummary
  // (src/lightyear/monthly-buys.ts) admits EUR buys only, so no USD pool opening decision and no mixed summary.
  "reporting_method", "cost_basis", "method_change", "monthly_register", "mixed_summary", "mcp_held", "needs_decision", "suppressed_warnings",
  // The inspection returns before releaseDeletedTradeClaims (the only warning an EUR-buys month can get), and monthlySummary
  // refuses the rows behind every other warning (non-buys, foreign currency, conversions): no warnings.
  "warnings"];
const inspectionBase = omitPaths(lightyearTradesConcrete, [...LIGHTYEAR_EXECUTE_ONLY, ...MONTHLY_INSPECTION_ABSENT]);
const monthlyInspection = refined(inspectionBase.extend({
  // groupMonthlyBuys (src/lightyear/monthly-buys.ts) refuses a projection with duplicates: the list is always empty.
  duplicate_refs: z.array(z.never()),
  // renderTradesPayload without reportingMethod: the monthly policy's capitalized fees (no FX conversion fee), else expensed.
  fee_policy: z.union([
    z.strictObject({ trade_fee: z.literal("expensed"), fx_conversion_fee: z.literal("expensed"), account: z.number(), cost_basis: z.literal("fee_exclusive") }),
    z.strictObject({ trade_fee: z.literal("capitalized"), fx_conversion_fee: z.literal("not_applicable"), account: z.number(), cost_basis: z.literal("fee_inclusive") }),
  ]),
  results: z.array(monthlyInspectionRow),
  monthly_summary: lightyearTradesConcrete.shape.monthly_summary.unwrap().extend({ journal_id: z.number() }),
  created: z.literal(0),
  new_entries: z.literal(0),
}), payload => {
  const [row] = payload.results;
  const id = payload.monthly_summary.journal_id;
  return [
    ...payload.results.length === 1 ? [] : [{ message: `${payload.results.length} result rows, the inspection lists its one monthly row`, path: ["results"] }],
    ...row === undefined || row.journal_id === id ? [] : [{ message: "results[0].journal_id is not monthly_summary.journal_id", path: ["results", 0, "journal_id"] }],
    ...row === undefined || `LY:${row.reference}` === payload.monthly_summary.document_number ? []
      : [{ message: "results[0].reference does not name monthly_summary.document_number", path: ["results", 0, "reference"] }],
    ...equalCount("duplicates_skipped", payload.duplicates_skipped,
      payload.duplicate_refs.length + payload.results.filter(item => item.status === "duplicate").length, ["duplicates_skipped"]),
    ...payload.pending_duplicate_journal_ids === undefined || (payload.pending_duplicate_journal_ids.length === 1 && payload.pending_duplicate_journal_ids[0] === id) ? []
      : [{ message: "pending_duplicate_journal_ids is not the inspected journal alone", path: ["pending_duplicate_journal_ids"] }],
  ];
});
/**
 * Variant `opening_question` (src/tools/lightyear-investments.ts, cost_basis.opening_from_history before the owner's
 * confirmation): the computed opening holdings, no plan handle and nothing else of a trade run.
 */
const openingQuestion = refined(z.strictObject({
  status: z.literal("opening_confirmation_required"), mutation_occurred: z.literal(false),
  method: z.enum(["fifo", "weighted_average"]), as_of: z.string(), reconciliation_id: z.string(),
  opening_confirmation: z.string().regex(/^[a-f0-9]{64}$/),
  holdings: z.array(z.strictObject({ isin: z.string(), ticker: z.string(), quantity: z.string(), carrying_eur: z.number() })),
  total_carrying_eur: z.number(),
  splits: z.array(z.strictObject({ isin: z.string(), first_day: z.string(), new_shares: z.number(), old_shares: z.number() })).optional(),
  no_split_isins: z.array(z.string()).optional(),
  investment_account: z.number(), investment_dimension_id: z.number().nullable(), broker_account: z.number(), broker_dimension_id: z.number().nullable(),
  warning: z.string().optional(),
  next_action: z.string(),
}), payload => Math.round(payload.holdings.reduce((sum, holding) => sum + holding.carrying_eur, 0) * 100) === Math.round(payload.total_carrying_eur * 100) ? []
  : [{ message: "total_carrying_eur is not the sum of the holdings", path: ["total_carrying_eur"] }]);
const tradesInner = z.union([tradeRun, monthlyInspection, openingQuestion]);

/** src/lightyear/distribution-projection.ts distributionSourceFields (fx_provenance: src/lightyear/fx.ts DistributionFxProvenance). */
const DISTRIBUTION_SOURCE = {
  reference: z.string(), ticker: z.string(), date: z.string(), currency: z.string(),
  gross_amount: z.number(), tax_amount: z.number(), fee: z.number(), net_amount: z.number(),
  gross_eur: z.number().nullable(), tax_eur: z.number().nullable(), fee_eur: z.number().nullable(), net_eur: z.number().nullable(),
  fx_provenance: z.union([
    z.strictObject({ source: z.literal("statement_conversion"), rate: z.number(), orientation: z.enum(["eur_per_foreign", "foreign_per_eur"]),
      conversion_reference: z.string(), conversion_row_indexes: z.tuple([z.number(), z.number()]) }),
    z.strictObject({ source: z.literal("ecb"), series: z.string(), currency: z.string(), rate: z.string(), orientation: z.literal("foreign_per_eur"),
      rate_date: z.string(), requested_date: z.string(), fetched_at: z.string(), url: z.string() }),
  ]).nullable(),
  fx_rate_text: z.string().optional(),
};
/**
 * Dry-run distribution rows (renderDistributionsPayload, zeroBookableResponse): a bookable row
 * (distributionSourceFields + would_create) or a review row (distributionManualResult: review_reason
 * = the row's fx_review_reason, candidate_journal_ids for the journal-matching codes).
 */
export const lightyearDistributionRowSchema = z.union([
  z.strictObject({ ...DISTRIBUTION_SOURCE, status: z.literal("would_create") }),
  z.strictObject({ ...DISTRIBUTION_SOURCE, status: z.literal("manual_review"),
    review_reason: z.strictObject({ code: z.string(), message: z.string() }).nullable(), candidate_journal_ids: z.array(z.number()).optional() }),
]);
const lightyearDistributionsConcrete = lightyearDistributionsPayloadSchema.extend({ mode: z.literal("DRY_RUN"), results: z.array(lightyearDistributionRowSchema) });
type DistributionsFull = z.infer<typeof lightyearDistributionsConcrete>;
const reviewCount = (payload: DistributionsFull) =>
  equalCount("review_required", payload.review_required, payload.results.filter(row => row.status === "manual_review").length, ["review_required"]);
/**
 * src/tools/lightyear-investments.ts previewConfirmationFields: every plan-issuing distributions dry run ends its note
 * with this instruction, and zeroBookableResponse never gives it. The variants share every other field (a run whose rows
 * are all booked lists none of them), so the note is what tells a no-plan answer given a handle from a plan answer.
 */
const DISTRIBUTION_PLAN_NOTE = "Set dry_run=false and pass the plan_handle from this reviewed dry run to create journal entries. The plan handle is not approval — review the plan first.";
const planNote = (issued: boolean) => (payload: { note?: string }): Issue[] =>
  (payload.note?.endsWith(DISTRIBUTION_PLAN_NOTE) ?? false) === issued ? []
    : [{ message: issued ? "a plan-issuing answer lacks the plan instruction in its note" : "a no-plan answer carries the plan instruction", path: ["note"] }];
/** Variant `distribution_run` (renderDistributionsPayload after planStore.issue): always a plan handle. */
const distributionRun = refined(omitPaths(lightyearDistributionsConcrete.extend({ plan_handle: PLAN_HANDLE }), LIGHTYEAR_EXECUTE_ONLY),
  payload => [...reviewCount(payload), ...planNote(true)(payload)]);
/**
 * Variant `zero_bookable` (zeroBookableResponse, DRY_RUN): no bookable row, so no plan and nothing to create;
 * every listed row is a review row. Its pending drafts come from loadPendingDuplicateJournals with includeAll, so a
 * listed (unblocked) draft may carry snapshot_mismatch or postings_unavailable; draftConfirmationFields gets no
 * created row, so no confirm list, no next_actions and no approved date on a blocked journal.
 */
const zeroBookable = refined(omitPaths(lightyearDistributionsConcrete.extend({ bookable_distributions: z.literal(0), new_entries: z.literal(0),
  // Every row is distributionManualResult (src/lightyear/distribution-projection.ts): manual_review only. Either an entry made
  // by hand holds a valued row (lightyear_own_entry, always with that entry), or extraction left the row unbookable, and src/lightyear/distribution-extraction.ts sets fx_provenance only after every
  // check a bookable row passes (or nulls it with the review reason), and the EUR amounts likewise: no provenance, no
  // fx_rate_text, no EUR amount.
  results: z.array(z.union([
    lightyearDistributionRowSchema.options[1].omit({ fx_rate_text: true })
      .extend({ fx_provenance: z.null(), gross_eur: z.null(), tax_eur: z.null(), fee_eur: z.null(), net_eur: z.null() }),
    lightyearDistributionRowSchema.options[1].extend({ review_reason: z.strictObject({ code: z.literal("lightyear_own_entry"), message: z.string() }), candidate_journal_ids: z.array(z.number()),
      gross_eur: z.number(), tax_eur: z.number(), fee_eur: z.number(), net_eur: z.number(), fx_provenance: DISTRIBUTION_SOURCE.fx_provenance }),
  ])) }),
  ["execution_report", "unconfirmed_journal_ids", "next_actions", "blocked_journals[].approved_effective_date", "usd_pool_notes", "plan_handle",
    // A blocked draft moves to blocked_journals, and these come only with confirmation_blocked (loadPendingDuplicateJournals).
    ...["confirmation_blocked", "recorded_journal_id", "history_guidance"].map(key => `pending_duplicate_journals[].${key}`)]),
(payload: DistributionsFull) => [
  ...reviewCount(payload),
  ...payload.results.every(row => row.status === "manual_review") ? [] : [{ message: "a zero-bookable answer lists a bookable row", path: ["results"] }],
  ...planNote(false)(payload),
]);
const distributionsInner = z.union([distributionRun, zeroBookable]);

// --- wrappers ------------------------------------------------------------------------

/** The delegated call the wrapper reports must itself be a dry run (and full detail for CAMT). */
const delegatedDryRun = (detail: boolean) => (payload: { delegated_args: Record<string, unknown> }): Issue[] => [
  ...payload.delegated_args.execute === false ? [] : [{ message: `delegated_args.execute is ${JSON.stringify(payload.delegated_args.execute ?? null)}, not false`, path: ["delegated_args", "execute"] }],
  ...!detail || payload.delegated_args.detail === "full" ? []
    : [{ message: `delegated_args.detail is ${JSON.stringify(payload.delegated_args.detail ?? null)}, not "full"`, path: ["delegated_args", "detail"] }],
];

// --- workflow echo links ------------------------------------------------------------
//
// The plan handle and the input file are exempt from comparison (exemptions.ts: per-process values), but within
// one answer each echo is the producer's copy of its anchor (src/workflow-response.ts buildWorkflowEnvelope):
// approval_previews[].execute_args carry the issued plan handle; available_actions open with one approve_tool_call
// per preview whose args are that preview's execute_args (actionFromApprovalPreview); recommended_next_action is
// available_actions[0] (else the done action); the next call's file_path and a review item's source_documents
// name the file the answer read (delegated_args.file_path, Wise source_file). A missing or divergent echo fails.

type LinkedWorkflow = {
  approval_previews: Array<{ execute_tool: string; title: string; summary: string; execute_args: Record<string, unknown> }>;
  available_actions: Array<Record<string, unknown> & { kind: string; args?: Record<string, unknown> }>;
  recommended_next_action: Record<string, unknown> & { kind: string; args?: Record<string, unknown> };
};

/**
 * Echo problems of one answer: `handle` / `file` are the anchors (file undefined: the route has no file link;
 * null: it has one but the answer names no file, so no echo may name one), `at` the workflow's path.
 */
function workflowLinkProblems(workflow: LinkedWorkflow, handle: string | undefined, file: string | null | undefined, at: PropertyKey[]): Issue[] {
  const out: Issue[] = [];
  workflow.approval_previews.forEach((preview, index) => {
    const path = [...at, "approval_previews", index, "execute_args", "plan_handle"];
    if (preview.execute_args.plan_handle === undefined) out.push({ message: "an approval preview's execute_args lacks the plan handle", path });
    else if (preview.execute_args.plan_handle !== handle) out.push({ message: "an approval preview's execute_args.plan_handle is not the issued plan_handle", path });
    const action = workflow.available_actions[index];
    const expected = { kind: "approve_tool_call", label: preview.title, tool: preview.execute_tool, args: preview.execute_args, why: preview.summary, approval_required: true };
    if (action === undefined || canonicalJson(action) !== canonicalJson(expected)) {
      out.push({ message: `available_actions[${index}] is not the approve action of approval_previews[${index}]`, path: [...at, "available_actions", index] });
    }
  });
  const first = workflow.available_actions[0];
  if (first !== undefined ? canonicalJson(workflow.recommended_next_action) !== canonicalJson(first) : workflow.recommended_next_action.kind !== "done") {
    out.push({ message: "recommended_next_action is not available_actions[0] (or the done action)", path: [...at, "recommended_next_action"] });
  }
  const echoes: Array<[Record<string, unknown> | undefined, PropertyKey[]]> = [
    ...workflow.approval_previews.map((preview, index): [Record<string, unknown>, PropertyKey[]] => [preview.execute_args, [...at, "approval_previews", index, "execute_args"]]),
    ...workflow.available_actions.map((action, index): [Record<string, unknown> | undefined, PropertyKey[]] => [action.args, [...at, "available_actions", index, "args"]]),
    [workflow.recommended_next_action.args, [...at, "recommended_next_action", "args"]],
  ];
  for (const [args, path] of echoes) {
    if (args === undefined) continue;
    if (args.plan_handle !== undefined && args.plan_handle !== handle) out.push({ message: "an echoed plan_handle is not the issued plan_handle", path: [...path, "plan_handle"] });
    if (file === undefined) continue;
    if (args.file_path !== undefined && args.file_path !== file) out.push({ message: "an echoed file_path is not the file this answer read", path: [...path, "file_path"] });
    const documents = Array.isArray(args.source_documents) ? args.source_documents : [];
    if (documents.some(document => document !== file)) out.push({ message: "a source_documents entry is not the file this answer read", path: [...path, "source_documents"] });
  }
  return out;
}

const workflowLinks = (where: "top" | "result", file?: (payload: Record<string, unknown>) => unknown) => (payload: unknown): Issue[] => {
  const answer = payload as Record<string, unknown> & { result?: Record<string, unknown> };
  const handleAt = where === "result" ? answer.result : answer;
  const workflow = (answer.workflow ?? answer.result?.workflow) as LinkedWorkflow | undefined;
  // A missing workflow is a schema issue of its own (zod runs refinements after non-fatal issues).
  if (workflow?.approval_previews === undefined || workflow.available_actions === undefined || workflow.recommended_next_action === undefined) return [];
  const at = answer.workflow !== undefined ? ["workflow"] : ["result", "workflow"];
  const anchor = file === undefined ? undefined : file(answer);
  return workflowLinkProblems(workflow, handleAt?.plan_handle as string | undefined, file === undefined ? undefined : typeof anchor === "string" ? anchor : null, at);
};

const processCamtRoute = refined(processCamt053PayloadSchema.extend({
  mode: z.literal("dry_run"),
  delegated_tool: z.literal("import_camt053"),
  result: camtProcessedInner,
}), payload => [...delegatedDryRun(true)(payload), ...workflowLinks("result", answer => (answer.delegated_args as { file_path?: unknown } | undefined)?.file_path)(payload),
  ...fileAnchor(answer => (answer.delegated_args as { file_path?: unknown } | undefined)?.file_path, ["delegated_args", "file_path"])(payload)]);

const reconExactRoute = refined(emptyArrayPaths(omitPaths(reconcileExactMatchWrapperSchema.extend({
  mode: z.literal("dry_run_auto_confirm"),
  delegated_tool: z.literal("auto_confirm_exact_matches"),
  result: exactInner,
}), [...BLOCKED_WORKFLOW, ...RECON_SUGGEST_ONLY, ...RECON_WORKFLOW_IMPOSSIBLE, ...RECON_WRAPPER_EXECUTE_ONLY]), RECON_WORKFLOW_EMPTY),
payload => [...delegatedDryRun(false)(payload), ...workflowLinks("result")(payload)]);

const reconInterRoute = refined(emptyArrayPaths(omitPaths(reconcileInterAccountWrapperSchema.extend({
  mode: z.literal("inter_account_dry_run"),
  delegated_tool: z.literal("reconcile_inter_account_transfers"),
  result: interInner,
}), [...BLOCKED_WORKFLOW, ...RECON_SUGGEST_ONLY, ...RECON_WORKFLOW_IMPOSSIBLE, ...RECON_WRAPPER_EXECUTE_ONLY]), RECON_WORKFLOW_EMPTY),
payload => [...delegatedDryRun(false)(payload), ...workflowLinks("result")(payload)]);

export const ROUTES: Readonly<Record<RouteId, ReplayRoute>> = {
  "process_camt053/dry_run": {
    id: "process_camt053/dry_run", tool: "process_camt053", wrapper: { mode: "dry_run", delegate: "import_camt053" }, detail: "full", inner: "camt", schema: processCamtRoute,
  },
  import_camt053: { id: "import_camt053", tool: "import_camt053", detail: "full", inner: "camt", schema: refined(camtInner, workflowLinks("top")) },
  import_wise_transactions: { id: "import_wise_transactions", tool: "import_wise_transactions", inner: "wise",
    schema: refined(wiseInner, workflowLinks("top", answer => answer.source_file)) },
  "reconcile_bank_transactions/dry_run_auto_confirm": {
    id: "reconcile_bank_transactions/dry_run_auto_confirm", tool: "reconcile_bank_transactions",
    wrapper: { mode: "dry_run_auto_confirm", delegate: "auto_confirm_exact_matches" }, inner: "exact_match", schema: reconExactRoute,
  },
  "reconcile_bank_transactions/inter_account_dry_run": {
    id: "reconcile_bank_transactions/inter_account_dry_run", tool: "reconcile_bank_transactions",
    wrapper: { mode: "inter_account_dry_run", delegate: "reconcile_inter_account_transfers" }, inner: "inter_account", schema: reconInterRoute,
  },
  reconcile_inter_account_transfers: { id: "reconcile_inter_account_transfers", tool: "reconcile_inter_account_transfers", inner: "inter_account", schema: interInner },
  auto_confirm_exact_matches: { id: "auto_confirm_exact_matches", tool: "auto_confirm_exact_matches", inner: "exact_match", schema: exactInner },
  book_lightyear_trades: { id: "book_lightyear_trades", tool: "book_lightyear_trades", inner: "lightyear_trades", schema: tradesInner,
    variants: ["trade_run", "monthly_inspection", "opening_question"] },
  book_lightyear_distributions: { id: "book_lightyear_distributions", tool: "book_lightyear_distributions", inner: "lightyear_distributions",
    schema: distributionsInner, variants: ["distribution_run", "zero_bookable"] },
};

/**
 * The route a case requests (its tool and arguments), or null when the
 * request has no route: an unknown tool or mode, or CAMT without detail="full".
 */
export function routeFor(tool: string, args: Record<string, unknown>): ReplayRoute | null {
  switch (tool) {
    case "process_camt053":
      return args.mode === "dry_run" && args.detail === "full" ? ROUTES["process_camt053/dry_run"] : null;
    case "import_camt053":
      return args.detail === "full" ? ROUTES.import_camt053 : null;
    case "reconcile_bank_transactions":
      if (args.mode === "dry_run_auto_confirm") return ROUTES["reconcile_bank_transactions/dry_run_auto_confirm"];
      if (args.mode === "inter_account_dry_run") return ROUTES["reconcile_bank_transactions/inter_account_dry_run"];
      return null;
    case "import_wise_transactions":
    case "reconcile_inter_account_transfers":
    case "auto_confirm_exact_matches":
    case "book_lightyear_trades":
    case "book_lightyear_distributions":
      return ROUTES[tool];
    default:
      return null;
  }
}

export type Validation = { ok: true; payload: unknown } | { ok: false; problems: string[] };

const pathText = (path: readonly PropertyKey[]) => path.length ? path.map(part => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("").replace(/^\./, "") : "(root)";

/**
 * Request-bound anchor presence: the answer alone cannot tell a missing input-file anchor from the no-file variant
 * (inline content, a file_ref), the request can. A request naming a file_path must have it echoed:
 * process_camt053 as delegated_args.file_path unless it is inline content (src/tools/camt-import.ts:
 * echoableSourcePath), Wise as source_file unless a file_ref is named (src/wise/presenter.ts).
 */
function requestAnchorProblems(route: ReplayRoute, payload: unknown, args: Record<string, unknown>): string[] {
  const answer = payload as Record<string, unknown>;
  if (typeof args.file_path !== "string") return [];
  if (route.id === "process_camt053/dry_run" && echoableSourcePath({ file_path: args.file_path }) !== undefined
    && (answer.delegated_args as { file_path?: unknown } | undefined)?.file_path === undefined) {
    return [`${route.id}: delegated_args.file_path: the request names a file, the answer does not echo it`];
  }
  if (route.id === "import_wise_transactions" && args.file_ref === undefined && answer.source_file === undefined) {
    return [`${route.id}: source_file: the request names a file, the answer does not echo it`];
  }
  return [];
}

/**
 * Validates a whole answer against the route's schema, and (given the case's request arguments) the anchors the
 * request fixes. Problems name the JSON path and the rule, never the value (real data stays out of the output).
 */
export function validateRoute(route: ReplayRoute, payload: unknown, args?: Record<string, unknown>): Validation {
  const parsed = route.schema.safeParse(payload);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.flatMap(issue => issueLines(route.id, issue, [])) };
  const problems = args === undefined ? [] : requestAnchorProblems(route, parsed.data, args);
  return problems.length ? { ok: false, problems } : { ok: true, payload: parsed.data };
}

/** One line per issue; a union failure reports the issues of its closest branch. */
function issueLines(id: RouteId, issue: z.core.$ZodIssue, prefix: readonly PropertyKey[]): string[] {
  const path = [...prefix, ...issue.path];
  if (issue.code === "invalid_union" && issue.errors.length > 0) {
    const closest = [...issue.errors].sort((a, b) => a.length - b.length)[0]!;
    if (closest.length > 0) return closest.flatMap(inner => issueLines(id, inner, path));
  }
  return [`${id}: ${pathText(path)}: ${issue.message}`];
}

/** The route's inner payload of a validated answer: the wrapper's `result`, or the answer itself. */
export function innerOf(route: ReplayRoute, validated: unknown): Record<string, unknown> {
  const value = validated as Record<string, unknown>;
  return route.wrapper ? value.result as Record<string, unknown> : value;
}
