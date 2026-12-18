/**
 * Equity policy for hand-made bookings: the share-capital confirmation and the
 * retained-earnings floor of `src/equity-journal-guard.ts`, applied the same
 * way wherever postings on equity become ledger-bearing — create_journal,
 * update_journal on a draft, confirm_journal, batch_confirm_journals, and the
 * `accounts` rows of a bank-transaction registration.
 * Returns the refusal payload (for toolError) or the advisory warnings.
 */
import type { ApiContext } from "./tools/crud-tools.js";
import type { Account, Journal, TransactionDistribution } from "./types/api.js";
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
import { SalaryPaymentRefusedError, salaryBankConfirmCheck } from "./banking/salary-payment-guard.js";
import { PlanStoreError, planHandleExpiresAt } from "./plan-store.js";
import type { RuntimeSafetyContext } from "./runtime-safety-context.js";
import {
  consumeEquityException,
  issueEquityException,
  type EquityExceptionBinding,
  type EquityExceptionCategory,
} from "./equity-exception-plan.js";

export type EquityPolicyStage = "create" | "update" | "confirm" | "bank";

// Per-connection FIFO over an equity booking's floor check, registration and
// cache invalidation (Astra rr1 A1): two concurrent payouts must not both
// pass a check that read the ledger before either registered. Taken only by
// bookings the guards apply to, so ordinary bookings never wait. Covers this
// process only; the UI and other processes stay outside it.
const equityLockTails = new Map<string, Promise<void>>();

/** Take the connection's equity lock when `needed`; returns its release (a no-op when not taken). */
export async function acquireEquityLock(api: Pick<ApiContext, "journals">, needed: boolean): Promise<() => void> {
  if (!needed) return () => {};
  const key = api.journals.connectionFingerprint || "__unscoped_equity__";
  const previous = equityLockTails.get(key) ?? Promise.resolve();
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const tail = previous.then(() => gate);
  equityLockTails.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    open();
    if (equityLockTails.get(key) === tail) equityLockTails.delete(key);
  };
}

/** Run `run` under the connection's equity lock when `needed`. */
export async function withEquityLock<T>(api: Pick<ApiContext, "journals">, needed: boolean, run: () => Promise<T>): Promise<T> {
  const release = await acquireEquityLock(api, needed);
  try {
    return await run();
  } finally {
    release();
  }
}

/** Equity outside retained earnings and share capital cannot be verified by the retained-earnings floor. */
function reserveAccounts(accounts: readonly Account[]): Set<number> {
  const retained = retainedEarningsAccounts(accounts);
  const equity = accounts.filter(a => a.account_type_est === "Omakapital" && !retained.has(a.id));
  const capital = new Set(shareCapitalAccountsTouched(equity.map(a => ({ accounts_id: a.id })), accounts));
  return new Set(equity.filter(a => !capital.has(a.id)).map(a => a.id));
}

function reservePayout(nothingDone: string): EquityException {
  const category = "reserve_payout_requires_review";
  return {
    category, flag: "equity_review_acknowledged",
    refusal: {
      category,
      error: "The retained earnings check cannot verify a reserve payout or a transfer from reserves to retained earnings.",
      next_action: `Have the accountant verify the reserve and source documents. Use equity_review_acknowledged only after owner approval. ${nothingDone}`,
    },
    acceptedWarning: "Owner acknowledged the reviewed reserve release.",
  };
}

/** Serialize any movement on these accounts, including credits supporting a later payout. */
export function equityJournalGuardApplies(
  postings: readonly GuardPosting[],
  accounts: readonly Account[],
  _currency: string | null | undefined,
): boolean {
  const retained = retainedEarningsAccounts(accounts);
  const reserves = reserveAccounts(accounts);
  return shareCapitalAccountsTouched(postings, accounts).length > 0 ||
    postings.some(p => retained.has(p.accounts_id) || reserves.has(p.accounts_id));
}

