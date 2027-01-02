export function readOnlyModeEnabled(): boolean {
  const value = process.env.EARVELDAJA_READ_ONLY?.trim().toLowerCase();
  if (value === "1" || value === "true") return true;
  if (!value || value === "0" || value === "false") return false;
  throw new Error("EARVELDAJA_READ_ONLY must be 1, true, 0, or false.");
}

// Opt in each tool separately: a read-only hint alone does not rule out local
// side effects or a preview that proposes workflow changes.
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "get_setup_instructions",
  "get_server_status",
  "list_connections",
  "list_accounts",
  "list_projects",
  "list_clients",
  "get_client",
  "list_purchase_invoices",
  "get_purchase_invoice",
  "list_sale_invoices",
  "get_sale_invoice",
  "list_journals",
  "get_journal",
  "list_transactions",
  "get_transaction",
  "search_accounting_records",
  "inspect_accounting_record",
  "find_missing_documents",
  "month_end_close_checklist",
  "run_accounting_report",
]);
