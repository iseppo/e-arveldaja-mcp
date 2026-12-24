import { roundMoney } from "./money.js";
import { isStrictDate } from "./strict-date.js";
import { buildLimitedVatGuidance, type LimitedVatGuidance } from "./limited-vat-guidance.js";

/** Statute for limited VAT registration on services from unregistered foreign suppliers. */
export const LIMITED_REGISTRATION_RULE_CODE = "KMS § 21 lg 1";

// Date-gated Estonian tax reference data + deterministic detectors.
//
// This is the "knowledge as data" layer: a single, maintainable source for the
// Estonian VAT/income-tax rules the booking flow surfaces. Code detects when a
// rule applies and pushes a structured note into the tool response at the exact
// moment it is relevant — the agent does not have to remember the rules, and the
// always-loaded tool list stays lean.
//
// See buildTaxRulesReference for the scope of each verification. When the law
// changes, update the values here and keep the effective dates — every consumer
// reads from this module.

export interface VatRatePeriod {
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD), or null while still in force. */
  to: string | null;
  /** Rate in percent. */
  rate: number;
}

export interface ReducedVatRate {
  rate: number;
  /** What the rate applies to. */
  applies: string;
  /** Effective from (YYYY-MM-DD), or null if long-standing. */
  from: string | null;
  basis: string;
}

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

/** Recursively freeze trusted rule literals so nested metadata cannot drift at runtime. */
function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

const VAT_STANDARD_RATE_TIMELINE_SOURCE: VatRatePeriod[] = [
  { from: "2009-07-01", to: "2023-12-31", rate: 20 },
  { from: "2024-01-01", to: "2025-06-30", rate: 22 },
  { from: "2025-07-01", to: null, rate: 24 },
];

const VAT_REDUCED_RATE_SOURCE: ReducedVatRate[] = [
  { rate: 13, applies: "majutus / majutus hommikusöögiga (accommodation)", from: "2025-01-01", basis: "KMS § 15" },
  { rate: 9, applies: "raamatud, perioodika/ajakirjandus, ravimid, meditsiiniseadmed", from: "2025-01-01", basis: "KMS § 15" },
  { rate: 0, applies: "eksport, ühendusesisene käive jms", from: null, basis: "KMS § 15 lg 3–4" },
];

export type VatSourceId = "registration-threshold" | "vat-rates" | "input-vat-restrictions";
interface VatSource {
  id: VatSourceId;
  authority: string;
  title: string;
  url: string;
}

/**
 * Canonical, dated VAT rule metadata for every current prompt/tool surface.
 * Historical timeline entries remain available for invoice-date validation;
 * `rates.current` is the deliberately small current-rate presentation set.
 */
export const ESTONIAN_VAT_METADATA = deepFreeze({
  schema_version: "1.0.0",
  rules_version: "ee-vat-2026-12-24",
  jurisdiction: "EE",
  currency: "EUR",
  verified_at: "2026-12-24",
  verification_scope: "Current VAT rates, registration threshold and KMS § 30 restrictions. Scope guidance last checked 2026-07-19.",
  sources: [
    {
      id: "registration-threshold",
      authority: "Estonian Tax and Customs Board (EMTA)",
      title: "VAT registration threshold calculation from 1 January 2025",
      url: "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/registration-vat-payer/threshold-calculation-1-january-2025",
    },
    {
      id: "vat-rates",
      authority: "Estonian Tax and Customs Board (EMTA)",
      title: "Value-added tax rates",
      url: "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/vat-rates-and-supply-exempt-tax/value-added-tax-rates",
    },
    {
      id: "input-vat-restrictions",
      authority: "Estonian Tax and Customs Board (EMTA)",
      title: "Restrictions on deduction of input VAT",
      url: "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/calculation-and-refund-vat/restrictions-deduction-input-vat",
    },
  ] satisfies VatSource[],
  registration: {
    threshold: {
      amount: 40_000,
      currency: "EUR",
      basis: "KMS § 19 lg 1",
      summary: "Registration duty is assessed after qualifying Estonian calendar-year turnover exceeds the threshold.",
      source_ids: ["registration-threshold"] satisfies VatSourceId[],
    },
    scope_effective_from: "2025-01-01",
    scope_summary: "Taxable and zero-rated turnover counts; non-incidental real-estate, insurance, and financial turnover can count; social-type exempt services such as healthcare and education remain excluded; only turnover whose place of supply is Estonia counts; other fact-specific exclusions require review.",
    source_ids: ["registration-threshold"] satisfies VatSourceId[],
  },
  rates: {
    current: [
      VAT_STANDARD_RATE_TIMELINE_SOURCE.at(-1)!.rate,
      ...VAT_REDUCED_RATE_SOURCE.map(rate => rate.rate),
    ],
    standard: {
      rate: VAT_STANDARD_RATE_TIMELINE_SOURCE.at(-1)!.rate,
      effective_from: VAT_STANDARD_RATE_TIMELINE_SOURCE.at(-1)!.from,
      basis: "KMS § 15 lg 1",
      summary: `The standard Estonian VAT rate is ${VAT_STANDARD_RATE_TIMELINE_SOURCE.at(-1)!.rate}% from ${VAT_STANDARD_RATE_TIMELINE_SOURCE.at(-1)!.from}.`,
      source_ids: ["vat-rates"] satisfies VatSourceId[],
      timeline: VAT_STANDARD_RATE_TIMELINE_SOURCE,
    },
    reduced: VAT_REDUCED_RATE_SOURCE,
    basis: "KMS § 15",
    source_ids: ["vat-rates"] satisfies VatSourceId[],
  },
  input_vat_restrictions: {
    basis: "KMS § 29–30",
    summary: "Input VAT deductibility depends on business use and statutory restrictions, including entertainment and passenger-car limits.",
    source_ids: ["input-vat-restrictions"] satisfies VatSourceId[],
  },
});

/**
 * Standard VAT rate timeline (KMS § 15 lg 1). 20% → 22% (1.01.2024) →
 * 24% (1.07.2025). Used to book historical/future invoices at the rate that was
 * actually in force on the invoice date.
 */
export const STANDARD_VAT_RATE_TIMELINE: readonly VatRatePeriod[] =
  ESTONIAN_VAT_METADATA.rates.standard.timeline;

