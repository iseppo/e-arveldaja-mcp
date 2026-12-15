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
import {
  camtImportFullPayloadSchema,
  lightyearDistributionsPayloadSchema,
  lightyearTradesPayloadSchema,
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

const camtInner = refined(camtImportFullPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), camtCounts);
const camtProcessedInner = refined(
  processCamt053PayloadSchema.shape.result.extend({ mode: z.literal("DRY_RUN") }),
  camtCounts,
);

type WiseFull = z.infer<typeof wiseImportFullPayloadSchema>;
const wiseInner = refined(wiseImportFullPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), (payload: WiseFull) => [
  ...equalCount("summary.needs_review", payload.summary.needs_review, payload.execution.needs_review.length, ["summary", "needs_review"]),
  ...equalCount("summary.skipped", payload.summary.skipped, payload.skipped_details.reduce((sum, group) => sum + group.count, 0), ["summary", "skipped"]),
  ...equalCount("summary.created", payload.summary.created, payload.created, ["summary", "created"]),
  ...equalCount("skipped", payload.skipped, payload.summary.skipped, ["skipped"]),
]);

type InterFull = z.infer<typeof reconInterAccountPayloadSchema>;
const INTER_LISTS = [
  ["pairs", "matched_pairs"], ["one_sided", "matched_one_sided"], ["ambiguous_pairs", "skipped_ambiguous"], ["already_handled", "skipped_already_handled"],
  ["ambiguous_refless", "needs_review_ambiguous_refless"], ["cross_currency_review", "needs_review_cross_currency"], ["errors", "error_count"],
] as const;
const interInner = refined(reconInterAccountPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), (payload: InterFull) =>
  INTER_LISTS.flatMap(([list, count]) => equalCount(`summary.${count}`, payload.summary[count], payload[list].length, ["summary", count])));

type ExactFull = z.infer<typeof reconExactMatchPayloadSchema>;
const exactInner = refined(reconExactMatchPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), (payload: ExactFull) => [
  ...equalCount("summary.auto_confirmed", payload.summary.auto_confirmed, payload.results.filter(row => row.status === "would_confirm").length, ["summary", "auto_confirmed"]),
  ...equalCount("summary.skipped", payload.summary.skipped, payload.errors.length, ["summary", "skipped"]),
  ...equalCount("summary.third_party_payer_reviews", payload.summary.third_party_payer_reviews, payload.third_party_payer_reviews.length, ["summary", "third_party_payer_reviews"]),
  ...equalCount("auto_confirmed", payload.auto_confirmed, payload.summary.auto_confirmed, ["auto_confirmed"]),
  ...equalCount("skipped", payload.skipped, payload.summary.skipped, ["skipped"]),
  ...equalCount("total_unconfirmed", payload.total_unconfirmed, payload.summary.total_unconfirmed, ["total_unconfirmed"]),
]);

type TradesFull = z.infer<typeof lightyearTradesPayloadSchema>;
const tradesInner = refined(lightyearTradesPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), (payload: TradesFull) =>
  equalCount("duplicates_skipped", payload.duplicates_skipped, payload.duplicate_refs.length, ["duplicates_skipped"]));

type DistributionsFull = z.infer<typeof lightyearDistributionsPayloadSchema>;
const distributionsInner = refined(lightyearDistributionsPayloadSchema.extend({ mode: z.literal("DRY_RUN") }), (payload: DistributionsFull) =>
  equalCount("review_required", payload.review_required, payload.results.filter(row => row.status === "manual_review").length, ["review_required"]));

// --- wrappers ------------------------------------------------------------------------

/** The delegated call the wrapper reports must itself be a dry run (and full detail for CAMT). */
const delegatedDryRun = (detail: boolean) => (payload: { delegated_args: Record<string, unknown> }): Issue[] => [
  ...payload.delegated_args.execute === false ? [] : [{ message: `delegated_args.execute is ${JSON.stringify(payload.delegated_args.execute ?? null)}, not false`, path: ["delegated_args", "execute"] }],
  ...!detail || payload.delegated_args.detail === "full" ? []
    : [{ message: `delegated_args.detail is ${JSON.stringify(payload.delegated_args.detail ?? null)}, not "full"`, path: ["delegated_args", "detail"] }],
];

const processCamtRoute = refined(processCamt053PayloadSchema.extend({
  mode: z.literal("dry_run"),
  delegated_tool: z.literal("import_camt053"),
  result: camtProcessedInner,
}), delegatedDryRun(true));

const reconExactRoute = refined(reconcileExactMatchWrapperSchema.extend({
  mode: z.literal("dry_run_auto_confirm"),
  delegated_tool: z.literal("auto_confirm_exact_matches"),
  result: exactInner,
}), delegatedDryRun(false));

const reconInterRoute = refined(reconcileInterAccountWrapperSchema.extend({
  mode: z.literal("inter_account_dry_run"),
  delegated_tool: z.literal("reconcile_inter_account_transfers"),
  result: interInner,
}), delegatedDryRun(false));

export const ROUTES: Readonly<Record<RouteId, ReplayRoute>> = {
  "process_camt053/dry_run": {
    id: "process_camt053/dry_run", tool: "process_camt053", wrapper: { mode: "dry_run", delegate: "import_camt053" }, detail: "full", inner: "camt", schema: processCamtRoute,
  },
  import_camt053: { id: "import_camt053", tool: "import_camt053", detail: "full", inner: "camt", schema: camtInner },
  import_wise_transactions: { id: "import_wise_transactions", tool: "import_wise_transactions", inner: "wise", schema: wiseInner },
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
  book_lightyear_trades: { id: "book_lightyear_trades", tool: "book_lightyear_trades", inner: "lightyear_trades", schema: tradesInner },
  book_lightyear_distributions: { id: "book_lightyear_distributions", tool: "book_lightyear_distributions", inner: "lightyear_distributions", schema: distributionsInner },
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
 * Validates a whole answer against the route's schema. Problems name the JSON
 * path and the rule, never the value (real data stays out of the output).
 */
export function validateRoute(route: ReplayRoute, payload: unknown): Validation {
  const parsed = route.schema.safeParse(payload);
  if (parsed.success) return { ok: true, payload: parsed.data };
  return { ok: false, problems: parsed.error.issues.flatMap(issue => issueLines(route.id, issue, [])) };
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
