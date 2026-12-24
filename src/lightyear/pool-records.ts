import { isDeepStrictEqual } from "node:util";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { tradeHistory } from "./trade-history.js";
import { matchJournalsByRef } from "./journal-matching.js";
import { poolSourceDigest, type PoolStatementRow } from "./pool-statement.js";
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

/** Run under the pool lock. Bind a matching trade before committing its event.
 * The event ID is already pinned, so either interrupted write is retryable. */
export async function recoverPoolRecords(
  api: ApiContext, store: UsdPoolStore, key: PoolKey, candidates?: ReadonlyMap<string, Journal>,
  statement: readonly PoolStatementRow[] = [],
): ReturnType<typeof recoverUsdPoolIntents> {
  let history;
  try {
    // A simulation never reads or migrates the company's files.
    if (!store.simulated) {
      tradeHistory.reset();
      history = tradeHistory.read();
    }
  } catch {
    return { ok: false, code: "usd_pool_unavailable" };
  }
  const rows = new Map(history?.map(row => [row.reference, row]));
  return recoverUsdPoolIntents(api, store, key, candidates, {
    rows,
    matches(event, journals) {
      return event.effective_date ? matchJournalsByRef(journals, [
        { reference: event.ref, date: event.effective_date },
      ]).map(match => match.journal) : [];
    },
    bind(event, detail, listed, first) {
      const row = rows.get(event.ref);
      if (!row) return !event.trade_title && !event.reporting_method;
      const kind = event.kind === "buy_relief" ? "Buy" : "Sell";
      if (row.kind !== kind || row.lightyear_account !== key.lightyear_account ||
          event.document_number !== "LY:" + row.reference || event.effective_date !== row.date ||
          (kind === "Buy" && event.reporting_method !== row.reporting_method) ||
          !isDeepStrictEqual(event.postings, row.postings) || !detail.id ||
          (row.journal_id !== null && row.journal_id !== detail.id)) return false;
      // Older records lack an exact title. Require the recorded trade kind,
      // ticker and method, and consistency across all visible snapshots.
      const title = detail.title;
      const prefix = "Lightyear " + kind + ": ";
      const quantity = title?.startsWith(prefix) ? /^(\d+\.\d{6}) /.exec(title.slice(prefix.length))?.[1] : undefined;
      if (!title || !quantity || !row.ticker || !title.startsWith(prefix + quantity + " " + row.ticker + " ") ||
          (row.cost_basis && quantity !== Number(row.cost_basis.quantity).toFixed(6)) ||
          (event.trade_title !== undefined && title !== event.trade_title) ||
          // Sales at the broker's cost carry no reporting method in the title.
          (row.reporting_method && (kind === "Buy" || row.cost_basis) ? !title.endsWith(" [" + row.reporting_method + "]") : title.endsWith("]")) ||
          (listed.title != null && listed.title !== title) || (first?.title != null && first.title !== title)) return false;
      // A legacy title has no approved quantity of its own. Only an original
      // statement row matching the saved USD digest can supply missing evidence.
      if (!event.trade_title && !row.cost_basis) {
        const source = statement.filter(item => item.reference === event.ref);
        const order = source[0];
        if (!event.source_digest || source.length !== 1 || !order || order.type !== kind ||
            order.ticker !== row.ticker || order.ts !== event.ts || !Number.isFinite(order.quantity) ||
            order.quantity <= 0 || order.quantity.toFixed(6) !== quantity ||
            poolSourceDigest(source, event.ref) !== event.source_digest) return false;
      }
      return row.journal_id === detail.id || tradeHistory.upsertIf([{ ...row, journal_id: detail.id }], current =>
        current.some(saved => isDeepStrictEqual(saved, row)) && !current.some(saved => saved.journal_id === detail.id));
    },
  });
}

/** Recover pending intents (under the pool lock unless the caller holds it) and re-read the store. */
export async function loadPoolRecords(
  api: ApiContext,
  store: UsdPoolStore,
  key: PoolKey,
  inLock: boolean,
  statement?: readonly PoolStatementRow[],
): Promise<{ ok: true; records: ReturnType<UsdPoolStore["read"]> & object } | UsdPoolFailure> {
  if (store.read() === null) return { ok: false, code: "usd_pool_unavailable" };
  const recover = () => recoverPoolRecords(api, store, key, undefined, statement);
  const recovered = inLock ? await recover() : await withUsdPoolLock(key, store, recover);
  if (!recovered.ok) return recovered;
  const records = store.read();
  if (records === null) return { ok: false, code: "usd_pool_unavailable" };
  if (findTargetMismatch(records, key)) return { ok: false, code: "usd_pool_target_mismatch" };
  return { ok: true, records };
}
