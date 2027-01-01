import type { Account, AccountDimension, BankAccount, Journal, Posting, Transaction, TransactionDistribution } from "../types/api.js";
import { resolveBankDimensionsSafe } from "../bank-posting-duplicate-guard.js";
import { isWiseJournalLabel, unsuffixedMainWiseId, wiseJournalLabel } from "../ledger-markers/description-codec.js";
import { PAYROLL_OTHER_MONTH_ROUTE_EN, PAYROLL_REMAINDER_ROUTE_CODE, payrollAmountOnlyGuidance, payrollPaymentGuidance, payrollRemainderRoutes, type PayrollRemainderRoute } from "./payroll-remainder-route.js";
import { bankRowReference } from "./account-binding-refusal.js";
import {
  isPayrollLiabilityAccount, resolvePayrollLiability, salaryPaymentEvidence, STANDARD_PAYROLL_LIABILITY_ACCOUNT,
  type PayrollLiabilityResolution,
} from "./salary-payment.js";

/**
 * B5 (owner decision 2026-12-17): a salary payment is linked to the payroll calculation in e-arveldaja,
 * never booked straight to the payroll liability and never deleted. The ordinary write tools refuse
 * only when there is explicit salary evidence; any other write that touches the payroll liability
 * proceeds with an advisory warning. Explicit evidence of a bank row: the Wise owner answer "salary",
 * payroll wording in its description or reference, or the row gets `payroll_guidance` from
 * `payrollRemainderRoutes`. A journal: payroll wording in its title or document number, or a bank row
 * its `BANK:` / `WISE:` document number names carries that evidence. No bypass flag.
 * (Kept apart from salary-payment.ts, which payroll-remainder-route.ts imports: no import cycle.)
 */

/** The reads the guard needs (a structural slice of the connection's API context). */
export interface SalaryGuardApi {
  readonly: {
    /** `fresh`: bypass the 10-minute reference cache; every write decision reads the chart fresh (astra r2). */
    getAccounts(options?: { fresh?: boolean }): Promise<Account[]>;
    getBankAccounts(): Promise<BankAccount[]>;
    getAccountDimensions(): Promise<AccountDimension[]>;
  };
  journals: { listAllWithPostings(): Promise<Journal[]> };
  transactions: { listAll(): Promise<Transaction[]> };
}

/** Why a write counts as a salary payment. */
export type SalaryEvidenceBasis =
  | "wise_owner_answer_salary"
  | "payroll_text"
  | "payroll_guidance"
  | "journal_payroll_text";

/** The bank-row fields the check reads (a fresh Transaction or the reviewed material snapshot). */
export interface SalaryCheckRow {
  readonly id?: number | null;
  readonly status?: string | null;
  readonly is_deleted?: boolean | null;
  readonly date?: string | null;
  readonly amount?: number | null;
  readonly base_amount?: number | null;
  readonly cl_currencies_id?: string | null;
  readonly clients_id?: number | null;
  /** Read for the signed direction (payroll guidance skips incoming rows). */
  readonly description?: string | null;
  /** The row's text when `description` was withheld for direction (an unverified CAMT marker). */
  readonly unverified_description?: string | null;
  readonly ref_number?: string | null;
  readonly bank_ref_number?: string | null;
  /** Read only to drop the Wise importer's copy of the payee from the narrative; never evidence itself. */
  readonly bank_account_name?: string | null;
}

export interface SalaryRowEvidence {
  readonly basis: readonly SalaryEvidenceBasis[];
  /** With `payroll_guidance`: the route's basis; an amount basis is a coincidence, so the refusal advice is conditional. */
  readonly guidanceBasis?: PayrollRemainderRoute["basis"];
  /** Set when the payroll-guidance part could not be checked (a read failed). */
  readonly unavailable?: string;
}

export interface SalaryCheckResult {
  /** The tool's refusal: nothing was written. */
  readonly refusal?: Record<string, unknown>;
  readonly warnings: string[];
}

/** A bank registration refused as a salary payment to the payroll liability; nothing was written. */
export class SalaryPaymentRefusedError extends Error {
  readonly refusal: Record<string, unknown>;
  constructor(refusal: Record<string, unknown>) {
    super(String(refusal.error ?? "Salary payment refused"));
    this.name = "SalaryPaymentRefusedError";
    this.refusal = refusal;
  }
}

const NO_CHECK: SalaryCheckResult = { warnings: [] };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function liabilityLabel(resolution: PayrollLiabilityResolution | undefined): string {
  return resolution?.kind === "resolved" ? String(resolution.account) : String(STANDARD_PAYROLL_LIABILITY_ACCOUNT);
}