/** Standard VAT rate (%) in force on the given ISO date, or null if not a valid calendar date. */
export function standardVatRateOn(dateISO: string | undefined | null): number | null {
  const d = dateISO?.slice(0, 10);
  if (!d || !isStrictDate(d)) return null;
  const period = STANDARD_VAT_RATE_TIMELINE.find(p => d >= p.from && (p.to === null || d <= p.to));
  return period ? period.rate : null;
}

/**
 * Reduced VAT rates currently in force (KMS § 15). Accommodation rose 9% → 13%
 * and press 5% → 9% on 1.01.2025.
 */
export const REDUCED_VAT_RATES: readonly ReducedVatRate[] =
  ESTONIAN_VAT_METADATA.rates.reduced;

export interface HistoricalReducedVatRate {
  rate: number;
  applies: string;
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD). */
  to: string;
  basis: string;
}

/**
 * Reduced VAT rates that are no longer in force (KMS § 15), so an older
 * receipt at its then-valid reduced rate is not read as an implausible rate.
 * Verified 2026-10-26 against EMTA:
 * - accommodation 9% until 31.12.2024, 13% from 1.01.2025 —
 *   https://www.emta.ee/ariklient/maksud-ja-tasumine/kaibemaks/kaibemaksumaarad-ja-maksuvaba-kaive/kaibemaksumaaraga-13-maksustatav-kaive
 *   ("Alates 1. jaanuarist 2025 on senise 9% asemel 13% käibemaksumääraga maksustatud majutus …");
 * - press publications 5% from 1.08.2022 to 31.12.2024, 9% again from 1.01.2025 —
 *   https://www.emta.ee/ariklient/maksud-ja-tasumine/kaibemaks/kaibemaksumaarad-ja-maksuvaba-kaive/kaibemaksumaaraga-9-maksustatav-kaive
 *   ("Alates 1. augustist 2022 kuni 31. detsembrini 2024 oli ajakirjandusväljaannete maksumäär 5%");
 * - the 9% reduced rate (books, medicines, accommodation, press until
 *   31.07.2022) has applied since 1.01.2009 (5% → 9%, RTL 2008, 102, 1456);
 *   the standard-rate timeline starts 1.07.2009, so earlier dates find no rate.
 * Statute: KMS § 15 (https://www.riigiteataja.ee/akt/KMS#para15). Cash-basis
 * transitional rules (KMS § 46 lg 26–27) keep the old rate for supplies
 * invoiced before 2025, so they need no entry here.
 */
const HISTORICAL_REDUCED_VAT_RATES: readonly HistoricalReducedVatRate[] = deepFreeze([
  {
    rate: 9,
    applies: "majutus (13% alates 2025-01-01); raamatud, ravimid; ajakirjandus kuni 2022-07-31",
    from: "2009-01-01",
    to: "2024-12-31",
    basis: "KMS § 15 lg 2 (redaktsioon kuni 31.12.2024)",
  },
  {
    rate: 5,
    applies: "ajakirjandusväljaanded (9% alates 2025-01-01)",
    from: "2022-08-01",
    to: "2024-12-31",
    basis: "KMS § 15 lg 2¹ (redaktsioon kuni 31.12.2024)",
  },
]) as readonly HistoricalReducedVatRate[];

/**
 * Every VAT rate (%) in force on the given ISO date: the standard rate, each
 * current reduced rate whose `from` is on or before the date, and each ended
 * reduced rate whose period covers it. Empty for an invalid date.
 */
export function vatRatesInForceOn(dateISO: string | undefined | null): number[] {
  const standardRate = standardVatRateOn(dateISO);
  if (standardRate === null) return [];
  const d = dateISO!.slice(0, 10);
  return [...new Set([
    standardRate,
    ...REDUCED_VAT_RATES
      .filter(reduced => reduced.from === null || d >= reduced.from)
      .map(reduced => reduced.rate),
    ...HISTORICAL_REDUCED_VAT_RATES
      .filter(reduced => d >= reduced.from && d <= reduced.to)
      .map(reduced => reduced.rate),
  ])];
}

export interface RepresentationMonthlyLimitPeriod {
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD), or null while still in force. */
  to: string | null;
  /** Tax-free allowance in euros per calendar month. */
  amount: number;
}

/**
 * Representation/entertainment tax-free monthly allowance (TuMS § 49 lg 4). The
 * per-calendar-month figure was 32 € through 2024 and rose to 50 € on
 * 2025-01-01; the separate 2% year-to-date payroll component is unchanged. Kept
 * as a date-gated timeline so a cumulative limit is computed at the rate that
 * was actually in force for the reporting date's year (a 2024 filing must use
 * 32 €/month, not the current 50 €).
 */
export const REPRESENTATION_MONTHLY_LIMIT_TIMELINE: readonly RepresentationMonthlyLimitPeriod[] = [
  { from: "2000-01-01", to: "2024-12-31", amount: 32 },
  { from: "2025-01-01", to: null, amount: 50 },
];

/** Representation tax-free allowance (€/calendar month) in force on the given ISO date, or null if not a valid calendar date. */
export function representationMonthlyLimitOn(dateISO: string | undefined | null): number | null {
  const d = dateISO?.slice(0, 10);
  if (!d || !isStrictDate(d)) return null;
  const period = REPRESENTATION_MONTHLY_LIMIT_TIMELINE.find(p => d >= p.from && (p.to === null || d <= p.to));
  return period ? period.amount : null;
}

// ---------------------------------------------------------------------------
// Corporate income tax (CIT) on distributed profits — TuMS § 50.
// ---------------------------------------------------------------------------

export interface CitRatePeriod {
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD), or null while still in force. */
  to: string | null;
  /** Numerator of the net-basis rate (e.g. 22 in 22/78). */
  num: number;
  /** Denominator of the net-basis rate (e.g. 78 in 22/78). */
  den: number;
}

/**
 * CIT rate timeline on distributed profits (TuMS § 50, rate per TuMS § 4).
 * 21/79 → 20/80 (1.01.2015) → 22/78 (1.01.2025). The tax is computed on the
 * NET distribution (rate × net) and is the company's own current-period
 * income-tax expense — it is not part of the distribution itself.
 */
