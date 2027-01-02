import { isMonthEnd } from "../financial-period.js";
import { MAX_UNAMBIGUOUS_MONEY_CENTS } from "../money.js";
import { isStrictDate } from "../strict-date.js";
import { fundAggregate, isAdjustment, isToolEntry, isTransfer, type ClosedEntry, type ClosedLedgerContext } from "./closed-ledger.js";
import { isPosting } from "./journal-evidence.js";
import { claimOf, hasStatementPrefix, legacyNumber } from "./numbers.js";
import { CostBasisError, requireKnownMovements, validOrderAmounts } from "./cost-basis.js";
import {
  CASH_FUND_BY_CURRENCY, isCashEquivalentTicker, KNOWN_CASH_EQUIVALENT_TICKERS,
  lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow,
} from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { getStatementRowCashDelta, openingReplayRows } from "./statement-cash.js";
import { replayUsdOpening } from "./usd-pool.js";

function checked(cents: number): number {
  if (!Number.isSafeInteger(cents) || Math.abs(cents) > MAX_UNAMBIGUOUS_MONEY_CENTS)
    throw new CostBasisError("The cash comparison requires amounts and totals in exact cents.");
  return cents;
}

function exact(value: number): number {
  const cents = moneyToSafeCents(value);
  if (cents === null || cents / 100 !== value) throw new CostBasisError("Check missing or fractional cents in a cash movement.");
  return cents;
}

/** Cash funds have no effect on combined cash. A historical pair of monthly
 * aggregates needs both actual funds on both sides, in the same period. */
export function checkFundOffsets(rows: readonly AccountStatementRow[], entries: ClosedEntry[]) {
  const funds = entries.filter(fundAggregate);
  for (const entry of funds) {
    const month = entry.day.slice(0, 7), side = entry.investment > 0 ? "Buy" : "Sell";
    if (!isMonthEnd(entry.day) || !funds.some(other => other.day === entry.day && Math.sign(other.cash) !== Math.sign(entry.cash)) ||
        ![...KNOWN_CASH_EQUIVALENT_TICKERS].every(ticker => rows.some(r =>
          r.ticker === ticker && r.type === side && parseLightyearDate(r.date).startsWith(month))))
      throw new CostBasisError("Verify both month-end cash-fund entries with the original purchases and redemptions in each fund. Check journal " + entry.id + ".");
  }
}

/** Compare the exact multiset of bank transfers. A difference in settlement
 * dates requires an explicit document link, never a guess based on proximity. */
export function checkCashJournals(context: ClosedLedgerContext, entries: Iterable<ClosedEntry>,
  links: ReadonlyMap<string, ClosedEntry>, numbers: ReadonlyMap<string, string>, offsets: ReadonlySet<number>) {
  const { rows, scope, banks, coverage } = context;
  const transfers = new Map<string, number>(), incomeDays = new Set<string>();
  const linked = new Set([...links.values()].map(e => e.id));
  const sources = new Set(context.statement.filter(r => !isTransfer(r) && r.type !== "Buy" && r.type !== "Sell" &&
    parseLightyearDate(r.date) <= context.as_of && r.broker_reference).map(r => r.broker_reference));
  let transferCount = 0;
  for (const row of rows) {
    if (isTransfer(row)) {
      if (row.ccy !== "EUR") throw new CostBasisError("A closed-period review needs EUR deposits and withdrawals.");
      const day = links.get(numbers.get(row.reference) ?? "")?.day ?? parseLightyearDate(row.date);
      const key = day + "/" + exact(row.net_amount);
      transfers.set(key, (transfers.get(key) ?? 0) + 1);
      transferCount++;
    } else if (row.net_amount && row.type !== "Buy" && row.type !== "Sell") {
      incomeDays.add(parseLightyearDate(row.date));
      if (row.booked_on) incomeDays.add(row.booked_on);
    }
  }
  for (const entry of entries) {
    if (!entry.cash || entry.investment || offsets.has(entry.id)) continue;
    const { journal, day, id, document } = entry;
    const other = journal.postings.filter(p => !p.is_deleted && !isPosting(p, scope.broker_account, scope.broker_dimension_id));
    if (journal.operation_type === "TRANSACTION") {
      const [bank] = other, key = day + "/" + entry.cash, count = transfers.get(key);
      if (!count || other.length !== 1 || !bank || !banks.has(bank.accounts_id + "/" + bank.accounts_dimensions_id) ||
          (hasStatementPrefix(document) && links.get(document)?.id !== id) ||
          coverage.groups.some(g => g.ids.includes(id)) || claimOf(journal.document_number ?? "") || legacyNumber(journal.document_number ?? ""))
        throw new CostBasisError("Check both bank postings and each signed EUR transfer. For a different date, link its printed DT or WL reference and document the timing. Check journal " + id + ".");
      transfers.set(key, count - 1);
      continue;
    }
    if (linked.has(id)) continue;
    if (entry.receivable !== undefined && !rows.some(row => row.tax_amount > 0 && row.type !== "Buy" && row.type !== "Sell" && isToolEntry(context, row, entry)))
      throw new CostBasisError("Link the receipt whose withheld tax is a receivable to its original document. Check journal " + id + ".");
    // The opening retains unresolved income. It never certifies it as booked.
    const fx = other.some(p => p.accounts_id === 8500) || /valuutakurs|exchange (gain|loss)/i.test(journal.title ?? "");
    if (journal.operation_type !== "ENTRY" || isAdjustment(entry) || (!fx && !incomeDays.has(day) && !sources.has(document)))
      throw new CostBasisError("Check each broker entry against its source. Document every adjustment as an offset. Check journal " + id + ".");
  }
  if ([...transfers.values()].some(n => n !== 0))
    throw new CostBasisError("Verify every deposit and withdrawal against a registered bank transaction.");
  return transferCount;
}

