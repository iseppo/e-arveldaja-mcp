import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { log } from "../logger.js";
import type { Transaction } from "../types/api.js";
import { salaryPaymentEvidence } from "./salary-payment.js";

/** Most rows opened for one list response; live pages of 100 rows had at most 7 (2026-12-22). */
export const PAYROLL_LINK_READ_LIMIT = 20;
/**
 * The list must not wait for a slow detail read (a GET alone may retry for minutes).
 * Above the 13 s or so the request pace alone can take for the most rows after a burst.
 */
export const PAYROLL_LINK_DEADLINE_MS = 15_000;
const BATCH_SIZE = 5;
/** Allocation tables that prove a row went somewhere other than a payout. */
const OTHER_TABLES = new Set(["accounts", "purchase_invoices", "sale_invoices"]);

/**
 * Whether a confirmed bank row is linked to a payout in e-arveldaja's payroll calculation. `unknown` = the row was
 * not read (`limit`, `read_failed`) or its detail does not settle it (`unclear`); never a claim that the link is missing.
 * `allocated_accounts` on a linked row: the accounts the rest of a split row went to.
 */
export type PayrollLink =
  | { transaction_id: number; status: "linked"; salary_payments_ids: number[]; allocated_accounts?: number[] }
  | { transaction_id: number; status: "not_linked"; allocated_accounts: number[] }
  | { transaction_id: number; status: "unknown"; reason: "limit" | "read_failed" | "unclear" };

export const PAYROLL_LINKS_NOTE =
  "Covers only this page's confirmed, not incoming rows whose text names salary; a row not named here was not checked. " +
  "unknown: open the row by id (read_failed: later, not in a loop). not_linked: open the row and ask the owner before advising; " +
  "1360 (Settlements with reporting persons) can be correct, for example an advance or a payment made in another month than its payout.";

/** Confirmed, not incoming, with explicit salary evidence: the rows whose link is worth a read. */
function needsLinkCheck(row: Transaction): row is Transaction & { id: number } {
  return typeof row.id === "number" && row.status === "CONFIRMED" && !row.is_deleted
    && bankTransactionDirection(row) !== "incoming" && salaryPaymentEvidence(row).explicitSalary;
}

function linkOf(id: number, detail: Transaction): PayrollLink {
  const unclear: PayrollLink = { transaction_id: id, status: "unknown", reason: "unclear" };
  const items = Array.isArray(detail.items)
    ? detail.items.filter(item => item && !("is_deleted" in item && item.is_deleted)) : [];
  if (detail.status !== "CONFIRMED" || items.length === 0) return unclear;
  const salary = items.filter(item => item.relation_table === "salary_payments");
  const others = items.filter(item => item.relation_table !== "salary_payments");
  const accounts = [...new Set(others.map(item => item.accounts_id))];
  if (salary.length === 0) {
    return others.every(item => OTHER_TABLES.has(item.relation_table ?? ""))
      ? { transaction_id: id, status: "not_linked", allocated_accounts: accounts } : unclear;
  }
  const ids = salary.flatMap(item => Number.isSafeInteger(item.relation_id) && item.relation_id! > 0 ? [item.relation_id!] : []);
  return ids.length === salary.length
    ? { transaction_id: id, status: "linked", salary_payments_ids: ids, ...(accounts.length ? { allocated_accounts: accounts } : {}) }
    : unclear;
}

/** The transaction reads the check needs. */
export interface TransactionDetailReader {
  invalidateItemCache(id: number): void;
  get(id: number): Promise<Transaction>;
}

/**
 * The list endpoint never carries allocations, so the salary rows of the page are opened one by one, past the detail
 * cache (the owner links payouts in the web interface). The check is an extra: a failed read or the deadline stops the
 * remaining reads and leaves those rows `unknown`, and the list itself still answers.
 * `transactions` is the scoped getter: it is asked again for every read.
 * Returns the response fields to add, or nothing when the page has no such row.
 */
export async function payrollLinkFields(
  rows: readonly Transaction[], transactions: () => TransactionDetailReader,
): Promise<{ payroll_links?: PayrollLink[]; payroll_links_note?: string }> {
  const ids = rows.filter(needsLinkCheck).map(row => row.id);
  if (ids.length === 0) return {};
  const links = new Map<number, PayrollLink>();
  const readable = ids.slice(0, PAYROLL_LINK_READ_LIMIT);
  let stopped = false;
  let interrupted: ConnectionSwitchInterruptedError | undefined;
  const read = async (id: number) => {
    try {
      const reader = transactions();
      reader.invalidateItemCache(id);
      links.set(id, linkOf(id, await reader.get(id)));
    } catch (error) {
      stopped = true;
      if (error instanceof ConnectionSwitchInterruptedError) interrupted = error;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { stopped = true; resolve(); }, PAYROLL_LINK_DEADLINE_MS);
  });
  for (let start = 0; start < readable.length && !stopped; start += BATCH_SIZE) {
    await Promise.race([Promise.all(readable.slice(start, start + BATCH_SIZE).map(read)), deadline]);
  }
  clearTimeout(timer);
  if (interrupted) throw interrupted;
  // The scoped getter throws after a company switch, also one made while a read was still hanging at the deadline.
  transactions();
  const missing = readable.filter(id => !links.has(id)).length;
  if (missing > 0) log("warning", `Payroll link check: ${missing} of ${readable.length} bank row(s) could not be read.`);
  return {
    payroll_links: ids.map((id, index) => links.get(id)
      ?? { transaction_id: id, status: "unknown", reason: index < PAYROLL_LINK_READ_LIMIT ? "read_failed" : "limit" }),
    payroll_links_note: PAYROLL_LINKS_NOTE,
  };
}
