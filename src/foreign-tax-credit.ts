import type { AccountStatementRow } from "./lightyear/csv.js";
import { extractDistributions } from "./lightyear/distribution-extraction.js";
import { fxReason, isCashEquivalentTicker, moneyToSafeCents, normalizedCurrency } from "./lightyear/fx.js";
import { usdCentsToEurCents } from "./lightyear/usd-pool.js";
import { foreignTaxCreditRates } from "./estonian-tax-rules-foreign-credit.js";
import { desandboxText } from "./external-text-renderer.js";
import { fxOutcomeKey, replayFrozenFx, resolveFrozenFxOutcomes, type EcbRateDeps, type FrozenFxOutcomes } from "./fx/ecb-rates.js";
import { isRateDayFor } from "./fx/target-days.js";
import { roundMoney, roundMoneyExact } from "./money.js";
import { isStrictDate } from "./strict-date.js";

/**
 * Foreign income tax for TSD lisa 7 part Ib: pure calculation over neutral
 * income rows and owner-confirmed facts. Nothing about the payer is inferred
 * from the statement; a missing fact makes the row not ready.
 */

/** The one form of references and other short texts, whichever source they come from, so equal values always match. */
export const normalizeText = (value: string): string => desandboxText(value).trim();
export const normalizeIsin = (value: string): string => normalizeText(value).toUpperCase();

export type IncomeKind = "dividend" | "interest" | "fund_distribution";

/** One payment, whichever broker or activity feed it came from. Amounts in `currency`. */
export interface ForeignIncomeRow {
  source: "lightyear_statement" | "rows";
  reference: string;
  kind: IncomeKind;
  /** YYYY-MM-DD, or the unreadable original text. */
  date: string;
  currency: string;
  gross: number;
  withheld: number;
  instrument: string;
  isin: string;
  /** The source's own amounts contradict each other or cannot be read. Accepted certificate amounts replace them. */
  conflict?: string;
  /** The source's date cannot be read. No certificate amount changes that. */
  date_conflict?: string;
}

export interface Certificate {
  issuer: "tax_authority" | "withholding_agent" | "bank" | "bank_transfer" | "investment_firm";
  confirms_each_payment: boolean;
  acceptance_confirmed?: boolean;
}

export interface PayerFacts {
  payer_name?: string;
  payer_registry_code?: string;
  payer_country?: string;
  holding_at_least_10_percent?: boolean;
  is_fund?: boolean;
  max_rate_percent?: number;
  certificate?: Certificate;
}

export interface CertificateAmounts { reference: string; gross: number; withheld_tax: number; currency?: string }

export type Need = keyof typeof NEEDS;
export const NEEDS = {
  payer_country: "The country of the company that pays the income (7103). An ISIN prefix is only a hint: an ADR has a US ISIN but a payer in another country.",
  payer_name: "The payer's official name (7102), from the certificate or the company's annual report.",
  payer_registry_code: "The payer's registry code in its own country (7101), from the certificate, its annual report or that country's business register.",
  holding: "Whether the company held at least 10% of the payer when the dividend was received.",
  max_rate: "The highest rate the payer's country could withhold: the tax treaty rate, or that country's own law when there is no treaty.",
  certificate: "Proof of the foreign tax: a certificate, or a bank transfer that shows both the income and the tax withheld.",
  certificate_per_payment: "The certificate must show each payment and agree with these amounts. From a yearly total, part Ib can only be filled in for the month the certificate arrived.",
  certificate_acceptance: "The EMTA page names the foreign tax authority, the withholding agent and a bank, but does not say whether an investment firm's statement is enough. Ask EMTA or your accountant.",
  fund_or_company: "Whether the payer is an ordinary company or a fund (pass is_fund true or false). Many ETFs have an Irish or Luxembourg ISIN, and fund payments do not belong in part Ib.",
  conflicting_facts: "payer_facts give different answers for this payment, or contradict the source, on the fields in `conflicting`. Keep the right one.",
  possible_duplicate: "This looks like the same payment given twice: same day, amounts and currency as the payments in possible_duplicate_of. If it is one payment, leave one copy out of rows. " +
    "If the owner confirms they are separate payments, pass their references together in separate_payments.",
  future_date: "The date received is after today. Check the date.",
  estonian_rate: "Income received before 2025: the EMTA page does not say which Estonian rate caps the credit, and here it changes the amount. Ask EMTA.",
  source_amounts: "The amounts or the date of this payment cannot be used as given (see problem). Check the original document.",
  ecb_rate: "No usable ECB rate for this day and currency (see problem). A rate for today is not final yet. For a currency the ECB does not quote, use that country's central bank rate of the day and pass the amounts in EUR.",
} as const;

