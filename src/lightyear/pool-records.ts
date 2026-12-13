import type { ApiContext } from "../tools/crud-tools.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import {
  eventJournalGuidance,
  findTargetMismatch,
  recoverUsdPoolIntents,
  withUsdPoolLock,
  type PoolKey,
  type UsdPoolFailure,
  type UsdPoolStore,
} from "./usd-pool.js";

/** LY document references are connection-wide. A corrected export may route
 * the same reference outside USD valuation, even after a currency change. */
export function poolHoldsForOrdinaryRows(store: UsdPoolStore, refs: ReadonlySet<string>): Map<string, FxReviewReason> {
  const held = new Map<string, FxReviewReason>();
  if (!refs.size) return held;
  store.reset();
  for (const event of store.read() ?? []) {
    if (event.record !== "event" || !refs.has(event.ref)) continue;
    held.set(event.ref, event.state === "intent"
      ? fxReason("usd_pool_uncertain_outcome")
      : fxReason("usd_pool_event_mismatch", event.journal_id !== null ? eventJournalGuidance(event.journal_id) : undefined));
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
