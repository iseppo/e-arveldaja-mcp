import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { type ApiContext, coerceId } from "./crud-tools.js";
import type { Journal, Posting } from "../types/api.js";
import { roundMoney } from "../money.js";
import { readOnly } from "../annotations.js";
import { DEFAULT_DEBT_CHECK_ACCOUNTS } from "../accounting-defaults.js";
import { withOpeningBalanceJournalStatus } from "../opening-balance-limitations.js";
import { loadJournalsWithOpeningBalance, type OpeningBalanceJournal } from "../opening-balance-journal.js";
import { cacheClearMetadata, clearRuntimeCaches } from "../cache-control.js";
import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { validateOptionalStrictDateRange } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { englishName, rowEnglishName } from "../account-names.js";

interface BalanceDetail {
  journal_id: number;
  date: string;
  title: string;
  type: "D" | "C";
  amount: number;
  clients_id?: number | null;
  /** The journal's source (as the journal carries it): TRANSACTION = a bank-row registration, then operations_id is that transaction's id. */
  operation_type?: string;
  operations_id?: number;
}

interface AccountBalanceResult {
  account?: { id: number; name_est: string; name_eng: string; balance_type: string };
  balance: number;
  debitTotal: number;
  creditTotal: number;
  entries: BalanceDetail[];
}

export async function computeAccountBalance(
  api: ApiContext,
  accountId: number,
  clientId?: number,
  dateFrom?: string,
  dateTo?: string,
  preloadedJournals?: Journal[],
  dimensionId?: number,
): Promise<AccountBalanceResult> {
  const [allJournals, account] = await Promise.all([
    preloadedJournals ?? api.journals.listAllWithPostings(),
    api.readonly.getAccount(accountId),
  ]);

  let debitTotal = 0;
  let creditTotal = 0;
  const entries: BalanceDetail[] = [];

  for (const journal of allJournals) {
    if (journal.is_deleted) continue;
    if (!journal.registered) continue;

    if (dateFrom && journal.effective_date < dateFrom) continue;
    if (dateTo && journal.effective_date > dateTo) continue;

    if (clientId !== undefined && journal.clients_id !== clientId) continue;

    if (!journal.postings) continue;

    for (const posting of journal.postings) {
      if (posting.accounts_id !== accountId) continue;
      if (posting.is_deleted) continue;
      if (dimensionId !== undefined && posting.accounts_dimensions_id !== dimensionId) continue;

      const type = posting.type;
      if (type !== "D" && type !== "C") continue;

      const amount = verifiedPostingEurAmount(posting, journal);

      // Accumulate unrounded; round once at the end. Rounding per-posting
      // drifts up to 0.005 EUR × N postings, so a busy account can show a
      // trial-balance mismatch for no real reason.
      if (type === "D") debitTotal += amount;
      else creditTotal += amount;

      entries.push({
        journal_id: journal.id!,
        date: journal.effective_date,
        title: journal.title ?? "",
        type: type as "D" | "C",
        amount,
        clients_id: journal.clients_id,
        ...(journal.operation_type ? { operation_type: journal.operation_type } : {}),
        ...(typeof journal.operations_id === "number" ? { operations_id: journal.operations_id } : {}),
      });
    }
  }

  const balanceType = account?.balance_type ?? "D";

  // For D-type accounts (assets, expenses): balance = debit - credit
  // For C-type accounts (liabilities, equity, income): balance = credit - debit
  // Compute the balance from the RAW (unrounded) summed debits/credits and
  // round ONCE at the end. Rounding debitTotal/creditTotal independently
  // before subtracting them can introduce up to ±0.01 EUR of drift vs. the
  // true single-rounded net (e.g. raw D 1.005 / C 0.004 would wrongly report
  // 1.01 instead of the correct 1.00) — this balance is compared directly
  // against other rounded figures, e.g. the §157 retained-earnings check
  // against the gross dividend.
  const balance = roundMoney(signedNet(balanceType, debitTotal, creditTotal));

  // Round debitTotal/creditTotal now, for display only — `balance` above was
  // already derived from the raw (pre-rounding) sums.
  debitTotal = roundMoney(debitTotal);
  creditTotal = roundMoney(creditTotal);

  // Sort by date
  entries.sort((a, b) => a.date.localeCompare(b.date));

  return {
    account: account ? { id: account.id, name_est: account.name_est, name_eng: account.name_eng, balance_type: account.balance_type } : undefined,
    balance,
    debitTotal,
    creditTotal,
    entries,
  };
}

/**
 * Draft (unregistered) journals that post to the account within the same
 * filters. Balances count registered journals only, so a tool that creates
 * drafts (e.g. book_lightyear_trades) leaves a silent gap until they are
 * confirmed; this surfaces it.
 */
