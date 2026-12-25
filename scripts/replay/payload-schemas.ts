/**
 * Strict runtime schemas of the bank tools' dry-run payloads as the replay
 * session decodes them (JSON wire form: undefined keys dropped, sandbox
 * markers removed). Unknown keys fail (strictObject). Mirrors the producer
 * types field for field; scripts/replay/route-types.ts asserts that each
 * schema's z.infer and its producer type are mutually assignable, so drift in
 * either fails `npm run typecheck:replay`. Route-level narrowing (mode,
 * delegate) and the count-consistency refinements live in routes.ts.
 */
import { z } from "zod";

const CamtImportSummarySchema = z.strictObject({
  total_statement_entries: z.number(),
  eligible_entries: z.number(),
  filtered_out: z.number(),
  created_count: z.number(),
  skipped_count: z.number(),
  error_count: z.number(),
  possible_duplicate_count: z.number(),
  journal_review_count: z.number(),
  held_new_row_count: z.number().optional(),
  acknowledged_review_count: z.number().optional(),
  inter_account_transfer_count: z.number().optional(),
  description_truncated_count: z.number(),
  counterparty_iban_omitted_count: z.number(),
  failed_count: z.number().optional(),
  indeterminate_count: z.number().optional(),
  not_attempted_count: z.number().optional(),
});

const JsonRecordSchema = z.record(z.string(), z.unknown());

const WorkflowActionSchema = z.strictObject({
  kind: z.enum(["tool_call", "answer_question", "review_item", "approve_tool_call", "done"]),
  label: z.string(),
  why: z.string(),
  approval_required: z.boolean(),
  tool: z.string().optional(),
  args: JsonRecordSchema.optional(),
  question: z.string().optional(),
  recommendation: z.string().optional(),
});

const ApprovalPreviewSchema = z.strictObject({
  title: z.string(),
  summary: z.string(),
  approval_required: z.literal(true),
  source_tool: z.string(),
  execute_tool: z.string(),
  execute_args: JsonRecordSchema,
  accounting_impact: z.array(z.string()),
  duplicate_risk: z.string(),
  source_documents: z.array(z.string()),
});

const WorkflowEnvelopeSchema = z.strictObject({
  contract: z.literal("workflow_action_v1"),
  summary: z.string(),
  done: z.array(z.unknown()),
  needs_decision: z.array(z.unknown()),
  needs_review: z.array(z.unknown()),
  recommended_next_action: WorkflowActionSchema,
  available_actions: z.array(WorkflowActionSchema),
  approval_previews: z.array(ApprovalPreviewSchema),
});

const CamtProvisionalRowOptInSchema = z.strictObject({
  requested: z.array(z.string()),
  created: z.array(z.string()).optional(),
  held: z.array(z.strictObject({
  bank_reference: z.string(),
  reason: z.string(),
})),
});

const CamtBalanceSchema = z.strictObject({
  amount: z.number(),
  currency: z.string(),
  direction: z.string().optional(),
  date: z.string().optional(),
});

const CamtStatementMetadataSchema = z.strictObject({
  source: z.literal("lhv_mcp").optional(),
  provisional_day: z.string().optional(),
  provisional_row_opt_in: CamtProvisionalRowOptInSchema.optional(),
  statement_id: z.string().optional(),
  iban: z.string(),
  currency: z.string().optional(),
  bank_bic: z.string().optional(),
  bank_name: z.string().optional(),
  period: z.strictObject({
  from: z.string().optional(),
  to: z.string().optional(),
}),
  opening_balance: CamtBalanceSchema.optional(),
  closing_balance: CamtBalanceSchema.optional(),
  incomplete_day: z.strictObject({
  date: z.string(),
  created_at: z.string().optional(),
  incomplete_from: z.string().optional(),
  reason: z.enum(["early_creation", "partial_period", "partial_balance", "invalid_creation_time"]),
  message: z.string(),
}).optional(),
});

const CamtInterAccountTransferTagSchema = z.strictObject({
  counterparty_dimension_id: z.number(),
});

const CamtImportResultRowSchema = z.strictObject({
  client_note: z.string().optional(),
  possible_client: z.strictObject({ id: z.number(), name: z.string() }).optional(),
  api_id: z.number().optional(),
  review_note: z.string().optional(),
  description_truncated: z.strictObject({
  stored_length: z.number(),
  full_length: z.number(),
}).optional(),
  counterparty_iban_omitted: z.literal(true).optional(),
  inter_account_transfer: CamtInterAccountTransferTagSchema.optional(),
  status: z.enum(["would_create", "created"]),
  date: z.string(),
  amount: z.number(),
  currency: z.string(),
  type: z.enum(["D", "C"]),
  source_direction: z.enum(["CRDT", "DBIT"]),
  clients_id: z.number().optional(),
  client_match: z.enum(["reg_code", "exact_name", "single_name_match", "deactivated_only", "ambiguous_code"]).optional(),
  description: z.string().optional(),
  stored_description: z.string().optional(),
  counterparty: z.string().optional(),
  bank_reference: z.string().optional(),
  ref_number: z.string().optional(),
});

const CamtDescriptionTruncatedRowSchema = z.strictObject({
  date: z.string(),
  amount: z.number(),
  bank_reference: z.string().optional(),
  stored_length: z.number(),
  full_length: z.number(),
});

const CamtReviewAcknowledgementCandidateSchema = z.strictObject({
  accounts_dimensions_id: z.number(),
  movement_identity: z.string(),
  review_code: z.enum(["camt_journal_posting_review", "camt_journal_identity_stale"]),
  journal_ids: z.array(z.number()),
  date: z.string(),
  amount: z.number(),
  direction: z.enum(["CRDT", "DBIT"]),
  statement_digest: z.string().optional(),
  refused: z.enum(["camt_ack_nonunique_movement", "camt_ack_multiple_candidates", "camt_ack_journal_already_claimed", "camt_ack_journal_mismatch", "camt_ack_needs_inbox_scan"]).optional(),
});

const CamtDayReconciliationNoteSchema = z.strictObject({
  day: z.string(),
  unmatched_statement_entries: z.number(),
  unmatched_ledger_transaction_ids: z.array(z.number()),
});

const CamtSkippedRowSchema = z.strictObject({
  registry_code: z.string().optional(),
  candidate_client_ids: z.array(z.number()).optional(),
  allocation_unverified: z.literal(true).optional(),
  date: z.string(),
  amount: z.number(),
  currency: z.string().optional(),
  bank_reference: z.string().optional(),
  direction: z.enum(["CRDT", "DBIT"]).optional(),
  counterparty: z.string().optional(),
  duplicate_transaction_ids: z.array(z.number()),
  reason: z.string(),
  owner_sentence_et: z.string().optional(),
  review_note: z.string().optional(),
  journal_ids: z.array(z.number()).optional(),
  review_code: z.enum(["camt_journal_conflict", "camt_journal_posting_review", "camt_journal_inconsistent_amounts", "camt_journal_identity_stale", "camt_journal_direction_conflict", "camt_journal_transfer_leg_review", "camt_duplicate_journal_conflict"]).optional(),
  skip_code: z.enum(["cross_source_ambiguous", "cross_source_balance_gate", "cross_source_possible_duplicate", "camt_booking_date_mismatch", "provisional_day", "camt_split_entry_day", "write_outcome_pending", "camt_client_code_ambiguous", "camt_marker_identity_unfit", "camt_marker_conflict_review", "camt_lossy_identity_ambiguous", "camt_unsplit_entry", "camt_legacy_amount_mismatch", "lhv_currency_mismatch", "lhv_booked_row_mismatch", "camt_settlement_time_unreadable", "camt_native_import_match", "camt_transfer_leg_acknowledged", "camt_review_acknowledged", "inter_account_other_side_kept"]).optional(),
  quiet_cross_source: z.literal(true).optional(),
  movement_identity: z.string().optional(),
  acknowledgement: CamtReviewAcknowledgementCandidateSchema.optional(),
  acknowledged_review: z.strictObject({
  review_code: z.enum(["camt_journal_conflict", "camt_journal_posting_review", "camt_journal_inconsistent_amounts", "camt_journal_identity_stale", "camt_journal_direction_conflict", "camt_journal_transfer_leg_review", "camt_duplicate_journal_conflict"]),
  journal_ids: z.array(z.number()),
}).optional(),
  transfer_leg_acknowledgement: z.strictObject({
  movement_identity: z.string(),
  journal_id: z.number(),
  refused: z.enum(["transfer_leg_ack_journal_mismatch", "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed", "transfer_leg_ack_multiple_journals", "transfer_leg_ack_date_filter_neighbour", "transfer_leg_ack_listed_twice", "transfer_leg_ack_journal_acknowledged_twice", "transfer_leg_ack_not_held"]).optional(),
}).optional(),
  inter_account_transfer: CamtInterAccountTransferTagSchema.optional(),
  reconciliation: CamtDayReconciliationNoteSchema.optional(),
});

