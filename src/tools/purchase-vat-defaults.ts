import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Account, PurchaseArticle, PurchaseInvoiceItem } from "../types/api.js";
import type { ApiContext } from "./crud-tools.js";
import { log } from "../logger.js";
import { DEFAULT_VAT_ACCOUNT } from "../accounting-defaults.js";
import { validateItemDimensions } from "../account-validation.js";
import { toolError } from "../tool-error.js";
import { parseVatRateDropdown, roundMoneyExact } from "../money.js";
import { toCents } from "../money-cents.js";
import { purchaseItemNet } from "../purchase-invoice-readback-numbers.js";
import { classifyNonVatInvoiceForm, hasVatAccountFields, isNonDeductibleVatItem, normalizeVatRate } from "../purchase-invoice-policy.js";
export {
  classifyNonVatInvoiceForm, hasVatAccountFields, isNonDeductibleVatItem, nonVatRegisterRefusal, normalizeVatRate,
  proveNonDeductibleInvoice, reverseChargeRegisterRefusal, type NonDeductibleProof, type NonDeductibleProofHeader,
  type NonVatInvoiceForm,
} from "../purchase-invoice-policy.js";

const VAT_REGISTERED_FALLBACK = {
  vat_accounts_id: DEFAULT_VAT_ACCOUNT,
  cl_vat_articles_id: 1,
} as const;

const warnedFallbackKeys = new Set<string>();
let connectionScope = "";

/** Clear the fallback-warning dedup set for the previous scope and set the new connection scope. Call on connection switch. */
export function clearVatWarnings(scope?: string): void {
  const oldScope = connectionScope;
  if (scope !== undefined) connectionScope = scope;
  // Only clear keys for the old scope to preserve warnings from other connections
  for (const key of warnedFallbackKeys) {
    if (key.startsWith(`${oldScope}:`)) warnedFallbackKeys.delete(key);
  }
}

export function clearAllVatWarnings(): void {
  warnedFallbackKeys.clear();
}

type PurchaseArticleWithVat = PurchaseArticle & {
  dimensions__id?: number | null;
  vat_accounts_id?: number | null;
  cl_vat_articles_id?: number | null;
  vat_rate_dropdown?: string | null;
  vat_rate?: number | null;
};

interface PurchaseVatDefaults {
  vat_accounts_id?: number;
  cl_vat_articles_id?: number;
}

function warnFallbackOnce(key: string, message: string): void {
  const scopedKey = `${connectionScope}:${key}`;
  if (warnedFallbackKeys.has(scopedKey)) return;
  warnedFallbackKeys.add(scopedKey);
  log("warning", `WARNING: ${message}`);
}

function toNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function validateNonVatItem(item: PurchaseInvoiceItem): string[] {
  if (isNonDeductibleVatItem(item)) return [];
  const errors: string[] = [];
  const vatRateDropdown = normalizeVatRate(item.vat_rate_dropdown);

  if (item.vat_accounts_id !== undefined && item.vat_accounts_id !== null) {
    errors.push("vat_accounts_id must be absent");
  }
  if (item.vat_accounts_dimensions_id !== undefined && item.vat_accounts_dimensions_id !== null) {
    errors.push("vat_accounts_dimensions_id must be absent");
  }
  if (item.cl_vat_articles_id !== undefined && item.cl_vat_articles_id !== null && item.cl_vat_articles_id !== 11) {
    errors.push("cl_vat_articles_id must be absent or 11");
  }
  if (vatRateDropdown !== undefined && vatRateDropdown !== "-") {
    errors.push('vat_rate_dropdown must be absent or "-"');
  }
  if (item.reversed_vat_id !== undefined && item.reversed_vat_id !== null) {
    errors.push("reversed_vat_id must be absent (a company that is not fully VAT-registered has no reverse-charge input VAT)");
  }
  if (item.vat_accounts_id !== undefined && item.vat_accounts_id !== null && item.vat_accounts_id === item.purchase_accounts_id) {
    errors.push("the non-deductible form (VAT on the cost account) also needs vat_accounts_dimensions_id equal to purchase_accounts_dimensions_id, " +
      "cl_vat_articles_id 11, a numeric vat_rate_dropdown above 0 and no reversed_vat_id");
  }

  return errors;
}

/**
 * `validateNonVatItem` over a whole item list, each error prefixed
 * `items[<index>].`, plus list-level errors: one invoice is either all folded
 * or all non-deductible at one rate.
 */
