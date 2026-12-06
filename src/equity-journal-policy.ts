/**
 * Equity policy for hand-made journals: the share-capital confirmation and the
 * retained-earnings floor of `src/equity-journal-guard.ts`, applied the same
 * way wherever a journal's postings become ledger-bearing — create_journal,
 * update_journal on a draft, confirm_journal and batch_confirm_journals.
 * Returns the refusal payload (for toolError) or the advisory warnings.
 */
import type { ApiContext } from "./tools/crud-tools.js";
import type { Account } from "./types/api.js";
import { wrapUntrustedOcr } from "./mcp-json.js";
import {
  detectDividendShape,
  retainedEarningsFloor,
  shareCapitalAccountsTouched,
  type GuardPosting,
} from "./equity-journal-guard.js";
import { loadJournalsWithOpeningBalance } from "./opening-balance-journal.js";

export type EquityPolicyStage = "create" | "update" | "confirm";

export interface EquityPolicyInput {
  /** Live postings only (is_deleted dropped by the caller). */
  postings: readonly GuardPosting[];
  effective_date: string;
  cl_currencies_id?: string | null;
  share_capital_change_confirmed?: boolean;
  dividend_over_limit_acknowledged?: boolean;
  stage: EquityPolicyStage;
}

export type EquityPolicyResult =
  | { ok: true; warnings: string[] }
  | { ok: false; refusal: Record<string, unknown> };

const NOTHING_DONE: Record<EquityPolicyStage, string> = {
  create: "Nothing was written.",
  update: "The draft was not changed.",
  confirm: "The journal was not registered.",
};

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
    return {
      ok: false,
      refusal: {
        error: "Share-capital change needs owner confirmation",
        category: "share_capital_change_requires_confirmation",
        accounts: shareCapitalAccounts,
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
  const warnings: string[] = [];
  const dividendShape = detectDividendShape(input.postings, accounts, input.cl_currencies_id);
  if (!dividendShape) return { ok: true, warnings };

  const acknowledged = input.dividend_over_limit_acknowledged === true;
  let floor: ReturnType<typeof retainedEarningsFloor> | undefined;
  let unavailableReason: string | undefined;
  try {
    // The floor gates a write: read the ledger live, not from the 120 s cache
    // (another process or the UI may have registered a payout meanwhile).
    api.journals.invalidateListCache();
    const { journals } = await loadJournalsWithOpeningBalance(api);
    floor = retainedEarningsFloor(journals, accounts, input.effective_date, dividendShape.netDecrease);
  } catch (error) {
    unavailableReason = `Ledger read failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!unavailableReason && dividendShape.amountUnverified) {
    unavailableReason = "A foreign-currency debit on retained earnings has no base_amount (EUR value); pass base_amount.";
  }
  if (!unavailableReason && floor && floor.unverified_journal_ids.length > 0) {
    unavailableReason = `Journals ${floor.unverified_journal_ids.join(", ")} carry a foreign 2960/2970 posting without base_amount.`;
  }
  if (unavailableReason || !floor) {
    if (!acknowledged) {
      return {
        ok: false,
        refusal: {
          error: "Retained-earnings check unavailable for a dividend-shaped journal",
          category: "dividend_capacity_check_unavailable",
          dividend_shape: dividendShape,
          reason: wrapUntrustedOcr(unavailableReason ?? "unknown") ?? "",
          next_action: `Book a new dividend with prepare_dividend_package. ${nothingDone}`,
        },
      };
    }
    warnings.push("Dividend-shaped journal: the retained-earnings check was unavailable; booked on the owner's acknowledgement.");
  } else if (dividendShape.netDecrease > 0 && floor.balance_after < 0) {
    if (!acknowledged) {
      return {
        ok: false,
        refusal: {
          error: "Dividend exceeds retained earnings",
          category: "dividend_exceeds_retained_earnings",
          dividend_shape: dividendShape,
          retained_earnings: floor,
          details: [
            `Registered retained earnings on ${floor.as_of} are ${floor.balance_before.toFixed(2)} EUR; ` +
            `this journal reduces them by ${floor.dividend.toFixed(2)} EUR, leaving ${floor.balance_after.toFixed(2)} EUR.`,
            "ÄS §157 lg 1: a dividend may not exceed distributable profit. An unlawful payout must be returned or set off.",
            "Only registered journals count: if last year's close (D 9000 / K 2970, D 2970 / K 2960) is still a draft, register it first. " +
            "If this is not a distribution but a correction against retained earnings (prior-period error), ask the owner before acknowledging.",
          ],
          next_action: "Tell the owner now. Book a new dividend with prepare_dividend_package. To record a payout that already " +
            "happened, retry with dividend_over_limit_acknowledged: true after the owner decided how the excess is returned or set off. " +
            nothingDone,
        },
      };
    }
    warnings.push(
      `Dividend exceeds retained earnings by ${(-floor.balance_after).toFixed(2)} EUR (ÄS §157 lg 1); booked on the owner's acknowledgement. ` +
      "Document how the excess is returned or set off.",
    );
  } else {
    warnings.push(
      `Dividend-shaped journal: registered retained earnings on ${floor.as_of} cover it (${floor.balance_after.toFixed(2)} EUR left). ` +
      "This is a ledger floor only; the full ÄS §157 check (approved report, net-assets floor) is prepare_dividend_package.",
    );
  }
  return { ok: true, warnings };
}
