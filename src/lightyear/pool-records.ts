import type { ApiContext } from "../tools/crud-tools.js";
import {
  findTargetMismatch,
  recoverUsdPoolIntents,
  withUsdPoolLock,
  type PoolKey,
  type UsdPoolReviewCode,
  type UsdPoolStore,
} from "./usd-pool.js";

/** Recover pending intents (under the pool lock unless the caller holds it) and re-read the store. */
export async function loadPoolRecords(
  api: ApiContext,
  store: UsdPoolStore,
  key: PoolKey,
  inLock: boolean,
): Promise<{ ok: true; records: ReturnType<UsdPoolStore["read"]> & object } | { ok: false; code: UsdPoolReviewCode }> {
  if (store.read() === null) return { ok: false, code: "usd_pool_unavailable" };
  const recovered = inLock
    ? await recoverUsdPoolIntents(api, store, key)
    : await withUsdPoolLock(key, store, () => recoverUsdPoolIntents(api, store, key));
  if (!recovered.ok) return { ok: false, code: recovered.code };
  const records = store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  if (findTargetMismatch(records, key)) return { ok: false, code: "usd_pool_target_mismatch" };
  return { ok: true, records };
}
