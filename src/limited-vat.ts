/**
 * Limited taxpayer (piiratud maksukohustuslane, KMS § 21) monthly VAT on
 * services received from foreign businesses. Pure computation: candidate
 * selection, supplier classification, § 11 dates, EUR bases (frozen ECB
 * outcomes), per-line VAT, journal postings, and the idempotency state of the
 * month's `PKM-YYYY-MM` journal family. No IO here — the tool module reads and
 * writes.
 */
import { roundMoney, roundMoneyExact } from "./money.js";
import { numericPurchaseDraft, purchaseItemNet, samePurchaseCents, verifiedPurchaseNets } from "./purchase-invoice-readback-numbers.js";
import { replayApplicableFx, fxOutcomeKey, type FrozenFxOutcomes, type EcbRateRecord } from "./fx/ecb-rates.js";
import { standardVatRateOn } from "./estonian-tax-rules.js";
import { EX_SUPPLIER_TEXTS } from "./estonian-tax-rules-limited-vat.js";
import { invoiceDeletionClear } from "./purchase-invoice-status.js";
import type { Client, Journal, PurchaseInvoice, Transaction } from "./types/api.js";
import type { LimitedVatBookingRecord, LimitedVatStoreRecord, LimitedVatSupplierRecord } from "./company-vat-status.js";

/** EU member states other than Estonia (ISO 3166-1 alpha-3, as in `cl_code_country`). */
export const EU_COUNTRIES_EXCEPT_EST: ReadonlySet<string> = new Set(
  "AUT BEL BGR HRV CYP CZE DNK FIN FRA DEU GRC HUN IRL ITA LVA LTU LUX MLT NLD POL PRT ROU SVK SVN ESP SWE".split(" "),
);

/**
 * Financial-service suppliers (KMS § 10 lg 5 p 4) — banks, payment and
 * brokerage providers. Treated as excluded for this feature; the owner can
 * override per supplier with classification `counts`.
 */
const FINANCIAL_SERVICE_RE = /\b(wise|lightyear|revolut|paypal|stripe|klarna|swedbank|seb|lhv|luminor|n26|bank|pank|insurance|kindlustus)\b/iu;

export type SupplierClassification = "counts" | "excluded";

/** The supplier fields the decisions read (a resolved client or a preview client). */
export interface SupplierFacts {
  name?: string | null;
  cl_code_country?: string | null;
  invoice_vat_no?: string | null;
  cl_invoice_country?: string | null;
}

export type SupplierDecision =
  | { decision: "not_foreign" }
  | { decision: "counts"; source: "owner" }
  | { decision: "excluded"; source: "owner" | "financial_service" }
  | { decision: "estonian_registration" }
  /** An EX number (EU small-business scheme) that the owner has not decided about. */
  | { decision: "ex_unconfirmed" }
  | { decision: "unclassified" };

export function isForeignSupplier(client: SupplierFacts | null | undefined): boolean {
  const country = client?.cl_code_country?.trim().toUpperCase();
  return !!country && country !== "EST";
}

/**
 * EU small-business scheme: the registration number ends with "EX". It exempts
 * the buyer only when the supplier applies the exemption in Estonia (KMS § 21
 * lg 1, § 19 lg 1¹); the number alone may be valid in another country only.
 */
export function hasExSuffix(vatNumber: string | null | undefined): boolean {
  return exNumberOf(vatNumber) !== undefined;
}

/** The normalised EX number, or undefined for any other number. */
export function exNumberOf(vatNumber: string | null | undefined): string | undefined {
  const number = (vatNumber ?? "").replace(/\s+/g, "").toUpperCase();
  return number.endsWith("EX") ? number : undefined;
}

/**
 * Evidence that the foreign supplier is registered in Estonia (KMS § 21 lg 1
 * covers only businesses not registered here): an Estonian VAT number (EE…)
 * or an Estonian invoice country on the client.
 */
export function hasEstonianRegistrationEvidence(client: SupplierFacts | null | undefined): boolean {
  if (/^EE/i.test((client?.invoice_vat_no ?? "").replace(/\s+/g, ""))) return true;
  return client?.cl_invoice_country?.trim().toUpperCase() === "EST";
}

export function isFinancialServiceSupplier(name: string | null | undefined): boolean {
  return FINANCIAL_SERVICE_RE.test(name ?? "");
}

/**
 * The supplier decision for the monthly run. The owner classification (proposed in this run,
 * else stored) wins; financial-service suppliers default to excluded; anything
 * else is unclassified (a review item, never silently included or dropped).
 */
export function classifySupplier(
  client: SupplierFacts | undefined,
  ownerClassification: SupplierClassification | undefined,
): SupplierDecision {
  if (!isForeignSupplier(client)) return { decision: "not_foreign" };
  if (hasEstonianRegistrationEvidence(client)) return { decision: "estonian_registration" };
  if (ownerClassification === "counts") return { decision: "counts", source: "owner" };
  if (ownerClassification === "excluded") return { decision: "excluded", source: "owner" };
  if (hasExSuffix(client?.invoice_vat_no)) return { decision: "ex_unconfirmed" };
  if (isFinancialServiceSupplier(client?.name)) return { decision: "excluded", source: "financial_service" };
  return { decision: "unclassified" };
}

/**
 * Stored owner classifications by client id. For a supplier with an EX number
 * only a decision about this number and this month applies; otherwise the owner
 * is asked again.
 */
