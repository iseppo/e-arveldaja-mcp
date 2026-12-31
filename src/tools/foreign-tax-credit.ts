import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readOnly } from "../annotations.js";
import {
  FOREIGN_TAX_CREDIT_BASIS,
  FOREIGN_TAX_FACTS_CHECKED_AT,
  FOREIGN_TAX_SOURCES,
  FUND_NOT_COVERED_TEXT,
  HOLDING_REVIEW_TEXT,
} from "../estonian-tax-rules-foreign-credit.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { captureFileInputSnapshot } from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { isValidIsin } from "../isin.js";
import {
  computeForeignTaxCredit,
  foreignIncomeFromLightyear,
  NEEDS,
  normalizeIsin,
  normalizeText,
  selects,
  type CreditLine,
  type DocumentCode,
  type ForeignIncomeRow,
  type Need,
  type PendingRow,
} from "../foreign-tax-credit.js";
import type { EcbRateDeps } from "../fx/ecb-rates.js";
import { LIGHTYEAR_MAX_CSV_SIZE, parseAccountStatement, unknownLightyearTypes, type AccountStatementRow } from "../lightyear/csv.js";
import { todayInTallinn } from "../local-date.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson } from "../mcp-json.js";
import { roundMoney } from "../money.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { isStrictDate, validateOptionalStrictDateRange } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";

/** Room for the sandbox wrapper of sandboxExternalText: a value this tool returned can be passed back unchanged. */
const WRAPPER_CHARS = 160;
const text = (max: number) => z.string().min(1).max(max + WRAPPER_CHARS).transform(normalizeText)
  .refine(value => value !== "", "must not be blank").refine(value => value.length <= max, `must be at most ${max} characters`);
const strictDate = z.string().refine(isStrictDate, "must be a real date, YYYY-MM-DD");
const currency = z.string().regex(/^[A-Za-z]{3}$/).transform(value => value.toUpperCase());
const amount = z.number().finite().nonnegative().refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "at most two decimals");
const countryNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
/** ISO 3166-1 alpha-2. Intl.DisplayNames also knows regions, former countries and "ZZ". */
const COUNTRY_CODES = new Set((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
  "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW").split(" "));
const COUNTRY_ALIASES: Record<string, string> = { UK: "GB", EL: "GR" };
const country = z.string().regex(/^[A-Za-z]{2}$/).transform(value => COUNTRY_ALIASES[value.toUpperCase()] ?? value.toUpperCase())
  .refine(value => COUNTRY_CODES.has(value), "must be a two-letter ISO country code, e.g. DK");

const incomeRow = z.object({
  reference: text(80).describe("Unique ID of the payment"),
  kind: z.enum(["dividend", "interest", "fund_distribution"]),
  received_on: strictDate.describe("Day the money arrived"),
  currency,
  gross: amount.describe("Before foreign tax"),
  withheld_tax: amount,
  instrument: text(80).optional(),
  isin: text(12).optional(),
}).strict();

const payerFacts = z.object({
  applies_to: z.array(text(80)).min(1).max(200).describe("ISINs or payment references these facts cover"),
  payer_name: text(200).optional(),
  payer_registry_code: text(60).optional(),
  payer_country: country.optional().describe("Country of the paying company, never read from the ISIN"),
  holding_at_least_10_percent: z.boolean().optional(),
  is_fund: z.boolean().optional().describe("true when the payer is a fund or ETF, not a company"),
  max_rate_percent: z.number().finite().min(0).max(100).optional().describe("Highest rate that country could withhold: treaty rate, or its own law without a treaty"),
  certificate: z.object({
    issuer: z.enum(["tax_authority", "withholding_agent", "bank", "bank_transfer", "investment_firm"]).describe("bank_transfer = the transfer itself shows income and tax"),
    confirms_each_payment: z.boolean().describe("true only when it shows each payment and agrees with the amounts used"),
    acceptance_confirmed: z.boolean().optional().describe("investment_firm only: EMTA or the accountant accepted this proof"),
  }).strict().optional(),
}).strict();

