import type { Account, CreatePurchaseInvoiceData, PurchaseInvoice, PurchaseInvoiceItem } from "../types/api.js";
import { invoiceDeletionClear } from "../purchase-invoice-status.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { normalizeItemsForNonVat, previewPurchaseInvoiceTotals } from "../purchase-invoice-totals.js";
import { expectedPurchaseItems } from "./expected-purchase-items.js";
import { applyPurchaseItemStructuralDefaults, classifyNonVatInvoiceForm } from "../tools/purchase-vat-defaults.js";
import { parseVatRateDropdown, quotedEuroAmount, roundMoney, roundMoneyExact } from "../money.js";
import { asNumber, chargedVatAgrees, numericPurchaseDraft, purchaseVatResidueAllowed, READBACK_MONEY_FIELDS, READBACK_NUMERIC_FIELDS, samePurchaseCents, verifiedPurchaseNets } from "../purchase-invoice-readback-numbers.js";

/** sha256 of the canonical created draft (§5.5): what the owner approved and confirm compares before register. */
export { draftFingerprint } from "../purchase-invoice-draft-fingerprint.js";

/**
 * Field-aware equality: money in whole cents, unit prices and other numeric fields exact, and every other field (invoice number,
 * reference, IBAN, notes, titles, …) exact after trimming a string, never coerced to a number.
 */
const sameValue = (key: string, expectedRaw: unknown, actualRaw: unknown): boolean => {
  if (READBACK_MONEY_FIELDS.has(key) || READBACK_NUMERIC_FIELDS.has(key)) {
    const expected = asNumber(expectedRaw);
    const actual = asNumber(actualRaw);
    if (typeof expected !== "number" || typeof actual !== "number") return false;
    return READBACK_MONEY_FIELDS.has(key) ? samePurchaseCents(expected, actual) : expected === actual;
  }
  if (typeof expectedRaw === "string" && typeof actualRaw === "string") return expectedRaw.trim() === actualRaw.trim();
  if (typeof expectedRaw === "object" && expectedRaw !== null && typeof actualRaw === "object" && actualRaw !== null) {
    return canonicalPlanJson(stripUndefinedDeep(expectedRaw)) === canonicalPlanJson(stripUndefinedDeep(actualRaw));
  }
  return expectedRaw === actualRaw;
};

/** A returned null or "" counts as absent, like an omitted field. */
const isAbsent = (value: unknown) => value === undefined || value === null || value === "";

/**
 * §5.5 readback, deny by default: header fields that may differ from the approved write model. Every other field the
 * readback carries, known or new, must equal the model (or, where the model has none, be absent or a listed default),
 * and every field the model or the predictor expects must be present: the live GET returns every material header and
 * item field (live presence check 2026-10-18), so an omitted one fails closed.
 */
const READBACK_HEADER_ALLOWED_TO_DIFFER: ReadonlySet<string> = new Set([
  "id", // server id of the new draft
  "status", "payment_status", "registered", "register_date", "is_deleted", // registration and payment state register itself sets
  "journals", "settlements", "transactions", "bank_payment_orders_id", // ledger and payment links the server fills in
  "insert_date", "modified_at", // server timestamps
  "base_document_files_id", "is_xls_imported", // document/attachment metadata (the source upload, the import origin)
]);
const READBACK_ITEM_ALLOWED_TO_DIFFER: ReadonlySet<string> = new Set([
  "id", // server id of the item row
  "unit", // the quantity's unit label: no posting effect (the amounts are compared)
]);

/**
 * The values the API returns for a field the approved model leaves out. Expected absent means read back absent
 * (undefined, null, "") or one of these; anything else, on any field, is a mismatch.
 */
const READBACK_HEADER_DEFAULTS: Readonly<Record<string, readonly unknown[]>> = {
  term_days: [0], currency_rate: [1], paid_in_cash: [false], overdue_charge: [0],
};

