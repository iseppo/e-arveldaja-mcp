import type { Account, CreatePurchaseInvoiceData, PurchaseInvoiceItem } from "./types/api.js";
import { parseVatRateDropdown, roundMoney, roundMoneyExact } from "./money.js";
import {
  chargedVatAgrees, foldedPurchaseGross, purchaseItemNet, purchaseVatResidueAllowed, samePurchaseCents as sameCents, verifiedPurchaseNets,
} from "./purchase-invoice-readback-numbers.js";
import {
  baseMatchesDocument, classifyNonVatInvoiceForm, hasVatAccountFields, proveNonDeductibleInvoice,
  foreignBaseAgrees, purchaseBaseAmountAgrees, purchaseBaseTotalsAgree, purchaseEuroAmount,
} from "./purchase-invoice-policy.js";

/**
 * For non-VAT companies: set project_no_vat_gross_price on items
 * so the API computes item-level vat_amount for informational tracking.
 * Without this field, item vat_amount stays 0 and gross_price = net_price.
 * The non-deductible form (GitHub #63) is left unchanged: its VAT is real.
 */
export function normalizeItemsForNonVat(
  items: PurchaseInvoiceItem[],
  isVatRegistered: boolean,
  grossPrice?: number,
  nonDeductible = false,
) : PurchaseInvoiceItem[] {
  if (!items || isVatRegistered || nonDeductible) return items;

  // Multi-item invoice with a known invoice gross: distribute that gross across
  // the items pro rata to their net, cent-exact with the remainder on the last
  // item. Non-VAT defaults force vat_rate_dropdown "-", so a per-item rate
  // cannot be derived and the gross would otherwise collapse to net.
  if (items.length > 1 && grossPrice !== undefined && items.every(item => item.project_no_vat_gross_price == null)) {
    const nets = items.map(purchaseItemNet);
    if (nets.every((net): net is number => net !== undefined)) {
      const netCents = nets.map(net => Math.round(roundMoney(net) * 100));
      const totalNetCents = netCents.reduce((sum, cents) => sum + cents, 0);
      if (totalNetCents !== 0) {
        const grossCents = Math.round(roundMoney(grossPrice) * 100);
        let allocated = 0;
        return items.map((item, idx) => {
          const share = idx === items.length - 1
            ? grossCents - allocated
            : Math.round(grossCents * netCents[idx]! / totalNetCents);
          allocated += share;
          return { ...item, project_no_vat_gross_price: share / 100 };
        });
      }
    }
  }

  return items.map(item => {
    // Preserve caller-provided value
    if (item.project_no_vat_gross_price != null) return item;

    const net = purchaseItemNet(item);

    const rate = item.vat_rate_dropdown !== undefined
      ? parseVatRateDropdown(item.vat_rate_dropdown)
      : undefined;

    // Single-item invoice: use explicit gross_price if available
    const derivedGross =
      items.length === 1 && grossPrice !== undefined ? grossPrice :
      net !== undefined && rate !== undefined ? roundMoneyExact([net, 100 + rate], [100]) :
      undefined;

    if (derivedGross === undefined) return item; // best-effort: skip if not derivable

    return { ...item, project_no_vat_gross_price: derivedGross };
  });
}

/** Net and VAT of one invoice item, predicted before create or read back after it. */
export interface PurchaseItemAmounts {
  net: number;
  vat: number;
}

export type PurchaseInvoiceTotalsResolution =
  | {
      ok: true;
      vat: number;
      gross: number;
      /** New project_no_vat_gross_price of the last item, absorbing a per-line VAT rounding residue. */
      lastItemGross?: number;
      /** EUR base trio, foreign-currency invoices only. */
      base?: { net: number; vat: number; gross: number };
    }
  | {
      ok: false;
      code: "currency_rate_required" | "purchase_totals_mismatch" | "purchase_base_sign_mismatch" | "nonvat_form_unproven" | "purchase_items_all_zero_price";
      message: string;
    };

/**
 * The invoice-level totals rules of createAndSetTotals, as a pure function.
 * Runs before create on predicted item amounts and after the read-back on the
 * API's item amounts, so both stages refuse with the same rules.
 *
 * `items` are the items the PATCH would send (ordinary rows set the rounding
 * tolerance and only a taxable final row can absorb the residue).
 * `itemAmounts` are the item net/VAT figures, indexed
 * like the API items.
 */
