/**
 * Equity guards for hand-made journals (create_journal).
 *
 * 1. Share capital: a journal that touches share capital (2900) or unpaid
 *    share capital (2950) is held until the caller confirms that the change
 *    mirrors a business-register change. Historical share-capital entries
 *    often look wrong when the opening-balance (INITIAL) journal is not read
 *    with them, and "correcting" them double-counts the capital.
 * 2. Dividend shape: a journal that debits retained earnings / the
 *    reporting-year result and credits an asset or liability is a
 *    distribution (or a correction against retained earnings). It is held
 *    when it would take the registered retained-earnings balance below zero:
 *    a ledger floor only, never the full ÄS §157 check, which needs the
 *    approved annual-report figures (prepare_dividend_package).
 *
 * Pure: no API access. Amounts in integer cents.
 */
import type { Account, Journal, Posting } from "./types/api.js";
import { roundMoney } from "./money.js";
import { CURRENT_YEAR_PROFIT_NAME, RETAINED_EARNINGS_NAME, SHARE_CAPITAL_NAME } from "./account-resolution.js";
import { CURRENT_YEAR_PROFIT_ACCOUNT, RETAINED_EARNINGS_ACCOUNT, SHARE_CAPITAL_ACCOUNT } from "./accounting-defaults.js";

export const UNPAID_SHARE_CAPITAL_ACCOUNT = 2950;
export const UNPAID_SHARE_CAPITAL_NAME = /^sissemaksmata (osa|aktsia)kapital/i;

const toCents = (amount: number): number => Math.round(roundMoney(amount) * 100);
const fromCents = (cents: number): number => roundMoney(cents / 100);

export type GuardPosting = Pick<Posting, "accounts_id" | "type" | "amount" | "base_amount"> & { cl_currencies_id?: string | null };

/** Share-capital and unpaid-share-capital accounts the postings touch, sorted. */
export function shareCapitalAccountsTouched<T extends Pick<GuardPosting, "accounts_id">>(postings: readonly T[], accounts: readonly Account[]): number[] {
  const byId = new Map(accounts.map(a => [a.id, a]));
  const touched = new Set<number>();
  for (const p of postings) {
    const name = byId.get(p.accounts_id)?.name_est ?? "";
    if (
      p.accounts_id === SHARE_CAPITAL_ACCOUNT || p.accounts_id === UNPAID_SHARE_CAPITAL_ACCOUNT ||
      SHARE_CAPITAL_NAME.test(name) || UNPAID_SHARE_CAPITAL_NAME.test(name)
    ) touched.add(p.accounts_id);
  }
  return [...touched].sort((a, b) => a - b);
}

export interface DividendShape {
  /** Retained-earnings / reporting-year-result accounts debited. */
  equityAccounts: number[];
  /** Assets, liabilities and (when requested) reserves credited. */
  counterAccounts: number[];
  /** Σ debits on the equity accounts, EUR. */
  amount: number;
  /**
   * Net decrease of the equity accounts by this journal (Σ D − Σ C on 2960/2970, EUR):
   * what the floor subtracts, so a transfer 2970 → 2960 in the same journal is not a payout.
   */
  netDecrease: number;
  /** True when a debit on an equity account is foreign without base_amount (no EUR value). */
  amountUnverified: boolean;
}

/**
 * A debit on retained earnings / the reporting-year result (2960/2970) with a
 * credit on an asset or liability account: a distribution, whether booked to
 * dividend payable (2650), straight to the bank or set off against an owner
 * receivable. Year-end and reserve transfers credit equity and are not matched.
 */
