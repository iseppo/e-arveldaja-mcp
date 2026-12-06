/**
 * Equity policy for hand-made bookings: the share-capital confirmation and the
 * retained-earnings floor of `src/equity-journal-guard.ts`, applied the same
 * way wherever postings on equity become ledger-bearing — create_journal,
 * update_journal on a draft, confirm_journal, batch_confirm_journals, and the
 * `accounts` rows of a bank-transaction registration.
 * Returns the refusal payload (for toolError) or the advisory warnings.
 */
import type { ApiContext } from "./tools/crud-tools.js";
import type { Account, TransactionDistribution } from "./types/api.js";
import { wrapUntrustedOcr } from "./mcp-json.js";
import {
  detectDividendShape,
  retainedEarningsAccounts,
  retainedEarningsFloor,
  shareCapitalAccountsTouched,
  type GuardPosting,
} from "./equity-journal-guard.js";
import { loadJournalsWithOpeningBalance } from "./opening-balance-journal.js";
import { bankTransactionDirection } from "./bank-transaction-direction.js";
import { roundMoney } from "./money.js";

export type EquityPolicyStage = "create" | "update" | "confirm" | "bank";

export interface EquityPolicyFlags {
  share_capital_change_confirmed?: boolean;
  dividend_over_limit_acknowledged?: boolean;
}

export interface EquityPolicyInput extends EquityPolicyFlags {
  /** Live postings only (is_deleted dropped by the caller). */
  postings: readonly GuardPosting[];
  effective_date: string;
  cl_currencies_id?: string | null;
  stage: Exclude<EquityPolicyStage, "bank">;
}

export type EquityPolicyResult =
  | { ok: true; warnings: string[] }
  | { ok: false; refusal: Record<string, unknown> };

const NOTHING_DONE: Record<EquityPolicyStage, string> = {
  create: "Nothing was written.",
  update: "The draft was not changed.",
  confirm: "The journal was not registered.",
  bank: "The transaction was not registered.",
};

type ExceptionCategory =
  | "share_capital_change_requires_confirmation"
  | "dividend_exceeds_retained_earnings"
  | "dividend_capacity_check_unavailable";

/** One owner exception the bookings need, with its refusal and the warning once accepted. */
interface EquityException {
  category: ExceptionCategory;
  flag: keyof EquityPolicyFlags;
  refusal: Record<string, unknown>;
  acceptedWarning?: string;
}

function shareCapitalException(accountsTouched: number[], nothingDone: string): EquityException {
  return {
    category: "share_capital_change_requires_confirmation",
    flag: "share_capital_change_confirmed",
    refusal: {
      error: "Share-capital change needs owner confirmation",
      category: "share_capital_change_requires_confirmation",
      accounts: accountsTouched,
      details: [
        "Share capital changes only with a business-register entry (founding, increase, decrease, payment of unpaid capital).",
        "Before correcting earlier share-capital entries, read the account with the opening-balance (INITIAL) journal: " +
        "compute_account_balance with include_entries. Entries that look wrong alone often net to the registered capital.",
      ],
      next_action: "Show the owner the registered share capital and the proposed postings. Retry with " +
        `share_capital_change_confirmed: true only after the owner confirms the business-register change. ${nothingDone}`,
    },
  };
}

/**
 * Retained-earnings floor for a distribution that lowers 2960/2970 by
 * `netDecrease` EUR on `effectiveDate`. Returns the exception the owner must
 * acknowledge, or the advisory warning when the floor covers it.
 */