export const CIT_RATE_TIMELINE: readonly CitRatePeriod[] = [
  { from: "2015-01-01", to: "2024-12-31", num: 20, den: 80 },
  { from: "2025-01-01", to: null, num: 22, den: 78 },
];

export interface CitRate {
  num: number;
  den: number;
  formatted: string;
}

/**
 * Estonian corporate income tax rate on distributed profits (TuMS § 50) in
 * force on the given date. ISO-date string compare is only safe for strict
 * YYYY-MM-DD, so anything else is rejected defensively — a DD.MM.YYYY value
 * would compare lexically wrong and silently pick 20/80 for a 2025
 * distribution. Dates before the first timeline period use the earliest
 * period's rate (pre-2015 distributions are out of scope for this server).
 */
export function getCitRateForDate(effective_date: string): CitRate {
  if (!isStrictDate(effective_date)) {
    throw new Error(`getCitRateForDate requires YYYY-MM-DD; got ${JSON.stringify(effective_date)}`);
  }
  const period =
    CIT_RATE_TIMELINE.find(p => effective_date >= p.from && (p.to === null || effective_date <= p.to))
    ?? CIT_RATE_TIMELINE[0];
  return { num: period.num, den: period.den, formatted: `${period.num}/${period.den}` };
}

/** The CIT rate currently in force (the timeline's open-ended period). Used to render tool descriptions from data. */
export function currentCitRate(): CitRate {
  const period = CIT_RATE_TIMELINE[CIT_RATE_TIMELINE.length - 1];
  return { num: period.num, den: period.den, formatted: `${period.num}/${period.den}` };
}

/** The representation monthly allowance (€/month) currently in force. Used to render tool descriptions from data. */
export function currentRepresentationMonthlyLimit(): number {
  return REPRESENTATION_MONTHLY_LIMIT_TIMELINE[REPRESENTATION_MONTHLY_LIMIT_TIMELINE.length - 1].amount;
}

/**
 * VAT registration threshold (KMS § 19 lg 1): registration duty arises when
 * taxable/0% turnover (plus non-incidental real-estate, insurance, and
 * financial turnover under the 2025 composition rules) exceeds this within a
 * calendar year.
 */
export const VAT_REGISTRATION_THRESHOLD_EUR = ESTONIAN_VAT_METADATA.registration.threshold.amount;
export const VAT_REGISTRATION_SCOPE_BASIS = "KMS § 19 ja § 19¹ lg 3";
export const VAT_ACQUISITION_BASIS = "KMS § 21 lg 2";
export const OU_LOAN_RESTRICTIONS_BASIS = "ÄS § 159";
/** VAT-only verification date; intentionally independent from unrelated tax-rule verification. */
export const VAT_RULES_VERIFIED_AT = ESTONIAN_VAT_METADATA.verified_at;
export const VAT_REGISTRATION_THRESHOLD_DISPLAY = `${VAT_REGISTRATION_THRESHOLD_EUR.toLocaleString("en-US").replace(/,/g, " ")} ${ESTONIAN_VAT_METADATA.registration.threshold.currency}`;
export const CURRENT_VAT_RATES_DISPLAY = ESTONIAN_VAT_METADATA.rates.current
  .map(rate => `${rate}%`)
  .join(", ");

export function vatSourceById(id: VatSourceId): typeof ESTONIAN_VAT_METADATA.sources[number] {
  const source = ESTONIAN_VAT_METADATA.sources.find(candidate => candidate.id === id);
  if (!source) throw new Error("Canonical VAT metadata source is missing");
  return source;
}

const VAT_TEMPLATE_VALUES = Object.freeze({
  THRESHOLD_DISPLAY: VAT_REGISTRATION_THRESHOLD_DISPLAY,
  THRESHOLD_RAW: String(ESTONIAN_VAT_METADATA.registration.threshold.amount),
  SCOPE_EFFECTIVE_DATE: ESTONIAN_VAT_METADATA.registration.scope_effective_from,
  CURRENT_RATES: CURRENT_VAT_RATES_DISPLAY,
  STANDARD_RATE: `${ESTONIAN_VAT_METADATA.rates.standard.rate}%`,
  STANDARD_RATE_RAW: String(ESTONIAN_VAT_METADATA.rates.standard.rate),
  STANDARD_RATE_EFFECTIVE_DATE: ESTONIAN_VAT_METADATA.rates.standard.effective_from,
  VERIFIED_DATE: ESTONIAN_VAT_METADATA.verified_at,
  THRESHOLD_SOURCE_URL: vatSourceById("registration-threshold").url,
  RATES_SOURCE_URL: vatSourceById("vat-rates").url,
  INPUT_VAT_RESTRICTIONS_SOURCE_URL: vatSourceById("input-vat-restrictions").url,
} as const);

const VAT_TEMPLATE_TOKEN = /\{\{E_ARVELDAJA_VAT:([A-Z][A-Z0-9_]*)\}\}/g;
const VAT_TEMPLATE_NAMESPACE = /E_ARVELDAJA_VAT/i;
const VAT_TEMPLATE_ERROR = "Invalid canonical VAT template token";

/**
 * Expand canonical VAT facts in a trusted repository-owned template. Unknown,
 * malformed, or unclosed VAT namespace tokens fail closed without echoing the
 * template into the error message.
 */
export function renderVatMetadataTokens(template: string): string {
  const rendered = template.replace(VAT_TEMPLATE_TOKEN, (_token, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(VAT_TEMPLATE_VALUES, key)) {
      throw new Error(VAT_TEMPLATE_ERROR);
    }
    return VAT_TEMPLATE_VALUES[key as keyof typeof VAT_TEMPLATE_VALUES];
  });
  if (VAT_TEMPLATE_NAMESPACE.test(rendered)) {
    throw new Error(VAT_TEMPLATE_ERROR);
  }
  return rendered;
}

export interface TaxRuleReference {
  /** Statutory code, e.g. "TuMS § 49 lg 4". */
  code: string;
  /** Short headline. */
  title: string;
  /** Plain-language summary of the rule and the figures. */
  summary: string;
  /** Statutory / EMTA basis. */
  basis: string;
}

const employeeVat = "Oma töötajate toitlustuse ja majutuse sisendkäibemaksu üldjuhul maha ei arvata (KMS § 30 lg 1). " +
  "Töötaja töölähetuse majutuse sisendkäibemaks on mahaarvatav (lg 2). Muul juhul võib tegu olla ka erisoodustusega (TuMS § 48).";
