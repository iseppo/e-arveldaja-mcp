// Two API keys can address the same invoice. Serialize by invoice ID across
// connections, even when the company cannot be identified. Unrelated ledgers
// with the same ID may wait. Other processes and UI edits remain external.
const tails = new Map<number, Promise<void>>();

export async function withSaleInvoiceLock<T>(
  id: number, run: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(id) ?? Promise.resolve();
  const result = previous.then(run);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(id, tail);
  try { return await result; }
  finally { if (tails.get(id) === tail) tails.delete(id); }
}
