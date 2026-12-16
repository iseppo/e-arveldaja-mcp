/**
 * The open records a route schema may keep (an object path whose keys are not
 * named: a z.record, or an object that accepts unnamed keys). Every other
 * object of a route schema is strict: a producer key outside its inventory
 * fails validation. Contract (src/replay-route-coverage.test.ts): every open
 * node of every route schema is listed here, and every entry matches an open
 * node of each route it names.
 *
 * An entry is allowed only for genuinely dynamic keys. Each one here is the
 * caller's own request echoed key for key: the comparator (compare.ts) still
 * compares every key it holds, and the links in routes.ts tie the echoed plan
 * handle and file to the answer's own.
 */
import type { RouteId } from "./routes.js";

export interface OpenRecord {
  routes: readonly RouteId[];
  /** The record's path (its values are `<path>.*`). */
  path: string;
  reason: string;
}

const WRAPPERS = ["process_camt053/dry_run", "reconcile_bank_transactions/dry_run_auto_confirm", "reconcile_bank_transactions/inter_account_dry_run"] as const;
const GRANULAR_WORKFLOW = ["import_camt053", "import_wise_transactions"] as const;
const RECON_WRAPPERS = ["reconcile_bank_transactions/dry_run_auto_confirm", "reconcile_bank_transactions/inter_account_dry_run"] as const;
const DELEGATED = "the delegated call's arguments: the caller's request forwarded key for key (any subset of the delegate's declared input, src/tools/camt-import.ts and src/tools/bank-reconciliation.ts delegatedArgs) plus execute and detail, which routes.ts pins";
const NEXT_CALL = "the next call's arguments (src/workflow-response.ts suggested_args / executeArgs): the request's own arguments echoed key for key (any subset of the tool's declared input) plus the plan handle and digest; routes.ts checks every echo against the answer's own";

const workflowArgs = (prefix: string, routes: readonly RouteId[]): OpenRecord[] => [
  { routes, path: `${prefix}workflow.recommended_next_action.args`, reason: NEXT_CALL },
  { routes, path: `${prefix}workflow.available_actions[].args`, reason: NEXT_CALL },
  { routes, path: `${prefix}workflow.approval_previews[].execute_args`, reason: NEXT_CALL },
];

export const OPEN_RECORDS: readonly OpenRecord[] = [
  { routes: WRAPPERS, path: "delegated_args", reason: DELEGATED },
  ...workflowArgs("", [...GRANULAR_WORKFLOW, ...RECON_WRAPPERS]),
  ...workflowArgs("result.", ["process_camt053/dry_run"]),
];