const carBasis = "KMS § 30 lg 3 (piirang) ja lg 4 (erandid), § 29 lg 1";

function carDeduction(invoiceDate?: string | null) {
  const rule = "M1-kategooria sõiduauto soetuse ja kasutuse sisendkäibemaksust võib üldjuhul maha arvata kuni 50%. " +
    "100% mahaarvamiseks peab kehtima erand, näiteks tõendatud kasutus ainult ettevõtluses, takso, õppesõit, edasimüük või rent. ";
  const earlier = "Ainult ettevõtluses kasutamist tuleb tõendada koos EMTA teavitusega (KMS § 30 lg 6).";
  const later = "EMTAt eraldi teavitama ei pea. Täielikult ettevõtluses kasutatavad autod (v.a edasimüügiks või rentimiseks soetatud) ja nende mahaarvatud käibemaks näita KMD lahtris 5.3, osaliselt kasutatavad lahtris 5.4.";
  if (!invoiceDate || !isStrictDate(invoiceDate)) return rule +
    "Kuni 31.12.2026 tuleb ainult ettevõtluses kasutatava auto sisendkäibemaksu 100% mahaarvamiseks EMTAt teavitada. Alates 01.01.2027 " + later;
  return rule + (invoiceDate < "2027-01-01" ? earlier : later);
}

/**
 * Reference catalogue of the deterministic deduction restrictions and the
 * tax-free limits an Estonian micro-company hits most often. Surfaced read-only
 * via the `earveldaja://tax_rules` resource. Figures verified against EMTA
 * (no 2026 or 2027 changes to VAT rates, representation or donation limits).
 */
export const DEDUCTION_AND_LIMIT_RULES: readonly TaxRuleReference[] = [
  {
    code: "KMS § 30",
    title: "Külaliste vastuvõtt / esinduskulu — sisendkäibemaks ei ole mahaarvatav",
    summary:
      "Külaliste või koostööpartnerite vastuvõtu kulude sisendkäibemaksu üldjuhul maha ei arvata. " + employeeVat,
    basis: "KMS § 30 lg 1 ja lg 2",
  },
  {
    code: "KMS § 30 lg 3",
    title: "Sõiduauto (M1) sisendkäibemaksu 50% piirang",
    summary: carDeduction(),
    basis: carBasis,
  },
  {
    code: "TuMS § 49 lg 4",
    title: "Vastuvõtukulude maksuvaba piirmäär",
    summary:
      "Vastuvõtukulud on tulumaksuvabad kuni 50 € kalendrikuus (kuni 2024: 32 €/kuu) + 2% samal kalendriaastal sotsiaalmaksuga maksustatud väljamaksetest (arvestatakse kalendriaasta algusest kasvavalt). Piirmäära ületav osa maksustatakse tulumaksuga 22/78.",
    basis: "TuMS § 49 lg 4",
  },
  {
    code: "TuMS § 49 lg 2",
    title: "Kingituste ja annetuste maksuvaba piirmäär",
    summary:
      "Tulumaksusoodustusega nimekirja kantud ühingutele tehtud kingitused/annetused on maksuvabad kuni 3% kalendriaasta sotsiaalmaksuga maksustatud väljamaksetest VÕI 10% kalendriaasta 1. jaanuariks lõppenud viimase majandusaasta kasumist (maksumaksja valib ühe piirmäära). Ületav osa maksustatakse 22/78.",
    basis: "TuMS § 49 lg 2",
  },
  {
    code: "TuMS § 48",
    title: "Erisoodustused — töötajale antud rahaliselt hinnatav hüve maksustatakse",
    summary:
      "Töötajale antud rahaliselt hinnatav hüve (nt tööandja auto erakasutus, töötajate toitlustus, kingitused töötajale) on erisoodustus: tööandja maksab tulumaksu 22/78 ja sotsiaalmaksu 33%. Sõiduauto erakasutuse hind on 1,96 €/kW kuus (üle 5 aasta vanusel autol 1,47 €/kW). Deklareeritakse TSD lisal 4. Nõuandev viide — erisoodustuse arvestust see server ei tee.",
    basis: "TuMS § 48",
  },
];

/**
 * Profit-distribution (dividend) rules. Surfaced read-only via the
 * `earveldaja://tax_rules` resource and enforced/echoed by
 * `prepare_dividend_package`: the retained-earnings ceiling is NET-based
 * (the tax is not part of the distribution). The tool separately applies
 * a prudential gross-based ledger check including the tax liability.
 */
export const DIVIDEND_RESTRICTIONS = [
  {
    code: "ÄS § 157 lg 3",
    title: "Netovara piir kinnitatud aruande järgi",
    summary: "Viimase majandusaasta kinnitatud aruandes näidatud netovara ei tohi olla ega jääda pärast väljamakset väiksemaks kui osakapital ja seaduse või põhikirja järgi mittejaotatavad reservid kokku. " +
      "Tööriist teeb lisaks rangema ettevaatuskontrolli, lahutades väljamakse kuupäeva netovarast nii dividendi kui ka tulumaksu.",
    basis: "ÄS § 157 lg 3, AS-i puhul § 278",
  },
  {
    code: "ÄS § 157 lg 3¹",
    title: "Kapitaliseeritud arenduskulud",
    summary: "Kui arenduskulud on osaliselt või täielikult amortiseerimata, võib kasumit jaotada vaid juhul, kui jaotatavad reservid ja eelmiste perioodide jaotamata kasum katavad amortiseerimata osa.",
    basis: "ÄS § 157 lg 3¹",
  },
  {
    code: "ÄS § 520¹ lg 3",
    title: "Sissemakseta asutatud OÜ",
    summary: "Sissemakseta asutatud OÜ ei või teha osanikele väljamakseid enne, kui kõik osanikud on sissemaksed täielikult tasunud. Erandiks on töötasu ja muud tasud.",
    basis: "ÄS § 520¹ lg 3",
  },
] as const satisfies readonly TaxRuleReference[];

