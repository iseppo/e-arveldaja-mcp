import type { z } from "zod";
import { isStrictDate } from "../strict-date.js";
import type { Account, Journal } from "../types/api.js";
import { annualResult } from "./annual-result.js";
import { CostBasisError, holdingsSchema, units, type holdingsFromLots } from "./cost-basis.js";
import { compareMonth, transferChecks, type MonthlyInput } from "./closing-entries.js";
import { reviewedDocumentDigest, type Coverage } from "./coverage.js";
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
function registeredBooks(ledger: readonly Journal[], accounts: RebuildAccounts, from: string, to: string, coverage: Coverage) {
  const { broker_account: broker, broker_dimension_id: cashDim, investment_account: investment, investment_dimension_id: assetDim } = accounts;
  const byId = new Map<number, Journal>(), period = new Set<number>(), drafts = new Set<number>(), invalid: number[] = [];
  const related = new Set(coverage.groups.flatMap(group => group.ids)), children = new Map<number, Journal[]>();
  let cash = 0, assets = 0, cashSeen = false, initial = false;
  for (const j of ledger) {
    if (j.is_deleted) continue;
    const day = j.effective_date?.slice(0, 10);
    if (!isStrictDate(day) || !j.id || !Number.isSafeInteger(j.id) || j.id < 0 || byId.has(j.id) || !j.postings?.length)
      throw new CostBasisError("Check missing or duplicate journal IDs, dates and postings.");
    byId.set(j.id, j);
    if (day > to) continue;
    if (j.parent_id) {
      const family = children.get(j.parent_id) ?? [];
      family.push(j);
      children.set(j.parent_id, family);
    }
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
    related.add(j.id);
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
  // Follow links even when a correction touches only a fee or income account.
  // Set iteration visits newly added descendants once, including in malformed cycles.
  const corrected = new Set<number>(), corrections: string[] = [];
  for (const id of related) for (const child of children.get(id) ?? []) {
    corrected.add(id);
    related.add(child.id!);
    corrections.push(reviewedDocumentDigest(child));
    if (child.effective_date.slice(0, 10) >= from) period.add(child.id!);
    if (child.registered === false) drafts.add(child.id!);
  }
  return { byId, period, drafts, invalid, cash: cashSeen ? cash : undefined, assets, corrected, corrections: corrections.sort() };
}

function compareBalance(books: number | undefined, expected: number | undefined, invalid: number[]) {
  if (invalid.length) return unverified("Check journal amounts, registration, currency and dimension attribution.");
  if (books === undefined) return unverified("No registered broker postings on this account and dimension.");
  if (expected === undefined) return { ...unverified("An independent closing comparison is unavailable."), registered_cents: books };
  if (!Number.isSafeInteger(expected) || !Number.isSafeInteger(books - expected)) return unverified("Balance exceeds exact EUR cents.");
  return { status: status(books === expected), registered_cents: books, expected_cents: expected, difference_cents: books - expected };
}

interface Comparison {
  annual?: { journals: readonly ProposedJournal[]; chart: Account[] };
  activity: LightyearActivity; input: ActivityInput; accounts: RebuildAccounts;
  ledger: readonly Journal[]; coverage: Coverage; movements: readonly Movement[];
  projected: ReadonlyMap<string, ProposedJournal>; provisional: boolean;
  monthly: MonthlyInput; banks: ReadonlySet<string>;
  allocation?: { issue?: string; share: { opening_as_of: string; opening_unrelated_cents: number; opening_unrelated_journal_ids: number[];
    later_unrelated_cents: number; later_unrelated_journal_ids: number[]; remaining_unrelated_cents: number;
    first_negative_as_of?: string; first_negative_unrelated_cents?: number } };
  simulated?: { holdings: Holdings; pool: HeldUsd };
  closing?: Closing;
}

/** Compare to the detached replay. Never infer costs from the very entries under review. */
export function compareClosing({ activity, input, accounts, ledger, coverage, movements, projected, provisional, simulated, closing, monthly, banks, allocation, annual }: Comparison) {
  const { from, to } = activity.period;
  const books = registeredBooks(ledger, accounts, from, to, coverage);
  const periodIds = annual ? [...books.period] : [];
  const transferCheck = transferChecks(movements, books.byId.values(), accounts, banks, coverage, books.corrected);
  const groups = new Map<string, ReturnType<typeof compareMonth>>();
  for (const group of coverage.groups) if (group.monthly || group.keys.length !== 1 || group.ids.length !== 1) {
    const result = compareMonth(group, activity, monthly);
    for (const key of group.keys) groups.set(key, result);
  }
  const counts = { matches: 0, draft: 0, open: 0, disputed: 0, grouped: 0, different: 0, unverified: 0, transfer: 0, not_required: 0 };
  type Check = { entry_check: keyof typeof counts; entry_reason?: string; monthly_check?: ReturnType<typeof compareMonth>; transfer_check?: ReturnType<typeof transferCheck> };
  const check = (movement: Movement): Check => {
    const { reference, part_of, is_cash_fund, transfer, incomeParts } = movement;
    const key = part_of ?? reference, state = coverage.of(key), proposed = projected.get("LY:" + key);
    if (transfer) {
      const transfer_check = transferCheck(movement);
      if (transfer_check.status === "matches") books.period.delete(transfer_check.journal_id);
      return { entry_check: transfer_check.status === "matches" ? "matches" : "transfer", transfer_check };
    }
    if (part_of) return { entry_check: "not_required" };
    if (state.state === "disputed") return { entry_check: "disputed" };
    if (is_cash_fund || proposed?.journal_free) return { entry_check: state.state === "booked" ? "different" : "not_required" };
    if (!proposed) return { entry_check: "unverified" };
    if (state.state !== "booked") return { entry_check: "open" };
    for (const id of state.ids) books.period.delete(id);
    if (state.ids.some(id => books.corrected.has(id)))
      return { entry_check: "different", entry_reason: "A linked correction or reversal needs review." };
    if (state.ids.some(id => books.byId.get(id)?.registered === false)) {
      for (const id of state.ids) if (books.byId.get(id)?.registered === false) books.drafts.add(id);
      return { entry_check: "draft" };
    }
    const monthly_check = groups.get(key);
    if (monthly_check) return { entry_check: monthly_check.status === "matches" ? "matches" :
      monthly_check.status === "needs_review" ? "different" : "grouped", monthly_check };
    if (state.ids.length !== 1) return { entry_check: "grouped" };
    const entry = books.byId.get(state.ids[0]!);
    if (!entry || state.by !== "tool" || baseNumber(entry.document_number ?? "") !== proposed.document_number) return { entry_check: "unverified" };
    if (entry.registered !== true || entry.operation_type !== "ENTRY" || hasCorrectionMarker(entry) ||
        entry.effective_date.slice(0, 10) !== proposed.date ||
        !isEurJournal(entry) || !balancedEuroPostings(entry.postings) ||
        !samePostings(canonicalPoolPostings(entry.postings, entry), proposed.postings)) return { entry_check: "different" };
    if (incomeParts?.tax && incomeParts.fee && accounts.tax_account === accounts.distribution_fee_account)
      return { entry_check: "unverified", entry_reason: "Withheld tax and fee share one account. Check the separate deductions." };
    return { entry_check: "matches" };
  };
  const checks = movements.map(movement => { const result = check(movement); counts[result.entry_check]++; return result; });
  const share = allocation?.share;
  const overdrawn = !!share?.first_negative_as_of;
  const adjusted = !!share && !allocation?.issue && !overdrawn;
  if (adjusted) for (const id of share.later_unrelated_journal_ids) books.period.delete(id);
  const extras = [...books.period], drafts = [...books.drafts];
  const entries = {
    status: status(!extras.length && !drafts.length && !books.invalid.length && counts.matches + counts.not_required === movements.length),
    ...counts, extra_count: extras.length, extra_journal_ids: extras.slice(0, SAMPLE),
    draft_count: drafts.length, draft_journal_ids: drafts.slice(0, SAMPLE),
    invalid_count: books.invalid.length, invalid_journal_ids: books.invalid.slice(0, SAMPLE),
  };
  const reason = provisional ? "The settlement window is still open." : "Resolve the simulated close first.";
  const ready = !provisional && simulated;
  const unavailable = unverified(ready ? (annual ? "Supply the broker close in simulate_year.closing." : "Supply the broker close in simulate_month.closing.") : reason);
  const holdings = ready && closing ? compareHoldings(ready.holdings, closing) : unavailable;
  const cash = ready && closing ? compareCash(activity, input, closing, ready.pool) : unavailable;
  // An overdrawn allocation cannot justify increasing the registered balance.
  // Compare the raw cents and keep the deficit visible even if a later purchase offsets it.
  const assets = books.assets - (adjusted ? share.remaining_unrelated_cents : 0);
  if (!Number.isSafeInteger(assets)) throw new CostBasisError("The Lightyear investment balance exceeds exact EUR cents.");
  const investment_balance = {
    accounts_id: accounts.investment_account, accounts_dimensions_id: accounts.investment_dimension_id ?? null,
    ...(share && { ...share, raw_registered_cents: books.assets, adjustment_applied: adjusted,
      ...(annual && {
        opening_unrelated_journal_count: share.opening_unrelated_journal_ids.length,
        opening_unrelated_journal_ids: share.opening_unrelated_journal_ids.slice(0, SAMPLE),
        later_unrelated_journal_count: share.later_unrelated_journal_ids.length,
        later_unrelated_journal_ids: share.later_unrelated_journal_ids.slice(0, SAMPLE),
      }) }),
    ...(allocation?.issue && !overdrawn ? unverified(allocation.issue)
      : compareBalance(assets, ready ? ready.holdings.reduce((total, h) => total + h.carrying_cents, 0) : undefined, books.invalid)),
    ...(overdrawn && { status: "needs_review" as const,
      reason: "Disposals exceeded the other holdings. Check the first negative day. The comparison uses the unadjusted registered balance." }),
  };
  const broker_balance = {
    accounts_id: accounts.broker_account, accounts_dimensions_id: accounts.broker_dimension_id ?? null,
    ...compareBalance(books.cash, ready && "eur" in cash && cash.status === "matches"
      ? cash.eur.cash_cents + cash.eur.savings_cents + ready.pool.eur_cents : undefined, books.invalid),
  };
  const financial_result = annual && (!ready ? unverified(reason)
    : books.invalid.length || allocation?.issue || overdrawn ? unverified("Resolve invalid journals or the other investment allocation first.")
    : annualResult(accounts, annual.chart, annual.journals, periodIds.filter(id => !adjusted || !share.later_unrelated_journal_ids.includes(id))
        .map(id => books.byId.get(id)!), entries.status === "matches"));
  const checksMade = { entries, holdings, cash, investment_balance, broker_balance, ...(financial_result && { financial_result }) };
  const statuses = Object.values(checksMade).map(c => c.status);
  const overall: Status = statuses.includes("needs_review") ? "needs_review" : statuses.includes("unverified") ? "unverified" : "matches";
  return { checks, corrections: books.corrections, reconciliation: { status: overall, ...checksMade } };
}