const certificateAmounts = z.object({
  reference: text(80),
  gross: amount.refine(value => value > 0, "must be above 0"),
  withheld_tax: amount,
  currency: currency.optional(),
}).strict();

/** ISIN, Lightyear reference, day, or a short code: fixed shapes that cannot hold a sentence. All other imported text is wrapped. */
const FIXED_SHAPE = /^(?:[A-Z]{2}[A-Z0-9]{9}\d|[A-Z]{2}-[A-Z0-9]{10}|\d{4}-\d{2}-\d{2}|[A-Z0-9.]{0,8})$/;
const show = (value: string): string => FIXED_SHAPE.test(value) ? value : sandboxExternalText(value);

const DOCUMENTS: Record<DocumentCode, { what: string; issued_by: string; how: string }> = {
  certificate: {
    what: "Certificate of the foreign tax for each payment: payer's name, country and registry code, payment date, gross, tax withheld, currency. No prescribed form.",
    issued_by: "The foreign tax authority or the withholding agent. For dividends of foreign listed companies received through a bank, the bank.",
    how: "Send broker_request to the broker. Lightyear's app offers an account statement and an income statement (gross, tax and net per payment), but no separate tax certificate. " +
      "EMTA does not say whether an investment firm's statement is enough, in which language it must be, or whether it is attached to the return: ask EMTA or your accountant.",
  },
  w8ben_e: {
    what: "Form W-8BEN-E: if the payer is a US company, about 30% withheld suggests that the treaty rate was not applied. The treaty rate for portfolio dividends is typically 15%; confirm it.",
    issued_by: "The company itself fills it in.",
    how: "In Lightyear generate or upload it in the app under Documents; otherwise ask the broker. It lowers tax on later payments. Ask the broker how to reclaim what was already withheld.",
  },
  tm3: {
    what: "Certificate of residency TM3, for claiming back tax withheld above the treaty rate, or for having the treaty rate applied.",
    issued_by: "EMTA (Maksu- ja Tolliamet).",
    how: "Apply to EMTA for form TM3 and send it with a refund claim to the payer country's tax authority. Lightyear applies non-treaty rates outside the US, so the company claims this itself.",
  },
};

const REQUEST_ET = `Tere!

Palun väljastage meie ettevõttele [ettevõtte nimi, registrikood, kliendi- või kontonumber] tõend välisriigis kinnipeetud tulumaksu kohta. Vajame seda Eesti maksudeklaratsiooni TSD lisa 7 osa Ib täitmiseks.

Palun näidake iga väljamakse kohta eraldi:
- väljamakse tegija nimi, riik ja registrikood
- väljamakse kuupäev
- brutosumma enne maksu kinnipidamist
- kinnipeetud tulumaksu summa ja määr
- valuuta
- kes maksu kinni pidas

Kui maks peeti kinni enne raha jõudmist teieni (näiteks ADR-ide puhul), palun näidake ka see maks ja tegelik brutosumma. Aasta kogusummast ei piisa.

Väljamaksed:`;
const REQUEST_EN = `Hello,

Please issue our company [company name, registry code, client or account number] a certificate of income tax withheld abroad. We need it for the Estonian tax return (form TSD, annex 7, part Ib).

For each payment separately, please state:
- the payer's name, country and registry code
- the payment date
- the gross amount before tax
- the tax withheld and the rate
- the currency
- who withheld the tax

If tax was withheld before the money reached you (for example on ADRs), please also state that tax and the true gross amount. A yearly total is not enough.

Payments:`;

/** Values without spaces or odd characters may stand in the owner's text; anything else is left for the owner to fill in. */
const LISTABLE = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,39}$/;
/** Keeps one wrapped block below the size limit of sandboxExternalText. */
const LIST_BLOCK_ROWS = 100;

