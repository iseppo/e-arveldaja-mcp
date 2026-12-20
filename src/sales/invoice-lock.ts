import { AsyncLocalStorage } from "node:async_hooks";

// Two API keys can address the same invoice. Serialize by invoice ID across
// connections, even when the company cannot be identified. Unrelated ledgers
// with the same ID may wait. Other processes and UI edits remain external.
// Re-entrant within one call: code already holding the lock of an ID (the
// guided façade around its own operation) runs directly instead of waiting
// for itself. Ownership ends when the holder's run settles: work it left
// running (a detached promise) queues like any other caller.
const tails = new Map<number, Promise<void>>();
const held = new AsyncLocalStorage<ReadonlyMap<number, { live: boolean }>>();

export async function withSaleInvoiceLock<T>(
  id: number, run: () => Promise<T>,
): Promise<T> {
  const holding = held.getStore();
  if (holding?.get(id)?.live) return run();
  const previous = tails.get(id) ?? Promise.resolve();
  const ownership = { live: true };
  const owned = new Map(holding ?? []);
  owned.set(id, ownership);
  const result = previous.then(() => held.run(owned, async () => {
    try { return await run(); }
    finally { ownership.live = false; }
  }));
  const tail = result.then(() => undefined, () => undefined);
  tails.set(id, tail);
  try { return await result; }
  finally { if (tails.get(id) === tail) tails.delete(id); }
}