export function collectNonVatItemErrors(items: PurchaseInvoiceItem[]): string[] {
  const errors = items.flatMap((item, index) => validateNonVatItem(item).map(error => `items[${index}].${error}`));
  const nonDeductible = items.filter(isNonDeductibleVatItem);
  if (nonDeductible.length > 0 && nonDeductible.length < items.length) {
    errors.push("items mix the folded form (no VAT account) and the non-deductible form (VAT account = cost account); use one form for the whole invoice");
  }
  if (new Set(nonDeductible.map(item => normalizeVatRate(item.vat_rate_dropdown))).size > 1) {
    errors.push("non-deductible items carry different VAT rates; an invoice in this form uses one rate");
  }
  return errors;
}

/**
 * MCP refusal for a non-VAT company whose items carry deductible VAT fields
 * (applyPurchaseVatDefaults would otherwise silently strip them). Returns
 * undefined when the company is VAT-registered or the items are clean.
 */
export function refuseNonVatItemsWithVatFields(isVatRegistered: boolean, items: PurchaseInvoiceItem[]): CallToolResult | undefined {
  if (isVatRegistered) return undefined;
  const details = collectNonVatItemErrors(items);
  if (details.length === 0) return undefined;
  return toolError({
    error: "Non-VAT purchase invoice contains deductible VAT fields",
    category: "manual_review_required",
    details,
    next_action: "Use one non-VAT form for every item: folded (no VAT account, article 11, rate \"-\") or non-deductible VAT on the cost account " +
      "(VAT account and dimension = the item's cost account and dimension, article 11, the document's VAT rate), then review and retry.",
  });
}

function extractVatDefaults(article?: PurchaseArticleWithVat): PurchaseVatDefaults {
  return {
    vat_accounts_id: toNumber(article?.vat_accounts_id),
    cl_vat_articles_id: toNumber(article?.cl_vat_articles_id),
  };
}

function matchesRate(article: PurchaseArticleWithVat, vatRateDropdown?: string): boolean {
  if (!vatRateDropdown) return false;
  const articleRate = normalizeVatRate(article.vat_rate_dropdown ?? article.vat_rate);
  return articleRate === vatRateDropdown;
}

function getArticleSearchText(article: PurchaseArticleWithVat): string {
  return `${article.name_est} ${article.name_eng}`.toLowerCase();
}

function findArticleDefaults(
  articles: PurchaseArticleWithVat[],
  item: PurchaseInvoiceItem,
  vatRateDropdown: string | undefined,
): PurchaseVatDefaults {
  const selectedArticle = item.cl_purchase_articles_id !== undefined
    ? articles.find(article => article.id === item.cl_purchase_articles_id)
    : undefined;
  const selectedDefaults = extractVatDefaults(selectedArticle);

  if (selectedDefaults.vat_accounts_id !== undefined || selectedDefaults.cl_vat_articles_id !== undefined) {
    return selectedDefaults;
  }

  const withVatDefaults = articles.filter(article => {
    const defaults = extractVatDefaults(article);
    return defaults.vat_accounts_id !== undefined || defaults.cl_vat_articles_id !== undefined;
  });

  const rateMatch = vatRateDropdown
    ? withVatDefaults.find(article => matchesRate(article, vatRateDropdown))
    : undefined;
  if (rateMatch) return extractVatDefaults(rateMatch);

  const keywordMatch = withVatDefaults.find(article => {
    const text = getArticleSearchText(article);
    return (text.includes("vat") || text.includes("käibemaks")) &&
      !text.includes("non-deduct") &&
      !text.includes("mahaarv");
  });
  if (keywordMatch) return extractVatDefaults(keywordMatch);

  return {};
}

export async function getPurchaseArticlesWithVat(api: ApiContext): Promise<PurchaseArticleWithVat[]> {
  return await api.readonly.getPurchaseArticles() as PurchaseArticleWithVat[];
}

/**
 * A non-VAT company folds every line's VAT rate to "-", after which a
 * multi-line invoice's gross can only be spread by net. That is exact only
 * when every line has the same rate. When the caller's lines carry different
 * rates, each line's gross is set from its own rate before the fold; when
 * some lines carry a rate above 0 and others none, the split cannot be known
 * and the caller must give each line's gross. Lines that already carry
 * `project_no_vat_gross_price`, and the opted-in non-deductible form, are left
 * as they are.
 */
