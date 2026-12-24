import type { Account, Journal, Posting } from "./types/api.js";
import { roundMoney } from "./money.js";
import { getCitRateForDate } from "./estonian-tax-rules.js";

/**
 * Read-only check for a dividend income tax that is expensed twice.
 *
 * e-arveldaja's own EMTA prepayment-account import (journals with
 * operation_type EMTA_PREPAYMENT) books every JTM line (corporate income tax)
 * as an expense on 5830 "Tulumaks ettevõtlusega mitteseotud kuludelt". When
 * the JTM is the dividend income tax, the expense is already on 8900–8999
 * (D 89xx / C dividend tax liability) from the dividend journal, so the
 * liability stays open and the tax is expensed twice. The import itself is
 * never changed: this only reports the case and a correction journal
 * (D liability / C 5830) for the owner to approve. Nothing is booked here.
 *
 * Matching rules, per D posting of amount X on the JTM expense account in a
 * registered EMTA_PREPAYMENT journal dated up to dateTo (in date/id order;
 * only those dated in [dateFrom, dateTo] are reported, earlier ones still
 * consume corrections, evidence and open credit):
 * 1. No new proposal when a correction is allocated to it: a non-deleted journal
 *    (draft or registered, any date) with D liability X and C JTM account X.
 *    Each credit can pair with one debit only, even inside a grouped journal.
 *    Drafts remain visible as pending registration.
 *    Corrections are allocated in date order, each to one JTM posting of the
 *    same JTM account and amount: the latest unallocated one dated on or
 *    before the correction, else the earliest unallocated one after it. So an
 *    old correction never cancels a newer JTM of the same amount.
 * Evidence:
 * - accrual: a registered D 89xx / C liability journal of exactly X (or
 *   several summing to X) dated in the EMTA journal's month or the month
 *   before;
 * - payout: the JTM EMTA charges on the 10th is the tax on the dividends PAID
 *   in the previous month (TuMS § 54), so registered non-EMTA journals dated
 *   in the calendar month before the EMTA journal with a debit on a dividend
 *   payable account whose CIT (net × the rate of the payout date) equals X
 *   within 1 cent: all of that month's unused payouts together, else one.
 * Each accrual and each payout backs one finding only. Open credit = the
 * liability's registered credits dated on or before the EMTA journal minus
 * every registered debit up to dateTo, minus what earlier findings used. A
 * correction debit allocated to an EMTA line counts only from that line on
 * (as used), so a later line's correction never settles an earlier line.
 * 2. `matched_dividend_tax`: payout evidence and an open credit ≥ X. Only
 *    this case carries a proposed correction.
 *    The liability must be unambiguous: the one with the accrual evidence, or
 *    the only one whose open credit covers X.
 * 2b. `liability_ambiguous`: payout evidence, no accrual evidence, and more
 *    than one liability covers X; or payout evidence on a liability an earlier
 *    ambiguous finding may have drawn on. An ambiguous finding consumes no
 *    open credit, its accounts stay unresolved. A warning only, naming the
 *    accounts.
 * 2a. `accrual_without_payout`: accrual evidence, no payout, open credit ≥ X.
 *    A warning only: an amount coincidence must not get a correction.
 * 3. `open_liability_only`: no evidence at all, but the liability's open credit
 *    equals X exactly (for example an opening balance carried the tax). A
 *    warning for the owner to check, with no proposed correction: a legitimate
 *    5830 JTM (fringe benefits, non-business expenses) must not get one just
 *    because an unrelated dividend tax is still open.
 * No open credit, a smaller one, or an unmatched different one → no finding.
 */