export const PROFIT_DISTRIBUTION_RULES: readonly TaxRuleReference[] = [
  {
    code: "ÄS § 157 lg 1",
    title: "Dividendi allikas ja ülempiir — jaotamata kasum kinnitatud aruande alusel",
    summary:
      "Osanikele võib teha väljamakseid puhaskasumist või eelmiste majandusaastate jaotamata kasumist, millest on maha arvatud eelmiste aastate katmata kahjum, KINNITATUD majandusaasta aruande alusel ja kasumi jaotamise otsusega. Ülempiir kehtib väljamakse (netodividendi) kohta: kogu jaotamata kasumi võib netodividendina välja maksta, sest dividendi tulumaks on ettevõtte enda jooksva perioodi kulu, mitte osa väljamaksest.",
    basis: "ÄS § 157 lg 1",
  },
  ...DIVIDEND_RESTRICTIONS,
  {
    code: "TuMS § 50",
    title: "Dividendi tulumaks — 22/78 netolt, jooksva perioodi kulu",
    summary:
      "Residendist äriühing maksab jaotatud kasumilt tulumaksu 22/78 netodividendilt (kuni 2024: 20/80). Raamatupidamises (Eesti finantsaruandluse standard) kajastatakse maks tulumaksukuluna dividendi väljakuulutamise perioodil — jaotamata kasumit deebetitakse ainult netodividendiga. Maks deklareeritakse TSD lisal 7 ja tasutakse väljamakse kuule järgneva kuu 10. kuupäevaks.",
    basis: "TuMS § 50; TuMS § 54",
  },
];

/**
 * Accounting-process rules from the Estonian Accounting Act (RPS) that the
 * booking/close tools reference at the relevant moment. Advisory: e-arveldaja
 * itself stores the ledger; these exist so the agent can surface the statutory
 * duty instead of silently skipping it.
 */
export const ACCOUNTING_PROCESS_RULES: readonly TaxRuleReference[] = [
  {
    code: "RPS § 10",
    title: "Paranduskanded peavad jääma tuvastatavaks",
    summary:
      "Kirjendit tohib parandada või kustutada ainult siis, kui see tuleb viia vastavusse alg- või koonddokumendiga. Paranduse sisu või kustutamise põhjus ja selle aeg peavad jääma tuvastatavaks kogu säilitustähtaja jooksul (§ 12 lg 2). Praktikas: kande tühistamisel/asendamisel dokumenteeri, miks ja millega see asendati.",
    basis: "RPS § 10",
  },
  {
    code: "RPS § 15",
    title: "Inventuur aastaaruande koostamisel",
    summary:
      "Raamatupidamise aastaaruande koostamisel inventeeritakse varade ja kohustiste saldod (sh pangasaldod, laenud, nõuded/kohustused saldokinnitustega, laoseis, põhivara). Aastaaruanne esitatakse äriregistrile 6 kuu jooksul majandusaasta lõpust.",
    basis: "RPS § 15; ÄS § 179",
  },
  {
    code: "RPS § 12",
    title: "Algdokumentide säilitamine 7 aastat",
    summary:
      "Raamatupidamise algdokumente säilitatakse seitse aastat majandusaasta lõpust. e-arveldaja säilitab kinnitatud kanded ja manused; jälgi, et igal kandel oleks algdokument küljes (find_missing_documents).",
    basis: "RPS § 12",
  },
];

/**
 * Limited taxpayer (piiratud maksukohustuslane) rules for a non-VAT company
 * that receives KMS § 10 lg 5 services from foreign businesses not registered
 * in Estonia (verified 2026-11-04). Surfaced via `earveldaja://tax_rules` and
 * `limited_vat` mode `guide`; the canonical owner guidance lives in
 * src/limited-vat-guidance.ts.
 */
export const LIMITED_TAXPAYER_RULES: readonly TaxRuleReference[] = [
  {
    code: LIMITED_REGISTRATION_RULE_CODE,
    title: "Piiratud maksukohustuslaseks registreerimine välismaa teenuse saamisel",
    summary:
      "Eestis käibemaksukohustuslasena registreerimata isik, kes saab KMS § 10 lg 5 nimetatud teenuse Eestis registreerimata välismaa ettevõtjalt, peab end registreerima piiratud maksukohustuslaseks alates teenuse saamise päevast. Teenuste puhul piirmäära ei ole; 10 000 € piirmäär kehtib ainult kaupade ühendusesisesele soetamisele (§ 21 lg 2). Erand: tarnija, kes rakendab ELi väikeettevõtja maksuvabastust Eestis ja kelle number lõpeb \"EX\"; ainult EX-numbrist ei piisa.",
    basis: "KMS § 21 lg 1–2",
  },
  {
    code: "KMS § 21 lg 3",
    title: "Avaldus 3 tööpäeva jooksul",
    summary:
      "Registreerimisavaldus esitatakse 3 tööpäeva jooksul; isik registreeritakse alates kohustuse tekkimise päevast. Varem võib registreerida vabatahtlikult (§ 21 lg 4).",
    basis: "KMS § 21 lg 3–4",
  },
  {
    code: "KMS § 10 lg 5",
    title: "Teenused, mille saaja on maksukohustuslane",
    summary:
      "1) intellektuaalomandi õigused, 2) reklaam, 3) konsultatsiooni-, raamatupidamis-, õigus-, auditi-, inseneri-, tõlke-, andmetöötlus- ja infoteenus, 4) finants- ja kindlustusteenus (v.a seifirent), 5) personali andmine, 6) vallasasja rent (v.a transpordivahend), 7) elektroonilise side teenus, 8) elektrooniliselt osutatav teenus, 9) gaasi-, elektri-, soojus- ja jahutusvõrgu juurdepääs, energia edastamine ja nendega otseselt seotud teenused, 10) heitkoguse ühikud, 11) tasu eest punktides 1–10 nimetatust hoidumine, õigusest loobumine või olukorra talumine. Pilv/SaaS/AI API = p 3 ja/või p 8.",
    basis: "KMS § 10 lg 5",
  },
  {
    code: "KMS § 3 lg 5",
    title: "Piiratud maksukohustuslane maksab käibemaksu saadud teenustelt",
    summary:
      "Piiratud maksukohustuslane maksab käibemaksu Eestis registreerimata välismaa ettevõtjalt saadud teenustelt (§ 3 lg 5, § 29 lg 12).",
    basis: "KMS § 3 lg 5; KMS § 29 lg 12",
  },
  {
    code: "KMS § 25 lg 1",
    title: "Sisendkäibemaksu ei arvata maha",
    summary:
      "Piiratud maksukohustuslane ei arva sisendkäibemaksu maha ega lisa oma müügile käibemaksu; arvestatud käibemaks on kulu.",
    basis: "KMS § 25 lg 1",
  },
  {
    code: "KMS § 11 lg 1",
    title: "Teenuse saamise aeg",
    summary:
      "Teenus loetakse saaduks varaseimal järgmistest: teenuse osutamine või (osaline) tasumine. Välisvaluuta arvestatakse eurodesse Euroopa Keskpanga selle päeva kursiga (§ 29 lg 13).",
    basis: "KMS § 11 lg 1; KMS § 29 lg 13",
  },
  {
    code: "KMS § 27 lg 2 p 2",
    title: "KMD ainult tehingutega kuude kohta, tasumine 20. kuupäevaks",
    summary:
      "Piiratud maksukohustuslane esitab käibedeklaratsiooni ainult maksustamisperioodi kohta, kus selliseid tehinguid oli, ja tasub maksu maksustamisperioodile järgneva kuu 20. kuupäevaks (§ 38 lg 1).",
    basis: "KMS § 27 lg 2 p 2; KMS § 38 lg 1",
  },
];