export function resolvePurchaseInvoiceTotals(input: {
  data: CreatePurchaseInvoiceData;
  vatPrice?: number;
  grossPrice?: number;
  isVatRegistered: boolean;
  items: readonly PurchaseInvoiceItem[] | undefined;
  itemAmounts: readonly PurchaseItemAmounts[] | undefined;
  /** A non-VAT invoice in the proven non-deductible form: its VAT is the invoice VAT, as for VAT-registered. */
  nonDeductible?: boolean;
}): PurchaseInvoiceTotalsResolution {
  const { data, vatPrice, grossPrice, items, itemAmounts } = input;
  const prices = items?.length ? verifiedPurchaseNets(items, undefined) : undefined;
  if (items?.length && !prices) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: missing line net or quantity × unit_net_price differs from total_net_price. Check the line prices." };
  }
  const isVatRegistered = input.isVatRegistered || input.nonDeductible === true;
  const currency = (data.cl_currencies_id ?? "EUR").toUpperCase();
  if (prices && items?.some((row, i) => !purchaseBaseAmountAgrees(currency, row.base_total_net_price, prices.nets[i]))) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Check each line's base_total_net_price against its net amount and currency." };
  }
  const isForeignCurrency = currency !== "EUR";
  if (isForeignCurrency && (data.currency_rate === undefined || data.currency_rate === null || !Number.isFinite(data.currency_rate) || data.currency_rate <= 0)) {
    return {
      ok: false,
      code: "currency_rate_required",
      message: `currency_rate is required when cl_currencies_id="${currency}". ` +
        `Pass the ECB rate of the invoice date as ${currency} per 1 EUR (not the bank's or Wise's rate).`,
    };
  }

  const itemVat = itemAmounts ? roundMoney(itemAmounts.reduce((s, i) => s + i.vat, 0)) : 0;
  const itemNet = itemAmounts ? roundMoney(itemAmounts.reduce((s, i) => s + i.net, 0)) : 0;

  // A reverse-charge item's VAT is self-assessed, never part of the invoice
  // VAT: the invoice VAT of the items is the VAT of the other (charged) items.
  const isReversed = (item: PurchaseInvoiceItem) => item.reversed_vat_id !== undefined && item.reversed_vat_id !== null;
  const hasItems = items !== undefined && items.length > 0 && itemAmounts !== undefined;
  const chargedItemVat = hasItems && items.some(isReversed)
    ? roundMoney(itemAmounts.reduce((sum, amounts, index) => sum + (items[index] && isReversed(items[index]) ? 0 : amounts.vat), 0))
    : itemVat;

  // Invoice-level VAT: explicit value wins for VAT-registered companies.
  // Non-VAT companies must keep invoice-level vat_price at 0 even if item VAT is tracked.
  const vat = isVatRegistered
    ? (vatPrice !== undefined ? vatPrice : chargedItemVat)
    : 0;

  // Invoice-level gross: VAT-registered (and non-deductible) = item net + invoice
  // VAT; folded = the sum of the items' gross (net + folded VAT). An explicit
  // gross must equal it to the cent.
  // Compared in whole cents: each amount is rounded half-up (sign-symmetric,
  // roundMoney) to cents before summing, so 1.005 counts as 1.01.
  const cents = (value: number) => Math.round(roundMoney(value) * 100);
  const foldedItemGross = !isVatRegistered && hasItems
    ? foldedPurchaseGross(items.map((item, index) => ({ ...item, vat_amount: itemAmounts[index]!.vat })))
    : roundMoney(itemNet + itemVat);
  if (foldedItemGross == null) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: check the folded gross against the net and VAT on each line." };
  }
  const expectedGross = isVatRegistered ? (cents(itemNet) + cents(vat)) / 100 : foldedItemGross;
  const gross = grossPrice !== undefined ? grossPrice : expectedGross;
  if (hasItems && grossPrice !== undefined && cents(grossPrice) !== cents(expectedGross)) {
    return {
      ok: false,
      code: "purchase_totals_mismatch",
      message: `Purchase invoice totals mismatch: explicit gross_price ${grossPrice} differs from ` +
        (isVatRegistered ? `the item net ${itemNet} + invoice VAT ${vat} = ${expectedGross}` : `the items' gross ${expectedGross}`) +
        ". Fix the item net amounts / VAT rates or the invoice totals.",
    };
  }

  // When explicit VAT differs from item-computed VAT (rounding), adjust
  // project_no_vat_gross_price on the last item so the API computes matching totals.
  let lastItemGross: number | undefined;
  const vatDiff = vatPrice !== undefined ? (cents(vatPrice) - cents(chargedItemVat)) / 100 : 0;
  if (items?.length && isVatRegistered && vatDiff !== 0 && !purchaseVatResidueAllowed(items, vatDiff)) {
    const ordinaryRows = items.filter(item => !isReversed(item)).length;
    if (Math.abs(vatDiff) > ordinaryRows / 100) {
      return {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: explicit vat_price ${vatPrice} differs from the item-computed VAT ${chargedItemVat} ` +
          `by ${vatDiff}, more than the ${ordinaryRows / 100} rounding tolerance for ${ordinaryRows} ordinary item(s)` +
          `${chargedItemVat !== itemVat ? " (reverse-charge items carry no invoice VAT)" : ""}. ` +
          "Fix the item net amounts / VAT rates or the invoice totals.",
      };
    }
    const lastItem = items[items.length - 1]!;
    if (isReversed(lastItem)) {
      return {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: the invoice VAT ${vatPrice} differs from the ordinary rows' VAT ${chargedItemVat} by ${vatDiff}, ` +
          "and the last row is reverse charge, which cannot absorb a rounding residue. Put an ordinary row last or fix the totals.",
      };
    }
    return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: only a taxed final row may absorb the VAT residue." };
  }
  if (items?.length && isVatRegistered && vatDiff !== 0) {
    const last = itemAmounts?.[items.length - 1];
    if (!last) return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: missing last row amounts." };
    // The request may supply only a unit price. Use the same extended net
    // that contributed to the header, including for credit notes.
    lastItemGross = (cents(last.net) + cents(last.vat) + cents(vatDiff)) / 100;
  }
  if (isVatRegistered && hasItems) {
    const rows = items.map((item, index) => {
      const { net, vat } = itemAmounts[index]!;
      return index === items.length - 1 && lastItemGross !== undefined
        ? { ...item, total_net_price: net, project_no_vat_gross_price: lastItemGross, vat_amount: roundMoney(lastItemGross - net) }
        : { ...item, total_net_price: net, vat_amount: vat };
    });
    if (!chargedVatAgrees(rows, vat)) {
      return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: check each item's net, VAT and gross against the invoice." };
    }
  }

  if (!isForeignCurrency) {
    if (!baseMatchesDocument(data, itemNet, vat, gross)) {
      return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice EUR base amounts must match the corresponding invoice amounts to the cent." };
    }
    return { ok: true, vat, gross, ...(lastItemGross !== undefined ? { lastItemGross } : {}) };
  }

  const rate = data.currency_rate!;
  const net = roundMoney(itemNet);
  // currency_rate is FOREIGN units per 1 EUR, so EUR = foreign / rate.
  const baseGross = data.base_gross_price ?? purchaseEuroAmount(gross, rate);
  if (baseGross == null) return { ok: false, code: "purchase_totals_mismatch", message: "Check the foreign gross amount and exchange rate." };
  // With an explicit EUR gross (actual settlement), split it in the
  // invoice's own net/gross proportion rather than re-deriving net from
  // the nominal rate — otherwise a 0-VAT invoice gets a phantom base VAT.
  const baseNet = data.base_net_price ?? (
    data.base_gross_price !== undefined && gross !== 0
      ? roundMoneyExact([net, baseGross], [gross])
      : purchaseEuroAmount(net, rate)
  );
  if (baseNet == null) return { ok: false, code: "purchase_totals_mismatch", message: "Check the foreign net amount and exchange rate." };
  // Derive base_vat as the residual of base_gross − base_net so the trio
  // reconciles exactly (base_net + base_vat === base_gross). Rounding net,
  // vat, and gross independently against the rate can leave them off by a
  // cent, which fails API sum validation or re-trips currency rounding.
  const baseVat = data.base_vat_price ?? roundMoney(baseGross - baseNet);

  // The EUR base of an amount cannot have the opposite sign of the amount.
  // Only opposite NONZERO signs are refused: a non-VAT invoice posts VAT 0
  // while its informational base VAT may be positive.
  const oppositeSigns = (base: number, nominal: number) => !purchaseBaseAmountAgrees(currency, base, nominal);
  const mismatched = [
    oppositeSigns(baseNet, net) ? `base_net_price ${baseNet} vs net ${net}` : undefined,
    oppositeSigns(baseVat, vat) ? `base_vat_price ${baseVat} vs vat_price ${vat}` : undefined,
    oppositeSigns(baseGross, gross) ? `base_gross_price ${baseGross} vs gross_price ${gross}` : undefined,
  ].filter((entry): entry is string => entry !== undefined);
  if (mismatched.length > 0) {
    return {
      ok: false,
      code: "purchase_base_sign_mismatch",
      message: `Purchase invoice base (EUR) amounts have the opposite sign of the document-currency amounts: ${mismatched.join(", ")}. ` +
        "Fix the base_* amounts or the invoice totals.",
    };
  }

  if (!purchaseBaseTotalsAgree(baseNet, baseVat, baseGross)) {
    return {
      ok: false,
      code: "purchase_totals_mismatch",
      message: "Purchase invoice EUR base net and VAT must add up to the EUR base gross to the cent.",
    };
  }
  if (!foreignBaseAgrees({ currency_rate: rate, base_net_price: baseNet, base_vat_price: baseVat, base_gross_price: baseGross },
    items ?? [], prices?.nets ?? [], net, gross)) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Check EUR rows, net/VAT split and exchange rate. Use the ECB rate of the invoice date and omit the base_* amounts; bank reconciliation books the difference to the EUR paid. For a credit note or a prepaid invoice, ask the owner which date applies." };
  }

  return {
    ok: true,
    vat,
    gross,
    ...(lastItemGross !== undefined ? { lastItemGross } : {}),
    base: { net: baseNet, vat: baseVat, gross: baseGross },
  };
}

