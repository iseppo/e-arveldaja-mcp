import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { isStrictDate } from "../strict-date.js";
import type { AccountScope } from "./account-facts.js";
import { methodChangeSchema } from "./cost-basis.js";
import { statementDayOf } from "./pool-order.js";
import { journalBrokerNetCents, type PoolPosting } from "./journal-evidence.js";
import type { Journal } from "../types/api.js";

/**
 * What versions up to 0.64 saved about the USD and the orders. It is read only while the owner has not confirmed a start yet: to
 * propose the day and the amounts, and to take over the cost method. Nothing writes these files any more, and nothing deletes them.
 */
type Method = "fifo" | "weighted_average";
export interface EarlierPoolRecord {
  postings?: readonly PoolPosting[];
  record: "event" | "checkpoint"; kind: string; ts: number; usd_cents: number; eur_cents: number;
  pool_key: { lightyear_account: string; broker_account: number; broker_dimension_id: number | null };
  as_of?: string; ref?: string; state?: string; journal_id?: number | null; journal_broker_net_cents?: number; fx_cents?: number; effective_date?: string; gains_method?: Method;
}
export interface EarlierTrade {
  reference: string; date: string; journal_id: number | null; kind: string; lightyear_account?: string; conversion_reference?: string;
  gains_method?: Method; at_par?: true; cost_basis?: { method: Method; as_of: string };
  method_change?: { from: Method; reason: string; comparatives_considered: true };
  monthly_summary?: { rows: Array<{ reference: string; date: string; datetime?: string; ticker: string; quantity: number; cash_eur: number }> };
  mixed_summary?: { document_number?: string; rows: Array<{ reference: string; date: string; time?: string; tradeType: string; gains_method?: Method; at_par?: true; cost_basis?: { method: Method; as_of: string };
    ticker?: string; quantity?: number; conversion_reference?: string; postings?: Array<[number, number | null, string, number]> }> };
}
export const EARLIER_POOL_FILE = "lightyear-usd-pool.json", EARLIER_TRADES_FILE = "lightyear-trade-history.json";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
export const isEarlierPoolRecord = (row: EarlierPoolRecord) => isObject(row) && (row.record === "event" || row.record === "checkpoint") && [row.ts, row.usd_cents, row.eur_cents].every(Number.isFinite) &&
  isObject(row.pool_key) && typeof row.pool_key.lightyear_account === "string" && Number.isSafeInteger(row.pool_key.broker_account);
const validBasis = (basis: EarlierTrade["cost_basis"]) => basis === undefined ||
  (isObject(basis) && ["fifo", "weighted_average"].includes(basis.method) && isStrictDate(basis.as_of));
export function isEarlierTrade(row: EarlierTrade): boolean {
  if (!isObject(row) || typeof row.reference !== "string" || !isStrictDate(row.date) || typeof row.kind !== "string" || !validBasis(row.cost_basis)) return false;
  for (const summary of [row.mixed_summary, row.monthly_summary]) if (summary !== undefined && (!Array.isArray(summary?.rows) || !summary.rows.every(member =>
    isObject(member) && typeof member.reference === "string" && isStrictDate(member.date) && (!("cost_basis" in member) || validBasis(member.cost_basis))))) return false;
  if (row.gains_method !== undefined && (!["fifo", "weighted_average"].includes(row.gains_method) || !["Sell", "Mixed"].includes(row.kind))) return false;
  const basis = row.cost_basis ?? row.mixed_summary?.rows.find(member => member.cost_basis)?.cost_basis;
  return row.method_change === undefined || (!!basis && basis.method !== row.method_change?.from && methodChangeSchema.safeParse(row.method_change).success);
}
const checked = <T>(isRow: (row: T) => boolean) => (rows: readonly T[]) => { if (!rows.every(isRow)) throw new Error("Invalid Lightyear records of an earlier version."); return [...rows]; };
export const earlierPoolStore = createConnectionScopedBundleStore<EarlierPoolRecord>({
  fileName: EARLIER_POOL_FILE, label: "Lightyear USD records of earlier versions", maxEntries: Number.MAX_SAFE_INTEGER, besideRulesFile: true,
  keyOf: row => JSON.stringify([row.record, row.pool_key.lightyear_account, row.pool_key.broker_account, row.pool_key.broker_dimension_id, row.kind, row.ref ?? row.as_of]), normalizeOwn: checked(isEarlierPoolRecord),
});
export const earlierTradeStore = createConnectionScopedBundleStore<EarlierTrade>({
  fileName: EARLIER_TRADES_FILE, label: "Lightyear orders of earlier versions", maxEntries: Number.MAX_SAFE_INTEGER, besideRulesFile: true,
  keyOf: row => row.reference, normalizeOwn: checked(isEarlierTrade),
});
type AnyScope = Omit<AccountScope, "lightyear_account"> & { lightyear_account: string | undefined };
const isOf = ({ pool_key: key }: EarlierPoolRecord, scope: AnyScope) => (scope.lightyear_account === undefined || key.lightyear_account === scope.lightyear_account) && key.broker_account === scope.broker_account && key.broker_dimension_id === scope.broker_dimension_id;
/** A file that cannot be read proposes nothing: the owner confirms the amounts anyway. */
const readOr = <T>(read: () => T[] | null): T[] => { try { return read() ?? []; } catch { return []; } };
export const earlierPool = (scope: AnyScope) => readOr(() => earlierPoolStore.readOnly()).filter(row => isOf(row, scope));
export const earlierTrades = () => readOr(() => earlierTradeStore.readOnly());

/** Every day on which something of an earlier version stands. */
export const earlierDays = (scope: AnyScope): string[] => [
  ...earlierPool(scope).flatMap(row => [row.as_of ?? statementDayOf(row.ts), ...(row.effective_date ? [row.effective_date] : [])]),
  ...earlierTrades().flatMap(row => row.lightyear_account !== undefined && row.lightyear_account === scope.lightyear_account ? [row.date] : []),
];

/** Days of valuations whose entry is gone, not registered or moves another amount. The books then do not hold the value recorded on that day. */
export const lostValuations = (scope: AccountScope, as_of: string, journals: readonly Journal[]): string[] => earlierPool(scope).flatMap(row => {
  if (row.record !== "checkpoint" || row.journal_id == null || statementDayOf(row.ts) > as_of) return [];
  const journal = journals.find(j => j.id === row.journal_id && j.registered && !j.is_deleted);
  try { if (journal && (row.fx_cents === undefined || journalBrokerNetCents(journal, scope) === row.fx_cents)) return []; } catch { /* An amount without a EUR value. */ }
  return [row.as_of ?? statementDayOf(row.ts)];
});

/** The USD and its EUR value at the end of a day, added up as they were recorded. Nothing is checked: the owner compares the amounts. */
export function earlierHeld(scope: AnyScope, as_of: string): { usd_cents: number; eur_cents: number } | undefined {
  const rows = earlierPool(scope).filter(row => statementDayOf(row.ts) <= as_of).sort((a, b) => a.ts - b.ts || Number(a.record === "checkpoint") - Number(b.record === "checkpoint"));
  if (!rows.length) return undefined;
  const from = rows.map(row => row.record).lastIndexOf("checkpoint");
  return rows.slice(from + 1).reduce((sum, row) => row.state === "committed" ? { usd_cents: sum.usd_cents + row.usd_cents, eur_cents: sum.eur_cents + row.eur_cents } : sum, { usd_cents: rows[from]?.usd_cents ?? 0, eur_cents: rows[from]?.eur_cents ?? 0 });
}