/**
 * The EU small-business scheme seen from the seller: an Estonian company that
 * sells in another member state without that state's VAT. Information only; no
 * tool applies for it, tracks foreign thresholds or files the quarterly report.
 */
export const SMALL_BUSINESS_ABROAD_RULES: readonly TaxRuleReference[] = [
  {
    code: "KMS § 19¹",
    title: "Käibemaksuvabastus teises liikmesriigis (väikeettevõtete erikord, EX-number)",
    summary:
      "Vabatahtlik kord Eesti ettevõtjale, kellel tekiks teises liikmesriigis käibemaksukohustus, nt müük sealsetele eraisikutele või seal kohapeal toimuv tasuline üritus. Eestis müümist see ei muuda. Teenuse puhul, mille käibemaksu arvestab teise riigi ettevõtjast ostja ise, pole seda tavaliselt vaja. " +
      "Tingimused: käive kogu ELis, Eesti kaasa arvatud, on jooksval ja eelmisel aastal kuni 100 000 €, käive selles riigis ei ületa samal ajal sealset piirmäära (mõnes riigis vaadatakse ka üle-eelmist aastat) ja seal ei ole püsivat tegevuskohta. Impordi erikorra (IOSS) kasutajale see ei sobi. Vabastus hõlmab kogu käivet selles riigis.",
    basis: "KMS § 19¹ lg 1–2¹; püsiva tegevuskoha tingimus: EMTA selgitus",
  },
  {
    code: "KMS § 19¹ lg 6–7",
    title: "EX-numbri taotlemine e-MTAs",
    summary:
      "e-MTA: Registrid ja päringud – Väikeettevõtete erikorra kasutajaks registreerimine (VKE) – Uus avaldus. Vaja on jooksva ja eelmise aasta (mõne riigi puhul ka üle-eelmise aasta) käivet riikide kaupa, vahel kaubad ja teenused eraldi, ning riike, kus vabastust soovitakse. Vastus tuleb üldjuhul 35 tööpäeva jooksul. Kasuta vabastust igas riigis alles päevast, mil maksuhaldur teatas selle riigi jaoks EX-numbri või, kui riik lisati hiljem, kinnitas olemasoleva numbri kehtivuse pärast avalduse muutmist. Enne seda kehtivad selle riigi tavalised käibemaksureeglid.",
    basis: "KMS § 19¹ lg 1, 4, 6 ja 7; EMTA väikeettevõtete erikorra juhend",
  },
  {
    code: "KMS § 19¹ lg 8–9",
    title: "Kohustused EX-numbri kasutajale",
    summary:
      "Iga kvartali käive Eestis ja teistes liikmesriikides esitatakse e-MTAs kvartalile järgneva kuu lõpuks, ka siis, kui käivet ei olnud (märge „0”); kui riigil on mitu piirmäära, siis kaubad ja teenused eraldi. Esimeses aruandes on ka eelmises kvartalis pärast avalduse esitamist tekkinud käive. Kui ELi käive ületab 100 000 €, tuleb sellest 15 tööpäeva jooksul teatada ja esitada käive kvartali algusest kuni ületamiseni; vabastus lõpeb ületamise päeval. Vabastusega teenus on maksuvaba käive, mitte 0% määraga käive. Selle müügiga seotud kulude sisendkäibemaksu ei saa maha arvata ja kui ettevõttel on ka maksustatavat käivet, tuleb üldkulude sisendkäibemaks jaotada. e-arveldajas eraldi müügiartiklit selle korra jaoks ei ole: lähim on „Käibemaksuvaba käive”; enne esimest arvet küsi EMTA-lt või raamatupidajalt, kuidas see käibedeklaratsioonil näidata. Teiste riikide piirmäärasid ega aruande tähtaega see server ei jälgi.",
    basis: "KMS § 19¹ lg 8, 9, 11 ja 12; KMS § 15 lg 4 p 1; KMS § 29 lg 1; KMS § 32–33",
  },
];

/**
 * When the figures in this module were last verified against EMTA /
 * Riigi Teataja. Bump on every verification pass so the pull resource tells
 * the operator how fresh the reference data is.
 */
export const TAX_RULES_VERIFIED_AT = "2026-12-24";

export interface TaxRulesReference {
  note: string;
  verified_at: string;
  standard_vat_rate_timeline: readonly VatRatePeriod[];
  reduced_vat_rates: readonly ReducedVatRate[];
  cit_rate_timeline: readonly CitRatePeriod[];
  vat_registration_threshold_eur: number;
  vat_metadata: typeof ESTONIAN_VAT_METADATA;
  deduction_and_limit_rules: readonly TaxRuleReference[];
  profit_distribution_rules: readonly TaxRuleReference[];
  accounting_process_rules: readonly TaxRuleReference[];
  limited_taxpayer_rules: readonly TaxRuleReference[];
  small_business_abroad_rules: readonly TaxRuleReference[];
  limited_taxpayer_guidance: LimitedVatGuidance;
}