export function storedSupplierClassifications(
  records: readonly LimitedVatStoreRecord[],
  clients: ReadonlyArray<SupplierFacts & { id?: number }>,
  month?: string,
): Map<number, SupplierClassification> {
  const exNumbers = new Map(clients.map(client => [client.id, exNumberOf(client.invoice_vat_no)]));
  const map = new Map<number, SupplierClassification>();
  for (const record of records) {
    if (record.kind !== "supplier") continue;
    const { clients_id, classification, ex_number, month: decidedFor } = record as LimitedVatSupplierRecord;
    const current = exNumbers.get(clients_id);
    if (ex_number === current && (current === undefined || (month !== undefined && decidedFor === month))) map.set(clients_id, classification);
  }
  return map;
}

/** § 11 lg 1: the earliest of the invoice (supply) date and any linked payment date. */
export function serviceReceivedDate(invoiceDate: string, paymentDates: readonly string[]): string {
  return [invoiceDate, ...paymentDates.filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date))].sort()[0]!;
}

/**
 * The amount a linked bank transaction pays on `invoice`, in the invoice
 * currency: the sum of its distribution items to this invoice. Null when it
 * cannot be determined (no item for the invoice, a non-finite amount, or a
 * transaction / item currency other than the invoice currency).
 */
export function linkedPaymentAmount(transaction: Transaction, invoice: PurchaseInvoice): number | null {
  const invoiceCurrency = (invoice.cl_currencies_id ?? "EUR").toUpperCase();
  const transactionCurrency = (transaction.cl_currencies_id ?? "").toUpperCase();
  const items = (transaction.items ?? []).filter(item => item.relation_table === "purchase_invoices" && item.relation_id === invoice.id);
  if (items.length === 0 || transactionCurrency !== invoiceCurrency) return null;
  let cents = 0;
  for (const item of items) {
    if (item.cl_currencies_id && item.cl_currencies_id.toUpperCase() !== invoiceCurrency) return null;
    if (typeof item.amount !== "number" || !Number.isFinite(item.amount)) return null;
    cents += Math.round(item.amount * 100);
  }
  return cents / 100;
}

/**
 * Payments dated before the invoice date move the § 11 date only for the
 * prepaid part. `partial` = payments on the earliest date do not cover the
 * invoice gross
 * (invoice currency, integer cents, no tolerance); `unknown` = an early
 * payment's amount (or the gross) is not known, or its direction is not
 * proved: on an invoice every nonzero early amount must be positive; on a
 * credit note they must all share one sign (signed refunds or positive
 * magnitudes, never mixed). Undefined = no early payment, or the early
 * payments on the earliest date cover the whole gross.
 */
export function partialPrepayment(invoice: PurchaseInvoice, payments: readonly LimitedVatPayment[]): "partial" | "unknown" | undefined {
  const early = earlyPayments(invoice, payments);
  if (early.length === 0) return undefined;
  if (early.some(payment => payment.amount === null || !Number.isFinite(payment.amount))) return "unknown";
  if (typeof invoice.gross_price !== "number" || !Number.isFinite(invoice.gross_price)) return "unknown";
  const grossCents = Math.round(invoice.gross_price * 100);
  const cents = early.map(payment => Math.round(payment.amount! * 100)).filter(value => value !== 0);
  const allPositive = cents.every(value => value > 0);
  const allNegative = cents.every(value => value < 0);
  const directionProved = grossCents > 0 ? allPositive : grossCents < 0 ? allPositive || allNegative : cents.length === 0;
  if (!directionProved) return "unknown";
  const earliestDate = early.reduce((date, payment) => payment.date < date ? payment.date : date, early[0]!.date);
  const paidCents = Math.abs(early.filter(payment => payment.date === earliestDate)
    .reduce((sum, payment) => sum + Math.round(payment.amount! * 100), 0));
  return paidCents < Math.abs(grossCents) ? "partial" : undefined;
}

/** Payments dated before the invoice date (valid dates only). */
export function earlyPayments(invoice: PurchaseInvoice, payments: readonly LimitedVatPayment[]): LimitedVatPayment[] {
  return payments.filter(payment => /^\d{4}-\d{2}-\d{2}$/.test(payment.date) && payment.date < invoice.create_date);
}

export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

/** KMS § 38 lg 1: payment by the 20th of the following month. */
export function paymentDeadline(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number) as [number, number];
  const next = monthNumber === 12 ? `${year + 1}-01` : `${year}-${String(monthNumber + 1).padStart(2, "0")}`;
  return `${next}-20`;
}

export const limitedVatDocumentNumber = (month: string, delta?: number) =>
  delta === undefined ? `PKM-${month}` : `PKM-${month}-P${delta}`;

const TOLERANCE = 0.005;

/**
 * The foreign supplier already charged VAT (OSS / B2C treatment) — a review
 * item. Absolute values: a credit note with supplier VAT is held the same way.
 * Undefined means the amounts cannot be interpreted and must be reviewed.
 */