export type DocumentCode = "certificate" | "w8ben_e" | "tm3";

export interface ValuedRow extends ForeignIncomeRow {
  /** References of payments that may be this same payment. */
  possible_duplicate_of?: string[];
  /** Set when the amounts come from the certificate instead of the source. */
  statement_amounts?: { currency: string; gross: number; withheld: number };
  gross_eur: number | null;
  withheld_eur: number | null;
  ecb?: { rate: string; rate_date: string };
}

export interface CreditLine extends ValuedRow {
  facts: PayerFacts;
  gross_eur: number;
  withheld_eur: number;
  creditable_eur: number;
  /** Withheld above the treaty or legal maximum: claimed back abroad, never credited. */
  reclaim_abroad_eur: number;
  /** Mandatory abroad but above the Estonian rate, or a rounding cent: neither credited nor reclaimed. */
  not_creditable_rest_eur: number;
  documents: DocumentCode[];
}

export interface PendingRow extends ValuedRow { facts: PayerFacts; needs: Need[]; conflicting?: string[]; problem?: string; documents: DocumentCode[] }
export interface ReviewRow extends ForeignIncomeRow { reason: "holding_at_least_10_percent" | "estonian_payer" }

export interface ForeignTaxCreditResult {
  lines: CreditLine[];
  notReady: PendingRow[];
  /** Direct dividends with no tax shown: foreign tax may have been taken before the broker got the money. */
  zeroTaxDividends: PendingRow[];
  separateReview: ReviewRow[];
  funds: ForeignIncomeRow[];
  zeroTaxInterest: number;
  /** Certificate amounts that themselves show no tax. */
  zeroTaxConfirmed: number;
  /** References whose certificate_amounts were left out, because the certificate is not (yet) accepted proof. */
  certificateAmountsNotUsed: string[];
  unusedInputs: string[];
}

const KIND_BY_TYPE: Partial<Record<AccountStatementRow["type"], IncomeKind>> = {
  Dividend: "dividend", Interest: "interest", Distribution: "fund_distribution",
};

/** Neutral rows from Lightyear's own rows (statement CSV; the MCP activity parser returns the same shape). */
export function foreignIncomeFromLightyear(rows: readonly AccountStatementRow[]): ForeignIncomeRow[] {
  const income = rows.filter(row => KIND_BY_TYPE[row.type] !== undefined);
  // Without outcomes nothing is fetched: a row that only lacks its rate is fine, any other reason is a fault in the row.
  const { distributions } = extractDistributions(income, new Set(), { fxSource: "ecb" });
  return distributions.map(row => {
    const reason = row.fx_review_reason;
    return {
      source: "lightyear_statement",
      reference: normalizeText(row.reference),
      kind: KIND_BY_TYPE[row.type]!,
      date: row.date, currency: row.currency, gross: row.gross_amount, withheld: row.tax_amount,
      instrument: normalizeText(row.ticker), isin: normalizeIsin(row.isin),
      ...(reason && reason.code !== "fx_rate_unbound" ? { [reason.code === "invalid_date" ? "date_conflict" : "conflict"]: reason.message } : {}),
    };
  });
}

/** Whether a key of applies_to names this payment, by its reference or its ISIN. */
export const selects = (key: string, row: ForeignIncomeRow): boolean =>
  key === row.reference || (row.isin !== "" && normalizeIsin(key) === row.isin);

function mergeFacts(entries: readonly PayerFacts[]): { facts: PayerFacts; conflicting: string[] } {
  const facts: Record<string, unknown> = {};
  const conflicting = new Set<string>();
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry)) {
      if (value === undefined) continue;
      if (key in facts && JSON.stringify(facts[key]) !== JSON.stringify(value)) conflicting.add(key);
      else facts[key] = value;
    }
  }
  return { facts, conflicting: [...conflicting] };
}

