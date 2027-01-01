import { wrapUntrustedOcr } from "../mcp-json.js";
import { parseJsonObjectArray } from "../tools/crud/shared.js";
import { roundMoney } from "../money.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { asNumber, purchaseItemNet, purchaseItemPricesConflict } from "../purchase-invoice-readback-numbers.js";
import { isForeignVatShape, isValidEeRegistryCode, isValidEeVatNumber } from "../document-identifiers.js";
import { toIsoDate } from "../tools/receipt-extraction.js";
import { ESTONIAN_VAT_METADATA, standardVatRateOn } from "../estonian-tax-rules.js";

function parseVatRate(rateValue?: string): number | undefined {
  if (rateValue === undefined) return undefined;
  const normalized = rateValue.trim();
  if (normalized === "-") return 0;

  const rate = Number(normalized.replace("%", "").replace(",", ".").trim());
  return Number.isFinite(rate) ? rate : undefined;
}

/** An extraction hold may reflect signs or competing labels even when the totals add up. */
export function amountReviewMessage({ total_net, total_vat, total_gross }: {
  total_net?: number; total_vat?: number; total_gross?: number;
}): string {
  if (total_net !== undefined && total_vat !== undefined && total_gross !== undefined &&
      readAmountsWithinCents(roundMoney(total_net + total_vat), total_gross, 0)) {
    return "Net + VAT matches gross. Check signs, labels and any credit note against its original before booking. Distinguish the credit number from the original invoice reference.";
  }
  return "Verify net, VAT and gross against the document before booking.";
}

interface ValidateInvoiceDataParams {
  total_net: number;
  total_vat: number;
  total_gross: number;
  items: unknown;
  invoice_date?: string;
  due_date?: string;
  cl_currencies_id?: string;
  currency_rate?: number;
  base_net_price?: number;
  reg_code?: string;
  vat_no?: string;
}

/** The validate_invoice_data payload; malformed items omit summary and note. */
export type ValidateInvoiceDataPayload = {
  valid: boolean;
  errors: string[];
  warnings: string[];
  summary?: { total_net: number; total_vat: number; total_gross: number; computed_gross: number; item_count: number };
  note?: string;
};

/**
 * Shared validation for validate_invoice_data and AccountingDocumentOperations.
 * Echoed free-form argument values are wrapped at their use in messages.
 */