export function supplierChargedVat(invoice: PurchaseInvoice): boolean | undefined {
  // numericPurchaseDraft normalizes valid decimal strings. Remaining
  // non-numbers cannot prove zero VAT (NaN comparisons would return false).
  const unreadable = (value: unknown) => value != null && !Number.isFinite(value);
  if (invoice.net_price === null || invoice.gross_price === null ||
      [invoice.net_price, invoice.gross_price, invoice.vat_price].some(unreadable) ||
      invoice.items?.some(row => unreadable(row.vat_amount) || unreadable(row.project_no_vat_gross_price))) return undefined;
  if (Math.abs(invoice.vat_price ?? 0) > TOLERANCE) return true;
  if (invoice.gross_price != null && invoice.net_price != null && Math.abs(invoice.gross_price - invoice.net_price) > TOLERANCE) return true;
  return (invoice.items ?? []).some(item =>
    Math.abs(item.vat_amount ?? 0) > TOLERANCE ||
    (item.project_no_vat_gross_price != null && !samePurchaseCents(item.project_no_vat_gross_price, purchaseItemNet(item))));
}

export interface LimitedVatInvoiceInput {
  invoice: PurchaseInvoice;
  client: Client | undefined;
  /** Linked payments (fresh reads): bank transactions and the invoice's cash payment. */
  payments: readonly LimitedVatPayment[];
}

export interface LimitedVatPayment {
  date: string;
  /** Paid amount in the invoice currency; null when it cannot be determined. */
  amount: number | null;
}

export interface LimitedVatLine {
  accounts_id: number;
  accounts_dimensions_id: number | null;
  net: number;
  base_eur: number;
  vat: number;
}

export interface LimitedVatIncludedInvoice {
  invoice_id: number;
  number: string;
  clients_id: number;
  supplier: string;
  country: string;
  supplier_area: "eu" | "non_eu";
  service_date: string;
  currency: string;
  net: number;
  base_eur: number;
  vat_rate: number;
  vat: number;
  ecb?: { rate: string; rate_date: string };
  lines: LimitedVatLine[];
}

export type LimitedVatReviewCode =
  | "limited_vat_supplier_unclassified"
  | "limited_vat_supplier_ex_number"
  | "limited_vat_supplier_charged_vat"
  | "limited_vat_amount_unreadable"
  | "limited_vat_native_reverse_charge"
  | "limited_vat_supplier_estonian_registration"
  | "limited_vat_coverage_incomplete"
  | "limited_vat_fx_unavailable"
  | "limited_vat_item_account_missing"
  | "limited_vat_item_net_unproven"
  | "limited_vat_item_account_is_equity"
  | "limited_vat_rate_unknown"
  | "limited_vat_partial_prepayment";

export interface LimitedVatReview {
  code: LimitedVatReviewCode;
  invoice_id: number;
  number: string;
  clients_id: number;
  supplier: string;
  service_date: string;
  message: string;
}

export interface LimitedVatExclusion {
  invoice_id: number;
  number: string;
  clients_id: number;
  supplier: string;
  reason: "owner" | "financial_service";
}

export interface LimitedVatMonthComputation {
  month: string;
  included: LimitedVatIncludedInvoice[];
  excluded: LimitedVatExclusion[];
  reviews: LimitedVatReview[];
}

/**
 * Candidate invoices whose § 11 date may be in `month`: confirmed, foreign,
 * dated on or after the month start (an invoice dated before it has an
 * earlier § 11 date). No upper bound — a prepayment in the month can precede
 * an invoice dated any time later; the caller reads them within a budget and
 * reports any it could not read (`limited_vat_coverage_incomplete`).
 */
export function isMonthCandidate(invoice: PurchaseInvoice, client: Client | undefined, month: string): boolean {
  // A malformed flag still needs a coverage check before the read budget is applied.
  if (invoice.status !== "CONFIRMED" || invoice.is_deleted === true) return false;
  if (!isForeignSupplier(client)) return false;
  return invoice.create_date >= monthBounds(month).from;
}

/** ECB keys a dry run must resolve: one per foreign-currency invoice and § 11 date. */
export function fxKeysFor(inputs: readonly LimitedVatInvoiceInput[], month: string): string[] {
  const { from, to } = monthBounds(month);
  const keys = new Set<string>();
  for (const { invoice, payments } of inputs) {
    if (invoice.status !== "CONFIRMED" || !invoiceDeletionClear(invoice)) continue;
    const currency = (invoice.cl_currencies_id ?? "EUR").toUpperCase();
    const date = serviceReceivedDate(invoice.create_date, payments.map(payment => payment.date));
    if (currency !== "EUR" && date >= from && date <= to) keys.add(fxOutcomeKey(currency, date));
  }
  return [...keys].sort();
}