/** One check for the figures really used, whichever source they come from. */
function sourceProblem(row: ForeignIncomeRow): string | undefined {
  if (row.date_conflict !== undefined) return row.date_conflict;
  if (!isStrictDate(row.date)) return "The date is not a valid calendar day.";
  if (row.conflict !== undefined) return row.conflict;
  if (!/^[A-Z]{3}$/.test(row.currency)) return "The currency is not a three-letter code.";
  const gross = moneyToSafeCents(row.gross);
  const withheld = moneyToSafeCents(row.withheld);
  return gross !== null && withheld !== null && withheld >= 0 && gross > withheld ? undefined : "Gross must be above zero and above the tax withheld.";
}

type RowValue = Pick<ValuedRow, "gross_eur" | "withheld_eur" | "ecb"> & { problem?: string };

/**
 * EUR at the ECB rate of the day received, also for a row the broker converted
 * at its own rate. Gross and tax are each converted directly from the amount
 * paid; the booking helpers derive gross from a rounded net and tax instead.
 */
function valueRow(row: ForeignIncomeRow, outcomes: FrozenFxOutcomes): RowValue {
  if (row.currency === "EUR") return { gross_eur: roundMoney(row.gross), withheld_eur: roundMoney(row.withheld) };
  const failed = (problem: string): RowValue => ({ gross_eur: null, withheld_eur: null, problem });
  const outcome = replayFrozenFx(outcomes, row.currency, row.date);
  if (!outcome.ok) return failed(fxReason(outcome.code).message);
  const { rate, rate_date } = outcome.rate;
  if (!isRateDayFor(rate_date, row.date)) return failed("The ECB data has no rate for a day on which the ECB normally publishes one. Try again later.");
  const [gross, withheld] = [row.gross, row.withheld].map(amount => usdCentsToEurCents(moneyToSafeCents(amount)!, rate));
  if (gross == null || withheld == null) return failed(fxReason("ecb_response_invalid").message);
  return { gross_eur: gross / 100, withheld_eur: withheld / 100, ecb: { rate, rate_date } };
}

function certificateNeeds({ certificate }: PayerFacts): Need[] {
  if (certificate === undefined) return ["certificate"];
  return [
    ...(!certificate.confirms_each_payment ? ["certificate_per_payment" as const] : []),
    ...(certificate.issuer === "investment_firm" && certificate.acceptance_confirmed !== true ? ["certificate_acceptance" as const] : []),
  ];
}

function neededFacts(row: ForeignIncomeRow, facts: PayerFacts): Need[] {
  return [
    ...(facts.payer_country === undefined ? ["payer_country" as const] : []),
    ...(facts.payer_name === undefined ? ["payer_name" as const] : []),
    ...(facts.payer_registry_code === undefined ? ["payer_registry_code" as const] : []),
    ...(row.kind === "dividend" && facts.is_fund === undefined && /^(?:IE|LU)/.test(row.isin) ? ["fund_or_company" as const] : []),
    ...(row.kind === "dividend" && facts.holding_at_least_10_percent === undefined ? ["holding" as const] : []),
    ...(facts.max_rate_percent === undefined ? ["max_rate" as const] : []),
    ...certificateNeeds(facts),
  ];
}

/** Papers to get for one payment. `rate` hints never change an amount. */
function documentsFor(row: ForeignIncomeRow, facts: PayerFacts, needs: readonly Need[]): DocumentCode[] {
  const share = row.gross > 0 ? row.withheld / row.gross : 0;
  const aboveMaximum = facts.max_rate_percent !== undefined
    ? row.withheld > roundMoneyExact([row.gross, facts.max_rate_percent], [100])
    : share > 0.16;
  return [
    ...(needs.some(need => need.startsWith("certificate")) ? ["certificate" as const] : []),
    ...(row.kind === "dividend" && facts.payer_country === "US" && share >= 0.29 && share <= 0.31 ? ["w8ben_e" as const] : []),
    ...(facts.payer_country !== "US" && aboveMaximum ? ["tm3" as const] : []),
  ];
}