/**
 * Explicit salary evidence of one bank row: the owner's Wise answer or payroll wording (pure), else the
 * row's payroll guidance (reads the journals; needs the chart). The owner's `advance_or_other` answer is
 * never salary. A failed read only drops the guidance part and is reported in `unavailable`.
 */
export async function bankRowSalaryEvidence(
  api: Pick<SalaryGuardApi, "journals">, row: SalaryCheckRow, accounts: readonly Account[] | undefined,
): Promise<SalaryRowEvidence> {
  const text = salaryPaymentEvidence({
    description: row.unverified_description ?? row.description, ref_number: row.ref_number, bank_ref_number: row.bank_ref_number,
    bank_account_name: row.bank_account_name,
  });
  if (text.ownerAnswer === "advance_or_other") return { basis: [] };
  if (text.explicitSalary) return { basis: [text.ownerAnswer === "salary" ? "wise_owner_answer_salary" : "payroll_text"] };
  if (typeof row.id !== "number" || typeof row.date !== "string" || typeof row.amount !== "number") return { basis: [] };
  if (!Array.isArray(accounts)) return { basis: [], unavailable: "the chart of accounts could not be read" };
  let journals: Journal[];
  try {
    journals = await api.journals.listAllWithPostings();
  } catch (error) {
    return { basis: [], unavailable: `the journals could not be read (${message(error)})` };
  }
  const transaction = {
    id: row.id, status: row.status ?? "PROJECT", is_deleted: row.is_deleted ?? false, date: row.date, amount: row.amount,
    ...(typeof row.base_amount === "number" ? { base_amount: row.base_amount } : {}),
    cl_currencies_id: row.cl_currencies_id ?? "EUR", clients_id: row.clients_id ?? null,
    description: row.description ?? null, bank_account_name: row.bank_account_name ?? null, accounts_dimensions_id: 0, type: "C",
  } satisfies Transaction;
  const route = payrollRemainderRoutes({ transactions: [transaction], journals, accounts }).get(row.id);
  return route ? { basis: ["payroll_guidance"], guidanceBasis: route.basis } : { basis: [] };
}

function refusal(input: {
  account: string; basis: readonly SalaryEvidenceBasis[]; lead: string; transactionId?: number; journalId?: number;
  evidenceTransactionIds?: readonly number[]; guidanceBasis?: PayrollRemainderRoute["basis"];
}): Record<string, unknown> {
  // An amount basis is a coincidence only (astra r2): the refusal stands (owner decision 2026-12-18), its advice is conditional.
  const amountOnly = input.guidanceBasis !== undefined && input.guidanceBasis !== "payroll_text";
  if (amountOnly) {
    const guidance = payrollAmountOnlyGuidance(input.account);
    return {
      error: `${input.lead} Nothing was written.`,
      category: PAYROLL_REMAINDER_ROUTE_CODE,
      account_number: input.account,
      salary_evidence: input.basis,
      payroll_guidance_basis: input.guidanceBasis,
      ...(input.transactionId !== undefined ? { transaction_id: input.transactionId } : {}),
      ...(input.journalId !== undefined ? { journal_id: input.journalId } : {}),
      ...(input.evidenceTransactionIds?.length ? { evidence_transaction_ids: input.evidenceTransactionIds } : {}),
      mutation_occurred: false,
      automatic_retry_forbidden: true,
      owner_sentence_et: guidance.owner_sentence_et,
      next_action: `Only the amount matches the open payroll liability ${input.account}; nothing in the row says it is a salary payment. ` +
        "Check the payee and the payroll calculation with the owner first. If it is salary, keep the draft and ask the owner to link it to the " +
        "payroll calculation in e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus). " + PAYROLL_OTHER_MONTH_ROUTE_EN + " If it is not salary, continue matching the payment as usual " +
        "(e.g. confirm it against the supplier's invoice); a draft that is wrong is corrected in the e-arveldaja UI. Do not retry this write.",
    };
  }
  const guidance = payrollPaymentGuidance(input.account);
  return {
    error: `${input.lead} Nothing was written.`,
    category: PAYROLL_REMAINDER_ROUTE_CODE,
    account_number: input.account,
    salary_evidence: input.basis,
    ...(input.guidanceBasis ? { payroll_guidance_basis: input.guidanceBasis } : {}),
    ...(input.transactionId !== undefined ? { transaction_id: input.transactionId } : {}),
    ...(input.journalId !== undefined ? { journal_id: input.journalId } : {}),
    ...(input.evidenceTransactionIds?.length ? { evidence_transaction_ids: input.evidenceTransactionIds } : {}),
    mutation_occurred: false,
    automatic_retry_forbidden: true,
    owner_sentence_et: guidance.owner_sentence_et,
    next_action: "This is a salary payment: do not book it straight to the payroll liability " + input.account + " and do not delete the bank row. " +
      "The public API cannot link a payment to the payroll calculation, so ask the owner to do it in e-arveldaja: " +
      "Personnel → Salary calculation (Estonian: Personal → Väljamaksete arvestus), open the calculation and link the bank payment (it then shows under \"Receipts\" („Tasumised”)), or, when the money went " +
      "through another route (e.g. Wise money booked to 1360), press \"Void compensation entries\" („Tühista väljamakse kanded”), tick \"Mark as paid\" („Märgi makstuks”) with the paying " +
      "account and date, and re-confirm. " + PAYROLL_OTHER_MONTH_ROUTE_EN + " A duplicate CAMT row is removed only with cleanup_camt_possible_duplicate; any other correction is made in " +
      "the e-arveldaja UI. Do not retry this write.",
  };
}

