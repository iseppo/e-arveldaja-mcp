import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { DayRule } from "./cross-source.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { canonicalPoolPostings, isEurJournal, journalBrokerNetCents } from "./journal-evidence.js";
import { HISTORY_FROM, historyGap, type UsdMove } from "./mcp-activity.js";
import { checkpointOrder, compareOrder, endOfDaySeconds, statementDayOf } from "./pool-order.js";
import { checkSweeps, LOGGED_POOL_ROLES, poolSourceDigest, statementOrder, type PoolRole, type StatementPoolEvent } from "./pool-statement.js";
import { statementPool } from "./statement-events.js";
import { poolFrontier, poolKeyId, poolRecordsFor, poolStateAtEnd, validateUsdPool, type PoolKey, type UsdPoolCheckpoint, type UsdPoolEvent, type UsdPoolRecord, type UsdPoolStore, type ValidateUsdPoolParams } from "./usd-pool.js";

/**
 * Where the USD pool starts.
 *
 * - `start`: the pool has no opening. It starts before the first USD movement that is logged or still to book.
 * - `transition`: versions up to 0.64 booked a purchase or an income together with "its" conversion, and logged only the
 *   rest in the pool. Their last day (T0) is the last day with a booked USD movement that the log does not hold in full. The
 *   pool starts again at its end, and later movements are booked one by one. Nothing up to T0 is booked again.
 * - `adopt`: the pool goes on from its opening, and only takes over `adopted`.
 *
 * It is `checkpoint` when no owner has to look at it: the statement proves that the account holds no USD, or the earlier
 * records and the statement agree on the USD, which then keeps its EUR value. Otherwise the owner confirms the balance once
 * with book_lightyear_fx_revaluation mode "opening". A statement that is replayed from an empty account proves something
 * only when it also ends at the USD that Lightyear shows (`balance`): USD that never moved leaves no row.
 *
 * `adopted`: income that has its journal but is missing from the log. It enters the pool at the EUR of that journal.
 */
export interface PoolOpeningPlan {
  kind: "start" | "transition" | "adopt";
  as_of: string;
  /** What the pool records hold at the end of `as_of`. Null when there are none. */
  recorded: { usd_cents: number; eur_cents: number } | null;
  /** What the statement shows for that time. Null when it does not show it. */
  statement_usd_cents: number | null;
  checkpoint?: UsdPoolCheckpoint;
  /** Income after `as_of` that the log takes over with this plan. */
  adopted: UsdPoolEvent[];
  /** Booked income whose EUR value cannot be taken over, and why. */
  not_adopted: string[];
  /** Booked movements up to `as_of` that changed the EUR value of the USD, but are not in the pool records. */
  unexplained: string[];
  /** Movements up to `as_of` that nothing shows as booked. After this opening the tools do not book them any more. */
  unbooked: string[];
  balance?: BalanceCheck;
}

/** What Lightyear shows, as the caller passes it. This server cannot check it. */
export interface LightyearBalance { usd_cents: number; as_of: string }
export type BalanceCheck =
  /** Nobody has passed the balance yet. `as_of` is the last day that the reading covers. */
  | { state: "needed"; as_of: string }
  /** The balance is of another day than the end of the reading. */
  | { state: "other_day"; as_of: string }
  | { state: "same" | "differs"; as_of: string; shown_cents: number; replayed_cents: number | null; in_doubt: string[] };

export interface PoolOpeningInput {
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey;
  records: readonly UsdPoolRecord[];
  journals: readonly Journal[];
  days: Pick<DayRule, "outcomes">;
  /** Rows of this run, and everything that was read. */
  rows: readonly AccountStatementRow[];
  reading: readonly AccountStatementRow[];
  period: { from: string; to: string } | null;
  /** The first day that `reading` covers. Null when only its rows tell. */
  readFrom: string | null;
  /** Whether a reading from this day can hold the whole history of the account. */
  mayStartAccount: boolean;
  /** "owner": the owner looks at the balance of this opening and approves it. */
  balance?: LightyearBalance | "owner";
  /** The last day that the source covers, and its USD movements after `reading`. */
  readTo: string | null;
  later?: readonly UsdMove[];
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
}

