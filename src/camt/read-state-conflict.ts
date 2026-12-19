/**
 * Astra final B1: the same record listed with another status (or deleted flag)
 * by two reads of one run. A lagging list can show a draft as confirmed or the
 * reverse; the merge would let either copy win silently, so the run stops.
 * `state` is the record's status-like key; records this run wrote are exempt.
 */
export function readsConflictOnState<T extends { id?: number }>(
  earlier: readonly T[],
  fresh: readonly T[],
  state: (record: T) => string,
  own: ReadonlySet<number | undefined> = new Set(),
): boolean {
  const earlierState: Record<number, string> = {};
  for (const record of earlier) if (record.id !== undefined) earlierState[record.id] = state(record);
  return fresh.some(record => {
    if (record.id === undefined || own.has(record.id) || !Object.hasOwn(earlierState, record.id)) return false;
    return earlierState[record.id] !== state(record);
  });
}