async function dividendFloor(
  api: ApiContext,
  accounts: readonly Account[],
  args: { effectiveDate: string; netDecrease: number; unverifiedReason?: string; evidence: Record<string, unknown>; nothingDone: string },
): Promise<{ exception?: EquityException; warning?: string }> {
  let floor: ReturnType<typeof retainedEarningsFloor> | undefined;
  let unavailableReason: string | undefined;
  try {
    // The floor gates a write: read the ledger live, not from the 120 s cache
    // (another process or the UI may have registered a payout meanwhile).
    api.journals.invalidateListCache();
    const { journals } = await loadJournalsWithOpeningBalance(api);
    floor = retainedEarningsFloor(journals, accounts, args.effectiveDate, args.netDecrease);
  } catch (error) {
    unavailableReason = `Ledger read failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!unavailableReason && args.unverifiedReason) unavailableReason = args.unverifiedReason;
  if (!unavailableReason && floor && floor.unverified_journal_ids.length > 0) {
    unavailableReason = `Journals ${floor.unverified_journal_ids.join(", ")} carry a foreign 2960/2970 posting without base_amount.`;
  }
  if (unavailableReason || !floor) {
    return {
      exception: {
        category: "dividend_capacity_check_unavailable",
        flag: "dividend_over_limit_acknowledged",
        refusal: {
          error: "Retained-earnings check unavailable for a dividend-shaped booking",
          category: "dividend_capacity_check_unavailable",
          ...args.evidence,
          reason: wrapUntrustedOcr(unavailableReason ?? "unknown") ?? "",
          next_action: `Book a new dividend with prepare_dividend_package. ${args.nothingDone}`,
        },
        acceptedWarning: "Dividend-shaped booking: the retained-earnings check was unavailable; booked on the owner's acknowledgement.",
      },
    };
  }
  if (args.netDecrease > 0 && floor.balance_after < 0) {
    return {
      exception: {
        category: "dividend_exceeds_retained_earnings",
        flag: "dividend_over_limit_acknowledged",
        refusal: {
          error: "Dividend exceeds retained earnings",
          category: "dividend_exceeds_retained_earnings",
          ...args.evidence,
          retained_earnings: floor,
          details: [
            `Registered retained earnings on ${floor.as_of} are ${floor.balance_before.toFixed(2)} EUR; ` +
            `this booking reduces them by ${floor.dividend.toFixed(2)} EUR, leaving ${floor.balance_after.toFixed(2)} EUR.`,
            "ÄS §157 lg 1: a dividend may not exceed distributable profit. An unlawful payout must be returned or set off.",
            "Only registered journals count: if last year's close (D 9000 / K 2970, D 2970 / K 2960) is still a draft, register it first. " +
            "If this is not a distribution but a correction against retained earnings (prior-period error), ask the owner before acknowledging.",
          ],
          next_action: "Tell the owner now. Book a new dividend with prepare_dividend_package. To record a payout that already " +
            "happened, retry with dividend_over_limit_acknowledged: true after the owner decided how the excess is returned or set off. " +
            args.nothingDone,
        },
        acceptedWarning:
          `Dividend exceeds retained earnings by ${(-floor.balance_after).toFixed(2)} EUR (ÄS §157 lg 1); booked on the owner's acknowledgement. ` +
          "Document how the excess is returned or set off.",
      },
    };
  }
  return {
    warning:
      `Dividend-shaped booking: registered retained earnings on ${floor.as_of} cover it (${floor.balance_after.toFixed(2)} EUR left). ` +
      "This is a ledger floor only; the full ÄS §157 check (approved report, net-assets floor) is prepare_dividend_package.",
  };
}

/** Accept the exceptions whose flags are set; refuse the first one that is not. */
function decide(exceptions: readonly EquityException[], warnings: string[], flags: EquityPolicyFlags): EquityPolicyResult {
  for (const exception of exceptions) {
    if (flags[exception.flag] !== true) return { ok: false, refusal: exception.refusal };
  }
  for (const exception of exceptions) {
    if (exception.acceptedWarning) warnings.push(exception.acceptedWarning);
  }
  return { ok: true, warnings };
}

export async function evaluateEquityJournalPolicy(
  api: ApiContext,
  accounts: readonly Account[],
  input: EquityPolicyInput,
): Promise<EquityPolicyResult> {
  const nothingDone = NOTHING_DONE[input.stage];
  // A live 2026 incident: an agent "corrected" correct 2018 share-capital
  // entries it read without the opening journal, and booked a paid dividend
  // over retained earnings.
  const shareCapitalAccounts = shareCapitalAccountsTouched(input.postings, accounts);
  if (shareCapitalAccounts.length > 0 && input.share_capital_change_confirmed !== true) {
    return { ok: false, refusal: shareCapitalException(shareCapitalAccounts, nothingDone).refusal };
  }
  const warnings: string[] = [];
  const exceptions: EquityException[] = [];
  if (shareCapitalAccounts.length > 0) exceptions.push(shareCapitalException(shareCapitalAccounts, nothingDone));
  const dividendShape = detectDividendShape(input.postings, accounts, input.cl_currencies_id);
  if (dividendShape) {
    const result = await dividendFloor(api, accounts, {
      effectiveDate: input.effective_date,
      netDecrease: dividendShape.netDecrease,
      unverifiedReason: dividendShape.amountUnverified
        ? "A foreign-currency debit on retained earnings has no base_amount (EUR value); pass base_amount."
        : undefined,
      evidence: { dividend_shape: dividendShape },
      nothingDone,
    });
    if (result.exception) exceptions.push(result.exception);
    if (result.warning) warnings.push(result.warning);
  }
  return decide(exceptions, warnings, input);
}

