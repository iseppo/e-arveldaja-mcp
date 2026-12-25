import type { Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { conversionInOrder, hasExactCandidateResidual, statementDay } from "./conversion-reservations.js";
import { statementConversions, type StatementConversion } from "./conversion-facts.js";
import { isMcpReference, namesIncome, NON_INCOME_REF, sideInstrument, titleKey } from "./cross-source.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { extractDistributions } from "./distribution-extraction.js";
import { agreesToCent, conversionMatchesTradeDirection, normalizedCurrency, tradeConversionAmountCcy } from "./fx.js";
import { extractTrades, FUNDING_WINDOW_SECONDS, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

/** A conversion something new would use although a live journal may already have used it. */
export interface UnclearConversion { conversion: StatementConversion; user?: AccountStatementRow; type: string; journals: number[] }

const INCOME = new Set<AccountStatementRow["type"]>(["Distribution", "Dividend", "Interest", "Reward"]);
/** Whether an income journal with this title can book the row. A title the owner wrote excludes nothing. */
const isIncome = (row: AccountStatementRow, title: string) => INCOME.has(row.type) && (!title.startsWith("Lightyear tulu: ") || namesIncome(title, row));
const isTrade = (row: AccountStatementRow) => row.type === "Buy" || row.type === "Sell";

/** A live booking that is not yet tied to one conversion of these rows. */
interface Booking {
  id: number;
  day: string;
  /** The rows here that it can be. Several when their content is the same, none when nothing here has its name. */
  rows: AccountStatementRow[];
  /** Its saved claim names a conversion, but only by the other source's reference. */
  claimed: boolean;
  /** Signed EUR cents of the broker account. Undefined when unreadable. */
  cents: () => Promise<number | undefined>;
}

/** One movement of a saved claim: an entry of its own, or a member of a month's journal. */
interface Claimant {
  id: number | null; reference: string; type: string; date: string; isin: string; ticker: string;
  conversion: string | undefined; facts: TradeHistoryRow["conversion_facts"]; postings: TradeHistoryRow["postings"];
  ts?: number; quantity?: number; usd?: number | undefined;
}

export interface BookedConversionOptions {
  fundingTickers: ReadonlySet<string>;
  /** USD pool events of this account. */
  events: readonly Extract<UsdPoolRecord, { record: "event" }>[];
  history: readonly TradeHistoryRow[];
  journals: () => Promise<readonly Journal[]>;
  /** Signed EUR cents a journal moves on the broker account. Undefined when unreadable. */
  cents: (journal: Journal) => Promise<number | undefined>;
  /** The same from saved postings. */
  savedCents: (postings: TradeHistoryRow["postings"]) => number;
}

/**
 * The one place that decides who owns a conversion: a conversion that a live booking already used is never available to
 * anything else, whatever the source calls it. It runs before any pairing. The owner is written on the conversion's rows
 * (`used_by`), and every pairing obeys that.
 *
 * Proof, in this order: the USD pool log or a journal of the conversion itself, a saved claim (by reference, else by the
 * conversion's facts), then the journal: what it moved on the broker account is exactly the conversion's EUR. A
 * conversion that something new would use while a journal may have used it is `unclear`.
 */
export async function withBookedConversions(rows: AccountStatementRow[], options: BookedConversionOptions): Promise<{ rows: AccountStatementRow[]; unclear: UnclearConversion[] }> {
  const conversions = statementConversions(rows);
  if (!conversions.length) return { rows, unclear: [] };
  const journals = (await options.journals()).filter(journal => !journal.is_deleted && typeof journal.id === "number");
  const live = new Map(journals.map(journal => [journal.id!, String(journal.title ?? "")]));
  const numbers = new Map<string, Journal[]>();
  for (const journal of journals) {
    const reference = String(journal.document_number ?? "").trim().replace(/^LY:/, "");
    if (reference) numbers.set(reference, [...(numbers.get(reference) ?? []), journal]);
  }
  const claims = options.history.filter(row => row.journal_id === null || live.has(row.journal_id));
  const events = new Map(options.events.map(event => [event.ref, event]));

  const byReference = new Map(conversions.map(conversion => [conversion.reference, conversion]));
  const movements = rows.filter(row => (isTrade(row) || INCOME.has(row.type)) && !options.fundingTickers.has(row.ticker));
  const byDay = new Map<string, AccountStatementRow[]>();
  for (const row of movements) { const day = statementDay(row.date); if (day !== null) byDay.set(day, [...(byDay.get(day) ?? []), row]); }
  const named = new Map(movements.map(row => [row.reference, row]));
  /** Conversion reference to the reference of the movement that used it. */
  const owners = new Map<string, string>();
  const settled = new Set<string>();
  /** Logged as USD kept at Lightyear, so without a conversion. */
  const kept = (reference: string) => ["sell_in", "distribution_in"].includes(events.get(reference)?.kind ?? "");
  const own = (conversion: StatementConversion, user: string) => { owners.set(conversion.reference, user); settled.add(user); };
  const open = (row: AccountStatementRow) => !settled.has(row.reference) && !kept(row.reference);
  const seconds = (row: AccountStatementRow) => lightyearTimestampSeconds(row.date) ?? 0;
  /** The tolerance pairing itself uses, without its order of time: older versions did not check that. */
  const fits = (row: AccountStatementRow, conversion: StatementConversion) => {
    if (statementDay(row.date) !== conversion.day || normalizedCurrency(row.ccy) !== conversion.currency) return false;
    if (!isTrade(row)) return conversion.intoEur && hasExactCandidateResidual(conversion.foreign, row.net_amount);
    if (!conversionMatchesTradeDirection(row, { gross_amount: conversion.foreign, net_amount: conversion.foreign })) return false;
    const before = seconds(row) - conversion.ts;
    return agreesToCent(Math.abs(conversion.foreign), tradeConversionAmountCcy(row)) ||
      (row.type === "Buy" && before >= 0 && before <= FUNDING_WINDOW_SECONDS && conversion.foreign < Math.abs(row.gross_amount));
  };
  const nearest = (candidates: readonly AccountStatementRow[], conversion: StatementConversion) => candidates.filter(row => open(row) && fits(row, conversion))
    .sort((a, b) => Number(conversionInOrder(b.type, seconds(b), conversion.ts)) - Number(conversionInOrder(a.type, seconds(a), conversion.ts)) ||
      Math.abs(seconds(a) - conversion.ts) - Math.abs(seconds(b) - conversion.ts))[0];

  for (const { reference } of conversions) if (events.has(reference) || numbers.has(reference)) owners.set(reference, reference);

  const bookings: Booking[] = [];
  const resolved = new Set<number>();
  const claimants = claims.flatMap((row): Claimant[] => {
    if (row.mixed_summary) return row.mixed_summary.rows.map(member => ({ id: row.journal_id, facts: row.conversion_facts, reference: member.reference, conversion: member.conversion_reference, type: member.tradeType,
      date: member.date, isin: member.isin, ticker: member.ticker, ts: Date.parse(`${member.date}T${member.time}Z`) / 1000, quantity: member.quantity, usd: member.pool?.usd_cents,
      postings: member.postings.map(([accounts_id, accounts_dimensions_id, type, amount_cents]) => ({ accounts_id, accounts_dimensions_id, type, amount_cents })) }));
    return [{ id: row.journal_id, facts: row.conversion_facts, reference: row.reference, conversion: row.conversion_reference, type: row.kind, date: row.date, isin: row.isin, ticker: row.ticker, postings: row.postings }];
  });
  for (const claim of claimants) {
    const day = conversions.filter(conversion => conversion.day === claim.date && !owners.has(conversion.reference));
    if (!day.length) continue;
    if (claim.type === "Conversion") {
      const same = day.find(conversion => conversion.reference === claim.reference || (conversion.ts === claim.ts && Math.round(conversion.foreign * 100) === claim.usd));
      if (same) owners.set(same.reference, same.reference);
      continue;
    }
    if (claim.conversion === undefined) continue;
    const facts = claim.facts?.[claim.conversion];
    const conversion = byReference.get(claim.conversion) ?? day.find(candidate => candidate.facts === facts);
    if (conversion && owners.has(conversion.reference)) continue;
    const row = named.get(claim.reference);
    const same = row ? [row] : (byDay.get(claim.date) ?? []).filter(candidate => claim.type === "Distribution"
      ? isIncome(candidate, claim.id === null ? "" : live.get(claim.id)!)
      : candidate.type === claim.type && (claim.isin ? candidate.isin === claim.isin : candidate.ticker === claim.ticker) &&
        (claim.ts === undefined || (seconds(candidate) === claim.ts && candidate.quantity === claim.quantity)));
    if (conversion) {
      // Without its movement here the conversion still belongs to that booking.
      own(conversion, row?.reference ?? nearest(same, conversion)?.reference ?? claim.reference);
      if (claim.id !== null) resolved.add(claim.id);
    } else if (facts === undefined && same.length && claim.id !== null) {
      // A month's journal books several, so it is told apart by its members and not by its number.
      resolved.add(claim.id);
      bookings.push({ id: claim.id, day: claim.date, rows: same.filter(open), claimed: true, cents: async () => options.savedCents(claim.postings) });
    }
  }

  const days = new Set(conversions.filter(conversion => !owners.has(conversion.reference)).map(conversion => conversion.day));
  /** Conversions booked by the other source outside the USD pool log. Their journals do not show which one they are. */
  const separate = new Map<string, number[]>();
  for (const [reference, group] of numbers) for (const journal of group) {
    const date = journal.effective_date?.slice(0, 10) ?? "", number = `LY:${reference}`;
    if (resolved.has(journal.id!) || !days.has(date) || kept(reference) || !(String(journal.document_number).trim().startsWith("LY:") || /^OR-/.test(reference))) continue;
    if (reference.startsWith("CN-")) {
      if (!events.has(reference) && isMcpReference(reference) !== isMcpReference(conversions[0]!.reference)) separate.set(date, [...(separate.get(date) ?? []), journal.id!]);
      continue;
    }
    const order = reference.startsWith("OR-");
    if (!order && NON_INCOME_REF.test(number)) continue;
    const title = String(journal.title ?? ""), sameDay = byDay.get(date) ?? [];
    const row = named.get(reference), key = titleKey(title), side = sideInstrument(title);
    let same = row ? [row] : order
      ? sameDay.filter(candidate => isTrade(candidate) && key !== undefined && key === titleKey(`Lightyear ${candidate.type}: ${candidate.quantity.toFixed(6)} ${candidate.ticker}`))
      : sameDay.filter(candidate => isIncome(candidate, title));
    if (!same.length && order) same = sameDay.filter(candidate => isTrade(candidate) && side !== undefined && side === sideInstrument(`Lightyear ${candidate.type}: 1 ${candidate.ticker}`));
    // Everything it can be is already explained.
    if (same.length && !same.some(open)) continue;
    bookings.push({ id: journal.id!, day: date, rows: same.filter(open), claimed: false, cents: () => options.cents(journal) });
  }

  const marked = () => owners.size ? rows.map(row => row.type === "Conversion" && owners.has(row.reference) ? { ...row, used_by: owners.get(row.reference)! } : row) : rows;
  const free = (day: string) => conversions.filter(conversion => conversion.day === day && !owners.has(conversion.reference));
  /** Bookings of this day that can have used one of its free conversions, and those that match nothing here by name. */
  const relevant = (day: string) => bookings.filter(booking => booking.day === day && (!booking.rows.length || free(day).some(conversion => booking.rows.some(row => fits(row, conversion)))));
  const inDoubt = [...days].filter(day => separate.has(day) || relevant(day).length);
  if (!inDoubt.length) return { rows: marked(), unclear: [] };

  const members = new Set(claimants.map(claim => claim.reference));
  /** Whether the row is booked itself, so that pairing it with a conversion books nothing new. */
  const booked = (row: AccountStatementRow) => {
    if (numbers.has(row.reference) || events.has(row.reference) || members.has(row.reference) || settled.has(row.reference)) return true;
    const candidates = bookings.filter(booking => booking.rows.includes(row));
    return candidates.length > 0 && new Set(candidates.flatMap(booking => booking.rows)).size <= candidates.length;
  };
  /** What pairing gives each conversion of the days in doubt: a movement, null when pairing itself holds it, absent when it stands alone. */
  const pair = () => {
    const around = new Set(inDoubt.flatMap(day => [addUtcDays(day, -1), day, addUtcDays(day, 1)]));
    const part = marked().filter(row => around.has(statementDay(row.date) ?? ""));
    const trades = extractTrades(part, { fundingTickers: options.fundingTickers });
    const income = extractDistributions(part, tradeReservedConversionRefsWithFunding(part, options.fundingTickers, trades));
    const users = new Map<string, AccountStatementRow | null>([...trades.poolPairing.conversions.keys()].map(reference => [reference, null]));
    for (const trade of trades.trades) {
      const reference = trade.conversion_ref ?? trade.pool?.conversion_ref;
      if (reference) users.set(reference, named.get(trade.reference) ?? null);
    }
    for (const row of income.distributions) if (row.fx_provenance?.source === "statement_conversion") users.set(row.fx_provenance.conversion_reference, named.get(row.reference) ?? null);
    return users;
  };
  /** Something not booked yet would use it. */
  const wanted = (conversion: StatementConversion, users: ReadonlyMap<string, AccountStatementRow | null>) => {
    const user = users.get(conversion.reference);
    return user === undefined || (user === null ? movements.some(row => fits(row, conversion) && !booked(row)) : !booked(user));
  };
  /** Pairing compares income without the direction, so the owner matters also to income that cannot have used it. */
  const compared = (conversion: StatementConversion) => (byDay.get(conversion.day) ?? []).some(row => !booked(row) &&
    (isTrade(row) ? fits(row, conversion) : hasExactCandidateResidual(conversion.foreign, row.net_amount)));

  let users = pair();
  const before = owners.size;
  const doubts = new Map<string, Booking[]>();
  const doubt = (conversion: StatementConversion, booking: Booking) => doubts.set(conversion.reference, [...(doubts.get(conversion.reference) ?? []), booking]);
  for (const day of inDoubt) {
    // The journals are read only when something new wants a conversion of the day.
    if (!free(day).some(conversion => wanted(conversion, users) || compared(conversion))) continue;
    let left = await Promise.all(relevant(day).map(async booking => ({ booking, cents: await booking.cents() })));
    const could = (booking: Booking) => free(day).filter(conversion => booking.rows.some(row => fits(row, conversion)));
    const take = (entry: typeof left[number], conversion: StatementConversion | undefined) => {
      const row = conversion && nearest(entry.booking.rows, conversion);
      if (!row) return false;
      own(conversion, row.reference);
      left = left.filter(other => other !== entry);
      return true;
    };
    const equal = (entry: typeof left[number]) => could(entry.booking).filter(conversion => conversion.eur === entry.cents);
    const natural = (entry: typeof left[number], candidates: readonly StatementConversion[]) =>
      candidates.find(conversion => { const user = users.get(conversion.reference); return !!user && isTrade(user) && entry.booking.rows.includes(user); });
    for (const entry of [...left]) {
      if (take(entry, natural(entry, equal(entry))) || !entry.booking.claimed || equal(entry).length) continue;
      // Its claim says that it used one, also when kept USD paid the rest.
      const possible = could(entry.booking);
      take(entry, possible.length === 1 ? possible[0] : natural(entry, possible));
    }
    // Journals and conversions that are equal to the cent. With more conversions than journals nothing shows which was used.
    for (const first of [...left]) {
      if (!left.includes(first)) continue;
      const group = new Set([first]), same = new Set(equal(first));
      for (let size = 0; size !== group.size + same.size;) {
        size = group.size + same.size;
        for (const entry of left) if (equal(entry).some(conversion => same.has(conversion))) group.add(entry);
        for (const entry of group) for (const conversion of equal(entry)) same.add(conversion);
      }
      if (!same.size || same.size > group.size) continue;
      for (const entry of [...group].sort((a, b) => equal(a).length - equal(b).length)) take(entry, equal(entry)[0]);
    }
    for (const { booking, cents } of left) {
      for (const conversion of booking.rows.length ? could(booking) : free(day).filter(candidate => cents === undefined || candidate.eur === cents)) doubt(conversion, booking);
    }
    for (const id of separate.get(day) ?? []) for (const conversion of free(day)) if (conversion.intoEur) doubt(conversion, { id, day, rows: [], claimed: false, cents: async () => undefined });
  }
  if (doubts.size && owners.size !== before) users = pair();
  const unclear = [...doubts].flatMap(([reference, candidates]): UnclearConversion[] => {
    const conversion = byReference.get(reference)!, user = users.get(reference);
    if (owners.has(reference) || user === null || !wanted(conversion, users)) return [];
    return [{ conversion, ...(user ? { user } : {}), type: candidates[0]!.rows[0]?.type ?? "Conversion", journals: [...new Set(candidates.map(booking => booking.id))].sort((a, b) => a - b) }];
  });
  return { rows: marked(), unclear };
}
