import { toMcpJson } from "../mcp-json.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";
import type { Coverage, EntryQuestion } from "../lightyear/coverage.js";
import type { OpeningReplayFailure } from "../lightyear/usd-pool.js";

export interface HistoricalCloseEvidence {
  source: "getBalanceHistory";
  date: string;
  eur_cash: number;
  eur_savings: number;
  usd_holding: number;
  replay_failure?: OpeningReplayFailure;
}

/** What the broker ledger carries beyond the EUR position, or why that cannot be established. */
export type OpeningCarryingValue =
  | { books_carrying_value: number; carrying_value_difference: number; carrying_value_basis: { broker_balance_eur: number; lightyear_eur_cash: number }; historical_close?: HistoricalCloseEvidence }
  | { carrying_value_unavailable: { reason: "journals_unreadable" | "unregistered_drafts" | "opening_balance_unattributed" | "eur_replay_unproven" | "other_currency_cash" | "posting_eur_amount_unverified" | "broker_ledger_missing"; message: string; replay_failure?: OpeningReplayFailure } };

interface Decision {
  reason?: string;
  question?: EntryQuestion;
  proximity: Set<string>;
}

/** Never change coverage. Only the first opening backed by a verified close
 * can leave mere journal proximity for the owner's review of the full history. */
export function openingDecision(input: {
  historical: boolean;
  carrying: OpeningCarryingValue;
  coverage: Coverage;
  references: string[];
  unverified: string[];
  previousDay?: string;
  newlyUnverified: boolean;
  startIssue?: string;
  showQuestion: boolean;
}): Decision {
  const { historical, carrying, coverage, unverified, previousDay } = input;
  const reasons: string[] = [];
  const proximity = new Set<string>();
  if ("carrying_value_unavailable" in carrying) {
    if (historical || input.newlyUnverified) {
      const skip = unverified.length ? " and setting the start would skip unverified movements" : "";
      reasons.push(`The carrying value cannot be compared${skip}. ${carrying.carrying_value_unavailable.message}`);
    }
  } else if (carrying.carrying_value_difference !== 0 && (historical || unverified.length)) {
    reasons.push(`The books differ from the opening by ${carrying.carrying_value_difference} EUR and ${unverified.length} movement(s) are unverified.`);
  }
  if (input.startIssue && !("carrying_value_difference" in carrying && carrying.carrying_value_difference === 0)) {
    reasons.push(input.startIssue);
  }
  if (!historical || previousDay || !("historical_close" in carrying) || carrying.carrying_value_difference !== 0) {
    return { reason: reasons.length ? reasons.join(" ") : undefined, proximity };
  }

  const unverifiedKeys = new Set(unverified);
  const ids = new Set<number>();
  let disputed = 0;
  for (const key of new Set([...input.references, ...coverage.movements.keys()])) {
    const state = coverage.of(key);
    if (state.state !== "disputed") continue;
    if (state.proximityOnly) {
      if (unverifiedKeys.has(key)) proximity.add(key);
      continue;
    }
    disputed++;
    for (const id of state.ids) ids.add(id);
  }
  const incomplete = coverage.groups.filter(group => group.incomplete || group.changed?.length);
  if (!disputed && !incomplete.length) return { proximity };
  for (const group of incomplete) for (const id of group.ids) ids.add(id);
  reasons.push(`${disputed} disputed movement(s) and ${incomplete.length} incomplete or changed group(s)${ids.size ? " involving journal(s) " + [...ids].slice(0, 10).join(", ") : ""}.`);
  const questions = coverage.questions.filter(q => ids.has(q.journal_id));
  const question = questions.find(q => Buffer.byteLength(toMcpJson(q)) < RESPONSE_BUDGETS.normal.hard);
  if (question && input.showQuestion) {
    reasons.push("Review needs_decision with the owner before answering with own_entries.");
    return { reason: reasons.join(" "), question, proximity };
  }
  if (question) reasons.push("Repeat the preview without not_booked filters or paging to see the journal question.");
  else if (questions.length) reasons.push(`The full journal question is too large to display. Compare journal ${questions[0]!.journal_id} (get_journal) with the original statement and resolve differences before retrying.`);
  else reasons.push("Compare the affected movements with the original statement and existing journals. Resolve any missing or changed records before retrying.");
  return { reason: reasons.join(" "), proximity };
}