// bank_ref_number / bank_account_no are read-only in the API: never a patch, only metadata_not_kept.
const PartialTransactionSchema = z.strictObject({
  bank_account_name: z.string().nullable().optional(),
  ref_number: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});

const CamtPossibleDuplicateMatchPayloadSchema = z.strictObject({
  status: z.string().optional(),
  id: z.number(),
  match_reasons: z.array(z.string()),
  suggested_patch_missing_fields: PartialTransactionSchema,
  metadata_not_kept: z.strictObject({ bank_ref_number: z.string().nullable().optional(), bank_account_no: z.string().nullable().optional() }).optional(),
  counterparty: z.string().optional(),
  description: z.string().optional(),
  ref_number: z.string().optional(),
});

const CamtPossibleDuplicatePayloadSchema = z.strictObject({
  date: z.string(),
  amount: z.number(),
  currency: z.string(),
  type: z.enum(["D", "C"]),
  source_direction: z.enum(["CRDT", "DBIT"]),
  new_transaction_api_id: z.number().optional(),
  recommended_default_action: z.enum(["link_confirmed_transaction_then_delete_new_project_transaction", "review_status_before_cleanup"]),
  recommendation_note: z.string(),
  movement_identity: z.string(),
  counterparty: z.string().optional(),
  bank_reference: z.string().optional(),
  ref_number: z.string().optional(),
  existing_transactions: z.array(CamtPossibleDuplicateMatchPayloadSchema),
});

const CamtJournalReviewItemSchema = z.strictObject({
  code: z.literal("camt_journal_review"),
  review_code: z.string().optional(),
  date: z.string(),
  amount: z.number(),
  bank_reference: z.string().optional(),
  journal_ids: z.array(z.number()),
  review_note: z.string().optional(),
  acknowledgement: CamtReviewAcknowledgementCandidateSchema.optional(),
  transfer_leg_acknowledgement: z.strictObject({
  movement_identity: z.string(),
  journal_id: z.number(),
  refused: z.enum(["transfer_leg_ack_journal_mismatch", "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed", "transfer_leg_ack_multiple_journals", "transfer_leg_ack_date_filter_neighbour", "transfer_leg_ack_listed_twice", "transfer_leg_ack_journal_acknowledged_twice", "transfer_leg_ack_not_held"]).optional(),
}).optional(),
});

const CamtBatchReviewItemSchema = z.strictObject({
  registry_code: z.string().optional(),
  candidate_client_ids: z.array(z.number()).optional(),
  code: z.enum(["camt_client_code_ambiguous", "camt_unsplit_entry", "camt_legacy_amount_mismatch", "camt_partial_legacy_import", "camt_allocation_unverified"]),
  duplicate_transaction_ids: z.array(z.number()),
  date: z.string(),
  amount: z.number(),
  bank_reference: z.string().optional(),
  review_note: z.string(),
});

const CamtHeldRowReviewItemSchema = z.strictObject({
  code: z.literal("camt_held_row"),
  skip_code: z.string(),
  date: z.string(),
  amount: z.number(),
  direction: z.enum(["CRDT", "DBIT"]).optional(),
  counterparty: z.string().optional(),
  bank_reference: z.string().optional(),
  duplicate_transaction_ids: z.array(z.number()),
  review_note: z.string(),
  owner_sentence_et: z.string().optional(),
});

const CamtUnwrittenStatusSchema = z.enum(["failed", "indeterminate", "not_attempted"]);

const CamtUnwrittenRowSchema = z.strictObject({
  command_id: z.string(),
  date: z.string(),
  amount: z.number(),
  direction: z.enum(["CRDT", "DBIT"]),
  bank_reference: z.string().optional(),
  status: CamtUnwrittenStatusSchema,
  code: z.string(),
  reason: z.string(),
});

const CamtNotWrittenReviewItemSchema = z.strictObject({
  code: z.literal("camt_row_not_written"),
  stop_code: z.string(),
  date: z.string(),
  amount: z.number(),
  direction: z.enum(["CRDT", "DBIT"]),
  bank_reference: z.string().optional(),
  status: CamtUnwrittenStatusSchema,
  reason: z.string(),
  review_note: z.string(),
});

const BatchAuditReferenceSchema = z.strictObject({
  review_tool: z.literal("get_session_log"),
  list_tool: z.literal("list_audit_logs"),
  format: z.literal("human_readable_markdown"),
  location: z.literal("logs/<company-name>[ (<connection-name>)].audit.md"),
  note: z.string(),
});

const PlanFailureDetailSchema = z.strictObject({
  http_status: z.union([z.number(), z.literal("network")]).optional(),
  error_code: z.string().optional(),
  upstream_detail: z.string().optional(),
  message: z.string().optional(),
});

const CommandPartitionItemSchema = z.strictObject({
  command_id: z.string(),
  category: z.string(),
  code: z.string().optional(),
  mutation_occurred: z.boolean().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
});

const CommandPartitionsSchema = z.strictObject({
  completed: z.array(CommandPartitionItemSchema),
  skipped: z.array(CommandPartitionItemSchema),
  failed: z.array(CommandPartitionItemSchema),
  indeterminate: z.array(CommandPartitionItemSchema),
  not_attempted: z.array(CommandPartitionItemSchema),
});

const KnownObjectIdSchema = z.strictObject({
  command_id: z.string(),
  entity_type: z.string(),
  entity_id: z.union([z.string(), z.number()]),
  outcome: z.enum(["created", "confirmed", "updated", "invalidated", "deleted", "uploaded"]),
});

const PlanStopReasonSchema = z.strictObject({
  command_id: z.string(),
  category: z.enum(["plan_drift", "mutation_failed", "mutation_indeterminate"]),
  code: z.string(),
});

const PlanExecutionReportSchema = z.strictObject({
  contract: z.literal("plan_execution_report_v1"),
  status: z.enum(["completed", "plan_drift", "mutation_failed", "partial_execution"]),
  command_partitions: CommandPartitionsSchema,
  known_object_ids: z.array(KnownObjectIdSchema),
  mutation_may_have_occurred: z.boolean(),
  automatic_retry_forbidden: z.literal(true),
  fresh_preview_required: z.boolean(),
  stop_reason: PlanStopReasonSchema.nullable(),
});

const CamtExecutionContractSchema = z.strictObject({
  contract: z.literal("batch_execution_v1"),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: JsonRecordSchema,
  results: z.array(CamtImportResultRowSchema),
  skipped: z.array(CamtSkippedRowSchema),
  errors: z.array(CamtUnwrittenRowSchema),
  needs_review: z.array(z.union([CamtPossibleDuplicatePayloadSchema, CamtJournalReviewItemSchema, CamtBatchReviewItemSchema, CamtHeldRowReviewItemSchema, CamtNotWrittenReviewItemSchema])),
  audit_reference: BatchAuditReferenceSchema,
  execution_report: PlanExecutionReportSchema.optional(),
});

const CamtStatementBalanceCheckPayloadSchema = z.strictObject({
  dimension_id: z.number().optional(),
  statement_closing_balance: z.number().optional(),
  balance_date: z.string().optional(),
  booked_balance: z.number().optional(),
  unconfirmed_amount: z.number().optional(),
  expected_balance: z.number().optional(),
  difference: z.number().optional(),
  within_tolerance: z.boolean().nullable().optional(),
  tolerance: z.number().optional(),
  warnings: z.array(z.string()).optional(),
  notes: z.array(z.string()).optional(),
  pending_import_amount: z.number().optional(),
  comparison_unavailable: z.literal(true).optional(),
  statement_currency: z.string().optional(),
  persisted: z.boolean(),
});