/** At each USD-flat close, compare changes since the preceding such day.
 * The separate historical close checks the EUR cash and savings split. */
export function closedCashDifferences(
  rows: readonly AccountStatementRow[],
  posted: readonly { day: string; broker_cents: number }[],
): Map<string, number> {
  requireKnownMovements(rows);
  const days = new Map<string, { EUR: number; USD: number; broker: number }>();
  function on(day: string) {
    if (!isStrictDate(day)) throw new CostBasisError("Check the date of each broker movement and posting.");
    if (!days.has(day)) days.set(day, { EUR: 0, USD: 0, broker: 0 });
    return days.get(day)!;
  }
  for (const row of rows) {
    const delta = getStatementRowCashDelta(row);
    if (!delta || (row.ccy !== "EUR" && row.ccy !== "USD") || lightyearTimestampSeconds(row.date ?? "") === null)
      throw new CostBasisError("Use dated cash movements in EUR and USD only.");
    const day = on(parseLightyearDate(row.date.trim()));
    const gross = exact(row.gross_amount), net = exact(row.net_amount), fee = exact(row.fee), tax = exact(row.tax_amount);
    // A fully withheld EUR receipt has no broker cash leg. Keep it in the activity for review.
    const withheld = net === 0 && gross > 0 && row.ccy === "EUR" && ["Dividend", "Distribution", "Interest"].includes(row.type);
    if ((!withheld && (!net || Math.sign(net) !== Math.sign(gross))) || fee < 0 || tax < 0 || Math.abs(gross) !== Math.abs(net) + fee + tax ||
        (row.type !== "Conversion" && (net < 0) !== (row.type === "Withdrawal")))
      throw new CostBasisError("Check the sign, gross, net and deductions of the cash movement.");
    if ((row.type === "Buy" || row.type === "Sell") && isCashEquivalentTicker(row.ticker)) {
      if (row.ticker !== CASH_FUND_BY_CURRENCY[row.ccy] || !validOrderAmounts(row) ||
          row.price_per_share !== 1 || fee || exact(row.quantity) !== gross)
        throw new CostBasisError("Check the currency and one-to-one value of each cash fund sweep.");
      continue;
    }
    day[row.ccy] = checked(day[row.ccy] + exact(delta.amount));
  }
  for (const { day, broker_cents } of posted) {
    const totals = on(day);
    totals.broker = checked(totals.broker + checked(broker_cents));
  }
  const opening = replayUsdOpening(openingReplayRows(rows), Infinity, KNOWN_CASH_EQUIVALENT_TICKERS);
  if (!opening.ok || opening.value.usd_cents !== 0)
    throw new CostBasisError("Check for negative USD cash or savings and confirm both close at zero.");

  const differences = new Map<string, number>();
  let usd = 0, gap = 0;
  for (const day of [...days.keys()].sort()) {
    const totals = days.get(day)!;
    usd = checked(usd + totals.USD);
    gap = checked(gap + totals.EUR - totals.broker);
    if (usd === 0 && gap !== 0) {
      differences.set(day, gap);
      gap = 0;
    }
  }
  return differences;
}