/**
 * Item net/VAT the API is expected to compute on create: net from
 * total_net_price (else unit price × quantity), VAT from
 * project_no_vat_gross_price when set, else net × the dropdown rate.
 */
export function predictPurchaseItemAmounts(items: readonly PurchaseInvoiceItem[]): PurchaseItemAmounts[] {
  return items.map(item => {
    const net = purchaseItemNet(item) ?? 0;
    const vat = item.project_no_vat_gross_price != null
      ? roundMoney(item.project_no_vat_gross_price - net)
      : roundMoneyExact([net, parseVatRateDropdown(item.vat_rate_dropdown)], [100]);
    return { net, vat };
  });
}

/**
 * RIK refuses a purchase invoice whose items all have price 0 (live-verified
 * 2026-12-06: 409 "At least one item must have nonzero price"); +0.50 / −0.50
 * rows with gross 0 are accepted. Refused before any write instead.
 */
export function purchaseItemsAllZeroPriceRefusal(
  items: readonly PurchaseInvoiceItem[] | undefined,
): Extract<PurchaseInvoiceTotalsResolution, { ok: false }> | undefined {
  if (!items || items.length === 0) return undefined;
  const amounts = predictPurchaseItemAmounts(items);
  const allZero = items.every((item, index) =>
    sameCents(amounts[index]!.net, 0) && sameCents(item.project_no_vat_gross_price ?? 0, 0));
  if (!allZero) return undefined;
  return {
    ok: false,
    code: "purchase_items_all_zero_price",
    message: "RIK requires at least one purchase invoice item with a nonzero price; every item here has price 0. Nothing was created.",
  };
}