const CamtImportFullPayloadSchema = z.strictObject({
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: CamtImportSummarySchema,
  workflow: WorkflowEnvelopeSchema,
  statement_metadata: CamtStatementMetadataSchema,
  total_statement_entries: z.number(),
  eligible_entries: z.number(),
  filtered_out: z.number(),
  created_count: z.number(),
  skipped_count: z.number(),
  error_count: z.number(),
  sample: z.array(CamtImportResultRowSchema),
  description_truncated_rows: z.array(CamtDescriptionTruncatedRowSchema).optional(),
  execution: CamtExecutionContractSchema,
  skipped_summary: z.strictObject({
  count: z.number(),
  sample_refs: z.array(z.string().nullable().optional()),
}).optional(),
  possible_duplicate_summary: z.strictObject({
  count: z.number(),
  sample_existing_transaction_ids: z.array(z.number()),
  default_policy: z.literal("link_confirmed_transaction_else_review_status"),
}).optional(),
  plan_handle: z.string().optional(),
  statement_balance_check: CamtStatementBalanceCheckPayloadSchema.optional(),
  unused_transfer_leg_acknowledgements: z.array(z.strictObject({
  movement_identity: z.string(),
  journal_id: z.number(),
  refused: z.enum(["transfer_leg_ack_journal_mismatch", "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed", "transfer_leg_ack_multiple_journals", "transfer_leg_ack_date_filter_neighbour", "transfer_leg_ack_listed_twice", "transfer_leg_ack_journal_acknowledged_twice", "transfer_leg_ack_not_held"]),
})).optional(),
});

const RemappedWorkflowEnvelopeSchema = z.strictObject({
  contract: z.literal("workflow_action_v1"),
  summary: z.string(),
  done: z.array(z.unknown()),
  needs_decision: z.array(z.unknown()),
  needs_review: z.array(z.unknown()),
  recommended_next_action: WorkflowActionSchema,
  available_actions: z.array(WorkflowActionSchema),
  approval_previews: z.array(ApprovalPreviewSchema),
  status: z.literal("needs_review").optional(),
  blocker: JsonRecordSchema.optional(),
  proposal: JsonRecordSchema.optional(),
  blocked_proposals: z.array(JsonRecordSchema).optional(),
  safe_action_context: z.array(JsonRecordSchema).optional(),
  action_proposals: z.array(JsonRecordSchema).optional(),
});

const CamtProcessedImportPayloadSchema = z.strictObject({
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: CamtImportSummarySchema,
  statement_metadata: CamtStatementMetadataSchema,
  total_statement_entries: z.number(),
  eligible_entries: z.number(),
  filtered_out: z.number(),
  created_count: z.number(),
  skipped_count: z.number(),
  error_count: z.number(),
  sample: z.array(CamtImportResultRowSchema),
  description_truncated_rows: z.array(CamtDescriptionTruncatedRowSchema).optional(),
  execution: CamtExecutionContractSchema,
  skipped_summary: z.strictObject({
  count: z.number(),
  sample_refs: z.array(z.string().nullable().optional()),
}).optional(),
  possible_duplicate_summary: z.strictObject({
  count: z.number(),
  sample_existing_transaction_ids: z.array(z.number()),
  default_policy: z.literal("link_confirmed_transaction_else_review_status"),
}).optional(),
  plan_handle: z.string().optional(),
  statement_balance_check: CamtStatementBalanceCheckPayloadSchema.optional(),
  unused_transfer_leg_acknowledgements: z.array(z.strictObject({
  movement_identity: z.string(),
  journal_id: z.number(),
  refused: z.enum(["transfer_leg_ack_journal_mismatch", "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed", "transfer_leg_ack_multiple_journals", "transfer_leg_ack_date_filter_neighbour", "transfer_leg_ack_listed_twice", "transfer_leg_ack_journal_acknowledged_twice", "transfer_leg_ack_not_held"]),
})).optional(),
  workflow: RemappedWorkflowEnvelopeSchema,
});

const LhvMcpTipSchema = z.strictObject({
  id: z.literal("lhv_mcp_available"),
  message: z.string(),
  message_et: z.string(),
});

const ProcessCamt053PayloadSchema = z.strictObject({
  recommended_entry_point: z.literal("process_camt053"),
  mode: z.enum(["parse", "dry_run", "execute"]),
  delegated_tool: z.enum(["parse_camt053", "import_camt053"]),
  delegated_args: JsonRecordSchema,
  result: CamtProcessedImportPayloadSchema,
  tips: z.array(LhvMcpTipSchema).optional(),
});

const FileInputIdentitySchema = z.strictObject({
  schema: z.literal("file_input_identity_v1"),
  source_kind: z.enum(["local_path", "inline_base64"]),
  locator_sha256: z.string().optional(),
  digest_sha256: z.string(),
  size_bytes: z.number(),
  extension: z.string(),
});

const WiseImportSummarySchema = z.strictObject({
  total_csv_rows: z.number(),
  eligible: z.number(),
  filtered_out: z.number(),
  skipped_jar_transfers: z.number(),
  created: z.number(),
  skipped: z.number(),
  error_count: z.number(),
  inter_account_total: z.number(),
  needs_review: z.number(),
  blocking_review_count: z.number(),
  separate_follow_up_count: z.number(),
});

const WiseSkippedJarRowSchema = z.strictObject({
  wise_id: z.string(),
  reason: z.string(),
  amount: z.number(),
  date: z.string(),
});

const WiseInterAccountResultSchema = z.strictObject({
  api_id: z.number().optional(),
  wise_id: z.string(),
  amount: z.number(),
  status: z.string(),
  ownership_basis: z.enum(["verified_endpoints", "operator_approved"]).optional(),
  journal_id: z.number().optional(),
  orphan_project_transaction_id: z.number().optional(),
  orphan_action_hint: z.string().optional(),
});

const WiseAcknowledgedJournalHoldSchema = z.strictObject({
  wise_id: z.string(),
  journal_ids: z.array(z.number()),
});

const WiseTransferTreatedAsPaymentSchema = z.strictObject({
  wise_id: z.string(),
  basis: z.enum(["automatic", "owner"]),
});

const WiseTransferJournalCandidateSchema = z.strictObject({
  journal_id: z.number(),
  counterpart_transaction_id: z.number().optional(),
  label_source: z.enum(["counterpart_bank_ref", "other"]),
});

const WiseTransferReviewSchema = z.strictObject({
  wise_id: z.string(),
  code: z.enum(["wise_movement_requires_review", "wise_imported_row_no_longer_completed", "wise_activity_csv_conflict", "wise_leg_unconfirmed", "wise_transfer_dimensions_unverified", "wise_transfer_ownership_unverified", "wise_transfer_cross_currency", "wise_transfer_journal_ambiguous", "wise_transfer_journal_inconsistent", "wise_transfer_already_imported", "wise_legacy_leg_ambiguous", "wise_transfer_mapping_rejected", "unused_mapping", "unused_acknowledgement", "unused_counterpart_override", "wise_untagged_ledger_match", "wise_transfer_counterpart_conflict", "wise_transfer_journal_existing_elsewhere", "wise_fee_journal_existing_elsewhere", "wise_exact_label_possible_double_booking", "not_own_transfer_conflicts_evidence", "wise_fx_rate_unavailable", "wise_write_outcome_pending", "wise_transfer_counterpart_mirror"]),
  reason: z.string(),
  source_verified: z.boolean(),
  target_verified: z.boolean(),
  approval_required: z.boolean(),
  candidate_journal_ids: z.array(z.number()).optional(),
  candidates: z.array(WiseTransferJournalCandidateSchema).optional(),
  journal_id: z.number().optional(),
  fee_held_journal_ids: z.array(z.number()).optional(),
  ledger_transaction_ids: z.array(z.number()).optional(),
  counterpart_candidate_dimension_ids: z.array(z.number()).optional(),
  evidence_transaction_ids: z.array(z.number()).optional(),
  required_acknowledgement_ids: z.array(z.number()).optional(),
  uncertain_journal_ids: z.array(z.number()).optional(),
  fee_leg_journal_ids: z.array(z.number()).optional(),
  unbooked_fee: z.strictObject({
  wise_id: z.string(),
  amount: z.number(),
  currency: z.string(),
  document_number: z.string(),
}).optional(),
  unacknowledged_journal_ids: z.array(z.number()).optional(),
});