function readbackFieldMatches(key: string, expected: unknown, actual: unknown, defaults: readonly unknown[], alternatives: readonly unknown[]): boolean {
  if (isAbsent(expected)) return isAbsent(actual) || defaults.some((entry) => sameValue(key, entry, actual));
  return !isAbsent(actual) && [expected, ...alternatives].some((entry) => sameValue(key, entry, actual));
}

/** Fields of `actual` or `expected`, minus those allowed to differ, that do not match. */
function recordMismatches(
  expected: Record<string, unknown>, actual: Record<string, unknown>, allowed: ReadonlySet<string>, defaultsOf: (key: string) => readonly unknown[],
  alternativesOf: (key: string) => readonly unknown[] = () => [],
): string[] {
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((key) => !allowed.has(key));
  return keys.filter((key) => !readbackFieldMatches(key, expected[key], actual[key], defaultsOf(key), alternativesOf(key)));
}

/**
 * Item net/VAT at binary-float rounding (roundMoney(unit × quantity), roundMoney(net × rate / 100)). How RIK rounds
 * an exact half-cent tie is not observed live, so a server-derived amount may read back at either rounding; on any
 * other input both predictions are equal.
 */
function floatItemAmounts(items: readonly PurchaseInvoiceItem[]): Array<{ net: number; vat: number }> {
  return items.map(item => {
    const net = item.total_net_price ?? (item.unit_net_price !== undefined ? roundMoney(item.unit_net_price * (item.amount ?? 1)) : 0);
    const vat = item.project_no_vat_gross_price != null
      ? roundMoney(item.project_no_vat_gross_price - net)
      : roundMoney(net * parseVatRateDropdown(item.vat_rate_dropdown) / 100);
    return { net, vat };
  });
}

/**
 * §5.5: the fields of the created draft, as read back, that differ from the approved write model, deny by default:
 * every header and item field (item count and order included) except the allowlists above. The expected write is what
 * createAndSetTotals sends (non-VAT item normalisation, last-item gross residue, the #62 structural defaults); the
 * server-derived amounts (invoice net/VAT/gross and base amounts, item VAT, VAT rate, unit and base net) are predicted
 * from it with the repo's own amount predictor and must be read back.
 */