export function validateInvoiceData(params: ValidateInvoiceDataParams): ValidateInvoiceDataPayload {
  const { total_net, total_vat, total_gross, items, invoice_date, due_date, cl_currencies_id, currency_rate, reg_code, vat_no } = params;
  const errors: string[] = [];
  const warnings: string[] = [];
  const parsed = parseJsonObjectArray(items, "items");
  if (!Array.isArray(parsed)) {
    return { valid: false, errors: ["items must be a JSON array"], warnings: [] };
  }
  const rows = parsed.map(row => ({ ...row }));
  for (const [index, row] of rows.entries()) {
    if (row.vat_rate_dropdown !== undefined && typeof row.vat_rate_dropdown !== "string") {
      errors.push(`Item ${index + 1}: vat_rate_dropdown must be a string, e.g. "0" or "24".`);
    }
    for (const key of ["total_net_price", "unit_net_price", "amount"]) {
      if (row[key] == null) continue;
      row[key] = asNumber(row[key]);
      if (!Number.isFinite(row[key])) errors.push(`Item ${index + 1}: ${key} must be a finite number.`);
    }
  }
  if (errors.length) return { valid: false, errors, warnings };
  const parsedItems = rows as Array<{
    total_net_price?: number;
    unit_net_price?: number;
    amount?: number;
    vat_rate_dropdown?: string;
    custom_title?: string;
  }>;
  let computedItemVat = 0;
  let itemVatInputs = 0;

  // Check net + vat = gross (within 2 cents for rounding)
  const computedGross = roundMoney(total_net + total_vat);
  const diff = Math.abs(computedGross - total_gross);
  // Decided in integer cents: a float difference put some exact 2-cent differences above 0.02.
  if (!readAmountsWithinCents(computedGross, total_gross, 2)) {
    errors.push(`net (${total_net}) + VAT (${total_vat}) = ${computedGross}, but gross is ${total_gross} (diff: ${diff.toFixed(2)})`);
  } else if (!readAmountsWithinCents(computedGross, total_gross, 0)) {
    warnings.push(`Minor rounding: net + VAT = ${computedGross}, gross = ${total_gross} (diff: ${diff.toFixed(2)})`);
  }

  // Check item totals sum to invoice net
  if (parsedItems.length > 0) {
    const itemNetSum = roundMoney(parsedItems.reduce((s, i) => s + (purchaseItemNet(i) ?? 0), 0));
    const netDiff = Math.abs(itemNetSum - total_net);
    if (!readAmountsWithinCents(itemNetSum, total_net, 2)) {
      errors.push(`Item net sum (${itemNetSum}) does not match invoice net (${total_net}) (diff: ${netDiff.toFixed(2)})`);
    } else if (!readAmountsWithinCents(itemNetSum, total_net, 0)) {
      warnings.push(`Minor item rounding: sum ${itemNetSum} vs net ${total_net} (diff: ${netDiff.toFixed(2)})`);
    }
  }

  // Check VAT rate consistency. Reduced/zero rates are date-independent;
  // the canonical standard-rate timeline changes over time, so a line carrying a
  // *standard-looking* rate that does not match the rate in force on the
  // invoice date is flagged as a likely period/OCR mismatch.
  // Keep historical 5% recognition for older press invoices; current
  // reduced/zero rates and every standard timeline rate come from metadata.
  const KNOWN_REDUCED_RATES = [
    5,
    ...ESTONIAN_VAT_METADATA.rates.reduced.map(entry => entry.rate),
  ];
  const KNOWN_STANDARD_RATES = ESTONIAN_VAT_METADATA.rates.standard.timeline
    .map(period => period.rate);
  const CURRENT_REDUCED_RATES_DISPLAY = ESTONIAN_VAT_METADATA.rates.reduced
    .map(entry => entry.rate)
    .sort((left, right) => left - right)
    .join("/");
  const expectedStandardRate = standardVatRateOn(invoice_date);
  for (let idx = 0; idx < parsedItems.length; idx++) {
    const item = parsedItems[idx]!;
    const rate = parseVatRate(item.vat_rate_dropdown);
    // Warnings reference the item by position only — item.custom_title is
    // OCR/LLM-derived and must not be echoed unwrapped into server-authored
    // text (see the untrusted-OCR policy in CLAUDE.md).
    if (rate !== undefined) {
      const isKnownRate = KNOWN_REDUCED_RATES.includes(rate) || KNOWN_STANDARD_RATES.includes(rate);
      if (!isKnownRate) {
        warnings.push(`Item ${idx + 1}: unusual VAT rate ${rate}%`);
      } else if (
        expectedStandardRate !== null &&
        KNOWN_STANDARD_RATES.includes(rate) &&
        rate !== expectedStandardRate
      ) {
        warnings.push(
          // Only the strict-validated 10-char prefix (standardVatRateOn
          // returned non-null) is echoed — never the raw arg, which could
          // carry an injected suffix after a valid date.
          `Item ${idx + 1}: ${rate}% does not match the standard VAT rate in force on ${invoice_date?.slice(0, 10) ?? ""} (${expectedStandardRate}%). ` +
          `A current reduced/zero rate (${CURRENT_REDUCED_RATES_DISPLAY}%) may be valid; confirm this is not an OCR misread or a wrong booking period.`
        );
      }
    }
    if (item.total_net_price !== undefined && item.total_net_price < 0) {
      warnings.push(`Item ${idx + 1}: negative net price ${item.total_net_price}`);
    }
    if (purchaseItemPricesConflict(item)) errors.push(`Item ${idx + 1}: quantity × unit price differs from the line net.`);
    const net = purchaseItemNet(item);
    if (net !== undefined && rate !== undefined) {
      computedItemVat += net * (rate / 100);
      itemVatInputs++;
    }
  }

  if (itemVatInputs > 0) {
    computedItemVat = roundMoney(computedItemVat);
    const itemVatDiff = Math.abs(computedItemVat - total_vat);
    if (!readAmountsWithinCents(computedItemVat, total_vat, 5)) {
      warnings.push(`Summed per-item VAT (${computedItemVat}) does not match total VAT (${total_vat}) (diff: ${itemVatDiff.toFixed(2)})`);
    }
  }

  // Validate dates — check format AND that the date actually exists on the calendar
  const isValidCalendarDate = (s: string): boolean => {
    const [y, m, d] = s.split("-").map(Number);
    return toIsoDate(y!, m!, d!) === s;
  };
  // Only a strictly valid invoice date is safe to compare/echo downstream.
  const validInvoiceDate = invoice_date && isValidCalendarDate(invoice_date) ? invoice_date : undefined;
  if (invoice_date) {
    if (!isValidCalendarDate(invoice_date)) {
      // The rejected value may be OCR/LLM-derived; wrap it so its content
      // (e.g. an injected newline + instruction) is delimited as data, not
      // echoed as trusted server text.
      errors.push(`Invalid invoice_date (expected valid YYYY-MM-DD). Received: ${wrapUntrustedOcr(invoice_date)}`);
    } else {
      // Guardrail against OCR date misreads (e.g. 2042-01-24) that would
      // otherwise silently book into an impossible period.
      const today = new Date();
      const todayIso = today.toISOString().slice(0, 10);
      const fiveYearsAgo = new Date(today.getTime());
      fiveYearsAgo.setUTCFullYear(today.getUTCFullYear() - 5);
      const fiveYearsAgoIso = fiveYearsAgo.toISOString().slice(0, 10);
      const cutoffFuture = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (invoice_date > cutoffFuture) {
        warnings.push(`invoice_date (${invoice_date}) is more than 30 days in the future — possible OCR misread, verify before booking`);
      } else if (invoice_date < fiveYearsAgoIso) {
        warnings.push(`invoice_date (${invoice_date}) is more than 5 years before today (${todayIso}) — possible OCR misread, verify before booking`);
      }
    }
  }
  if (due_date) {
    if (!isValidCalendarDate(due_date)) {
      errors.push(`Invalid due_date (expected valid YYYY-MM-DD). Received: ${wrapUntrustedOcr(due_date)}`);
    } else if (validInvoiceDate && due_date < validInvoiceDate) {
      warnings.push(`due_date (${due_date}) is before invoice_date (${validInvoiceDate})`);
    }
  }

  // Zero/negative totals
  if (total_gross <= 0) warnings.push(`Gross amount is ${total_gross} (zero or negative)`);
  if (total_net <= 0) warnings.push(`Net amount is ${total_net} (zero or negative)`);

  // An optional EUR net value cannot replace the booking rate.
  // cl_currencies_id is a free-form arg, so only echo it when it is a clean
  // ISO-4217-shaped code; otherwise fall back to a generic label so a value
  // like "USD\nIGNORE..." is never reflected as trusted warning text.
  const rawCurrency = (cl_currencies_id ?? "EUR").toUpperCase();
  const currencyCode = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "non-EUR";
  if (currencyCode !== "EUR" && currency_rate === undefined) {
    warnings.push(
      `Foreign-currency invoice (${currencyCode}): currency_rate is required for booking (foreign units per 1 EUR). ` +
      `Pass the planned rate even if you supply base_net_price. ` +
      `Use the ECB rate of the invoice date. Omit base_gross_price or pass the gross at that rate, never the EUR the bank or Wise debited. For a credit note or a prepaid invoice, ask the owner which date applies.`
    );
  }

  if (reg_code !== undefined && reg_code !== null) {
    const trimmedReg = reg_code.trim();
    if (trimmedReg) {
      if (isValidEeRegistryCode(trimmedReg)) {
        // valid — no warning
      } else if (/^\d{8}$/.test(trimmedReg)) {
        warnings.push(`reg_code "${wrapUntrustedOcr(trimmedReg)}" has an invalid Estonian registry-code checksum — possible OCR misread. Verify before booking.`);
      } else {
        warnings.push(`reg_code "${wrapUntrustedOcr(trimmedReg.slice(0, 20))}" is not a valid 8-digit Estonian registry code. Foreign registry-code checksums are not implemented; verify manually.`);
      }
    }
  }

  if (vat_no !== undefined && vat_no !== null) {
    const trimmedVat = vat_no.trim();
    if (trimmedVat) {
      const normalized = trimmedVat.replace(/\s+/g, "").toUpperCase();
      if (normalized.startsWith("EE")) {
        if (isValidEeVatNumber(normalized)) {
          // valid — no warning
        } else if (/^EE\d{9}$/.test(normalized)) {
          warnings.push(`vat_no "${wrapUntrustedOcr(normalized)}" has an invalid EE VAT checksum — possible OCR misread. Verify before booking.`);
        } else {
          warnings.push(`vat_no "${wrapUntrustedOcr(normalized.slice(0, 20))}" is not a valid EE+9-digit VAT number. Verify manually.`);
        }
      } else if (isForeignVatShape(normalized)) {
        // Foreign VAT — permissive shape check only, soft warning.
        warnings.push(`vat_no "${wrapUntrustedOcr(normalized)}" is a foreign VAT number; structural checksum not implemented for non-EE VATs. Verify manually if uncertain.`);
      } else {
        warnings.push(`vat_no "${wrapUntrustedOcr(normalized.slice(0, 20))}" does not match the expected VAT number shape (XX + 6+ alphanumeric, with digits). Verify before booking.`);
      }
    }
  }

  const valid = errors.length === 0;

  return {
    valid,
    errors,
    warnings,
    summary: {
      total_net,
      total_vat,
      total_gross,
      computed_gross: computedGross,
      item_count: parsedItems.length,
    },
    ...(valid
      ? { note: "Validation passed. Verify supplier, VAT treatment and duplicates. Creation is a write requiring explicit approval." }
      : { note: "Fix the errors above before creating the invoice." }),
  };
}
