import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { matchJournalsByRef } from "./journal-matching.js";
import type { DayRule } from "./cross-source.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { historyGap } from "./mcp-activity.js";
import { checkpointOrder, compareOrder, endOfDaySeconds, statementDayOf } from "./pool-order.js";
import { checkSweeps, LOGGED_POOL_ROLES, poolSourceDigest, statementOrder } from "./pool-statement.js";
import { statementPool } from "./statement-events.js";
import { bookedRefs, type TradeHistoryRow } from "./trade-history.js";
import { poolRecordsFor, poolStateAtEnd, validateUsdPool, type PoolKey, type UsdPoolCheckpoint, type UsdPoolRecord, type UsdPoolStore, type ValidateUsdPoolParams } from "./usd-pool.js";

/**
 * Where the USD pool starts.
 *
 * - `start`: the pool has no opening. It starts before the first USD movement that is logged or still to book.
 * - `transition`: versions up to 0.64 booked a purchase or an income together with "its" conversion, and logged only the
 *   rest in the pool. Their last day (T0) is the last day with a booked USD movement that the log does not hold in full. The
 *   pool starts again at its end, and later movements are booked one by one. Nothing up to T0 is booked again.
 *
 * It is `checkpoint` when no owner has to look at it: the statement proves that the account holds no USD, or the earlier
 * records and the statement agree on the USD, which then keeps its EUR value. Otherwise the owner confirms the balance once
 * with book_lightyear_fx_revaluation mode "opening".
 */
export interface PoolOpeningPlan {
  kind: "start" | "transition";
  as_of: string;
  /** What the pool records hold at the end of `as_of`. Null when there are none. */
  recorded: { usd_cents: number; eur_cents: number } | null;
  /** What the statement shows for that time. Null when it does not show it. */
  statement_usd_cents: number | null;
  checkpoint?: UsdPoolCheckpoint;
}

export interface PoolOpeningInput {
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey;
  records: readonly UsdPoolRecord[];
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  days: DayRule | undefined;
  /** Rows of this run, and everything that was read. */
  rows: readonly AccountStatementRow[];
  reading: readonly AccountStatementRow[];
  period: { from: string; to: string } | null;
  /** The first day that `reading` covers. Null when only its rows tell. */
  readFrom: string | null;
  /** Whether a reading from this day can hold the whole history of the account. */
  mayStartAccount: boolean;
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
}

/** From an empty account: it starts with a deposit, and no cash and no holding ever falls below zero. */
function isWholeHistory(rows: readonly AccountStatementRow[]): boolean {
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
  const saved = bookedRefs(input.history, input.journals);
  const journals = new Set(matchJournalsByRef(input.journals, open.map(event => ({ reference: event.ref, date: event.day }))).map(match => match.reference));
  let last: string | undefined;
  for (const event of open) {
    if (last !== undefined && event.day <= last) continue;
    const other = logged.has(event.ref) || saved.has(event.ref) || journals.has(event.ref) ? undefined : (await input.days?.closed(event.day, false))?.state;
    if (logged.has(event.ref) || saved.has(event.ref) || journals.has(event.ref) || other === "other" || other === "both") last = event.day;
  }
  const outflow = view.events.filter(event => event.usd_cents < 0).at(-1);
  let as_of: string;
  if (last !== undefined) {
    as_of = [last, ...(base ? [base.as_of] : []), ...(outflow ? [statementDayOf(outflow.ts)] : []),
      // A month's journal stands on its last day.
      ...view.events.flatMap(event => event.mixed_title && event.effective_date ? [event.effective_date] : [])].sort().at(-1)!;
    // The run's period may start later. Without USD in between, the pool starts where the period does.
    const before = period && addUtcDays(period.from, -1);
    if (before && before > as_of && !statement.events.some(event => event.ts === null || (event.role !== "sweep" && statementDayOf(event.ts) > as_of && statementDayOf(event.ts) <= before))) as_of = before;
  } else if (!opening) {
    const first = [...view.events.map(event => event.ts), ...open.filter(event => inRun.has(event.ref)).map(event => event.order.ts)].sort((a, b) => a - b)[0];
    if (first === undefined) return undefined;
    as_of = addUtcDays(statementDayOf(first), -1);
  } else return undefined;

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
  const change = covered ? moved(checkpoint) : whole ? moved(undefined) : null;
  const total = change === null ? null : change + (covered ? checkpoint.usd_cents : 0), statement_usd_cents = total !== null && total < 0 ? null : total;

  // What the log holds, with every journal behind it checked again.
  let recorded: PoolOpeningPlan["recorded"] = null;
  if (opening || view.events.some(event => event.ts <= until.ts)) {
    const start = opening ? [] : [zeroOpening(key, addUtcDays(statementDayOf(view.events[0]!.ts), -1))];
    const old = await validateUsdPool({ api: input.api, store: { ...input.store, read: () => [...input.records, ...start] }, key, until, newRecords: [],
      statement: { events: [], rows: [] }, requireRegistered: false, verifyMixedHistory: input.verifyMixedHistory });
    // The booking itself then names what is wrong with the log.
    if (!old.ok) return undefined;
    recorded = poolStateAtEnd(old.value);
  }
  const plan = { kind: last !== undefined ? "transition" as const : "start" as const, as_of, recorded, statement_usd_cents };
  const { usd_cents, eur_cents } = recorded ?? { usd_cents: 0, eur_cents: 0 };
  if (statement_usd_cents !== usd_cents || (usd_cents === 0 && eur_cents !== 0)) return plan;
  return { ...plan, checkpoint: { ...zeroOpening(key, as_of), usd_cents, eur_cents, ...(usd_cents ? { basis: "carried" as const } : {}) } };
}