/** e-arveldaja standard chart: Tulumaks ettevõtlusega mitteseotud kuludelt. */
const JTM_EXPENSE_ACCOUNT = 5830;
/** Standard chart: 2655 Dividenditulumaksu viitvõlg, 2656 Dividenditulumaksu võlg. */
const CIT_LIABILITY_ACCOUNTS = [2655, 2656];
const JTM_EXPENSE_NAME = /ettevõtlusega mitteseotud kuludelt/i;
const CIT_LIABILITY_NAME = /^dividenditulumaksu (?:viit)?v[õo]lg$/i;
/** Standard chart: 2650 Dividendivõlad (the pattern of resolveDividendPayableAccount). */
const DIVIDEND_PAYABLE_ACCOUNT = 2650;
const DIVIDEND_PAYABLE_NAME = /^dividendiv[õo]lad$/i;

export interface EmtaCitAccounts {
  readonly jtmExpense: readonly number[];
  readonly citLiability: readonly number[];
  readonly dividendPayable: readonly number[];
}

/** JTM expense (Kulud), dividend tax liability and dividend payable (Kohustused) accounts present in the chart, by number or name. */
export function resolveEmtaCitAccounts(accounts: readonly Account[]): EmtaCitAccounts {
  const pick = (type: string, ids: readonly number[], name: RegExp) => accounts
    .filter(a => a.account_type_est === type && (ids.includes(a.id) || name.test(a.name_est ?? "")))
    .map(a => a.id)
    .sort((x, y) => x - y);
  return {
    jtmExpense: pick("Kulud", [JTM_EXPENSE_ACCOUNT], JTM_EXPENSE_NAME),
    citLiability: pick("Kohustused", CIT_LIABILITY_ACCOUNTS, CIT_LIABILITY_NAME),
    dividendPayable: pick("Kohustused", [DIVIDEND_PAYABLE_ACCOUNT], DIVIDEND_PAYABLE_NAME),
  };
}

export interface EmtaCitDoubleExpenseFinding {
  emta_journal_id: number | null;
  emta_date: string;
  amount: number;
  jtm_expense_account: number;
  cit_liability_account: number;
  /** Open credit on the liability for this finding (credits up to the EMTA date, debits up to the check date). */
  open_liability_credit: number;
  dividend_tax_journal_ids: number[];
  /** Dividend payouts of the month before the EMTA journal whose CIT equals the JTM. */
  dividend_payout_journal_ids: number[];
  confidence: "matched_dividend_tax" | "accrual_without_payout" | "liability_ambiguous" | "open_liability_only" | "correction_pending_registration" | "correction_outside_period";
  outside_correction?: { id: number | null; date: string };
  correction_draft_id?: number | null;
  /** liability_ambiguous only: every dividend tax liability account open enough to hold this tax. */
  ambiguous_liability_accounts?: number[];
  /** Suggested journal only (never booked); present only for matched_dividend_tax. */
  proposed_correction?: {
    booked: false;
    effective_date: string;
    title: string;
    postings: Array<{ accounts_id: number; type: "D" | "C"; amount: number }>;
  };
}

export interface EmtaCitDoubleExpenseInput {
  readonly journals: readonly Journal[];
  readonly accounts: EmtaCitAccounts;
  /** Chart-proven expense roles, when available instead of the standard range. */
  readonly incomeTaxExpenses?: ReadonlySet<number>;
  readonly dateFrom: string;
  readonly dateTo: string;
  /** A closed financial year must reflect the correction within that year. */
  readonly checkCorrectionPeriod?: boolean;
}

const cents = (posting: Posting): number | undefined => {
  const value = posting.base_amount ?? posting.amount;
  return Number.isFinite(value) ? Math.round(value * 100) : undefined;
};
const livePostings = (journal: Journal): Posting[] => (journal.postings ?? []).filter(p => !p.is_deleted);
const isLive = (journal: Journal): boolean => journal.registered === true && journal.is_deleted !== true;
const isIncomeTaxExpense = (accountId: number): boolean => accountId >= 8900 && accountId <= 8999;

function previousMonth(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}

