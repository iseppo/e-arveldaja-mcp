import { resolveCalculatedResultAccount } from "../account-resolution.js";
import type { Account, Journal } from "../types/api.js";
import { closingProfitAndLossAccountIds } from "../year-end-closing-journal.js";
import { CostBasisError } from "./cost-basis.js";
import { balancedEuroPostings, canonicalPoolPostings, isEurJournal } from "./journal-evidence.js";
import type { ProposedJournal, RebuildAccounts } from "./rebuild.js";

type Turnover = { debit_cents: number; credit_cents: number };
const empty = (): Turnover => ({ debit_cents: 0, credit_cents: 0 });

function exact(value: number) {
  if (!Number.isSafeInteger(value)) throw new CostBasisError("Annual result exceeds exact EUR cents.");
  return value;
}

/** Multiple roles can share one account. Count a posting only once and
 * keep debit and credit turnover separate even when their net agrees. */
export function annualResult(accounts: RebuildAccounts, chart: Account[], projected: readonly ProposedJournal[],
  entries: readonly Journal[], verifiedEntries: boolean) {
  const profitAndLoss = closingProfitAndLossAccountIds(chart, resolveCalculatedResultAccount(chart));
  const unknown = new Set<number>();
  const cells = new Map<number, { roles: string[]; registered: Turnover; expected: Turnover }>();
  for (const [role, id] of Object.entries(accounts)) {
    if (!role.endsWith("_account") || id == null || role === "broker_account" || role === "investment_account") continue;
    if (!profitAndLoss.has(id) && !(role === "tax_account" && chart.find(a => a.id === id)?.account_type_est === "Varad"))
      unknown.add(id);
    const cell = cells.get(id) ?? { roles: [], registered: empty(), expected: empty() };
    cell.roles.push(role);
    cells.set(id, cell);
  }
  const totals = { registered: 0, expected: 0 };
  function count(side: keyof typeof totals, postings: ProposedJournal["postings"]) {
    for (const posting of postings) {
      const cell = cells.get(posting.accounts_id);
      if (!cell) {
        if (profitAndLoss.has(posting.accounts_id)) unknown.add(posting.accounts_id);
        continue;
      }
      const key = posting.type === "C" ? "credit_cents" : "debit_cents";
      cell[side][key] = exact(cell[side][key] + posting.amount_cents);
      if (profitAndLoss.has(posting.accounts_id))
        totals[side] = exact(totals[side] + (posting.type === "C" ? 1 : -1) * posting.amount_cents);
    }
  }
  for (const journal of projected) count("expected", journal.postings);
  for (const journal of entries) {
    if (journal.registered === false || journal.operation_type === "INITIAL") continue;
    if (journal.registered !== true || !isEurJournal(journal) || !balancedEuroPostings(journal.postings))
      return { status: "unverified" as const, reason: "Check registration, currency and postings before comparing financial results." };
    count("registered", canonicalPoolPostings(journal.postings, journal));
  }
  const rows = [...cells].map(([accounts_id, { roles, registered, expected }]) => ({
    accounts_id, roles, registered, expected, profit_and_loss: profitAndLoss.has(accounts_id),
    matches: registered.credit_cents === expected.credit_cents && registered.debit_cents === expected.debit_cents,
  }));
  if (unknown.size) return { status: "unverified" as const, accounts: rows,
    check_accounts: [...unknown].slice(0, 10), check_account_count: unknown.size,
    reason: "Check account types and unassigned result postings. Only tax receivables may use an asset account here." };
  return {
    status: verifiedEntries && rows.every(row => row.matches) ? "matches" as const : "needs_review" as const,
    accounts: rows, registered_net_cents: totals.registered, expected_net_cents: totals.expected,
    difference_cents: exact(totals.registered - totals.expected),
    scope: "Selected P&L accounts in broker and investment journals and linked corrections. Credits minus debits including fees and expensed tax. Tax receivables excluded. Replay is before revaluation. Check standalone adjustments and other providers separately.",
  };
}
