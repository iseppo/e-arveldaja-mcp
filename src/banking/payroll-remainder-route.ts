import type { Account, Journal, Transaction } from "../types/api.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { isProjectTransaction } from "../transaction-status.js";
import { resolvePayrollLiability, salaryPaymentEvidence, STANDARD_PAYROLL_LIABILITY_ACCOUNT } from "./salary-payment.js";

/** Advisory route code (not a hold: nothing is held). */
export const PAYROLL_REMAINDER_ROUTE_CODE = "payroll_payment_link_in_e_arveldaja" as const;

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
  /**
   * Registered open credit balance of the payroll liability account up to the row's date (EUR). Absent when the
   * balance is unknown (no single resolved liability, or a posting without a verified EUR amount): explicit salary
   * evidence still gets the route then (astra r2), an amount basis never does.
   */
  open_balance_eur?: number;
  /**
   * Why the row was linked to the payroll liability. `payroll_text`: explicit salary evidence (the owner's
   * Wise "salary" answer, or payroll wording in the description or a reference), definite guidance. The
   * amount bases are a coincidence only: conditional guidance (check the payee first), never "Märgi makstuks".
   */
  basis: "amount_equals_open_balance" | "amount_equals_client_open_balance" | "payroll_text";
  /** Owner guidance, in Estonian. */
  owner_sentence_et: string;
  /** What the agent does and does not do, in English. */
  next_action: string;
}

/**
 * The third payroll route (owner run 2026-12-20, live): a payment in another month than the payout (e.g. a 0.01 €
 * remainder of November's salary paid in December). e-arveldaja does not link a December bank payment to a November
 * payout, so the owner adds a manual payment from 1360 (aruandev isik) on the payout, dated in the payout month, and
 * the bank row is then confirmed to 1360 with the reporting person's dimension (the MCP can do that confirm).
 */
export const PAYROLL_OTHER_MONTH_ROUTE_ET =
  "Kui makse on teises kuus kui väljamakse (nt novembri palga jääk makstud detsembris), ei saa e-arveldaja pangamakset väljamaksega siduda: " +
  "ava Personal → Väljamaksete arvestus → see väljamakse → „Lisa käsitsi”, lisa makse sama summaga kontolt 1360 (aruandev isik), kuupäevaga väljamakse kuus " +
  "(nt kuu viimane päev), ja seo see väljamaksega; seejärel kinnita pangarida kontole 1360 aruandva isiku dimensiooniga.";

export const PAYROLL_OTHER_MONTH_ROUTE_EN =
  "When the payment falls in another month than the payout (e.g. a remainder of November's salary paid in December), e-arveldaja will not link the bank payment " +
  "to that payout: the owner opens Personnel → Salary calculation (Estonian: Personal → Väljamaksete arvestus) → the payout → „Lisa käsitsi” (add manually) and adds a manual payment of the same amount from account 1360 " +
  "(Settlements with reporting persons), dated within the payout month (e.g. its last day), linked to the payout; after that the bank row is confirmed to 1360 with the reporting " +
  "person's dimension (confirm_transaction with related_sub_id, once the owner says the manual payment is in place).";

/** The salary-payment guidance, shared by the payroll hint and the 409 refusal for the payroll liability account. */
export function payrollPaymentGuidance(accountNumber: string): { owner_sentence_et: string; next_action: string } {
  return {
    owner_sentence_et: "See on palgamakse: ära kirjenda seda otse kontole " + accountNumber + ". Seo makse e-arveldajas palgaarvestusega " +
      "(Personal → Väljamaksete arvestus, ava arvestus; seotud makse on plokis „Tasumised”) või, kui raha läks muud teed (nt Wise'i raha aruandvale isikule), " +
      "vajuta arvestusel „Tühista väljamakse kanded”, märgi arvestus valikuga „Märgi makstuks” koos maksva konto ja kuupäevaga ning kinnita uuesti. " +
      PAYROLL_OTHER_MONTH_ROUTE_ET + " " +
      "Otse kontole " + accountNumber + " kirjendamisel jääb arvestus „tasumata” ja tulumaks kontole 2521, mitte 2520, ja TSD läheb valeks.",
    next_action: `This row may be a salary payment (payroll liability account ${accountNumber}). Do not book it straight to ${accountNumber}: ` +
      `neither a journal D ${accountNumber} / C bank nor confirming the bank row to ${accountNumber}, and do not delete the row. ` +
      `That leaves e-arveldaja's payroll calculation unpaid and keeps the withheld income tax on 2521 (Accrued personal income tax payable) instead of 2520, which breaks the TSD. ` +
      "The public API has no payroll endpoints, so the MCP cannot do this itself: ask the owner to link the bank payment to the payroll calculation in e-arveldaja " +
      "(menu Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus; open the calculation; a linked payment appears under \"Receipts\" („Tasumised”)), or, when the money went through another route (e.g. Wise money booked to 1360), " +
      "to press \"Void compensation entries\" („Tühista väljamakse kanded”) on the calculation, tick \"Mark as paid\" („Märgi makstuks”) with the paying account and date, and re-confirm. " +
      PAYROLL_OTHER_MONTH_ROUTE_EN + " " +
      "This is a hint only: nothing is held or written, and the row stays unconfirmed until the owner has done this.",
  };
}

