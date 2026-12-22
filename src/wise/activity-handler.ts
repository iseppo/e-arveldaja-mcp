import { z } from "zod";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { activitySchema, reviewActivity, type ActivityInput } from "./activity.js";
import type { WiseOperations } from "./operations.js";
import { WiseOperationFailedError, type WiseRunInput } from "./executor.js";
import { renderWiseFailure, renderWiseOperationFailure, wiseDigestInputRejection, type WiseImportRenderData } from "./presenter.js";
import { isWiseTransferCandidate } from "./preflight.js";
import { effectiveBankTransactionFields } from "../bank-transaction-create.js";
import { canonicalRefNumber } from "../ref-number.js";
import { wiseStoredReference } from "./projection.js";

export const activityInputs = {
  wise_activity: activitySchema.optional().describe("Fileless selection for independently owner-verified third-party drafts: fee-free EUR payments, and outgoing card payments in another currency booked at the EUR amount debited (Wise fee not separated). Requires Wise accounts_dimensions_id. No other file or CSV options (not_own_transfer_ids is accepted and changes nothing: every transfer is drafted as a third-party payment). Use import-wise source=wise_drafts. The activity list omits payment references: copy each transfer's from Wise (search or transfer details) as verified.reference (stored as ref_number), exactly as Wise shows it; never fill it from the invoice or its number, and leave it out when Wise shows none. A reference-less outgoing transfer to a payroll recipient is held until verified.reference or the owner's verified.payroll_recipient_purpose is given."),
  approved_wise_ids: z.array(z.string().regex(/^(TRANSFER|CARD_TRANSACTION)-[1-9]\d*$/)).min(1).max(40).optional()
    .describe("Fileless execution only. Exact ordered Wise IDs of every draft explicitly approved after preview."),
};

export interface ActivityArgs {
  wise_activity?: ActivityInput;
  approved_wise_ids?: string[];
  accounts_dimensions_id?: number;
  approved_command_digest?: string;
  plan_handle?: string;
  /** Accepted and redundant: activity mode drafts every transfer as a third-party payment already. */
  not_own_transfer_ids?: string[];
}

/** Activity-mode keys; every other declared argument of the host tool belongs to the CSV (file) mode. */
const ACTIVITY_KEYS = ["mode", "execute", "wise_activity", "accounts_dimensions_id", "not_own_transfer_ids"] as const;
const ACTIVITY_EXECUTE_KEYS = ["approved_wise_ids", "approved_command_digest", "plan_handle"] as const;

/** A key name as is when it is a plain argument name, else sandboxed (the host schema is strict, so this is a backstop). */
function keyName(key: string): string {
  return /^[a-z][a-z0-9_]{0,63}$/.test(key) ? key : wrapUntrustedOcr(key) ?? "";
}

/**
 * Why the activity-mode arguments are refused: the keys it does not take and the ones it needs (session 2026-12-20:
 * a bare category twice). Undefined when they are acceptable.
 */
export function activityArgumentProblems(args: Record<string, unknown>, execute: boolean):
  { unexpected_keys?: string[]; missing_keys?: string[]; next_step: string } | undefined {
  const allowed = new Set<string>([...ACTIVITY_KEYS, ...(execute ? ACTIVITY_EXECUTE_KEYS : [])]);
  const unexpected = Object.keys(args).filter(key => args[key] !== undefined && !allowed.has(key)).sort();
  const missing = [
    ...(!args.wise_activity ? ["wise_activity"] : []),
    ...(!args.accounts_dimensions_id ? ["accounts_dimensions_id"] : []),
    ...(execute && !(Array.isArray(args.approved_wise_ids) && args.approved_wise_ids.length > 0) ? ["approved_wise_ids"] : []),
    ...(execute && !args.approved_command_digest ? ["approved_command_digest"] : []),
    ...(execute && !args.plan_handle ? ["plan_handle"] : []),
  ];
  if (unexpected.length === 0 && missing.length === 0) return undefined;
  const groups = new Map<string, string[]>();
  for (const key of unexpected) {
    const owner = !execute && (ACTIVITY_EXECUTE_KEYS as readonly string[]).includes(key) ? "preview" : OTHER_MODE_KEYS[key] ?? "unsupported";
    groups.set(owner, [...(groups.get(owner) ?? []), keyName(key)]);
  }
  return {
    ...(unexpected.length ? { unexpected_keys: unexpected.map(keyName) } : {}),
    ...(missing.length ? { missing_keys: missing } : {}),
    next_step: [
      ...[...groups].map(([owner, keys]) => `Remove ${keys.join(", ")}: ${OTHER_MODE_REASON[owner] ?? OTHER_MODE_REASON.unsupported}`),
      missing.length ? `Add ${missing.join(", ")}.` : "",
      "Run a fresh preview before any execution.",
    ].filter(Boolean).join(" "),
  };
}

