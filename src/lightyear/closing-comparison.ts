import type { z } from "zod";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import { CostBasisError, holdingsSchema, units, type holdingsFromLots } from "./cost-basis.js";
import type { Coverage } from "./coverage.js";
import { moneyToSafeCents } from "./fx.js";
import { compareHistoricalCash, historicalCloseSchema } from "./historical-close.js";
import { balancedEuroPostings, canonicalPoolPostings, hasCorrectionMarker, isEurJournal, isPosting, samePostings } from "./journal-evidence.js";
import { wholeHistory, type ActivityInput, type LightyearActivity } from "./mcp-activity.js";
import type { Movement } from "./movements.js";
import { baseNumber } from "./numbers.js";
import type { ProposedJournal, RebuildAccounts } from "./rebuild.js";
import type { HeldUsd } from "./replay.js";
import { openingReplayRows } from "./statement-cash.js";

export const closingSchema = historicalCloseSchema.extend({ holdings: holdingsSchema })
  .describe("Optional independent close for the last day. Supply getBalanceHistory cash and savings, plus all security quantities by ISIN. Read activity from 2020-01-01.");
type Closing = z.infer<typeof closingSchema>;
type Holdings = ReturnType<typeof holdingsFromLots>;
type Status = "matches" | "needs_review" | "unverified";
const unverified = (reason: string) => ({ status: "unverified" as const, reason });
const status = (agrees: boolean): Status => agrees ? "matches" : "needs_review";
const SAMPLE = 5;

/** The ledger is in EUR. Only the broker can supply the closing share quantities. */
function compareHoldings(positions: Holdings, closing: Closing) {
  const expected = new Map(positions.map(h => [h.isin, h.quantity]));
  const actual = new Map(closing.holdings.map(h => [h.isin, h.quantity]));
  const differences = [...new Set([...expected.keys(), ...actual.keys()])].flatMap(isin => {
    const simulated = expected.get(isin), broker = actual.get(isin);
    return simulated && broker && units(simulated) === units(broker) ? [] : [{ isin, simulated: simulated ?? "0", broker: broker ?? "0" }];
  });
  return { status: status(!differences.length), difference_count: differences.length, differences: differences.slice(0, SAMPLE) };
}

function compareCash(activity: LightyearActivity, input: ActivityInput, closing: Closing, pool: HeldUsd) {
  const { to } = activity.period;
  let rows;
  try { rows = openingReplayRows(wholeHistory(activity, input, to).rows); }
  catch (error) {
    if (!(error instanceof CostBasisError)) throw error;
    return unverified("Check complete activity from 2020-01-01, including the first deposit and all settlements.");
  }
  const other = new Map<string, number>();
  for (const row of rows) {
    if (row.ccy === "EUR" || row.ccy === "USD") continue;
    const cents = row.cash_delta === null ? null : moneyToSafeCents(row.cash_delta);
    if (cents === null || cents / 100 !== row.cash_delta) return unverified("Check sub-cent or unpriced cash movements.");
    const next = (other.get(row.ccy) ?? 0) + cents;
    if (!Number.isSafeInteger(next)) return unverified("Cannot establish the other cash balances.");
    other.set(row.ccy, next);
  }
  if ([...other.values()].some(cents => cents !== 0)) return unverified("A cash balance outside EUR and USD needs separate review.");
  const result = compareHistoricalCash(closing, { rows, as_of: to, account_digest: activity.evidence.account_digest,
    savingsInstruments: activity.savingsInstruments(to), allowSuccessfulReplay: true });
  if (!result.ok) return unverified(result.message);
  const { eur, usd } = result;
  const pool_matches = usd.replay_cash_cents + usd.replay_savings_cents === pool.usd_cents;
  return { status: status(eur.matches && usd.matches && pool_matches), eur, usd: { ...usd, simulated_pool_cents: pool.usd_cents, pool_matches } };
}

/** Use every registered posting on both targets, including the opening and entries without a broker leg. */
function registeredBooks(ledger: readonly Journal[], accounts: RebuildAccounts, from: string, to: string) {
  const { broker_account: broker, broker_dimension_id: cashDim, investment_account: investment, investment_dimension_id: assetDim } = accounts;
  const byId = new Map<number, Journal>(), period = new Set<number>(), drafts = new Set<number>(), invalid: number[] = [];
  let cash = 0, assets = 0, cashSeen = false, initial = false;
  for (const j of ledger) {
    if (j.is_deleted) continue;
    const day = j.effective_date?.slice(0, 10);
    if (!isStrictDate(day) || !j.id || !Number.isSafeInteger(j.id) || j.id < 0 || byId.has(j.id) || !j.postings?.length)
      throw new CostBasisError("Check missing or duplicate journal IDs, dates and postings.");
    byId.set(j.id, j);
    if (day > to) continue;
    if (j.operation_type === "INITIAL") {
      if (initial) throw new CostBasisError("Multiple active opening journals need review.");
      initial = true;
    }
    const lines = j.postings.filter(p => !p.is_deleted && (p.accounts_id === broker || p.accounts_id === investment));
    // A missing dimension on either side cannot rule the posting in or out.
    if (lines.some(p => (p.accounts_dimensions_id == null) !== ((p.accounts_id === broker ? cashDim : assetDim) == null))) {
      invalid.push(j.id);
      continue;
    }
    const selected = lines.filter(p => isPosting(p, broker, cashDim) || isPosting(p, investment, assetDim));
    if (!selected.length) continue;
    if (day >= from) period.add(j.id);
    if (j.registered === false) { drafts.add(j.id); continue; }
    if (j.registered !== true || !isEurJournal(j) || !balancedEuroPostings(j.postings)) { invalid.push(j.id); continue; }
    for (const line of selected) {
      const signed = Math.round(line.amount * 100) * (line.type === "D" ? 1 : -1);
      if (line.accounts_id === broker) { cash += signed; if (signed) cashSeen = true; }
      else assets += signed;
      if (!Number.isSafeInteger(cash) || !Number.isSafeInteger(assets)) throw new CostBasisError("Registered balances exceed exact EUR cents.");
    }
  }
  return { byId, period, drafts, invalid, cash: cashSeen ? cash : undefined, assets };
}

