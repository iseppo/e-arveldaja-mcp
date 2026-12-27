/**
 * The reviewed exemption list of the replay comparison (compare.ts). Every
 * field is compared unless it is listed here with a reason:
 *
 *   volatile   a per-process value (a plan handle, an input file's location):
 *              one leaf, its value and its presence are ignored;
 *   display    presentation text that carries no decision: one leaf, ignored;
 *   notice     an optional list of point-of-use notices (fixed presentation
 *              texts, shown once per process): its presence and content are
 *              ignored;
 *   unordered  an array whose order carries no meaning: compared as a
 *              multiset (multiplicity still counts).
 *
 * Contract (src/replay-exemptions.contract.test.ts): each entry matches a
 * path of each route it names; volatile and display entries name a leaf (a
 * primitive or a primitive record value), never a subtree, and the comparator
 * ignores them only while both sides hold a primitive; a notice names an
 * optional array of objects whose every leaf is text; unordered entries name
 * an array. Stored text, amounts, ids and codes are never exempt.
 */
import type { RouteId } from "./routes.js";

export interface Exemption {
  /** The routes it applies to; each must have the path. */
  routes: readonly RouteId[];
  /** A schema path: dotted keys, `[]` for any index, `*` for one record key. */
  path: string;
  kind: "volatile" | "display" | "notice" | "unordered";
  reason: string;
}

const GRANULAR_WITH_PLAN = ["import_camt053", "import_wise_transactions", "reconcile_inter_account_transfers", "auto_confirm_exact_matches",
  "book_lightyear_trades", "book_lightyear_distributions"] as const;
const WRAPPERS = ["process_camt053/dry_run", "reconcile_bank_transactions/dry_run_auto_confirm", "reconcile_bank_transactions/inter_account_dry_run"] as const;
const WORKFLOW_WITH_PLAN = ["import_camt053", "import_wise_transactions", "reconcile_bank_transactions/dry_run_auto_confirm",
  "reconcile_bank_transactions/inter_account_dry_run"] as const;
const PLAN_HANDLE = "the execution-plan handle: a random id issued per dry run by this process's plan store; the plan it names is compared field by field";

export const EXEMPTIONS: readonly Exemption[] = [
  { routes: GRANULAR_WITH_PLAN, path: "plan_handle", kind: "volatile", reason: PLAN_HANDLE },
  { routes: WRAPPERS, path: "result.plan_handle", kind: "volatile", reason: PLAN_HANDLE },
  { routes: WORKFLOW_WITH_PLAN, path: "workflow.recommended_next_action.args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the next call's arguments)` },
  { routes: WORKFLOW_WITH_PLAN, path: "workflow.available_actions[].args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the action's arguments)` },
  { routes: WORKFLOW_WITH_PLAN, path: "workflow.approval_previews[].execute_args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the approval's execute arguments)` },
  { routes: ["process_camt053/dry_run"], path: "result.workflow.recommended_next_action.args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the next call's arguments)` },
  { routes: ["process_camt053/dry_run"], path: "result.workflow.available_actions[].args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the action's arguments)` },
  { routes: ["process_camt053/dry_run"], path: "result.workflow.approval_previews[].execute_args.plan_handle", kind: "volatile", reason: `${PLAN_HANDLE} (echoed in the approval's execute arguments)` },
  {
    routes: ["process_camt053/dry_run"], path: "delegated_args.file_path", kind: "volatile",
    reason: "where the statement file was read: the live run read the owner's file, capture and replay read the corpus inputs/ copy; the statement itself is compared through statement_metadata and every row",
  },
  {
    routes: ["import_wise_transactions"], path: "source_file", kind: "volatile",
    reason: "where the Wise CSV was read: the live run read the owner's file, capture and replay read the corpus inputs/ copy; the file's content is compared through source_identity and every row",
  },
  {
    routes: ["book_lightyear_distributions"], path: "results[].fx_provenance.fetched_at", kind: "volatile",
    reason: "the clock time at which this run asked the ECB for the rate; the rate, its date, the requested date and the query are compared",
  },
  {
    routes: ["process_camt053/dry_run"], path: "tips", kind: "notice",
    reason: "the LHV MCP pointer (fixed texts, src/lhv/lhv-tip.ts): shown once per process, so its presence depends on which call came first, not on the statement",
  },
];

/**
 * The internal links of the volatile anchors: within one answer every echo holds the anchor's value, which
 * routes.ts (workflowLinkProblems) checks before the comparator ignores the anchor. Echo patterns are concrete
 * (patternOf) paths; a source_documents entry is `…source_documents[]`. Mutation suite: renaming the anchor and
 * every echo together must stay valid (with an empty difference when every member is exempt); changing or
 * removing one member alone must fail validation.
 */
export interface ExemptionLink {
  routes: readonly RouteId[];
  anchor: string;
  echoes: readonly string[];
}

const ACTION_ECHOES = (prefix: string, key: string) => [
  `${prefix}workflow.recommended_next_action.args.${key}`,
  `${prefix}workflow.available_actions[].args.${key}`,
  `${prefix}workflow.approval_previews[].execute_args.${key}`,
];
const FILE_ECHOES = (prefix: string) => [...ACTION_ECHOES(prefix, "file_path"),
  `${prefix}workflow.recommended_next_action.args.source_documents[]`, `${prefix}workflow.available_actions[].args.source_documents[]`];

export const EXEMPTION_LINKS: readonly ExemptionLink[] = [
  { routes: ["import_camt053", "import_wise_transactions"], anchor: "plan_handle", echoes: ACTION_ECHOES("", "plan_handle") },
  { routes: ["reconcile_bank_transactions/dry_run_auto_confirm", "reconcile_bank_transactions/inter_account_dry_run"], anchor: "result.plan_handle",
    echoes: ACTION_ECHOES("", "plan_handle") },
  { routes: ["process_camt053/dry_run"], anchor: "result.plan_handle", echoes: ACTION_ECHOES("result.", "plan_handle") },
  { routes: ["process_camt053/dry_run"], anchor: "delegated_args.file_path", echoes: FILE_ECHOES("result.") },
  { routes: ["import_wise_transactions"], anchor: "source_file", echoes: FILE_ECHOES("") },
];
