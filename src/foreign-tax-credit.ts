import type { AccountStatementRow } from "./lightyear/csv.js";
import { extractDistributions, extractLightyearDistributions } from "./lightyear/distribution-extraction.js";
import { isCashEquivalentTicker, normalizedCurrency } from "./lightyear/fx.js";
import { foreignTaxCreditRates } from "./estonian-tax-rules-foreign-credit.js";
import type { EcbRateDeps } from "./fx/ecb-rates.js";
import { roundMoney, roundMoneyExact } from "./money.js";

/**
 * Foreign income tax for TSD lisa 7 part Ib: pure calculation over neutral
 * income rows and owner-confirmed facts. Nothing about the payer is inferred
 * from the statement; a missing fact makes the row not ready.
 */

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
  /** The source's own amounts contradict each other or cannot be read. */
  conflict?: string;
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
  conflicting_facts: "Two entries in payer_facts give different answers for this payment. Keep the right one.",
  estonian_rate: "Income received before 2025: the EMTA page does not say which Estonian rate caps the credit, and here it changes the amount. Ask EMTA.",
  source_amounts: "The amounts or the date of this payment cannot be used as given (see problem). Check the original document.",
  ecb_rate: "No usable ECB rate for this day and currency (see problem). A rate for today is not final yet. For a currency the ECB does not quote, use that country's central bank rate of the day and pass the amounts in EUR.",
} as const;

export type DocumentCode = "certificate" | "w8ben_e" | "tm3";

export interface ValuedRow extends ForeignIncomeRow {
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

export interface PendingRow extends ValuedRow { facts: PayerFacts; needs: Need[]; problem?: string; documents: DocumentCode[] }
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
  possibleDuplicates: string[][];
  unusedInputs: string[];
}

const KIND_BY_TYPE: Partial<Record<AccountStatementRow["type"], IncomeKind>> = {
  Dividend: "dividend", Interest: "interest", Distribution: "fund_distribution",
};

function statementRow(row: Pick<ForeignIncomeRow, "date" | "currency" | "gross" | "withheld" | "reference">, index: number): AccountStatementRow {
  const [year, month, day] = row.date.split("-");
  return {
    row_index: index, date: `${day}/${month}/${year} 00:00:00`, reference: row.reference, ticker: "", isin: "", type: "Dividend",
    quantity: 0, ccy: row.currency, price_per_share: 0, gross_amount: row.gross, fx_rate: 0, fee: 0,
    net_amount: roundMoney(row.gross - row.withheld), tax_amount: row.withheld,
  };
}

/** Neutral rows from Lightyear's own rows (statement CSV; the MCP activity parser returns the same shape). */
export function foreignIncomeFromLightyear(rows: readonly AccountStatementRow[]): ForeignIncomeRow[] {
  const income = rows.filter(row => KIND_BY_TYPE[row.type] !== undefined);
  // Without outcomes nothing is fetched: a row that only lacks its rate is fine, any other reason is a fault in the row.
  const { distributions } = extractDistributions(income, new Set(), { fxSource: "ecb" });
  return distributions.map(row => ({
    source: "lightyear_statement",
    reference: row.reference,
    kind: isCashEquivalentTicker(row.ticker) && row.type === "Dividend" ? "fund_distribution" : KIND_BY_TYPE[row.type]!,
    date: row.date, currency: row.currency, gross: row.gross_amount, withheld: row.tax_amount,
    instrument: row.ticker, isin: row.isin,
    ...(row.fx_review_reason && row.fx_review_reason.code !== "fx_rate_unbound" ? { conflict: row.fx_review_reason.message } : {}),
  }));
}

function mergeFacts(entries: readonly PayerFacts[]): { facts: PayerFacts; conflict: boolean } {
  const facts: Record<string, unknown> = {};
  let conflict = false;
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry)) {
      if (value === undefined) continue;
      if (key in facts && JSON.stringify(facts[key]) !== JSON.stringify(value)) conflict = true;
      else facts[key] = value;
    }
  }
  return { facts, conflict };
}

