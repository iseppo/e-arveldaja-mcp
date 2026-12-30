import { z } from "zod";
import type { Journal } from "../types/api.js";
import { MAX_BLOCKING_JOURNALS, type AccountScope } from "./account-facts.js";
import type { Coverage } from "./coverage.js";
import { CostBasisError, units } from "./cost-basis.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { distributionTitle } from "./distribution-projection.js";
import { historicalPositionsSchema } from "./historical-positions.js";
import { exactJournalAmounts, hasCorrectionMarker, isPosting, journalBrokerNetCents } from "./journal-evidence.js";
import { movementKey } from "./movement-key.js";
import { tradeTitle } from "./opening-anomalies.js";
import { getStatementRowCashDelta } from "./statement-cash.js";

export const historicalReviewSchema = z.object({
  review_id: z.string().regex(/^[0-9a-f]{64}$/),
  owner_confirmed: z.literal(true),
  links: z.array(z.object({ journal_id: z.number().int().positive(), reference: z.string().min(1).max(128) }).strict()).max(MAX_BLOCKING_JOURNALS),
  positions: historicalPositionsSchema,
}).strict();

interface Context {
  rows: readonly AccountStatementRow[];
  journals: readonly Journal[];
  scope: AccountScope;
  income: ReadonlySet<number>;
  coverage: Pick<Coverage, "journalStates" | "of" | "groups">;
}

function sameUnits(printed: string | undefined, row: AccountStatementRow) {
  try { return !!printed && units(printed) === units(row.quantity_text ?? String(row.quantity)); }
  catch (error) {
    if (!(error instanceof CostBasisError)) throw error;
    return false;
  }
}

/** Repeated document numbers can describe distinct single movements. Never
 * infer a booking from a link, or accept an amount-only match or a bundle. */
export function referenceConflict(
  input: z.infer<typeof historicalReviewSchema>, ids: readonly number[], context: Context,
): string | undefined {
  const { rows, journals, scope, coverage, income } = context;
  const { links, positions } = input;
  if (links.length !== ids.length || new Set(links.map(l => l.reference)).size !== ids.length ||
    ids.some(id => !links.some(l => l.journal_id === id))) {
    return "Link every journal in every repeated reference group once, each to a different movement key.";
  }
  for (const { journal_id, reference } of links) {
    const matches = journals.filter(j => j.id === journal_id);
    const journal = matches[0], state = coverage.of(reference);
    const assigned = coverage.groups.filter(g => g.ids.includes(journal_id));
    const unclaimed = coverage.journalStates.get(journal_id) === "unresolved" && !assigned.length &&
      (state.state === "open" || state.state === "disputed" && state.proximityOnly && state.ids.includes(journal_id));
    const sameClaim = state.state === "booked" && state.ids.length === 1 && state.ids[0] === journal_id &&
      assigned.length === 1 && assigned[0]!.keys.length === 1 && assigned[0]!.keys[0] === reference;
    if (!unclaimed && !sameClaim) return "Movement coverage conflicts with the proposed link for journal " + journal_id + ".";
    if (matches.length !== 1 || !journal || !exactJournalAmounts(journal)) return "Cannot verify journal " + journal_id + ".";
    if (hasCorrectionMarker(journal)) return "Check the correction or reversal on journal " + journal_id + ".";
    const day = journal.effective_date.slice(0, 10), cents = journalBrokerNetCents(journal, scope);
    const source = rows.filter(r => r.reference === reference);
    const row = source[0];
    const candidates = rows.filter(r => r.ccy === "EUR" && parseLightyearDate(r.date) === day &&
      getStatementRowCashDelta(r)?.amount === cents / 100);
    const competing = journals.some(j => j.id !== journal_id && j.effective_date.slice(0, 10) === day &&
      journalBrokerNetCents(j, scope) === cents);
    if (!row || source.length !== 1 || movementKey(row) !== reference || candidates.length !== 1 || candidates[0] !== row || competing) {
      return "Journal " + journal_id + " needs one unambiguous EUR movement with the same date and signed cash.";
    }
    const other = journal.postings!.filter(p => !p.is_deleted && p.accounts_id !== scope.broker_account);
    const offset = other[0];
    if (row.fee || row.tax_amount || other.length !== 1 || !offset || offset.amount !== Math.abs(cents) / 100 ||
      offset.type !== (cents < 0 ? "D" : "C")) return "Only simple paired entries without deductions can be reviewed. Check journal " + journal_id + ".";
    const title = journal.title?.trim() ?? "", doc = String(journal.document_number).trim().replace(/^LY:/i, "").toUpperCase();
    if (row.type === "Buy" || row.type === "Sell") {
      const trade = tradeTitle(title);
      if (!doc.startsWith("OR-") || !trade || !row.isin || isCashEquivalentTicker(row.ticker) || trade.ticker !== row.ticker ||
        trade.buy !== (row.type === "Buy") || trade.buy !== (cents < 0) || !sameUnits(trade.units, row) ||
        rows.some(r => r.ticker === row.ticker && (r.type === "Buy" || r.type === "Sell") && r.isin !== row.isin) ||
        !isPosting(offset, positions.investment_account, positions.investment_dimension_id ?? null)) {
        return "Check the security, units, direction and investment posting of journal " + journal_id + ".";
      }
    } else {
      const interest = row.type === "Interest" && !row.ticker && doc.startsWith("IN-");
      const payout = (row.type === "Dividend" || row.type === "Distribution") && row.ticker && row.isin && /^(IN|DD)-/.test(doc);
      if (!(interest || payout) || cents <= 0 || !income.has(offset.accounts_id) || row.gross_amount !== cents / 100 ||
        (title !== distributionTitle(row) && !(interest && /^(interest|intress)$/i.test(title)))) {
        return "Check the income type, security and gross posting of journal " + journal_id + ".";
      }
    }
  }
}