/** Compute the month. `classifications` = stored classifications overlaid with this run's proposals. */
export function computeLimitedVatMonth(
  month: string,
  inputs: readonly LimitedVatInvoiceInput[],
  classifications: ReadonlyMap<number, SupplierClassification>,
  fx: FrozenFxOutcomes,
  /** Omakapital accounts: an invoice row booked there is a review, never propagated into the VAT journal. */
  equityAccountIds: ReadonlySet<number> = new Set(),
): LimitedVatMonthComputation {
  const { from, to } = monthBounds(month);
  const result: LimitedVatMonthComputation = { month, included: [], excluded: [], reviews: [] };
  const sorted = [...inputs].sort((a, b) => (a.invoice.id ?? 0) - (b.invoice.id ?? 0));
  const inMonth = (date: string) => date >= from && date <= to;
  for (const { invoice: rawInvoice, client, payments } of sorted) {
    if (rawInvoice.status !== "CONFIRMED" || rawInvoice.is_deleted === true) continue;
    const invoice = numericPurchaseDraft(rawInvoice);
    const serviceDate = serviceReceivedDate(invoice.create_date, payments.map(payment => payment.date));
    // A partial prepayment is a review in every month holding an early payment AND the invoice month.
    const prepayment = partialPrepayment(invoice, payments);
    const reviewMonth = prepayment !== undefined &&
      (inMonth(invoice.create_date) || earlyPayments(invoice, payments).some(payment => inMonth(payment.date)));
    if (!inMonth(serviceDate) && !reviewMonth) continue;
    const decision = classifySupplier(client, classifications.get(invoice.clients_id));
    if (decision.decision === "not_foreign") continue;
    const base = {
      invoice_id: invoice.id!,
      number: invoice.number,
      clients_id: invoice.clients_id,
      supplier: client?.name ?? invoice.client_name,
    };
    if (decision.decision === "excluded") {
      if (!inMonth(serviceDate)) continue; // listed once, in its § 11 month
      result.excluded.push({ ...base, reason: decision.source });
      continue;
    }
    const review = (code: LimitedVatReviewCode, message: string) =>
      result.reviews.push({ ...base, code, service_date: serviceDate, message });
    if (!invoiceDeletionClear(rawInvoice)) {
      review("limited_vat_coverage_incomplete", "The invoice deletion flag is invalid. Verify the invoice before booking.");
      continue;
    }
    if (prepayment === "partial") {
      review("limited_vat_partial_prepayment", "Payments on the earliest prepayment date cover only part of the invoice gross. Under KMS § 11 each prepaid portion arises on its payment day (that month's VAT and that day's ECB rate); any unpaid remainder arises on the invoice date. Not included in any affected month (no automatic split): book this invoice's VAT by hand, or ask the accountant. / Esimese ettemaksupäeva maksed katavad ainult osa arve summast. KMS § 11 järgi kuulub iga ettemakstud osa selle maksepäeva kuusse ja kursiga; arve kuupäevaks tasumata osa arve kuupäeva kuusse. Arvet ei arvestata üheski puudutatud kuus — kirjenda selle arve käibemaks käsitsi või küsi raamatupidajalt.");
      continue;
    }
    if (prepayment === "unknown") {
      review("limited_vat_partial_prepayment", "A payment dated before the invoice date has no amount in the invoice currency, an unproved direction (a refund or reversal sign), or the invoice gross is missing, so it cannot be checked whether it prepaid the whole invoice. Under KMS § 11 only a prepaid part arises on the payment day; the rest arises on the invoice date. Not included in either month: book this invoice's VAT by hand, or ask the accountant. / Enne arve kuupäeva tehtud makse summat arve valuutas või suunda (märki) ei saa kindlaks teha, seega pole teada, kas see tasus kogu arve. KMS § 11 järgi kuulub ettemaksu kuusse ainult ettemakstud osa, ülejäänu arve kuupäeva kuusse. Arvet ei arvestata kummaski kuus — kirjenda selle arve käibemaks käsitsi või küsi raamatupidajalt.");
      continue;
    }
    if (decision.decision === "estonian_registration") {
      review("limited_vat_supplier_estonian_registration", "The supplier has an Estonian VAT number or Estonian invoice country, so it may be registered in Estonia (KMS § 21 lg 1 covers only businesses not registered here). Not included, even when classified: check the supplier's registration and correct the client data.");
      continue;
    }
    if (decision.decision === "ex_unconfirmed") {
      review("limited_vat_supplier_ex_number", EX_SUPPLIER_TEXTS.review);
      continue;
    }
    if (decision.decision === "unclassified") {
      review("limited_vat_supplier_unclassified", "Is this a KMS § 10 lg 5 service (e.g. cloud/SaaS/API, consulting, advertising)? Ask the owner: supplier_classifications [{clients_id, classification: \"counts\" | \"excluded\"}]; the choice is saved for later months on approval.");
      continue;
    }
    if ((invoice.items ?? []).some(item => item.reversed_vat_id !== undefined && item.reversed_vat_id !== null)) {
      review("limited_vat_native_reverse_charge", "The invoice already carries e-arveldaja's own reverse charge (pöördmaksustamine), so a PKM journal would count the VAT twice. Not included: remove the reverse charge from the invoice rows, or book this invoice's VAT by hand. / Arvel on juba e-arveldaja pöördmaksustamine; PKM-kanne kahekordistaks käibemaksu — eemalda arve ridadelt pöördmaksustamine või kirjenda käsitsi.");
      continue;
    }
    const charged = supplierChargedVat(invoice);
    if (charged === undefined) {
      review("limited_vat_amount_unreadable", "A supplied net, gross or VAT amount could not be read. Check the original invoice and its rows before booking VAT.");
      continue;
    }
    if (charged) {
      review("limited_vat_supplier_charged_vat", "The foreign supplier already charged VAT (OSS / B2C treatment). Not included: whether to self-assess as well and how to recover the charged VAT is an open point — ask EMTA in writing, and give the supplier the limited-taxpayer number for services (for goods see mode \"guide\": using it can end the goods exemption).");
      continue;
    }
    const rate = standardVatRateOn(serviceDate);
    if (rate === null) {
      review("limited_vat_rate_unknown", "No standard VAT rate is known for this date.");
      continue;
    }
    const items = invoice.items ?? [];
    if (items.length === 0 || items.some(item => typeof item.purchase_accounts_id !== "number")) {
      review("limited_vat_item_account_missing", "An invoice row has no cost account; the VAT cannot be assigned to a cost account.");
      continue;
    }
    if (items.some(item => equityAccountIds.has(item.purchase_accounts_id!))) {
      review("limited_vat_item_account_is_equity", "An invoice row is booked to an equity account; correct the invoice's account before its VAT is booked.");
      continue;
    }
    const headerNet = invoice.net_price ?? invoice.gross_price;
    // Tax only the confirmed extended amounts. A display unit can be
    // rounded if both stored headers independently agree with those amounts.
    const prices = verifiedPurchaseNets(items, headerNet, {
      allowDerivedUnit: invoice.status === "CONFIRMED" && samePurchaseCents(invoice.net_price, invoice.gross_price),
    });
    if (headerNet == null || !prices) {
      review("limited_vat_item_net_unproven", "The line net amounts are missing or do not add up to the invoice total. Check the quantities and prices before booking VAT.");
      continue;
    }
    const currency = (invoice.cl_currencies_id ?? "EUR").toUpperCase();
    let ecb: EcbRateRecord | undefined;
    if (currency !== "EUR") {
      const outcome = replayApplicableFx(fx, currency, serviceDate);
      if (!outcome.ok) {
        review("limited_vat_fx_unavailable", `No ECB rate for ${currency} on ${serviceDate} (${outcome.code}); never a guessed rate. Re-run the dry run later.`);
        continue;
      }
      ecb = outcome.rate;
    }
    const lines: LimitedVatLine[] = items.map((item, index) => {
      const net = prices.nets[index]!;
      const baseEur = ecb ? roundMoneyExact([net], [ecb.rate]) : net;
      return {
        accounts_id: item.purchase_accounts_id!,
        accounts_dimensions_id: item.purchase_accounts_dimensions_id ?? null,
        net,
        base_eur: baseEur,
        vat: roundMoneyExact([baseEur, rate], [100]),
      };
    });
    result.included.push({
      ...base,
      country: client!.cl_code_country.toUpperCase(),
      supplier_area: EU_COUNTRIES_EXCEPT_EST.has(client!.cl_code_country.toUpperCase()) ? "eu" : "non_eu",
      service_date: serviceDate,
      currency,
      net: roundMoney(lines.reduce((sum, line) => sum + line.net, 0)),
      base_eur: roundMoney(lines.reduce((sum, line) => sum + line.base_eur, 0)),
      vat_rate: rate,
      vat: roundMoney(lines.reduce((sum, line) => sum + line.vat, 0)),
      ...(ecb ? { ecb: { rate: ecb.rate, rate_date: ecb.rate_date } } : {}),
      lines,
    });
  }
  return result;
}