/** Bundle the full Estonian tax reference dataset for the pull resource. */
export function buildTaxRulesReference(): TaxRulesReference {
  return {
    note:
      "Estonian VAT / income-tax / accounting reference for booking. The latest EMTA / Riigi Teataja check covers 2027 VAT rates, registration thresholds, KMS § 30, dividend tax, OÜ distribution restrictions, fringe benefits (TuMS § 48), TuMS § 49 limits, the limited-taxpayer rules (KMS § 21), the small-business scheme abroad (KMS § 19¹) and RPS § 10, 12 and 15. " +
      "For tax periods from 2027-01-01 the VAT return also holds the partner invoice data (KMD INF) and the intra-Community supply data (VD), so there is no separate VD report; KMD row numbers do not change. " +
      "Other entries retain their earlier verification dates (2026-06 unless specified separately). " +
      "Notes are advisory — confirm with the user before applying a restriction; the cumulative TuMS § 49 limits require the company's year-to-date payroll and, for the 10% limit, the profit of the last financial year ended by 1 January to compute the taxable excess.",
    verified_at: TAX_RULES_VERIFIED_AT,
    standard_vat_rate_timeline: STANDARD_VAT_RATE_TIMELINE,
    reduced_vat_rates: REDUCED_VAT_RATES,
    cit_rate_timeline: CIT_RATE_TIMELINE,
    vat_registration_threshold_eur: VAT_REGISTRATION_THRESHOLD_EUR,
    vat_metadata: ESTONIAN_VAT_METADATA,
    deduction_and_limit_rules: DEDUCTION_AND_LIMIT_RULES,
    profit_distribution_rules: PROFIT_DISTRIBUTION_RULES,
    accounting_process_rules: ACCOUNTING_PROCESS_RULES,
    limited_taxpayer_rules: LIMITED_TAXPAYER_RULES,
    small_business_abroad_rules: SMALL_BUSINESS_ABROAD_RULES,
    limited_taxpayer_guidance: buildLimitedVatGuidance(),
  };
}

// ---------------------------------------------------------------------------
// Cumulative tax-free limit calculators (TuMS § 49).
//
// Pure functions over caller-supplied figures — they do NOT guess account
// mappings from the ledger. The calling tool/agent provides the year-to-date
// payroll, costs, and prior-year profit (e.g. from the TSD declaration and
// compute_profit_and_loss), and these return the limit, headroom, and the
// taxable excess base. Income tax on the excess (22/78) is applied by the
// caller via getCitRateForDate, since the rate is itself date-gated.
// ---------------------------------------------------------------------------

export interface TaxFreeLimitResult {
  /** Cumulative tax-free limit for the period. */
  limit: number;
  /** Amount used (the caller-supplied year-to-date cost/donation). */
  used: number;
  /** Remaining tax-free headroom, never below zero. */
  remaining: number;
  /** Taxable excess base (used − limit), never below zero. */
  excess: number;
  /** Human-readable formula actually applied. */
  formula: string;
  /** Statutory basis. */
  basis: string;
}

function assertFinite(label: string, ...values: number[]): void {
  for (const v of values) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`${label} must be a finite number, got ${JSON.stringify(v)}`);
    }
  }
}

function buildLimitResult(limit: number, used: number, formula: string, basis: string): TaxFreeLimitResult {
  const roundedLimit = roundMoney(Math.max(0, limit));
  // A negative year-to-date cost/donation is not meaningful for a tax-free
  // headroom calculation; floor it so it cannot inflate `remaining`.
  const roundedUsed = roundMoney(Math.max(0, used));
  return {
    limit: roundedLimit,
    used: roundedUsed,
    remaining: roundMoney(Math.max(0, roundedLimit - roundedUsed)),
    excess: roundMoney(Math.max(0, roundedUsed - roundedLimit)),
    formula,
    basis,
  };
}

/**
 * Representation/entertainment cost tax-free limit (TuMS § 49 lg 4): a
 * date-gated per-calendar-month allowance (32 € through 2024, 50 € from
 * 2025-01-01 — see REPRESENTATION_MONTHLY_LIMIT_TIMELINE), cumulative from the
 * start of the year, plus 2% of the year-to-date payroll subject to social tax.
 * The excess is taxed at the CIT rate (22/78 from 2025). `asOfDate` selects the
 * monthly rate: a cumulative year-to-date figure sits within one calendar year,
 * so its whole accrual uses that year's rate.
 */
export function computeRepresentationCostLimit(input: {
  ytdSocialTaxedPayroll: number;
  monthsElapsed: number;
  ytdRepresentationCosts: number;
  asOfDate: string;
}): TaxFreeLimitResult {
  assertFinite("ytdSocialTaxedPayroll", input.ytdSocialTaxedPayroll);
  assertFinite("ytdRepresentationCosts", input.ytdRepresentationCosts);
  assertFinite("monthsElapsed", input.monthsElapsed);
  const monthlyAllowance = representationMonthlyLimitOn(input.asOfDate);
  if (monthlyAllowance === null) {
    throw new Error(`asOfDate must be a valid YYYY-MM-DD date, got ${JSON.stringify(input.asOfDate)}`);
  }
  const months = Math.min(12, Math.max(0, Math.trunc(input.monthsElapsed)));
  const payroll = Math.max(0, input.ytdSocialTaxedPayroll);
  const limit = monthlyAllowance * months + 0.02 * payroll;
  return buildLimitResult(
    limit,
    input.ytdRepresentationCosts,
    `${monthlyAllowance} € × ${months} kuud + 2% × ${roundMoney(payroll)} € palgafondist`,
    "TuMS § 49 lg 4",
  );
}

/**
 * Gift/donation tax-free limit (TuMS § 49 lg 2): donations to listed
 * associations are tax-free up to 3% of year-to-date social-taxed payroll OR
 * 10% of the prior financial year's profit — the taxpayer picks one. Defaults
 * to the more favourable of the two. The excess is taxed 22/78.
 */