function creditOf(row: ValuedRow, maxRate: number): Pick<CreditLine, "creditable_eur" | "reclaim_abroad_eur" | "not_creditable_rest_eur"> | null {
  const gross = row.gross_eur!;
  const withheld = row.withheld_eur!;
  const mandatory = Math.min(withheld, roundMoneyExact([gross, maxRate], [100]));
  const creditable = foreignTaxCreditRates(row.date).map(rate => Math.min(mandatory, roundMoneyExact([gross, rate], [100])));
  if (creditable.some(amount => amount !== creditable[0])) return null;
  // Judged in the currency paid, so conversion rounding alone never looks like an overpayment abroad.
  const overpaid = row.withheld > roundMoneyExact([row.gross, maxRate], [100]);
  const reclaim = overpaid ? roundMoney(withheld - mandatory) : 0;
  return {
    creditable_eur: creditable[0]!,
    reclaim_abroad_eur: reclaim,
    not_creditable_rest_eur: roundMoney(withheld - creditable[0]! - reclaim),
  };
}

interface Candidate { original: ForeignIncomeRow; row: ForeignIncomeRow }

/**
 * Pairs with the same day, currency and amounts and no differing ISINs, unless
 * the owner said they are separate payments. The source figures count as well
 * as certificate figures: a certificate given for one copy must not hide the other.
 */
function possibleDuplicates(candidates: readonly Candidate[], separate: readonly (readonly string[])[]): Map<string, string[]> {
  const groups = new Map<string, ForeignIncomeRow[]>();
  for (const { original, row } of candidates) {
    for (const key of new Set([original, row].map(item => [item.date, item.currency, item.gross, item.withheld].join("|")))) {
      groups.set(key, [...(groups.get(key) ?? []), original]);
    }
  }
  const found = new Map<string, Set<string>>();
  for (const group of groups.values()) {
    for (const a of group) {
      for (const b of group) {
        if (a === b || (a.isin && b.isin && a.isin !== b.isin)) continue;
        if (separate.some(list => list.includes(a.reference) && list.includes(b.reference))) continue;
        found.set(a.reference, (found.get(a.reference) ?? new Set()).add(b.reference));
      }
    }
  }
  return new Map([...found].map(([reference, others]) => [reference, [...others]]));
}