export interface UnregisteredDrafts {
  journal_count: number;
  journal_ids: number[];
  debit_total: number;
  credit_total: number;
  by_dimension: Map<number | null, number>;
}

const MAX_LISTED_DRAFT_IDS = 20;

export function findUnregisteredDrafts(
  journals: Journal[],
  accountId: number,
  filters: { clientId?: number; dateFrom?: string; dateTo?: string; dimensionId?: number } = {},
): UnregisteredDrafts {
  const ids = new Set<number>();
  const byDimension = new Map<number | null, number>();
  let debit = 0;
  let credit = 0;
  for (const journal of journals) {
    if (journal.is_deleted || journal.registered) continue;
    if (filters.dateFrom && journal.effective_date < filters.dateFrom) continue;
    if (filters.dateTo && journal.effective_date > filters.dateTo) continue;
    if (filters.clientId !== undefined && journal.clients_id !== filters.clientId) continue;
    for (const posting of journal.postings ?? []) {
      if (posting.accounts_id !== accountId || posting.is_deleted) continue;
      if (filters.dimensionId !== undefined && posting.accounts_dimensions_id !== filters.dimensionId) continue;
      if (posting.type !== "D" && posting.type !== "C") continue;
      const amount = verifiedPostingEurAmount(posting, journal);
      if (posting.type === "D") debit += amount;
      else credit += amount;
      if (journal.id != null) ids.add(journal.id);
      const dim = posting.accounts_dimensions_id ?? null;
      byDimension.set(dim, (byDimension.get(dim) ?? 0) + 1);
    }
  }
  return {
    journal_count: ids.size,
    journal_ids: [...ids].sort((a, b) => a - b),
    debit_total: roundMoney(debit),
    credit_total: roundMoney(credit),
    by_dimension: byDimension,
  };
}

function unregisteredDraftsOutput(drafts: UnregisteredDrafts): { unregistered_drafts?: object; warning?: string } {
  if (drafts.journal_count === 0) return {};
  const listed = drafts.journal_ids.slice(0, MAX_LISTED_DRAFT_IDS);
  return {
    unregistered_drafts: {
      journal_count: drafts.journal_count,
      journal_ids: listed,
      ...(drafts.journal_ids.length > listed.length && { journal_ids_truncated: true }),
      debit_total: drafts.debit_total,
      credit_total: drafts.credit_total,
    },
    warning:
      `${drafts.journal_count} unregistered (draft) journal(s) post to this account in range ` +
      `(D ${drafts.debit_total.toFixed(2)} / C ${drafts.credit_total.toFixed(2)}) and are NOT in the balance. ` +
      `If they are final, offer to confirm them (batch_confirm_journals / confirm_journal) before comparing with a statement.`,
  };
}

// API INITIAL journals retain their header client. Report application only when
// the same client/date filters include it.
function clientScopedOpeningBalanceWarnings(
  warnings: string[],
  opening: OpeningBalanceJournal | null,
  clientId?: number,
  dateFrom?: string,
  dateTo?: string,
): string[] {
  if (opening === null) {
    return [...warnings];
  }
  if (opening.journal.clients_id === clientId) return withOpeningBalanceJournalStatus(warnings, opening, dateFrom, dateTo);
  return [...warnings, `API INITIAL opening balance (as of ${opening.openingDate}) has ${opening.journal.clients_id == null ? "no client attribution" : "another header client"} and is excluded from this client-scoped figure.`];
}

// An opening balance without a resolved dimension is folded in
// without a dimension (account totals stay right), so a dimension-scoped figure
// leaves it out. Say so instead of letting "opening balance applied" stand.
function unattributedOpeningBalanceWarning(
  opening: OpeningBalanceJournal | null,
  accountId: number,
  dateFrom: string | undefined,
  dateTo: string | undefined,
): string | undefined {
  if (!opening || !opening.journal.registered || opening.journal.is_deleted) return undefined;
  const date = opening.journal.effective_date;
  if ((dateFrom && date < dateFrom) || (dateTo && date > dateTo)) return undefined;
  const unattributed = (opening.journal.postings ?? []).filter(p => !p.is_deleted && p.accounts_id === accountId && p.accounts_dimensions_id == null && verifiedPostingEurAmount(p, opening.journal) !== 0);
  if (unattributed.length === 0) return undefined;
  let net = 0;
  for (const p of unattributed) net += (p.type === "D" ? 1 : -1) * verifiedPostingEurAmount(p, opening.journal);
  return `The API INITIAL opening balance of account ${accountId} (as of ${opening.openingDate}) includes ${roundMoney(net).toFixed(2)} EUR (debit minus credit) that could not be attributed to a dimension, so it is NOT in this dimension-scoped figure. Correct the INITIAL posting dimensions in e-arveldaja.`;
}

