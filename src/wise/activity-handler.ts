import { z } from "zod";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { activitySchema, reviewActivity, type ActivityInput } from "./activity.js";
import type { WiseOperations } from "./operations.js";
import { WiseOperationFailedError, type WiseRunInput } from "./executor.js";
import { renderWiseFailure, renderWiseOperationFailure, wiseDigestInputRejection, type WiseImportRenderData } from "./presenter.js";
import { isWiseTransferCandidate } from "./preflight.js";

export const activityInputs = {
  wise_activity: activitySchema.optional().describe("Fileless selection for independently owner-verified third-party drafts: fee-free EUR payments, and outgoing card payments in another currency booked at the EUR amount debited (Wise fee not separated). Requires Wise accounts_dimensions_id. No file or CSV options. Use import-wise source=wise_drafts."),
  approved_wise_ids: z.array(z.string().regex(/^(TRANSFER|CARD_TRANSACTION)-[1-9]\d*$/)).min(1).max(40).optional()
    .describe("Fileless execution only. Exact ordered Wise IDs of every draft explicitly approved after preview."),
};

export interface ActivityArgs {
  wise_activity?: ActivityInput;
  approved_wise_ids?: string[];
  accounts_dimensions_id?: number;
  approved_command_digest?: string;
  plan_handle?: string;
}

function report(input: ActivityInput, dimension: number, held: ReturnType<typeof reviewActivity>["held"], data?: WiseImportRenderData) {
  const drafts = data?.commands.map(c => {
    const preview = data.created.find(row => row.wise_id === c.wise_id);
    const verified = input.activities[c.row_index]!.verified!;
    return {
      wise_id: c.wise_id, booking_date: c.date, amount_eur: c.booked_amount, direction: c.source_direction,
      counterparty: wrapUntrustedOcr(verified.counterparty),
      ...(verified.foreign_card_payment_settled_in_eur ? {
        original_amount: `${verified.foreign_amount} ${verified.foreign_currency}`, wise_fee: "not separated (included)",
      } : {}),
      clients_id: c.action === "main_create" ? c.create_payload.clients_id : undefined,
      client_match: preview?.client_match, client_ambiguous: preview?.client_ambiguous,
      matched_client_name: preview?.matched_client_name ? wrapUntrustedOcr(preview.matched_client_name) : undefined,
    };
  }) ?? [];
  const created = data?.executeRequested ? data.created.map(c => ({ wise_id: c.wise_id, api_id: c.api_id })) : [];
  const skipped = data?.skipped.map(c => ({
    wise_id: c.wise_id, kind: c.kind, record_id: c.record_id, reason: wrapUntrustedOcr(c.reason),
  })) ?? [];
  const failed = skipped.some(c => c.kind === "error" || c.kind === "dependency");
  return {
    source: "wise_mcp_reviewed", company: wrapUntrustedOcr(input.companyName),
    profileId: input.profileId, balanceId: input.balanceId, accounts_dimensions_id: dimension,
    date_from: input.date_from, date_to: input.date_to, selected: input.activities.length,
    mode: data?.mode ?? "DRY_RUN", held, drafts, skipped, created,
    reviews: data?.ownershipReviews.map(r => ({ wise_id: r.wise_id, code: r.code })) ?? [],
    ...(data?.foreignInvoiceNotes?.length ? {
      foreign_invoice_notes: data.foreignInvoiceNotes.map(note => ({ wise_id: note.wise_id, invoice_id: note.invoice_id, message: note.message ?? "" })),
    } : {}),
    ...(data?.planHandle && data.approvedCommandDigest ? {
      plan_handle: data.planHandle, approved_command_digest: data.approvedCommandDigest,
    } : {}),
    next_step: failed ? "Check errors and actual bank rows before retrying. Never repeat an uncertain write."
      : data?.executeRequested ? "Only created IDs represent new drafts. No confirmations. Review holds separately."
      : data?.planHandle ? "Obtain explicit approval for every proposed draft. Recheck Wise, then repeat the exact selection and dimension with the handle, digest and approved_wise_ids in draft order."
      : "No executable drafts. Review unresolved items against the original records.",
  };
}

export type WiseActivityPayload = ReturnType<typeof report>;

export async function handleWiseActivity(operations: WiseOperations, args: ActivityArgs, execute: boolean) {
  const reject = (category: string) => ({
    isError: true, content: [{ type: "text" as const, text: toMcpJson({ category, mutation_occurred: false,
      next_step: "Check the selected Wise activity, account and approval inputs. Run a fresh preview before any execution." }) }],
  });
  const input = args.wise_activity;
  const dimension = args.accounts_dimensions_id;
  const allowed = ["mode", "execute", "wise_activity", "accounts_dimensions_id"];
  if (execute) allowed.push("approved_wise_ids", "approved_command_digest", "plan_handle");
  if (!input || !dimension || Object.keys(args).some(key => !allowed.includes(key)) ||
      (execute && (!args.approved_wise_ids?.length || !args.plan_handle))) return reject("wise_activity_arguments_invalid");
  const invalidDigest = wiseDigestInputRejection(args.approved_command_digest, execute);
  if (invalidDigest) return invalidDigest;

  let selection: ReturnType<typeof reviewActivity>;
  try {
    selection = reviewActivity(input);
  } catch {
    return reject("wise_activity_selection_invalid");
  }
  const { reviewed, held } = selection;
  if (!reviewed.rows.length && execute) return reject("wise_activity_no_verified_rows");
  const run: WiseRunInput = {
    source: {}, accountsDimensionsId: dimension, reviewedActivity: reviewed,
    ...(args.approved_wise_ids ? { approvedWiseIds: args.approved_wise_ids } : {}),
    approvedCommandDigest: args.approved_command_digest,
    notOwnTransferIds: reviewed.rows.filter(isWiseTransferCandidate).map(row => row.id),
    feeAccountDimensionsId: undefined, feeAccountRelationId: undefined, interAccountDimensionId: undefined,
    confirmOwnTransferIds: undefined, dateFrom: undefined, dateTo: undefined, skipJarTransfers: undefined,
  };
  try {
    const outcome = !reviewed.rows.length ? undefined : execute
      ? await operations.execute({ ...run, planHandle: args.plan_handle })
      : await operations.prepare(run);
    if (outcome && !outcome.ok) return renderWiseOperationFailure(outcome.error);
    return { content: [{ type: "text" as const, text: toMcpJson(report(input, dimension, held, outcome?.value)) }] };
  } catch (error) {
    if (error instanceof WiseOperationFailedError) return renderWiseFailure(error.failure);
    throw error;
  }
}