function advisory(account: string, what: string, unavailable?: string): string {
  return `${what} the payroll liability ${account} ("Employee payables", Estonian „Võlad töövõtjatele”). No explicit salary evidence was found` +
    (unavailable ? ` (the payroll check was incomplete: ${unavailable})` : "") +
    ", so the write went ahead. If this is a salary payment, it must not be booked to " + account +
    ": " + payrollPaymentGuidance(account).next_action.replace(/ This is a hint only:.*$/, "");
}

/**
 * `confirm_transaction` / any bank registration: an `accounts` distribution to the payroll liability is
 * refused when the row carries explicit salary evidence, otherwise it proceeds with a warning. Rows to
 * other accounts are not checked. `accounts` is the chart the caller read.
 */
export async function salaryBankConfirmCheck(
  api: Pick<SalaryGuardApi, "journals">, accounts: readonly Account[], row: SalaryCheckRow,
  distributions: readonly TransactionDistribution[],
): Promise<SalaryCheckResult> {
  const resolution = resolvePayrollLiability(accounts);
  const touched = distributions.find(d => d.related_table === "accounts" && typeof d.related_id === "number"
    && isPayrollLiabilityAccount(resolution, String(d.related_id)));
  if (!touched) return NO_CHECK;
  const account = String(touched.related_id);
  const evidence = await bankRowSalaryEvidence(api, row, accounts);
  if (evidence.basis.length > 0) {
    return {
      warnings: [],
      refusal: refusal({
        account, basis: evidence.basis, ...(typeof row.id === "number" ? { transactionId: row.id } : {}),
        ...(evidence.guidanceBasis ? { guidanceBasis: evidence.guidanceBasis } : {}),
        lead: amountBasis(evidence)
          ? `Bank row ${row.id ?? "?"} was not registered to the payroll liability ${account}: its amount equals the open payroll liability, so it may be a salary payment.`
          : `Bank row ${row.id ?? "?"} is a salary payment and was not registered to the payroll liability ${account}.`,
      }),
    };
  }
  return { warnings: [advisory(account, `Bank row ${row.id ?? "?"} is registered to`, evidence.unavailable)] };
}

/**
 * `delete_transaction` / `batch_delete_transactions`: a PROJECT row with explicit salary evidence is
 * kept for linking in e-arveldaja. A chart that cannot be read leaves the text evidence only (the standard
 * 2610 names the liability then).
 */
export async function salaryDeleteCheck(api: SalaryGuardApi, row: SalaryCheckRow): Promise<SalaryCheckResult> {
  let accounts: Account[] | undefined;
  try {
    const chart = await api.readonly.getAccounts({ fresh: true });
    accounts = Array.isArray(chart) ? chart : undefined;
  } catch {
    accounts = undefined;
  }
  const evidence = await bankRowSalaryEvidence(api, row, accounts);
  if (evidence.basis.length === 0) return NO_CHECK;
  const account = liabilityLabel(accounts === undefined ? undefined : resolvePayrollLiability(accounts));
  return {
    warnings: [],
    refusal: refusal({
      account, basis: evidence.basis, ...(typeof row.id === "number" ? { transactionId: row.id } : {}),
      ...(evidence.guidanceBasis ? { guidanceBasis: evidence.guidanceBasis } : {}),
      lead: amountBasis(evidence)
        ? `Bank row ${row.id ?? "?"} was not deleted: its amount equals the open payroll liability ${account}, so it may be a salary payment.`
        : `Bank row ${row.id ?? "?"} is a salary payment and was not deleted: it stays for linking to the payroll calculation.`,
    }),
  };
}

/** The journal fields the check reads (a proposed create, a merged draft or a fresh draft). */
export interface SalaryCheckJournal {
  readonly id?: number;
  readonly title?: string | null;
  readonly document_number?: string | null;
  readonly cl_currencies_id?: string | null;
  readonly postings: readonly Posting[];
}

function cents(value: number): number {
  return Math.round(value * 100);
}