/** Opening/period/closing figures of one group or account when a date window starts at `date_from` (#16). */
export interface WindowedBalanceFigures {
  opening_balance_at_date_from: number;
  period_debit: number;
  period_credit: number;
  period_net: number;
  closing_balance: number;
}

/** One row of a per-client or per-dimension-and-client balance breakdown (#16). */
export interface BalanceGroupRow extends Partial<WindowedBalanceFigures> {
  dimension_id?: number | null;
  title?: string;
  clients_id?: number | null;
  label?: string;
  balance: number;
  debit_total: number;
  credit_total: number;
  entry_count: number;
  unregistered_entry_count?: number;
}

/** Σ(rounded group figure) differs from the rounded account figure by `amount` (display rounding only). */
export interface BalanceRoundingDifference {
  field: "balance" | "opening_balance_at_date_from" | "closing_balance";
  amount: number;
}

export interface AccountBalancePayload extends Partial<WindowedBalanceFigures> {
  account_id: number;
  account_name: string;
  balance_type: string;
  balance: number;
  debit_total: number;
  credit_total: number;
  entry_count: number;
  accounts_dimensions_id?: number;
  clients_id?: number;
  date_from?: string;
  date_to?: string;
  group_by?: "client";
  groups?: BalanceGroupRow[];
  rounding_difference?: BalanceRoundingDifference[];
  client_attribution_note?: string;
  entries?: BalanceDetail[];
  unregistered_drafts?: object;
  cache?: Record<string, unknown>;
  warnings: string[];
}

export interface AccountDimensionBalancesPayload extends Partial<Pick<WindowedBalanceFigures, "opening_balance_at_date_from" | "closing_balance">> {
  account_id: number;
  account_name: string;
  balance_type: string;
  group_by?: "client" | "dimension_client";
  dimensions?: BalanceGroupRow[];
  groups?: BalanceGroupRow[];
  total: number;
  rounding_difference?: BalanceRoundingDifference[];
  client_attribution_note?: string;
  unregistered_drafts?: object;
  cache?: Record<string, unknown>;
  date_from?: string;
  date_to?: string;
  warnings: string[];
}

const NO_CLIENT_LABEL = "no client on journal";
const CLIENT_ATTRIBUTION_NOTE =
  "Client rows follow the journal header client (clients_id). A payment someone else made on a client's behalf (a third-party payer) " +
  "counts under the client named on that journal, and journals without a client are in the clients_id null row; check the journals before treating a row as one person's debt.";

interface RawWindow { openingDebit: number; openingCredit: number; debit: number; credit: number; count: number }

const emptyWindow = (): RawWindow => ({ openingDebit: 0, openingCredit: 0, debit: 0, credit: 0, count: 0 });

/** Adds one posting: before `dateFrom` it is opening, otherwise period. Raw sums; round only on output. */
function addToWindow(window: RawWindow, row: { date: string; type: "D" | "C"; amount: number }, dateFrom: string | undefined): void {
  if (dateFrom && row.date < dateFrom) {
    if (row.type === "D") window.openingDebit += row.amount; else window.openingCredit += row.amount;
    return;
  }
  if (row.type === "D") window.debit += row.amount; else window.credit += row.amount;
  window.count++;
}

const signedNet = (balanceType: string, debit: number, credit: number) => balanceType === "D" ? debit - credit : credit - debit;

export interface ClientDebtAccounts {
  accounts: Array<ReturnType<typeof debtTotals> & {
    account_id: number;
    account_name: string;
    account_name_eng?: string;
    balance_type?: string;
  }>;
}

interface DebtPosting {
  journal: Journal;
  posting: Posting;
}

// Keep ledger order for raw addition. Debt needs counts and sums only, so
// avoid constructing and date-sorting the account balance detail lists.
function debtPostingsByAccount(journals: Journal[], ids: readonly number[]) {
  const groups = new Map(ids.map(id => [id, [] as DebtPosting[]]));
  for (const journal of journals) {
    if (journal.is_deleted || !journal.registered) continue;
    for (const posting of journal.postings ?? []) {
      if (posting.is_deleted || (posting.type !== "D" && posting.type !== "C")) continue;
      groups.get(posting.accounts_id)?.push({ journal, posting });
    }
  }
  return groups;
}