/** Serialize reserve and retained movements in both directions, including credits supporting a payout. */
function equityBankGuardApplies(
  accounts: readonly Account[],
  distributions: readonly TransactionDistribution[],
): boolean {
  const rows = distributions.filter(d => d.related_table === "accounts" && typeof d.related_id === "number");
  if (shareCapitalAccountsTouched(rows.map(row => ({ accounts_id: row.related_id!, type: "C" as const, amount: row.amount })), accounts).length > 0) return true;
  const retained = retainedEarningsAccounts(accounts);
  const reserves = reserveAccounts(accounts);
  return rows.some(row => retained.has(row.related_id!) || reserves.has(row.related_id!));
}

export interface EquityPolicyFlags {
  share_capital_change_confirmed?: boolean;
  dividend_over_limit_acknowledged?: boolean;
  equity_review_acknowledged?: boolean;
  /** Single-use handle from the refusal; a flag counts only together with it. */
  equity_exception_handle?: string;
}

type EquityJournalMaterial = Pick<Journal, "clients_id" | "subclients_id" | "currency_rate" | "document_number"> & {
  postings: Readonly<Journal["postings"]>;
};

// Unlike the limited-VAT net signature, an exception approves the exact
// allocation, including the original currency amount and each dimension.
function equityJournalSignature(journal: EquityJournalMaterial): string[] {
  return [
    JSON.stringify([journal.clients_id, journal.subclients_id, journal.currency_rate, journal.document_number]),
    ...journal.postings.filter(p => !p.is_deleted).map(p => JSON.stringify([
      p.accounts_id, p.accounts_dimensions_id, p.type, p.amount, p.base_amount, p.cl_currencies_id, p.currency_rate,
      p.projects_project_id, p.projects_location_id, p.projects_person_id,
    ])).sort(),
  ];
}

export interface EquityPolicyInput extends EquityPolicyFlags, EquityJournalMaterial {
  effective_date: string;
  cl_currencies_id?: string | null;
  stage: Exclude<EquityPolicyStage, "bank">;
  /** Journal id (update/confirm); null for create. */
  entity_id?: number | null;
}

/** prepare_dividend_package's key: DIV-<YYYY-MM-DD>-<client id>. */
const DIVIDEND_PACKAGE_NUMBER = /^DIV-\d{4}-\d{2}-\d{2}-\d+$/u;

export type EquityPolicyResult =
  | { ok: true; warnings: string[]; /** Owner exceptions accepted with a valid handle (for the audit log). */ exceptions: string[] }
  | { ok: false; refusal: Record<string, unknown> };

const NOTHING_DONE: Record<EquityPolicyStage, string> = {
  create: "Nothing was written.",
  update: "The draft was not changed.",
  confirm: "The journal was not registered.",
  bank: "The transaction was not registered.",
};

type ExceptionCategory = EquityExceptionCategory;

