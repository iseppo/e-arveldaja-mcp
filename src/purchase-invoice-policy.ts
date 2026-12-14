import type { Account, PurchaseInvoice, PurchaseInvoiceItem } from "./types/api.js";
import { parseVatRateDropdown, proportionalAmount, quotedEuroAmount, roundMoney, roundMoneyExact, settlementRateAgrees } from "./money.js";
export { quotedEuroAmount as purchaseEuroAmount } from "./money.js";
import {
  chargedVatAgrees, foldedPurchaseGross, numericPurchaseDraft, purchaseItemNet,
  samePurchaseCents as sameCents, verifiedPurchaseNets,
} from "./purchase-invoice-readback-numbers.js";

export function normalizeVatRate(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === "-") return "-";

  const normalized = trimmed.replace(/,/g, ".");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return trimmed;
  return String(parsed);
}

/** True when an item carries a VAT account or VAT-account dimension (null and undefined count as absent). */
export function hasVatAccountFields(item: PurchaseInvoiceItem): boolean {
  return (item.vat_accounts_id ?? null) !== null || (item.vat_accounts_dimensions_id ?? null) !== null;
}

/**
 * The non-deductible form of a non-VAT purchase item, as e-arveldaja's own UI
 * books it (GitHub #63): the VAT is posted to the item's own cost account.
 * Structural only; the amounts are proven by proveNonDeductibleInvoice.
 */
export function isNonDeductibleVatItem(item: PurchaseInvoiceItem): boolean {
  const rate = normalizeVatRate(item.vat_rate_dropdown);
  return item.cl_vat_articles_id === 11
    && Number.isInteger(item.vat_accounts_id)
    && item.vat_accounts_id === item.purchase_accounts_id
    && (item.vat_accounts_dimensions_id ?? null) === (item.purchase_accounts_dimensions_id ?? null)
    && rate !== undefined && /^\d+(\.\d+)?$/.test(rate) && Number(rate) > 0
    && (item.reversed_vat_id ?? null) === null;
}

export type NonVatInvoiceForm = "folded" | "non_deductible" | "unproven";

/**
 * Routes a non-VAT invoice's items: "folded" (no item carries a VAT account,
 * today's form), "non_deductible" (every item has the non-deductible shape at
 * one shared rate and every shared account is in the chart with
 * is_vat_account === false; no chart fails closed), else "unproven". It never
 * authorizes a write on its own: proveNonDeductibleInvoice does.
 */
export function classifyNonVatInvoiceForm(items: readonly PurchaseInvoiceItem[], accounts?: readonly Account[]): NonVatInvoiceForm {
  if (items.every(item => !hasVatAccountFields(item))) return "folded";
  if (!accounts || !items.every(isNonDeductibleVatItem)) return "unproven";
  if (new Set(items.map(item => normalizeVatRate(item.vat_rate_dropdown))).size !== 1) return "unproven";
  const chartProven = items.every(item => accounts.find(account => account.id === item.vat_accounts_id)?.is_vat_account === false);
  return chartProven ? "non_deductible" : "unproven";
}

/** Invoice-level figures the non-deductible proof checks (an intended payload or a read-back invoice). */
export interface NonDeductibleProofHeader {
  net_price?: number | null;
  vat_price?: number | null;
  gross_price?: number | null;
  cl_currencies_id?: string | null;
  currency_rate?: number | null;
  base_net_price?: number | null;
  base_vat_price?: number | null;
  base_gross_price?: number | null;
}

export type NonDeductibleProof = { ok: true; rate: string } | { ok: false; reason: string };

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const toCents = (value: number) => Math.round(roundMoney(value) * 100);

/**
 * The one proof for the non-deductible form (GitHub #63), used before the POST,
 * on both create read-backs and before every register. Positive proof only:
 * whole invoice, row by row, cent-exact, against the chart, EUR only. It
 * refuses with a reason and never returns a corrected value.
 *
 * `intended: true` is an intended payload: a row VAT is predicted (from a row
 * project_no_vat_gross_price, else net × rate) and a caller-supplied
 * vat_amount is refused. Otherwise the rows are read back and their
 * vat_amount is the API's.
 */
