import { canonicalPlanJson } from "../../plan-canonicalization.js";
import {
  reconClientUpdateCommandId,
  reconInvoiceConfirmCommandId,
  reconTransferConfirmCommandId,
  reconDeleteDuplicateCommandId,
  reconDeleteProposedMirrorCommandId,
  RECON_UPDATE_CLIENT_CATEGORY,
  RECON_CONFIRM_TRANSFER_CATEGORY,
  RECON_DELETE_DUPLICATE_CATEGORY,
  RECON_DELETE_PROPOSED_MIRROR_CATEGORY,
} from "../../tools/bank-reconciliation-plan.js";
import type {
  ExactMatchProjection,
  InterAccountConfirmAction,
  InterAccountMirrorDeleteAction,
  AmbiguousPairResult,
  AmbiguousReflessRow,
  CrossCurrencyRow,
  SkippedAlreadyHandledRow,
} from "./types.js";

// ---------------------------------------------------------------------------
// Byte-stable plan/approval digests + command identity/fingerprint. PURE: this
// module NEVER sandboxes (wrapUntrustedOcr stays in the presenter). The digest
// version, plan-domain constant, and digest inputs are preserved EXACTLY.
// ---------------------------------------------------------------------------

export function exactMatchFingerprint(projection: ExactMatchProjection, threshold: number): string {
  return canonicalPlanJson({
    kind: "exact_match_confirm",
    material_contract: "bank_transaction_material_v1",
    min_confidence: threshold,
    commands: projection.confirms.flatMap(descriptor => [
      ...(descriptor.needsClientUpdate
        ? [{
            id: reconClientUpdateCommandId(descriptor.transactionId),
            transaction_id: descriptor.transactionId,
            set_clients_id: descriptor.invoiceClientsId,
          }]
        : []),
      {
        id: reconInvoiceConfirmCommandId(descriptor.transactionId),
        transaction_id: descriptor.transactionId,
        table: descriptor.invoiceTable,
        transaction_material: descriptor.transactionMaterial,
        invoice_material: descriptor.invoiceMaterial,
        invoice_id: descriptor.invoiceId,
        amount: descriptor.amount,
        currency: descriptor.currency,
        expected_clients_id: descriptor.clientsId,
        // The reviewed client change is part of the approval.
        ...(descriptor.clientReassignment !== undefined
          ? { reassign_client: { from: descriptor.clientReassignment.from, to: descriptor.clientReassignment.to } } : {}),
        // A row admitted by a guarded rule instead of its score is a
        // different approval: a switch either way is plan drift.
        ...(descriptor.autoConfirmRule !== undefined ? { auto_confirm_rule: descriptor.autoConfirmRule } : {}),
        ...(descriptor.matchedDocumentReference !== undefined ? { matched_document_reference: descriptor.matchedDocumentReference } : {}),
        // The exchange-difference line is part of what the operator approved:
        // a changed invoice row, FX account, amount or side is plan drift.
        ...(descriptor.fxDifference !== undefined
          ? { invoice_amount: descriptor.fxDifference.invoiceAmount, fx_line: { accounts_id: descriptor.fxDifference.accountsId, amount: descriptor.fxDifference.distributionAmount } }
          : {}),
        // A cross-mechanism duplicate suspect that appears (or vanishes) after
        // review changes what the operator approved: plan drift.
        ...(descriptor.possibleDuplicatePostings && descriptor.possibleDuplicatePostings.length > 0
          ? { possible_duplicate_journal_ids: descriptor.possibleDuplicatePostings.map(s => s.journal_id) }
          : {}),
      },
    ]),
    skipped: projection.skipped.map(row => ({ transaction_id: row.transaction_id, reason: row.reason })),
    // A changed third-party-payer review set is plan drift: the reviewed page
    // told the operator which payments were withheld from the confirm batch,
    // and a row appearing or disappearing changes what execute would do.
    third_party_payer_reviews: projection.thirdPartyPayerReviews.map(row => ({
      transaction_id: row.transaction_id,
      invoice_type: row.invoice_type,
      invoice_id: row.invoice_id,
      transaction_clients_id: row.transaction_clients_id,
      invoice_clients_id: row.invoice_clients_id,
      reason: row.reason,
    })),
  });
}