const WisePublicInvoiceFixSchema = z.strictObject({
  date: z.string(),
  category: z.literal("eur_legacy_autofix"),
  wise_id: z.string(),
  supplier_name: z.string(),
  target_amount: z.number(),
  target_currency: z.string(),
  source_amount_eur: z.number(),
  wise_currency_rate: z.number(),
  invoice_id: z.number(),
  invoice_number: z.string(),
  invoice_currency: z.string(),
  invoice_gross: z.number(),
  current_base_gross: z.number().optional(),
  current_currency_rate: z.number().optional(),
  proposed_action: z.string(),
  result: z.enum(["advisory", "ambiguous_skipped"]).optional(),
  proposed_correction: z.strictObject({
  gross_price: z.number(),
}).optional(),
});

const WiseInvoiceCurrencyFixesSchema = z.strictObject({
  total: z.number(),
  eur_legacy_autofix: z.number(),
  advisory_only: z.literal(true),
  candidates: z.array(WisePublicInvoiceFixSchema),
});

const WiseImportResultRowSchema = z.strictObject({
  api_id: z.number().optional(),
  clients_id: z.number().optional(),
  client_match: z.enum(["exact_name", "confirmed_history", "wise_client"]).optional(),
  status: z.string(),
  date: z.string(),
  amount: z.number(),
  type: z.string(),
  source_direction: z.enum(["IN", "OUT"]),
  currency_rate: z.string().optional(),
  wise_id: z.string(),
  counterpart_dimension_id: z.number().optional(),
  counterpart_basis: z.enum(["evidence", "owner_selected", "explicit", "only_other_bank"]).optional(),
  booked_currency: z.string().optional(),
  currency_rate_date: z.string().optional(),
  eur_amount: z.number().optional(),
  matched_client_name: z.string().optional(),
  client_ambiguous: z.literal(true).optional(),
  client_note: z.string().optional(),
});

const WiseSkippedGroupSchema = z.strictObject({
  reason: z.string(),
  count: z.number(),
  sample_ids: z.array(z.string()),
  records: z.array(z.strictObject({
  wise_id: z.string(),
  record_id: z.number(),
})).optional(),
});

const BankRowJournalRecipeSchema = z.strictObject({
  transaction_id: z.number(),
  date: z.string(),
  amount_eur: z.number().nullable(),
  currency: z.string(),
  direction: z.enum(["incoming", "outgoing", "unknown"]),
  bank_accounts_dimensions_id: z.number(),
  bank_reference: z.string().nullable(),
  document_number: z.string().nullable(),
  account_number: z.string(),
});

const AccountBindingRefusalSchema = z.strictObject({
  code: z.literal("account_not_bank_bindable"),
  account_number: z.string(),
  next_action: z.string(),
  upstream_detail: z.string(),
  journal_recipe: BankRowJournalRecipeSchema.optional(),
});

const WiseImportSkippedRowSchema = z.strictObject({
  wise_id: z.string(),
  draft_id: z.number().optional(),
  outcome_unknown: z.literal(true).optional(),
  transaction_id: z.number().optional(),
  reason: z.string(),
  review_reason: AccountBindingRefusalSchema.optional(),
  auto_match: z.strictObject({
  code: z.enum(["wise_untagged_ledger_unique", "wise_transfer_journal_unique_legacy"]),
  transaction_id: z.number().optional(),
  journal_id: z.number().optional(),
}).optional(),
});

const WiseProjectedCreatePayloadSchema = z.strictObject({
  clients_id: z.number().optional(),
  date: z.string(),
  amount: z.number(),
  type: z.string().optional(),
  accounts_dimensions_id: z.number(),
  currency_rate: z.number().optional(),
  cl_currencies_id: z.string(),
  bank_account_name: z.string().nullable().optional(),
  ref_number: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});

const TransactionDistributionSchema = z.strictObject({
  related_table: z.string(),
  related_id: z.number().optional(),
  related_sub_id: z.number().optional(),
  amount: z.number(),
});

const WiseCommandFxSchema = z.strictObject({
  source: z.literal("ecb"),
  rate: z.string(),
  rate_date: z.string(),
  requested_date: z.string(),
  series: z.string(),
  eur_amount: z.number(),
});

const WiseProjectedCommandSchema = z.strictObject({
  date: z.string(),
  source_direction: z.enum(["IN", "OUT"]),
  wise_id: z.string(),
  target_amount: z.number(),
  target_currency: z.string(),
  booked_currency: z.string(),
  row_key: z.string(),
  identity_hash: z.string(),
  transaction_type: z.enum(["D", "C"]),
  booked_amount: z.number(),
  source_amount: z.number(),
  source_currency: z.string(),
  exchange_rate: z.number(),
  exchange_rate_orientation: z.literal("source_to_target"),
  wise_dimension_id: z.number(),
  depends_on: z.string().nullable(),
  action: z.enum(["inter_account", "main_create", "fee_create_and_confirm"]),
  create_payload: WiseProjectedCreatePayloadSchema.optional(),
  posting_account_id: z.number().optional(),
  posting_dimension_id: z.number().optional(),
  wise_client_id: z.number().optional(),
  confirmation_distribution: z.array(TransactionDistributionSchema).nullable().optional(),
  fx: WiseCommandFxSchema.optional(),
  counterpart_dimension_id: z.number().optional(),
  flow_source_dimension_id: z.number().optional(),
  flow_target_dimension_id: z.number().optional(),
  ownership_basis: z.enum(["verified_endpoints", "operator_approved"]).optional(),
  client_update: z.strictObject({
  clients_id: z.number(),
}).nullable().optional(),
});

const WiseAlreadyJournalizedRowSchema = z.strictObject({
  date: z.string(),
  source_direction: z.enum(["IN", "OUT"]),
  wise_id: z.string(),
  booked_currency: z.string(),
  booked_amount: z.number(),
  existing_journal_id: z.number(),
});

const WiseImportExecutionContractSchema = z.strictObject({
  contract: z.literal("batch_execution_v1"),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: JsonRecordSchema,
  results: z.array(WiseImportResultRowSchema),
  skipped: z.array(WiseImportSkippedRowSchema),
  errors: z.array(WiseImportSkippedRowSchema),
  needs_review: z.array(WiseTransferReviewSchema),
  audit_reference: BatchAuditReferenceSchema,
  execution_report: PlanExecutionReportSchema.optional(),
  commands: z.array(WiseProjectedCommandSchema),
  skipped_displayed: z.number().optional(),
  skipped_omitted_already_booked: z.number().optional(),
  skipped_omitted_note: z.string().optional(),
  already_journalized_count: z.number().optional(),
  already_journalized_auto_matched_count: z.number().optional(),
  already_journalized_rows: z.array(WiseAlreadyJournalizedRowSchema).optional(),
  already_journalized_note: z.string().optional(),
});