/** Payroll guidance whose only basis is the amount. */
function amountBasis(evidence: SalaryRowEvidence): boolean {
  return evidence.guidanceBasis !== undefined && evidence.guidanceBasis !== "payroll_text";
}

/**
 * Live bank rows a `BANK:<bank reference>` or Wise journal-label document number names. The bank reference is the
 * native one, else the verified CAMT marker's `br=` (astra r2: the recipe documents that label for such a row).
 */
function bankRowsNamedBy(label: string, transactions: readonly Transaction[]): Transaction[] {
  const wiseLabel = isWiseJournalLabel(label);
  return transactions.filter(tx => {
    if (tx.is_deleted === true || typeof tx.id !== "number") return false;
    if (wiseLabel) {
      const wiseId = unsuffixedMainWiseId(tx.description);
      return wiseId !== undefined && wiseJournalLabel(wiseId) === label;
    }
    const reference = bankRowReference(tx);
    return !!reference && `BANK:${reference}` === label;
  });
}

/**
 * `create_journal` / `update_journal` / `confirm_journal` / `batch_confirm_journals`: postings with a net
 * debit to the payroll liability and a credit to a bank account (a bank dimension, or the GL account
 * that owns one) are refused with explicit salary evidence, otherwise they proceed with a warning.
 * Unreadable bank dimensions: any credited dimension other than the liability counts as a bank.
 */
export async function salaryJournalCheck(
  api: SalaryGuardApi, accounts: readonly Account[], journal: SalaryCheckJournal,
): Promise<SalaryCheckResult> {
  const resolution = resolvePayrollLiability(accounts);
  const postings = journal.postings.filter(p => p.is_deleted !== true);
  const liability = postings.filter(p => isPayrollLiabilityAccount(resolution, String(p.accounts_id)));
  const netDebit = liability.reduce((sum, p) => sum + (p.type === "D" ? 1 : p.type === "C" ? -1 : 0) * cents(Math.abs(p.base_amount ?? p.amount)), 0);
  if (liability.length === 0 || netDebit <= 0) return NO_CHECK;
  const credits = postings.filter(p => p.type === "C" && !liability.includes(p));
  if (credits.length === 0) return NO_CHECK;
  const banks = await resolveBankDimensionsSafe(api);
  const bankDimensions = new Set(banks.dimensions.map(d => d.dimensionId));
  const bankAccounts = new Set(banks.dimensions.map(d => d.accountId));
  const bankCredit = credits.some(p => banks.scanAvailable
    ? (p.accounts_dimensions_id != null && bankDimensions.has(p.accounts_dimensions_id)) || bankAccounts.has(p.accounts_id)
    : p.accounts_dimensions_id != null);
  if (!bankCredit) return NO_CHECK;
  const account = String(liability[0]!.accounts_id);
  const subject = journal.id !== undefined ? `Journal ${journal.id}` : "This journal";
  const lead = `${subject} debits the payroll liability ${account} and credits a bank account, and it is a salary payment.`;
  const ownText = salaryPaymentEvidence({ description: journal.title ?? null, ref_number: journal.document_number ?? null });
  if (ownText.payrollTextFields.length > 0) {
    return { warnings: [], refusal: refusal({ account, basis: ["journal_payroll_text"], lead, ...(journal.id !== undefined ? { journalId: journal.id } : {}) }) };
  }
  const unavailable: string[] = [];
  const documentNumber = journal.document_number?.trim() ?? "";
  if (isWiseJournalLabel(documentNumber) || documentNumber.startsWith("BANK:")) {
    let transactions: Transaction[] | undefined;
    try {
      transactions = await api.transactions.listAll();
    } catch (error) {
      unavailable.push(`the bank rows could not be read (${message(error)})`);
    }
    for (const row of bankRowsNamedBy(documentNumber, transactions ?? [])) {
      const evidence = await bankRowSalaryEvidence(api, row, accounts);
      if (evidence.unavailable) unavailable.push(evidence.unavailable);
      if (evidence.basis.length > 0) {
        return {
          warnings: [],
          refusal: refusal({
            account, basis: evidence.basis, evidenceTransactionIds: [row.id!], ...(journal.id !== undefined ? { journalId: journal.id } : {}),
            ...(evidence.guidanceBasis ? { guidanceBasis: evidence.guidanceBasis } : {}),
            lead: amountBasis(evidence)
              ? `${subject} debits the payroll liability ${account} and credits a bank account, and the bank row it names has the amount of the open payroll liability, so it may be a salary payment.`
              : lead,
          }),
        };
      }
    }
  }
  return { warnings: [advisory(account, `${subject} debits`, unavailable.length ? [...new Set(unavailable)].join("; ") : undefined)] };
}