/** Where a key the fileless Wise activity mode does not take belongs (both host tools' schemas). */
const OTHER_MODE_KEYS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(["fee_account_dimensions_id", "fee_account_relation_id", "inter_account_dimension_id", "confirm_own_transfer_ids",
    "journalized_transfer_ids", "acknowledged_journal_holds", "counterpart_overrides", "skip_jar_transfers"].map(key => [key, "wise_csv"])),
  ...Object.fromEntries(["file_path", "file_ref", "date_from", "date_to"].map(key => [key, "file"])),
  ...Object.fromEntries(["skip_inter_account_legs", "acknowledged_transfer_legs"].map(key => [key, "statement"])),
  statement_period: "lhv_statement",
  ...Object.fromEntries(["operation_handle", "cursor", "page_size"].map(key => [key, "paging"])),
};
const OTHER_MODE_REASON: Readonly<Record<string, string>> = {
  preview: "the preview does not take execution inputs.",
  wise_csv: "unsupported in the fileless Wise activity mode (wise_activity); Wise CSV (file) mode only.",
  file: "unsupported in the fileless Wise activity mode (wise_activity); for a statement or CSV file only (the activity's dates go inside wise_activity).",
  statement: "unsupported in the fileless Wise activity mode (wise_activity); CAMT / LHV MCP statement mode only.",
  lhv_statement: "unsupported in the fileless Wise activity mode (wise_activity); LHV MCP statement mode only.",
  paging: "unsupported in the fileless Wise activity mode (wise_activity); mode='show_details' (paging an execute result) only.",
  unsupported: "unsupported in the fileless Wise activity mode (wise_activity).",
};

// Held rows with no fileless route: say how a verified missing amount is booked.
// An unsupported activity is never assumed absent from the books (Astra high
// M7): a repeated selection or a hand journal may already book it, and no
// ledger read backs this advice, so it asks for that check first.
const CHECK_FIRST = "Check the Wise statement and the existing bank rows and journals on the Wise account first. " +
  "If it is already booked, do nothing. Only if it is verified missing, book it once, after the owner's approval: ";
const HELD_NOTES: Readonly<Record<string, string>> = {
  asset_fee_not_supported: "A Wise balance asset fee (e.g. Wise Assets Europe fee) is not drafted from the activity list, and it may already be booked. " +
    CHECK_FIRST + "from the Wise CSV statement, or by a journal (Wise fee expense / Wise bank account) with the amount Wise shows.",
  interest_not_supported: "Wise interest is not drafted from the activity list, and it may already be booked. " +
    CHECK_FIRST + "by a journal (Wise bank account / interest income) with the amount Wise shows.",
};

/** The ref_number (null: none) and description the write boundary stores for a draft, sandboxed. */
function storedFields(payload: { ref_number?: string | null; description?: string | null }) {
  const effective = effectiveBankTransactionFields(payload);
  return {
    stored_ref_number: effective.ref_number === undefined ? null : wrapUntrustedOcr(effective.ref_number),
    stored_description: wrapUntrustedOcr(effective.description ?? ""),
  };
}

function report(input: ActivityInput, dimension: number, held: ReturnType<typeof reviewActivity>["held"], data?: WiseImportRenderData) {
  const drafts = data?.commands.map(c => {
    const preview = data.created.find(row => row.wise_id === c.wise_id);
    const verified = input.activities[c.row_index]!.verified!;
    return {
      wise_id: c.wise_id, booking_date: c.date, amount_eur: c.booked_amount, direction: c.source_direction,
      counterparty: wrapUntrustedOcr(verified.counterparty),
      ...(verified.reference ? { reference: wrapUntrustedOcr(verified.reference) } : {}),
      // What the draft stores (Astra high B3): a reference over the 20-character ref_number cap keeps only its
      // prefix there (null: none), its full or fitting text is in the description, and the row then gets no
      // automatic invoice match: it is confirmed individually after checking the original transfer.
      ...(c.action === "main_create" ? storedFields(c.create_payload) : {}),
      ...(canonicalRefNumber(wiseStoredReference({ reference: verified.reference ?? "" }) ?? "").truncated ? { reference_clipped: true as const } : {}),
      ...(verified.payroll_recipient_purpose ? { payroll_recipient_purpose: verified.payroll_recipient_purpose } : {}),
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
    ...(held.some(item => HELD_NOTES[item.reason]) ? {
      held_notes: Object.fromEntries([...new Set(held.map(item => item.reason))].filter(reason => HELD_NOTES[reason]).map(reason => [reason, HELD_NOTES[reason]!])),
    } : {}),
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
  const problems = activityArgumentProblems(args as Record<string, unknown>, execute);
  if (problems || !input || !dimension) {
    return { isError: true, content: [{ type: "text" as const, text: toMcpJson({
      category: "wise_activity_arguments_invalid", mutation_occurred: false,
      ...(problems ?? { next_step: "Check the selected Wise activity, account and approval inputs. Run a fresh preview before any execution." }),
    }) }] };
  }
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
