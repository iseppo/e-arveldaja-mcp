import {
  runPlanCommands,
  type MutateCommandResult,
  type PlanExecutionReport,
  type PrepareCommandResult,
} from "../plan-execution.js";
import type { ExecutionPlanInput, PlanData, PlanRecord } from "../plan-store.js";
import { buildExecutionPlanInput, type BuildExecutionPlanInputArgs, type PlanReviewCommand } from "./plan-module-core.js";

// The plan domain string that binds a reviewed CAMT dry run to its execute.
// It is distinct from the file-reference operation discriminator "camt_input".
export const CAMT_PLAN_DOMAIN = "camt_import";
export const CAMT_CREATE_CATEGORY = "camt_create_transaction";

/** Stable, position-derived command id. Deterministic across dry run and execute. */
export function camtPlanCommandId(index: number): string {
  return `camt-create-${index}`;
}

export type CamtPlanReviewCommand = PlanReviewCommand;

export interface BuildCamtExecutionPlanInputArgs
  extends Omit<BuildExecutionPlanInputArgs, "sourceIdentities" | "liveSnapshot"> {
  readonly sourceIdentity: PlanRecord;
  readonly statementIban: string;
  /** Private `source_paths` (file_ref bindings), see `planBoundFileReference`. */
  readonly sourcePaths?: readonly PlanData[];
}

/**
 * PLANNER: assemble the immutable execution-plan input for a reviewed CAMT
 * import. The drift `fingerprint` is kept in `privatePayload`, stripped from
 * every public/inspect view, so the review page cannot leak it.
 */
export function buildCamtExecutionPlanInput(args: BuildCamtExecutionPlanInputArgs): ExecutionPlanInput {
  return buildExecutionPlanInput({
    normalizedArgs: args.normalizedArgs,
    sourceIdentities: [args.sourceIdentity],
    liveSnapshot: { statement_iban: args.statementIban },
    ...(args.sourcePaths !== undefined ? { privateExtras: { source_paths: args.sourcePaths } } : {}),
    reviewCommands: args.reviewCommands,
    fingerprint: args.fingerprint,
    counts: args.counts,
    totals: args.totals,
    exclusions: args.exclusions,
    reviews: args.reviews,
  });
}

/**
 * EXECUTOR: drive the reviewed CAMT commands through the shared plan-execution
 * tracker with stable ids. `prepareIndex` rechecks a command's preconditions
 * immediately before its mutate; the tracker stops at the first drift, failure,
 * or indeterminate outcome.
 */
export async function executeCamtCommands(args: {
  readonly count: number;
  readonly prepareIndex: (index: number) => Promise<PrepareCommandResult>;
  readonly mutateIndex: (index: number) => Promise<MutateCommandResult>;
}): Promise<PlanExecutionReport> {
  const commands = Array.from({ length: args.count }, (_, index) => ({
    id: camtPlanCommandId(index),
    category: CAMT_CREATE_CATEGORY,
    known_object_limit: 1,
  }));
  return runPlanCommands({
    commands,
    prepare: (_command, index) => args.prepareIndex(index),
    mutate: (_command, index) => args.mutateIndex(index),
  });
}
