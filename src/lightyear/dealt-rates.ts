import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { conversionRowsByReference } from "./conversion-reservations.js";
import { normalizedCurrency, resolveFxPair, validateConversionAmounts } from "./fx.js";

/** The EUR and the foreign leg of a two-row conversion. */
export function conversionLegs(rows: readonly AccountStatementRow[]): { eur: AccountStatementRow; foreign: AccountStatementRow } | undefined {
  const eur = rows.find(row => normalizedCurrency(row.ccy) === "EUR");
  const foreign = rows.find(row => normalizedCurrency(row.ccy) !== "EUR");
  return rows.length === 2 && eur && foreign && rows.every(row => row.type === "Conversion") && validateConversionAmounts(eur, foreign) === null &&
    lightyearTimestampSeconds(eur.date) !== null && lightyearTimestampSeconds(eur.date) === lightyearTimestampSeconds(foreign.date) ? { eur, foreign } : undefined;
}

/**
 * The printed rate has five decimals and the amounts two, so on a large conversion they disagree by more than the cent
 * booking allows. Within that printed precision the rate is taken from the dealt amounts. A larger difference stays and
 * is refused. The comparison and the opening use this for both sources, booking only for Lightyear MCP activity.
 * `count`: the conversions this concerns, also when an earlier call already changed them.
 */
export function withDealtRates(rows: AccountStatementRow[]): { rows: AccountStatementRow[]; count: number } {
  const dealt = new Map<AccountStatementRow, number>();
  let count = 0;
  for (const group of conversionRowsByReference(rows).values()) {
    if (group.some(row => row.rate_from_amounts)) count++;
    const legs = conversionLegs(group);
    if (!legs) continue;
    const eur = Math.abs(legs.eur.net_amount);
    const foreign = Math.abs(legs.foreign.net_amount);
    const printed = group.map(row => row.fx_rate).filter(rate => rate > 0);
    const resolved = resolveFxPair(eur, foreign, printed);
    if (resolved.ok || resolved.reason.code !== "contradictory_rate") continue;
    const near = (from: number, to: number, rate: number) => Math.abs(from * rate - to) <= 0.01 + 0.01 * rate + 0.000005 * from;
    const agrees = (rate: number) => near(foreign, eur, rate) || near(eur, foreign, rate);
    // The other leg shows 1 / rate cut off after five decimals. That is up to a whole last decimal off and says nothing the rate itself does not.
    const cutOff = (rate: number) => printed.some(direct => direct !== rate && agrees(direct) && Math.abs(rate - Math.floor(1e5 / direct + 1e-6) / 1e5) < 1e-9);
    if (!printed.every(rate => agrees(rate) || cutOff(rate))) continue;
    for (const row of group) dealt.set(row, eur / foreign);
    count++;
  }
  return { rows: rows.map(row => dealt.has(row) ? { ...row, fx_rate: dealt.get(row)!, rate_from_amounts: true as const } : row), count };
}