export interface LimitedVatPosting {
  accounts_id: number;
  accounts_dimensions_id: number | null;
  type: "D" | "C";
  amount: number;
}

/** D each cost account/dimension (the non-deductible VAT is part of the cost) / K the VAT liability. */
export function buildLimitedVatPostings(invoices: readonly LimitedVatIncludedInvoice[], liabilityAccount: number): LimitedVatPosting[] {
  const groups = new Map<string, { accounts_id: number; accounts_dimensions_id: number | null; cents: number }>();
  for (const line of invoices.flatMap(invoice => invoice.lines)) {
    const key = `${line.accounts_id}|${line.accounts_dimensions_id ?? ""}`;
    const group = groups.get(key) ?? { accounts_id: line.accounts_id, accounts_dimensions_id: line.accounts_dimensions_id, cents: 0 };
    group.cents += Math.round(line.vat * 100);
    groups.set(key, group);
  }
  const postings: LimitedVatPosting[] = [];
  let total = 0;
  for (const group of [...groups.values()].sort((a, b) => a.accounts_id - b.accounts_id || (a.accounts_dimensions_id ?? 0) - (b.accounts_dimensions_id ?? 0))) {
    if (group.cents === 0) continue;
    total += group.cents;
    postings.push({ accounts_id: group.accounts_id, accounts_dimensions_id: group.accounts_dimensions_id, type: group.cents > 0 ? "D" : "C", amount: Math.abs(group.cents) / 100 });
  }
  if (total !== 0) postings.push({ accounts_id: liabilityAccount, accounts_dimensions_id: null, type: total > 0 ? "C" : "D", amount: Math.abs(total) / 100 });
  return postings;
}

/** Canonical posting signature "account|dimension|side|cents", sorted. */
export function postingSignature(postings: ReadonlyArray<{ accounts_id: number; accounts_dimensions_id?: number | null; type?: string; amount: number; base_amount?: number; is_deleted?: boolean }>): string[] {
  return postings
    .filter(posting => posting.is_deleted !== true)
    .map(posting => `${posting.accounts_id}|${posting.accounts_dimensions_id ?? ""}|${posting.type ?? ""}|${Math.round((posting.base_amount ?? posting.amount) * 100)}`)
    .sort();
}

/** Signed net cents per account|dimension over several signatures (D positive). */
function netBySlice(signatures: readonly string[][]): Map<string, number> {
  const map = new Map<string, number>();
  for (const signature of signatures) {
    for (const entry of signature) {
      const [account, dimension, side, cents] = entry.split("|");
      const key = `${account}|${dimension}`;
      map.set(key, (map.get(key) ?? 0) + (side === "D" ? 1 : -1) * Number(cents));
    }
  }
  for (const [key, value] of map) if (value === 0) map.delete(key);
  return map;
}

