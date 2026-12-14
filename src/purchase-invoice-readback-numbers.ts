import type { PurchaseInvoice, PurchaseInvoiceItem } from "./types/api.js";
import { parseVatRateDropdown, roundedProduct, roundMoney, roundMoneyExact } from "./money.js";

/** Extended amounts are compared in cents. Unit prices retain all decimals. */
export const READBACK_MONEY_FIELDS: ReadonlySet<string> = new Set([
  "net_price", "vat_price", "gross_price", "base_net_price", "base_vat_price", "base_gross_price",
  "total_net_price", "base_total_net_price", "vat_amount", "project_no_vat_gross_price",
]);
/** Other numeric fields (rates, quantities, day counts, ids): compared as exact numbers, a numeric string read as its number. */
export const READBACK_NUMERIC_FIELDS: ReadonlySet<string> = new Set([
  "currency_rate", "vat_rate", "overdue_charge", "amount", "unit_net_price", "term_days",
  "clients_id", "subclients_id", "liability_accounts_id", "liability_accounts_dimensions_id", "cash_accounts_id", "cash_accounts_dimensions_id",
  "cl_purchase_articles_id", "purchase_accounts_id", "purchase_accounts_dimensions_id", "vat_accounts_id", "vat_accounts_dimensions_id",
  "cl_vat_articles_id", "cl_fringe_benefits_id", "reversed_vat_id", "products_id", "projects_project_id", "projects_location_id", "projects_person_id",
]);

export const asNumber = (value: unknown) => (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value);

export const samePurchaseCents = (a: unknown, b: unknown): boolean =>
  typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && roundMoney(a) === roundMoney(b);

type PurchasePrices = Pick<PurchaseInvoiceItem, "total_net_price" | "unit_net_price" | "amount">;

export function purchaseItemNet(item: PurchasePrices): number | undefined {
  if (item.total_net_price != null) return Number.isFinite(item.total_net_price) ? roundMoney(item.total_net_price) : undefined;
  if (item.unit_net_price == null || !Number.isFinite(item.unit_net_price) || !Number.isFinite(item.amount ?? 1)) return undefined;
  return roundedProduct(item.amount ?? 1, item.unit_net_price);
}

export function purchaseItemPricesConflict(item: PurchasePrices): boolean {
  return item.total_net_price != null && item.unit_net_price != null &&
    !samePurchaseCents(item.total_net_price, purchaseItemNet({ ...item, total_net_price: undefined }));
}

/** Only when reading stored totals can the unit be a rounded display value.
 * Require a matching header and at most one cent of absolute discrepancy
 * across the entire invoice. Never propagate the display unit into a PATCH. */
export function verifiedPurchaseNets(
  items: readonly PurchasePrices[], headerNet: number | null | undefined, options: { allowDerivedUnit?: boolean } = {},
): { nets: number[]; total: number } | undefined {
  if (!items.length) return undefined;
  const nets: number[] = [];
  let usedDisplayResidue = false;
  for (const item of items) {
    const net = purchaseItemNet(item);
    if (net == null || !Number.isFinite(net)) return undefined;
    const quantity = item.amount ?? 1;
    if (purchaseItemPricesConflict(item)) {
      const extended = purchaseItemNet({ ...item, total_net_price: undefined });
      if (!options.allowDerivedUnit || headerNet == null || usedDisplayResidue ||
          extended == null || Math.sign(extended) !== Math.sign(net) || quantity === 0 ||
          Math.abs(roundMoney(roundMoney(net) - extended)) !== 0.01 ||
          // The display unit may be rounded exactly or at binary-float rounding of a tie.
          (item.unit_net_price !== roundMoneyExact([net], [quantity]) && item.unit_net_price !== roundMoney(net / quantity))) return undefined;
      usedDisplayResidue = true;
    }
    nets.push(roundMoney(net));
  }
  const total = roundMoney(nets.reduce((sum, net) => sum + net, 0));
  return headerNet == null || samePurchaseCents(total, headerNet) ? { nets, total } : undefined;
}

/** A folded row may carry its whole payable amount with a null VAT field.
 * If both fields are present they must prove the same payable amount. */
