import type { ApiContext } from "../tools/crud-tools.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import {
  eventJournalGuidance,
  findTargetMismatch,
  recoverUsdPoolIntents,
  statementReferences,
  withUsdPoolLock,
  type PoolKey,
  type UsdPoolEvent,
  type UsdPoolFailure,
  type UsdPoolStore,
} from "./usd-pool.js";

/** Recovery is scoped to the owning account even when a reference blocks a different one. */
export function statementEventHold(event: UsdPoolEvent): FxReviewReason {
  if (event.state !== "intent") {
    return fxReason("usd_pool_event_mismatch", event.journal_id !== null ? eventJournalGuidance(event.journal_id) : undefined);
  }
  const account = event.pool_key.lightyear_account;
  const guidance = [];
  if (/^[A-Z0-9]{3,32}$/.test(account)) guidance.push(`Original lightyear_account: ${account}.`);
  if (event.journal_id != null && Number.isSafeInteger(event.journal_id) && event.journal_id > 0) {
    guidance.push(`Check journal ${event.journal_id} with get_journal. Do not recreate or confirm it.`);
  }
  return fxReason("usd_pool_uncertain_outcome", guidance.join(" "));
}

/** LY document references are connection-wide. A corrected export may route
 * the same reference outside USD valuation, even after a currency change. */
export function poolHoldsForOrdinaryRows(store: UsdPoolStore, refs: ReadonlySet<string>): Map<string, FxReviewReason> {
  const held = new Map<string, FxReviewReason>();
  if (!refs.size) return held;
  store.reset();
  const records = store.read();
  if (records === null) {
    for (const ref of refs) held.set(ref, fxReason("usd_pool_unavailable"));
    return held;
  }
  for (const event of statementReferences(records).values()) {
    if (!refs.has(event.ref)) continue;
    held.set(event.ref, statementEventHold(event));
  }
  return held;
}

/** Recover pending intents (under the pool lock unless the caller holds it) and re-read the store. */
export async function loadPoolRecords(
  api: ApiContext,
  store: UsdPoolStore,
  key: PoolKey,
  inLock: boolean,
): Promise<{ ok: true; records: ReturnType<UsdPoolStore["read"]> & object } | UsdPoolFailure> {
  if (store.read() === null) return { ok: false, code: "usd_pool_unavailable" };
  const recovered = inLock
    ? await recoverUsdPoolIntents(api, store, key)
    : await withUsdPoolLock(key, store, () => recoverUsdPoolIntents(api, store, key));
  if (!recovered.ok) return recovered;
  const records = store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  if (findTargetMismatch(records, key)) return { ok: false, code: "usd_pool_target_mismatch" };
  return { ok: true, records };
}
