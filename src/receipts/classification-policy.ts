import type { Account, Client, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { englishName } from "../account-names.js";
import type { getPurchaseArticlesWithVat } from "../tools/purchase-vat-defaults.js";
import { sameCompanyIdentity } from "../company-name.js";
import { resolveAutoBookingRuleTargets, resolveMergedPurchaseAccountDimension } from "./rule-targets.js";
import { CATEGORY_KEYWORD_MAP, findAccountByKeywords, findPurchaseArticleByKeywords } from "./booking-keywords.js";
import {
  type BookingSuggestion,
  type InvoiceSummaryForMatching,
  type TransactionClassificationCategory,
  normalizeCounterpartyName,
  scoreTransactionToInvoice,
} from "../tools/receipt-extraction.js";
import { getInvoiceMatchEligibility, matchScore } from "../banking/reconciliation/match-score.js";
import { documentReferenceOnTransaction, invoiceNumbersNamedInText, labelledNumberOnInvoice, sameFullCounterpartyName } from "../banking/reconciliation/document-reference.js";
import { textCarriesReferenceToken } from "../journal-reference-scan.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE } from "../ledger-evidence/windows.js";
import { stripCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import type { AccountingAutoBookingRule } from "../accounting-rules.js";
import { DEFAULT_LIABILITY_ACCOUNT, EMTA_PREPAYMENT_ACCOUNT } from "../accounting-defaults.js";
import type {
  ClassifiedTransactionGroupResult,
  ClassifiedTransactionSuggestion,
  ExistingInvoiceMatch,
  PartialClassificationStatus,
  TransactionGroup,
} from "./classification-types.js";

const POSSIBLE_MATCH_THRESHOLD = 70;

export function invoiceClassificationStatus(status: unknown): PartialClassificationStatus {
  return status === "PROJECT" || status === "CONFIRMED" ? status : "UNKNOWN";
}

export function transactionClassificationStatus(
  transaction: Pick<Transaction, "status" | "is_deleted">,
): PartialClassificationStatus {
  if (transaction.is_deleted === true) return "UNKNOWN";
  return transaction.status === "PROJECT" ||
    transaction.status === "CONFIRMED" ||
    transaction.status === "VOID"
    ? transaction.status
    : "UNKNOWN";
}

export function shouldProcessExpenseAsPurchaseInvoice(classification: TransactionClassificationCategory): boolean {
  return classification === "saas_subscriptions" ||
    classification === "bank_fees" ||
    classification === "card_purchases";
}

export function buildOwnerCounterpartySet(clients: Client[]): Set<string> {
  const owners = clients.filter(client =>
    !client.is_deleted &&
    client.is_physical_entity &&
    (client.is_related_party || client.is_associate_company || client.is_parent_company_group)
  );
  return new Set(owners.map(client => normalizeCounterpartyName(client.name)).filter(Boolean));
}

export function groupTransactionsByCounterparty(transactions: Transaction[]): TransactionGroup[] {
  const groups = new Map<string, TransactionGroup>();

  for (const transaction of transactions) {
    const displayCounterparty = transaction.bank_account_name?.trim() ||
      transaction.description?.trim() ||
      "Unknown";
    const normalizedCounterparty = normalizeCounterpartyName(displayCounterparty) || `transaction-${transaction.id ?? displayCounterparty}`;
    // Keyed by counterparty AND direction: a supplier's refund must never share
    // a group (and so a classification / apply decision) with its charges.
    const groupKey = `${normalizedCounterparty}\u0000${bankTransactionDirection(transaction)}`;
    const group = groups.get(groupKey);
    if (group) {
      group.transactions.push(transaction);
    } else {
      groups.set(groupKey, {
        normalized_counterparty: normalizedCounterparty,
        display_counterparty: displayCounterparty,
        transactions: [transaction],
      });
    }
  }

  return [...groups.values()].sort((a, b) => a.display_counterparty.localeCompare(b.display_counterparty));
}

/** "number name" of a suggested account, in Estonian and, when it differs, in English. */
export function purchaseAccountNames(
  account: { id?: number; name_est?: string; name_eng?: string } | undefined,
): Pick<ClassifiedTransactionSuggestion, "purchase_account_name" | "purchase_account_name_eng"> {
  const { name_eng } = englishName(account);
  return {
    purchase_account_name: account ? `${account.id} ${account.name_est}` : undefined,
    ...(name_eng && { purchase_account_name_eng: `${account!.id} ${name_eng}` }),
  };
}

function buildSuggestionFromBookingHistory(bookingSuggestion: BookingSuggestion): ClassifiedTransactionSuggestion {
  return {
    purchase_article_id: bookingSuggestion.item.cl_purchase_articles_id,
    purchase_article_name: bookingSuggestion.suggested_purchase_article?.name,
    purchase_account_id: bookingSuggestion.item.purchase_accounts_id ?? bookingSuggestion.suggested_account?.id,
    ...purchaseAccountNames(bookingSuggestion.suggested_account),
    purchase_account_dimensions_id: bookingSuggestion.item.purchase_accounts_dimensions_id ?? undefined,
    liability_account_id: bookingSuggestion.suggested_liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
    vat_rate_dropdown: bookingSuggestion.item.vat_rate_dropdown ?? undefined,
    reversed_vat_id: bookingSuggestion.item.reversed_vat_id ?? undefined,
    source: bookingSuggestion.source,
    matched_invoice_id: bookingSuggestion.matched_invoice_id,
    matched_invoice_number: bookingSuggestion.matched_invoice_number,
    reason: bookingSuggestion.matched_invoice_number
      ? `Defaulted from confirmed supplier invoice ${bookingSuggestion.matched_invoice_number}.`
      : "Defaulted from the most recent confirmed supplier invoice.",
  };
}

function buildSuggestionFromRule(
  purchaseArticlesWithVat: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>,
  accounts: Account[],
  rule: AccountingAutoBookingRule,
  baseSuggestion?: ClassifiedTransactionSuggestion,
): ClassifiedTransactionSuggestion {
  const { article, account } = resolveAutoBookingRuleTargets(purchaseArticlesWithVat, accounts, rule);
  const purchaseArticleId = article?.id ?? rule.purchase_article_id ?? baseSuggestion?.purchase_article_id;
  const purchaseAccountId = account?.id ?? article?.accounts_id ?? rule.purchase_account_id ?? baseSuggestion?.purchase_account_id;
  const purchaseAccountDimensionsId = resolveMergedPurchaseAccountDimension(
    baseSuggestion?.purchase_account_dimensions_id,
    baseSuggestion?.purchase_account_id,
    purchaseAccountId,
    rule.purchase_account_dimensions_id,
  );

  return {
    purchase_article_id: purchaseArticleId,
    purchase_article_name: article?.name_est ?? article?.name_eng ?? baseSuggestion?.purchase_article_name,
    purchase_account_id: purchaseAccountId,
    ...(account ? purchaseAccountNames(account) : {
      purchase_account_name: baseSuggestion?.purchase_account_name,
      purchase_account_name_eng: baseSuggestion?.purchase_account_name_eng,
    }),
    purchase_account_dimensions_id: purchaseAccountDimensionsId,
    liability_account_id: rule.liability_account_id ?? baseSuggestion?.liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
    vat_rate_dropdown: rule.vat_rate_dropdown ?? baseSuggestion?.vat_rate_dropdown,
    reversed_vat_id: rule.reversed_vat_id ?? baseSuggestion?.reversed_vat_id,
    source: "local_rules",
    matched_invoice_id: baseSuggestion?.matched_invoice_id,
    matched_invoice_number: baseSuggestion?.matched_invoice_number,
    reason: rule.reason ?? baseSuggestion?.reason ?? "Defaulted from local accounting-rules.md counterparty rule.",
  };
}

/**
 * Resolve the EMTA prepayment account (ettemaksukonto) in a company's chart.
 * The exact id wins; otherwise we look for an account that specifically names
 * the prepayment account, but never a known non-asset account (liability/
 * equity/revenue/expense) and never a clearing/intermediate ("vahekonto")
 * account — so we never fall onto a customer/supplier prepayment or a
 * tax-liability/clearing account that merely contains the word "ettemaks".
 * Among the survivors an EMTA/tolliamet-named account is preferred over chart
 * order; a generic prepayment account is only accepted when it is the single
 * unambiguous candidate.
 */
function findEmtaPrepaymentAccount(accounts: Account[]): Account | undefined {
  const byId = accounts.find(candidate => candidate.id === EMTA_PREPAYMENT_ACCOUNT);
  if (byId) {
    return byId;
  }

  const candidates = accounts.filter(candidate => {
    if (candidate.is_fixed_asset) {
      return false;
    }
    const name = `${candidate.name_est ?? ""} ${candidate.name_eng ?? ""}`.toLowerCase();
    if (!/ettemaksukonto|prepayment account/.test(name)) {
      return false;
    }
    // Never a clearing / intermediate account.
    if (/vahekonto|clearing|suspense/.test(name)) {
      return false;
    }
    // Reject known non-asset account types; an empty/unknown type is allowed
    // through (it might be an asset whose type label is localised differently).
    const type = `${candidate.account_type_est ?? ""} ${candidate.account_type_eng ?? ""}`.toLowerCase();
    if (/kohustus|liabilit|omakapital|equity|tulu|revenue|income|kulu|expense/.test(type)) {
      return false;
    }
    return true;
  });

  const namesTaxAuthority = (account: Account) =>
    /emta|tolliamet|tax authority|etcb/.test(`${account.name_est ?? ""} ${account.name_eng ?? ""}`.toLowerCase());

  const emtaNamed = candidates.filter(namesTaxAuthority);
  if (emtaNamed.length > 0) {
    return emtaNamed[0];
  }
  // Only trust a generic prepayment account when there is exactly one.
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * Some transaction categories must always post to one specific GL account,
 * regardless of supplier history or saved auto-booking rules — otherwise a past
 * (mis-)booking or a saved rule for the same counterparty could silently
 * re-book the payment to the wrong account. A transfer to EMTA is the canonical
 * case: it tops up the EMTA prepayment account (ettemaksukonto, an asset) and
 * the tax-expense entries that draw it down are created by e-arveldaja from the
 * EMTA prepayment-account statement, so the payment must never be booked as a
 * tax expense or a purchase invoice. Returns undefined for categories that have
 * no fixed account.
 */
function buildForcedCategorySuggestion(
  category: TransactionClassificationCategory,
  accounts: Account[],
  manualReviewReason?: string,
): ClassifiedTransactionSuggestion | undefined {
  if (category !== "tax_payments") {
    return undefined;
  }

  const account = findEmtaPrepaymentAccount(accounts);
  const reasonParts = [
    "Transfer to EMTA — book to the EMTA prepayment account (ettemaksukonto). " +
      "The tax-expense entries that draw it down are created separately in e-arveldaja " +
      "from the EMTA prepayment-account statement (Reports → MTA prepayment account entries; Estonian: Aruandlus → EMTA ettemaksukonto kanded). " +
      "Do not create a purchase invoice for this payment.",
  ];
  if (!account) {
    reasonParts.push(
      `Could not locate the EMTA prepayment account (expected id ${EMTA_PREPAYMENT_ACCOUNT}) in this company's chart — set the contra account manually.`,
    );
  }
  if (manualReviewReason) {
    reasonParts.push(manualReviewReason);
  }

  return {
    purchase_article_id: undefined,
    purchase_article_name: undefined,
    purchase_account_id: account?.id,
    ...purchaseAccountNames(account),
    liability_account_id: DEFAULT_LIABILITY_ACCOUNT,
    source: "category_default",
    reason: reasonParts.join(" "),
  };
}

export function buildClassificationSuggestion(
  purchaseArticlesWithVat: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>,
  accounts: Account[],
  category: TransactionClassificationCategory,
  normalizedCounterparty: string,
  options?: {
    bookingSuggestion?: BookingSuggestion;
    autoBookingRule?: AccountingAutoBookingRule;
    manualReviewReason?: string;
  },
): ClassifiedTransactionSuggestion {
  // Statutory fixed-account categories (e.g. EMTA tax payments) take precedence
  // over supplier history AND saved auto-booking rules.
  const forced = buildForcedCategorySuggestion(category, accounts, options?.manualReviewReason);
  if (forced) {
    return forced;
  }

  if (options?.bookingSuggestion?.source === "supplier_history") {
    return buildSuggestionFromBookingHistory(options.bookingSuggestion);
  }

  let articleKeywords = ["muu", "other", "general"];
  let accountKeywords = ["muu", "general", "kulud"];
  let reason = "Fallback booking suggestion from generic expense keywords.";

  if (category === "saas_subscriptions") {
    const saasEntry = CATEGORY_KEYWORD_MAP.find(entry => entry.category === "saas_subscriptions")!;
    articleKeywords = saasEntry.classificationArticleKeywords ?? saasEntry.articleKeywords;
    accountKeywords = saasEntry.classificationAccountKeywords ?? saasEntry.accountKeywords;
    reason = "Recurring similar payments to the same counterparty suggest a subscription or SaaS vendor.";
  } else if (category === "bank_fees") {
    const bankEntry = CATEGORY_KEYWORD_MAP.find(entry => entry.category === "bank_fees")!;
    articleKeywords = bankEntry.classificationArticleKeywords ?? bankEntry.articleKeywords;
    accountKeywords = bankEntry.classificationAccountKeywords ?? bankEntry.accountKeywords;
    reason = "Counterparty and description patterns match bank service fees.";
  } else if (category === "salary_payroll") {
    articleKeywords = ["salary", "palk", "payroll"];
    accountKeywords = ["salary", "palk", "payroll"];
    reason = "Recurring transfers to a person-like counterparty look like payroll.";
  } else if (category === "owner_transfers") {
    articleKeywords = ["owner", "laen", "shareholder"];
    accountKeywords = ["owner", "shareholder", "loan", "laen"];
    reason = "Counterparty matches a known owner or related physical person.";
  } else if (category === "card_purchases") {
    if (/(bolt|uber)/i.test(normalizedCounterparty)) {
      const transportEntry = CATEGORY_KEYWORD_MAP.find(entry => entry.pattern.test("bolt"))!;
      articleKeywords = transportEntry.classificationArticleKeywords ?? transportEntry.articleKeywords;
      accountKeywords = transportEntry.classificationAccountKeywords ?? transportEntry.accountKeywords;
      reason = "Bolt/Uber patterns usually map to travel or transport expenses.";
    } else if (/(wolt)/i.test(normalizedCounterparty)) {
      const foodEntry = CATEGORY_KEYWORD_MAP.find(entry => entry.pattern.test("wolt"))!;
      articleKeywords = foodEntry.classificationArticleKeywords ?? foodEntry.articleKeywords;
      accountKeywords = foodEntry.classificationAccountKeywords ?? foodEntry.accountKeywords;
      reason = "Wolt-like payments usually map to food or representation expenses.";
    } else {
      const officeEntry = CATEGORY_KEYWORD_MAP.find(entry => entry.category === "unknown" && entry.pattern.test("office"))!;
      articleKeywords = officeEntry.classificationArticleKeywords ?? ["office", ...officeEntry.articleKeywords, "general", "muu"];
      accountKeywords = officeEntry.classificationAccountKeywords ?? ["office", ...officeEntry.accountKeywords, "general", "muu"];
      reason = "Card purchase with no invoice match; suggested booking uses broad operating expense defaults.";
    }
  } else if (category === "revenue_without_invoice") {
    articleKeywords = ["sale", "revenue", "income"];
    accountKeywords = ["sale", "revenue", "income"];
    reason = "Incoming payment without a sale invoice needs manual sales-side follow-up.";
  }

  const article = findPurchaseArticleByKeywords(purchaseArticlesWithVat, articleKeywords)
    ?? findPurchaseArticleByKeywords(purchaseArticlesWithVat, ["muu", "other", "general"]);
  const account = article?.accounts_id
    ? accounts.find(candidate => candidate.id === article.accounts_id)
    : findAccountByKeywords(accounts, accountKeywords);

  const defaultSuggestion: ClassifiedTransactionSuggestion = {
    purchase_article_id: article?.id,
    purchase_article_name: article?.name_est ?? article?.name_eng,
    purchase_account_id: account?.id ?? article?.accounts_id,
    ...purchaseAccountNames(account),
    liability_account_id: DEFAULT_LIABILITY_ACCOUNT,
    source: article ? "keyword_match" : "fallback",
    reason: options?.manualReviewReason ? `${reason} ${options.manualReviewReason}` : reason,
  };

  if (options?.autoBookingRule) {
    return buildSuggestionFromRule(purchaseArticlesWithVat, accounts, options.autoBookingRule, defaultSuggestion);
  }

  return defaultSuggestion;
}

/**
 * `clients` is the client list the caller read: the EV4 M1 exit (another company's invoice
 * carrying the named number) is taken only when both client records are in it and share
 * no name, IBAN, registry code or VAT number. Without it the veto always holds.
 */
export function findExistingInvoiceMatch(
  tx: Transaction, openSales: SaleInvoice[], openPurchases: PurchaseInvoice[], clients?: readonly Client[],
): ExistingInvoiceMatch | undefined {
  if (tx.type !== "D" && tx.type !== "C") return undefined;
  const { allowSaleInvoices, allowPurchaseInvoices } = getInvoiceMatchEligibility(tx);
  const identity = (invoice_type: ExistingInvoiceMatch["invoice_type"], invoice: { id?: number; number?: string | null }) => ({
    invoice_type,
    ...(invoice.id !== undefined ? { invoice_id: invoice.id } : {}),
    ...(invoice.number ? { invoice_number: invoice.number } : {}),
  });

  // Deleted or voided invoices on the list are NOT filtered out (owner decision after Astra
  // EV5B B1): a deleted invoice carrying the same number often means the invoice was entered
  // again under another client record, so it holds the payment for reconciliation.

  const namedNumbers = invoiceNumbersNamedInText(tx.description);

  if (allowSaleInvoices) {
    for (const invoice of openSales) {
      const { confidence, reasons } = scoreTransactionToInvoice(tx, invoice);
      if (confidence >= POSSIBLE_MATCH_THRESHOLD) {
        return { ...identity("sale_invoice", invoice), matched_by: "match_score", match_reasons: reasons };
      }
    }
    // Independent of the score (Astra high A2): a payment naming an open sale is never booked
    // elsewhere (a history distribution), whatever its amount, unless the sale clearly belongs
    // to another company. The owner settles it on the sale (partial payment) or reviews it.
    for (const invoice of openSales) {
      const reference = documentReferenceOnTransaction(tx.description, { number: invoice.number ?? "", notes: invoice.notes })
        ?? labelledNumberOnInvoice(namedNumbers, tx, invoice);
      if (reference !== undefined && !clearlyDistinctSupplier(tx, invoice, clients)) {
        const exact = matchScore(tx, invoice, tx.amount).reasons.includes("exact_amount");
        return { ...identity("sale_invoice", invoice), matched_by: exact ? "document_reference" : "document_reference_amount_conflict", matched_reference: reference };
      }
    }
    for (const invoice of openSales) {
      const reasons = openInvoiceNearAmountReasons(tx, invoice, clients);
      if (reasons) return { ...identity("sale_invoice", invoice), matched_by: OPEN_INVOICE_NEAR_AMOUNT, match_reasons: reasons };
    }
  }

  if (allowPurchaseInvoices) {
    for (const invoice of openPurchases) {
      const { confidence, reasons } = scoreTransactionToInvoice(tx, invoice);
      if (confidence >= POSSIBLE_MATCH_THRESHOLD) {
        return { ...identity("purchase_invoice", invoice), matched_by: "match_score", match_reasons: reasons };
      }
      if (mayPayPartialResidual(tx, invoice)) return { ...identity("purchase_invoice", invoice), matched_by: "partial_payment_residual" };
      // Reconcile's document-reference candidate: exact amount plus the
      // invoice's number or order/cart reference in the bank description.
      // A labelled short number needs same-client evidence in both paths.
      const reference = documentReferenceOnTransaction(tx.description, invoice) ?? labelledNumberOnInvoice(namedNumbers, tx, invoice);
      if (reference !== undefined) {
        if (matchScore(tx, invoice, tx.amount).reasons.includes("exact_amount")) {
          return { ...identity("purchase_invoice", invoice), matched_by: "document_reference", matched_reference: reference };
        }
        // Veto independent of the score (Astra EV3 P1): a payment naming an open invoice with
        // another amount is never booked as a new purchase. Reconcile/review decides it.
        // Not when the invoice clearly belongs to another company (Astra EV4 M1): a shared
        // number with another amount, another client ID and no common IBAN or name is no
        // evidence. Two client records of one supplier keep the veto (Astra EV5 B1).
        if (!clearlyDistinctSupplier(tx, invoice, clients)) {
          return { ...identity("purchase_invoice", invoice), matched_by: "document_reference_amount_conflict", matched_reference: reference };
        }
      }
    }
    // Hold independent of the score (Astra EV4 B1): an open invoice of the same
    // supplier that this payment plausibly pays is never booked a second time.
    for (const invoice of openPurchases) {
      if (!samePurchaseSupplier(tx, invoice)) continue;
      const reasons = plausibleOpenInvoiceReasons(tx, invoice);
      if (reasons.length > 0) {
        // Still a hold (a payer can type the wrong reference); the note shows the owner the conflict.
        if (paymentReferencesConflict(tx, invoice)) reasons.push(PAYMENT_REFERENCE_DIFFERS);
        return { ...identity("purchase_invoice", invoice), matched_by: SAME_SUPPLIER_OPEN_INVOICE, match_reasons: reasons };
      }
    }
    for (const invoice of openPurchases) {
      const reasons = openInvoiceNearAmountReasons(tx, invoice, clients);
      if (reasons) return { ...identity("purchase_invoice", invoice), matched_by: OPEN_INVOICE_NEAR_AMOUNT, match_reasons: reasons };
    }
  }

  return undefined;
}

/** matched_by: an open invoice within the same-amount tolerance that the payment names or whose supplier/customer is the payment's. */
export const OPEN_INVOICE_NEAR_AMOUNT = "open_invoice_near_amount";

/** The fields of an open sale or purchase invoice the alternative-booking veto reads. */
type OpenInvoiceEvidence = InvoiceSummaryForMatching & { bank_account_no?: string | null };

/**
 * Why an open invoice blocks booking `tx` as anything else (a new purchase, a history
 * distribution), or undefined. Score-independent (Astra high A1–A3, A2): linking stays exact,
 * this veto is tolerant. Holds when
 * - the amount is within the purchase same-amount tolerance (EUR 0.02) on the nominal amount
 *   in one currency, or on the EUR base (`base_amount` / `base_gross_price`, a EUR amount is
 *   its own base), and
 * - the payment names the invoice (its number in the visible text or `ref_number`, a labelled
 *   short number, an equal payment reference) or the same supplier/customer stands behind both
 *   (client ID, IBAN, full or legal name, registry code or VAT number, also across two client
 *   records) and the dates are within the match score's 10-day window, and
 * - the invoice is not clearly another company's (the EV4 M1 exit).
 * Deleted invoices on the list count (EV5B). Hold evidence only, never a positive match.
 */
function openInvoiceNearAmountReasons(tx: Transaction, invoice: OpenInvoiceEvidence, clients: readonly Client[] | undefined): string[] | undefined {
  const toleranceCents = Math.round(PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE * 100);
  const txCurrency = (tx.cl_currencies_id ?? "EUR").trim().toUpperCase();
  const invoiceCurrency = (invoice.cl_currencies_id ?? "EUR").trim().toUpperCase();
  const amount = Math.abs(tx.amount);
  const txBase = tx.base_amount ?? (txCurrency === "EUR" ? tx.amount : undefined);
  const invoiceBase = invoice.base_gross_price ?? (invoiceCurrency === "EUR" ? invoice.gross_price : undefined);
  const amountReason =
    txCurrency === invoiceCurrency && typeof invoice.gross_price === "number" && readAmountsWithinCents(amount, invoice.gross_price, toleranceCents)
      ? "near_amount"
      : typeof txBase === "number" && typeof invoiceBase === "number" && readAmountsWithinCents(Math.abs(txBase), invoiceBase, toleranceCents)
        ? "near_base_amount"
        : undefined;
  if (amountReason === undefined || clearlyDistinctSupplier(tx, invoice, clients)) return undefined;
  const named = documentEvidenceReasons(tx, invoice);
  if (named.length > 0) return [amountReason, ...named];
  if (!sameCounterpartyEvidence(tx, invoice, clients)) return undefined;
  const { reasons } = scoreTransactionToInvoice(tx, invoice);
  const dated = Boolean(tx.date && invoice.create_date);
  if (dated && !reasons.includes("date_within_3_days") && !reasons.includes("date_within_10_days")) return undefined;
  return [amountReason, "same_counterparty"];
}

/** matched_by: a same-supplier open purchase invoice the payment plausibly pays (amount, number or bank reference). */
export const SAME_SUPPLIER_OPEN_INVOICE = "same_supplier_open_invoice";
/** match_reasons note on a same-supplier hold: the payment's and the invoice's payment references differ. */
export const PAYMENT_REFERENCE_DIFFERS = "payment_reference_differs";

function differentClientIds(tx: Transaction, invoice: { clients_id?: number | null }): boolean {
  return tx.clients_id != null && invoice.clients_id != null && tx.clients_id !== invoice.clients_id;
}

const ibanKey = (value: string | null | undefined) => (value ?? "").replace(/\s/g, "").toUpperCase();

const sameNonEmpty = (a: string | null | undefined, b: string | null | undefined, key: (value: string | null | undefined) => string) =>
  key(a) !== "" && key(a) === key(b);

/**
 * Another company beyond doubt: both client IDs set and different, both client records
 * found in `clients`, and no supplier evidence ties them: no common IBAN (bank row, invoice
 * or either record), not the same full or legal name (bank row vs invoice, or the two
 * records), no equal registry code or VAT number. One supplier entered as two client
 * records is not distinct; a missing list or record keeps the veto.
 */
function clearlyDistinctSupplier(tx: Transaction, invoice: OpenInvoiceEvidence, clients: readonly Client[] | undefined): boolean {
  if (!differentClientIds(tx, invoice) || clients === undefined) return false;
  const txClient = clients.find(client => client.id === tx.clients_id);
  const invoiceClient = clients.find(client => client.id === invoice.clients_id);
  if (!txClient || !invoiceClient) return false;
  return !sameCounterpartyEvidence(tx, invoice, clients);
}

/**
 * Positive evidence that one supplier/customer stands behind the payment and the invoice:
 * equal client IDs, a common IBAN (bank row, invoice or either client record), the same full
 * or legal name (bank row vs invoice, or across the records), equal registry code or VAT number.
 */
function sameCounterpartyEvidence(tx: Transaction, invoice: OpenInvoiceEvidence, clients: readonly Client[] | undefined): boolean {
  if (tx.clients_id != null && tx.clients_id === invoice.clients_id) return true;
  const txClient = tx.clients_id != null ? clients?.find(client => client.id === tx.clients_id) : undefined;
  const invoiceClient = invoice.clients_id != null ? clients?.find(client => client.id === invoice.clients_id) : undefined;
  const txIbans = [tx.bank_account_no, txClient?.bank_account_no];
  const invoiceIbans = [invoice.bank_account_no, invoiceClient?.bank_account_no];
  if (txIbans.some(a => invoiceIbans.some(b => sameNonEmpty(a, b, ibanKey)))) return true;
  const txNames = [tx.bank_account_name, txClient?.name];
  const invoiceNames = [invoice.client_name, invoiceClient?.name];
  if (txNames.some(a => invoiceNames.some(b => sameFullCounterpartyName(a, b)))) return true;
  if (txClient && invoiceClient && sameNonEmpty(txClient.code, invoiceClient.code, referenceKey)) return true;
  return txClient !== undefined && invoiceClient !== undefined && sameNonEmpty(txClient.invoice_vat_no, invoiceClient.invoice_vat_no, referenceKey);
}

const referenceKey = (value: string | null | undefined) => (value ?? "").replace(/\s/g, "").toUpperCase();

const PAYMENT_REFERENCE_RE = /^\d{2,20}$/u;

/** Both sides carry a numeric payment reference (viitenumber) and they differ. The bank's own reference never counts. */
function paymentReferencesConflict(tx: Transaction, invoice: PurchaseInvoice): boolean {
  const txRef = referenceKey(tx.ref_number);
  const invoiceRef = referenceKey(invoice.bank_ref_number);
  return PAYMENT_REFERENCE_RE.test(txRef) && PAYMENT_REFERENCE_RE.test(invoiceRef) && txRef !== invoiceRef;
}

/**
 * Why `invoice` may be what `tx` pays: an amount in the close band (under 1.00, any
 * sub-cent difference included), its number as a token of the visible payment text
 * or the payment reference (brackets and short numbers included), or equal bank
 * references. Hold evidence only, never a positive match.
 */
function plausibleOpenInvoiceReasons(tx: Transaction, invoice: PurchaseInvoice): string[] {
  const reasons: string[] = [];
  const txCurrency = (tx.cl_currencies_id ?? "EUR").trim().toUpperCase();
  const invoiceCurrency = (invoice.cl_currencies_id ?? "EUR").trim().toUpperCase();
  if (txCurrency === invoiceCurrency && typeof invoice.gross_price === "number" &&
    readAmountsWithinCents(Math.abs(tx.amount), invoice.gross_price, 100)) reasons.push("close_amount");
  return [...reasons, ...documentEvidenceReasons(tx, invoice)];
}

/** The payment names the invoice: its number as a token of the visible text or `ref_number`, or equal payment references. */
function documentEvidenceReasons(tx: Transaction, invoice: OpenInvoiceEvidence): string[] {
  const reasons: string[] = [];
  const visibleText = stripCamtDescriptionMetadata(tx.description ?? undefined);
  if (textCarriesReferenceToken(visibleText, invoice.number) || textCarriesReferenceToken(tx.ref_number, invoice.number)) {
    reasons.push("invoice_number_in_payment_text");
  }
  const txRef = referenceKey(tx.ref_number ?? tx.bank_ref_number);
  if (txRef !== "" && txRef === referenceKey(invoice.bank_ref_number)) reasons.push("reference_number");
  return reasons;
}

/**
 * The same supplier: equal client IDs or IBANs; with no identifier pointing
 * elsewhere, the same legal person by name ("ABC OÜ" paid from another
 * client/IBAN is not "ABC Ehitus OÜ").
 */
function samePurchaseSupplier(tx: Transaction, invoice: PurchaseInvoice): boolean {
  if (tx.clients_id && invoice.clients_id && tx.clients_id === invoice.clients_id) return true;
  const txIban = ibanKey(tx.bank_account_no);
  const invoiceIban = ibanKey(invoice.bank_account_no);
  if (txIban && txIban === invoiceIban) return true;
  if (tx.clients_id && invoice.clients_id) return false;
  if (txIban && invoiceIban) return false;
  return sameCompanyIdentity(tx.bank_account_name, invoice.client_name);
}

export function existingInvoiceMatch(tx: Transaction, openSales: SaleInvoice[], openPurchases: PurchaseInvoice[], clients?: readonly Client[]): boolean {
  return findExistingInvoiceMatch(tx, openSales, openPurchases, clients) !== undefined;
}

/**
 * True when `tx` may be a residual payment on the same supplier's PARTIALLY_PAID
 * invoice. The list data carries no remaining balance, so any smaller
 * same-currency payment to that supplier counts — booking it as a new expense
 * invoice would double the expense while the original payable stays open.
 */
function mayPayPartialResidual(tx: Transaction, invoice: PurchaseInvoice): boolean {
  if (invoice.payment_status !== "PARTIALLY_PAID") return false;
  const txCurrency = (tx.cl_currencies_id ?? "EUR").trim().toUpperCase();
  const invoiceCurrency = (invoice.cl_currencies_id ?? "EUR").trim().toUpperCase();
  if (txCurrency !== invoiceCurrency) return false;
  if (!(Math.abs(tx.amount) < (invoice.gross_price ?? 0))) return false;
  return samePurchaseSupplier(tx, invoice);
}

function validateClassificationGroup(item: unknown, index: number): void {
  if (!item || typeof item !== "object") {
    throw new Error(`classifications_json[${index}] must be an object`);
  }
  const obj = item as Record<string, unknown>;
  if (typeof obj.category !== "string") {
    throw new Error(`classifications_json[${index}] missing required field "category"`);
  }
  if (!Array.isArray(obj.transactions)) {
    throw new Error(`classifications_json[${index}] missing required field "transactions" (array)`);
  }
}

export function extractClassificationGroups(payload: unknown): ClassifiedTransactionGroupResult[] {
  let groups: unknown[];
  if (Array.isArray(payload)) {
    groups = payload;
  } else if (payload && typeof payload === "object" && "groups" in payload && Array.isArray((payload as { groups?: unknown[] }).groups)) {
    groups = (payload as { groups: unknown[] }).groups;
  } else {
    throw new Error("classifications_json must be a JSON array of groups or an object with a groups array");
  }
  for (let i = 0; i < groups.length; i++) {
    validateClassificationGroup(groups[i], i);
  }
  return groups as ClassifiedTransactionGroupResult[];
}