function zeroOpening(key: PoolKey, as_of: string): UsdPoolCheckpoint {
  return { record: "checkpoint", pool_key: key, kind: "opening", as_of, ts: endOfDaySeconds(as_of), usd_cents: 0, eur_cents: 0, fx_cents: 0,
    journal_id: null, document_number: null, rate: "1", rate_date: as_of, approved: true, postings: [], recorded_at: "" };
}

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

/** A month that an earlier version began with single entries cannot become one monthly journal. */
const unfinishedMonth = ({ kind, as_of }: Pick<PoolOpeningPlan, "kind" | "as_of">) =>
  kind === "transition" && !addUtcDays(as_of, 1).endsWith("-01") ? ` Finish ${as_of.slice(0, 7)} with one journal per trade.` : "";

/** What the owner has to do before USD is booked again. */
export function openingInstruction(plan: PoolOpeningPlan): string {
  const { as_of, recorded, statement_usd_cents: usd } = plan;
  return `The owner confirms the USD held at Lightyear at the end of ${as_of} once: run book_lightyear_fx_revaluation with mode "opening" and as_of ${as_of}, then repeat this preview.` +
    (usd === null ? " This reading does not show that balance. Read from the account's first day, or pass the balance that Lightyear shows as expected_usd_holding." : ` The statement shows ${money(usd, "USD")}.`) +
    (recorded ? ` The earlier records hold ${money(recorded.usd_cents, "USD")} at ${money(recorded.eur_cents, "EUR")}.` : "") + unfinishedMonth(plan);
}

/** The one line of a preview that stores the opening itself. */
export const openingLine = ({ kind, as_of, checkpoint }: PoolOpeningPlan & { checkpoint: UsdPoolCheckpoint }) =>
  `The USD pool starts at the end of ${as_of} with ${money(checkpoint.usd_cents, "USD")}${checkpoint.usd_cents ? ` at ${money(checkpoint.eur_cents, "EUR")}, as the earlier records have it` : ""}. ` +
  (kind === "start" ? "Before that day the statement leaves no USD." : "Movements up to that day were booked by an earlier version and stay as they are. Later ones are booked one by one.") + unfinishedMonth({ kind, as_of });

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
  meaning: string;
  next_action: { tool: "book_lightyear_fx_revaluation"; args: { mode: "opening"; as_of: string; broker_account: number; broker_dimension_id?: number; dry_run: true } };
}

export function usdPoolOpeningDecision(plan: PoolOpeningPlan, waitingDates: readonly string[], broker: { account: number; dimensionId?: number }): UsdPoolOpeningDecision {
  const { as_of, recorded, statement_usd_cents } = plan;
  return {
    code: "usd_pool_checkpoint_missing",
    title: "USD pool starting balance (one-time setup)",
    rows_waiting: waitingDates.length,
    earliest_waiting_date: [...waitingDates].sort()[0]!,
    as_of,
    statement_usd: statement_usd_cents === null ? null : statement_usd_cents / 100,
    ...(recorded ? { recorded_usd: recorded.usd_cents / 100, recorded_eur: recorded.eur_cents / 100 } : {}),
    meaning: `${openingInstruction(plan)} The step books no journal. Until then these rows wait. Do not book them by hand: USD booked outside these tools needs a new starting balance.`,
    next_action: {
      tool: "book_lightyear_fx_revaluation",
      args: { mode: "opening", as_of, broker_account: broker.account, ...(broker.dimensionId !== undefined ? { broker_dimension_id: broker.dimensionId } : {}), dry_run: true },
    },
  };
}