/** The guidance when only the amount equals open payroll: check the payee and the calculation first. */
export function payrollAmountOnlyGuidance(accountNumber: string): { owner_sentence_et: string; next_action: string } {
  return {
    owner_sentence_et: "Summa kattub maksmata palgaga. Kontrolli saajat ja palgaarvestust. Kui see on palgamakse, jäta pangarida alles ja seo see " +
      "e-arveldajas palgaarvestusega (Personal → Väljamaksete arvestus). " + PAYROLL_OTHER_MONTH_ROUTE_ET + " Kui saaja on teine, kontrolli makse selgitust ja arvet.",
    next_action: `Only the amount matches the open payroll liability (account ${accountNumber}); nothing says this row is a salary payment. ` +
      "Check the payee and the payroll calculation first. If it is salary, keep the draft and ask the owner to link it to the payroll calculation " +
      `in e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus); do not book it straight to ${accountNumber}. ` + PAYROLL_OTHER_MONTH_ROUTE_EN + " " +
      "Otherwise continue matching the payment as usual. " +
      "This is a hint only: nothing is held or written.",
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

interface LiabilityMovement { date: string; clientId: number | null; creditCents: number }

/**
 * Payroll guidance keyed by transaction id, for PROJECT rows whose direction is not incoming. A row with explicit
 * salary evidence (`salaryPaymentEvidence`: the owner's Wise "salary" answer or payroll wording) always gets the
 * definite route (`payroll_text`), also before the payroll accrual is entered or when the chart names no single
 * liability (astra r2: a salary answer never falls through to invoice or history selection). Otherwise the amount
 * must equal the registered open credit balance of the resolved payroll liability at the row's date, account-wide
 * or of the row's client on the journals (conditional guidance). The owner's Wise `advance_or_other` answer offers
 * nothing. A posting without a verified EUR amount makes the balance unknown: no amount guidance then.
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
  const resolution = resolvePayrollLiability(input.accounts);
  const account = resolution.kind === "resolved" ? resolution.account : undefined;
  const label = String(account ?? (resolution.kind === "ambiguous" ? resolution.accounts[0]! : STANDARD_PAYROLL_LIABILITY_ACCOUNT));
  const movements = account === undefined ? undefined : liabilityMovements(input.journals, account);

  for (const tx of candidates) {
    const evidence = salaryPaymentEvidence(tx);
    if (evidence.ownerAnswer === "advance_or_other") continue;
    const amount = rowEurCents(tx)!;
    const upToDate = movements?.filter(m => m.date <= tx.date);
    const open = upToDate?.reduce((sum, m) => sum + m.creditCents, 0);
    if (evidence.explicitSalary) {
      routes.set(tx.id!, {
        code: PAYROLL_REMAINDER_ROUTE_CODE, account_number: label, ...(open !== undefined ? { open_balance_eur: open / 100 } : {}),
        basis: "payroll_text", ...payrollPaymentGuidance(label),
      });
      continue;
    }
    if (upToDate === undefined || open === undefined || open <= 0 || amount > open) continue;
    const clientOpen = tx.clients_id != null
      ? upToDate.filter(m => m.clientId === tx.clients_id).reduce((sum, m) => sum + m.creditCents, 0)
      : undefined;
    const basis: PayrollRemainderRoute["basis"] | undefined = amount === open
      ? "amount_equals_open_balance"
      : clientOpen === amount ? "amount_equals_client_open_balance" : undefined;
    if (basis === undefined) continue;
    routes.set(tx.id!, { code: PAYROLL_REMAINDER_ROUTE_CODE, account_number: label, open_balance_eur: open / 100, basis, ...payrollAmountOnlyGuidance(label) });
  }
  return routes;
}

/** Registered movements of the payroll liability; undefined when a posting has no verified EUR amount. */
function liabilityMovements(journals: readonly Journal[], account: number): LiabilityMovement[] | undefined {
  const movements: LiabilityMovement[] = [];
  for (const journal of journals) {
    if (journal.is_deleted || journal.registered !== true) continue;
    let creditCents = 0;
    for (const posting of journal.postings ?? []) {
      if (posting.is_deleted || posting.accounts_id !== account) continue;
      let eur: number;
      try {
        eur = verifiedPostingEurAmount(posting, journal);
      } catch {
        return undefined;
      }
      creditCents += (posting.type === "C" ? 1 : posting.type === "D" ? -1 : NaN) * cents(Math.abs(eur));
    }
    if (Number.isNaN(creditCents)) return undefined;
    if (creditCents !== 0) movements.push({ date: journal.effective_date, clientId: journal.clients_id ?? null, creditCents });
  }
  return movements;
}