/** From an empty account: it starts with a deposit, and no cash and no holding ever falls below zero. */
export function isWholeHistory(rows: readonly AccountStatementRow[]): boolean {
  const first = rows.reduce<string | undefined>((min, row) => { const day = parseLightyearDate(row.date); return min === undefined || day < min ? day : min; }, undefined);
  if (first === undefined || !rows.some(row => row.type === "Deposit" && parseLightyearDate(row.date) === first) || historyGap(rows) !== undefined) return false;
  const held = new Map<string, number>();
  for (const row of rows.filter(row => row.type === "Buy" || row.type === "Sell").map(row => ({ row, day: parseLightyearDate(row.date) }))
    .sort((a, b) => a.day.localeCompare(b.day) || (a.row.type === b.row.type ? 0 : a.row.type === "Buy" ? -1 : 1))) {
    const quantity = (held.get(row.row.isin) ?? 0) + (row.row.type === "Buy" ? row.row.quantity : -row.row.quantity);
    if (quantity < -1e-6) return false;
    held.set(row.row.isin, quantity);
  }
  return true;
}

const MOVES: Partial<Record<PoolRole, string>> = { distribution_in: "income", sell_in: "sale", buy_relief: "purchase", conversion_in: "conversion", conversion_out: "conversion" };

const moveName = (event: StatementPoolEvent) => `${wrapUntrustedOcr(event.ref)} (${event.ts === null ? "" : `${statementDayOf(event.ts)} `}${MOVES[event.role] ?? "movement"} ${money(event.usd ?? 0, "USD")})`;

/** USD movements up to the end of a day that nothing shows as booked, for the preview of an opening that the owner approves. */
export async function unbookedUpTo(as_of: string, reading: readonly AccountStatementRow[], records: readonly UsdPoolRecord[], days: Pick<DayRule, "outcomes">): Promise<{ refs: string[]; names: string[] }> {
  const logged = new Set(records.flatMap(record => record.record === "event" ? [record.ref] : [])), outcomes = await days.outcomes();
  const found = statementPool(reading).events.filter(event => LOGGED_POOL_ROLES.has(event.role) && event.ts !== null && statementDayOf(event.ts) <= as_of && !logged.has(event.ref) && !["booked", "broken"].includes(outcomes.of(event.ref).state));
  return { refs: found.map(event => event.ref), names: found.map(moveName) };
}

/** Like with like: the USD movements up to the day of the balance, against the balance. */
function checkBalance(events: readonly StatementPoolEvent[], { balance, readTo, later = [] }: PoolOpeningInput): BalanceCheck {
  const moves: UsdMove[] = [...events.filter(event => event.role !== "sweep").map(event => ({ day: event.ts === null ? "" : statementDayOf(event.ts), name: MOVES[event.role] ?? "movement", usd_cents: event.ts === null ? null : event.usd })), ...later];
  const end = readTo ?? moves.map(move => move.day).sort().at(-1)!;
  if (balance === undefined || balance === "owner") return { state: "needed", as_of: end };
  const { as_of, usd_cents: shown_cents } = balance;
  if (as_of !== end) return { state: "other_day", as_of: end };
  const counted = moves.filter(move => move.day <= as_of).sort((a, b) => a.day.localeCompare(b.day));
  const replayed_cents = counted.some(move => move.usd_cents === null) ? null : counted.reduce((sum, move) => sum + move.usd_cents!, 0);
  // Lightyear can count a trade in the balance some days before or after it shows it as settled.
  const in_doubt = counted.filter(move => move.usd_cents === null || move.day > addUtcDays(as_of, -LIGHTYEAR_SETTLEMENT_WINDOW_DAYS))
    .map(move => [move.day, move.name, move.usd_cents === null ? "of an unreadable amount" : money(move.usd_cents, "USD")].filter(Boolean).join(" "));
  return { state: replayed_cents === shown_cents ? "same" : "differs", as_of, shown_cents, replayed_cents, in_doubt };
}