const WiseImportFullPayloadSchema = z.strictObject({
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  source_file_ref: z.string().optional(),
  source_file: z.string().optional(),
  source_identity: z.union([FileInputIdentitySchema, z.strictObject({
  source_kind: z.literal("wise_mcp_reviewed"),
  digest_sha256: z.string(),
  profile_id: z.number(),
  balance_id: z.number(),
  rows_sha256: z.string(),
})]).optional(),
  source_resubmission_required: z.literal(true).optional(),
  summary: WiseImportSummarySchema,
  workflow: WorkflowEnvelopeSchema,
  total_csv_rows: z.number(),
  eligible: z.number(),
  filtered_out: z.number(),
  skipped_jar_transfers: z.number().optional(),
  skipped_jar_transfer_details: z.array(WiseSkippedJarRowSchema).optional(),
  created: z.number(),
  skipped: z.number(),
  approved_command_digest: z.string().optional(),
  plan_handle: z.string().optional(),
  command_version: z.literal("wise_import_command_v4"),
  command_count: z.number(),
  inter_account_auto_detected_dimension_id: z.number().optional(),
  inter_account_reconciliation: z.strictObject({
  total: z.number(),
  already_journalized: z.number(),
  confirmed: z.number(),
  details: z.array(WiseInterAccountResultSchema),
}).optional(),
  transfer_counterpart_unresolved: z.strictObject({
  message: z.string(),
  unresolved_row_count: z.number(),
  conflict_row_count: z.number(),
  candidates: z.array(z.strictObject({
  accounts_dimensions_id: z.number(),
  label: z.string(),
})),
}).optional(),
  acknowledged_holds: z.array(WiseAcknowledgedJournalHoldSchema).optional(),
  transfers_treated_as_payments: z.array(WiseTransferTreatedAsPaymentSchema).optional(),
  ownership_reviews: z.array(WiseTransferReviewSchema).optional(),
  invoice_currency_fixes: WiseInvoiceCurrencyFixesSchema.optional(),
  foreign_invoice_notes: z.array(z.strictObject({
  wise_id: z.string(),
  invoice_id: z.number(),
  message: z.string(),
})).optional(),
  results: z.array(WiseImportResultRowSchema),
  skipped_details: z.array(WiseSkippedGroupSchema),
  execution: WiseImportExecutionContractSchema,
});

const ReconExactMatchSummarySchema = z.strictObject({
  total_unconfirmed: z.number(),
  auto_confirmed: z.number(),
  skipped: z.number(),
  third_party_payer_reviews: z.number(),
  error_count: z.number(),
  status: z.enum(["completed", "partial"]).optional(),
});

const RenderedFxDifferenceSchema = z.strictObject({
  invoice_amount: z.number(),
  fx_accounts_id: z.number(),
  fx_amount: z.number(),
  kind: z.enum(["exchange_loss", "exchange_gain"]),
  fx_distribution_amount: z.number(),
  foreign_amount: z.number(),
  foreign_currency: z.string(),
  note: z.literal("exchange difference incl. Wise fee"),
});

const RenderedDuplicatePostingSuspectSchema = z.strictObject({
  date: z.string(),
  amount: z.number().nullable(),
  type: z.enum(["D", "C"]),
  operation_type: z.string().nullable(),
  dimension_id: z.number().nullable(),
  journal_id: z.number(),
  journal_title: z.string(),
  document_number: z.string().nullable(),
  day_distance: z.number(),
  distinct_source_reference: z.literal(true).optional(),
});

const ReconExactMatchConfirmRowSchema = z.strictObject({
  transaction_id: z.number(),
  amount: z.number(),
  date: z.string().optional(),
  match: z.strictObject({
  type: z.enum(["sale_invoice", "purchase_invoice"]),
  id: z.number(),
  number: z.string(),
  confidence: z.number(),
  auto_confirm_rule: z.enum(["ref_number_exact", "document_reference_exact", "payment_text_invoice_number", "state_treasury_invoice_number", "foreign_amount_exact"]).optional(),
  matched_document_reference: z.string().optional(),
}),
  client_reassignment: z.strictObject({
    from_clients_id: z.number().nullable(),
    payer_name: z.string().optional(),
    to_clients_id: z.number(),
    invoice_client_name: z.string().optional(),
  }).optional(),
  fx_difference: RenderedFxDifferenceSchema.optional(),
  status: z.enum(["would_confirm", "confirmed", "failed", "indeterminate", "not_attempted"]),
  failure_code: z.string().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
  possible_duplicate_postings: z.array(RenderedDuplicatePostingSuspectSchema).optional(),
});

const ReconExactMatchBlockedRowSchema = z.strictObject({
  transaction_id: z.number(),
  status: z.literal("blocked_duplicate_suspect"),
  reason: z.string(),
  conflicting_journal_ids: z.array(z.number()),
  possible_duplicate_postings: z.array(RenderedDuplicatePostingSuspectSchema),
});

const ReconExactMatchErrorSchema = z.strictObject({
  transaction_id: z.number().optional(),
  reason: z.string(),
  execution_status: z.enum(["failed", "indeterminate", "not_attempted"]).optional(),
  failure_code: z.string().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
  journal_id: z.number().optional(),
  mutation_occurred: z.boolean().optional(),
  automatic_retry_forbidden: z.boolean().optional(),
  accounting_status: z.string().optional(),
});

const ReconSalaryPaymentRowSchema = z.strictObject({
  transaction_id: z.number().optional(),
  reason: z.string(),
  owner_sentence_et: z.string(),
});

const ThirdPartyPayerReviewSchema = z.strictObject({
  transaction_id: z.number(),
  date: z.string().optional(),
  amount: z.number(),
  currency: z.string(),
  invoice_type: z.enum(["sale_invoice", "purchase_invoice"]),
  invoice_id: z.number(),
  invoice_number: z.string(),
  transaction_clients_id: z.number().nullable(),
  invoice_clients_id: z.number().nullable(),
  confidence: z.number(),
  reason: z.enum(["third_party_payer", "invoice_client_missing"]),
  next_action: z.string(),
});

const ReceiptLedgerFailureDetailsSchema = z.object({
  transaction_id: z.number().nullable(),
  transaction_clients_id: z.number().nullable(),
  invoice_clients_id: z.number().nullable(),
  invoice_table: z.enum(["sale_invoices", "purchase_invoices"]).nullable(),
  invoice_id: z.number().nullable(),
  journal_id: z.number().optional(),
}).catchall(z.unknown());

const ExactConfirmLedgerCheckFailureSchema = z.strictObject({
  transaction_id: z.number(),
  journal_id: z.number().optional(),
  code: z.enum(["registration_journal_not_found", "ledger_client_mismatch", "ledger_posting_mismatch"]),
  details: ReceiptLedgerFailureDetailsSchema,
});

const ExactConfirmLedgerChecksSchema = z.strictObject({
  unverified: z.array(z.strictObject({
  transaction_id: z.number(),
  journal_id: z.number().optional(),
  reasons: z.array(z.string()),
})).optional(),
  checked: z.number(),
  ok: z.number(),
  failures: z.array(ExactConfirmLedgerCheckFailureSchema),
  warnings: z.array(z.string()).optional(),
});

const ExactMatchExecutionContractSchema = z.strictObject({
  contract: z.literal("batch_execution_v1"),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: JsonRecordSchema,
  results: z.array(z.union([ReconExactMatchConfirmRowSchema, ReconExactMatchBlockedRowSchema])),
  skipped: z.array(ReconSalaryPaymentRowSchema),
  errors: z.array(ReconExactMatchErrorSchema),
  needs_review: z.array(ThirdPartyPayerReviewSchema),
  audit_reference: BatchAuditReferenceSchema,
  execution_report: PlanExecutionReportSchema.optional(),
});

const ReconExactMatchPayloadSchema = z.strictObject({
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  status: z.enum(["completed", "partial"]).optional(),
  summary: ReconExactMatchSummarySchema,
  total_unconfirmed: z.number(),
  auto_confirmed: z.number(),
  skipped: z.number(),
  results: z.array(z.union([ReconExactMatchConfirmRowSchema, ReconExactMatchBlockedRowSchema])),
  errors: z.array(ReconExactMatchErrorSchema),
  salary_payment_rows: z.array(ReconSalaryPaymentRowSchema),
  third_party_payer_reviews: z.array(ThirdPartyPayerReviewSchema),
  ledger_checks: ExactConfirmLedgerChecksSchema.optional(),
  accounting_status: z.enum(["needs_review", "unverified"]).optional(),
  mutation_occurred: z.literal(true).optional(),
  automatic_retry_forbidden: z.literal(true).optional(),
  execution: ExactMatchExecutionContractSchema,
  warnings: z.array(z.string()).optional(),
  duplicate_scan_note: z.string().optional(),
  plan_handle: z.string().optional(),
});

const ReconInterAccountSummarySchema = z.strictObject({
  total_unconfirmed: z.number(),
  matched_pairs: z.number(),
  matched_one_sided: z.number(),
  skipped_ambiguous: z.number(),
  skipped_already_handled: z.number(),
  needs_review_ambiguous_refless: z.number(),
  needs_review_cross_currency: z.number(),
  error_count: z.number(),
  status: z.enum(["completed", "partial"]).optional(),
  mirror_deletions_planned: z.number().optional(),
});