type RowValue = Pick<ValuedRow, "gross_eur" | "withheld_eur" | "ecb"> & { problem?: string; rateProblem?: boolean };

/** EUR at the ECB rate of the day received for every row, also one the broker converted at its own rate. */
async function valueRows(rows: readonly ForeignIncomeRow[], ecb: EcbRateDeps | undefined): Promise<Map<ForeignIncomeRow, RowValue>> {
  const usable = rows.filter(row => row.conflict === undefined);
  const { distributions } = await extractLightyearDistributions(usable.map(statementRow), "ecb", ecb);
  const byIndex = new Map(distributions.map(item => [item.row_index, item]));
  return new Map(rows.map((row): [ForeignIncomeRow, RowValue] => {
    const valued = byIndex.get(usable.indexOf(row));
    if (!valued) return [row, { gross_eur: null, withheld_eur: null, ...(row.conflict !== undefined ? { problem: row.conflict } : {}) }];
    if (valued.fx_review_reason) {
      return [row, { gross_eur: null, withheld_eur: null, problem: valued.fx_review_reason.message, rateProblem: valued.fx_review_reason.code.startsWith("ecb_") }];
    }
    const fx = valued.fx_provenance;
    return [row, {
      gross_eur: valued.gross_eur, withheld_eur: valued.tax_eur,
      ...(fx?.source === "ecb" ? { ecb: { rate: fx.rate, rate_date: fx.rate_date } } : {}),
    }];
  }));
}

function neededFacts(row: ForeignIncomeRow, facts: PayerFacts): Need[] {
  const { certificate } = facts;
  return [
    ...(facts.payer_country === undefined ? ["payer_country" as const] : []),
    ...(facts.payer_name === undefined ? ["payer_name" as const] : []),
    ...(facts.payer_registry_code === undefined ? ["payer_registry_code" as const] : []),
    ...(row.kind === "dividend" && facts.holding_at_least_10_percent === undefined ? ["holding" as const] : []),
    ...(facts.max_rate_percent === undefined ? ["max_rate" as const] : []),
    ...(certificate === undefined ? ["certificate" as const] : []),
    ...(certificate && !certificate.confirms_each_payment ? ["certificate_per_payment" as const] : []),
    ...(certificate?.issuer === "investment_firm" && certificate.acceptance_confirmed !== true ? ["certificate_acceptance" as const] : []),
  ];
}