export function draftReadbackMismatches(
  draft: PurchaseInvoice, model: CreatePurchaseInvoiceData, totals: { vatPrice?: number; grossPrice?: number }, isVatRegistered: boolean,
  accounts?: readonly Account[],
): string[] {
  if (!invoiceDeletionClear(draft)) return ["is_deleted"];
  const preview = previewPurchaseInvoiceTotals(model, totals.vatPrice, totals.grossPrice, isVatRegistered, accounts);
  const nonDeductible = !isVatRegistered && classifyNonVatInvoiceForm(model.items, accounts) === "non_deductible";
  const normalized = normalizeItemsForNonVat(model.items, isVatRegistered, totals.grossPrice, nonDeductible);
  const { items: expectedItems, amounts: exactAmounts } = expectedPurchaseItems(normalized, preview);
  const exactNet = roundMoney(exactAmounts.reduce((sum, entry) => sum + entry.net, 0));
  const floatAmounts = floatItemAmounts(expectedItems);
  const floatNet = roundMoney(floatAmounts.reduce((sum, entry) => sum + entry.net, 0));
  const expectedVat = preview.ok ? preview.vat : totals.vatPrice;
  const expectedGross = preview.ok ? preview.gross : totals.grossPrice;
  const base = preview.ok ? preview.base : undefined;
  // One net rounding for the whole draft: a tie may read back at either rounding, but the header and every line must
  // agree on it. The approved gross and VAT pick the rounding, never the values GET returns. In the real flows this is
  // always exact: createAndSetTotals sends exact line nets and a passing preview forces gross − VAT = exact net, so
  // the float branch only covers callers that skipped the preview. createWithTotalsPatch's create-time check is looser
  // (per field); this stricter check runs after it.
  const useFloatNet = floatNet !== exactNet && expectedGross !== undefined && expectedVat !== undefined
    && roundMoney(expectedGross - expectedVat) === floatNet;
  const amounts = useFloatNet ? floatAmounts : exactAmounts;
  const expectedNet = useFloatNet ? floatNet : exactNet;

  const { items: draftItems, ...draftHeader } = draft;
  const { items: _modelItems, ...modelHeader } = model;
  const expectedHeader: Record<string, unknown> = {
    ...modelHeader, net_price: expectedNet, vat_price: expectedVat, gross_price: expectedGross,
    // EUR base amounts mirror the totals; foreign ones are the preview's conversion.
    base_net_price: model.base_net_price ?? base?.net ?? expectedNet,
    base_vat_price: model.base_vat_price ?? base?.vat ?? expectedVat,
    base_gross_price: model.base_gross_price ?? base?.gross ?? expectedGross,
    // The create payload never sends payment_type: its first readback is the baseline, which draftFingerprint binds
    // at confirm, so a later change is draft_changed. A model that did send one is compared exactly.
    payment_type: (modelHeader as Record<string, unknown>).payment_type ?? draft.payment_type,
  };
  const fields = recordMismatches(expectedHeader, draftHeader as Record<string, unknown>, READBACK_HEADER_ALLOWED_TO_DIFFER,
    (key) => READBACK_HEADER_DEFAULTS[key] ?? []);
  // The approved gross and VAT must reconcile with the selected net.
  if (isVatRegistered && expectedGross !== undefined && expectedVat !== undefined
    && roundMoney(expectedGross - expectedVat) !== expectedNet && !fields.includes("net_price")) fields.push("net_price");

  const items = draftItems ?? [];
  if (items.length !== expectedItems.length) return [...fields, "items"];
  const rate = model.currency_rate ?? 1;
  // Live folded EUR rows clear the three VAT fields and may also clear the
  // redundant gross override. The header and cost row must still prove the
  // full gross was booked as expense.
  const foldedNulls = !isVatRegistered && expectedItems.length === 1
    && (model.cl_currencies_id ?? "EUR") === "EUR" && (draft.cl_currencies_id ?? "EUR") === "EUR"
    && expectedItems[0]!.vat_rate_dropdown === "-" && items[0]!.vat_rate_dropdown === "-"
    && expectedItems[0]!.cl_vat_articles_id === 11
    && (expectedItems[0]!.vat_rate == null || expectedItems[0]!.vat_rate === 0)
    && (expectedItems[0]!.vat_amount == null || expectedItems[0]!.vat_amount === 0)
    && [expectedItems[0]!, items[0]!].every(row => (row.vat_accounts_id ?? null) === null && (row.vat_accounts_dimensions_id ?? null) === null && (row.reversed_vat_id ?? null) === null)
    && preview.ok && preview.vat === 0 && draft.vat_price === 0
    && sameValue("gross_price", preview.gross, draft.gross_price)
    && sameValue("net_price", preview.gross, draft.net_price)
    && [expectedItems[0]!, items[0]!].every(row => sameValue("total_net_price", preview.gross, row.total_net_price))
    && sameValue("project_no_vat_gross_price", preview.gross, expectedItems[0]!.project_no_vat_gross_price)
    && (items[0]!.project_no_vat_gross_price === null
      || sameValue("project_no_vat_gross_price", preview.gross, items[0]!.project_no_vat_gross_price))
    && items[0]!.vat_amount === null && items[0]!.vat_rate === null && items[0]!.cl_vat_articles_id === null;
  expectedItems.map(applyPurchaseItemStructuralDefaults).forEach((item, index) => {
    const { net, vat } = amounts[index]!;
    const actual = items[index] as unknown as Record<string, unknown>;
    // Observed live (2026-10-26, Google reverse-charge rows): on a 0% row of a VAT-registered company the API
    // clears the VAT account and VAT article the create sent; with no VAT there is no VAT posting either way.
    const zeroRateNulls = isVatRegistered && item.vat_rate_dropdown === "0" && vat === 0
      && actual.vat_accounts_id === null && actual.cl_vat_articles_id === null && (actual.vat_accounts_dimensions_id ?? null) === null;
    // Observed live (5 invoices, 2025-02 to 2026-07): a "-" row of a VAT-registered company reads back with every VAT
    // field empty, next to taxed rows and on a negative discount row too. Only that whole shape is accepted.
    const noVatNulls = isVatRegistered && item.vat_rate_dropdown === "-" && actual.vat_rate_dropdown === "-" && !item.vat_rate
      && !item.vat_amount && vat === 0
      && (["vat_rate", "vat_amount", "vat_accounts_id", "vat_accounts_dimensions_id", "cl_vat_articles_id", "reversed_vat_id",
        "project_no_vat_gross_price"] as const).every((field) => actual[field] === null);
    // Observed live (2026-10-28, Tele2 94905034: net 483.07 at 24%, invoice VAT 115.93): on a VAT-registered row the
    // API ignores the residue's project_no_vat_gross_price, reads it back empty and keeps the item VAT at net × rate
    // (115.94); the invoice VAT stays the approved one (checked on the header). Only the last row carries the residue.
    const unabsorbedVat = roundMoneyExact([net, parseVatRateDropdown(item.vat_rate_dropdown)], [100]);
    const residueIgnored = isVatRegistered && preview.ok && preview.lastItemGross !== undefined && index === expectedItems.length - 1
      && purchaseVatResidueAllowed(expectedItems, unabsorbedVat - vat)
      && isAbsent(actual.project_no_vat_gross_price) && sameValue("vat_amount", unabsorbedVat, actual.vat_amount);
    const baseNet = item.base_total_net_price ?? quotedEuroAmount(net, rate);
    if (baseNet === undefined) {
      fields.push(`items[${index}].base_total_net_price`);
      return;
    }
    const expected: Record<string, unknown> = {
      ...item, total_net_price: net, vat_amount: vat,
      ...(residueIgnored ? { project_no_vat_gross_price: undefined, vat_amount: unabsorbedVat } : {}),
      vat_rate: item.vat_rate ?? parseVatRateDropdown(item.vat_rate_dropdown),
      base_total_net_price: baseNet,
      ...(foldedNulls ? { vat_amount: null, vat_rate: null, cl_vat_articles_id: null } : {}),
      ...(foldedNulls && actual.project_no_vat_gross_price === null ? { project_no_vat_gross_price: null } : {}),
      ...(zeroRateNulls ? { vat_accounts_id: null, cl_vat_articles_id: null, vat_accounts_dimensions_id: null } : {}),
      ...(noVatNulls ? { vat_rate: null, vat_amount: null, vat_accounts_id: null, vat_accounts_dimensions_id: null,
        cl_vat_articles_id: null, project_no_vat_gross_price: null } : {}),
    };
    // Not sent: the API leaves it empty or echoes the predicted value (live 2026-10-18: unit_net_price reads back null).
    const defaults = (field: string) => (field === "project_no_vat_gross_price" ? [roundMoney(net + vat)]
      : field === "unit_net_price" ? [roundMoneyExact([net], [item.amount ?? 1]), roundMoney(net / (item.amount ?? 1))] : []);
    // The line net follows the draft-wide rounding chosen above. Only the VAT of the same net may read back at the
    // float rounding of a tie. A foreign line's EUR base must be the exact conversion of that net.
    const float = floatAmounts[index]!;
    const alternatives = (field: string) => (field === "vat_amount" && float.net === net && !residueIgnored && !foldedNulls ? [float.vat] : []);
    for (const key of recordMismatches(expected, actual, READBACK_ITEM_ALLOWED_TO_DIFFER, defaults, alternatives)) fields.push(`items[${index}].${key}`);
  });
  if (!fields.length) {
    const numeric = numericPurchaseDraft(draft);
    if (!verifiedPurchaseNets(numeric.items ?? [], numeric.net_price, { allowDerivedUnit: true })) fields.push("items");
    if (isVatRegistered && !chargedVatAgrees(numeric.items ?? [], numeric.vat_price)) fields.push("vat_price");
  }
  return fields;
}
