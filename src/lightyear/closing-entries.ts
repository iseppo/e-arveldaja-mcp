import type { Journal } from "../types/api.js";
import type { BookedGroup, Coverage } from "./coverage.js";
import { feeMethodOn, type FeePolicy } from "./fee-method.js";
import { balancedEuroPostings, canonicalPoolPostings, hasCorrectionMarker, isEurJournal, isPosting, samePostings } from "./journal-evidence.js";
import type { LightyearActivity } from "./mcp-activity.js";
import { monthEnd, monthlyEvidence } from "./monthly-mixed.js";
import { memberHash } from "./movement-key.js";
import type { Movement } from "./movements.js";
import { baseNumber, claimOf, hasStatementPrefix, legacyNumber } from "./numbers.js";
import type { RebuildAccounts } from "./rebuild.js";
import type { TradeCommand } from "./trade-projection.js";

export interface MonthlyInput {
  commands: readonly TradeCommand[];
  account: string;
  reporting_method: FeePolicy;
  complete: boolean;
  verifiedPrefix?: boolean;
}

interface MonthlyCheck {
  status: "matches" | "needs_review" | "unverified";
  journal_id?: number;
  member_count: number;
  reason?: string;
  expected_details_sha256?: string;
}

/** Totals alone cannot distinguish offsetting fees or changes to two sales' FIFO costs. */
export function compareMonth(group: BookedGroup, activity: LightyearActivity, expected: MonthlyInput): MonthlyCheck {
  const { account, reporting_method } = expected;
  const { from, to } = activity.period;
  const entry = group.journals[0], detail = { member_count: group.keys.length, journal_id: group.ids.length === 1 ? group.ids[0] : undefined };
  const unknown = (reason: string): MonthlyCheck => ({ ...detail, status: "unverified", reason });
  const different = (reason: string): MonthlyCheck => ({ ...detail, status: "needs_review", reason });
  if (!entry || !group.monthly || group.by !== "tool" || group.ids.length !== 1 || group.incomplete || group.changed)
    return unknown("Check the original itemised list and every linked journal.");
  // A fiscal-year replay shares one continuous cost basis, but each month
  // must still match its own membership, turnover and detail digest.
  const month = entry.effective_date.slice(0, 7);
  if (!expected.complete || month < from.slice(0, 7) || monthEnd(month) > to ||
      (from > month + "-01" && !expected.verifiedPrefix))
    return unknown("Compare the complete settled month with every trade and conversion.");
  if (entry.registered !== true || entry.operation_type !== "ENTRY" || hasCorrectionMarker(entry) ||
      entry.effective_date.slice(0, 10) !== monthEnd(month) || !isEurJournal(entry) || !balancedEuroPostings(entry.postings))
    return different("Check registration, month-end date, currency and corrections.");
  const number = entry.document_number ?? "", claim = claimOf(number);
  const commands = expected.commands.filter(command => command.date.slice(0, 7) === month);
  // The writer's order is recorded in the document number. A CSV and MCP may present the rows in opposite order.
  const byHash = new Map(commands.map(c => [memberHash(c.reference), c]));
  if (claim?.kind !== "month" || !commands.length || commands.length !== group.keys.length ||
      byHash.size !== commands.length || claim.members.length !== commands.length || new Set(claim.members).size !== commands.length ||
      claim.members.some(hash => !byHash.has(hash))) return different("The monthly member list differs from the simulated trades and conversions.");
  const rebuilt = monthlyEvidence(claim.members.map(hash => byHash.get(hash)!), activity.rows, account, month, feeMethodOn(reporting_method, monthEnd(month))!);
  if (typeof rebuilt === "string") return unknown("Check the statement, securities and amounts of the month.");
  if (baseNumber(number) !== "LY:" + rebuilt.reference) return different("Check the account, month and member count.");
  if (!samePostings(canonicalPoolPostings(entry.postings, entry), canonicalPoolPostings(rebuilt.postings)))
    return different("Monthly debits or credits differ. Check the accounts, dimensions, fees and realised results.");
  if (!entry.title) return unknown("The monthly detail digest is missing. Compare the original itemised list.");
  return { ...detail, expected_details_sha256: rebuilt.details_sha256, ...(entry.title === rebuilt.title
    ? { status: "matches" as const }
    : { status: "needs_review" as const, reason: "The monthly detail digest or policy differs. Check each order, fee and cost." }) };
}