/**
 * Pre-write check of createAndSetTotals' totals rules on predicted item
 * amounts. Call it before any mutation (supplier creation, upload, create) so
 * totals the API would refuse after create cause zero writes.
 */
export function previewPurchaseInvoiceTotals(
  data: CreatePurchaseInvoiceData,
  vatPrice: number | undefined,
  grossPrice: number | undefined,
  isVatRegistered: boolean,
  accounts?: readonly Account[],
): PurchaseInvoiceTotalsResolution {
  if (!isVatRegistered && data.items?.some(hasVatAccountFields)) {
    const { totals: nonDeductible } = resolveNonDeductibleIntended(data, vatPrice, grossPrice, accounts);
    return nonDeductible.ok ? purchaseItemsAllZeroPriceRefusal(data.items) ?? nonDeductible : nonDeductible;
  }
  const normalizedItems = normalizeItemsForNonVat(data.items, isVatRegistered, grossPrice);
  const totals = resolvePurchaseInvoiceTotals({
    data,
    vatPrice,
    grossPrice,
    isVatRegistered,
    items: normalizedItems,
    itemAmounts: normalizedItems ? predictPurchaseItemAmounts(normalizedItems) : undefined,
  });
  // After the totals rules, so a totals mismatch keeps its more specific code.
  return totals.ok ? purchaseItemsAllZeroPriceRefusal(data.items) ?? totals : totals;
}

