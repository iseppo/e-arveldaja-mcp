import type { Account } from "../types/api.js";
import type { BookingSuggestion, TransactionClassificationCategory } from "../tools/receipt-extraction.js";

export const CATEGORY_KEYWORD_MAP: Array<{
  category: TransactionClassificationCategory;
  pattern: RegExp;
  receiptAutoBookingPattern?: RegExp;
  articleKeywords: string[];
  accountKeywords: string[];
  classificationArticleKeywords?: string[];
  classificationAccountKeywords?: string[];
}> = [
  {
    category: "bank_fees",
    pattern: /(bank|pank|fee|teenustasu|commission|service charge|haldustasu)/i,
    receiptAutoBookingPattern: /(bank|pank|fee|teenustasu|commission|service charge|haldustasu)/i,
    articleKeywords: ["bank", "teenus", "fee"],
    accountKeywords: ["bank", "teenus", "fee"],
    classificationArticleKeywords: ["bank", "fee", "teenus"],
    classificationAccountKeywords: ["bank", "fee", "teenus"],
  },
  {
    category: "saas_subscriptions",
    pattern: /(software|subscription|hosting|cloud|openai|chatgpt|anthropic|claude|cursor|google|zoom|slack|github|microsoft|internet|sideteenus|api\b|credits)/i,
    receiptAutoBookingPattern: /(software|subscription|hosting|cloud|openai|google|zoom|slack|github|microsoft|internet|sideteenus)/i,
    articleKeywords: ["tarkvara", "software", "internet", "side", "subscription", "sideteenus", "internetikulu"],
    accountKeywords: ["tarkvara", "software", "subscription", "internet", "sideteenus"],
    classificationArticleKeywords: ["software", "subscription", "internet", "sideteenus"],
    classificationAccountKeywords: ["software", "subscription", "internet", "sideteenus"],
  },
  {
    category: "card_purchases",
    pattern: /(bolt|uber|taxi|parking|transport)/i,
    receiptAutoBookingPattern: /(bolt|uber|taxi|parking|transport)/i,
    articleKeywords: ["transport", "sõidu", "auto"],
    accountKeywords: ["transport", "sõidu", "auto"],
    classificationArticleKeywords: ["transport", "sõidu", "auto"],
    classificationAccountKeywords: ["transport", "sõidu", "auto"],
  },
  {
    category: "card_purchases",
    pattern: /(wolt|restaurant|cafe|toit|food)/i,
    receiptAutoBookingPattern: /(wolt|restaurant|cafe|food|toit)/i,
    articleKeywords: ["toit", "food", "representation", "esindus"],
    accountKeywords: ["representation", "esindus", "food", "toit"],
    classificationArticleKeywords: ["food", "toit", "representation", "esindus"],
    classificationAccountKeywords: ["food", "toit", "representation", "esindus"],
  },
  {
    category: "tax_payments",
    pattern: /(tax|emta|maks)/i,
    receiptAutoBookingPattern: /(tax|emta|maks)/i,
    articleKeywords: ["maks", "tax"],
    accountKeywords: ["maks", "tax"],
  },
  {
    category: "unknown",
    pattern: /(office|kontor|stationery|admin)/i,
    articleKeywords: ["kontor", "office", "admin"],
    accountKeywords: ["kontor", "office", "admin"],
    classificationArticleKeywords: ["office", "kontor", "general", "muu"],
    classificationAccountKeywords: ["office", "kontor", "general", "muu"],
  },
];

/**
 * Prefix-at-word-boundary keyword match. The keyword has to start at the
 * beginning of a word (string start or any non-letter/non-digit), but may
 * be followed by additional letters — Estonian inflects nouns heavily and
 * a fixed keyword like `muu` should still match `muud` / `muude`.
 *
 * Why not plain `String.prototype.includes`? The canonical bug was the
 * 2-letter keyword `"it"` catching the substring inside `"Ehitised"`
 * (Buildings), miscoding OpenAI/ChatGPT receipts as fixed-asset
 * acquisitions (issue #17). Requiring a word boundary at the start kills
 * that without sacrificing Estonian suffix flexibility.
 *
 * Boundary characters use Unicode `\p{L}\p{N}` so Estonian non-ASCII
 * letters (õ, ä, ö, ü, š, ž) act as part of a word.
 */