function nonVatLineGross(
  rawItems: PurchaseInvoiceItem[],
  options: { allowNonDeductible?: boolean; grossPrice?: number },
): { items: PurchaseInvoiceItem[]; error?: string } {
  if (rawItems.length < 2 || rawItems.some(item => item.project_no_vat_gross_price != null)) return { items: rawItems };
  if (options.allowNonDeductible === true && rawItems.some(isNonDeductibleVatItem)) return { items: rawItems };
  const rates = rawItems.map(item => item.vat_rate_dropdown == null || String(item.vat_rate_dropdown).trim() === ""
    ? undefined : parseVatRateDropdown(item.vat_rate_dropdown));
  const known = rates.filter((rate): rate is number => rate !== undefined);
  if (known.length === 0 || new Set(known).size === 1 && known.length === rates.length) return { items: rawItems };
  if (known.length < rates.length) {
    return known.some(rate => rate > 0)
      ? { items: rawItems, error: "The lines of this non-VAT invoice carry different VAT rates and some carry none, so the invoice gross cannot be split between them. Give every line its gross in project_no_vat_gross_price." }
      : { items: rawItems };
  }
  const items: PurchaseInvoiceItem[] = [];
  for (const [index, item] of rawItems.entries()) {
    const net = purchaseItemNet(item);
    if (net === undefined) return { items: rawItems, error: "A line of this non-VAT invoice has no net amount, so its gross cannot be set from its VAT rate. Give every line its gross in project_no_vat_gross_price." };
    items.push({ ...item, project_no_vat_gross_price: roundMoneyExact([net, 100 + rates[index]!], [100]) });
  }
  // The lines' gross, each rounded on its own, can miss the invoice gross by
  // rounding: up to one cent per line goes on the last line; more is refused.
  if (options.grossPrice !== undefined && Number.isFinite(options.grossPrice)) {
    const lineCents = items.reduce((sum, item) => sum + toCents(item.project_no_vat_gross_price!), 0);
    const residue = toCents(options.grossPrice) - lineCents;
    if (Math.abs(residue) > items.length) {
      return { items: rawItems, error: `The lines' gross from their own VAT rates (${(lineCents / 100).toFixed(2)}) differs from the invoice gross_price ${options.grossPrice} by more than one cent per line. Give every line its gross in project_no_vat_gross_price.` };
    }
    const last = items[items.length - 1]!;
    items[items.length - 1] = { ...last, project_no_vat_gross_price: (toCents(last.project_no_vat_gross_price!) + residue) / 100 };
  }
  return { items };
}

/**
 * Compatible structural defaults for PATCH/POST rows: `cl_fringe_benefits_id`
 * (1 = no fringe benefit) and `amount` (1). RIK now handles a missing fringe
 * classifier without HTTP 500; keep the existing default and preserve explicit
 * values, including values returned by newer GET responses. A `null` counts as missing so an
 * item read back from the API can be re-sent unchanged.
 */
export function applyPurchaseItemStructuralDefaults(item: PurchaseInvoiceItem): PurchaseInvoiceItem {
  return {
    ...item,
    cl_fringe_benefits_id: item.cl_fringe_benefits_id ?? 1,
    amount: item.amount ?? 1,
  } as PurchaseInvoiceItem;
}

export function applyPurchaseVatDefaults(
  purchaseArticles: PurchaseArticleWithVat[],
  item: PurchaseInvoiceItem,
  isVatRegistered: boolean,
  options: { allowNonDeductible?: boolean } = {},
): PurchaseInvoiceItem {
  const merged = applyPurchaseItemStructuralDefaults(item);

  if (!isVatRegistered) {
    // Opted-in create paths keep the non-deductible form (GitHub #63); it is
    // proven whole-invoice before any write. Everyone else folds, as before.
    if (options.allowNonDeductible === true && isNonDeductibleVatItem(merged)) return merged;
    delete merged.vat_accounts_id;
    delete merged.vat_accounts_dimensions_id;
    // No reverse-charge input leg without full VAT registration (none / limited).
    delete merged.reversed_vat_id;
    merged.cl_vat_articles_id = 11;
    merged.vat_rate_dropdown = "-";
    return merged;
  }

  if (merged.reversed_vat_id !== undefined && merged.reversed_vat_id !== null) {
    // RIK stores reverse charge as a zero-rate row with no ordinary input-VAT
    // account/article. The reverse option itself carries the assessed rate.
    // Migrate the legacy reduced-rate shape without changing its service/goods
    // family; already canonical options (including 2/8) remain untouched.
    if (parseVatRateDropdown(merged.vat_rate_dropdown) === 9) {
      if (merged.reversed_vat_id === 1) merged.reversed_vat_id = 2;
      else if (merged.reversed_vat_id === 7) merged.reversed_vat_id = 8;
    }
    merged.vat_rate_dropdown = "0";
    merged.vat_accounts_id = null;
    merged.vat_accounts_dimensions_id = null;
    merged.cl_vat_articles_id = null;
    return merged;
  }

  const vatRateDropdown = normalizeVatRate(merged.vat_rate_dropdown);
  const defaults = findArticleDefaults(purchaseArticles, merged, vatRateDropdown);

  merged.vat_accounts_id ??= defaults.vat_accounts_id ?? VAT_REGISTERED_FALLBACK.vat_accounts_id;
  merged.cl_vat_articles_id ??= defaults.cl_vat_articles_id ?? VAT_REGISTERED_FALLBACK.cl_vat_articles_id;

  if (defaults.vat_accounts_id === undefined || defaults.cl_vat_articles_id === undefined) {
    warnFallbackOnce(
      "vat-registered",
      `Could not resolve purchase VAT defaults from purchase_articles; falling back to vat_accounts_id=${VAT_REGISTERED_FALLBACK.vat_accounts_id} and cl_vat_articles_id=${VAT_REGISTERED_FALLBACK.cl_vat_articles_id}.`
    );
  }
  return merged;
}