/** Transaction fields the bank guard reads (a live row or a reviewed snapshot). */
export interface EquityBankTransaction {
  date?: string | null;
  description?: string | null;
  cl_currencies_id?: string | null;
}

export interface EquityBankApproval {
  shareCapitalChangeConfirmed?: boolean;
  dividendOverLimitAcknowledged?: boolean;
  /** Receives the advisory warnings of an accepted registration. */
  onWarnings?: (warnings: string[]) => void;
}

/** Guard TransactionsApi.confirm calls before writing; throws ProtectedEquityDistributionError. */
export type AccountDistributionGuard = (input: {
  transactionId: number;
  transaction: EquityBankTransaction;
  distributions: readonly TransactionDistribution[];
  approval?: EquityBankApproval;
}) => Promise<void>;

/** A bank registration refused by the equity guards; nothing was written. */
export class ProtectedEquityDistributionError extends Error {
  readonly refusal: Record<string, unknown>;
  constructor(refusal: Record<string, unknown>) {
    super(String(refusal.error ?? "Equity guard refused the bank registration"));
    this.name = "ProtectedEquityDistributionError";
    this.refusal = refusal;
  }
}

/**
 * Equity guards for the `accounts` rows of a bank-transaction registration.
 * Share capital / unpaid capital rows need the owner's confirmation. Money out
 * (or of unknown direction) booked to 2960/2970 is a payout: checked against
 * the retained-earnings floor in EUR; a foreign-currency row has no verified
 * EUR value. Money in to 2960/2970 passes.
 */
export async function evaluateEquityBankDistribution(
  api: ApiContext,
  accounts: readonly Account[],
  input: { transaction: EquityBankTransaction; distributions: readonly TransactionDistribution[]; flags: EquityPolicyFlags },
): Promise<EquityPolicyResult> {
  const rows = input.distributions.filter(d => d.related_table === "accounts" && typeof d.related_id === "number");
  const warnings: string[] = [];
  if (rows.length === 0) return { ok: true, warnings };
  const nothingDone = NOTHING_DONE.bank;
  const exceptions: EquityException[] = [];
  const shareCapitalAccounts = shareCapitalAccountsTouched(
    rows.map(row => ({ accounts_id: row.related_id!, type: "C" as const, amount: row.amount })), accounts);
  if (shareCapitalAccounts.length > 0) exceptions.push(shareCapitalException(shareCapitalAccounts, nothingDone));
  const retained = retainedEarningsAccounts(accounts);
  const direction = bankTransactionDirection({ description: input.transaction.description });
  const payoutRows = direction === "incoming" ? [] : rows.filter(row => retained.has(row.related_id!));
  if (payoutRows.length > 0) {
    const currency = (input.transaction.cl_currencies_id || "EUR").toUpperCase();
    const amount = roundMoney(payoutRows.reduce((sum, row) => sum + row.amount, 0));
    const result = await dividendFloor(api, accounts, {
      effectiveDate: input.transaction.date ?? "",
      netDecrease: currency === "EUR" ? amount : 0,
      unverifiedReason: currency === "EUR"
        ? (input.transaction.date ? undefined : "The transaction has no date.")
        : `The transaction is in ${currency}; a distribution row has no verified EUR value.`,
      evidence: {
        bank_distribution: {
          accounts: [...new Set(payoutRows.map(row => row.related_id!))].sort((a, b) => a - b),
          amount,
          currency,
          direction,
        },
      },
      nothingDone,
    });
    if (result.exception) exceptions.push(result.exception);
    if (result.warning) warnings.push(result.warning);
  }
  return decide(exceptions, warnings, input.flags);
}

/** The TransactionsApi guard for one connection's API context. */
export function createAccountDistributionGuard(api: ApiContext): AccountDistributionGuard {
  return async ({ transaction, distributions, approval }) => {
    const accounts = await api.readonly.getAccounts();
    const result = await evaluateEquityBankDistribution(api, accounts, {
      transaction,
      distributions,
      flags: {
        share_capital_change_confirmed: approval?.shareCapitalChangeConfirmed,
        dividend_over_limit_acknowledged: approval?.dividendOverLimitAcknowledged,
      },
    });
    if (!result.ok) throw new ProtectedEquityDistributionError(result.refusal);
    if (result.warnings.length > 0) approval?.onWarnings?.(result.warnings);
  };
}