function compareBalance(books: number | undefined, expected: number | undefined, invalid: number[]) {
  if (invalid.length) return unverified("Check journal amounts, registration, currency and dimension attribution.");
  if (books === undefined) return unverified("No registered broker postings on this account and dimension.");
  if (expected === undefined) return { ...unverified("An independent closing comparison is unavailable."), registered_cents: books };
  if (!Number.isSafeInteger(expected) || !Number.isSafeInteger(books - expected)) return unverified("Balance exceeds exact EUR cents.");
  return { status: status(books === expected), registered_cents: books, expected_cents: expected, difference_cents: books - expected };
}

interface Comparison {
  activity: LightyearActivity; input: ActivityInput; accounts: RebuildAccounts;
  ledger: readonly Journal[]; coverage: Coverage; movements: readonly Movement[];
  projected: ReadonlyMap<string, ProposedJournal>; provisional: boolean;
  simulated?: { holdings: Holdings; pool: HeldUsd };
  closing?: Closing;
}

/** Compare to the detached replay. Never infer costs from the very entries under review. */
export function compareClosing({ activity, input, accounts, ledger, coverage, movements, projected, provisional, simulated, closing }: Comparison) {
  const { from, to } = activity.period;
  const books = registeredBooks(ledger, accounts, from, to);
  const grouped = new Set(coverage.groups.filter(g => g.monthly || g.keys.length !== 1 || g.ids.length !== 1).flatMap(g => g.keys));
  const counts = { matches: 0, draft: 0, open: 0, disputed: 0, grouped: 0, different: 0, unverified: 0, transfer: 0, not_required: 0 };
  const check = ({ reference, part_of, is_cash_fund, transfer }: Movement): keyof typeof counts => {
    const key = part_of ?? reference, state = coverage.of(key), proposed = projected.get("LY:" + key);
    if (transfer) return "transfer";
    if (part_of) return "not_required";
    if (state.state === "disputed") return "disputed";
    if (is_cash_fund || proposed?.journal_free) return state.state === "booked" ? "different" : "not_required";
    if (!proposed) return "unverified";
    if (state.state !== "booked") return "open";
    for (const id of state.ids) books.period.delete(id);
    if (grouped.has(key) || state.ids.length !== 1) return "grouped";
    const entry = books.byId.get(state.ids[0]!);
    if (!entry || state.by !== "tool" || baseNumber(entry.document_number ?? "") !== proposed.document_number) return "unverified";
    if (entry.registered === false) { books.drafts.add(entry.id!); return "draft"; }
    if (entry.registered !== true || entry.operation_type !== "ENTRY" || hasCorrectionMarker(entry) ||
        entry.effective_date.slice(0, 10) !== proposed.date ||
        !isEurJournal(entry) || !balancedEuroPostings(entry.postings) ||
        !samePostings(canonicalPoolPostings(entry.postings, entry), proposed.postings)) return "different";
    return "matches";
  };
  const checks = movements.map(movement => { const result = check(movement); counts[result]++; return result; });
  const extras = [...books.period], drafts = [...books.drafts];
  const entries = {
    status: status(!extras.length && !drafts.length && !books.invalid.length && counts.matches + counts.not_required === movements.length),
    ...counts, extra_count: extras.length, extra_journal_ids: extras.slice(0, SAMPLE),
    draft_count: drafts.length, draft_journal_ids: drafts.slice(0, SAMPLE),
    invalid_count: books.invalid.length, invalid_journal_ids: books.invalid.slice(0, SAMPLE),
  };
  const reason = provisional ? "The settlement window is still open." : "Resolve the simulated close first.";
  const ready = !provisional && simulated;
  const unavailable = unverified(ready ? "Supply the broker close in simulate_month.closing." : reason);
  const holdings = ready && closing ? compareHoldings(ready.holdings, closing) : unavailable;
  const cash = ready && closing ? compareCash(activity, input, closing, ready.pool) : unavailable;
  const investment_balance = {
    accounts_id: accounts.investment_account, accounts_dimensions_id: accounts.investment_dimension_id ?? null,
    ...compareBalance(books.assets, ready ? ready.holdings.reduce((total, h) => total + h.carrying_cents, 0) : undefined, books.invalid),
  };
  const broker_balance = {
    accounts_id: accounts.broker_account, accounts_dimensions_id: accounts.broker_dimension_id ?? null,
    ...compareBalance(books.cash, ready && "eur" in cash && cash.status === "matches"
      ? cash.eur.cash_cents + cash.eur.savings_cents + ready.pool.eur_cents : undefined, books.invalid),
  };
  const checksMade = { entries, holdings, cash, investment_balance, broker_balance };
  const statuses = Object.values(checksMade).map(c => c.status);
  const overall: Status = statuses.includes("needs_review") ? "needs_review" : statuses.includes("unverified") ? "unverified" : "matches";
  return { checks, reconciliation: { status: overall, ...checksMade } };
}