const ReconInterAccountPairSchema = z.strictObject({
  status: z.string(),
  failure_code: z.string().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
  amount: z.number(),
  match_reasons: z.array(z.string()),
  registration_journal_id: z.number().optional(),
  linkage_evidence: z.enum(["get_distribution", "absent_actual_journal_proves_distribution"]).optional(),
  outgoing_transaction_id: z.number(),
  incoming_transaction_id: z.number(),
  date_out: z.string(),
  date_in: z.string(),
  from_account: z.string(),
  to_account: z.string(),
  from_dimension_id: z.number(),
  to_dimension_id: z.number(),
  confidence: z.number(),
  incoming_action: z.enum(["confirmed", "deleted", "would_confirm", "not_confirmed", "orphan", "would_delete_duplicate"]).optional(),
  incoming_note: z.string().optional(),
  outgoing_action: z.enum(["deleted", "orphan", "would_delete_duplicate"]).optional(),
  kept_side: z.literal("incoming").optional(),
  description_out: z.string().optional(),
  description_in: z.string().optional(),
});

const AmbiguousPairResultSchema = z.strictObject({
  outgoing_transaction_id: z.number(),
  amount: z.number(),
  date_out: z.string(),
  from_dimension_id: z.number(),
  candidate_incoming_transaction_ids: z.array(z.number()),
  candidate_incoming_dimension_ids: z.array(z.number()),
  confidence: z.number(),
  code: z.enum(["direction_unresolved", "transfer_leg_outside_date_gap", "possible_fee_deducted_transfer", "counterpart_lacks_own_origin", "conflicting_transfer_amounts", "instruction_id_conflict", "instruction_id_unavailable"]).optional(),
  reason: z.string(),
});

const ReconInterAccountOneSidedSchema = z.strictObject({
  status: z.string(),
  failure_code: z.string().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
  date: z.string(),
  amount: z.number(),
  currency: z.string(),
  type: z.string(),
  match_reasons: z.array(z.string()),
  transaction_id: z.number(),
  confidence: z.number(),
  amount_eur: z.number(),
  source_account: z.string(),
  source_dimension_id: z.number(),
  target_account: z.string(),
  target_dimension_id: z.number(),
  description: z.string().optional(),
  counterparty_name: z.string().optional(),
});

const SkippedAlreadyHandledRowSchema = z.strictObject({
  transaction_id: z.number(),
  amount: z.number(),
  date: z.string(),
  currency: z.string().optional(),
  amount_eur: z.number().optional(),
  source_account: z.string(),
  source_dimension_id: z.number().optional(),
  target_account: z.string().optional(),
  target_dimension_id: z.number().optional(),
  existing_journal_id: z.number(),
  reason: z.string(),
  mirror_proposal: z.strictObject({
  counterpart_transaction_id: z.number(),
  journal_id: z.number(),
  evidence: z.array(z.string()),
}).optional(),
  next_action: z.strictObject({
  tool: z.literal("reconcile_bank_transactions"),
  args: z.strictObject({
  mode: z.literal("inter_account_dry_run"),
  max_date_gap: z.number().optional(),
  target_accounts_dimensions_id: z.number().optional(),
  delete_proposed_mirrors: z.literal(true),
}),
  approval_required: z.literal(false),
}).optional(),
  mirror_deleted: z.boolean().optional(),
});

const AmbiguousReflessRowSchema = z.strictObject({
  transaction_ids: z.array(z.number()),
  amount: z.number(),
  date: z.string(),
  currency: z.string().optional(),
  amount_eur: z.number().optional(),
  source_account: z.string(),
  target_account: z.string(),
  reason: z.string(),
  code: z.enum(["transfer_leg_outside_date_gap", "possible_fee_deducted_transfer", "camt_marker_unverified", "transfer_direction_type_conflict", "own_account_not_bookable", "unregistered_iban_needs_mirror", "mirror_direction_unproven", "source_iban_conflict", "mirror_iban_conflict"]).optional(),
});

const CrossCurrencyRowSchema = z.strictObject({
  transaction_ids: z.array(z.number()),
  amount_out: z.number(),
  amount_in: z.number(),
  date: z.string(),
  source_account: z.string(),
  target_account: z.string(),
  reason: z.string(),
});

const InterAccountErrorRowSchema = z.strictObject({
  journal_id: z.number().optional(),
  transaction_ids: z.array(z.number()),
  code: z.enum(["account_not_bank_bindable", "execution_incomplete", "one_sided_amount_invalid", "one_sided_currency_invalid", "one_sided_base_amount_invalid", "one_sided_currency_rate_invalid", "one_sided_eur_amount_missing", "one_sided_eur_amount_conflict"]).optional(),
  reason: z.string(),
  execution_status: z.enum(["failed", "indeterminate", "not_attempted"]).optional(),
  failure_code: z.string().optional(),
  failure_detail: PlanFailureDetailSchema.optional(),
  account_number: z.string().optional(),
  upstream_detail: z.string().optional(),
});

const InterAccountExecutionContractSchema = z.strictObject({
  contract: z.literal("batch_execution_v1"),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  summary: JsonRecordSchema,
  results: z.array(z.union([ReconInterAccountPairSchema, ReconInterAccountOneSidedSchema])),
  skipped: z.array(z.union([AmbiguousPairResultSchema, SkippedAlreadyHandledRowSchema, AmbiguousReflessRowSchema, CrossCurrencyRowSchema])),
  errors: z.array(InterAccountErrorRowSchema),
  needs_review: z.array(z.unknown()),
  audit_reference: BatchAuditReferenceSchema,
  execution_report: PlanExecutionReportSchema.optional(),
});

const ReconInterAccountPayloadSchema = z.strictObject({
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  status: z.enum(["completed", "partial"]).optional(),
  summary: ReconInterAccountSummarySchema,
  company_name: z.string().nullable().optional(),
  total_unconfirmed: z.number(),
  matched_pairs: z.number(),
  matched_one_sided: z.number(),
  skipped_ambiguous: z.number(),
  skipped_already_handled: z.number(),
  needs_review_ambiguous_refless: z.number(),
  needs_review_cross_currency: z.number(),
  own_bank_accounts: z.array(z.strictObject({
  accounts_dimensions_id: z.number(),
  iban: z.string(),
  title: z.string().optional(),
})),
  pairs: z.array(ReconInterAccountPairSchema),
  ambiguous_pairs: z.array(AmbiguousPairResultSchema),
  one_sided: z.array(ReconInterAccountOneSidedSchema),
  already_handled: z.array(SkippedAlreadyHandledRowSchema),
  ambiguous_refless: z.array(AmbiguousReflessRowSchema),
  cross_currency_review: z.array(CrossCurrencyRowSchema),
  errors: z.array(InterAccountErrorRowSchema),
  execution: InterAccountExecutionContractSchema,
  warnings: z.array(z.string()).optional(),
  plan_handle: z.string().optional(),
});

const ReconcileExactMatchWrapperSchema = z.strictObject({
  recommended_entry_point: z.literal("reconcile_bank_transactions"),
  mode: z.enum(["inter_account_dry_run", "suggest", "dry_run_auto_confirm", "execute_auto_confirm", "execute_inter_account"]),
  delegated_tool: z.enum(["reconcile_transactions", "auto_confirm_exact_matches", "reconcile_inter_account_transfers"]),
  delegated_args: JsonRecordSchema,
  status: z.enum(["completed", "partial"]).optional(),
  workflow: RemappedWorkflowEnvelopeSchema.optional(),
  result: ReconExactMatchPayloadSchema,
  tips: z.array(LhvMcpTipSchema).optional(),
});

const ReconcileInterAccountWrapperSchema = z.strictObject({
  recommended_entry_point: z.literal("reconcile_bank_transactions"),
  mode: z.enum(["inter_account_dry_run", "suggest", "dry_run_auto_confirm", "execute_auto_confirm", "execute_inter_account"]),
  delegated_tool: z.enum(["reconcile_transactions", "auto_confirm_exact_matches", "reconcile_inter_account_transfers"]),
  delegated_args: JsonRecordSchema,
  status: z.enum(["completed", "partial"]).optional(),
  workflow: RemappedWorkflowEnvelopeSchema.optional(),
  result: ReconInterAccountPayloadSchema,
  tips: z.array(LhvMcpTipSchema).optional(),
});

