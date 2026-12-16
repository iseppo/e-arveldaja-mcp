import type { Transaction } from "../types/api.js";
import type { ClassificationApplyMode, TransactionClassificationCategory } from "../tools/receipt-extraction.js";
import type { ReviewGuidance } from "../estonian-accounting-guidance.js";
import type { CounterpartyHistoryResult, CounterpartyHistorySuggestion } from "../receipts/counterparty-booking-history.js";

export interface TransactionGroup {
  normalized_counterparty: string;
  display_counterparty: string;
  transactions: Transaction[];
}

export interface ClassifiedTransactionSuggestion {
  purchase_article_id?: number;
  purchase_article_name?: string;
  purchase_account_id?: number;
  purchase_account_name?: string;
  purchase_account_dimensions_id?: number;
  liability_account_id?: number;
  vat_rate_dropdown?: string;
  reversed_vat_id?: number;
  source?: "supplier_history" | "keyword_match" | "fallback" | "local_rules" | "category_default" | "transaction_history";
  matched_invoice_id?: number;
  matched_invoice_number?: string;
  reason: string;
  /** source "transaction_history": the counterparty's newest unbroken run of one booking (review-only). */
  transaction_history?: CounterpartyHistorySuggestion;
  /** source "transaction_history": the confirm_transaction distribution the history points at. */
  suggested_distribution?: { related_table: "accounts"; related_id: number; related_sub_id?: number };
  /** Accountless review evidence: earlier direct bank bookings that establish no stable treatment. */
  counterparty_history?: CounterpartyHistoryResult;
}

export interface ClassifiedTransactionGroupResult {
  category: TransactionClassificationCategory;
  apply_mode: ClassificationApplyMode;
  normalized_counterparty: string;
  display_counterparty: string;
  recurring: boolean;
  similar_amounts: boolean;
  total_amount: number;
  suggested_booking: ClassifiedTransactionSuggestion;
  reasons: string[];
  review_guidance?: ReviewGuidance;
  /** An unreadable saved-rule file could decide this group (it is review-only until fixed). */
  rules_error?: string;
  transactions: Array<{
    id?: number;
    type: string;
    amount: number;
    date: string;
    description?: string | null;
    bank_account_name?: string | null;
    bank_subtype?: string | null;
    accounts_dimensions_id: number;
    clients_id?: number | null;
  }>;
}

export type PartialClassificationStatus = "PROJECT" | "CONFIRMED" | "VOID" | "UNKNOWN";

export interface PartialClassificationMutation {
  changed_fields?: readonly string[];
  bank_partial?: import("../tools/receipt-inbox-types.js").ReceiptBankPartial;
  category: "mutation_indeterminate" | "mutation_failed";
  mutation_may_have_occurred: true;
  failed_stage:
    | "transaction_drift"
    | "transaction_reread"
    | "invoice_invalidation"
    | "invoice_confirmation"
    | "transaction_confirmation";
  created_invoice_id: number;
  created_invoice_status: PartialClassificationStatus;
  attempted_transaction_id: number;
  transaction_status: PartialClassificationStatus;
  next_action: string;
}

/** Why a row was kept out of classification: the open invoice it may pay. */
export interface ExistingInvoiceMatch {
  invoice_type: "sale_invoice" | "purchase_invoice";
  invoice_id?: number;
  /** Import-origin text (the invoice number may come from a PDF): wrap at output. */
  invoice_number?: string;
  matched_by: "match_score" | "partial_payment_residual" | "document_reference" | "document_reference_amount_conflict" | "same_supplier_open_invoice" | "open_invoice_near_amount";
  /** match_score: the scorer's reason codes; same_supplier_open_invoice / open_invoice_near_amount: why the invoice may be the one paid. */
  match_reasons?: string[];
  /** document_reference / document_reference_amount_conflict: the invoice number or order/cart reference found in the description (import-origin). */
  matched_reference?: string;
}