function brokerRequest(rows: readonly ForeignIncomeRow[]) {
  if (rows.length === 0) return undefined;
  const list = (source: ForeignIncomeRow["source"]) => {
    const payments = rows.filter(row => row.source === source)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(row => [row.date, row.instrument, row.isin, row.reference].map(value => LISTABLE.test(value) ? value : "-").join("; ") +
        `; ${/^[A-Z]{3}$/.test(row.currency) ? row.currency : "-"} ${roundMoney(row.gross).toFixed(2)}; tax ${roundMoney(row.withheld).toFixed(2)}`);
    const blocks: string[] = [];
    for (let start = 0; start < payments.length; start += LIST_BLOCK_ROWS) {
      blocks.push(sandboxExternalText(payments.slice(start, start + LIST_BLOCK_ROWS).join("\n")));
    }
    return blocks.join("\n");
  };
  const lightyear = list("lightyear_statement");
  const other = list("rows");
  return {
    how: "Put the payment list under the text you choose and fill in the company's details. The owner sends it; this server sends nothing.",
    text_et: REQUEST_ET, text_en: REQUEST_EN,
    ...(lightyear ? { payments_lightyear: lightyear } : {}),
    ...(other ? { payments_other_brokers: other } : {}),
  };
}

const money = (rows: readonly CreditLine[], key: "gross_eur" | "withheld_eur" | "creditable_eur" | "reclaim_abroad_eur" | "not_creditable_rest_eur") =>
  roundMoney(rows.reduce((sum, row) => sum + row[key], 0));

function groupBy<T>(rows: readonly T[], key: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.values()];
}

const identity = (row: ForeignIncomeRow) => ({
  ...(row.instrument ? { instrument: show(row.instrument) } : {}),
  ...(row.isin ? { isin: show(row.isin) } : {}),
});
const instrumentKey = (row: ForeignIncomeRow) => isValidIsin(row.isin) ? "isin:" + row.isin : "payment:" + row.reference;

function lineDto(row: CreditLine) {
  return {
    "7101_registry_code": show(row.facts.payer_registry_code!),
    "7102_name": sandboxExternalText(row.facts.payer_name!),
    "7103_country": row.facts.payer_country!,
    "7110_income_type": row.kind === "interest" ? "704" : "703",
    "7120_received": row.date,
    "7130_gross_eur": row.gross_eur,
    "7140_withheld_eur": row.withheld_eur,
    "7150_creditable_eur": row.creditable_eur,
    ...(row.reclaim_abroad_eur ? { reclaim_abroad_eur: row.reclaim_abroad_eur } : {}),
    ...(row.not_creditable_rest_eur ? { not_creditable_rest_eur: row.not_creditable_rest_eur } : {}),
    reference: show(row.reference), ...identity(row),
    paid: { currency: row.currency, gross: row.gross, withheld: row.withheld, ...(row.ecb ? { ecb_rate: row.ecb.rate, rate_date: row.ecb.rate_date } : {}) },
    max_rate_percent: row.facts.max_rate_percent!,
    proof: row.facts.certificate!.issuer,
    ...(row.statement_amounts ? { amounts_from: "certificate", replaced_statement_amounts: { ...row.statement_amounts, currency: show(row.statement_amounts.currency) } } : {}),
    ...(row.documents.length ? { documents: row.documents } : {}),
  };
}

function knownFacts(row: PendingRow) {
  const { payer_name, payer_registry_code, certificate, ...rest } = row.facts;
  return {
    ...rest,
    ...(payer_name !== undefined ? { payer_name: sandboxExternalText(payer_name) } : {}),
    ...(payer_registry_code !== undefined ? { payer_registry_code: show(payer_registry_code) } : {}),
    ...(certificate ? { certificate: certificate.issuer } : {}),
  };
}

const duplicateDto = (row: PendingRow) => row.possible_duplicate_of ? { possible_duplicate_of: row.possible_duplicate_of.map(show) } : {};

