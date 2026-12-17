import type { ApiContext } from "./tools/crud-tools.js";
import type { Journal, Transaction } from "./types/api.js";
import { roundMoney } from "./money.js";
import { positiveEurAmount } from "./banking/eur-amount-proof.js";
import { exactAmountToNumber, exactAmountsWithinCents, exactEuroAmount, sumExactAmounts, type ExactAmount } from "./money-cents.js";
import { EurValuationError, listAccountDimensionPostings, valuationRecordId, verifiedPostingEurAmount } from "./account-postings.js";
import { loadJournalsWithOpeningBalance, openingFromApi } from "./opening-balance-journal.js";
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
  /** null means the available figures cannot establish agreement or a mismatch. */
  within_tolerance: boolean | null;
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
    /** A ledger read to use instead of a new one (the caller counted pendingImportAmount against it). */
    transactions?: readonly Transaction[];
    /** A journal read (with postings) to use instead of a new one; read after `transactions`. */
    journals?: readonly Journal[];
  },
  /**
   * `strict` (the cross-source balance gate): an incomplete comparison
   * (non-EUR closing, an opening balance without a dimension, a PROJECT row of
   * unknown direction) must not pass. Every caller already gets
   * `within_tolerance: null` for it, and an amount without a verified EUR
   * value throws, so the flag documents intent and changes nothing further.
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
  const { opening, journals: allJournals } = input.journals !== undefined
    ? { opening: openingFromApi([...input.journals]), journals: [...input.journals] }
    : await loadJournalsWithOpeningBalance(api);
  const rows = listAccountDimensionPostings(allJournals, input.accountId, { dateTo: balanceDate, dimensionId: input.dimensionId });
  // Every observed amount is added exactly as spelled (Astra EV4): a float sum, or a sum rounded
  // to cents before the comparison, never decides the tolerance. Undefined when one amount is
  // beyond the exact cent range (the check is then incomplete, never a pass).
  const signedExact = (amount: number, negative: boolean): ExactAmount | undefined => {
    const exact = exactEuroAmount(amount);
    return exact && negative ? { units: -exact.units, scale: exact.scale } : exact;
  };
  const bookedExact = sumExactAmounts(rows.map(row => signedExact(row.amount, row.type !== "D")));
  const bookedBalance = bookedExact ? roundMoney(exactAmountToNumber(bookedExact)) : Number.NaN;

  // Unconfirmed side: signed sum (incoming +, outgoing −) of non-void PROJECT
  // transactions in the dimension dated on or before the balance date.
  const transactions = input.transactions ?? (await api.transactions.listAll()) as Transaction[];
  // The two lists are read one after the other. A draft confirmed in between
  // is still PROJECT in the transaction read while its registration journal
  // (operation_type TRANSACTION, operations_id = the row) is already in the
  // journal read: the journal counts it, so the draft is not counted again. Only a journal dated on or
  // before the balance date counts here: a later one is outside the booked sum, so the row stays a draft row.
  const registeredRows = new Set(allJournals
    .filter(journal => journal.operation_type === "TRANSACTION" && journal.registered === true && journal.is_deleted !== true &&
      typeof journal.operations_id === "number" && journal.effective_date <= balanceDate)
    .map(journal => journal.operations_id as number));
  const unconfirmedParts: Array<ExactAmount | undefined> = [];
  // In-scope PROJECT rows whose direction cannot be determined are added to
  // neither sum. Count them so their silent exclusion can be surfaced — we must
  // NOT guess a sign, but the operator should know the expected balance omits
  // them.
  let excludedIndeterminateDirection = 0;
  for (const tx of transactions) {
    if (!isProjectTransaction(tx)) continue;
    if (tx.accounts_dimensions_id !== input.dimensionId) continue;
    if (tx.id !== undefined && registeredRows.has(tx.id)) continue;
    if (tx.date > balanceDate) continue;
    const proof = positiveEurAmount(tx);
    if (!proof.ok) {
      throw new EurValuationError("transaction",
        `Transaction ${valuationRecordId(tx.id)} has no verified EUR amount (${proof.reason}).`,
        "Check its currency valuation before reconciliation.");
    }
    const amount = proof.value;
    const direction = bankTransactionDirection(tx);
    if (direction === "incoming") unconfirmedParts.push(signedExact(amount, false));
    else if (direction === "outgoing") unconfirmedParts.push(signedExact(amount, true));
    else excludedIndeterminateDirection += 1;
  }
  if (input.pendingImportAmount !== undefined) unconfirmedParts.push(signedExact(input.pendingImportAmount, false));
  const unconfirmedExact = sumExactAmounts(unconfirmedParts);
  const unconfirmedAmount = unconfirmedExact ? roundMoney(exactAmountToNumber(unconfirmedExact)) : Number.NaN;

  const expectedExact = bookedExact && unconfirmedExact ? sumExactAmounts([bookedExact, unconfirmedExact]) : undefined;
  const closingExact = exactEuroAmount(statementClosing);
  const expectedBalance = expectedExact ? roundMoney(exactAmountToNumber(expectedExact)) : Number.NaN;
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
      opening.journal.postings.some(p => !p.is_deleted && p.accounts_id === input.accountId && p.accounts_dimensions_id == null && verifiedPostingEurAmount(p, opening.journal) !== 0);

  // The booked balance is in the EUR base currency; a non-EUR closing balance
  // is in the account currency, so comparing them would trip the tolerance on
  // every statement. Return the figures but skip the FX reconciliation warning.
  const currency = input.closing.currency ?? BASE_CURRENCY;
  const reconcilable = currency === BASE_CURRENCY;
  // Decide the tolerance EXACTLY (±0.10 EUR → ±10 cents) on the unrounded exact sum, so neither a
  // float-epsilon difference nor a sub-cent part rounded away can trip or clear the check.
  // `difference`/`tolerance` stay euros for emission.
  const toleranceCents = Math.round(tolerance * 100);
  const withinTolerance =
    reconcilable && !openingDimensionUnmapped && excludedIndeterminateDirection === 0 && expectedExact && closingExact
      ? exactAmountsWithinCents(expectedExact, closingExact, toleranceCents)
      : null;

  if (reconcilable && (!expectedExact || !closingExact)) {
    notes.push("An amount on this dimension or the closing balance is beyond the exact cent range; the tolerance check is skipped.");
  }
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
  } else if (withinTolerance === false) {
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
