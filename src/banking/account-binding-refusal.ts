import { HttpError } from "../http-client.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { isWiseJournalLabel, startsWithWiseTag, unsuffixedMainWiseId, wiseJournalLabel } from "../ledger-markers/description-codec.js";
import { payrollPaymentGuidance } from "./payroll-remainder-route.js";
import {
  isPayrollLiabilityAccount, salaryPaymentEvidence, STANDARD_PAYROLL_LIABILITY_ACCOUNT, type PayrollLiabilityResolution,
} from "./salary-payment.js";
import type { TransactionDistribution } from "../types/api.js";
import { extractCamtDescriptionMetadata, isTrustedCamtDescriptionMetadata, normalizeOptionalReference } from "../camt/duplicate-identity.js";

/**
 * The bank row as a journal (live 2026-11-30): a journal on the row's date with
 * document_number "BANK:<bank reference>" replaces the unconfirmed row (deleted after the
 * journal is verified and the owner approves); a CAMT re-import recognises it as booked.
 * A Wise main-leg row gets "WISE:<Wise ID>", which a Wise re-import recognises the same way
 * (live 2026-12-17, journalLabelledWithWiseId).
 */
export interface BankRowJournalRecipe {
  transaction_id: number;
  date: string;
  /** EUR amount for both journal lines; null when a non-EUR row has no EUR base amount. */
  amount_eur: number | null;
  currency: string;
  /** Proven by the signed import marker; "unknown" means check the statement. */
  direction: "incoming" | "outgoing" | "unknown";
  /** The bank account's dimension: post the bank line to the account that owns it. */
  bank_accounts_dimensions_id: number;
  /** The bank reference, or the Wise ID for a Wise row. */
  bank_reference: string | null;
  /** "BANK:<bank_reference>" ("WISE:<Wise ID>" for a Wise row), or null when the row stores no bank reference. */
  document_number: string | null;
  account_number: string;
}

export interface AccountBindingRefusal {
  code: "account_not_bank_bindable";
  account_number: string;
  next_action: string;
  upstream_detail: string;
  journal_recipe?: BankRowJournalRecipe;
}

/** The refused row: a fresh Transaction or the reviewed bank material snapshot (nullable fields, proven direction). */
export interface RecipeSource {
  readonly id?: number | null;
  readonly date?: string | null;
  readonly amount?: number | null;
  readonly base_amount?: number | null;
  readonly cl_currencies_id?: string | null;
  readonly accounts_dimensions_id?: number | null;
  readonly bank_ref_number?: string | null;
  readonly type?: string | null;
  readonly ref_number?: string | null;
  readonly bank_account_no?: string | null;
  readonly bank_account_name?: string | null;
  readonly description?: string | null;
  readonly trusted_direction?: "incoming" | "outgoing" | "unknown";
}

/**
 * A non-Wise bank row's bank reference: the native `bank_ref_number`, else the importer's verified CAMT marker
 * `br=` (the row stores no native one). A poisoned marker gives none. Shared by the journal recipe and the
 * salary guard's `BANK:<reference>` journal lookup (astra r2), so both name the same row.
 */
export function bankRowReference(tx: RecipeSource): string | undefined {
  const metadata = extractCamtDescriptionMetadata(tx.description);
  if (metadata.poisoned) return undefined;
  const native = normalizeOptionalReference(tx.bank_ref_number ?? undefined);
  if (native) return native;
  if (typeof tx.date !== "string") return undefined;
  // A row without a type can verify only as a stored "C" (a marker with `dir=` does not depend on it).
  const markerRow = {
    bank_ref_number: tx.bank_ref_number ?? null, date: tx.date, type: tx.type ?? "C", amount: tx.amount ?? 0,
    cl_currencies_id: tx.cl_currencies_id ?? "EUR", ref_number: tx.ref_number ?? null, bank_account_no: tx.bank_account_no ?? null,
    bank_account_name: tx.bank_account_name ?? null, description: tx.description ?? undefined,
  } as Parameters<typeof isTrustedCamtDescriptionMetadata>[0];
  return isTrustedCamtDescriptionMetadata(markerRow, metadata) ? normalizeOptionalReference(metadata.bank_ref_number) : undefined;
}

