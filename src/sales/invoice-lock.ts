import { AsyncLocalStorage } from "node:async_hooks";

// Two API keys can address the same invoice. Serialize by invoice ID across
// connections, even when the company cannot be identified. Unrelated ledgers
// with the same ID may wait. Other processes and UI edits remain external.
// Re-entrant within one call: code already holding the lock of an ID (the
// guided façade around its own operation) runs directly instead of waiting
// for itself.
const tails = new Map<number, Promise<void>>();
const held = new AsyncLocalStorage<ReadonlySet<number>>();

export async function withSaleInvoiceLock<T>(
  id: number, run: () => Promise<T>,
): Promise<T> {
  const holding = held.getStore();
  if (holding?.has(id)) return run();
  const previous = tails.get(id) ?? Promise.resolve();
  const result = previous.then(() => held.run(new Set([...(holding ?? []), id]), run));
  const tail = result.then(() => undefined, () => undefined);
  tails.set(id, tail);
  try { return await result; }
  finally { if (tails.get(id) === tail) tails.delete(id); }
}
