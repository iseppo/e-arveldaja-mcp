import { CIT_RATE_TIMELINE, getCitRateForDate } from "./estonian-tax-rules.js";

/** Day the guidance below was read. External pages change: every output names the source and this day. */
export const FOREIGN_TAX_FACTS_CHECKED_AT = "2026-12-24";

export const FOREIGN_TAX_SOURCES = {
  emta: "https://www.emta.ee/ariklient/maksud-ja-tasumine/tulumaks-ja-sotsiaalmaks/deklaratsiooni-tsd-esitamine/valisriigist-saadud-tulud",
  lightyear: "https://lightyear.com/en-eu/help/trading-and-investments/dividend-taxes",
  us_treaty: "Estonia-US income tax treaty, article 10",
} as const;

/** First day of the rate that the EMTA examples for part Ib use (gross × 22%). */
const CONFIRMED_RATE_FROM = CIT_RATE_TIMELINE[CIT_RATE_TIMELINE.length - 1]!.from;

/**
 * The Estonian rates (percent of the GROSS income, not the 22/78 of a net
 * dividend) that may cap code 7150 for income received on `date`. The EMTA
 * examples confirm 22% for 2025; for earlier income the page does not say
 * whether the old or the present rate applies, so both are returned and a row
 * is ready only when they give the same amount.
 */
export function foreignTaxCreditRates(date: string): number[] {
  const current = getCitRateForDate(CONFIRMED_RATE_FROM).num;
  return date >= CONFIRMED_RATE_FROM ? [getCitRateForDate(date).num] : [getCitRateForDate(date).num, current];
}

export const FOREIGN_TAX_CREDIT_BASIS =
  "TuMS § 54 lg 5: foreign income tax that was mandatory by law or treaty is deducted from the company's own income tax under TuMS § 50 lg 1 or 2 only " +
  "(dividends and other payouts, not fringe benefits or gifts). Records are kept separately for each country.";

export const HOLDING_REVIEW_TEXT =
  "Holding of at least 10% when the dividend was received: the payout may be exempt (TuMS § 50 lg 1¹, TSD lisa 7 part II) and then this tax gives no credit. " +
  "If the exemption does not apply because the payer could deduct the dividend (lg 1³), EMTA uses part Ib with income type 703¹. Review separately.";

export const FUND_NOT_COVERED_TEXT =
  "Fund distributions are not covered. Only a usaldusfond (limited partnership fund) has a look-through rule (TuMS § 54 lg 5⁵), based on the fund's own certificate.";

/** Appended to the TSD note of prepare_dividend_package. The books carry no reliable sign of withheld foreign tax. */
export const DIVIDEND_FOREIGN_TAX_NOTE =
  "Kui ettevõte on saanud välismaalt dividende või intressi, millelt on seal tulumaks kinni peetud, kontrolli enne deklareerimist, " +
  "kas TSD lisa 7 osas Ib on kasutamata välisriigi tulumaksu, mille saab sellest maksust maha arvata (TuMS § 54 lg 5). Siin arvutatud maks seda ei arvesta.";