/**
 * purchase_accounts_id is readOnly in the OpenAPI PurchaseInvoicesItems
 * schema: when omitted, RIK derives it (and the article's dimension) from the
 * article, and the draft read-back (exact per row) would then fail after the
 * POST and leave the draft behind. An item without an account takes the
 * article's account; an item on the article's account without a dimension
 * takes the article's dimension (e.g. 1940 with dimensions__id 23393). The
 * chart checks then see both before any write (mutates the item). Returns the
 * refusal for an item with no account whose article has none either.
 */
export function fillArticleAccount(
  purchaseArticles: PurchaseArticleWithVat[],
  item: PurchaseInvoiceItem,
  index: number,
): string | undefined {
  const article = purchaseArticles.find(candidate => candidate.id === item.cl_purchase_articles_id);
  const accountId = toNumber(article?.accounts_id);
  if (item.purchase_accounts_id == null) {
    if (accountId === undefined) {
      return `Item ${index + 1} has no purchase_accounts_id and its purchase article has no account to take it from. Give the item its purchase_accounts_id.`;
    }
    item.purchase_accounts_id = accountId;
  }
  const dimensionId = toNumber(article?.dimensions__id);
  if (dimensionId !== undefined && item.purchase_accounts_id === accountId) item.purchase_accounts_dimensions_id ??= dimensionId;
  return undefined;
}

/**
 * Apply purchase VAT defaults to every item, then validate the referenced
 * accounts and dimensions against the live chart (validateItemDimensions may
 * auto-fill a unique dimension on the returned items). An empty `dimErrors`
 * means the items are ready to write. For a non-VAT company whose (opted-in)
 * items keep a VAT account, the chart is read uncached and an unproven
 * non-VAT form is an error; the loaded chart is returned for the later proofs.
 */
export async function applyPurchaseVatDefaultsAndValidateDimensions(
  api: ApiContext,
  purchaseArticles: PurchaseArticleWithVat[],
  rawItems: PurchaseInvoiceItem[],
  isVatRegistered: boolean,
  /** grossPrice: the invoice gross, which a non-VAT invoice's per-line gross must add up to. */
  options: { allowNonDeductible?: boolean; grossPrice?: number } = {},
): Promise<{ items: PurchaseInvoiceItem[]; dimErrors: string[]; accounts: Account[] }> {
  const lineGross = isVatRegistered ? { items: rawItems } : nonVatLineGross(rawItems, options);
  const items = lineGross.items.map(item => applyPurchaseVatDefaults(purchaseArticles, item, isVatRegistered, options));
  const articleAccountErrors = items.flatMap((item, index) => fillArticleAccount(purchaseArticles, item, index) ?? []);
  const freshChart = !isVatRegistered && items.some(hasVatAccountFields);
  const [accounts, accountDimensions] = await Promise.all([
    freshChart ? api.readonly.getAccounts({ fresh: true }) : api.readonly.getAccounts(),
    api.readonly.getAccountDimensions(),
  ]);
  const dimErrors = [...articleAccountErrors, ...validateItemDimensions(items, accounts, accountDimensions)];
  if (lineGross.error) dimErrors.push(lineGross.error);
  if (!isVatRegistered && classifyNonVatInvoiceForm(items, accounts) === "unproven") {
    dimErrors.push("Non-VAT items carrying a VAT account must all be the non-deductible form: VAT account and dimension = the item's cost account and dimension " +
      "(a chart account with is_vat_account false), article 11, one VAT rate above 0.");
  }
  return { items, dimErrors, accounts };
}