export function proveNonDeductibleInvoice(
  rows: readonly PurchaseInvoiceItem[],
  header: NonDeductibleProofHeader,
  accounts: readonly Account[] | undefined,
  options: { intended?: boolean } = {},
): NonDeductibleProof {
  // a. shape, one rate, chart, no reversed_vat_id
  if (classifyNonVatInvoiceForm(rows, accounts) !== "non_deductible") {
    return { ok: false, reason: "items are not all the non-deductible form (VAT account = cost account, article 11, one rate) on a non-VAT chart account" };
  }
  const rate = normalizeVatRate(rows[0]!.vat_rate_dropdown)!;
  const r = parseVatRateDropdown(rate);
  let netCents = 0;
  let vatCents = 0;
  for (const [index, row] of rows.entries()) {
    if (options.intended && row.vat_amount !== undefined && row.vat_amount !== null) {
      return { ok: false, reason: `items[${index}].vat_amount must not be supplied for the non-deductible form` };
    }
    // b. every amount used is a finite number
    const net = purchaseItemNet(row);
    const override = row.project_no_vat_gross_price ?? null;
    if (!isFiniteNumber(net) || (override !== null && !isFiniteNumber(override))) {
      return { ok: false, reason: `items[${index}] has a non-finite amount` };
    }
    const vat = options.intended
      ? (override !== null ? roundMoney(override - net) : roundMoneyExact([net, r], [100]))
      : row.vat_amount;
    if (!isFiniteNumber(vat)) return { ok: false, reason: `items[${index}].vat_amount is not a finite number` };
    // c. per row: VAT cent-exact to net × rate; only the last row may be one cent off
    const offBy = Math.abs(toCents(vat) - toCents(roundMoneyExact([net, r], [100])));
    if (index < rows.length - 1 ? offBy !== 0 : offBy > 1) {
      return { ok: false, reason: `items[${index}] VAT ${vat} is not net ${net} × ${rate}%` };
    }
    if (override !== null && toCents(override) !== toCents(net) + toCents(vat)) {
      return { ok: false, reason: `items[${index}].project_no_vat_gross_price ${override} is not net ${net} + VAT ${vat}` };
    }
    const baseNet = row.base_total_net_price ?? null;
    if (baseNet !== null && (!isFiniteNumber(baseNet) || toCents(baseNet) !== toCents(net))) {
      return { ok: false, reason: `items[${index}].base_total_net_price ${baseNet} is not the row net ${net}` };
    }
    netCents += toCents(net);
    vatCents += toCents(vat);
  }
  // d. header sums, cent-exact
  const { net_price: net, vat_price: vat, gross_price: gross } = header;
  if (!isFiniteNumber(net) || !isFiniteNumber(vat) || !isFiniteNumber(gross)) {
    return { ok: false, reason: "invoice net_price, vat_price and gross_price must be finite numbers" };
  }
  if (toCents(net) !== netCents) return { ok: false, reason: `invoice net_price ${net} is not the item net sum ${netCents / 100}` };
  if (toCents(vat) !== vatCents) return { ok: false, reason: `invoice vat_price ${vat} is not the item VAT sum ${vatCents / 100}` };
  if (toCents(gross) !== toCents(net) + toCents(vat)) return { ok: false, reason: `invoice gross_price ${gross} is not net ${net} + VAT ${vat}` };
  // e. EUR only: no foreign currency, rate or base settlement override
  const currency = header.cl_currencies_id ?? null;
  if (currency === null ? !options.intended : currency.toUpperCase() !== "EUR") {
    return { ok: false, reason: "the non-deductible form supports EUR invoices only" };
  }
  if ((header.currency_rate ?? null) !== null && header.currency_rate !== 1) {
    return { ok: false, reason: "the non-deductible form supports EUR invoices only (currency_rate must be absent or 1)" };
  }
  const bases: Array<[string, number | null | undefined, number]> = [
    ["base_net_price", header.base_net_price, net], ["base_vat_price", header.base_vat_price, vat], ["base_gross_price", header.base_gross_price, gross],
  ];
  for (const [field, base, total] of bases) {
    if ((base ?? null) !== null && (!isFiniteNumber(base) || toCents(base) !== toCents(total))) {
      return { ok: false, reason: `${field} ${base} differs from the EUR total ${total}` };
    }
  }
  return { ok: true, rate };
}

