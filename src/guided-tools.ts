/** Ordered base profile. The sales façade also has a guided catalog audience
 * but is only exposed on the guided-sales variant of the two guided profiles. */
export const GUIDED_TOOL_NAMES = Object.freeze([
  "recommend_workflow", "accounting_inbox", "continue_accounting_workflow", "receipt_batch",
  "process_accounting_document", "process_bank_input", "reconcile_bank_transactions",
  "classify_bank_transactions", "cleanup_camt_possible_duplicate", "save_auto_booking_rule",
  "run_accounting_report", "search_accounting_records", "inspect_accounting_record",
  "list_connections", "switch_connection", "get_setup_instructions",
  "get_execution_plan_page", "get_operation_result_page", "get_session_log",
]);

export const GUIDED_SALES_TOOL_NAMES = Object.freeze([...GUIDED_TOOL_NAMES, "manage_sale_invoice"]);