function bankRowJournalRecipe(tx: RecipeSource, accountNumber: string): BankRowJournalRecipe | undefined {
  // A row without date or bank dimension cannot be rebuilt.
  if (typeof tx.id !== "number" || typeof tx.date !== "string" || typeof tx.accounts_dimensions_id !== "number") return undefined;
  const currency = (tx.cl_currencies_id ?? "EUR").toUpperCase();
  const eur = currency === "EUR" ? tx.amount : tx.base_amount;
  const base = {
    transaction_id: tx.id,
    date: tx.date,
    amount_eur: typeof eur === "number" ? Math.abs(eur) : null,
    currency,
    direction: tx.trusted_direction ?? bankTransactionDirection(tx),
    bank_accounts_dimensions_id: tx.accounts_dimensions_id,
  };
  if (startsWithWiseTag(tx.description, false)) {
    // A fee leg, a split leg (`:EUR-1`) or other Wise text gets no recipe: its label would not name one row.
    const wiseId = unsuffixedMainWiseId(tx.description);
    return wiseId === undefined ? undefined
      : { ...base, bank_reference: wiseId, document_number: wiseJournalLabel(wiseId), account_number: accountNumber };
  }
  const bankReference = bankRowReference(tx) ?? null;
  return {
    ...base,
    bank_reference: bankReference,
    document_number: bankReference ? `BANK:${bankReference}` : null,
    account_number: accountNumber,
  };
}

function recipeNextAction(recipe: BankRowJournalRecipe, lead: string): string {
  const account = recipe.account_number;
  const lines = recipe.direction === "incoming"
    ? `D bank / C ${account}`
    : recipe.direction === "outgoing"
      ? `D ${account} / C bank`
      : `D bank / C ${account} for money in, D ${account} / C bank for money out (check the statement)`;
  const reference = recipe.document_number === null
    ? "document_number \"BANK:<the statement's bank reference>\" (the row stores none), so a bank statement re-import recognises the row as booked"
    : isWiseJournalLabel(recipe.document_number)
      ? "document_number = journal_recipe.document_number, so a Wise re-import recognises the row as booked"
      : "document_number = journal_recipe.document_number, so a bank statement re-import recognises the row as booked";
  return `${lead}` +
    `create_journal dated ${recipe.date}: ${lines}, amount journal_recipe.amount_eur, the bank line on the bank account ` +
    `that owns dimension ${recipe.bank_accounts_dimensions_id}, ${reference}; then, after verifying that journal and with the owner's approval, ` +
    `delete unconfirmed bank row ${recipe.transaction_id}. Journal first: never delete the row before the journal is booked. ` +
    "A purchase invoice fits only an outgoing expense, never a refund or other incoming row. " +
    `If your chart allows it, you can instead enable account ${account} for bank rows in the chart settings and confirm again.`;
}

/**
 * Only the register endpoint's specific refusal is interpreted; no chart flags are guessed.
 * With the refused row, the refusal carries the journal recipe and leads with it. `payrollLiability` is the
 * chart's payroll liability as resolved before the write (no chart: the standard 2610). `distributions` is the
 * attempted register body (astra r2): the recipe is offered only for one `accounts` row to the reported account
 * covering the whole row; a split or a mismatched account gets no single-account recipe. A row with explicit
 * salary evidence gets the payroll guidance whatever account was refused.
 */