function notReadyDto(group: readonly PendingRow[]) {
  const row = group[0]!;
  const known = knownFacts(row);
  return {
    ...identity(row), kind: row.kind,
    ...(row.facts.payer_country === undefined && /^[A-Z]{2}/.test(row.isin) ? { isin_prefix_hint: row.isin.slice(0, 2) } : {}),
    needs: row.needs,
    ...(row.conflicting ? { conflicting: row.conflicting } : {}),
    ...(row.documents.length ? { documents: row.documents } : {}),
    ...(Object.keys(known).length ? { known } : {}),
    payments: group.map(item => ({
      reference: show(item.reference), date: show(item.date), currency: show(item.currency), gross: item.gross, withheld: item.withheld,
      gross_eur: item.gross_eur, withheld_eur: item.withheld_eur,
      ...(item.statement_amounts ? { amounts_from: "certificate" } : {}),
      ...duplicateDto(item),
      ...(item.problem !== undefined ? { problem: item.problem } : {}),
    })),
  };
}

const paymentDto = (row: ForeignIncomeRow) => ({
  reference: show(row.reference), date: show(row.date), currency: show(row.currency), gross: row.gross, withheld: row.withheld,
});

export interface ForeignTaxCreditToolDeps {
  /** ECB source (tests inject an offline fetch). */
  ecb?: EcbRateDeps;
}