function matchesKeywordWithBoundary(text: string, keyword: string): boolean {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}`, "iu").test(text);
}

export function findAccountByKeywords(accounts: Account[], keywords: string[]): Account | undefined {
  const loweredKeywords = keywords.map(keyword => keyword.toLowerCase());
  return accounts.find(account => {
    // Sanity guard (#17): keyword matching never picks fixed-asset accounts.
    // SaaS/services/subscriptions are categorically not fixed assets;
    // before this guard, the substring bug routed them to "Ehitised"
    // (Buildings, id=1810) via the `"it"` keyword.
    if (account.is_fixed_asset) return false;
    const text = `${account.name_est} ${account.name_eng} ${account.account_type_est} ${account.account_type_eng}`.toLowerCase();
    return loweredKeywords.some(keyword => matchesKeywordWithBoundary(text, keyword));
  });
}

/**
 * True when the account can take a generic receipt expense: not a fixed
 * asset, and a Kulud (expense) account. An account with no type label is let
 * through (the type may be absent or localised differently); a known
 * non-expense type — Varad incl. contra-assets such as accumulated
 * depreciation, Kohustused, Omakapital, Tulud — is refused.
 */
export function isExpenseBookableAccount(account: Account): boolean {
  if (account.is_fixed_asset) return false;
  const typeEst = (account.account_type_est ?? "").trim();
  const typeEng = (account.account_type_eng ?? "").trim();
  if (!typeEst && !typeEng) return true;
  return typeEst === "Kulud" || /^expense/i.test(typeEng);
}

export function findPurchaseArticleByKeywords(
  purchaseArticles: Array<{ id: number; name_est: string; name_eng: string; accounts_id?: number; is_disabled?: boolean; priority?: number }>,
  keywords: string[],
): (typeof purchaseArticles)[number] | undefined {
  const loweredKeywords = keywords.map(keyword => keyword.toLowerCase());
  return [...purchaseArticles]
    .filter(article => !article.is_disabled)
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
    .find(article => {
      const text = `${article.name_est} ${article.name_eng}`.toLowerCase();
      return loweredKeywords.some(keyword => matchesKeywordWithBoundary(text, keyword));
    });
}

// The generic "other expense" keywords: used when no category matches, and as
// the last resort after a category's own keywords find nothing.
const FALLBACK_ARTICLE_KEYWORDS = ["muu", "other", "general"];
const FALLBACK_ACCOUNT_KEYWORDS = ["muu", "general", "kulud"];

export function buildKeywordSuggestion(
  purchaseArticles: Array<{ id: number; name_est: string; name_eng: string; accounts_id?: number; is_disabled?: boolean; priority?: number }>,
  accounts: Account[],
  hints: string,
): BookingSuggestion | undefined {
  const normalizedHints = hints.toLowerCase();
  let articleKeywords = FALLBACK_ARTICLE_KEYWORDS;
  let accountKeywords = FALLBACK_ACCOUNT_KEYWORDS;

  // Merchant-specific card_purchases patterns (bolt/uber/taxi/parking/wolt/…)
  // must be tested before the generic bank_fees pattern. Otherwise a hint like
  // "Bolt teenustasu" / "parking fee" / "Wolt service charge" matches the
  // bank_fees `fee|teenustasu|service charge` alternation (which is listed
  // first in CATEGORY_KEYWORD_MAP) and is miscoded as a bank fee instead of a
  // transport/representation expense. Restore transport-before-bank ordering
  // for this call site the way the sibling classification functions do.
  const orderedCategories = [
    ...CATEGORY_KEYWORD_MAP.filter(entry => entry.category === "card_purchases"),
    ...CATEGORY_KEYWORD_MAP.filter(entry => entry.category !== "card_purchases"),
  ];
  const keywordMatch = orderedCategories.find(entry => entry.pattern.test(normalizedHints));
  if (keywordMatch) {
    articleKeywords = keywordMatch.articleKeywords;
    accountKeywords = keywordMatch.accountKeywords;
  }

  // A receipt fallback books an expense, so prefer articles bound to an
  // expense account: "Arvutitarkvara" is an asset-acquisition article whose
  // account is 1972 accumulated depreciation (a contra-asset, not flagged
  // is_fixed_asset), and it must not win over an expense article.
  const expenseBoundArticles = purchaseArticles.filter(candidate => {
    if (!candidate.accounts_id) return true;
    const bound = accounts.find(acc => acc.id === candidate.accounts_id);
    return !bound || isExpenseBookableAccount(bound);
  });
  const fallbackArticle = findPurchaseArticleByKeywords(expenseBoundArticles, FALLBACK_ARTICLE_KEYWORDS)
    ?? findPurchaseArticleByKeywords(purchaseArticles, FALLBACK_ARTICLE_KEYWORDS);
  const article = findPurchaseArticleByKeywords(expenseBoundArticles, articleKeywords)
    ?? findPurchaseArticleByKeywords(purchaseArticles, articleKeywords)
    ?? fallbackArticle;
  // Resolve the suggested account. If the article's own accounts_id points
  // at a fixed-asset or other non-expense account (misconfiguration or an
  // asset-acquisition article), refuse it and fall back to keyword search
  // over expense accounts only (#17). Without this layer, a single bad
  // purchase-article configuration could re-introduce the Ehitised
  // miscoding through the back door.
  const articleAccount = article?.accounts_id
    ? accounts.find(candidate => candidate.id === article.accounts_id)
    : undefined;
  const articleAccountUsable = !!articleAccount && isExpenseBookableAccount(articleAccount);
  const expenseAccounts = accounts.filter(isExpenseBookableAccount);
  const account = articleAccountUsable
    ? articleAccount
    : findAccountByKeywords(expenseAccounts, accountKeywords)
      ?? findAccountByKeywords(expenseAccounts, FALLBACK_ACCOUNT_KEYWORDS);

  if (!article) return undefined;
  // No expense account resolved: refuse to emit a suggestion rather than
  // propagate a non-expense article account (or none) into
  // `purchase_accounts_id`. Returning undefined forces the caller to route
  // the row to needs_review.
  if (!account) return undefined;

  return {
    source: article === fallbackArticle ? "fallback" : "keyword_match",
    suggested_account: account,
    suggested_purchase_article: { id: article.id, name: article.name_est || article.name_eng },
    item: {
      cl_purchase_articles_id: article.id,
      purchase_accounts_id: account.id,
      custom_title: "Receipt expense",
      amount: 1,
    },
  };
}