/** Command projections shared by the inter-account fingerprint, plan-review
 * commands, and the executor's frozen command build. Category-tagged; the
 * fingerprint strips the category (see interAccountFingerprint). */
export interface InterAccountPlanCommandProjection {
  readonly id: string;
  readonly category: string;
  readonly transaction_id: number;
  readonly set_clients_id?: number;
  readonly target_dimension_id?: number;
  readonly amount?: number;
  readonly currency?: string;
}

export function buildInterAccountPlanCommandProjections(
  confirmActions: readonly InterAccountConfirmAction[],
  companyClientsId: number | null,
  mirrorDeleteActions: readonly InterAccountMirrorDeleteAction[] = [],
): InterAccountPlanCommandProjection[] {
  return [...confirmActions.flatMap(action => {
    const needsClientUpdate = action.confirmedClientsId == null && companyClientsId != null;
    return [
      ...(needsClientUpdate
        ? [{ id: reconClientUpdateCommandId(action.confirmedTxId), category: RECON_UPDATE_CLIENT_CATEGORY, transaction_id: action.confirmedTxId, set_clients_id: companyClientsId }]
        : []),
      { id: reconTransferConfirmCommandId(action.confirmedTxId), category: RECON_CONFIRM_TRANSFER_CATEGORY, transaction_id: action.confirmedTxId, target_dimension_id: action.targetDimensionId, amount: action.distributionAmount, currency: action.confirmedCurrency, source_material: action.sourceMaterial, mirror_material: action.mirrorMaterial, mapping_material: action.mappingMaterial, pair_evidence: action.pairEvidence },
      ...(action.deleteTxId !== undefined
        ? [{ id: reconDeleteDuplicateCommandId(action.deleteTxId), category: RECON_DELETE_DUPLICATE_CATEGORY, transaction_id: action.deleteTxId }]
        : []),
    ];
  }),
  // Opt-in proposed-mirror deletions run after every confirm.
  ...mirrorDeleteActions.map(action => ({
    id: reconDeleteProposedMirrorCommandId(action.transactionId),
    category: RECON_DELETE_PROPOSED_MIRROR_CATEGORY,
    transaction_id: action.transactionId,
    journal_id: action.journalId,
    counterpart_transaction_id: action.counterpartTransactionId,
    target_dimension_id: action.targetDimensionId,
    transaction_material: action.material,
  }))];
}

export function interAccountFingerprint(input: {
  normalizedArgs: Record<string, unknown>;
  planCommandProjections: readonly InterAccountPlanCommandProjection[];
  skippedAlreadyHandled: readonly SkippedAlreadyHandledRow[];
  ambiguousPairs: readonly AmbiguousPairResult[];
  ambiguousRefless: readonly AmbiguousReflessRow[];
  crossCurrencyPairs: readonly CrossCurrencyRow[];
}): string {
  return canonicalPlanJson({
    kind: "inter_account",
    normalized_args: input.normalizedArgs,
    commands: input.planCommandProjections.map(command => ({ ...command, category: undefined })),
    already_handled: input.skippedAlreadyHandled.map(row => ({ transaction_id: row.transaction_id, journal: row.existing_journal_id })),
    ambiguous_pairs: input.ambiguousPairs.map(row => ({ outgoing: row.outgoing_transaction_id, candidates: row.candidate_incoming_transaction_ids })),
    ambiguous_refless: input.ambiguousRefless.map(row => ({ transaction_ids: row.transaction_ids })),
    cross_currency: input.crossCurrencyPairs.map(row => ({ transaction_ids: row.transaction_ids })),
  });
}
