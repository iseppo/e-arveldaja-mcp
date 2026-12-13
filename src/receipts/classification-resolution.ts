import type { Client, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { reverseChargeSuggestion } from "../reverse-charge.js";
import {
  type ClassificationApplyMode,
  type TransactionClassificationCategory,
  type TransactionGroupClassification,
  suggestBookingInternal,
} from "../tools/receipt-extraction.js";
import { type SupplierResolution, resolveSupplierInternal } from "../tools/supplier-resolution.js";
import { findAutoBookingRule, hasConcreteAutoBookingRuleBookingTarget } from "../accounting-rules.js";
import type { ReceiptProcessingContext } from "../tools/receipt-inbox-types.js";
import { buildClassificationSuggestion } from "./classification-policy.js";
import type { ClassifiedTransactionSuggestion, TransactionGroup } from "./classification-types.js";

export async function resolveClassificationSuggestion(
  api: ApiContext,
  context: Pick<ReceiptProcessingContext, "purchaseInvoices" | "purchaseArticlesWithVat" | "accounts">,
  clients: Client[],
  group: TransactionGroup,
  classification: TransactionGroupClassification,
): Promise<{
  applyMode: ClassificationApplyMode;
  suggestion: ClassifiedTransactionSuggestion;
  /** Explicit VAT/liability fields of a saved rule that names no booking target. */
  ruleHints?: Pick<ClassifiedTransactionSuggestion, "vat_rate_dropdown" | "reversed_vat_id" | "liability_account_id">;
}> {
  const sample = group.transactions[0];
  const defaultSuggestion = buildClassificationSuggestion(
    context.purchaseArticlesWithVat,
    context.accounts,
    classification.category,
    group.normalized_counterparty,
  );
  if (!sample) {
    return { applyMode: classification.apply_mode, suggestion: defaultSuggestion };
  }

  // A saved rule that names the booking outranks supplier-invoice history.
  const autoBookingRule = findAutoBookingRule(group.normalized_counterparty, classification.category);
  if (autoBookingRule && (
    classification.category === "bank_fees" ||
    hasConcreteAutoBookingRuleBookingTarget(autoBookingRule)
  )) {
    return {
      applyMode: classification.apply_mode,
      suggestion: buildClassificationSuggestion(
        context.purchaseArticlesWithVat,
        context.accounts,
        classification.category,
        group.normalized_counterparty,
        { autoBookingRule },
      ),
    };
  }

  const supplierResolution = await resolveSupplierFromTransaction(api, clients, sample, false, classification.category);
  const supplierId = supplierResolution.client?.id;
  if (supplierId) {
    const bookingSuggestion = await suggestBookingInternal(
      api,
      context,
      supplierId,
      sample.description ?? group.display_counterparty,
    );
    if (bookingSuggestion?.source === "supplier_history") {
      const reverseId = bookingSuggestion.item.reversed_vat_id;
      let reverseNote: string | undefined;
      if (reverseId !== undefined && reverseId !== null) {
        const reverse = reverseChargeSuggestion(reverseId, supplierResolution.client);
        bookingSuggestion.item.reversed_vat_id = reverse.id;
        reverseNote = reverse.note;
      }
      const suggestion = buildClassificationSuggestion(
        context.purchaseArticlesWithVat, context.accounts, classification.category,
        group.normalized_counterparty, { bookingSuggestion },
      );
      if (reverseNote) suggestion.reason += ` ${reverseNote}`;
      // Astra D3: mixed fixed-asset / other history is shown for review.
      if (bookingSuggestion.history_conflict_note) {
        suggestion.reason += ` ${bookingSuggestion.history_conflict_note}`;
        return { applyMode: "review_only", suggestion };
      }
      return {
        applyMode: classification.apply_mode,
        suggestion,
      };
    }
  }

  if (
    classification.apply_mode === "purchase_invoice" &&
    classification.category !== "bank_fees"
  ) {
    const reviewSuggestion = buildClassificationSuggestion(
      context.purchaseArticlesWithVat,
      context.accounts,
      classification.category,
      group.normalized_counterparty,
      {
        manualReviewReason: autoBookingRule
          ? "A local rule exists, but it does not choose a stable expense article or account, so VAT and account treatment should still be reviewed manually."
          : "No confirmed supplier-history invoice or local rule was found, so VAT and account treatment should be reviewed manually.",
      },
    );
    // Thread VAT hint fields from the rule so reviewers still see the reverse-charge
    // hint even when the rule lacks a stable article/account booking target.
    const ruleHints: NonNullable<Awaited<ReturnType<typeof resolveClassificationSuggestion>>["ruleHints"]> = {};
    if (autoBookingRule) {
      if (autoBookingRule.vat_rate_dropdown !== undefined) ruleHints.vat_rate_dropdown = autoBookingRule.vat_rate_dropdown;
      if (autoBookingRule.reversed_vat_id !== undefined) ruleHints.reversed_vat_id = autoBookingRule.reversed_vat_id;
      if (autoBookingRule.liability_account_id !== undefined) ruleHints.liability_account_id = autoBookingRule.liability_account_id;
    }
    return {
      applyMode: "review_only",
      suggestion: { ...reviewSuggestion, ...ruleHints },
      ...(Object.keys(ruleHints).length > 0 ? { ruleHints } : {}),
    };
  }

  return { applyMode: classification.apply_mode, suggestion: defaultSuggestion };
}

export async function resolveSupplierFromTransaction(
  api: ApiContext,
  clients: Client[],
  transaction: Transaction,
  execute: boolean,
  classificationCategory?: TransactionClassificationCategory,
): Promise<SupplierResolution> {
  if (transaction.clients_id) {
    const existingClient = clients.find(client => client.id === transaction.clients_id && !client.is_deleted);
    if (existingClient) {
      return {
        found: true,
        created: false,
        match_type: "client_id",
        client: existingClient,
      };
    }
  }

  // Without any counterparty signal we would feed resolveSupplierInternal a
  // placeholder like "Transaction 123" and potentially create a bogus client.
  // Treat that as unresolved supplier instead.
  const supplierName = transaction.bank_account_name ?? transaction.description;
  const supplierIban = transaction.bank_account_no ?? undefined;
  if (!supplierName && !supplierIban) {
    return { found: false, created: false };
  }

  return resolveSupplierInternal(api, clients, {
    supplier_name: supplierName ?? "",
    supplier_iban: supplierIban,
  }, execute, {
    classification_category: classificationCategory,
  });
}