export function registerForeignTaxCreditTool(server: McpServer, runtimeSafetyContext: RuntimeSafetyContext, deps: ForeignTaxCreditToolDeps = {}): void {
  registerTool(server, "check_foreign_tax_credit",
    "Tax withheld abroad on a company's dividends (holding below 10%) and interest: ready lines for TSD lisa 7 part Ib, totals by country, what is still missing, " +
    "documents to get and a request text for the broker. Read-only: files and books nothing. Run first without payer_facts, ask the owner for what needs lists, then run again. Never guess a fact.",
    {
      file_path: z.string().optional().describe(`Lightyear AccountStatement CSV path/base64. ${INLINE_INPUT_LIMIT_NOTE}`),
      file_ref: z.string().optional().describe("Lightyear AccountStatement file reference"),
      rows: z.array(incomeRow).max(500).optional().describe("Payments from other brokers, one per payment. Not those already in the file."),
      payer_facts: z.array(payerFacts).max(300).optional().describe("Only facts the owner confirmed or a document shows. Entries for one payment add up."),
      certificate_amounts: z.array(certificateAmounts).max(500).optional().describe("Gross and tax from a certificate when they differ from the statement, e.g. an ADR dividend shown with no tax. Used for part Ib only."),
      separate_payments: z.array(z.array(text(80)).min(2).max(50)).max(100).optional()
        .describe("Only when the owner confirmed it: lists of references that look like one payment (possible_duplicate) but are different payments"),
      date_from: strictDate.optional().describe("First day received"),
      date_to: strictDate.optional().describe("Last day received"),
    },
    { ...readOnly, openWorldHint: true, title: "Check Foreign Tax Credit" },
    async ({ file_path, file_ref, rows = [], payer_facts = [], certificate_amounts = [], separate_payments = [], date_from, date_to }) => {
      const hasFile = file_path !== undefined || file_ref !== undefined;
      if (!hasFile && rows.length === 0) return toolError({ error: "Pass a Lightyear account statement (file_path or file_ref), rows, or both." });
      const rangeError = validateOptionalStrictDateRange("date_from", date_from, "date_to", date_to);
      if (rangeError) return toolError({ error: rangeError });
      let statement: AccountStatementRow[] = [];
      if (hasFile) {
        const csv = (await captureFileInputSnapshot(
          { ...(file_path !== undefined ? { file_path } : {}), ...(file_ref !== undefined ? { file_ref } : {}) },
          { runtimeSafetyContext, operation: FILE_REFERENCE_OPERATIONS.lightyearStatement, allowedExtensions: [".csv"], maxSize: LIGHTYEAR_MAX_CSV_SIZE },
        )).text();
        try {
          statement = parseAccountStatement(csv);
        } catch (error) {
          // The parser quotes cells of the file.
          return toolError({ error: "The file could not be read as a Lightyear account statement CSV.", detail: sandboxExternalText(error instanceof Error ? error.message : "") });
        }
      }
      const all: ForeignIncomeRow[] = [
        ...foreignIncomeFromLightyear(statement),
        ...rows.map(row => ({
          source: "rows" as const, reference: row.reference, kind: row.kind, date: row.received_on, currency: row.currency,
          gross: row.gross, withheld: row.withheld_tax, instrument: row.instrument ?? "", isin: normalizeIsin(row.isin ?? ""),
        })),
      ];
      // A shared reference would let one certificate or one answer count for two payments.
      const repeats = (list: readonly string[]) => list.filter((reference, index) => list.indexOf(reference) !== index);
      const repeated = [...new Set([...repeats(all.map(row => row.reference)), ...repeats(certificate_amounts.map(entry => entry.reference))])];
      if (repeated.length > 0) {
        return toolError({ error: "Each payment needs its own reference, given once.", repeated_references: repeated.map(show) });
      }
      const ambiguous = [...new Set(payer_facts.flatMap(entry => entry.applies_to))].filter(key =>
        all.some(row => row.reference === key) && all.some(row => row.reference !== key && selects(key, row)));
      if (ambiguous.length > 0) {
        return toolError({ error: "applies_to is one payment's reference and another payment's ISIN. Use the references of the payments you mean.", ambiguous_selectors: ambiguous.map(show) });
      }
      // A date that cannot be read stays in, as not ready, instead of disappearing.
      const inPeriod = (row: ForeignIncomeRow) => !isStrictDate(row.date) || ((!date_from || row.date >= date_from) && (!date_to || row.date <= date_to));
      const result = await computeForeignTaxCredit({ rows: all, inPeriod, facts: payer_facts, certificateAmounts: certificate_amounts,
        separatePayments: separate_payments, today: (deps.ecb?.today ?? (() => todayInTallinn()))(), ecb: deps.ecb });

      const { lines, notReady, zeroTaxDividends, separateReview, funds } = result;
      lines.sort((a, b) => a.date.localeCompare(b.date) || a.facts.payer_name!.localeCompare(b.facts.payer_name!));
      const usedNeeds = [...new Set([...notReady, ...zeroTaxDividends].flatMap(row => row.needs))] as Need[];
      const usedDocuments = [...new Set([...lines, ...notReady, ...zeroTaxDividends].flatMap(row => row.documents))];
      const unknownTypes = unknownLightyearTypes(statement);
      const reasons = new Set(separateReview.map(row => row.reason));

      return { content: [{ type: "text", text: toMcpJson({
        summary: {
          ready: lines.length, not_ready: notReady.length, dividends_without_visible_tax: zeroTaxDividends.length,
          separate_review: separateReview.length, fund_distributions: funds.length,
          interest_without_tax: result.zeroTaxInterest, certificate_shows_no_tax: result.zeroTaxConfirmed,
          withheld_eur: money(lines, "withheld_eur"), creditable_eur: money(lines, "creditable_eur"),
          reclaim_abroad_eur: money(lines, "reclaim_abroad_eur"), not_creditable_rest_eur: money(lines, "not_creditable_rest_eur"),
          note: "EUR totals cover ready lines only.",
        },
        ready_lines_by_month: groupBy(lines, row => row.date.slice(0, 7)).map(group => ({ declare_for_month: group[0]!.date.slice(0, 7), lines: group.map(lineDto) })),
        totals_by_country: groupBy(lines, row => row.facts.payer_country!)
          .map(group => ({
            country: group[0]!.facts.payer_country!, country_name: countryNames.of(group[0]!.facts.payer_country!), lines: group.length,
            gross_eur: money(group, "gross_eur"), withheld_eur: money(group, "withheld_eur"), creditable_eur: money(group, "creditable_eur"),
            reclaim_abroad_eur: money(group, "reclaim_abroad_eur"), not_creditable_rest_eur: money(group, "not_creditable_rest_eur"),
          })).sort((a, b) => a.country.localeCompare(b.country)),
        ...(notReady.length ? {
          not_ready: groupBy(notReady, row => JSON.stringify([instrumentKey(row), row.kind, row.needs, row.conflicting, row.documents, row.facts])).map(notReadyDto),
        } : {}),
        ...(usedNeeds.length ? { needs_explained: Object.fromEntries(usedNeeds.map(need => [need, NEEDS[need]])) } : {}),
        ...(zeroTaxDividends.length ? { dividends_without_visible_tax: {
          note: "The source shows no foreign tax, but tax may have been taken before the broker received the money, for example on an ADR or a US-listed company of another country. " +
            "The gross shown may then already be a net amount. This server cannot tell which rows these are. The true gross and tax come only from a certificate: pass them in certificate_amounts.",
          documents: ["certificate"],
          by_payer: groupBy(zeroTaxDividends, instrumentKey).map(group => ({ ...identity(group[0]!), payments: group.map(row => ({ ...paymentDto(row), ...duplicateDto(row) })) })),
        } } : {}),
        ...(separateReview.length ? { separate_review: {
          ...(reasons.has("holding_at_least_10_percent") ? { holding_at_least_10_percent: HOLDING_REVIEW_TEXT } : {}),
          ...(reasons.has("estonian_payer") ? { estonian_payer: "Income from an Estonian payer gives no foreign tax credit and is not entered in part Ib." } : {}),
          rows: separateReview.map(row => ({ reason: row.reason, ...identity(row), ...paymentDto(row) })),
        } } : {}),
        ...(funds.length ? { fund_distributions_not_covered: {
          note: FUND_NOT_COVERED_TEXT,
          by_fund: groupBy(funds, row => `${instrumentKey(row)}|${row.currency}`).map(group => ({
            ...identity(group[0]!), currency: show(group[0]!.currency), payments: group.length,
            gross: roundMoney(group.reduce((sum, row) => sum + row.gross, 0)), withheld: roundMoney(group.reduce((sum, row) => sum + row.withheld, 0)),
          })),
        } } : {}),
        ...(usedDocuments.length ? { documents_explained: Object.fromEntries(usedDocuments.map(code => [code, DOCUMENTS[code]])) } : {}),
        ...(() => {
          const request = brokerRequest([...notReady, ...zeroTaxDividends].filter(row => row.documents.includes("certificate")));
          return request ? { broker_request: request } : {};
        })(),
        ...(result.certificateAmountsNotUsed.length || result.unusedInputs.length || unknownTypes.count ? { warnings: [
          ...groupBy(result.certificateAmountsNotUsed, item => item.conflicting.join(", ")).map(group =>
            `certificate_amounts for ${group.map(item => show(item.reference)).join(", ")} were not used: ` +
            (group[0]!.conflicting.length ? `the answers contradict each other on ${group[0]!.conflicting.join(", ")}.` : "payer_facts must first give one accepted certificate that shows each payment.") +
            " The source's figures are kept."),
          ...(result.unusedInputs.length ? [`No payment in this period matches ${result.unusedInputs.map(show).join(", ")}; those facts or amounts were not used.`] : []),
          ...(unknownTypes.count ? [`${unknownTypes.count} statement row(s) of an unknown type were left out: ${unknownTypes.types.map(show).join(", ")}.`] : []),
        ] } : {}),
        notes: [
          FOREIGN_TAX_CREDIT_BASIS,
          "Credit already used is not known here. Subtract what earlier TSD returns used, separately for each country.",
          "Declare each ready line for the month the income arrived. If that month's TSD is already filed, correct that return. The return is due on the 10th of the next month. " +
            "If the only proof is a yearly total, that income goes into the return for the month the certificate arrived; such lines are not prepared here.",
          "7150 is the lowest of the tax withheld, gross × max_rate_percent and gross × the Estonian rate. The e-form supplies the Estonian rate and its own cent rounding: check its figure. " +
            "Tax above the treaty rate is reclaimed abroad, not credited.",
          "EUR amounts use the ECB rate of the day received (the last rate before it on a weekend or ECB holiday), also when the broker converted at its own rate.",
        ],
        sources: { ...FOREIGN_TAX_SOURCES, checked: FOREIGN_TAX_FACTS_CHECKED_AT },
      }) }] };
    },
  );
}