const isReverseChargeItem = (item: PurchaseInvoiceItem) => item.reversed_vat_id !== undefined && item.reversed_vat_id !== null;

/**
 * The reverse-charge gate of a draft before it is written or registered:
 * - a company that is not fully VAT-registered (none / limited) never carries
 *   `reversed_vat_id` (no reverse-charge input leg);
 * - for a VAT-registered company the invoice VAT must be the VAT of the
 *   ordinary (not reverse-charge) rows, within one cent per ordinary row: a
 *   reverse-charge row under a charged invoice VAT counts the VAT twice.
 * Undefined when the invoice passes. Row VAT is the read-back `vat_amount`,
 * else predicted (override gross − net, else net × rate).
 */
export function reverseChargeRegisterRefusal(
  invoice: { vat_price?: number | null; items?: readonly PurchaseInvoiceItem[] | null },
  isVatRegistered: boolean,
): string | undefined {
  const items = invoice.items ?? [];
  if (!items.some(isReverseChargeItem)) return undefined;
  if (!isVatRegistered) {
    return "a row carries reverse charge (reversed_vat_id) but the company is not fully VAT-registered (no reverse-charge input VAT)";
  }
  // A partial edit may supply a new line with no computed VAT. Preserve
  // actual stored VAT whenever present, including invalid evidence.
  const rows = items.map(item => {
    if (isReverseChargeItem(item) || item.vat_amount != null) return item;
    const net = purchaseItemNet(item);
    if (net == null || !Number.isFinite(item.project_no_vat_gross_price ?? 0)) return item;
    const vat = item.project_no_vat_gross_price != null
      ? roundMoney(item.project_no_vat_gross_price - net)
      : roundMoneyExact([net, parseVatRateDropdown(item.vat_rate_dropdown)], [100]);
    return { ...item, vat_amount: vat };
  });
  const invoiceVat = invoice.vat_price ?? 0;
  if (!Number.isFinite(invoiceVat) || rows.some(item => !isReverseChargeItem(item) && !Number.isFinite(item.vat_amount))) {
    return "a reverse-charge invoice has an invalid invoice or ordinary row VAT amount";
  }
  if (!chargedVatAgrees(rows, invoiceVat)) {
    const chargedVat = roundMoney(rows.reduce((sum, item) => isReverseChargeItem(item) ? sum : sum + roundMoney(item.vat_amount!), 0));
    return `reverse-charge rows with a charged invoice VAT ${invoiceVat} (the ordinary rows carry VAT ${chargedVat}); ` +
      "a reverse-charge row's VAT is self-assessed, never charged by the supplier";
  }
  return undefined;
}

/**
 * The register gate (P4) of a non-VAT invoice: undefined when no item carries
 * a VAT account (folded, today's form), else the proof's refusal reason, if any.
 */
export function nonVatRegisterRefusal(
  invoice: NonDeductibleProofHeader & { items?: PurchaseInvoiceItem[] },
  accounts: readonly Account[] | undefined,
): string | undefined {
  const items = invoice.items ?? [];
  if (!items.some(hasVatAccountFields)) return undefined;
  const proof = proveNonDeductibleInvoice(items, invoice, accounts);
  return proof.ok ? undefined : proof.reason;
}

/** Partial draft edits must reconcile against the remaining stored amounts. */
export function purchaseBaseTotalsAgree(net: unknown, vat: unknown, gross: unknown): boolean {
  const cents = (value: unknown) => typeof value === "number" && Number.isFinite(value)
    ? Math.round(roundMoney(value) * 100) : NaN;
  const n = cents(net), v = cents(vat), g = cents(gross);
  return [n, v, g].every(Number.isSafeInteger) && n + v === g;
}