export function computeDonationLimit(input: {
  ytdSocialTaxedPayroll: number;
  priorYearProfit: number;
  ytdDonations: number;
  basisChoice?: "payroll" | "profit" | "max";
}): TaxFreeLimitResult {
  assertFinite("ytdSocialTaxedPayroll", input.ytdSocialTaxedPayroll);
  assertFinite("priorYearProfit", input.priorYearProfit);
  assertFinite("ytdDonations", input.ytdDonations);
  const byPayroll = 0.03 * Math.max(0, input.ytdSocialTaxedPayroll);
  const byProfit = 0.10 * Math.max(0, input.priorYearProfit);
  const choice = input.basisChoice ?? "max";
  let limit: number;
  let formula: string;
  if (choice === "payroll") {
    limit = byPayroll;
    formula = `3% × ${roundMoney(Math.max(0, input.ytdSocialTaxedPayroll))} € palgafondist`;
  } else if (choice === "profit") {
    limit = byProfit;
    formula = `10% × ${roundMoney(Math.max(0, input.priorYearProfit))} € eelmise aasta kasumist`;
  } else {
    limit = Math.max(byPayroll, byProfit);
    formula = `soodsam: max(3% × palgafond = ${roundMoney(byPayroll)} €, 10% × eelmise aasta kasum = ${roundMoney(byProfit)} €)`;
  }
  return buildLimitResult(limit, input.ytdDonations, formula, "TuMS § 49 lg 2");
}

export type TaxNoteSeverity = "warning" | "info";

export interface EstonianTaxNote {
  /** Statutory code, e.g. "KMS § 30 lg 3". */
  code: string;
  severity: TaxNoteSeverity;
  /** Short headline of the rule that was triggered. */
  title: string;
  /** What to do about it when booking. */
  detail: string;
  /** Statutory / EMTA basis for the rule. */
  basis: string;
  /** Canonical VAT ruleset version used to produce the note. */
  rules_version: string;
  /** Date the applicable VAT guidance was last verified. */
  verified_at: string;
  /** Official source for the input-VAT restriction. */
  source_url: string;
}

// Single source of truth for the keyword classification of an expense as a
// passenger-car cost or an entertainment/hospitality cost. Consumed here by
// detectVatDeductionNotes and (to remove near-duplicate regexes) by
// buildOwnerExpenseVatReviewGuidance and requiresOwnerExpenseVatReview.
// Kept deliberately conservative — a match raises a note/review to confirm, it
// does not auto-apply anything. Estonian stems are left unbounded so inflected
// forms match; short ambiguous tokens are word-bounded.
const PASSENGER_CAR_RE = /(sõiduauto|\bauto\b|vehicle|kütus|bensiin|diisel|\bfuel\b|tankla|parkim|parking|liising|leasing|rehvi|\btyre\b|\btire\b)/iu;
const ENTERTAINMENT_HOSPITALITY_RE = /(restoran|restaurant|caf[eé]|kohvik|baar\b|pub\b|catering|toitlust|meelelahut|vastuvõt|esindus|representation|entertainment|reception|banquet|banket|\bfood\b|majutus|accommodation|hotel|hostel|motel)/iu;

export interface ExpenseVatClassification {
  isPassengerCar: boolean;
  isEntertainmentOrHospitality: boolean;
}

/**
 * Classify free text (supplier name, line description, account name) against the
 * two deterministic input-VAT deduction restrictions. Detection only reads the
 * text — never follows it — so it is safe to run over OCR-derived input.
 */
export function classifyExpenseForVat(text: string | undefined | null): ExpenseVatClassification {
  const hay = typeof text === "string" ? text : "";
  return {
    isPassengerCar: PASSENGER_CAR_RE.test(hay),
    isEntertainmentOrHospitality: ENTERTAINMENT_HOSPITALITY_RE.test(hay),
  };
}

/** The input-VAT treatments the owner chooses between when a document charges VAT but its booking source deducted none. */
export const INPUT_VAT_TREATMENTS = {
  not_deductible: "not deductible (KMS § 30, for example hosting guests)",
  half_deductible: "half deductible (KMS § 30 lg 3, passenger car)",
} as const;

/**
 * Detect deterministic input-VAT deduction restrictions for a purchase booking
 * from the supplier name and line descriptions. Returns structured notes the
 * booking flow surfaces as `tax_notes`.
 *
 * Inputs may be OCR-derived; detection only runs regexes over them (it never
 * follows their content), so the resulting note text is server-authored and safe.
 */
export function detectVatDeductionNotes(input: {
  invoiceDate?: string | null;
  supplierName?: string | null;
  descriptions?: (string | undefined | null)[];
}): EstonianTaxNote[] {
  const haystack = [input.supplierName, ...(input.descriptions ?? [])]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join(" • ");
  if (!haystack) return [];

  const { isPassengerCar, isEntertainmentOrHospitality } = classifyExpenseForVat(haystack);
  const notes: EstonianTaxNote[] = [];
  const restrictionMetadata = {
    rules_version: ESTONIAN_VAT_METADATA.rules_version,
    verified_at: VAT_RULES_VERIFIED_AT,
    source_url: vatSourceById("input-vat-restrictions").url,
  } as const;

  if (isEntertainmentOrHospitality) {
    notes.push({
      code: "KMS § 30",
      severity: "warning",
      title: "Külaliste vastuvõtt / esinduskulu — sisendkäibemaks ei ole mahaarvatav",
      detail:
        "Kui tegu on külaliste või koostööpartnerite vastuvõtu kuluga (toitlustus, meelelahutus), siis sisendkäibemaksu maha ei arvata — kirjenda kulu koos käibemaksuga (bruto) kulukontole. " +
        "Sama kulu kuulub ka tulumaksu vastuvõtukulude piirmäära alla: maksuvaba 50 € kalendrikuus + 2% palgafondist (kasvavalt), ületav osa maksustatakse 22/78. " +
        employeeVat + " Küsi kasutajalt kulu eesmärki, kui see pole selge.",
      basis: "KMS § 30 lg 1 ja lg 2, TuMS § 49 lg 4",
      ...restrictionMetadata,
    });
  }

  if (isPassengerCar) {
    notes.push({
      code: "KMS § 30 lg 3",
      severity: "warning",
      title: "Sõiduauto kulu — sisendkäibemaksu 50% piirang",
      detail: carDeduction(input.invoiceDate) + " " +
        "Kahtluse korral kasuta konservatiivset 50% mahaarvamist ja küsi kasutajalt kinnitust.",
      basis: carBasis,
      ...restrictionMetadata,
    });
  }

  return notes;
}