type TotalsFailure = Extract<PurchaseInvoiceTotalsResolution, { ok: false }>;
type TotalsSuccess = Extract<PurchaseInvoiceTotalsResolution, { ok: true }>;

/**
 * P1 (GitHub #63): a non-VAT invoice whose items carry a VAT account must be
 * the proven non-deductible form before anything is written. Returns the
 * totals and the intended rows after the last-row residue (the immutable
 * baseline createAndSetTotals writes and compares against).
 */
export function resolveNonDeductibleIntended(
  data: CreatePurchaseInvoiceData,
  vatPrice: number | undefined,
  grossPrice: number | undefined,
  accounts: readonly Account[] | undefined,
): { ok: true; totals: TotalsSuccess; rows: PurchaseInvoiceItem[] } | { ok: false; totals: TotalsFailure } {
  const items = data.items;
  if (classifyNonVatInvoiceForm(items, accounts) !== "non_deductible") {
    return {
      ok: false,
      totals: {
        ok: false,
        code: "nonvat_form_unproven",
        message: "Non-VAT purchase invoice items carry a VAT account but are not the proven non-deductible form " +
          "(VAT account and dimension = the item's cost account and dimension, a non-VAT chart account, article 11, one rate). Nothing was created.",
      },
    };
  }
  const totals = resolvePurchaseInvoiceTotals({
    data, vatPrice, grossPrice, isVatRegistered: false, nonDeductible: true, items, itemAmounts: predictPurchaseItemAmounts(items),
  });
  if (!totals.ok) return { ok: false, totals };
  const last = items[items.length - 1]!;
  const suppliedOverride = last.project_no_vat_gross_price ?? null;
  // The residue is never placed on a caller-supplied override (it would rewrite it).
  if (totals.lastItemGross !== undefined && suppliedOverride !== null &&
      !sameCents(totals.lastItemGross, suppliedOverride)) {
    return {
      ok: false,
      totals: {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: the invoice VAT differs from the item VAT and the last item's supplied project_no_vat_gross_price ${suppliedOverride} ` +
          "would have to change; it is never rewritten. Fix the item amounts or the invoice totals.",
      },
    };
  }
  const rows = totals.lastItemGross !== undefined
    ? [...items.slice(0, -1), { ...last, project_no_vat_gross_price: totals.lastItemGross }]
    : [...items];
  const net = roundMoney(predictPurchaseItemAmounts(rows).reduce((sum, entry) => sum + entry.net, 0));
  const proof = proveNonDeductibleInvoice(rows, {
    net_price: net,
    vat_price: totals.vat,
    gross_price: totals.gross,
    cl_currencies_id: data.cl_currencies_id,
    currency_rate: data.currency_rate,
    base_net_price: data.base_net_price,
    base_vat_price: data.base_vat_price,
    base_gross_price: data.base_gross_price,
  }, accounts, { intended: true });
  if (!proof.ok) {
    return {
      ok: false,
      totals: { ok: false, code: "purchase_totals_mismatch", message: `Purchase invoice totals mismatch (non-deductible VAT form): ${proof.reason}. Nothing was created.` },
    };
  }
  return { ok: true, totals, rows };
}
