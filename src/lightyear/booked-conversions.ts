import type { Journal } from "../types/api.js";
import { conversionInOrder, hasExactCandidateResidual, statementDay } from "./conversion-reservations.js";
import { statementConversions, type StatementConversion } from "./conversion-facts.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { extractDistributions } from "./distribution-extraction.js";
import { agreesToCent, conversionMatchesTradeDirection, normalizedCurrency, tradeConversionAmountCcy } from "./fx.js";
import { matchJournalsByRef } from "./journal-matching.js";
import { extractTrades, tradeReservedConversionRefsWithFunding, withinFundingWindow } from "./trade-extraction.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

const isTrade = (row: AccountStatementRow) => row.type === "Buy" || row.type === "Sell";
const isIncome = (row: AccountStatementRow) => ["Distribution", "Dividend", "Interest", "Reward"].includes(row.type);

/** A live booking of one statement row. */
interface Booking {
  ids: number[];
  /** The conversion saved with it. */
  conversion?: string;
  /** Signed EUR cents it moved on the broker account. Undefined when unreadable. */
  cents: () => Promise<number | undefined>;
}

export interface BookedConversionOptions {
  fundingTickers: ReadonlySet<string>;
  /** USD pool events of this account. */
  events: readonly Extract<UsdPoolRecord, { record: "event" }>[];
  history: readonly TradeHistoryRow[];
  journals: () => Promise<readonly Journal[]>;
  /** Signed EUR cents a journal moves on the broker account. Undefined when unreadable. */
  cents: (journal: Journal) => Promise<number | undefined>;
  /** Why the current source may not book this day (day-source.ts). */
  closed: (day: string) => Promise<{ message: string } | undefined>;
}

/** What pairing gives each conversion: a movement, null when pairing itself holds it, nothing when it stands alone. */
export function conversionUsers(rows: readonly AccountStatementRow[], fundingTickers: ReadonlySet<string>): Map<string, string | null> {
  const now = [...rows], trades = extractTrades(now, { fundingTickers });
  const income = extractDistributions(now, tradeReservedConversionRefsWithFunding(now, fundingTickers, trades));
  const users = new Map<string, string | null>([...trades.poolPairing.conversions.keys()].map(reference => [reference, null]));
  for (const trade of trades.trades) {
    const reference = trade.conversion_ref ?? trade.pool?.conversion_ref;
    if (reference) users.set(reference, trade.reference);
  }
  for (const row of income.distributions) if (row.fx_provenance?.source === "statement_conversion") users.set(row.fx_provenance.conversion_reference, row.reference);
  return users;
}

/**
 * Decides before any pairing which conversions the books already gave away, and writes it on the rows:
 * - `used_by`: a booked conversion belongs to the movement that used it, or to itself.
 * - `kept_usd`: a movement logged as USD kept at Lightyear never gets a conversion later and does not compete for one.
 * - `held_by`: a movement that could have used a conversion of another booking, or a conversion that a booking may have
 *   used. It is held and the journal named. It is never booked in another way instead.
 */