export function accountBindingRefusal(
  error: unknown, transaction?: RecipeSource, payrollLiability?: PayrollLiabilityResolution,
  distributions?: readonly TransactionDistribution[],
): AccountBindingRefusal | undefined {
  if (error instanceof AccountNotBankBindableError) {
    return {
      code: error.code, account_number: error.account_number, next_action: error.next_action, upstream_detail: error.upstream_detail,
      ...(error.journal_recipe ? { journal_recipe: error.journal_recipe } : {}),
    };
  }
  if (!(error instanceof HttpError) || error.status !== 409 || error.method !== "PATCH"
    || !/^\/transactions\/\d+\/register$/.test(error.path) || !error.upstream_detail) return undefined;
  const match = /^The account (\d+) has not been allowed to be reconciled \(\[[\d,\s]*\]\)!$/.exec(
    unwrapUntrustedOcr(error.upstream_detail).trim(),
  );
  if (!match) return undefined;
  const account = match[1]!;
  // The payroll liability is never a journal-recipe account: a salary payment booked straight to it leaves the payroll
  // calculation unpaid and the income tax on 2521 (live 2026-12-17). The owner links it to the calculation instead.
  // A row that says it is salary gets the same route whatever account was refused (astra r2).
  const payroll = isPayrollLiabilityAccount(payrollLiability, account);
  const salary = transaction !== undefined && salaryPaymentEvidence(transaction).explicitSalary;
  const liability = payroll ? account
    : payrollLiability?.kind === "resolved" ? String(payrollLiability.account) : String(STANDARD_PAYROLL_LIABILITY_ACCOUNT);
  const single = distributions === undefined || singleAllocationOf(distributions, account, transaction);
  // Known not to be one full allocation to the refused account: a split, another account, or another amount.
  const split = distributions !== undefined && !single && (distributions.length !== 1 || typeof transaction?.amount === "number"
    || distributions[0]!.related_table !== "accounts" || String(distributions[0]!.related_id) !== account);
  const recipe = transaction && !payroll && !salary && single ? bankRowJournalRecipe(transaction, account) : undefined;
  return {
    code: "account_not_bank_bindable",
    account_number: account,
    next_action: payroll || salary
      ? payrollPaymentGuidance(liability).next_action
      : recipe
        ? recipeNextAction(recipe, `Account ${account} cannot be used on a bank row in e-arveldaja. Book this row as a journal instead: `)
        : split
          ? `Account ${account} cannot be used on a bank row in e-arveldaja — enable it in the chart settings or choose an allowed account, then confirm ` +
            "again. The refused distribution is a split, names another account or does not cover the whole row, so no single-account journal " +
            "replaces it: do not delete the bank row on the strength of this refusal."
          : `Account ${account} cannot be used on a bank row in e-arveldaja — enable it in the chart settings, choose an allowed account, or book a separate journal.`,
    upstream_detail: error.upstream_detail,
    ...(recipe ? { journal_recipe: recipe } : {}),
  };
}

/** One `accounts` row to the refused account whose amount covers the whole row (to the cent). */
function singleAllocationOf(distributions: readonly TransactionDistribution[], account: string, transaction: RecipeSource | undefined): boolean {
  if (distributions.length !== 1) return false;
  const only = distributions[0]!;
  if (only.related_table !== "accounts" || String(only.related_id) !== account) return false;
  const rowAmount = transaction?.amount;
  return typeof rowAmount === "number" && typeof only.amount === "number"
    && Math.round(Math.abs(only.amount) * 100) === Math.round(Math.abs(rowAmount) * 100);
}

export class AccountNotBankBindableError extends HttpError implements AccountBindingRefusal {
  readonly code = "account_not_bank_bindable";
  readonly account_number: string;
  readonly next_action: string;
  readonly journal_recipe?: BankRowJournalRecipe;
  declare readonly upstream_detail: string;

  constructor(error: HttpError, refusal: AccountBindingRefusal) {
    super(refusal.next_action, error.status, error.method, error.path, { upstream_detail: refusal.upstream_detail });
    this.name = "AccountNotBankBindableError";
    this.account_number = refusal.account_number;
    this.next_action = refusal.next_action;
    if (refusal.journal_recipe) this.journal_recipe = refusal.journal_recipe;
  }
}