/** Income that has a journal of its own but no pool record. */
async function bookedIncome(input: PoolOpeningInput, events: ReadonlyArray<StatementPoolEvent & { order: ReturnType<typeof checkpointOrder>; day: string }>, isBooked: (ref: string) => boolean, shared: ReadonlySet<number>):
  Promise<{ adopted: UsdPoolEvent[]; not_adopted: string[] }> {
  const { key } = input, adopted: UsdPoolEvent[] = [], not_adopted: string[] = [], statement = statementPool(input.reading);
  const frontier = poolFrontier(input.records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
  for (const event of events) {
    const own = input.journals.filter(journal => !journal.is_deleted && String(journal.document_number ?? "").trim() === `LY:${event.ref}`);
    if (event.role !== "distribution_in" || !own.length) continue;
    const no = (why: string) => { not_adopted.push(`Income of ${event.day} (${own.length === 1 ? "entry" : "entries"} ${own.map(journal => journal.id).join(", ")}): ${why}`); };
    if (own.length > 1) { no("more than one entry has its number. Delete the wrong one."); continue; }
    if (shared.has(own[0]!.id!)) { no("the entry was made by hand and also books other movements, or it is not known yet whether it does."); continue; }
    if (own[0]!.registered !== true) { no("the entry is a draft. Confirm it first."); continue; }
    // The average cost of what has left the pool since then would change.
    if (frontier && compareOrder(event.order, frontier.order) <= 0) { no("later movements are in the USD pool already."); continue; }
    // Versions up to 0.64 booked an income and its conversion as one entry. Nothing in that entry shows it.
    if (events.some(other => other.role === "conversion_out" && other.day === event.day && Math.abs(other.usd! + event.usd!) <= 1 && !isBooked(other.ref))) {
      no("a conversion of the same amount on that day may be part of the entry."); continue;
    }
    const journal = await input.api.journals.get(own[0]!.id!), source_digest = poolSourceDigest(statement.rows, event.ref);
    const eur = isEurJournal(journal) ? journalBrokerNetCents(journal, key) : 0;
    if (eur <= 0 || source_digest === null || !journal.effective_date) { no("the entry does not show the EUR on the broker account."); continue; }
    adopted.push({ record: "event", pool_key: key, ref: event.ref, ts: event.ts!, kind: "distribution_in", usd_cents: event.usd!, eur_cents: eur, document_number: `LY:${event.ref}`,
      journal_id: journal.id!, journal_broker_net_cents: eur, state: "committed", postings: canonicalPoolPostings(journal.postings ?? [], journal), effective_date: journal.effective_date.slice(0, 10), source_digest, recorded_at: "" });
  }
  return { adopted, not_adopted };
}

export async function planPoolOpening(input: PoolOpeningInput): Promise<PoolOpeningPlan | undefined> {
  const { key, period } = input, view = poolRecordsFor(input.records, key), { opening } = view;
  if (view.intents.length) return undefined;
  const statement = statementPool(input.reading), inRun = new Set(input.rows.map(row => row.reference));
  const base = view.checkpoints.at(-1);
  const after = (checkpoint: UsdPoolCheckpoint | undefined, order: ReturnType<typeof checkpointOrder>) => !checkpoint || compareOrder(order, checkpointOrder(checkpoint.kind, checkpoint.as_of)) > 0;
  const logged = new Map(view.events.map(event => [event.ref, event]));
  /** Movements that the log does not hold in full. A later statement that changed a logged one is not among them (usd_pool_source_changed). */
  const open = statement.events.flatMap(event => {
    const order = statementOrder(event), log = logged.get(event.ref);
    if (order === null || !LOGGED_POOL_ROLES.has(event.role) || (log && (log.usd_cents === event.usd || log.source_digest !== poolSourceDigest(statement.rows, event.ref)))) return [];
    // A checkpoint proves the USD before it, but a statement that shows those days again is compared with the whole log.
    return after(inRun.has(event.ref) ? opening : base, order) ? [{ ...event, order, day: statementDayOf(order.ts) }] : [];
  });
  const outcomes = await input.days.outcomes(), isBooked = (ref: string) => logged.has(ref) || ["booked", "broken"].includes(outcomes.of(ref).state);
  const { adopted, not_adopted } = await bookedIncome(input, open, isBooked, outcomes.shared), taken = new Set(adopted.map(event => event.ref));
  const last = open.filter(event => !taken.has(event.ref) && isBooked(event.ref)).map(event => event.day).sort().at(-1);
  // Income depends on nothing before it, so it stays in the pool behind a new opening. Everything else that is logged lies before one.
  const recent = view.events.filter(event => event.kind !== "distribution_in").at(-1);
  let as_of: string;
  if (last !== undefined) {
    as_of = [last, ...(base ? [base.as_of] : []), ...(recent ? [statementDayOf(recent.ts)] : []),
      // A month's journal stands on its last day.
      ...view.events.flatMap(event => event.mixed_title && event.effective_date ? [event.effective_date] : [])].sort().at(-1)!;
    // The run's period may start later. Without USD in between, the pool starts where the period does.
    const before = period && addUtcDays(period.from, -1);
    if (before && before > as_of && !statement.events.some(event => event.ts === null || (event.role !== "sweep" && statementDayOf(event.ts) > as_of && statementDayOf(event.ts) <= before))) as_of = before;
  } else if (!opening) {
    const first = [...view.events.map(event => event.ts), ...adopted.map(event => event.ts), ...open.filter(event => inRun.has(event.ref)).map(event => event.order.ts)].sort((a, b) => a - b)[0];
    if (first === undefined) return undefined;
    as_of = addUtcDays(statementDayOf(first), -1);
  } else return adopted.length ? { kind: "adopt", as_of: opening.as_of, recorded: null, statement_usd_cents: null, adopted, not_adopted, unexplained: [], unbooked: [] } : undefined;

  const until = checkpointOrder("opening", as_of), whole = input.mayStartAccount && isWholeHistory(input.reading);
  /** USD of the statement after a checkpoint, or from the empty account, to the end of `as_of`. */
  const moved = (from: UsdPoolCheckpoint | undefined): number | null => {
    const rows = statement.events.filter(event => event.ts === null || (event.ts <= until.ts && after(from, statementOrder(event)!)));
    if (rows.some(event => event.ts === null || event.usd === null)) return null;
    const start = from ? checkpointOrder(from.kind, from.as_of) : { ts: 0, rank: 0 as const, ref: "" };
    return checkSweeps(statement.events, statement.rows, { after: start, until }).ok ? rows.reduce((sum, event) => sum + event.usd!, 0) : null;
  };
  const checkpoint = view.checkpoints.filter(record => record.as_of <= as_of).at(-1);
  const covered = checkpoint && (checkpoint.as_of === as_of || (input.readFrom !== null ? input.readFrom <= addUtcDays(checkpoint.as_of, 1)
    : statement.events.some(event => event.ts !== null && event.ts <= checkpoint.ts)));
  // Read from before the account could exist, the statement is better evidence than an earlier checkpoint. A file can start later than its first deposit shows.
  const all = whole && input.readFrom !== null && input.readFrom <= HISTORY_FROM;
  const change = covered && !all ? moved(checkpoint) : whole ? moved(undefined) : null;
  const total = change === null ? null : change + (covered && !all ? checkpoint.usd_cents : 0), statement_usd_cents = total !== null && total < 0 ? null : total;

  // What the log holds, with every journal behind it checked again.
  let recorded: PoolOpeningPlan["recorded"] = null;
  const earlier = [...view.events, ...adopted].filter(event => event.ts <= until.ts).map(event => event.ts).sort((a, b) => a - b);
  if (opening || earlier.length) {
    const start = opening ? [] : [zeroOpening(key, addUtcDays(statementDayOf(earlier[0]!), -1))];
    const old = await validateUsdPool({ api: input.api, store: { ...input.store, read: () => [...input.records, ...adopted, ...start] }, key, until, newRecords: [],
      statement: { events: [], rows: [] }, requireRegistered: false, verifyMixedHistory: input.verifyMixedHistory });
    // The booking itself then names what is wrong with the log.
    if (!old.ok) return undefined;
    recorded = poolStateAtEnd(old.value);
  }
  // What earlier versions booked as one entry left the EUR value of the other USD as it was. Any other movement changed it, even when the USD is the same again.
  const loose = open.filter(event => event.day <= as_of && after(base, event.order) && !taken.has(event.ref) && !outcomes.settled.has(event.ref));
  const unexplained = loose.filter(event => isBooked(event.ref)).map(moveName), unbooked = loose.filter(event => !isBooked(event.ref)).map(moveName);
  const plan = { kind: last !== undefined ? "transition" as const : "start" as const, as_of, recorded, statement_usd_cents, adopted: adopted.filter(event => event.ts > until.ts), not_adopted, unexplained, unbooked };
  const { usd_cents, eur_cents } = recorded ?? { usd_cents: 0, eur_cents: 0 };
  if (statement_usd_cents !== usd_cents || (usd_cents === 0 && eur_cents !== 0) || (usd_cents !== 0 && unexplained.length) || unbooked.length) return plan;
  const balance = covered || input.balance === "owner" ? undefined : checkBalance(statement.events, input);
  if (balance && balance.state !== "same") return { ...plan, balance };
  return { ...plan, ...(balance ? { balance } : {}), checkpoint: { ...zeroOpening(key, as_of), usd_cents, eur_cents, ...(usd_cents ? { basis: "carried" as const } : {}) } };
}

function zeroOpening(key: PoolKey, as_of: string): UsdPoolCheckpoint {
  return { record: "checkpoint", pool_key: key, kind: "opening", as_of, ts: endOfDaySeconds(as_of), usd_cents: 0, eur_cents: 0, fx_cents: 0,
    journal_id: null, document_number: null, rate: "1", rate_date: as_of, approved: true, postings: [], recorded_at: "" };
}

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

/** A month that an earlier version began with single entries cannot become one monthly journal. */
const unfinishedMonth = ({ kind, as_of }: Pick<PoolOpeningPlan, "kind" | "as_of">) =>
  kind === "transition" && !addUtcDays(as_of, 1).endsWith("-01") ? ` Finish ${as_of.slice(0, 7)} with one journal per trade.` : "";

const firstTen = (names: readonly string[]) => `${names.slice(0, 10).join("; ")}${names.length > 10 ? `; and ${names.length - 10} more` : ""}`;
/** Whatever the balance is: once the pool starts after them, nothing asks about these again. */
export const unbookedNote = ({ as_of, unbooked }: Pick<PoolOpeningPlan, "as_of" | "unbooked">) => unbooked.length ? ` Nothing shows that these movements are booked: ${firstTen(unbooked)}. ` +
  `The tools do not book movements up to ${as_of} after this opening. Check them with the owner and book the missing ones by hand (create_journal, document_number LY: followed by the reference).` : "";

/** What has to be done before USD is booked again. */
export function openingInstruction(plan: PoolOpeningPlan): string {
  const { as_of, recorded, statement_usd_cents: usd, balance } = plan;
  if (balance?.state === "needed" || balance?.state === "other_day") {
    return `The reading leads from an empty account to ${money(usd!, "USD")} at the end of ${as_of}. The USD pool starts there by itself when Lightyear shows the same USD as the whole reading. ` +
      `Repeat this preview with usd_balance: the USD (cash and USD savings) that Lightyear shows, as_of ${balance.as_of}.` + (balance.state === "other_day" ? " A balance of another day cannot be compared." : "") + unfinishedMonth(plan);
  }
  const differs = balance?.state === "differs" && `Lightyear shows ${money(balance.shown_cents, "USD")} for ${balance.as_of}, but the reading leads to ${balance.replayed_cents === null ? "an unreadable amount" : money(balance.replayed_cents, "USD")}, so the USD pool does not start by itself. ` +
    (balance.in_doubt.length ? `In doubt, because the balance may not count them yet or counts them differently: ${balance.in_doubt.slice(0, 10).join("; ")}${balance.in_doubt.length > 10 ? `; and ${balance.in_doubt.length - 10} more` : ""}. ` : "The reading shows no USD movement in the week before that day. ") +
    `A trade that has not settled is not in the reading either. Read everything again from ${addUtcDays(balance.as_of, LIGHTYEAR_SETTLEMENT_WINDOW_DAYS)} on and pass the new balance. If they still differ, `;
  return (differs ? `${differs}the` : "The") + ` owner confirms the USD held at Lightyear at the end of ${as_of} once: run book_lightyear_fx_revaluation with mode "opening" and as_of ${as_of}, then repeat this preview.` +
    (usd === null ? " This reading does not show that balance. Read from the account's first day, or pass the balance that Lightyear shows as expected_usd_holding." : ` The statement shows ${money(usd, "USD")}.`) +
    (recorded ? ` The earlier records hold ${money(recorded.usd_cents, "USD")} at ${money(recorded.eur_cents, "EUR")}.` : "") +
    (recorded?.usd_cents && plan.unexplained.length ? ` These movements have an entry of their own but are not in the records, so their EUR value is not carried over by itself: ${firstTen(plan.unexplained)}.` : "") +
    unbookedNote(plan) +
    (plan.not_adopted.length ? ` Not taken over from the books: ${plan.not_adopted.slice(0, 10).join(" ")}` : "") + unfinishedMonth(plan);
}

/** The one line of a preview that stores the opening itself. */
export const openingLine = ({ kind, as_of, checkpoint, balance }: PoolOpeningPlan & { checkpoint: UsdPoolCheckpoint }) =>
  `The USD pool starts at the end of ${as_of} with ${money(checkpoint.usd_cents, "USD")}${checkpoint.usd_cents ? ` at ${money(checkpoint.eur_cents, "EUR")}, as the earlier records have it` : ""}. ` +
  (kind === "start" ? "Before that day the statement leaves no USD." : "Movements up to that day were booked by an earlier version and stay as they are. Later ones are booked one by one.") +
  (balance?.state === "same" ? ` From an empty account the reading leads to ${money(balance.shown_cents, "USD")} on ${balance.as_of}, the balance given for Lightyear (not checked by this server).` : "") + unfinishedMonth({ kind, as_of });

/** What a plan saves before its first booking, and the lines of the preview about it. */
export const openingRecords = (plan: PoolOpeningPlan | undefined): UsdPoolRecord[] => plan ? [...plan.adopted, ...(plan.checkpoint ? [plan.checkpoint] : [])] : [];
export const openingLines = (plan: PoolOpeningPlan): string[] => [
  ...(plan.checkpoint ? [openingLine({ ...plan, checkpoint: plan.checkpoint })] : []),
  ...(plan.adopted.length ? [`Income that is in the books but was missing from the USD pool enters it at its booked EUR: ${plan.adopted.slice(0, 10).map(event => `${statementDayOf(event.ts)} ${money(event.usd_cents, "USD")} at ${money(event.eur_cents, "EUR")} (entry ${event.journal_id})`).join("; ")}${plan.adopted.length > 10 ? `; and ${plan.adopted.length - 10} more` : ""}.`] : []),
];
/** Whether the USD of a run waits for the owner or for a balance. */
export const openingWaits = (plan: PoolOpeningPlan | undefined): plan is PoolOpeningPlan => !!plan && plan.kind !== "adopt" && !plan.checkpoint;

/** The aggregated owner decision of a trades run whose USD rows wait for an approved opening. */
export interface UsdPoolOpeningDecision {
  code: "usd_pool_checkpoint_missing";
  title: "USD pool starting balance (one-time setup)";
  rows_waiting: number;
  earliest_waiting_date: string;
  as_of: string;
  statement_usd: number | null;
  recorded_usd?: number;
  recorded_eur?: number;
  /** The USD given for Lightyear, when the reading leads to another amount, and the movements that may explain it. */
  lightyear_usd?: number;
  in_doubt?: string[];
  meaning: string;
  next_action: { tool: "book_lightyear_fx_revaluation"; args: { mode: "opening"; as_of: string; broker_account: number; broker_dimension_id?: number; dry_run: true } }
    /** The same preview again, with the USD that Lightyear shows for this day. */
    | { tool: "book_lightyear_trades"; args: { usd_balance: { as_of: string } } };
}

export function usdPoolOpeningDecision(plan: PoolOpeningPlan, waitingDates: readonly string[], broker: { account: number; dimensionId?: number }): UsdPoolOpeningDecision {
  const { as_of, recorded, statement_usd_cents, balance } = plan, ask = balance?.state === "needed" || balance?.state === "other_day" ? balance : undefined;
  return {
    code: "usd_pool_checkpoint_missing",
    title: "USD pool starting balance (one-time setup)",
    rows_waiting: waitingDates.length,
    earliest_waiting_date: [...waitingDates].sort()[0]!,
    as_of,
    statement_usd: statement_usd_cents === null ? null : statement_usd_cents / 100,
    ...(recorded ? { recorded_usd: recorded.usd_cents / 100, recorded_eur: recorded.eur_cents / 100 } : {}),
    ...(balance?.state === "differs" ? { lightyear_usd: balance.shown_cents / 100, in_doubt: balance.in_doubt } : {}),
    meaning: `${openingInstruction(plan)}${ask ? "" : " The step books no journal."} Until then these rows wait. Do not book them by hand: USD booked outside these tools needs a new starting balance.`,
    next_action: ask ? { tool: "book_lightyear_trades", args: { usd_balance: { as_of: ask.as_of } } } : {
      tool: "book_lightyear_fx_revaluation",
      args: { mode: "opening", as_of, broker_account: broker.account, ...(broker.dimensionId !== undefined ? { broker_dimension_id: broker.dimensionId } : {}), dry_run: true },
    },
  };
}