export function detectDividendShape(
  postings: readonly GuardPosting[],
  accounts: readonly Account[],
  journalCurrency: string | null | undefined,
  // Guard transfers into reserves at write time without calling them dividends in reports.
  reserveCredits?: ReadonlySet<number>,
): DividendShape | null {
  const byId = new Map(accounts.map(a => [a.id, a]));
  const retained = retainedEarningsAccounts(accounts);
  const equityAccounts = new Set<number>();
  const counterAccounts = new Set<number>();
  let cents = 0;
  let netCents = 0;
  let amountUnverified = false;
  for (const p of postings) {
    // Posting currency first, then the journal's (as retainedEarningsFloor and verifiedPostingEurAmount do).
    const foreign = (p.cl_currencies_id || journalCurrency || "EUR").toUpperCase() !== "EUR";
    // Economic side: a negative (storno) amount flips the posting side, so
    // C 2960 −500 / D 2650 −500 is the same payout as D 2960 500 / C 2650 500.
    const negative = (p.base_amount ?? p.amount) < 0;
    const side = negative ? (p.type === "D" ? "C" : p.type === "C" ? "D" : p.type) : p.type;
    const signed = p.base_amount ?? (foreign ? undefined : p.amount);
    const eur = signed === undefined ? undefined : Math.abs(signed);
    if (side === "D" && retained.has(p.accounts_id)) {
      equityAccounts.add(p.accounts_id);
      if (eur === undefined) amountUnverified = true;
      else {
        cents += toCents(eur);
        netCents += toCents(eur);
      }
    }
    // An unvalued credit is left out: that can only raise the decrease (conservative).
    if (side === "C" && retained.has(p.accounts_id) && eur !== undefined) netCents -= toCents(eur);
    const type = byId.get(p.accounts_id)?.account_type_est;
    if (side === "C" && (type === "Kohustused" || type === "Varad" || reserveCredits?.has(p.accounts_id))) counterAccounts.add(p.accounts_id);
  }
  if (equityAccounts.size === 0 || counterAccounts.size === 0) return null;
  return {
    equityAccounts: [...equityAccounts].sort((a, b) => a - b),
    counterAccounts: [...counterAccounts].sort((a, b) => a - b),
    amount: fromCents(cents),
    netDecrease: fromCents(netCents),
    amountUnverified,
  };
}

/**
 * Retained earnings (2960) and the reporting-year result (2970), by number and
 * name. The calculated result 9000 is left out: the RIK close D 9000 / K 2970
 * is what brings the year's profit into 2970.
 */
export function retainedEarningsAccounts(accounts: readonly Account[]): Set<number> {
  const set = new Set<number>([RETAINED_EARNINGS_ACCOUNT, CURRENT_YEAR_PROFIT_ACCOUNT]);
  for (const a of accounts) {
    const name = a.name_est ?? "";
    if (RETAINED_EARNINGS_NAME.test(name) || CURRENT_YEAR_PROFIT_NAME.test(name)) set.add(a.id);
  }
  return set;
}

export interface RetainedEarningsFloor {
  /** Registered Σ(C−D) on retained-earnings and reporting-year-result accounts up to the date, before this journal. */
  balance_before: number;
  dividend: number;
  balance_after: number;
  as_of: string;
  /** Lowest later end-of-day balance if the proposed debit would leave a shortfall. */
  later_shortfall?: { date: string; balance_after: number };
  /** Registered journals with a foreign 2960/2970 posting that has no base_amount (not counted). */
  unverified_journal_ids: number[];
}

/**
 * Registered retained-earnings + reporting-year-result balance (opening journal
 * included) up to `effectiveDate`, and what is left after the new dividend debit.
 * Profit of an unclosed year is not counted: it is not distributable yet.
 */
export function retainedEarningsFloor(
  journals: readonly Journal[],
  accounts: readonly Account[],
  effectiveDate: string,
  dividend: number,
): RetainedEarningsFloor {
  const eq = retainedEarningsAccounts(accounts);
  let cents = 0;
  const later = new Map<string, number>();
  const unverified = new Set<number>();
  for (const j of journals) {
    if (j.is_deleted || j.registered !== true) continue;
    const future = j.effective_date > effectiveDate;
    if (future && dividend <= 0) continue;
    for (const p of j.postings ?? []) {
      if (p.is_deleted || !eq.has(p.accounts_id) || (p.type !== "D" && p.type !== "C")) continue;
      const foreign = (p.cl_currencies_id || j.cl_currencies_id || "EUR").toUpperCase() !== "EUR";
      if (foreign && p.base_amount == null) {
        if (j.id != null) unverified.add(j.id);
        continue;
      }
      const amount = toCents(p.base_amount ?? p.amount);
      const change = p.type === "C" ? amount : -amount;
      if (future) later.set(j.effective_date, (later.get(j.effective_date) ?? 0) + change);
      else cents += change;
    }
  }
  const dividendCents = toCents(dividend);
  // Preserve the as-of balance. A backdated debit also reduces every later
  // balance, even if a subsequent credit restores the current ledger total.
  let running = cents - dividendCents;
  let minimum = Math.min(0, running);
  let minimumDate: string | undefined;
  for (const date of [...later.keys()].sort()) {
    running += later.get(date)!;
    if (running < minimum) {
      minimum = running;
      minimumDate = date;
    }
  }
  return {
    balance_before: fromCents(cents),
    dividend: fromCents(dividendCents),
    balance_after: fromCents(cents - dividendCents),
    as_of: effectiveDate,
    ...(minimumDate ? { later_shortfall: { date: minimumDate, balance_after: fromCents(minimum) } } : {}),
    unverified_journal_ids: [...unverified].sort((a, b) => a - b),
  };
}
