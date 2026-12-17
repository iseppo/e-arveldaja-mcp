import type { Account, Journal, Transaction } from "../types/api.js";
import { findAccountByName } from "../account-resolution.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { isProjectTransaction } from "../transaction-status.js";

/** Advisory route code (not a hold: nothing is held). */
export const PAYROLL_REMAINDER_ROUTE_CODE = "payroll_payment_link_in_e_arveldaja" as const;

/** Standard-chart payroll liability "Võlad töövõtjatele". */
export const PAYROLL_LIABILITY_ACCOUNT = 2610;
const PAYROLL_LIABILITY_NAME = /^võlad töövõtjatele$/i;
/** Payroll words in a bank row's text (Estonian and English). */
const PAYROLL_TEXT = /(?:^|[^\p{L}\p{N}])(?:palk|palga\p{L}*|töötasu\p{L}*|salary|salaries|wages?|payroll)(?=$|[^\p{L}\p{N}])/iu;

/**
 * Guidance for an unconfirmed outgoing bank row that pays an open payroll liability (owner run
 * 2026-12-17, A-S3; corrected 2026-12-17, live): booking a salary payment straight to the payroll
 * liability (a journal D 2610 / C bank, or a bank row confirmed to 2610) leaves e-arveldaja's payroll
 * calculation "tasumata" and the withheld income tax on 2521 instead of 2520, which breaks the TSD. The
 * payment must be linked to the payroll calculation in e-arveldaja, which the public API cannot do.
 * Advisory only: nothing is held or written.
 */
export interface PayrollRemainderRoute {
  code: typeof PAYROLL_REMAINDER_ROUTE_CODE;
  account_number: string;
  /** Registered open credit balance of the payroll liability account up to the row's date (EUR). */
  open_balance_eur: number;
  /** Why the row was linked to the payroll liability. */
  basis: "amount_equals_open_balance" | "amount_equals_client_open_balance" | "payroll_text";
  /** One sentence for the owner, in Estonian. */
  owner_sentence_et: string;
  /** What the agent does and does not do, in English. */
  next_action: string;
}

/** The salary-payment guidance, shared by the payroll hint and the 409 refusal for the payroll liability account. */
export function payrollPaymentGuidance(accountNumber: string): { owner_sentence_et: string; next_action: string } {
  return {
    owner_sentence_et: "See on palgamakse: ära kirjenda seda otse kontole " + accountNumber + ". Seo makse e-arveldajas palgaarvestusega " +
      "(Personal → Väljamaksete arvestus, ava arvestus; seotud makse on plokis „Tasumised”) või, kui raha läks muud teed (nt Wise'i raha aruandvale isikule), " +
      "vajuta arvestusel „Tühista väljamakse kanded”, märgi arvestus valikuga „Märgi makstuks” koos maksva konto ja kuupäevaga ning kinnita uuesti. " +
      "Otse kontole " + accountNumber + " kirjendamisel jääb arvestus „tasumata” ja tulumaks kontole 2521, mitte 2520, ja TSD läheb valeks.",
    next_action: `This row may be a salary payment (payroll liability account ${accountNumber}). Do not book it straight to ${accountNumber}: ` +
      `neither a journal D ${accountNumber} / C bank nor confirming the bank row to ${accountNumber}, and do not delete the row. ` +
      `That leaves e-arveldaja's payroll calculation unpaid ("tasumata") and keeps the withheld income tax on 2521 (viitvõlg) instead of 2520, which breaks the TSD. ` +
      "The public API has no payroll endpoints, so the MCP cannot do this itself: ask the owner to link the bank payment to the payroll calculation in e-arveldaja " +
      "(menu Personal → Väljamaksete arvestus, open the calculation; a linked payment appears under „Tasumised”), or, when the money went through another route (e.g. Wise money booked to 1360 aruandev isik), " +
      "to press „Tühista väljamakse kanded” on the calculation, tick \"Märgi makstuks\" with the paying account and date, and re-confirm. " +
      "This is a hint only: nothing is held or written, and the row stays unconfirmed until the owner has done this.",
  };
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
 * Payroll guidance keyed by transaction id. A row qualifies when it is a PROJECT row whose direction is not
 * incoming, the payroll liability account has an open registered credit balance at the row's date that
 * covers the row's EUR amount, and either the amount equals that open balance (account-wide or of the
 * row's client on the journals) or the row's text names payroll. A posting without a verified EUR amount
 * makes the balance unknown: no guidance is offered then.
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
    routes.set(tx.id!, { code: PAYROLL_REMAINDER_ROUTE_CODE, account_number: String(account), open_balance_eur: open / 100, basis, ...payrollPaymentGuidance(String(account)) });
  }
  return routes;
}
