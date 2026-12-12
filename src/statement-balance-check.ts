import type { ApiContext } from "./tools/crud-tools.js";
import type { Transaction } from "./types/api.js";
import { roundMoney } from "./money.js";
import { eurosWithinTolerance } from "./money-cents.js";
import { listAccountDimensionPostings } from "./account-postings.js";
import { loadJournalsWithOpeningBalance } from "./opening-balance-journal.js";
import { withOpeningBalanceJournalStatus } from "./opening-balance-limitations.js";
import { bankTransactionDirection } from "./bank-transaction-direction.js";
import { isProjectTransaction } from "./transaction-status.js";

// LOCKED: exceeds the known ~0.03 EUR Wise drift with headroom (decision 4).
export const STATEMENT_BALANCE_TOLERANCE_EUR = 0.10;

// The ledger keeps `base_amount` in this base currency, so a statement whose
// closing balance is in another currency cannot be reconciled against the
// booked balance without an FX rate we do not have here.
const BASE_CURRENCY = "EUR";

export interface StatementBalanceCheck {
  dimension_id: number;
  statement_closing_balance: number;
  balance_date: string;
  booked_balance: number;
  unconfirmed_amount: number;
  expected_balance: number;
  difference: number;
  within_tolerance: boolean;
  tolerance: number;
  warnings: string[];
  notes: string[];
  /**
   * Dry-run only: signed sum of the statement entries the import WOULD create
   * (dated on or before the balance date), already folded into
   * `unconfirmed_amount` so the comparison reflects the post-import ledger.
   */
  pending_import_amount?: number;
}

/**
 * Advisory reconciliation of a bank statement's closing balance against the
 * ledger. `booked_balance` folds the opening balances plus all confirmed
 * postings on the bank GL account (filtered to the statement's dimension,
 * D-account signed = debit − credit) up to the balance date;
 * `unconfirmed_amount` adds freshly-imported but not-yet-confirmed (PROJECT)
 * transactions in that dimension, which have no journal yet. The statement's
 * CLBD should therefore equal `booked + unconfirmed`. Tolerance-based only —
 * never blocks. `DBIT` direction means the statement balance is negative.
 */