export function purchaseBaseAmountAgrees(currency: string | undefined, base: number | undefined, nominal: number | undefined): boolean {
  if (base == null) return true;
  if (nominal == null || !Number.isFinite(nominal) || !Number.isFinite(base)) return false;
  return (currency ?? "EUR").toUpperCase() === "EUR" ? sameCents(base, nominal) : base * nominal >= 0;
}

/** Explicit EUR settlement fixes the effective conversion for the entire
 * invoice. Without it use the quoted foreign units per EUR. A folded line's
 * informational VAT is the difference between gross and net. */
export function foreignBaseAgrees(
  data: Pick<PurchaseInvoice, "currency_rate" | "base_gross_price" | "base_net_price" | "base_vat_price">,
  rows: readonly PurchaseInvoiceItem[], nets: readonly number[], net: number, gross: number,
): boolean {
  const { base_gross_price: g, base_net_price: n, base_vat_price: v, currency_rate: rate } = data;
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return false;
  // A quoted rate may round the EUR gross to cents. Wise and the settlement
  // correction flow work in reverse, storing foreign / paid EUR at six decimals.
  // A consistent-looking EUR split alone cannot prove either conversion.
  if (g != null && !settlementRateAgrees(gross, g, rate)) return false;
  if (g == null && n == null && v == null && rows.every(r => r.base_total_net_price == null)) return true;
  if (g != null && Math.sign(g) !== Math.sign(gross)) return false;
  const agrees = (base: number | undefined, nominal: number) => {
    if (base == null) return true;
    if (nominal === 0) return sameCents(base, 0);
    const expected = g != null && gross !== 0
      ? proportionalAmount(nominal, Math.abs(g), Math.abs(gross))
      : quotedEuroAmount(nominal, rate);
    return expected != null && Math.abs(roundMoney(base - expected)) <= 0.01;
  };
  if (!agrees(n, net) || !agrees(v, roundMoney(gross - net))) return false;
  if (rows.some((row, i) => !agrees(row.base_total_net_price, nets[i]!))) return false;
  if (n != null && rows.length && rows.every(row => row.base_total_net_price != null)) {
    const sum = rows.reduce((total, row) => total + roundMoney(row.base_total_net_price!), 0);
    if (Math.abs(roundMoney(sum - n)) > Math.floor(rows.length / 2) / 100) return false;
  }
  return true;
}

/** Validate a partial base edit against the merged draft. Foreign settlements
 * can be edited before all nominal amounts are known. A folded EUR exception
 * to additive totals requires the rows to prove the full payable amount. */
export function purchaseBaseEditAgrees(draft: PurchaseInvoice, isVatRegistered: boolean): boolean {
  const { cl_currencies_id: currency, base_net_price: n, base_vat_price: v, base_gross_price: g } = draft;
  if (n == null || v == null || g == null) return false;
  if ((currency ?? "EUR").toUpperCase() === "EUR") {
    if (!isVatRegistered && !draft.items?.some(hasVatAccountFields)) return purchaseDraftTotalsAgree(draft, false);
    if (draft.net_price == null || draft.vat_price == null || draft.gross_price == null) return false;
  } else if (draft.net_price != null && draft.gross_price != null) {
    const rows = draft.items ?? [];
    const prices = verifiedPurchaseNets(rows, draft.net_price, { allowDerivedUnit: true });
    if ((rows.length && !prices) || !foreignBaseAgrees(draft, rows, prices?.nets ?? [], draft.net_price, draft.gross_price)) return false;
  }
  return purchaseBaseTotalsAgree(n, v, g) &&
    (draft.net_price == null || purchaseBaseAmountAgrees(currency, n, draft.net_price)) &&
    (draft.vat_price == null || purchaseBaseAmountAgrees(currency, v, draft.vat_price)) &&
    (draft.gross_price == null || purchaseBaseAmountAgrees(currency, g, draft.gross_price));
}

/** EUR base fields mirror the document fields individually. Folded VAT
 * appears only in gross, so its net and VAT need not sum to the gross. */