function sameNet(left: Map<string, number>, right: Map<string, number>): boolean {
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

/**
 * The invoice at the float rounding used before the exact-cents fix (roundMoney(net / rate),
 * then roundMoney(base × rate / 100)). On an exact half-cent tie it is one cent
 * below the exact amount, so a month booked then still matches its journal.
 */
function legacyFloatInvoice(invoice: LimitedVatIncludedInvoice): LimitedVatIncludedInvoice {
  return {
    ...invoice,
    lines: invoice.lines.map(line => {
      const baseEur = invoice.ecb ? roundMoney(line.net / Number(invoice.ecb.rate)) : line.net;
      return { ...line, base_eur: baseEur, vat: roundMoney(baseEur * invoice.vat_rate / 100) };
    }),
  };
}

/** Postings of `invoices` at the exact rounding, else at the older float rounding when that is what `recorded` holds. */
function recomputedSignature(invoices: readonly LimitedVatIncludedInvoice[], liabilityAccount: number, recorded: readonly string[]): string[] {
  const exact = postingSignature(buildLimitedVatPostings(invoices, liabilityAccount));
  if (sameNet(netBySlice([exact]), netBySlice([[...recorded]]))) return exact;
  const legacy = postingSignature(buildLimitedVatPostings(invoices.map(legacyFloatInvoice), liabilityAccount));
  return sameNet(netBySlice([legacy]), netBySlice([[...recorded]])) ? legacy : exact;
}

/**
 * Why an existing PKM journal cannot count as booked: it must be registered
 * (confirmed), not deleted and dated on its approved effective date.
 * Undefined = acceptable.
 */
export function limitedVatJournalProblem(journal: Journal, effectiveDate: string): string | undefined {
  if (journal.is_deleted === true) return "is deleted";
  if (journal.registered !== true) return "is not registered (a draft books no VAT liability)";
  if ((journal.effective_date ?? "").slice(0, 10) !== effectiveDate) return `is dated ${journal.effective_date}, not the approved ${effectiveDate}`;
  return undefined;
}

/**
 * A lone `PKM-YYYY-MM` journal with no booking record (booked by hand, or the
 * record write was lost) whose postings equal the full proposal. Adopting it
 * stores a booking record binding these invoices and postings, so later late
 * invoices become `-Pn` deltas instead of a permanent conflict.
 */
export interface LimitedVatAdoption {
  journal_id: number;
  document_number: string;
  effective_date: string;
  invoice_ids: number[];
  postings: string[];
}

export type LimitedVatMonthState =
  | { kind: "new"; document_number: string; invoices: LimitedVatIncludedInvoice[] }
  | { kind: "delta"; document_number: string; invoices: LimitedVatIncludedInvoice[]; booked_journal_ids: number[] }
  | { kind: "already_booked"; journal_ids: number[]; adopt?: LimitedVatAdoption }
  | { kind: "conflict"; journal_ids: number[]; reason: string };

/**
 * The idempotency state of the month: no live `PKM-YYYY-MM[-Pn]` journal →
 * `new`; every live journal matches its stored booking record (or a lone
 * unrecorded main journal equals the full proposal — `already_booked` with
 * `adopt`, to be recorded on approval) and the booked invoices
 * still compute the recorded amounts → `already_booked`, or `delta` for
 * invoices added since; anything else → `conflict` (never a second full journal).
 */
export function resolveLimitedVatMonthState(
  month: string,
  computation: LimitedVatMonthComputation,
  journals: readonly Journal[],
  records: readonly LimitedVatStoreRecord[],
  liabilityAccount: number,
): LimitedVatMonthState {
  const main = limitedVatDocumentNumber(month);
  const { to } = monthBounds(month);
  const family = journals.filter(journal =>
    journal.is_deleted !== true && typeof journal.document_number === "string" &&
    (journal.document_number === main || new RegExp(`^${main}-P\\d+$`).test(journal.document_number)));
  const journalIds = family.map(journal => journal.id!).sort((a, b) => a - b);
  const bookings = records.filter((record): record is LimitedVatBookingRecord => record.kind === "booking" && record.month === month);
  if (new Set(journalIds).size !== family.length || new Set(family.map(j => j.document_number)).size !== family.length ||
      bookings.some(record => !family.some(j => j.id === record.journal_id && j.document_number === record.document_number))) {
    return { kind: "conflict", journal_ids: journalIds, reason: "A recorded VAT journal is missing or changed, or multiple journals claim the same number. Reconcile the original entries first." };
  }
  if (family.length === 0) return { kind: "new", document_number: main, invoices: computation.included };
  const bookedIds = new Set<number>();
  const recordedSignatures: string[][] = [];
  const bookedRecords: LimitedVatBookingRecord[] = [];
  for (const journal of family) {
    const record = bookings.find(booking => booking.journal_id === journal.id);
    const signature = postingSignature(journal.postings ?? []);
    const unacceptable = limitedVatJournalProblem(journal, record?.effective_date ?? to);
    if (unacceptable) {
      return { kind: "conflict", journal_ids: journalIds, reason: `Journal ${journal.id} (${journal.document_number}) ${unacceptable}.` };
    }
    if (!record) {
      if (family.length === 1 && journal.document_number === main && recomputedSignature(computation.included, liabilityAccount, signature).join() === signature.join()) {
        return {
          kind: "already_booked",
          journal_ids: journalIds,
          adopt: { journal_id: journal.id!, document_number: main, effective_date: to, invoice_ids: computation.included.map(invoice => invoice.invoice_id), postings: signature },
        };
      }
      return { kind: "conflict", journal_ids: journalIds, reason: `Journal ${journal.id} (${journal.document_number}) has no booking record from this tool, or its postings differ from the computed month.` };
    }
    if (signature.join() !== record.postings.join()) {
      return { kind: "conflict", journal_ids: journalIds, reason: `Journal ${journal.id} (${journal.document_number}) was changed after booking.` };
    }
    record.invoice_ids.forEach(id => bookedIds.add(id));
    recordedSignatures.push(record.postings);
    bookedRecords.push(record);
  }
  const included = new Map(computation.included.map(invoice => [invoice.invoice_id, invoice]));
  const missing = [...bookedIds].filter(id => !included.has(id));
  if (missing.length > 0) {
    const held = computation.reviews.filter(row => bookedIds.has(row.invoice_id));
    if (held.length) {
      return { kind: "conflict", journal_ids: journalIds,
        reason: `Booked invoice(s) need review before any adjustment: ${held.map(row => `${row.invoice_id} (${row.code})`).join(", ")}.` };
    }
    return { kind: "conflict", journal_ids: journalIds, reason: `Booked invoice(s) ${missing.join(", ")} no longer compute into this month (deleted, re-dated or reclassified).` };
  }
  // Each booking is recomputed at the exact rounding, or at the float rounding it was booked with before the exact-cents fix.
  const recomputed = bookedRecords.map(record => recomputedSignature(record.invoice_ids.map(id => included.get(id)!), liabilityAccount, record.postings));
  if (!sameNet(netBySlice(recomputed), netBySlice(recordedSignatures))) {
    return { kind: "conflict", journal_ids: journalIds, reason: "The booked invoices now compute different amounts than the booked journals." };
  }
  const added = computation.included.filter(invoice => !bookedIds.has(invoice.invoice_id));
  if (added.length === 0) return { kind: "already_booked", journal_ids: journalIds };
  const usedDeltas = family
    .map(journal => /-P(\d+)$/.exec(journal.document_number ?? "")?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
  const next = (usedDeltas.length > 0 ? Math.max(...usedDeltas) : 0) + 1;
  return { kind: "delta", document_number: limitedVatDocumentNumber(month, next), invoices: added, booked_journal_ids: journalIds };
}

/**
 * One step of the row-by-row KMD fill-in in e-arveldaja (RIK's instruction for
 * a limited taxpayer, 06.11.2026), in the order the owner does them.
 * `delete_row`: remove a prefilled row; `enter_amount`: type `amount` (EUR) in
 * `row`; `no_return`: nothing to declare this month; `decision_open`: no invoice is included but review
 * items are unresolved, so whether a KMD is due is still open; `reminder`: deadline and
 * the fact that this server never files the KMD.
 */
export interface LimitedVatKmdStep {
  step: number;
  action: "delete_row" | "enter_amount" | "no_return" | "decision_open" | "reminder";
  /** KMD row ("1", "4", "5", "6", "7", "12", or the row title); null for no_return / decision_open / reminder. */
  row: string | null;
  /** EUR, 2 decimals; only on enter_amount. */
  amount?: number;
  /** Estonian sentence to read out to the owner. */
  text: string;
}

export interface LimitedVatKmdFigures {
  row_1_taxable_value: number;
  row_4_vat: number;
  row_6_eu_services_value: number;
  row_7_non_eu_services_value: number;
  note: string;
  /** Ordered fill-in guide; rows 6 / 7 are listed only when nonzero. */
  kmd_steps: LimitedVatKmdStep[];
}

const REVERSE_CHARGE_TURNOVER_ROW = "sh pöördmaksustamisega seotud käive";

/** Row-by-row KMD fill-in for e-arveldaja; never an e-MTA KMD file. */
export function kmdSteps(month: string, figures: Omit<LimitedVatKmdFigures, "note" | "kmd_steps">, invoiceCount: number, reviewCount = 0): LimitedVatKmdStep[] {
  const eur = (amount: number) => amount.toFixed(2);
  const deadline = paymentDeadline(month);
  const reminder = (text: string) => ({ action: "reminder" as const, row: null, text });
  const steps: Array<Omit<LimitedVatKmdStep, "step">> = [];
  if (invoiceCount === 0 && reviewCount > 0) {
    steps.push({ action: "decision_open", row: null, text: `${month}: ühtegi arvet pole veel kaasatud, kuid ${reviewCount} läbivaatamist vajavat kirjet on lahendamata. KMD esitamise vajadus jääb lahtiseks, kuni need on lahendatud — otsusta enne ${paymentDeadline(month)} (see on ka makse tähtaeg).` });
    steps.push(reminder("See server KMD-d ei esita."));
  } else if (invoiceCount === 0) {
    steps.push({ action: "no_return", row: null, text: `${month}: piiratud maksukohustuslase käibemaksuga teenuseid ei ole, seega selle kuu kohta KMD-d ei esitata (KMS § 27 lg 2 p 2).` });
    steps.push(reminder("See server KMD-d ei esita."));
  } else {
    steps.push({ action: "delete_row", row: REVERSE_CHARGE_TURNOVER_ROW, text: `Kustuta rida "${REVERSE_CHARGE_TURNOVER_ROW}" (RIK-i juhis piiratud maksukohustuslasele).` });
    steps.push({ action: "delete_row", row: "5", text: "Kustuta rida 5: piiratud maksukohustuslane sisendkäibemaksu maha ei arva." });
    steps.push({ action: "enter_amount", row: "1", amount: figures.row_1_taxable_value, text: `Rida 1 (maksustatav väärtus): ${eur(figures.row_1_taxable_value)} EUR.` });
    steps.push({ action: "enter_amount", row: "4", amount: figures.row_4_vat, text: `Rida 4 (käibemaks): ${eur(figures.row_4_vat)} EUR.` });
    if (figures.row_6_eu_services_value !== 0) {
      steps.push({ action: "enter_amount", row: "6", amount: figures.row_6_eu_services_value, text: `Rida 6 (ELi tarnijate teenuste väärtus): ${eur(figures.row_6_eu_services_value)} EUR. Kui mõni neist tarnijatest ei ole teise liikmesriigi maksukohustuslane, vähenda rida 6 ja suurenda rida 7 tema summa võrra.` });
    }
    if (figures.row_7_non_eu_services_value !== 0) {
      steps.push({ action: "enter_amount", row: "7", amount: figures.row_7_non_eu_services_value, text: `Rida 7 (muude tarnijate teenuste väärtus): ${eur(figures.row_7_non_eu_services_value)} EUR${figures.row_6_eu_services_value !== 0 ? ", millele liida realt 6 ümber tõstetud summad" : ""}.` });
    }
    steps.push({ action: "enter_amount", row: "12", amount: figures.row_4_vat, text: `Rida 12 (tasumisele kuuluv käibemaks), kui e-arveldaja seda salvestamisel küsib, täida käsitsi: ${eur(figures.row_4_vat)} EUR (= rida 4, sest sisendkäibemaksu maha ei arvata).` });
    steps.push(reminder(`Esita KMD ja tasu käibemaks hiljemalt ${deadline}. See server KMD-d ei esita.`));
  }
  return steps.map((step, index) => ({ step: index + 1, ...step }));
}

export function kmdFigures(month: string, invoices: readonly LimitedVatIncludedInvoice[], reviewCount = 0): LimitedVatKmdFigures {
  const sum = (list: readonly LimitedVatIncludedInvoice[], pick: (invoice: LimitedVatIncludedInvoice) => number) =>
    roundMoney(list.reduce((total, invoice) => total + pick(invoice), 0));
  const figures = {
    row_1_taxable_value: sum(invoices, invoice => invoice.base_eur),
    row_4_vat: sum(invoices, invoice => invoice.vat),
    row_6_eu_services_value: sum(invoices.filter(invoice => invoice.supplier_area === "eu"), invoice => invoice.base_eur),
    row_7_non_eu_services_value: sum(invoices.filter(invoice => invoice.supplier_area === "non_eu"), invoice => invoice.base_eur),
  };
  return {
    ...figures,
    note: "Rida 6 = teise liikmesriigi maksukohustuslasest tarnija, rida 7 = muu tarnija. Summad on jaotatud tarnija riigi järgi: kui ELi tarnija ei ole maksukohustuslane, vähenda rida 6 ja suurenda rida 7 tema summa võrra. e-arveldaja KMD-s: kustuta rida \"sh pöördmaksustamisega seotud käive\" ja rida 5 (sisendkäibemaksu maha ei arvata); kui küsitakse, täida rida 12 käsitsi. Täpsed sammud ja summad: kmd_steps. See server KMD-d ei esita.",
    kmd_steps: kmdSteps(month, figures, invoices.length, reviewCount),
  };
}

/**
 * Point-of-use advisory for a foreign supplier on a company that is not
 * fully VAT-registered. Never holds or blocks a booking.
 */
export function limitedVatPointOfUseNote(
  status: "none" | "limited" | "full" | "unknown",
  supplier: SupplierFacts | undefined | null,
): string | undefined {
  if (status === "full" || !supplier || !isForeignSupplier(supplier)) return undefined;
  if (status === "unknown") {
    return "Ettevõtte käibemaksustaatus ei ole teada (limited-vat.json ei ole loetav või EMTA KMKR päring ei andnud KMKR numbri kohta vastust), seega ei saa otsustada, kas sisendkäibemaks või pöördmaksustamine kehtib. Käibemaksust sõltuvat kirjendamist ei tehta, kuni staatus on teada; vaata limited_vat mode \"status\".";
  }
  if (hasEstonianRegistrationEvidence(supplier)) return undefined;
  if (hasExSuffix(supplier.invoice_vat_no)) return EX_SUPPLIER_TEXTS.note;
  if (isFinancialServiceSupplier(supplier.name)) return undefined;
  return status === "limited"
    ? "Piiratud maksukohustuslane: kui see on KMS § 10 lg 5 teenus (nt pilv/SaaS/API), arvestab selle käibemaksu igakuine limited_vat mode \"month\" (standard-profiil). Arvel ise sisendkäibemaksu ega pöördmaksustamist ei ole."
    : "Välismaa teenus: kui see on KMS § 10 lg 5 teenus (nt pilv/SaaS/API) ja ettevõte ei ole käibemaksukohustuslane, tekib kohustus registreerida end piiratud maksukohustuslaseks alates teenuse saamise päevast (KMS § 21 lg 1, piirmäära ei ole). Vaata limited_vat mode \"guide\" (standard-profiil). Kirjendamist see ei peata.";
}
