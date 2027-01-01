import { resolveBankDimensionsSafe } from "../bank-posting-duplicate-guard.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Account, AccountDimension, Journal } from "../types/api.js";
import { evidenceDigest, type AccountScope } from "./account-facts.js";
import { isPosting } from "./journal-evidence.js";

export interface ClosedAccounts {
  chart: readonly Account[];
  dimensions: readonly AccountDimension[];
  banks: ReadonlySet<string>;
}

/** The advisory bank scan omits broken links. Closed-period evidence needs
 * each bank to resolve to exactly one active dimension on the same read. */
export async function bankEvidence(api: ApiContext, fresh = false, dimensions?: AccountDimension[]) {
  const links = new Set<number | undefined>();
  const scan = await resolveBankDimensionsSafe({ readonly: {
    getBankAccounts: async () => {
      const banks = await api.readonly.getBankAccounts({ fresh });
      for (const bank of banks) links.add(bank.accounts_dimensions_id);
      return banks;
    },
    getAccountDimensions: async () => dimensions ??= await api.readonly.getAccountDimensions({ fresh }),
  } });
  const resolved = dimensions ?? [];
  const scanAvailable = scan.scanAvailable && links.size === scan.dimensions.length &&
    scan.dimensions.every(({ accountId, dimensionId }) => Number.isSafeInteger(accountId) && accountId > 0 &&
      Number.isSafeInteger(dimensionId) && dimensionId > 0 && resolved.filter(d => d.id === dimensionId && !d.is_deleted).length === 1);
  return { dimensions: resolved, scanAvailable, banks: new Set(scan.dimensions.map(({ accountId, dimensionId }) => `${accountId}/${dimensionId}`)) };
}

export function investmentAccounts(chart: readonly Account[]) {
  const investments = new Set([1550, 1551]);
  for (const a of chart) {
    if (/finantsinvesteering|väärtpaber|financial investment|securities/i.test(a.name_est + " " + a.name_eng)) investments.add(a.id);
  }
  return investments;
}

/** Bind only roles used to interpret the scoped entries. A bank can invalidate
 * an adjustment even when its posting lacks the bank's required dimension. */
export function closedAccountsDigest(scope: AccountScope, target: { investment_account: number; investment_dimension_id?: number | null },
  asOf: string, journals: readonly Journal[], { chart, dimensions, banks }: ClosedAccounts) {
  const investments = investmentAccounts(chart), bankAccounts = new Set([...banks].map(key => Number(key.split("/")[0])));
  const roles = new Map<string, unknown>();
  const record = (id: number, dimension?: number | null) => {
    const key = `${id}/${dimension ?? ""}`;
    if (roles.has(key)) return;
    const accounts = chart.filter(a => a.id === id).map(a => [a.account_type_est ?? null, a.is_valid, !!a.is_disabled,
      "is_deleted" in a && a.is_deleted === true, !!a.allows_dimensions]);
    const active = dimension == null ? null : dimensions.filter(d => !d.is_deleted && d.id === dimension && d.accounts_id === id).length;
    roles.set(key, [accounts, active, investments.has(id), bankAccounts.has(id), banks.has(key)]);
  };
  record(scope.broker_account, scope.broker_dimension_id);
  record(target.investment_account, target.investment_dimension_id);
  for (const journal of journals) {
    if (journal.is_deleted || journal.effective_date.slice(0, 10) > asOf || !journal.postings?.some(p =>
        isPosting(p, scope.broker_account, scope.broker_dimension_id) || isPosting(p, target.investment_account, target.investment_dimension_id))) continue;
    for (const posting of journal.postings) if (!posting.is_deleted) record(posting.accounts_id, posting.accounts_dimensions_id);
  }
  return evidenceDigest([...roles].sort(([a], [b]) => a.localeCompare(b)));
}