export function detectEmtaCitDoubleExpense(input: EmtaCitDoubleExpenseInput): EmtaCitDoubleExpenseFinding[] {
  const { journals, accounts, dateFrom, dateTo } = input;
  if (accounts.jtmExpense.length === 0 || accounts.citLiability.length === 0) return [];
  const isJtm = (id: number) => accounts.jtmExpense.includes(id);
  const isLiability = (id: number) => accounts.citLiability.includes(id);

  // Open credit (cents) for a finding: credits dated on or before the EMTA
  // journal, minus every debit up to dateTo, minus what earlier findings used.
  // A tax that arose after the EMTA payment can never make it look unpaid.
  // A correction debit allocated to an EMTA line is not a general debit: it
  // counts as used only from that line on, so a later line's correction never
  // settles an earlier line's liability.
  const liabilityPostings: Array<{ posting: Posting; liability: number; date: string; signed: number }> = [];
  for (const journal of journals) {
    if (!isLive(journal) || journal.effective_date > dateTo) continue;
    for (const posting of livePostings(journal)) {
      const amount = cents(posting);
      if (!isLiability(posting.accounts_id) || amount === undefined) continue;
      liabilityPostings.push({ posting, liability: posting.accounts_id, date: journal.effective_date, signed: posting.type === "C" ? amount : -amount });
    }
  }
  const allocatedDebits = new Set<Posting>();
  const used = new Map<number, number>();
  const openAt = (liability: number, emtaDate: string): number => liabilityPostings
    .filter(p => p.liability === liability && !allocatedDebits.has(p.posting) && (p.signed < 0 || p.date <= emtaDate))
    .reduce((sum, p) => sum + p.signed, -(used.get(liability) ?? 0));

  // Rule 1: existing corrections D liability X / C JTM X.
  const corrections: Array<{ jtm: number; amount: number; date: string; id: number; debit: Posting; registered: boolean }> = [];
  // Rule 3: dividend tax journals D 89xx / C liability, per liability.
  const dividendTax: Array<{ id: number | null; month: string; liability: number; amount: number }> = [];
  // Each dividend tax journal backs at most one finding.
  const usedEvidence = new Set<(typeof dividendTax)[number]>();
  // Payouts: debits on a dividend payable account, net cents per journal; each backs one finding.
  const payouts: Array<{ id: number | null; date: string; net: number }> = [];
  const usedPayouts = new Set<(typeof payouts)[number]>();
  for (const journal of journals) {
    if (journal.is_deleted === true || journal.operation_type === "EMTA_PREPAYMENT") continue;
    const postings = livePostings(journal);
    const credits = new Map<number, Posting[]>();
    for (const credit of postings) {
      if (credit.type !== "C" || !isJtm(credit.accounts_id)) continue;
      const amount = cents(credit);
      if (amount === undefined || amount <= 0) continue;
      const group = credits.get(amount) ?? [];
      group.push(credit);
      credits.set(amount, group);
    }
    for (const [amount, group] of credits) {
      const debits = postings.filter(p => p.type === "D" && isLiability(p.accounts_id) && cents(p) === amount);
      // When the sides differ in count, never choose which of several
      // distinct accounts to settle based on the API's posting order.
      if (debits.length !== group.length) {
        const surplus = debits.length > group.length ? debits : group;
        if (surplus.some(p => p.accounts_id !== surplus[0]!.accounts_id)) continue;
      }
      for (const debit of debits) {
        const credit = group.pop();
        if (!credit) break;
        corrections.push({ jtm: credit.accounts_id, amount, date: journal.effective_date, id: journal.id ?? 0, debit, registered: journal.registered === true });
      }
    }
    if (isLive(journal)) {
      const net = postings
        .filter(p => p.type === "D" && accounts.dividendPayable.includes(p.accounts_id))
        .map(cents);
      if (net.length > 0 && net.every(n => n !== undefined)) {
        payouts.push({ id: journal.id ?? null, date: journal.effective_date, net: net.reduce<number>((sum, n) => sum + n!, 0) });
      }
    }
    if (!isLive(journal) || !postings.some(p => p.type === "D" &&
      (input.incomeTaxExpenses?.has(p.accounts_id) ?? isIncomeTaxExpense(p.accounts_id)))) continue;
    for (const credit of postings) {
      const amount = cents(credit);
      if (credit.type !== "C" || !isLiability(credit.accounts_id) || amount === undefined) continue;
      dividendTax.push({ id: journal.id ?? null, month: journal.effective_date.slice(0, 7), liability: credit.accounts_id, amount });
    }
  }

  // Every registered JTM debit on an EMTA journal, any date, in date/id order.
  const candidates = journals
    .filter(j => isLive(j) && j.operation_type === "EMTA_PREPAYMENT")
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || (a.id ?? 0) - (b.id ?? 0))
    .flatMap(journal => livePostings(journal).flatMap(posting => {
      const amount = cents(posting);
      return posting.type === "D" && isJtm(posting.accounts_id) && amount !== undefined && amount > 0
        ? [{ journal, posting, amount }]
        : [];
    }));
  const corrected = new Map<(typeof candidates)[number], (typeof corrections)[number]>();
  corrections.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  for (const correction of corrections) {
    const open = candidates.filter(c => !corrected.has(c) && c.posting.accounts_id === correction.jtm && c.amount === correction.amount);
    const target = open.filter(c => c.journal.effective_date <= correction.date).at(-1)
      ?? open.find(c => c.journal.effective_date > correction.date);
    if (target) corrected.set(target, correction);
  }
  const counted = new Set(liabilityPostings.map(p => p.posting));
  for (const correction of corrected.values()) {
    if (counted.has(correction.debit)) allocatedDebits.add(correction.debit);
  }

  // Liabilities an ambiguous finding may have drawn on: its amount is not
  // consumed from a guessed account, so their open credit stays unresolved and
  // every later finding on one of them is ambiguous too.
  const unresolved = new Set<number>();
  const findings: EmtaCitDoubleExpenseFinding[] = [];
  for (const candidate of candidates) {
    const { journal, posting, amount } = candidate;
    if (journal.effective_date > dateTo) break;
    const months = new Set([journal.effective_date.slice(0, 7), previousMonth(journal.effective_date)]);
    const evidenceFor = (liability: number): Array<(typeof dividendTax)[number]> => {
      const window = dividendTax.filter(d => d.liability === liability && months.has(d.month) && !usedEvidence.has(d));
      const single = window.find(d => d.amount === amount);
      if (single) return [single];
      return window.length > 1 && window.reduce((sum, d) => sum + d.amount, 0) === amount ? window : [];
    };
    const date = journal.effective_date;
    const payoutMonth = previousMonth(date);
    const taxMatches = (group: ReadonlyArray<(typeof payouts)[number]>): boolean => {
      if (group.length === 0) return false;
      const rates = group.map(p => getCitRateForDate(p.date));
      const sumEach = group.reduce((sum, p, i) => sum + Math.round(p.net * rates[i]!.num / rates[i]!.den), 0);
      const sameRate = rates.every(r => r.num === rates[0]!.num && r.den === rates[0]!.den);
      const ofSum = Math.round(group.reduce((sum, p) => sum + p.net, 0) * rates[0]!.num / rates[0]!.den);
      return Math.abs(amount - sumEach) <= 1 || (sameRate && Math.abs(amount - ofSum) <= 1);
    };
    const monthPayouts = payouts.filter(p => p.date.startsWith(`${payoutMonth}-`) && !usedPayouts.has(p));
    const single = monthPayouts.find(p => taxMatches([p]));
    const payoutEvidence = taxMatches(monthPayouts) ? monthPayouts : single ? [single] : [];
    const correction = corrected.get(candidate);
    if (correction) {
      const outside = input.checkCorrectionPeriod && correction.registered &&
        (correction.date < dateFrom || correction.date > dateTo);
      if ((!correction.registered || outside) && date >= dateFrom) {
        findings.push({
          ...(outside ? {
            confidence: "correction_outside_period" as const,
            outside_correction: { id: correction.id || null, date: correction.date },
          } : {
            confidence: "correction_pending_registration" as const,
            correction_draft_id: correction.id || null,
          }),
          emta_journal_id: journal.id ?? null,
          emta_date: date,
          amount: roundMoney(amount / 100),
          jtm_expense_account: posting.accounts_id,
          cit_liability_account: correction.debit.accounts_id,
          open_liability_credit: roundMoney(openAt(correction.debit.accounts_id, date) / 100),
          dividend_tax_journal_ids: [],
          dividend_payout_journal_ids: [],
        });
      }
      // Its own correction settles its own amount, from this line on, and keeps the
      // payout that backs it, so a later JTM cannot reuse that payout (Astra full2 B).
      // When no payout matches it exactly, which ones back it is unknown: the whole
      // month's payouts are kept from later corrections (no proposal on their evidence).
      if (allocatedDebits.has(correction.debit)) {
        used.set(correction.debit.accounts_id, (used.get(correction.debit.accounts_id) ?? 0) + correction.amount);
      }
      (payoutEvidence.length > 0 ? payoutEvidence : monthPayouts).forEach(p => usedPayouts.add(p));
      continue;
    }
    // A payout alone does not say which liability the tax was accrued on:
    // with several open enough, no correction is proposed.
    const coveringLiabilities = accounts.citLiability.filter(l => openAt(l, date) >= amount);
    const accrued = accounts.citLiability.find(l => openAt(l, date) >= amount && evidenceFor(l).length > 0);
    const splitBetween = accrued === undefined && payoutEvidence.length > 0 && coveringLiabilities.length > 1;
    const liability = accrued
      ?? (splitBetween ? accounts.citLiability.find(l => openAt(l, date) === amount) ?? coveringLiabilities[0] : undefined)
      ?? (payoutEvidence.length > 0 ? coveringLiabilities[0] : undefined)
      ?? accounts.citLiability.find(l => openAt(l, date) === amount);
    if (liability === undefined) continue;
    const ambiguous = splitBetween || (payoutEvidence.length > 0 && unresolved.has(liability));
    const ambiguousAccounts = [...new Set([...coveringLiabilities, ...(ambiguous ? unresolved : [])])].sort((x, y) => x - y);
    const evidence = evidenceFor(liability);
    evidence.forEach(d => usedEvidence.add(d));
    const matched = !ambiguous && payoutEvidence.length > 0 && openAt(liability, date) >= amount;
    if (matched || ambiguous) payoutEvidence.forEach(p => usedPayouts.add(p));
    const openBefore = openAt(liability, date);
    if (ambiguous) ambiguousAccounts.forEach(l => unresolved.add(l));
    else used.set(liability, (used.get(liability) ?? 0) + amount);
    if (journal.effective_date < dateFrom) continue;
    const euros = roundMoney(amount / 100);
    findings.push({
      emta_journal_id: journal.id ?? null,
      emta_date: journal.effective_date,
      amount: euros,
      jtm_expense_account: posting.accounts_id,
      cit_liability_account: liability,
      open_liability_credit: roundMoney(openBefore / 100),
      dividend_tax_journal_ids: evidence.flatMap(d => d.id === null ? [] : [d.id]),
      dividend_payout_journal_ids: matched || ambiguous ? payoutEvidence.flatMap(p => p.id === null ? [] : [p.id]) : [],
      confidence: matched ? "matched_dividend_tax" : ambiguous ? "liability_ambiguous"
        : evidence.length > 0 ? "accrual_without_payout" : "open_liability_only",
      ...(ambiguous && { ambiguous_liability_accounts: ambiguousAccounts }),
      ...(matched && {
        proposed_correction: {
          booked: false as const,
          effective_date: journal.effective_date,
          title: `Parandus: dividendi tulumaks ${posting.accounts_id} → ${liability} (EMTA kanne ${Number.isSafeInteger(journal.number) ? journal.number : journal.id ?? journal.effective_date})`,
          postings: [
            { accounts_id: liability, type: "D" as const, amount: euros },
            { accounts_id: posting.accounts_id, type: "C" as const, amount: euros },
          ],
        },
      }),
    });
  }
  return findings;
}