export async function withBookedConversions(rows: AccountStatementRow[], options: BookedConversionOptions): Promise<AccountStatementRow[]> {
  const conversions = statementConversions(rows);
  if (!conversions.length) return rows;
  const times = new Map(rows.map(row => [row, { day: statementDay(row.date) ?? "", seconds: lightyearTimestampSeconds(row.date) ?? 0 }]));
  const day = (row: AccountStatementRow) => times.get(row)!.day;
  const seconds = (row: AccountStatementRow) => times.get(row)!.seconds;
  const journals = (await options.journals()).filter(journal => !journal.is_deleted && typeof journal.id === "number");
  const live = new Set(journals.map(journal => journal.id!));

  const bookings = new Map<string, Booking>();
  const book = (reference: string, id: number | null, cents: Booking["cents"], conversion?: string) => {
    const known = bookings.get(reference), ids = [...new Set([...(known?.ids ?? []), ...(id === null ? [] : [id])])];
    bookings.set(reference, { ids, cents: known?.cents ?? cents, conversion: known?.conversion ?? conversion });
  };
  for (const { reference, journal } of matchJournalsByRef(journals, rows.map(row => ({ reference: row.reference, date: day(row) })))) book(reference, journal.id!, () => options.cents(journal));
  for (const row of options.history) {
    if (row.journal_id !== null && !live.has(row.journal_id)) continue;
    const unknown = async () => undefined;
    if (!row.mixed_summary) book(row.reference, row.journal_id, unknown, row.conversion_reference);
    else for (const member of row.mixed_summary.rows) book(member.reference, row.journal_id, unknown, member.conversion_reference);
  }
  for (const event of options.events) if (event.journal_id === null || live.has(event.journal_id)) book(event.ref, event.journal_id, async () => event.journal_broker_net_cents);

  const kept = new Set(options.events.flatMap(event => event.kind === "sell_in" || event.kind === "distribution_in" ? [event.ref] : []));
  const owners = new Map<string, string>(conversions.flatMap(({ reference }) => bookings.has(reference) ? [[reference, reference]] : []));
  for (const [reference, { conversion }] of bookings) if (conversion !== undefined && !owners.has(conversion)) owners.set(conversion, reference);
  const settled = new Set(owners.values());
  const held = new Map<string, string>();
  /** Journals behind a conversion that is held only because one of them may have used it. */
  const doubts = new Map<string, number[]>();

  const movements = rows.filter(row => normalizedCurrency(row.ccy) !== "EUR" && !kept.has(row.reference) && (isIncome(row) || (isTrade(row) && !options.fundingTickers.has(row.ticker))));
  const byReference = new Map(movements.map(row => [row.reference, row]));
  const byDay = new Map<string, AccountStatementRow[]>();
  for (const row of movements) byDay.set(day(row), [...(byDay.get(day(row)) ?? []), row]);
  /** 2: the amounts agree with the tolerance of pairing itself. 1: the conversion can have paid a part of the purchase. The day is not compared. */
  const fits = (row: AccountStatementRow, conversion: StatementConversion): 0 | 1 | 2 => {
    if (normalizedCurrency(row.ccy) !== conversion.currency) return 0;
    if (isIncome(row)) return conversion.intoEur && hasExactCandidateResidual(conversion.foreign, row.net_amount) ? 2 : 0;
    if (!conversionMatchesTradeDirection(row, { gross_amount: conversion.foreign, net_amount: conversion.foreign })) return 0;
    if (agreesToCent(Math.abs(conversion.foreign), tradeConversionAmountCcy(row))) return 2;
    return row.type === "Buy" && conversion.ts <= seconds(row) && withinFundingWindow(seconds(row), conversion.ts) && conversion.foreign < Math.abs(row.gross_amount) ? 1 : 0;
  };
  const inOrder = (row: AccountStatementRow, conversion: StatementConversion) => conversionInOrder(row.type, seconds(row), conversion.ts);
  const marked = () => rows.map(row => {
    const used_by = row.type === "Conversion" ? owners.get(row.reference) : undefined, held_by = held.get(row.reference);
    return used_by !== undefined || held_by !== undefined || kept.has(row.reference)
      ? { ...row, ...(used_by !== undefined ? { used_by } : {}), ...(held_by !== undefined ? { held_by } : {}), ...(kept.has(row.reference) ? { kept_usd: true as const } : {}) } : row;
  });
  const pair = () => conversionUsers(marked(), options.fundingTickers);

  // Bookings without a saved conversion. The journal is read only when something new, or nothing, would get a conversion that it can have used.
  let users = pair();
  const could = (row: AccountStatementRow) => conversions.filter(conversion => conversion.day === day(row) && !owners.has(conversion.reference) && fits(row, conversion) > 0);
  const claimants = new Set<AccountStatementRow>();
  for (const conversion of conversions) {
    if (owners.has(conversion.reference) || bookings.has(users.get(conversion.reference) ?? "")) continue;
    const booked = (byDay.get(conversion.day) ?? []).filter(row => bookings.has(row.reference) && !settled.has(row.reference) && fits(row, conversion) > 0);
    if (booked.length && !await options.closed(conversion.day)) for (const row of booked) claimants.add(row);
  }
  const moved = new Map<AccountStatementRow, number | undefined>();
  for (const row of claimants) moved.set(row, await bookings.get(row.reference)!.cents());
  for (const [row, cents] of moved) {
    const equal = could(row).filter(conversion => conversion.eur === cents), rivals = [...moved].filter(([other, same]) => same === cents && day(other) === day(row) && !settled.has(other.reference));
    const paired = equal.find(conversion => users.get(conversion.reference) === row.reference);
    // Older versions paired income without the order of time, so of several equal conversions the pairing does not show the used one.
    const own = isTrade(row) && paired ? paired : equal.length <= rivals.length ? paired ?? equal.find(conversion => inOrder(row, conversion)) ?? equal[0] : undefined;
    if (!own) continue;
    owners.set(own.reference, row.reference);
    settled.add(row.reference);
  }
  for (const row of moved.keys()) {
    if (settled.has(row.reference)) continue;
    // More equal conversions than journals, another amount, or an unreadable journal: nothing shows which conversion it used.
    for (const { reference } of could(row)) if (!bookings.has(users.get(reference) ?? "")) doubts.set(reference, [...new Set([...(doubts.get(reference) ?? []), ...bookings.get(row.reference)!.ids])]);
  }
  const name = (ids: readonly number[]) => ids.length ? `journal(s) ${[...ids].sort((a, b) => a - b).join(", ")}` : "a saved booking without a journal number";
  const about = ({ foreign, currency, day: date, time }: StatementConversion) => `the conversion of ${Math.abs(foreign).toFixed(2)} ${currency} on ${date} at ${time} UTC`;
  for (const [reference, ids] of doubts) held.set(reference, `${name(ids)} may already include ${about(conversions.find(conversion => conversion.reference === reference)!)}, but do not show it.`);

  // A sale whose conversion came before it, while income that is not booked yet can be the money that was exchanged. It waits
  // for the income: once that is booked with the conversion, the sale keeps its USD.
  users = pair();
  for (const conversion of conversions) {
    const sale = byReference.get(users.get(conversion.reference) ?? "");
    if (sale?.type !== "Sell" || owners.has(conversion.reference) || bookings.has(sale.reference) || inOrder(sale, conversion) || await options.closed(conversion.day)) continue;
    const taken = new Set(users.values());
    const income = byDay.get(conversion.day)!.find(row => isIncome(row) && !bookings.has(row.reference) && !taken.has(row.reference) && fits(row, conversion) === 2 && inOrder(row, conversion));
    if (income) held.set(sale.reference, `This sale came after ${about(conversion)}, which can belong to the ${income.type} of ${income.net_amount.toFixed(2)} ${normalizedCurrency(income.ccy)} at ${income.date.slice(-8)} UTC. That income is not booked yet. ` +
      "Book that income first (book_lightyear_distributions with the same file or activity), then this sale.");
  }

  // Something new that is left without a conversion, although it could have used one that another booking has or may have.
  users = pair();
  const paired = new Set(users.values());
  const free = (row: AccountStatementRow) => !bookings.has(row.reference) && !paired.has(row.reference);
  for (const [date, group] of byDay) for (const row of group) {
    if (!free(row)) continue;
    const taken = conversions.flatMap(conversion => {
      const user = owners.get(conversion.reference) ?? users.get(conversion.reference) ?? undefined, ids = doubts.get(conversion.reference) ?? bookings.get(user ?? "")?.ids;
      const owner = byReference.get(user ?? "");
      // Booked income that came before the conversion settles it for a sale after both. Otherwise trades are paired without the order.
      const possible = inOrder(row, conversion) || (isTrade(row) && !(owner && isIncome(owner) && owners.has(conversion.reference) && inOrder(owner, conversion)));
      const fit = conversion.day === date && ids && possible ? fits(row, conversion) : 0;
      return fit === 0 || (fit === 1 && owner && fits(owner, conversion) === 2) ? [] : [{ conversion, ids: ids! }];
    });
    if (taken.length && !await options.closed(date)) held.set(row.reference, `It could have used ${about(taken[0]!.conversion)}, which ${name([...new Set(taken.flatMap(({ ids }) => ids))])} already ${doubts.has(taken[0]!.conversion.reference) ? "may include" : "includes"}.`);
  }
  // A movement and its conversion on two sides of midnight, with only one of the two days open to this source.
  for (const conversion of conversions) {
    if (owners.has(conversion.reference) || users.has(conversion.reference)) continue;
    for (const row of movements) {
      if (day(row) === conversion.day || !withinFundingWindow(seconds(row), conversion.ts) || !free(row) || !fits(row, conversion)) continue;
      const [first, second] = [await options.closed(conversion.day), await options.closed(day(row))];
      if (!first === !second) continue;
      held.set(first ? row.reference : conversion.reference, `Its ${first ? "conversion" : "movement"} is on the other side of midnight. ${(first ?? second)!.message}`);
    }
  }
  return marked();
}
