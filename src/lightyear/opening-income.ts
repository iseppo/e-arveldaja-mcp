import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import type { Coverage } from "./coverage.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { normalizedCurrency } from "./fx.js";
import { incomeDeductionChecks, type Evidence, type IncomeDeductionCheck } from "./income-deductions.js";
import { isPosting } from "./journal-evidence.js";
import { isMovementKey } from "./movement-key.js";
import { isActivityReference, legacyIncome } from "./numbers.js";

interface IncomeEvidence {
  scope: AccountScope;
  journals: readonly Journal[];
  journalStates: Coverage["journalStates"];
}

const MAX_JOURNAL_HINTS = 5;

function originalReference(row: AccountStatementRow) {
  const ref = row.broker_reference;
  return ref && ref !== row.reference && !isMovementKey(ref) && !isActivityReference(ref) ? ref : undefined;
}

/** Navigation hints only. Coverage still decides whether the journal books the movement. */
function journalHints(rows: readonly AccountStatementRow[], { scope, journals, journalStates }: IncomeEvidence) {
  const ids = new Map<string, Set<number>>();
  for (const row of rows) {
    const ref = originalReference(row), date = parseLightyearDate(row.date);
    if (ref && isStrictDate(date)) ids.set(date + "/" + ref, new Set());
  }
  for (const journal of journals) {
    const { id, document_number: document } = journal;
    if (!id || !Number.isSafeInteger(id) || id < 0 || journal.registered !== true || journal.is_deleted ||
      journalStates.get(id) === "excluded" || typeof document !== "string" || !legacyIncome(document)) continue;
    const matches = ids.get(journal.effective_date.slice(0, 10) + "/" + document.replace(/^LY:/, ""));
    if (matches && journal.postings?.some(p => isPosting(p, scope.broker_account, scope.broker_dimension_id))) matches.add(id);
  }
  return ids;
}

/** Display the income page in statement order, preserving even amounts that do not reconcile. */
export function openingIncomeDetails(rows: readonly AccountStatementRow[], evidence?: IncomeEvidence, checks?: ReadonlyMap<AccountStatementRow, IncomeDeductionCheck>) {
  const hints = evidence && journalHints(rows, evidence);
  return rows.map(row => {
    const date = parseLightyearDate(row.date), currency = normalizedCurrency(row.ccy);
    const ref = originalReference(row);
    const ids = ref && hints?.get(date + "/" + ref);
    return {
      reference: sandboxExternalText(row.reference),
      ...(ref ? { broker_reference: sandboxExternalText(ref) } : {}),
      ...(ids && ids.size ? {
        same_reference_journal_ids: [...ids].sort((a, b) => a - b).slice(0, MAX_JOURNAL_HINTS),
        same_reference_journal_count: ids.size,
        ...(ids.size > 1 ? { same_reference_ambiguous: true } : {}),
        ...(ids.size > MAX_JOURNAL_HINTS ? { same_reference_truncated: true } : {}),
      } : {}),
      date: isStrictDate(date) ? date : sandboxExternalText(date),
      type: row.type,
      ...(row.ticker ? { ticker: sandboxExternalText(row.ticker) } : {}),
      currency: /^[A-Z]{3}$/.test(currency) ? currency : sandboxExternalText(row.ccy),
      gross_amount: row.gross_amount,
      net_amount: row.net_amount,
      tax_amount: row.tax_amount,
      fee: row.fee,
      ...(checks?.has(row) ? { deduction_check: checks.get(row) } : {}),
    };
  });
}

/** Count statement payments, not movement keys. Some covered payments are absent from every page. */
export function openingIncomeReview(selected: readonly AccountStatementRow[], page: readonly AccountStatementRow[],
  evidence: IncomeEvidence, deductions: Omit<Evidence, "scope" | "journalStates">, unbooked: ReadonlySet<AccountStatementRow>) {
  const checks = incomeDeductionChecks(selected, { ...evidence, ...deductions });
  const summary = {
    checked: 0, matched_eur: 0, consistent_usd: 0, review: 0,
    net_only: 0, fx_amount_unverified: 0, original_reference_unavailable: 0, no_linked_entry: 0, date_mismatch: 0, linked_separate: 0,
  };
  // A single movement may carry several payments with distinct deductions.
  const byRow = new Map<AccountStatementRow, IncomeDeductionCheck>();
  const covered = [];
  let coveredCount = 0;
  for (const [index, check] of checks.entries()) {
    if (!check) continue;
    summary.checked++;
    summary[check.status]++;
    if (check.status === "review") {
      const reason = check.reason;
      if (reason === "net_only" || reason === "fx_amount_unverified" || reason === "original_reference_unavailable" ||
        reason === "no_linked_entry" || reason === "date_mismatch") summary[reason]++;
    } else if ([check.tax, check.fee].some(charge => charge?.journal_id && charge.journal_id !== check.receipt_journal_id)) {
      summary.linked_separate++;
    }
    const row = selected[index]!;
    byRow.set(row, check);
    if (check.status === "review" && !unbooked.has(row)) {
      coveredCount++;
      if (covered.length < MAX_JOURNAL_HINTS) {
        const date = parseLightyearDate(row.date), ref = originalReference(row);
        covered.push({
          date: isStrictDate(date) ? date : sandboxExternalText(date), reason: check.reason,
          ...(check.receipt_journal_id && { receipt_journal_id: check.receipt_journal_id }),
          ...(check.receipt_journal_date && { receipt_journal_date: check.receipt_journal_date }),
          ...(check.receipt_hint && { receipt_hint: check.receipt_hint }),
          ...(ref && { broker_reference: sandboxExternalText(ref) }),
        });
      }
    }
  }
  return {
    income_deduction_summary: { ...summary, ...(coveredCount > 0 && { covered_review_count: coveredCount, covered_review_sample: covered }) },
    not_booked_income: openingIncomeDetails(page, evidence, byRow),
  };
}