const LightyearPendingDuplicateJournalSchema = z.strictObject({
  journal_id: z.number(),
  reference: z.string(),
  effective_date: z.string(),
  document_number: z.string().nullable(),
  title: z.string().nullable(),
  postings: z.array(z.strictObject({
  accounts_id: z.number(),
  accounts_dimensions_id: z.number().nullable(),
  type: z.enum(["D", "C"]).nullable(),
  amount: z.number(),
  base_amount: z.number().nullable(),
  cl_currencies_id: z.string().nullable(),
})).nullable(),
  postings_unavailable: z.literal(true).optional(),
  snapshot_mismatch: z.enum(["registered_since_listing", "deleted_since_listing", "reference_changed", "journal_id_changed"]).optional(),
  confirmation_blocked: z.literal(true).optional(),
  recorded_journal_id: z.number().optional(),
  history_guidance: z.string().optional(),
});

const TradeResultPoolSchema = z.strictObject({
  kind: z.enum(["sell_in", "buy_relief", "conversion_out"]),
  conversion_reference: z.string().nullable(),
  pool_usd: z.number(),
  pool_eur: z.number(),
  pool_ecb_eur: z.number().optional(),
  relief_eur: z.number().optional(),
  ecb: z.strictObject({
  rate: z.string(),
  rate_date: z.string(),
  requested_date: z.string(),
}).optional(),
  fx_rate_text: z.string().optional(),
});

const AccountTotalSchema = z.strictObject({
  accounts_id: z.number(),
  accounts_dimensions_id: z.number().optional(),
  debit: z.number(),
  credit: z.number(),
});

const PartialFlowTotalsSchema = z.strictObject({
  deposits: z.array(z.number()).optional(),
  withdrawals: z.array(z.number()).optional(),
  distributions: z.array(z.number()).optional(),
  conversion_legs: z.array(z.number()).optional(),
  cash_sweeps: z.array(z.number()).optional(),
  excluded_trades: z.array(z.number()).optional(),
  manual_review: z.array(z.number()).optional(),
});

const AllocationSchema = z.strictObject({
  reference: z.string(),
  quantity: z.string(),
  carrying_cents: z.number(),
});

const OrderCostBasisSchema = z.strictObject({
  reconciliation_id: z.string(),
  as_of: z.string(),
  method: z.enum(["fifo", "weighted_average"]),
  quantity: z.string(),
  carrying_cents: z.number(),
  allocations: z.array(AllocationSchema),
});

const MemberSchema = z.strictObject({
  reference: z.string(),
  date: z.string(),
  time: z.string(),
  tradeType: z.enum(["Buy", "Sell", "Conversion"]),
  ticker: z.string(),
  isin: z.string(),
  quantity: z.number(),
  ccy: z.string(),
  fee: z.number(),
  conversion_reference: z.string().optional(),
  postings: z.array(z.tuple([z.number(), z.number().nullable(), z.enum(["D", "C"]), z.number()])),
  cost_basis: OrderCostBasisSchema.optional(),
  pool: z.strictObject({
  usd_cents: z.number(),
  eur_cents: z.number(),
  source_digest: z.string(),
  valuation_sha256: z.string(),
  ecb: z.strictObject({
  rate: z.string(),
  date: z.string(),
}).optional(),
}).optional(),
});

const LyPostingSchema = z.strictObject({
  accounts_id: z.number(),
  accounts_dimensions_id: z.number().optional(),
  type: z.enum(["D", "C"]),
  amount: z.number(),
});

const CostBasisSummarySchema = z.strictObject({
  reconciliation_id: z.string(),
  as_of: z.string(),
  method: z.enum(["fifo", "weighted_average"]),
  through: z.string(),
  closing_lots: z.array(z.strictObject({
  isin: z.string(),
  reference: z.string(),
  acquired_on: z.string(),
  quantity: z.string(),
  carrying_cents: z.number(),
})),
  opening_sha256: z.string(),
  closing_sha256: z.string(),
  adjustment_id: z.string().optional(),
});

const MonthlyBuySchema = z.strictObject({
  date: z.string(),
  datetime: z.string(),
  reference: z.string(),
  ticker: z.string(),
  isin: z.string(),
  quantity: z.number(),
  price_per_share: z.number(),
  consideration_eur: z.number(),
  fee_eur: z.number(),
  cash_eur: z.number(),
  cost_basis_eur: z.number(),
});

const LightyearSuppressedWarningsSchema = z.strictObject({
  already_booked: z.number(),
  skipped_ticker: z.number(),
});

const UsdPoolOpeningDecisionSchema = z.strictObject({
  code: z.literal("usd_pool_checkpoint_missing"),
  title: z.literal("USD pool starting balance (one-time setup)"),
  rows_waiting: z.number(),
  earliest_waiting_date: z.string(),
  suggested_as_of: z.string().nullable(),
  suggested_as_of_rule: z.string(),
  blocked_after_suggested_as_of: z.strictObject({
  code: z.enum(["usd_pool_checkpoint_missing", "invalid_net_amount", "missing_rate", "invalid_rate", "contradictory_rate", "ambiguous_orientation", "ambiguous_rate", "invalid_conversion_pair", "conversion_amount_conflict", "conversion_tax_conflict", "conversion_fee_conflict", "trade_amount_conflict", "trade_fee_unresolved", "distribution_currency_missing", "distribution_amount_conflict", "invalid_date", "reference_conflict", "reference_missing", "reference_journal_conflict", "possible_existing_journal", "lightyear_other_source_day", "lightyear_conversion_claimed", "lightyear_mcp_unsupported", "reference_journal_date_mismatch", "legacy_check_incomplete", "portfolio_arithmetic_overflow", "portfolio_missing_position", "usd_pool_funded", "micro_sale_carrying_value", "pool_sell_gains_unmatched", "pool_sell_proceeds_conflict", "fx_revaluation_conflict", "ecb_rate_unavailable", "ecb_rate_not_final", "ecb_response_invalid", "fx_rate_unbound", "usd_pool_unavailable", "usd_pool_account_unknown", "usd_pool_target_mismatch", "usd_pool_chain_broken", "usd_pool_month_not_effective", "usd_pool_backdated_event", "usd_pool_uncertain_outcome", "usd_pool_event_mismatch", "usd_pool_event_unregistered", "usd_pool_prerequisite_unbooked", "usd_pool_unsupported_event", "usd_pool_sweep_booked", "usd_pool_insufficient", "usd_pool_prerequisite_failed", "usd_pool_validation_unavailable", "usd_pool_checkpoint_after_date", "usd_pool_statement_gap", "usd_pool_quantity_mismatch", "usd_pool_fund_price_not_stable", "usd_pool_opening_replay_unproven", "usd_pool_opening_exists", "usd_pool_before_opening", "usd_pool_pairing_ambiguous", "usd_pool_ambiguous_order", "usd_pool_row_unplaceable", "usd_pool_source_changed", "usd_pool_source_unbound"]),
  date: z.string(),
}).optional(),
  file_requirement: z.string(),
  meaning: z.string(),
  next_action: z.strictObject({
  tool: z.literal("book_lightyear_fx_revaluation"),
  args: z.strictObject({
  mode: z.literal("opening"),
  as_of: z.string().optional(),
  broker_account: z.number(),
  broker_dimension_id: z.number().optional(),
  dry_run: z.literal(true),
}),
}),
});