export async function computeForeignTaxCredit(params: {
  rows: readonly ForeignIncomeRow[];
  facts: ReadonlyArray<PayerFacts & { applies_to: readonly string[] }>;
  certificateAmounts: readonly CertificateAmounts[];
  /** Lists of references the owner confirmed as different payments. */
  separatePayments: readonly (readonly string[])[];
  /** YYYY-MM-DD in Tallinn. */
  today: string;
  ecb?: EcbRateDeps;
}): Promise<ForeignTaxCreditResult> {
  const { rows, facts: factEntries, certificateAmounts, separatePayments, today } = params;
  const result: ForeignTaxCreditResult = {
    lines: [], notReady: [], zeroTaxDividends: [], separateReview: [], funds: [], zeroTaxInterest: 0, zeroTaxConfirmed: 0,
    certificateAmountsNotUsed: [], unusedInputs: [],
  };
  const references = new Set(rows.map(row => row.reference));
  result.unusedInputs = [...new Set([
    ...factEntries.flatMap(entry => entry.applies_to).filter(key => !rows.some(row => selects(key, row))),
    ...[...certificateAmounts.map(entry => entry.reference), ...separatePayments.flat()].filter(reference => !references.has(reference)),
  ])];

  const isFund = (row: ForeignIncomeRow) => row.kind === "fund_distribution" || isCashEquivalentTicker(row.instrument.toUpperCase());
  const fundIsins = new Set(rows.filter(isFund).map(row => row.isin).filter(Boolean));

  const candidates: Candidate[] = [];
  const pending: Array<Candidate & { facts: PayerFacts; conflicting: string[]; certified: boolean; problem?: string }> = [];
  for (const original of rows) {
    const { facts, conflicting } = mergeFacts(factEntries
      .filter(entry => entry.applies_to.some(key => selects(key, original)))
      .map(({ applies_to: _keys, ...entry }) => entry));
    const knownFund = isFund(original) || fundIsins.has(original.isin);
    if (knownFund && facts.is_fund === false && !conflicting.includes("is_fund")) conflicting.push("is_fund");
    const unambiguous = conflicting.length === 0;

    const amounts = certificateAmounts.find(entry => entry.reference === original.reference);
    const certified = amounts !== undefined && unambiguous && certificateNeeds(facts).length === 0;
    const { conflict: _conflict, ...withoutConflict } = original;
    const row: ForeignIncomeRow = certified
      ? { ...withoutConflict, gross: amounts.gross, withheld: amounts.withheld_tax, currency: normalizedCurrency(amounts.currency ?? original.currency) }
      : original;
    const problem = sourceProblem(row);
    if (row.withheld !== 0 || row.kind !== "interest") candidates.push({ original, row });

    if (!conflicting.includes("is_fund") && (knownFund || facts.is_fund === true)) { result.funds.push(original); continue; }
    if (unambiguous && facts.payer_country === "EE") { result.separateReview.push({ ...original, reason: "estonian_payer" }); continue; }
    if (unambiguous && original.kind === "dividend" && facts.holding_at_least_10_percent === true) {
      result.separateReview.push({ ...original, reason: "holding_at_least_10_percent" });
      continue;
    }
    if (amounts !== undefined && !certified) result.certificateAmountsNotUsed.push(original.reference);
    if (row.withheld === 0 && problem === undefined) {
      if (certified) result.zeroTaxConfirmed++;
      else if (row.kind === "interest") result.zeroTaxInterest++;
      else result.zeroTaxDividends.push({ ...row, facts, gross_eur: null, withheld_eur: null, needs: [], documents: ["certificate"] });
      continue;
    }
    pending.push({ original, row, facts, conflicting, certified, ...(problem !== undefined ? { problem } : {}) });
  }

  const duplicates = possibleDuplicates(candidates, separatePayments);
  const duplicateOf = (row: ForeignIncomeRow) => {
    const others = duplicates.get(row.reference);
    return others ? { possible_duplicate_of: others } : {};
  };
  result.zeroTaxDividends = result.zeroTaxDividends.map(row => duplicates.has(row.reference)
    ? { ...row, ...duplicateOf(row), needs: ["possible_duplicate"] } : row);

  const canBeValued = (item: typeof pending[number]) => item.problem === undefined && item.row.date <= today;
  const outcomes = await resolveFrozenFxOutcomes(pending
    .filter(item => canBeValued(item) && item.row.currency !== "EUR").map(({ row }) => fxOutcomeKey(row.currency, row.date)), params.ecb);
  for (const item of pending) {
    const { original, row, facts, conflicting, certified } = item;
    const { problem: rateProblem, ...value } = canBeValued(item) ? valueRow(row, outcomes) : { gross_eur: null, withheld_eur: null, problem: undefined };
    const problem = item.problem ?? rateProblem;
    const valued: ValuedRow = {
      ...row, ...value, ...duplicateOf(row),
      ...(certified ? { statement_amounts: { currency: original.currency, gross: original.gross, withheld: original.withheld } } : {}),
    };
    const needs: Need[] = [
      ...(item.problem !== undefined ? ["source_amounts" as const] : row.date > today ? ["future_date" as const] : []),
      ...(rateProblem !== undefined ? ["ecb_rate" as const] : []),
      ...(duplicates.has(row.reference) ? ["possible_duplicate" as const] : []),
      ...(conflicting.length ? ["conflicting_facts" as const] : []),
      ...neededFacts(row, facts),
    ];
    const credit = needs.length === 0 ? creditOf(valued, facts.max_rate_percent!) : null;
    if (needs.length === 0 && credit === null) needs.push("estonian_rate");
    const documents = documentsFor(row, facts, needs);
    if (credit === null) {
      result.notReady.push({ ...valued, facts, needs, documents, ...(conflicting.length ? { conflicting } : {}), ...(problem !== undefined ? { problem } : {}) });
    } else result.lines.push({ ...valued, gross_eur: valued.gross_eur!, withheld_eur: valued.withheld_eur!, facts, ...credit, documents });
  }
  return result;
}
