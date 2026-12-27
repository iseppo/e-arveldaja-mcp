import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import type { Coverage } from "./coverage.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { normalizedCurrency } from "./fx.js";
import { isPosting } from "./journal-evidence.js";
import { isMovementKey } from "./movement-key.js";
import { legacyIncome } from "./numbers.js";

interface IncomeEvidence {
  scope: AccountScope;
  journals: readonly Journal[];
  journalStates: Coverage["journalStates"];
}

const MAX_JOURNAL_HINTS = 5;

/** Navigation hints only. Coverage still decides whether the journal books the movement. */
function journalHints(rows: readonly AccountStatementRow[], { scope, journals, journalStates }: IncomeEvidence) {
  const ids = new Map<string, Set<number>>();
  for (const row of rows) {
    const ref = row.broker_reference, date = parseLightyearDate(row.date);
    if (ref && ref !== row.reference && !isMovementKey(ref) && isStrictDate(date)) ids.set(date + "/" + ref, new Set());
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
export function openingIncomeDetails(rows: readonly AccountStatementRow[], evidence?: IncomeEvidence) {
  const hints = evidence && journalHints(rows, evidence);
  return rows.map(row => {
    const date = parseLightyearDate(row.date), currency = normalizedCurrency(row.ccy);
    const ids = row.broker_reference && hints?.get(date + "/" + row.broker_reference);
    return {
      reference: sandboxExternalText(row.reference),
      ...(row.broker_reference && row.broker_reference !== row.reference ? { broker_reference: sandboxExternalText(row.broker_reference) } : {}),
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
    };
  });
}