/** One-line warning per finding, shared by the month-end, year-end and dividend tools. */
export function emtaCitDoubleExpenseWarning(finding: EmtaCitDoubleExpenseFinding): string {
  if (finding.outside_correction) {
    return `EMTA journal ${finding.emta_journal_id ?? "?"} has a correction in journal ${finding.outside_correction.id ?? "?"} dated ${finding.outside_correction.date}, outside the financial year. Review the dates with the accountant before closing. Do not book a second correction.`;
  }
  if (finding.confidence === "correction_pending_registration") {
    return `EMTA journal ${finding.emta_journal_id ?? "?"} has an unregistered correction draft ${finding.correction_draft_id ?? "?"}. Review the existing draft before closing. Do not book a second correction.`;
  }
  const head = `Dividend income tax possibly expensed twice: EMTA prepayment journal ${finding.emta_journal_id ?? "?"} (${finding.emta_date}) ` +
    `debits ${finding.amount} EUR to ${finding.jtm_expense_account} while ${finding.cit_liability_account} still has ` +
    `${finding.open_liability_credit} EUR open`;
  const why = `e-arveldaja's EMTA import books every JTM payment to ${finding.jtm_expense_account} by default. Do not change the EMTA import entry itself.`;
  if (finding.confidence === "accrual_without_payout") {
    const ids = finding.dividend_tax_journal_ids.length > 0 ? ` ${finding.dividend_tax_journal_ids.join(", ")}` : "";
    return `${head}; a dividend tax journal${ids} of that amount exists, but no dividend payout was booked on the dividend payable account in ` +
      `${previousMonth(finding.emta_date)}. Ask the owner whether this JTM was the dividend tax (TSD annex 7); no correction is proposed. ${why}`;
  }
  if (finding.confidence === "liability_ambiguous") {
    const payouts = finding.dividend_payout_journal_ids.length > 0 ? ` ${finding.dividend_payout_journal_ids.join(", ")}` : "";
    return `${head}; it is the tax on the dividend payout journal${payouts} of ${previousMonth(finding.emta_date)}, but the open dividend tax could be on ` +
      `${(finding.ambiguous_liability_accounts ?? []).join(" or ")}. Ask the owner which account the dividend tax was accrued on; no correction is proposed. ${why}`;
  }
  if (!finding.proposed_correction) {
    return `${head}, but no dividend tax journal of that amount was found. Ask the owner whether this JTM was dividend tax; ` +
      `tax on fringe benefits or non-business expenses does belong on ${finding.jtm_expense_account}. No correction is proposed. ${why}`;
  }
  if (finding.dividend_tax_journal_ids.length > 0) {
    return `${head}; the dividend tax journal ${finding.dividend_tax_journal_ids.join(", ")} already expensed it on 89xx. ${why} ` +
      `Suggested correction for owner approval (not booked): D ${finding.cit_liability_account} / C ${finding.jtm_expense_account} ` +
      `${finding.amount} EUR on ${finding.emta_date}.`;
  }
  // No 89xx expense journal was found (Astra T4): only the payout and the open liability are established.
  const payouts = finding.dividend_payout_journal_ids.length > 0
    ? ` it matches the tax on the dividend payout journal ${finding.dividend_payout_journal_ids.join(", ")} of ${previousMonth(finding.emta_date)}, but`
    : "";
  return `${head};${payouts} no journal expensing this dividend tax on 89xx was found. ${why} ` +
    `Before approving anything, find the journal that credited ${finding.cit_liability_account}: only when it debited the income-tax expense (89xx) ` +
    `and the owner confirms this JTM was that dividend tax is D ${finding.cit_liability_account} / C ${finding.jtm_expense_account} ` +
    `${finding.amount} EUR on ${finding.emta_date} the correction (not booked). If the accrual debited equity or another account, ` +
    `that accrual is what needs the owner's review; this correction would remove the only tax expense.`;
}
