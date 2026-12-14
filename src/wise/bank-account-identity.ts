import type { AccountDimension, BankAccount } from "../types/api.js";

// The name pattern the Accounting Inbox uses to pick the Wise dimension, plus
// Wise's own BIC prefix (TRWI…).
const WISE_NAME = /\bwise\b/i;
const WISE_BIC = /^TRWI/i;

/** Bank account dimensions identified as Wise: name or bank "Wise", or BIC TRWI…. */
export function wiseIdentifiedDimensionIds(bankAccounts: BankAccount[], accountDimensions: AccountDimension[]): Set<number> {
  const titles = new Map<number, string | undefined>();
  for (const dimension of accountDimensions) {
    if (dimension.id !== undefined && !dimension.is_deleted) titles.set(dimension.id, dimension.title_est);
  }
  const ids = new Set<number>();
  for (const account of bankAccounts) {
    const id = account.accounts_dimensions_id;
    if (id === undefined) continue;
    const names = [account.account_name_est, account.account_name_eng, account.bank_name, titles.get(id)];
    if (WISE_BIC.test(account.swift_code?.trim() ?? "") || names.some(name => name != null && WISE_NAME.test(name))) ids.add(id);
  }
  return ids;
}