/** Papers to get for one payment. `rate` hints never change an amount. */
function documentsFor(row: ForeignIncomeRow, facts: PayerFacts, needs: readonly Need[]): DocumentCode[] {
  const share = row.gross > 0 ? row.withheld / row.gross : 0;
  const maybeUs = facts.payer_country === "US" || (facts.payer_country === undefined && row.isin.startsWith("US"));
  const aboveMaximum = facts.max_rate_percent !== undefined
    ? row.withheld > roundMoneyExact([row.gross, facts.max_rate_percent], [100])
    : share > 0.16;
  return [
    ...(needs.some(need => need.startsWith("certificate")) ? ["certificate" as const] : []),
    ...(row.kind === "dividend" && maybeUs && share >= 0.29 && share <= 0.31 ? ["w8ben_e" as const] : []),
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

/** Same day, currency and amounts with different references, and no differing ISINs. */
function possibleDuplicates(rows: readonly ForeignIncomeRow[]): string[][] {
  const groups = new Map<string, ForeignIncomeRow[]>();
  for (const row of rows) {
    const key = [row.kind, row.date, row.currency, row.gross, row.withheld].join("|");
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()]
    .filter(group => group.length > 1 && new Set(group.map(row => row.isin).filter(Boolean)).size < 2)
    .map(group => group.map(row => row.reference));
}

export async function computeForeignTaxCredit(params: {
  rows: readonly ForeignIncomeRow[];
  facts: ReadonlyArray<PayerFacts & { applies_to: readonly string[] }>;
  certificateAmounts: readonly CertificateAmounts[];
  ecb?: EcbRateDeps;
}): Promise<ForeignTaxCreditResult> {
  const { rows, facts: factEntries, certificateAmounts } = params;
  const result: ForeignTaxCreditResult = {
    lines: [], notReady: [], zeroTaxDividends: [], separateReview: [], funds: [], zeroTaxInterest: 0, zeroTaxConfirmed: 0,
    possibleDuplicates: [], unusedInputs: [],
  };
  const known = new Set(rows.flatMap(row => [row.reference, ...(row.isin ? [row.isin] : [])]));
  const references = new Set(rows.map(row => row.reference));
  result.unusedInputs = [
    ...factEntries.flatMap(entry => entry.applies_to).filter(key => !known.has(key)),
    ...certificateAmounts.map(entry => entry.reference).filter(reference => !references.has(reference)),
  ];

  const pending: Array<{ row: ForeignIncomeRow; facts: PayerFacts; conflict: boolean; statement?: ValuedRow["statement_amounts"] }> = [];
  for (const original of rows) {
    const { facts, conflict } = mergeFacts(factEntries
      .filter(entry => entry.applies_to.includes(original.reference) || (original.isin !== "" && entry.applies_to.includes(original.isin)))
      .map(({ applies_to: _keys, ...entry }) => entry));
    if (original.kind === "fund_distribution" || facts.is_fund === true) { result.funds.push(original); continue; }
    if (!conflict && facts.payer_country === "EE") { result.separateReview.push({ ...original, reason: "estonian_payer" }); continue; }
    if (!conflict && original.kind === "dividend" && facts.holding_at_least_10_percent === true) {
      result.separateReview.push({ ...original, reason: "holding_at_least_10_percent" });
      continue;
    }
    const certified = certificateAmounts.find(entry => entry.reference === original.reference);
    const row: ForeignIncomeRow = certified
      ? { ...original, gross: certified.gross, withheld: certified.withheld_tax, currency: normalizedCurrency(certified.currency ?? original.currency) }
      : original;
    if (certified) delete row.conflict;
    if (row.withheld === 0 && row.conflict === undefined) {
      if (certified) result.zeroTaxConfirmed++;
      else if (row.kind === "interest") result.zeroTaxInterest++;
      else result.zeroTaxDividends.push({ ...row, facts, gross_eur: null, withheld_eur: null, needs: [], documents: ["certificate"] });
      continue;
    }
    pending.push({ row, facts, conflict,
      ...(certified ? { statement: { currency: original.currency, gross: original.gross, withheld: original.withheld } } : {}) });
  }

  const values = await valueRows(pending.map(item => item.row), params.ecb);
  for (const { row, facts, conflict, statement } of pending) {
    const { problem, rateProblem, ...value } = values.get(row)!;
    const valued: ValuedRow = { ...row, ...value, ...(statement ? { statement_amounts: statement } : {}) };
    const needs: Need[] = [
      ...(problem !== undefined ? [rateProblem ? "ecb_rate" as const : "source_amounts" as const] : []),
      ...(conflict ? ["conflicting_facts" as const] : []),
      ...neededFacts(row, facts),
    ];
    const credit = needs.length === 0 ? creditOf(valued, facts.max_rate_percent!) : null;
    if (needs.length === 0 && credit === null) needs.push("estonian_rate");
    const documents = documentsFor(row, facts, needs);
    if (credit === null) result.notReady.push({ ...valued, facts, needs, documents, ...(problem !== undefined ? { problem } : {}) });
    else result.lines.push({ ...valued, gross_eur: valued.gross_eur!, withheld_eur: valued.withheld_eur!, facts, ...credit, documents });
  }
  result.possibleDuplicates = possibleDuplicates([...pending.map(item => item.row), ...result.zeroTaxDividends]);
  return result;
}