function debtTotals(rows: DebtPosting[], clientId: number, balanceType: string, opening: OpeningBalanceJournal | null) {
  let debit = 0, credit = 0, count = 0;
  // Validate this client's amounts first, as in compute_account_balance.
  // An unrelated bad posting must not mask a valuation error for the client.
  for (const { journal, posting } of rows) {
    if (journal.clients_id !== clientId) continue;
    const amount = verifiedPostingEurAmount(posting, journal);
    if (posting.type === "D") debit += amount;
    else credit += amount;
    count++;
  }
  let allDebit = 0, allCredit = 0, openingCount = 0;
  for (const { journal, posting } of rows) {
    const amount = verifiedPostingEurAmount(posting, journal);
    if (posting.type === "D") allDebit += amount;
    else allCredit += amount;
    if (opening && opening.journal.clients_id == null && journal.id === opening.journal.id) openingCount++;
  }
  return {
    // Keep the client net raw until both the account row and the summary use it.
    balance: signedNet(balanceType, debit, credit),
    debit_total: roundMoney(debit),
    credit_total: roundMoney(credit),
    entry_count: count,
    account_balance_all_clients: roundMoney(signedNet(balanceType, allDebit, allCredit)),
    other_client_entry_count: rows.length - openingCount - count,
  };
}

/** Each figure is rounded once from its own raw accumulator — closing = round(raw opening + raw period). */
function windowFigures(window: RawWindow, balanceType: string): WindowedBalanceFigures {
  return {
    opening_balance_at_date_from: roundMoney(signedNet(balanceType, window.openingDebit, window.openingCredit)),
    period_debit: roundMoney(window.debit),
    period_credit: roundMoney(window.credit),
    period_net: roundMoney(signedNet(balanceType, window.debit, window.credit)),
    closing_balance: roundMoney(signedNet(balanceType, window.openingDebit + window.debit, window.openingCredit + window.credit)),
  };
}

function groupRowFigures(window: RawWindow, balanceType: string, dateFrom: string | undefined): Omit<BalanceGroupRow, "dimension_id" | "title" | "clients_id" | "label"> {
  return {
    balance: roundMoney(signedNet(balanceType, window.debit, window.credit)),
    debit_total: roundMoney(window.debit),
    credit_total: roundMoney(window.credit),
    entry_count: window.count,
    ...(dateFrom ? windowFigures(window, balanceType) : {}),
  };
}

const clientFields = (clientId: number | null) => clientId === null ? { clients_id: null, label: NO_CLIENT_LABEL } : { clients_id: clientId };

/** The rounded account figure minus Σ rounded group figures, per field, when they differ. */
function roundingDifferences(
  rows: BalanceGroupRow[],
  totals: Partial<Record<BalanceRoundingDifference["field"], number>>,
): BalanceRoundingDifference[] {
  const differences: BalanceRoundingDifference[] = [];
  for (const field of ["balance", "opening_balance_at_date_from", "closing_balance"] as const) {
    const total = totals[field];
    if (total === undefined) continue;
    const amount = roundMoney(total - rows.reduce((sum, row) => sum + (row[field] ?? 0), 0));
    if (amount !== 0) differences.push({ field, amount });
  }
  return differences;
}

const byNullableId = (a: number | null | undefined, b: number | null | undefined) => (a ?? -1) - (b ?? -1);

/**
 * With `date_from`, an INITIAL dated before it feeds the opening figure, not "left out" —
 * but only through postings inside the account/dimension/client filter (`included`).
 */
function openingBeforeWindowWarnings(warnings: string[], opening: OpeningBalanceJournal | null, dateFrom: string | undefined, included: boolean): string[] {
  if (!opening || !dateFrom || opening.openingDate >= dateFrom) return warnings;
  const outside = `API INITIAL opening balance (as of ${opening.openingDate}) is outside this date range and is not included in these figures.`;
  return warnings.map(warning => warning === outside
    ? included
      ? `API INITIAL opening balance (as of ${opening.openingDate}) is before date_from: it is in opening_balance_at_date_from and closing_balance, not in the period figures.`
      : `API INITIAL opening balance (as of ${opening.openingDate}) is before date_from but has no posting within this account, dimension and client filter, so it adds nothing to opening_balance_at_date_from or closing_balance.`
    : warning);
}

/** Whether the INITIAL has a nonzero active posting the account/dimension/client filters keep. */
function openingInFilter(opening: OpeningBalanceJournal | null, dateFrom: string | undefined, accountId: number, dimensionId: number | undefined, clientId: number | undefined): boolean {
  if (!opening || !opening.journal.registered || opening.journal.is_deleted || !dateFrom || opening.openingDate >= dateFrom) return false;
  if (clientId !== undefined && opening.journal.clients_id !== clientId) return false;
  return (opening.journal.postings ?? []).some(p => !p.is_deleted && p.accounts_id === accountId &&
    (dimensionId === undefined || p.accounts_dimensions_id === dimensionId) && verifiedPostingEurAmount(p, opening.journal) !== 0);
}