/** Bank transactions never establish coverage or authorise a booking. Require a one-to-one match in both directions. */
export function transferChecks(movements: readonly Movement[], journals: Iterable<Journal>,
  accounts: Pick<RebuildAccounts, "broker_account" | "broker_dimension_id" | "investment_account">,
  banks: ReadonlySet<string>, coverage: Coverage, corrected: ReadonlySet<number>, mode: "individual" | "multiset" = "individual") {
  const byDay = new Map<string, Journal[]>(), occurrences = new Map<string, number>();
  const key = (day: string, signed: number) => day + "/" + signed;
  for (const m of movements) if (m.transfer && m.eur !== undefined) {
    const k = key(m.date, m.eur);
    occurrences.set(k, (occurrences.get(k) ?? 0) + 1);
  }
  const broker = accounts.broker_account;
  for (const j of journals) {
    if (j.operation_type !== "TRANSACTION") continue;
    for (const p of j.postings) {
      if (!isPosting(p, broker, accounts.broker_dimension_id)) continue;
      const k = key(j.effective_date.slice(0, 10), (p.type === "D" ? 1 : -1) * Math.round(p.amount * 100));
      if (occurrences.has(k)) {
        const found = byDay.get(k) ?? [];
        if (found.at(-1) !== j) found.push(j);
        byDay.set(k, found);
      }
    }
  }
  const assigned = new Set(coverage.groups.flatMap(group => group.ids));
  // A reconciliation may need only a proof that every row has a distinct
  // counterpart. Never use that pairing for the individual entry report.
  const consumed = new Map<string, number>();
  return (m: Movement) => {
    const k = m.eur === undefined ? "" : key(m.date, m.eur), candidates = byDay.get(k) ?? [];
    const index = consumed.get(k) ?? 0, j = candidates[index];
    const details = { signed_eur_cents: m.eur, candidate_count: candidates.length, candidate_journal_ids: candidates.slice(0, 5).map(c => c.id!) };
    const unknown = (reason: string) => ({ ...details, status: "unverified" as const, reason });
    if (!k || !m.eur) return unknown("Check the original currency and EUR carrying amount separately.");
    if (!j) return unknown("No bank transaction on this day has the same signed EUR amount.");
    if (occurrences.get(k) !== candidates.length || (mode === "individual" && candidates.length !== 1))
      return unknown("Multiple transfers or bank journals have the same date and amount.");
    if (j.registered !== true || hasCorrectionMarker(j) || corrected.has(j.id!) ||
        !isEurJournal(j) || !balancedEuroPostings(j.postings))
      return unknown("Check registration, currency, exact amounts and corrections.");
    const lines = j.postings.filter(p => !p.is_deleted), bank = lines.find(p => !isPosting(p, broker, accounts.broker_dimension_id));
    if (lines.length !== 2 || !bank?.accounts_dimensions_id || bank.accounts_id === accounts.investment_account ||
        !banks.has(bank.accounts_id + "/" + bank.accounts_dimensions_id))
      return unknown("Check both postings and the bank account dimension.");
    const number = baseNumber(j.document_number ?? "");
    if (hasStatementPrefix(number) && !number.toUpperCase().replace(/^LY:/, "").startsWith(m.transfer === "Deposit" ? "DT-" : "WL-"))
      return unknown("The broker document number conflicts with the transfer direction.");
    if (coverage.of(m.reference).state !== "none" || assigned.has(j.id!) || coverage.journalStates.get(j.id!) !== "assigned" ||
        claimOf(number) || legacyNumber(number)) return unknown("Check competing claims on this bank transaction.");
    if (mode === "multiset") consumed.set(k, index + 1);
    return { ...details, status: "matches" as const, journal_id: j.id! };
  };
}
