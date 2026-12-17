import type { Account, Journal, Transaction } from "../types/api.js";
import { findAccountByName } from "../account-resolution.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { isProjectTransaction } from "../transaction-status.js";
import { bankRowJournalRoute, type BankRowJournalRecipe } from "./account-binding-refusal.js";

/** Advisory route code (not a hold: nothing is held). */
export const PAYROLL_REMAINDER_ROUTE_CODE = "payroll_remainder_journal_route" as const;

/** Standard-chart payroll liability "Võlad töövõtjatele". */
const PAYROLL_LIABILITY_ACCOUNT = 2610;
const PAYROLL_LIABILITY_NAME = /^võlad töövõtjatele$/i;
/** Payroll words in a bank row's text (Estonian and English). */
const PAYROLL_TEXT = /(?:^|[^\p{L}\p{N}])(?:palk|palga\p{L}*|töötasu\p{L}*|salary|salaries|wages?|payroll)(?=$|[^\p{L}\p{N}])/iu;

/**
 * Up-front journal route for an unconfirmed outgoing bank row that pays an open payroll liability
 * (owner run 2026-12-17, A-S3): confirm_transaction cannot link a bank row to a salary payment, and
 * e-arveldaja's payroll refuses a payout dated outside its declaration period, so the MCP route is
 * a journal D <payroll liability> / C bank labelled with the row's bank reference, then the row's
 * deletion. Advisory only: nothing is held or written.
 */
export interface PayrollRemainderRoute {
  code: typeof PAYROLL_REMAINDER_ROUTE_CODE;
  account_number: string;
  /** Registered open credit balance of the payroll liability account up to the row's date (EUR). */
  open_balance_eur: number;
  /** Why the row was linked to the payroll liability. */
  basis: "amount_equals_open_balance" | "amount_equals_client_open_balance" | "payroll_text";
  journal_recipe: BankRowJournalRecipe;
  next_action: string;
}

function cents(value: number): number {
  return Math.round(value * 100);
}

/** The row's EUR amount in cents: `amount` for EUR, a finite `base_amount` otherwise. */
function rowEurCents(tx: Transaction): number | undefined {
  const currency = (tx.cl_currencies_id ?? "EUR").toUpperCase();
  const value = currency === "EUR" ? tx.amount : tx.base_amount;
  return typeof value === "number" && Number.isFinite(value) && value !== 0 ? Math.abs(cents(value)) : undefined;
}

/** The payroll liability account of the chart: by name, else the standard 2610 when valid. */
export function payrollLiabilityAccount(accounts: readonly Account[]): number | undefined {
  const byName = findAccountByName([...accounts], PAYROLL_LIABILITY_NAME);
  if (byName !== undefined) return byName;
  return accounts.some(a => a.id === PAYROLL_LIABILITY_ACCOUNT && a.is_valid !== false) ? PAYROLL_LIABILITY_ACCOUNT : undefined;
}

interface LiabilityMovement { date: string; clientId: number | null; creditCents: number }

/**
 * Journal routes keyed by transaction id. A row qualifies when it is a PROJECT row whose direction is not
 * incoming, the payroll liability account has an open registered credit balance at the row's date that
 * covers the row's EUR amount, and either the amount equals that open balance (account-wide or of the
 * row's client on the journals) or the row's text names payroll. A posting without a verified EUR amount
 * makes the balance unknown: no route is offered then.
 */
export function payrollRemainderRoutes(input: {
  transactions: readonly Transaction[];
  journals: readonly Journal[];
  accounts: readonly Account[];
}): Map<number, PayrollRemainderRoute> {
  const routes = new Map<number, PayrollRemainderRoute>();
  const candidates = input.transactions.filter(tx => typeof tx.id === "number" && isProjectTransaction(tx)
    && bankTransactionDirection(tx) !== "incoming" && rowEurCents(tx) !== undefined);
  if (candidates.length === 0) return routes;
  const account = payrollLiabilityAccount(input.accounts);
  if (account === undefined) return routes;

  const movements: LiabilityMovement[] = [];
  for (const journal of input.journals) {
    if (journal.is_deleted || journal.registered !== true) continue;
    let creditCents = 0;
    for (const posting of journal.postings ?? []) {
      if (posting.is_deleted || posting.accounts_id !== account) continue;
      let eur: number;
      try {
        eur = verifiedPostingEurAmount(posting, journal);
      } catch {
        return routes;
      }
      creditCents += (posting.type === "C" ? 1 : posting.type === "D" ? -1 : NaN) * cents(Math.abs(eur));
    }
    if (Number.isNaN(creditCents)) return routes;
    if (creditCents !== 0) movements.push({ date: journal.effective_date, clientId: journal.clients_id ?? null, creditCents });
  }
  if (movements.length === 0) return routes;

  for (const tx of candidates) {
    const amount = rowEurCents(tx)!;
    const upToDate = movements.filter(m => m.date <= tx.date);
    const open = upToDate.reduce((sum, m) => sum + m.creditCents, 0);
    if (open <= 0 || amount > open) continue;
    const clientOpen = tx.clients_id != null
      ? upToDate.filter(m => m.clientId === tx.clients_id).reduce((sum, m) => sum + m.creditCents, 0)
      : undefined;
    const basis: PayrollRemainderRoute["basis"] | undefined = amount === open
      ? "amount_equals_open_balance"
      : clientOpen === amount
        ? "amount_equals_client_open_balance"
        : PAYROLL_TEXT.test(tx.description ?? "") ? "payroll_text" : undefined;
    if (basis === undefined) continue;
    const accountNumber = String(account);
    const openEur = open / 100;
    const route = bankRowJournalRoute(tx, accountNumber,
      `This row may pay the open payroll liability on account ${accountNumber} (open ${openEur.toFixed(2)} EUR up to ${tx.date}). ` +
      "confirm_transaction cannot link a bank row to a salary payment, and e-arveldaja's payroll does not accept a payout dated " +
      "outside its declaration period (e.g. a remainder of an earlier month's salary), so the MCP route, after the owner confirms " +
      "that the row is salary, is a journal: ");
    if (route) routes.set(tx.id!, { code: PAYROLL_REMAINDER_ROUTE_CODE, account_number: accountNumber, open_balance_eur: openEur, basis, ...route });
  }
  return routes;
}