export function registerAccountBalanceTools(server: McpServer, api: ApiContext,
  getActiveConnectionIndex?: () => number | undefined): void {

  registerTool(server, "compute_account_balance",
    "Compute account balance from journal postings with optional client/dimension/date filters. With date_from, `balance` / `debit_total` / `credit_total` are the period figures; `opening_balance_at_date_from`, `period_net` and `closing_balance` give the balance before the window and at its end. `group_by: \"client\"` adds per-client rows (journal header client; journals without one form a clients_id null row).",
    {
      account_id: coerceId.describe("Account id from list_accounts. In the RIK chart the id is the account number itself (e.g. 2110, 8900)."),
      accounts_dimensions_id: coerceId.optional().describe("Filter to one dimension (sub-account) of the account, e.g. the Wise dimension of 1020. Dimension id from list_account_dimensions; must belong to account_id."),
      clients_id: z.number().optional().describe("Filter by client ID"),
      date_from: z.string().optional().describe("Start date (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("End date (YYYY-MM-DD)"),
      include_entries: z.boolean().optional().describe("Include individual entries in response (default false). Each entry carries its journal's operation_type / operations_id: for TRANSACTION, operations_id is the bank transaction id."),
      group_by: z.enum(["client"]).optional().describe("\"client\": also return per-client rows (by journal header client) next to the unchanged totals. Not combinable with clients_id."),
      fresh: z.boolean().optional().describe("Clear cached API/reference data first."),
    },
    { ...readOnly, title: "Compute Account Balance" },
    async ({ account_id, accounts_dimensions_id, clients_id, date_from, date_to, include_entries, group_by, fresh }) => {
      const dateError = validateOptionalStrictDateRange("date_from", date_from, "date_to", date_to);
      if (dateError) return toolError({ error: dateError, category: "invalid_date" });
      if (group_by !== undefined && clients_id !== undefined) {
        return toolError({
          error: "group_by \"client\" splits the account by client; it cannot be combined with clients_id. Pass one or the other.",
          code: "group_by_client_conflict",
        });
      }
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const [{ journals: allJournals, journalsFromApi, opening }, dimensions] = await Promise.all([
        loadJournalsWithOpeningBalance(api, { reportOnly: true }),
        accounts_dimensions_id !== undefined ? api.readonly.getAccountDimensions() : undefined,
      ]);
      if (accounts_dimensions_id !== undefined) {
        // An unknown or foreign dimension would silently yield 0 — refuse it.
        const dimension = dimensions?.find(d => d.id === accounts_dimensions_id);
        if (!dimension || dimension.accounts_id !== account_id) {
          return toolError({
            error: `Dimension ${accounts_dimensions_id} is not a dimension of account ${account_id}. Use list_account_dimensions to find the dimension id.`,
            code: "dimension_account_mismatch",
          });
        }
      }
      const result = await computeAccountBalance(api, account_id, clients_id, date_from, date_to, allJournals, accounts_dimensions_id);
      const drafts = unregisteredDraftsOutput(findUnregisteredDrafts(journalsFromApi, account_id, {
        clientId: clients_id, dateFrom: date_from, dateTo: date_to, dimensionId: accounts_dimensions_id,
      }));

      const baseWarnings = drafts.warning ? [drafts.warning] : [];
      const unattributedOpening = accounts_dimensions_id !== undefined
        // No lower bound: an INITIAL before date_from still feeds opening_balance_at_date_from.
        ? unattributedOpeningBalanceWarning(opening, account_id, undefined, date_to)
        : undefined;
      if (unattributedOpening) baseWarnings.push(unattributedOpening);

      // Opening/closing (#16): every posting up to date_to, split at date_from, from raw amounts.
      const balanceType = result.account?.balance_type ?? "D";
      const windowEntries = date_from
        ? (await computeAccountBalance(api, account_id, clients_id, undefined, date_to, allJournals, accounts_dimensions_id)).entries
        : result.entries;
      const accountWindow = emptyWindow();
      const clientWindows = new Map<number | null, RawWindow>();
      for (const entry of windowEntries) {
        addToWindow(accountWindow, entry, date_from);
        if (group_by === "client") {
          const key = entry.clients_id ?? null;
          const window = clientWindows.get(key) ?? emptyWindow();
          addToWindow(window, entry, date_from);
          clientWindows.set(key, window);
        }
      }
      const windowed = date_from ? windowFigures(accountWindow, balanceType) : undefined;
      const groups: BalanceGroupRow[] | undefined = group_by === "client"
        ? [...clientWindows.entries()]
          .sort(([a], [b]) => byNullableId(a, b))
          .map(([clientId, window]) => ({ ...clientFields(clientId), ...groupRowFigures(window, balanceType, date_from) }))
        : undefined;
      const groupRounding = groups
        ? roundingDifferences(groups, { balance: result.balance, ...(windowed && { opening_balance_at_date_from: windowed.opening_balance_at_date_from, closing_balance: windowed.closing_balance }) })
        : [];
      const warnings = clients_id === undefined
        ? withOpeningBalanceJournalStatus(baseWarnings, opening, date_from, date_to)
        : clientScopedOpeningBalanceWarnings(baseWarnings, opening, clients_id, date_from, date_to);

      const summary: AccountBalancePayload = {
        account_id,
        account_name: result.account ? `${result.account.name_est} / ${result.account.name_eng}` : "Unknown",
        ...englishName(result.account, "account_name_eng"),
        balance_type: result.account?.balance_type ?? "?",
        balance: roundMoney(result.balance),
        debit_total: roundMoney(result.debitTotal),
        credit_total: roundMoney(result.creditTotal),
        entry_count: result.entries.length,
        ...windowed,
        ...(groups && { group_by: "client" as const, groups, client_attribution_note: CLIENT_ATTRIBUTION_NOTE }),
        ...(groupRounding.length > 0 && { rounding_difference: groupRounding }),
        ...(accounts_dimensions_id !== undefined && { accounts_dimensions_id }),
        ...(clients_id !== undefined && { clients_id }),
        ...(date_from && { date_from }),
        ...(date_to && { date_to }),
        ...cacheClearMetadata(cacheClear),
        // Journal titles are operator-entered and may echo OCR-seeded
        // supplier / client names — wrap at MCP output, keep internal
        // entries[] plain for in-process computation.
        ...(include_entries && {
          entries: result.entries.map(e => ({ ...e, title: wrapUntrustedOcr(e.title) ?? e.title })),
        }),
        ...(drafts.unregistered_drafts && { unregistered_drafts: drafts.unregistered_drafts }),
        warnings: openingBeforeWindowWarnings(warnings, opening, date_from,
          openingInFilter(opening, date_from, account_id, accounts_dimensions_id, clients_id)),
      };

      return { content: [{ type: "text", text: toMcpJson(summary) }] };
    }
  );

  registerTool(server, "compute_account_dimension_balances",
    "Break an account's balance down per dimension (e.g. each bank sub-account of 1020 Arvelduskontod: LHV, Wise, Lightyear), including API INITIAL opening balances. Returns one row per dimension plus a total that equals compute_account_balance for the same account. `group_by` \"client\" or \"dimension_client\" splits by journal header client instead (e.g. the borrowers of a shared loan account; journals without a client form a clients_id null row). With date_from, each row and the account also carry opening_balance_at_date_from and closing_balance.",
    {
      account_id: coerceId.describe("Account id (e.g. 1020). Required. In the RIK chart the id is the account number."),
      date_from: z.string().optional().describe("Start date (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("End date (YYYY-MM-DD)"),
      group_by: z.enum(["dimension", "client", "dimension_client"]).optional().describe("Row grouping: \"dimension\" (default), \"client\" (journal header client) or \"dimension_client\"."),
      fresh: z.boolean().optional().describe("Clear cached API/reference data first."),
    },
    { ...readOnly, title: "Compute Account Balances by Dimension" },
    async ({ account_id, date_from, date_to, group_by, fresh }) => {
      const dateError = validateOptionalStrictDateRange("date_from", date_from, "date_to", date_to);
      if (dateError) return toolError({ error: dateError, category: "invalid_date" });
      const grouping = group_by ?? "dimension";
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const [{ journals: allJournals, journalsFromApi, opening }, account, dimensions] = await Promise.all([
        loadJournalsWithOpeningBalance(api, { reportOnly: true }),
        api.readonly.getAccount(account_id),
        api.readonly.getAccountDimensions(),
      ]);
      const balanceType = account?.balance_type ?? "D";

      // Postings up to date_to; with date_from the earlier ones are the opening figure (#16).
      const groups = new Map<string, { dimensionId: number | null; clientId: number | null; window: RawWindow }>();
      const accountWindow = emptyWindow();
      const keyOf = (dimensionId: number | null, clientId: number | null) =>
        grouping === "dimension" ? `${dimensionId}` : grouping === "client" ? `${clientId}` : `${dimensionId}|${clientId}`;
      for (const row of listAccountDimensionPostings(allJournals, account_id, { dateTo: date_to })) {
        const key = keyOf(row.accounts_dimensions_id, row.clients_id);
        const g = groups.get(key) ?? { dimensionId: row.accounts_dimensions_id, clientId: row.clients_id, window: emptyWindow() };
        addToWindow(g.window, row, date_from);
        addToWindow(accountWindow, row, date_from);
        groups.set(key, g);
      }

      const draftScan = findUnregisteredDrafts(journalsFromApi, account_id, { dateFrom: date_from, dateTo: date_to });
      const drafts = unregisteredDraftsOutput(draftScan);
      // A dimension holding only drafts still gets a zero-balance row, so the
      // draft count shows where the missing amounts will land.
      if (grouping === "dimension") {
        for (const dimId of draftScan.by_dimension.keys()) {
          if (!groups.has(keyOf(dimId, null))) groups.set(keyOf(dimId, null), { dimensionId: dimId, clientId: null, window: emptyWindow() });
        }
      }

      const titleById = new Map<number, string>();
      for (const d of dimensions) if (d.id !== undefined) titleById.set(d.id, d.title_est);
      const dimensionFields = (dimId: number | null) => ({
        dimension_id: dimId,
        title: dimId === null
          ? "(määramata)"
          : (wrapUntrustedOcr(titleById.get(dimId) ?? `#${dimId}`) ?? `#${dimId}`),
      });

      const rows: BalanceGroupRow[] = [...groups.values()]
        .sort((a, b) => grouping === "client" ? byNullableId(a.clientId, b.clientId) : byNullableId(a.dimensionId, b.dimensionId) || byNullableId(a.clientId, b.clientId))
        .map(({ dimensionId, clientId, window }) => ({
          ...(grouping !== "client" && dimensionFields(dimensionId)),
          ...(grouping !== "dimension" && clientFields(clientId)),
          ...groupRowFigures(window, balanceType, date_from),
          ...(grouping === "dimension" && draftScan.by_dimension.has(dimensionId) && { unregistered_entry_count: draftScan.by_dimension.get(dimensionId) }),
        }));

      // `total` MUST come from the raw unrounded accumulators with roundMoney
      // applied once here — never by summing the per-group rounded `balance`
      // rows, or per-row rounding drift breaks the reconciliation invariant
      // with compute_account_balance (same single-round rationale as
      // computeAccountBalance above). When the rounded rows do not add up,
      // rounding_difference states by how much.
      const total = roundMoney(signedNet(balanceType, accountWindow.debit, accountWindow.credit));
      const windowed = date_from ? windowFigures(accountWindow, balanceType) : undefined;
      const rounding = roundingDifferences(rows, {
        balance: total,
        ...(windowed && { opening_balance_at_date_from: windowed.opening_balance_at_date_from, closing_balance: windowed.closing_balance }),
      });

      const dimensionWarnings = drafts.warning ? [drafts.warning] : [];
      if (opening) {
        // No lower bound: an INITIAL before date_from still feeds the account's
        // and the "(määramata)" row's opening_balance_at_date_from and closing_balance.
        const unattributedWarning = unattributedOpeningBalanceWarning(opening, account_id, undefined, date_to);
        if (unattributedWarning) {
          let unattributedRaw = 0;
          for (const p of opening.journal.postings) {
            if (p.is_deleted || p.accounts_id !== account_id || p.accounts_dimensions_id != null) continue;
            unattributedRaw += (p.type === "D" ? 1 : -1) * verifiedPostingEurAmount(p, opening.journal);
          }
          const includedIn = date_from && opening.openingDate < date_from
            ? `the account's and the "(määramata)" row's opening_balance_at_date_from and closing_balance (not in total or the row's balance)`
            : `the total and the "(määramata)" row`;
          dimensionWarnings.push(`Partial dimension attribution: API INITIAL includes ${roundMoney(unattributedRaw).toFixed(2)} EUR (debit minus credit) without a dimension. This amount is included in ${includedIn}; named dimension balances may be incomplete. Correct the INITIAL posting dimensions in e-arveldaja.`);
        }
      }

      const summary: AccountDimensionBalancesPayload = {
        account_id,
        account_name: account ? `${account.name_est} / ${account.name_eng}` : "Unknown",
        ...englishName(account, "account_name_eng"),
        balance_type: account?.balance_type ?? "?",
        ...(grouping === "dimension"
          ? { dimensions: rows }
          : { group_by: grouping, groups: rows, client_attribution_note: CLIENT_ATTRIBUTION_NOTE }),
        total,
        ...(windowed && { opening_balance_at_date_from: windowed.opening_balance_at_date_from, closing_balance: windowed.closing_balance }),
        ...(rounding.length > 0 && { rounding_difference: rounding }),
        ...(drafts.unregistered_drafts && { unregistered_drafts: drafts.unregistered_drafts }),
        ...(date_from && { date_from }),
        ...(date_to && { date_to }),
        ...cacheClearMetadata(cacheClear),
        warnings: openingBeforeWindowWarnings(withOpeningBalanceJournalStatus(dimensionWarnings, opening, date_from, date_to), opening, date_from,
          openingInFilter(opening, date_from, account_id, undefined, undefined)),
      };
      return { content: [{ type: "text", text: toMcpJson(summary) }] };
    }
  );

  registerTool(server, "compute_client_debt",
    "Net by journal header client on selected accounts only. Other clients and missing headers are excluded. Verify the chart and borrower dimension for loans. For advances check supplier journals against the contract. A zero result alone does not prove the debt is settled.",
    {
      clients_id: coerceId.describe("Client ID"),
      account_ids: z.string().optional().describe(`Comma-separated account IDs to check (default: ${DEFAULT_DEBT_CHECK_ACCOUNTS.join(",")})`),
      fresh: z.boolean().optional().describe("Clear cached API/reference data first."),
    },
    { ...readOnly, title: "Compute Client Net Position" },
    async ({ clients_id, account_ids, fresh }) => {
      const ids = account_ids === undefined ? DEFAULT_DEBT_CHECK_ACCOUNTS
        : account_ids.split(",").map(s => /^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);
      if (ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
        return toolError({ category: "invalid_account_ids", error: "Provide distinct positive integer account IDs separated by commas." });
      }
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;

      // Load journals once, share across all account balance computations
      const { journals: allJournals, opening } = await loadJournalsWithOpeningBalance(api, { reportOnly: true });

      const results: ClientDebtAccounts["accounts"] = [];
      const partialAccounts: number[] = [];
      let totalDebt = 0, totalReceivable = 0;
      for (const [accountId, rows] of debtPostingsByAccount(allJournals, ids)) {
        const account = await api.readonly.getAccount(accountId);
        const totals = debtTotals(rows, clients_id, account?.balance_type ?? "D", opening);
        if (account?.balance_type === "C") totalDebt += totals.balance;
        if (account?.balance_type === "D") totalReceivable += totals.balance;
        if (totals.other_client_entry_count > 0 && totals.entry_count > 0) partialAccounts.push(accountId);
        results.push({
          account_id: accountId,
          account_name: account?.name_est ?? "Unknown",
          ...rowEnglishName(account, "account_name_eng"),
          balance_type: account?.balance_type,
          ...totals,
          balance: roundMoney(totals.balance),
        });
      }

      const openingAppliedToClient = opening !== null && opening.journal.clients_id === clients_id &&
        opening.journal.registered && !opening.journal.is_deleted && opening.journal.postings.some(p => !p.is_deleted);
      const openingBalanceWarnings = clientScopedOpeningBalanceWarnings([], opening, clients_id);
      const unresolved = results.filter(row => row.balance_type !== "C" && row.balance_type !== "D");
      const scopeWarnings = partialAccounts.length > 0
        ? [
            `Accounts ${partialAccounts.join(", ")} also carry entries under other header clients. This figure filters by the journal header client only: ` +
            "offsetting postings booked under another client (e.g. a supplier invoice paid by this person, or the same person under a second client record) are excluded. " +
            "net_position is NOT proven debt between the company and this client — compare account_balance_all_clients and review the counterpart entries before treating it as a receivable or payable.",
          ]
        : [];

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            clients_id,
            accounts: results,
            summary: {
              total_debt_to_client: roundMoney(totalDebt),
              total_receivable_from_client: roundMoney(totalReceivable),
              net_position: roundMoney(totalReceivable - totalDebt),
              filter_scope: "journal_header_client",
              ...(partialAccounts.length > 0 ? { net_position_status: "requires_counterpart_review" } : {}),
            },
            opening_balance_status: opening !== null
              ? openingAppliedToClient ? "api_client_scoped" : "excluded_client_scoped"
              : "not_present",
            balance_scope: opening !== null
              ? openingAppliedToClient ? "client_scoped_includes_opening_balance" : "client_scoped_excludes_opening_balance"
              : "journal_header_client",
            warnings: [...scopeWarnings, ...openingBalanceWarnings, ...(unresolved.length ? [
              `Accounts without a known balance type excluded from net_position: ${unresolved.map(row => row.account_id).join(", ")}. Verify the chart and journal postings before inferring a balance.`,
            ] : [])],
            ...cacheClearMetadata(cacheClear),
          }),
        }],
      };
    }
  );
}