const LightyearTradesPayloadSchema = z.strictObject({
  blocked_journal_ids: z.array(z.number()).optional(),
  blocked_journals: z.array(z.strictObject({
  journal_id: z.number(),
  recorded_journal_id: z.number().optional(),
  confirmation_blocked: z.literal(true),
  reference: z.string().optional(),
  document_number: z.string().nullable().optional(),
  effective_date: z.string().optional(),
  approved_effective_date: z.string().optional(),
  postings: z.array(z.strictObject({
  accounts_id: z.number(),
  accounts_dimensions_id: z.number().nullable(),
  type: z.enum(["D", "C"]).nullable(),
  amount: z.number(),
  base_amount: z.number().nullable(),
  cl_currencies_id: z.string().nullable(),
})).nullable().optional(),
  title: z.string().nullable().optional(),
  postings_unavailable: z.literal(true).optional(),
  snapshot_mismatch: z.enum(["registered_since_listing", "deleted_since_listing", "reference_changed", "journal_id_changed"]).optional(),
  history_guidance: z.string().optional(),
})).optional(),
  unconfirmed_journal_ids: z.array(z.number()).optional(),
  pending_duplicate_journal_ids: z.array(z.number()).optional(),
  pending_duplicate_journals: z.array(LightyearPendingDuplicateJournalSchema).optional(),
  note: z.string().optional(),
  next_actions: z.array(z.strictObject({
  tool: z.literal("batch_confirm_journals"),
  args: z.strictObject({
  ids: z.array(z.number()),
  reason: z.string(),
}),
  why: z.string(),
})).optional(),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  total_trades: z.number(),
  new_entries: z.number(),
  created: z.number(),
  skipped: z.number(),
  duplicates_skipped: z.number(),
  duplicate_refs: z.array(z.strictObject({
  reference: z.string().optional() /* REQUIRED-BUT-UNDEFINED */,
  ticker: z.string(),
  date: z.string(),
})),
  results: z.array(z.object({
  pool: TradeResultPoolSchema.optional(),
  fx_result: z.strictObject({
  account: z.number(),
  amount: z.number(),
  kind: z.enum(["gain", "loss"]),
}).optional(),
}).catchall(z.unknown())),
  accounts: z.strictObject({
  investment: z.number(),
  broker: z.number(),
  gain: z.number(),
  loss: z.number(),
  fee: z.number(),
}),
  usd_pool_notes: z.array(z.string()).optional(),
  monthly_register: z.strictObject({
  note: z.string(),
  months: z.array(z.strictObject({
  events: z.array(z.strictObject({
  confirmation_blocked: z.literal(true).optional(),
  journal_id: z.number().optional(),
  result_index: z.number(),
  status: z.string(),
})),
  month: z.string(),
  planned_postings_eur: z.array(AccountTotalSchema),
  duplicate_indexes: z.array(z.number()),
  other_flows: PartialFlowTotalsSchema,
})),
  statement_sha256: z.string(),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]),
}).optional(),
  mixed_summary: z.strictObject({
  month: z.string(),
  complete_statement_confirmed: z.literal(true),
  balances_and_fees_reconciled: z.literal(true),
  reconciliation_id: z.string(),
  source: z.literal("lightyear_mcp").optional(),
  account_digest: z.string().optional(),
  lightyear_account: z.string(),
  statement_sha256: z.string(),
  document_number: z.string(),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]),
  rows: z.array(MemberSchema),
  separate_csv_records: z.array(z.number()),
  posting_columns: z.string(),
  postings: z.array(LyPostingSchema),
  journal_id: z.number().optional(),
}).optional(),
  cost_basis: CostBasisSummarySchema.optional(),
  method_change: z.strictObject({
    from: z.enum(["fifo", "weighted_average"]),
    to: z.enum(["fifo", "weighted_average"]),
    reason: z.string(),
    comparatives_considered: z.literal(true),
    as_of: z.string(),
    financial_year: z.strictObject({ from: z.string(), to: z.string(), source: z.string() }),
    other_lightyear_accounts: z.array(z.string()).optional(),
    owner_note: z.string(),
    status: z.enum(["recorded", "not_recorded"]).optional(),
  }).optional(),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).optional(),
  monthly_summary: z.strictObject({
  month: z.string(),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]),
  complete_statement_confirmed: z.literal(true),
  listed_equities_confirmed: z.literal(true),
  transition: z.strictObject({
  through: z.string(),
  reconciliation_id: z.string(),
  balances_and_fees_reconciled: z.literal(true),
}).optional(),
  prior_orders_sha256: z.string().optional(),
  lightyear_account: z.string(),
  statement_sha256: z.string(),
  document_number: z.string(),
  rows: z.array(MonthlyBuySchema),
  consideration_eur: z.number(),
  fee_eur: z.number(),
  cash_eur: z.number(),
  cost_basis_eur: z.number(),
  postings: z.array(LyPostingSchema),
  journal_id: z.number().optional(),
}).optional(),
  fee_policy: z.union([z.strictObject({
  trade_fee: z.literal("expensed"),
  fx_conversion_fee: z.literal("expensed"),
  account: z.number(),
  cost_basis: z.literal("fee_exclusive"),
}), z.strictObject({
  trade_fee: z.literal("capitalized"),
  fx_conversion_fee: z.enum(["expensed", "not_applicable"]),
  fx_fee_account: z.number().optional(),
  account: z.number(),
  cost_basis: z.literal("fee_inclusive"),
})]),
  warnings: z.array(z.string()).optional(),
  suppressed_warnings: LightyearSuppressedWarningsSchema.optional(),
  needs_decision: z.array(UsdPoolOpeningDecisionSchema).optional(),
  booking_frequency: JsonRecordSchema.optional(),
  mcp_held: z.array(JsonRecordSchema).optional(),
  plan_handle: z.string().optional(),
  execution_report: PlanExecutionReportSchema.optional(),
});

const LightyearDistributionsPayloadSchema = z.strictObject({
  blocked_journal_ids: z.array(z.number()).optional(),
  blocked_journals: z.array(z.strictObject({
  journal_id: z.number(),
  recorded_journal_id: z.number().optional(),
  confirmation_blocked: z.literal(true),
  reference: z.string().optional(),
  document_number: z.string().nullable().optional(),
  effective_date: z.string().optional(),
  approved_effective_date: z.string().optional(),
  postings: z.array(z.strictObject({
  accounts_id: z.number(),
  accounts_dimensions_id: z.number().nullable(),
  type: z.enum(["D", "C"]).nullable(),
  amount: z.number(),
  base_amount: z.number().nullable(),
  cl_currencies_id: z.string().nullable(),
})).nullable().optional(),
  title: z.string().nullable().optional(),
  postings_unavailable: z.literal(true).optional(),
  snapshot_mismatch: z.enum(["registered_since_listing", "deleted_since_listing", "reference_changed", "journal_id_changed"]).optional(),
  history_guidance: z.string().optional(),
})).optional(),
  unconfirmed_journal_ids: z.array(z.number()).optional(),
  pending_duplicate_journal_ids: z.array(z.number()).optional(),
  pending_duplicate_journals: z.array(LightyearPendingDuplicateJournalSchema).optional(),
  note: z.string().optional(),
  next_actions: z.array(z.strictObject({
  tool: z.literal("batch_confirm_journals"),
  args: z.strictObject({
  ids: z.array(z.number()),
  reason: z.string(),
}),
  why: z.string(),
})).optional(),
  mode: z.enum(["DRY_RUN", "EXECUTED"]),
  total_distributions: z.number(),
  bookable_distributions: z.number(),
  review_required: z.number(),
  new_entries: z.number(),
  duplicates_skipped: z.number(),
  results: z.array(JsonRecordSchema),
  warnings: z.array(z.string()).optional(),
  usd_pool_notes: z.array(z.string()).optional(),
  plan_handle: z.string().optional(),
  execution_report: PlanExecutionReportSchema.optional(),
});

export const camtImportFullPayloadSchema = CamtImportFullPayloadSchema;

export const processCamt053PayloadSchema = ProcessCamt053PayloadSchema;

export const wiseImportFullPayloadSchema = WiseImportFullPayloadSchema;

export const reconExactMatchPayloadSchema = ReconExactMatchPayloadSchema;

export const reconInterAccountPayloadSchema = ReconInterAccountPayloadSchema;

export const reconcileExactMatchWrapperSchema = ReconcileExactMatchWrapperSchema;

export const reconcileInterAccountWrapperSchema = ReconcileInterAccountWrapperSchema;

export const lightyearTradesPayloadSchema = LightyearTradesPayloadSchema;

export const lightyearDistributionsPayloadSchema = LightyearDistributionsPayloadSchema;

/** Sub-schemas the route narrowing (routes.ts) reuses for the concrete Lightyear rows. */
export const tradeResultPoolSchema = TradeResultPoolSchema;

export const orderCostBasisSchema = OrderCostBasisSchema;
