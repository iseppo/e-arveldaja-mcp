import { poolKeyId, statementReferences, usdPoolRecordKey,
  type PoolKey, type UsdPoolEvent, type UsdPoolRecord, type UsdPoolStore } from "./usd-pool.js";
import type { PoolPosting } from "./journal-evidence.js";
import { mixedTitle, type MixedMonth } from "./monthly-mixed.js";

/** All deltas reserve together under the same pool lock. Their timestamps are
 * the original transaction times. Their evidence is one month-end journal. */
export function reserveMonthlyEvents(
  mixed: MixedMonth, date: string, postings: PoolPosting[], store: UsdPoolStore, key: PoolKey,
) {
  const net = postings.reduce((total, p) => {
    if (p.accounts_id !== key.broker_account || (key.broker_dimension_id !== null && p.accounts_dimensions_id !== key.broker_dimension_id)) return total;
    return total + (p.type === "D" ? p.amount_cents : -p.amount_cents);
  }, 0);
  if (!Number.isSafeInteger(net)) throw new Error("Unsafe monthly broker balance.");
  const title = mixedTitle(mixed.summary);
  const intents = mixed.events.map(({ source_evidence, ...event }): UsdPoolEvent => {
    if (!event.source_digest || poolKeyId(event.pool_key) !== poolKeyId(key)) throw new Error("Unbound monthly event.");
    return { ...event, mixed_title: title, journal_broker_net_cents: net, document_number: mixed.summary.document_number,
      effective_date: date, postings, recorded_at: new Date().toISOString(), journal_id: null, state: "intent",
      ...(source_evidence ? { mixed_zero_evidence: source_evidence } : {}) };
  });
  const absent = (records: readonly UsdPoolRecord[]) => {
    const existing = statementReferences(records);
    return records.length + intents.length <= 4000 && intents.every(event => !existing.has(event.ref));
  };
  if (store.upsertIf) {
    if (!store.upsertIf(intents, absent)) throw new Error("Monthly event conflict.");
  } else {
    const records = store.read();
    if (!records || !absent(records)) throw new Error("Monthly event conflict.");
    store.upsert(intents);
  }
  return {
    reject: () => store.remove(intents.map(usdPoolRecordKey)),
    bind: (journal_id: number, state: "intent" | "committed") =>
      store.upsert(intents.map(event => ({ ...event, journal_id, state }))),
  };
}