export function foldedPurchaseGross(items: readonly PurchaseInvoiceItem[]): number | undefined {
  let total = 0;
  for (const item of items) {
    const net = purchaseItemNet(item);
    const explicit = item.project_no_vat_gross_price;
    if (net == null || !Number.isFinite(item.vat_amount ?? 0) || !Number.isFinite(explicit ?? 0)) return undefined;
    const gross = roundMoney(explicit ?? net + roundMoney(item.vat_amount ?? 0));
    // RIK may return zero instead of null on a folded "-" row. In this
    // shape the explicit gross is the sole source of informational VAT.
    const placeholder = item.vat_rate_dropdown === "-" && item.vat_amount === 0;
    const rate = item.vat_rate ?? parseVatRateDropdown(item.vat_rate_dropdown);
    if (!Number.isFinite(rate) || rate < 0 ||
        (item.vat_rate_dropdown != null && rate !== parseVatRateDropdown(item.vat_rate_dropdown)) ||
        (rate === 0 && item.vat_rate_dropdown != null && item.vat_rate_dropdown !== "-" && !samePurchaseCents(gross, net)) ||
        (rate > 0 && Math.abs(roundMoney(gross - net - roundMoney(net * rate / 100))) > 0.01)) return undefined;
    if ((!placeholder && item.vat_amount != null && !samePurchaseCents(gross, net + roundMoney(item.vat_amount))) ||
        net * roundMoney(gross - net) < 0) return undefined;
    total += gross;
  }
  return roundMoney(total);
}

/** Only supplier-charged lines contribute to the rounding allowance.
 * The final physical row must itself be a charged row for any nonzero residue. */
export function purchaseVatResidueAllowed(items: readonly PurchaseInvoiceItem[], residue: number): boolean {
  if (!Number.isFinite(residue)) return false;
  const cents = Math.round(roundMoney(residue) * 100);
  if (cents === 0) return true;
  const last = items.at(-1);
  return last != null && last.reversed_vat_id == null &&
    (last.vat_rate ?? parseVatRateDropdown(last.vat_rate_dropdown)) > 0 &&
    Math.abs(cents) <= items.filter(item => item.reversed_vat_id == null).length;
}

/** Check the actual charged amounts independently of the payload predictor.
 * Reverse charge is self-assessed. RIK may leave a supplier rounding residue
 * on the header only when the last row still carries its calculated VAT. */
export function chargedVatAgrees(items: readonly PurchaseInvoiceItem[], headerVat: number | null | undefined): boolean {
  let charged = 0;
  for (const [index, item] of items.entries()) {
    const net = purchaseItemNet(item);
    const rate = item.vat_rate ?? parseVatRateDropdown(item.vat_rate_dropdown);
    if (item.reversed_vat_id != null) {
      const vat = item.vat_amount ?? 0;
      if (net == null || !Number.isFinite(rate) || rate < 0 ||
          (item.vat_rate_dropdown != null && rate !== parseVatRateDropdown(item.vat_rate_dropdown)) ||
          (vat !== 0 && !samePurchaseCents(vat, net * rate / 100)) ||
          (item.project_no_vat_gross_price != null && !samePurchaseCents(item.project_no_vat_gross_price, net + vat))) return false;
      continue;
    }
    if (net == null || !Number.isFinite(rate) || rate < 0 ||
        (item.vat_rate_dropdown != null && rate !== parseVatRateDropdown(item.vat_rate_dropdown)) ||
        (item.vat_amount == null && rate !== 0)) return false;
    const vat = item.vat_amount ?? 0;
    if (!Number.isFinite(vat) || net * vat < 0) return false;
    // The final ordinary line alone can absorb the supplier's rounding
    // residue. Never let a matching header legitimize a wrong line rate.
    // RIK's rounding of an exact half-cent tie is not observed live: accept the
    // exact or the binary-float rounding of a server-derived line VAT.
    const exactVat = roundMoneyExact([net, rate], [100]);
    const expected = samePurchaseCents(vat, exactVat) ? exactVat : roundMoney(net * rate / 100);
    if (!samePurchaseCents(vat, expected) &&
        (index !== items.length - 1 || !purchaseVatResidueAllowed(items, vat - expected))) return false;
    if (item.project_no_vat_gross_price != null &&
        (net == null || !samePurchaseCents(item.project_no_vat_gross_price, net + vat))) return false;
    charged += roundMoney(vat);
  }
  if (headerVat == null || samePurchaseCents(headerVat, charged)) return true;
  if (!Number.isFinite(headerVat)) return false;
  const last = items.at(-1);
  const residue = roundMoney(headerVat - roundMoney(charged));
  const rate = last?.vat_rate ?? parseVatRateDropdown(last?.vat_rate_dropdown);
  const net = last && purchaseItemNet(last);
  return last != null && purchaseVatResidueAllowed(items, residue) && last.project_no_vat_gross_price == null &&
    net != null && last.vat_amount != null &&
    samePurchaseCents(last.vat_amount, net * rate / 100) &&
    net * roundMoney(last.vat_amount + residue) >= 0;
}

// Normalise only declared numeric fields for arithmetic. Keep raw values in
// the cache and fingerprints so a read does not mutate the evidence.
export function numericPurchaseDraft(draft: PurchaseInvoice): PurchaseInvoice {
  const numeric = <T extends object>(row: T): T => Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key,
      READBACK_MONEY_FIELDS.has(key) || READBACK_NUMERIC_FIELDS.has(key) ? asNumber(value) : value,
    ]),
  ) as T;
  return { ...numeric(draft), items: draft.items?.map(numeric) };
}