export function baseMatchesDocument(
  data: Pick<PurchaseInvoice, "cl_currencies_id" | "base_net_price" | "base_vat_price" | "base_gross_price">,
  net: number, vat: number, gross: number,
): boolean {
  const euro = (data.cl_currencies_id ?? "EUR").toUpperCase() === "EUR";
  const { base_net_price: n, base_vat_price: v, base_gross_price: g } = data;
  const matches = (base: number | undefined, nominal: number) => purchaseBaseAmountAgrees(data.cl_currencies_id, base, nominal);
  return matches(n, net) && matches(v, vat) && matches(g, gross) &&
    (euro || n == null || v == null || g == null || purchaseBaseTotalsAgree(n, v, g));
}

/** Common proof for reviewed drafts in CRUD and both document flows.
 * The separate chart-dependent non-deductible proof still applies. */
export function purchaseDraftTotalsAgree(draft: PurchaseInvoice, isVatRegistered: boolean): boolean {
  return numericDraftTotalsAgree(numericPurchaseDraft(draft), isVatRegistered);
}

function numericDraftTotalsAgree(numeric: PurchaseInvoice, isVatRegistered: boolean): boolean {
  const rows = numeric.items ?? [];
  const prices = verifiedPurchaseNets(rows, numeric.net_price, { allowDerivedUnit: true });
  if (!prices || (numeric.gross_price != null && !Number.isFinite(numeric.gross_price)) ||
      (numeric.vat_price != null && !Number.isFinite(numeric.vat_price))) return false;
  const net = prices.total;
  if (rows.some((row, i) => !purchaseBaseAmountAgrees(numeric.cl_currencies_id, row.base_total_net_price, prices.nets[i]))) return false;
  if (isVatRegistered || rows.some(hasVatAccountFields)) {
    const charged = roundMoney(rows.reduce((sum, item) =>
      sum + (item.reversed_vat_id == null && Number.isFinite(item.vat_amount) ? roundMoney(item.vat_amount!) : 0), 0));
    const vat = numeric.vat_price ?? (numeric.gross_price == null ? charged : roundMoney(numeric.gross_price - net));
    const gross = numeric.gross_price ?? roundMoney(net + vat);
    if ((numeric.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR" && !foreignBaseAgrees(numeric, rows, prices.nets, net, gross)) return false;
    return chargedVatAgrees(rows, vat) && purchaseBaseTotalsAgree(net, vat, gross) &&
      baseMatchesDocument(numeric, net, vat, gross);
  }
  if (numeric.vat_price != null && !sameCents(numeric.vat_price, 0)) return false;
  const folded = foldedPurchaseGross(rows);
  if (folded == null) return false;
  const gross = numeric.gross_price ?? folded;
  if ((numeric.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR" && !foreignBaseAgrees(numeric, rows, prices.nets, net, gross)) return false;
  return baseMatchesDocument(numeric, net, 0, gross) && (sameCents(gross, folded) ||
    (!rows.some(row => row.project_no_vat_gross_price != null) && chargedVatAgrees(rows, roundMoney(gross - net))));
}

type RegistrationRefusal =
  | { code: "reverse_charge_register_refused" | "nonvat_form_unproven"; reason: string }
  | { code: "purchase_totals_mismatch" };

/** Callers verify the raw reviewed fingerprint and provide a fresh chart for
 * non-deductible rows. Normalize decimal strings on an arithmetic copy only. */
export function purchaseRegistrationRefusal(
  draft: PurchaseInvoice, isVatRegistered: boolean, accounts?: readonly Account[],
): RegistrationRefusal | undefined {
  const numeric = numericPurchaseDraft(draft);
  const reverse = reverseChargeRegisterRefusal(numeric, isVatRegistered);
  if (reverse !== undefined) return { code: "reverse_charge_register_refused", reason: reverse };
  if (!isVatRegistered) {
    const reason = nonVatRegisterRefusal(numeric, accounts);
    if (reason !== undefined) return { code: "nonvat_form_unproven", reason };
  }
  if (!numericDraftTotalsAgree(numeric, isVatRegistered)) return { code: "purchase_totals_mismatch" };
}
