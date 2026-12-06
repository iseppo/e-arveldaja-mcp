import type { Account, Journal, Posting } from "./types/api.js";
import { roundMoney } from "./money.js";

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
 * 1. Skipped when a correction is allocated to it: a non-deleted journal
 *    (draft or registered, any date) with D liability X and C JTM account X.
 *    Corrections are allocated in date order, each to one JTM posting of the
 *    same JTM account and amount: the latest unallocated one dated on or
 *    before the correction, else the earliest unallocated one after it. So an
 *    old correction never cancels a newer JTM of the same amount.
 * 2. `matched_dividend_tax`: a registered D 89xx / C liability journal of
 *    exactly X (or several summing to X) is dated in the EMTA journal's month
 *    or the month before (each such journal backs one finding only), and that
 *    liability still has an open credit ≥ X: registered credits dated on or
 *    before the EMTA journal minus every registered debit up to dateTo, minus
 *    what earlier findings used.
 *    Only this case carries a proposed correction.
 * 3. `open_liability_only`: no such journal, but the liability's open credit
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

export interface EmtaCitAccounts {
  readonly jtmExpense: readonly number[];
  readonly citLiability: readonly number[];
}

/** JTM expense (Kulud) and dividend tax liability (Kohustused) accounts present in the chart, by number or name. */
export function resolveEmtaCitAccounts(accounts: readonly Account[]): EmtaCitAccounts {
  const pick = (type: string, ids: readonly number[], name: RegExp) => accounts
    .filter(a => a.account_type_est === type && (ids.includes(a.id) || name.test(a.name_est ?? "")))
    .map(a => a.id)
    .sort((x, y) => x - y);
  return {
    jtmExpense: pick("Kulud", [JTM_EXPENSE_ACCOUNT], JTM_EXPENSE_NAME),
    citLiability: pick("Kohustused", CIT_LIABILITY_ACCOUNTS, CIT_LIABILITY_NAME),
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
  confidence: "matched_dividend_tax" | "open_liability_only";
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
  readonly dateFrom: string;
  readonly dateTo: string;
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
  const liabilityPostings: Array<{ liability: number; date: string; signed: number }> = [];
  for (const journal of journals) {
    if (!isLive(journal) || journal.effective_date > dateTo) continue;
    for (const posting of livePostings(journal)) {
      const amount = cents(posting);
      if (!isLiability(posting.accounts_id) || amount === undefined) continue;
      liabilityPostings.push({ liability: posting.accounts_id, date: journal.effective_date, signed: posting.type === "C" ? amount : -amount });
    }
  }
  const used = new Map<number, number>();
  const openAt = (liability: number, emtaDate: string): number => liabilityPostings
    .filter(p => p.liability === liability && (p.signed < 0 || p.date <= emtaDate))
    .reduce((sum, p) => sum + p.signed, -(used.get(liability) ?? 0));

  // Rule 1: existing corrections D liability X / C JTM X.
  const corrections: Array<{ jtm: number; amount: number; date: string; id: number }> = [];
  // Rule 3: dividend tax journals D 89xx / C liability, per liability.
  const dividendTax: Array<{ id: number | null; month: string; liability: number; amount: number }> = [];
  // Each dividend tax journal backs at most one finding.
  const usedEvidence = new Set<(typeof dividendTax)[number]>();
  for (const journal of journals) {
    if (journal.is_deleted === true || journal.operation_type === "EMTA_PREPAYMENT") continue;
    const postings = livePostings(journal);
    for (const debit of postings) {
      const amount = cents(debit);
      if (debit.type !== "D" || !isLiability(debit.accounts_id) || amount === undefined) continue;
      const credit = postings.find(p => p.type === "C" && isJtm(p.accounts_id) && cents(p) === amount);
      if (credit) corrections.push({ jtm: credit.accounts_id, amount, date: journal.effective_date, id: journal.id ?? 0 });
    }
    if (!isLive(journal) || !postings.some(p => p.type === "D" && isIncomeTaxExpense(p.accounts_id))) continue;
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
  const corrected = new Set<(typeof candidates)[number]>();
  corrections.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  for (const correction of corrections) {
    const open = candidates.filter(c => !corrected.has(c) && c.posting.accounts_id === correction.jtm && c.amount === correction.amount);
    const target = open.filter(c => c.journal.effective_date <= correction.date).at(-1)
      ?? open.find(c => c.journal.effective_date > correction.date);
    if (target) corrected.add(target);
  }

  const findings: EmtaCitDoubleExpenseFinding[] = [];
  for (const candidate of candidates) {
    const { journal, posting, amount } = candidate;
    if (journal.effective_date > dateTo) break;
    if (corrected.has(candidate)) continue;
    const months = new Set([journal.effective_date.slice(0, 7), previousMonth(journal.effective_date)]);
    const evidenceFor = (liability: number): Array<(typeof dividendTax)[number]> => {
      const window = dividendTax.filter(d => d.liability === liability && months.has(d.month) && !usedEvidence.has(d));
      const single = window.find(d => d.amount === amount);
      if (single) return [single];
      return window.length > 1 && window.reduce((sum, d) => sum + d.amount, 0) === amount ? window : [];
    };
    const date = journal.effective_date;
    const liability = accounts.citLiability.find(l => openAt(l, date) >= amount && evidenceFor(l).length > 0)
      ?? accounts.citLiability.find(l => openAt(l, date) === amount);
    if (liability === undefined) continue;
    const evidence = evidenceFor(liability);
    evidence.forEach(d => usedEvidence.add(d));
    const openBefore = openAt(liability, date);
    used.set(liability, (used.get(liability) ?? 0) + amount);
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
      confidence: evidence.length > 0 ? "matched_dividend_tax" : "open_liability_only",
      ...(evidence.length > 0 && {
        proposed_correction: {
          booked: false as const,
          effective_date: journal.effective_date,
          title: `Parandus: dividendi tulumaks ${posting.accounts_id} → ${liability} (EMTA kanne ${journal.number ?? journal.id ?? journal.effective_date})`,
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
  const head = `Dividend income tax possibly expensed twice: EMTA prepayment journal ${finding.emta_journal_id ?? "?"} (${finding.emta_date}) ` +
    `debits ${finding.amount} EUR to ${finding.jtm_expense_account} while ${finding.cit_liability_account} still has ` +
    `${finding.open_liability_credit} EUR open`;
  const why = `e-arveldaja's EMTA import books every JTM payment to ${finding.jtm_expense_account} by default. Do not change the EMTA import entry itself.`;
  if (!finding.proposed_correction) {
    return `${head}, but no dividend tax journal of that amount was found. Ask the owner whether this JTM was dividend tax; ` +
      `tax on fringe benefits or non-business expenses does belong on ${finding.jtm_expense_account}. No correction is proposed. ${why}`;
  }
  return `${head}; ${finding.dividend_tax_journal_ids.length > 0 ? `the dividend tax journal ${finding.dividend_tax_journal_ids.join(", ")}` : "a dividend tax journal"} already expensed it on 89xx. ${why} ` +
    `Suggested correction for owner approval (not booked): D ${finding.cit_liability_account} / C ${finding.jtm_expense_account} ` +
    `${finding.amount} EUR on ${finding.emta_date}.`;
}