export async function checkStatementClosingBalance(
  api: ApiContext,
  input: {
    dimensionId: number;
    accountId: number;
    closing: { amount: number; direction?: "CRDT" | "DBIT"; date?: string; currency?: string };
    fallbackDate: string;
    /** Signed (incoming +) amount of rows not yet created, e.g. a dry-run import. */
    pendingImportAmount?: number;
  },
  /**
   * `strict`: an incomplete comparison (non-EUR closing, an opening balance
   * without a dimension, a PROJECT row of unknown direction) is NOT within
   * tolerance, instead of skipped. The cross-source balance gate uses it.
   */
  opts?: { tolerance?: number; strict?: boolean },
): Promise<StatementBalanceCheck> {
  const tolerance = opts?.tolerance ?? STATEMENT_BALANCE_TOLERANCE_EUR;
  const balanceDate = input.closing.date ?? input.fallbackDate;
  const statementClosing = roundMoney(
    input.closing.direction === "DBIT" ? -Math.abs(input.closing.amount) : input.closing.amount,
  );

  // Booked side: opening fold + confirmed postings on the account, filtered to
  // the dimension, D-account signed, raw-accumulated then rounded once.
  const { opening, journals: allJournals } = await loadJournalsWithOpeningBalance(api);
  // listAccountDimensionPostings falls back to face value and drops the currency.
  // A strict comparison must prove the EUR amount before that projection.
  if (opts?.strict && allJournals.some(journal =>
    journal.registered && !journal.is_deleted && journal.effective_date <= balanceDate &&
    journal.postings?.some(p => !p.is_deleted && p.accounts_id === input.accountId &&
      p.accounts_dimensions_id === input.dimensionId && p.base_amount == null &&
      (p.cl_currencies_id ?? journal.cl_currencies_id ?? BASE_CURRENCY) !== BASE_CURRENCY))) {
    throw new Error("A foreign bank posting has no EUR base amount.");
  }
  const rows = listAccountDimensionPostings(allJournals, input.accountId, { dateTo: balanceDate })
    .filter(row => row.accounts_dimensions_id === input.dimensionId);
  let bookedRaw = 0;
  for (const row of rows) {
    bookedRaw += row.type === "D" ? row.amount : -row.amount;
  }
  const bookedBalance = roundMoney(bookedRaw);

  // Unconfirmed side: signed sum (incoming +, outgoing −) of non-void PROJECT
  // transactions in the dimension dated on or before the balance date.
  const transactions = (await api.transactions.listAll()) as Transaction[];
  let unconfirmedRaw = 0;
  // In-scope PROJECT rows whose direction cannot be determined are added to
  // neither sum. Count them so their silent exclusion can be surfaced — we must
  // NOT guess a sign, but the operator should know the expected balance omits
  // them.
  let excludedIndeterminateDirection = 0;
  for (const tx of transactions) {
    if (!isProjectTransaction(tx)) continue;
    if (tx.accounts_dimensions_id !== input.dimensionId) continue;
    if (tx.date > balanceDate) continue;
    if (opts?.strict && tx.base_amount == null && (tx.cl_currencies_id ?? BASE_CURRENCY) !== BASE_CURRENCY) {
      throw new Error("A foreign bank draft has no EUR base amount.");
    }
    const amount = tx.base_amount ?? tx.amount;
    const direction = bankTransactionDirection(tx);
    if (direction === "incoming") unconfirmedRaw += amount;
    else if (direction === "outgoing") unconfirmedRaw -= amount;
    else excludedIndeterminateDirection += 1;
  }
  if (input.pendingImportAmount !== undefined) unconfirmedRaw += input.pendingImportAmount;
  const unconfirmedAmount = roundMoney(unconfirmedRaw);

  const expectedBalance = roundMoney(bookedBalance + unconfirmedAmount);
  const difference = roundMoney(expectedBalance - statementClosing);

  const warnings: string[] = [];
  const notes: string[] = withOpeningBalanceJournalStatus([], opening, undefined, balanceDate);

  if (excludedIndeterminateDirection > 0) {
    notes.push(
      `${excludedIndeterminateDirection} unconfirmed transaction(s) in this dimension had an indeterminate ` +
      `direction (no signed statement marker) and were excluded from the expected balance; ` +
      `the tolerance check is skipped to avoid a false mismatch.`,
    );
  }

  // This account's API opening balance has postings without a dimension, so
  // the per-dimension booked side is
  // known-incomplete: the expected balance may omit the opening amount that
  // really belongs to this dimension. Comparing it would trip the tolerance on
  // a figure we already know is partial, so surface it as a note and suppress
  // the mismatch warning — same treatment as the FX / indeterminate cases.
  // Scoped to the ACCOUNT, not `input.dimensionId`, ON PURPOSE: an unmapped
  // opening carries no resolved dimension (that is why it is unmapped), so we
  // cannot tell whether it belongs to the dimension under review. Suppressing
  // account-wide is the safe choice — it may over-suppress a sibling
  // dimension's genuine breach, but the note guides the operator to correct
  // the INITIAL posting dimensions in e-arveldaja.
  const openingDimensionUnmapped =
    !!opening && opening.journal.registered && !opening.journal.is_deleted && opening.openingDate <= balanceDate &&
      opening.journal.postings.some(p => !p.is_deleted && p.accounts_id === input.accountId && p.accounts_dimensions_id == null && (p.base_amount ?? p.amount) !== 0);

  // The booked balance is in the EUR base currency; a non-EUR closing balance
  // is in the account currency, so comparing them would trip the tolerance on
  // every statement. Return the figures but skip the FX reconciliation warning.
  const currency = input.closing.currency ?? BASE_CURRENCY;
  const reconcilable = currency === BASE_CURRENCY;
  // Decide the tolerance by EXACT integer cents (±0.10 EUR → ±10 cents) so a
  // float-epsilon difference like 0.09999999999999998 can never spuriously trip
  // or clear the check. `difference`/`tolerance` stay euros for emission.
  const toleranceCents = Math.round(tolerance * 100);
  const withinTolerance =
    reconcilable && !openingDimensionUnmapped && excludedIndeterminateDirection === 0
      ? eurosWithinTolerance(expectedBalance, statementClosing, toleranceCents)
      : opts?.strict !== true;

  if (!reconcilable) {
    notes.push(
      `Closing balance is in ${currency} but ledger balances are in ${BASE_CURRENCY} base currency; ` +
      `FX reconciliation skipped (no rate available at import).`,
    );
  } else if (openingDimensionUnmapped) {
    notes.push(
      `The opening balance for account ${input.accountId} has an unresolved dimension, so it was folded in ` +
      `under a null dimension and is omitted from this dimension's expected balance; the tolerance check is ` +
      `skipped to avoid a false mismatch. Correct the INITIAL posting dimensions in e-arveldaja to reconcile.`,
    );
  } else if (!withinTolerance) {
    warnings.push(
      `Statement closing balance ${statementClosing.toFixed(2)} ${currency} does not match the expected ledger ` +
      `balance ${expectedBalance.toFixed(2)} (booked ${bookedBalance.toFixed(2)} + unconfirmed ${unconfirmedAmount.toFixed(2)}); ` +
      `difference ${difference.toFixed(2)} exceeds the ${tolerance.toFixed(2)} EUR tolerance. ` +
      `Review the ${input.dimensionId} dimension for missing, duplicated, or misdated entries.`,
    );
  }

  return {
    dimension_id: input.dimensionId,
    statement_closing_balance: statementClosing,
    balance_date: balanceDate,
    booked_balance: bookedBalance,
    unconfirmed_amount: unconfirmedAmount,
    expected_balance: expectedBalance,
    difference,
    within_tolerance: withinTolerance,
    tolerance,
    warnings,
    notes,
    ...(input.pendingImportAmount !== undefined ? { pending_import_amount: roundMoney(input.pendingImportAmount) } : {}),
  };
}