/** One owner exception the bookings need, with its refusal and the warning once accepted. */
interface EquityException {
  category: ExceptionCategory;
  floor?: EquityExceptionBinding["floor"];
  flag: keyof EquityPolicyFlags;
  refusal: Record<string, unknown>;
  acceptedWarning?: string;
  /** The refusal text offers no flag/handle retry (a prepare_dividend_package draft: delete and re-prepare instead). */
  noAcknowledgementAdvice?: boolean;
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
  args: {
    effectiveDate: string; netDecrease: number; unverifiedReason?: string; evidence: Record<string, unknown>; nothingDone: string;
    /** The draft is prepare_dividend_package's own (DIV-<date>-<client>): the remedy is the books, not a new package. */
    dividendPackageDraft?: boolean;
    reserveAllocation?: boolean;
  },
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
  // A transfer within equity may lower distributable earnings, but is not a dividend.
  if (args.reserveAllocation && floor && !unavailableReason) {
    if (floor.balance_after >= 0 && !floor.later_shortfall) return {};
    const category = "reserve_allocation_requires_review";
    return { exception: {
      category, flag: "equity_review_acknowledged",
      floor: [floor.balance_before, floor.balance_after, floor.later_shortfall?.date ?? null, floor.later_shortfall?.balance_after ?? null],
      refusal: {
        category, retained_earnings: floor,
        error: "The reserve allocation leaves negative retained earnings on this or a later date.",
        next_action: `Review the allocation with the accountant and owner before using equity_review_acknowledged. ${args.nothingDone}`,
      },
      acceptedWarning: "Owner acknowledged the reviewed reserve allocation.",
    } };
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
  // Any dividend shape on books already below zero is held, even when the same
  // journal nets the payout with a credit on 2960/2970 (Fable A1): booked as
  // two journals the payout would be held too.
  const lowest = floor.later_shortfall?.balance_after ?? floor.balance_after;
  if (lowest < 0) {
    const laterOnly = floor.balance_after >= 0;
    const category = laterOnly ? "later_retained_earnings_shortfall" : "dividend_exceeds_retained_earnings";
    return {
      exception: {
        category,
        floor: [floor.balance_before, floor.balance_after,
          floor.later_shortfall?.date ?? null, floor.later_shortfall?.balance_after ?? null],
        flag: "dividend_over_limit_acknowledged",
        refusal: {
          error: laterOnly ? "Later registered entries would leave negative retained earnings" : "Dividend exceeds retained earnings",
          category,
          ...args.evidence,
          retained_earnings: floor,
          details: [
            `Registered retained earnings on ${floor.as_of} are ${floor.balance_before.toFixed(2)} EUR; ` +
            (floor.dividend > 0
              ? `this booking reduces them by ${floor.dividend.toFixed(2)} EUR, leaving ${floor.balance_after.toFixed(2)} EUR.`
              : `this booking pays out of them while they stay below zero (${floor.balance_after.toFixed(2)} EUR after it).`),
            ...(floor.later_shortfall
              ? [`With later registered entries the balance would fall to ${lowest.toFixed(2)} EUR on ${floor.later_shortfall.date}.`]
              : []),
            laterOnly ? "The earnings balance covers the proposed debit on its date. Review the later loss or distribution with the owner."
              : "ÄS §157 lg 1: a dividend may not exceed distributable profit. An unlawful payout must be returned or set off.",
            "Only registered journals count: if last year's close (D 9000 / K 2970, D 2970 / K 2960) is still a draft, register it first. " +
            "If this is not a distribution but a correction against retained earnings (prior-period error), ask the owner before acknowledging.",
          ],
          next_action: (args.dividendPackageDraft
            ? "Tell the owner now. This draft is prepare_dividend_package's own: register the previous financial year's close " +
              "(D 9000 / K 2970, D 2970 / K 2960) first through prepare_year_end_close: after the owner approves, confirm verified existing close drafts, " +
              "otherwise let e-arveldaja's annual report book the close, or use that tool's approved outside-e-arveldaja fallback with a fresh plan. " +
              "Never book the close by hand with create_journal. Do not confirm this draft later on its old capacity check: once the close is registered, " +
              "delete it after the owner approves and run prepare_dividend_package again (fresh preview with the full capacity check, execute after approval). " +
              "If the approved report does not cover the dividend, delete this draft. "
            : laterOnly ? "Review the subsequent entries with the owner before acknowledging the later shortfall. "
            : "Tell the owner now. Book a new dividend with prepare_dividend_package. To record a payout that already " +
              "happened, retry with dividend_over_limit_acknowledged: true after the owner decided how the excess is returned or set off. ") +
            args.nothingDone,
        },
        ...(args.dividendPackageDraft ? { noAcknowledgementAdvice: true } : {}),
        acceptedWarning: laterOnly
          ? `Owner acknowledged a later retained earnings shortfall of ${(-lowest).toFixed(2)} EUR on ${floor.later_shortfall!.date}.`
          : `Dividend exceeds retained earnings by ${(-floor.balance_after).toFixed(2)} EUR (ÄS §157 lg 1); booked on the owner's acknowledgement. ` +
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

const PACKAGE_DRAFT_EXCEPTION_DETAIL =
  "A prepare_dividend_package draft is not confirmed with the acknowledgement or a handle: after owner approval delete it and run prepare_dividend_package again.";
const HANDLE_NEXT_ACTION =
  "After the owner confirms, retry the same call with the flag and the equity_exception_handle from this refusal " +
  "(single use, valid 10 minutes, only for these postings).";

/**
 * Accept the exceptions only when every flag is set AND the single-use handle
 * a refusal issued for exactly these bookings comes back. Otherwise refuse the
 * first unflagged exception (others under additional_exceptions) with a fresh handle.
 */
function decide(
  exceptions: readonly EquityException[],
  warnings: string[],
  flags: EquityPolicyFlags,
  runtime: RuntimeSafetyContext | undefined,
  scope: Omit<EquityExceptionBinding, "categories" | "floor">,
): EquityPolicyResult {
  if (exceptions.length === 0) return { ok: true, warnings, exceptions: [] };
  const floor = exceptions.find(exception => exception.floor)?.floor;
  const binding: EquityExceptionBinding = {
    categories: exceptions.map(exception => exception.category), ...scope,
    ...(floor ? { floor } : {}),
  };
  const noAcknowledgementAdvice = exceptions.some(exception => exception.noAcknowledgementAdvice);
  const refuse = (primary: EquityException, extra: Record<string, unknown> = {}): EquityPolicyResult => {
    const others = exceptions.filter(exception => exception !== primary).map(exception => exception.refusal);
    let handleFields: Record<string, unknown> = {};
    if (runtime) {
      try {
        const handle = issueEquityException(runtime, binding);
        handleFields = { equity_exception_handle: handle, equity_exception_expires_at: planHandleExpiresAt(handle) };
      } catch (error) {
        if (!(error instanceof PlanStoreError)) throw error;
        handleFields = { equity_exception_unavailable: error.code };
      }
    }
    return {
      ok: false,
      refusal: {
        ...primary.refusal,
        ...(others.length > 0 ? { additional_exceptions: others } : {}),
        ...(noAcknowledgementAdvice && extra.exception_detail !== undefined
          ? { ...extra, exception_detail: PACKAGE_DRAFT_EXCEPTION_DETAIL }
          : extra),
        ...handleFields,
        // Text only: the guard and the handle are unchanged, but a package draft's
        // refusal points to delete + a fresh prepare_dividend_package, never to a retry.
        next_action: noAcknowledgementAdvice
          ? String(primary.refusal.next_action)
          : `${String(primary.refusal.next_action)} ${HANDLE_NEXT_ACTION}`,
      },
    };
  };
  const unflagged = exceptions.find(exception => flags[exception.flag] !== true);
  if (unflagged) return refuse(unflagged);
  const primary = exceptions[0]!;
  if (!runtime) {
    return {
      ok: false,
      refusal: {
        error: "Equity exception approval runtime unavailable",
        category: "runtime_safety_context_required",
        exceptions: binding.categories,
        mutation_occurred: false,
      },
    };
  }
  if (flags.equity_exception_handle === undefined) {
    return refuse(primary, {
      exception_detail: "The flag alone is not accepted; pass the equity_exception_handle from this refusal after the owner confirmed.",
    });
  }
  let outcome: "ok" | "mismatch";
  try {
    outcome = consumeEquityException(runtime, flags.equity_exception_handle, binding);
  } catch (error) {
    if (!(error instanceof PlanStoreError)) throw error;
    return refuse(primary, { handle_error: error.code, exception_detail: `The equity_exception_handle was not accepted: ${error.message}` });
  }
  if (outcome === "mismatch") {
    return refuse(primary, {
      handle_error: "equity_exception_mismatch",
      exception_detail: "The postings, date, currency, step, exception or retained-earnings balances have changed. The old handle is used up.",
    });
  }
  for (const exception of exceptions) {
    if (exception.acceptedWarning) warnings.push(exception.acceptedWarning);
  }
  return { ok: true, warnings, exceptions: binding.categories };
}

export async function evaluateEquityJournalPolicy(
  api: ApiContext,
  accounts: readonly Account[],
  input: EquityPolicyInput,
  runtime?: RuntimeSafetyContext,
): Promise<EquityPolicyResult> {
  const nothingDone = NOTHING_DONE[input.stage];
  // A live 2026 incident: an agent "corrected" correct 2018 share-capital
  // entries it read without the opening journal, and booked a paid dividend
  // over retained earnings.
  const shareCapitalAccounts = shareCapitalAccountsTouched(input.postings, accounts);
  const warnings: string[] = [];
  const exceptions: EquityException[] = [];
  if (shareCapitalAccounts.length > 0) exceptions.push(shareCapitalException(shareCapitalAccounts, nothingDone));
  const reserves = reserveAccounts(accounts);
  const retained = retainedEarningsAccounts(accounts);
  const destinations = new Set(accounts.filter(a => a.account_type_est === "Varad" || a.account_type_est === "Kohustused").map(a => a.id));
  const debit = (p: GuardPosting) => (p.type === "D") !== ((p.base_amount ?? p.amount) < 0);
  if (input.postings.some(p => reserves.has(p.accounts_id) && debit(p)) &&
      input.postings.some(p => (destinations.has(p.accounts_id) || retained.has(p.accounts_id)) && !debit(p))) exceptions.push(reservePayout(nothingDone));
  const dividendShape = detectDividendShape(input.postings, accounts, input.cl_currencies_id, reserves);
  if (dividendShape) {
    const result = await dividendFloor(api, accounts, {
      effectiveDate: input.effective_date,
      netDecrease: dividendShape.netDecrease,
      unverifiedReason: dividendShape.amountUnverified
        ? "A foreign-currency debit on retained earnings has no base_amount (EUR value); pass base_amount."
        : undefined,
      evidence: { dividend_shape: dividendShape },
      nothingDone,
      dividendPackageDraft: DIVIDEND_PACKAGE_NUMBER.test(input.document_number ?? ""),
      reserveAllocation: input.postings.every(p => retained.has(p.accounts_id) || reserves.has(p.accounts_id))
        && !DIVIDEND_PACKAGE_NUMBER.test(input.document_number ?? ""),
    });
    if (result.exception) exceptions.push(result.exception);
    if (result.warning) warnings.push(result.warning);
  }
  return decide(exceptions, warnings, input, runtime, {
    stage: input.stage,
    entity_id: input.entity_id ?? null,
    effective_date: input.effective_date,
    currency: (input.cl_currencies_id || "EUR").toUpperCase(),
    posting_signature: equityJournalSignature(input),
  });
}

/** Caller holds both locks through the subsequent reversal. Removing a credit reduces all later balances. */
export async function evaluateJournalRemoval(
  api: ApiContext, journal: Journal, stage: "invalidate_journal" | "delete_journal" | "invalidate_transaction",
  entityId: number, flags: EquityPolicyFlags, runtime?: RuntimeSafetyContext,
): Promise<EquityPolicyResult> {
  const clear: EquityPolicyResult = { ok: true, exceptions: [], warnings: [] };
  if (!journal.registered || journal.is_deleted) return clear;
  const accounts = await api.readonly.getAccounts();
  const unavailable: EquityPolicyResult = { ok: false, refusal: {
    error: "Could not verify retained earnings after removing this journal.",
    category: "dividend_capacity_check_unavailable",
    next_action: "Check the registered journal, its EUR amounts and ledger with the accountant. Nothing was changed.",
  } };
  if (!journal.id || !journal.postings?.length || !journal.effective_date) return unavailable;
  const credit = retainedEarningsFloor([journal], accounts, journal.effective_date, 0);
  if (credit.unverified_journal_ids.length || !Number.isFinite(credit.balance_before)) return unavailable;
  if (credit.balance_before <= 0) return clear;
  api.journals.invalidateListCache();
  const { journals } = await loadJournalsWithOpeningBalance(api);
  if (!journals.some(j => j.id === journal.id && j.registered && !j.is_deleted)) return unavailable;
  const floor = retainedEarningsFloor(journals, accounts, journal.effective_date, credit.balance_before);
  if (floor.unverified_journal_ids.length || !Number.isFinite(floor.balance_after)) return unavailable;
  if (floor.balance_after >= 0 && !floor.later_shortfall) return clear;
  const category = floor.balance_after < 0 ? "retained_earnings_shortfall" : "later_retained_earnings_shortfall";
  return decide([{
    category, flag: "equity_review_acknowledged",
    floor: [floor.balance_before, floor.balance_after, floor.later_shortfall?.date ?? null, floor.later_shortfall?.balance_after ?? null],
    refusal: {
      category, retained_earnings: floor, journal_id: journal.id,
      error: "Removing this journal would leave negative retained earnings.",
      next_action: "Review dependent entries and the correction with the accountant. Use equity_review_acknowledged only after owner approval. Nothing was changed.",
    },
    acceptedWarning: "Owner acknowledged the retained earnings shortfall on reversal.",
  }], [], flags, runtime, {
    stage, entity_id: entityId, effective_date: journal.effective_date,
    currency: (journal.cl_currencies_id || "EUR").toUpperCase(),
    posting_signature: [`journal:${journal.id}`, ...equityJournalSignature(journal)],
  });
}

/** Transaction fields the bank guard reads (a live row or a reviewed snapshot). */
export interface EquityBankTransaction {
  clients_id?: number | null;
  target_client_id?: number | null;
  accounts_id?: number | null;
  accounts_dimensions_id?: number | null;
  bank_accounts_id?: number | null;
  amount?: number | null;
  base_amount?: number | null;
  currency_rate?: number | null;
  date?: string | null;
  description?: string | null;
  cl_currencies_id?: string | null;
  /** Read by the salary-payment check only (B5). */
  status?: string | null;
  is_deleted?: boolean | null;
  ref_number?: string | null;
  bank_ref_number?: string | null;
  /** The row's text when `description` is withheld for direction (an unverified CAMT marker). */
  unverified_description?: string | null;
}

export interface EquityBankApproval {
  shareCapitalChangeConfirmed?: boolean;
  dividendOverLimitAcknowledged?: boolean;
  equityReviewAcknowledged?: boolean;
  /** The equity_exception_handle from the refusal (never sent to the API). */
  exceptionHandle?: string;
  /** Receives the warnings and the accepted exceptions of an accepted registration. */
  onAccepted?: (accepted: { warnings: string[]; exceptions: string[] }) => void;
}

/**
 * Guard TransactionsApi.confirm calls before writing; throws ProtectedEquityDistributionError, or
 * SalaryPaymentRefusedError for a salary payment registered to the payroll liability (B5).
 * Resolves to the equity lock's release: the caller holds it through registration and cache
 * invalidation and calls it afterwards (a no-op when the guards did not apply). `accounts` is the
 * chart the guard read, so a refused registration is explained without another read.
 */
export type AccountDistributionGuard = (input: {
  transactionId: number;
  transaction: EquityBankTransaction;
  distributions: readonly TransactionDistribution[];
  approval?: EquityBankApproval;
}) => Promise<{ release: () => void; accounts: readonly Account[] }>;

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
 * EUR value. Money in to 2960/2970 passes unless its 2960/2970 rows net to a decrease (storno).
 */
export async function evaluateEquityBankDistribution(
  api: ApiContext,
  accounts: readonly Account[],
  input: {
    transactionId: number;
    transaction: EquityBankTransaction;
    distributions: readonly TransactionDistribution[];
    flags: EquityPolicyFlags;
  },
  runtime?: RuntimeSafetyContext,
): Promise<EquityPolicyResult> {
  const rows = input.distributions.filter(d => d.related_table === "accounts" && typeof d.related_id === "number");
  const warnings: string[] = [];
  if (rows.length === 0) return { ok: true, warnings, exceptions: [] };
  const nothingDone = NOTHING_DONE.bank;
  const exceptions: EquityException[] = [];
  const shareCapitalAccounts = shareCapitalAccountsTouched(
    rows.map(row => ({ accounts_id: row.related_id!, type: "C" as const, amount: row.amount })), accounts);
  if (shareCapitalAccounts.length > 0) exceptions.push(shareCapitalException(shareCapitalAccounts, nothingDone));
  const retained = retainedEarningsAccounts(accounts);
  const direction = bankTransactionDirection({ description: input.transaction.description });
  // Money in to 2960/2970 passes unless its 2960/2970 rows net to a decrease (negative storno rows
  // larger than the positive ones): that net debits 2960/2970 like a payout.
  const incoming = direction === "incoming";
  const reserves = reserveAccounts(accounts);
  if (rows.some(row => reserves.has(row.related_id!) && (!incoming || row.amount < 0))) exceptions.push(reservePayout(nothingDone));
  const retainedRows = rows.filter(row => retained.has(row.related_id!));
  const payoutRows = !incoming || roundMoney(retainedRows.reduce((sum, row) => sum + row.amount, 0)) < 0 ? retainedRows : [];
  if (payoutRows.length > 0) {
    const currency = (input.transaction.cl_currencies_id || "EUR").toUpperCase();
    const net = roundMoney(payoutRows.reduce((sum, row) => sum + (incoming ? -row.amount : row.amount), 0));
    // Unknown direction: read the rows the way that lowers 2960/2970 (Fable A2), so a negative
    // row on a row that is really money in is not taken as an increase.
    const amount = direction === "unknown" ? Math.abs(net) : net;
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
  return decide(exceptions, warnings, input.flags, runtime, {
    stage: "bank",
    entity_id: input.transactionId,
    effective_date: input.transaction.date ?? "",
    currency: (input.transaction.cl_currencies_id || "EUR").toUpperCase(),
    posting_signature: [
      JSON.stringify([direction, input.transaction.clients_id, input.transaction.target_client_id,
        input.transaction.accounts_id, input.transaction.accounts_dimensions_id, input.transaction.bank_accounts_id,
        input.transaction.amount, input.transaction.base_amount, input.transaction.currency_rate]),
      ...input.distributions.map(row => JSON.stringify([
        row.related_table, row.related_id, row.related_sub_id, row.amount,
      ])).sort(),
    ],
  });
}

/**
 * The TransactionsApi guard for one connection's API context. A refusal issues an
 * equity_exception_handle only when the caller passed `approval` (confirm_transaction,
 * which returns it); automatic bank flows never see the handle, so none is stored for them.
 */
export function createAccountDistributionGuard(api: ApiContext, runtime?: RuntimeSafetyContext): AccountDistributionGuard {
  return async ({ transactionId, transaction, distributions, approval }) => {
    const accounts = await api.readonly.getAccounts({ fresh: true });
    // B5: a salary payment is never registered to the payroll liability; checked before the equity guards.
    const salary = await salaryBankConfirmCheck(api, accounts, { ...transaction, id: transactionId }, distributions);
    if (salary.refusal) throw new SalaryPaymentRefusedError(salary.refusal);
    const release = await acquireEquityLock(api, equityBankGuardApplies(accounts, distributions));
    try {
      const result = await evaluateEquityBankDistribution(api, accounts, {
        transactionId,
        transaction,
        distributions,
        flags: {
          share_capital_change_confirmed: approval?.shareCapitalChangeConfirmed,
          dividend_over_limit_acknowledged: approval?.dividendOverLimitAcknowledged,
          equity_review_acknowledged: approval?.equityReviewAcknowledged,
          equity_exception_handle: approval?.exceptionHandle,
        },
      }, approval === undefined ? undefined : runtime);
      if (!result.ok) throw new ProtectedEquityDistributionError(result.refusal);
      approval?.onAccepted?.({ warnings: [...salary.warnings, ...result.warnings], exceptions: result.exceptions });
      return { release, accounts };
    } catch (error) {
      release();
      throw error;
    }
  };
}
