/** Leave room for inspection guidance within the guided batch budget.
 * Entries must contain only IDs and server-defined outcomes. */
export function boundedRecoveryList(entries: readonly string[]): { list: string; omitted: number } {
  let list = "";
  let shown = 0;
  for (const entry of entries) {
    const addition = (shown ? ", " : "") + entry;
    if (list.length + addition.length > 11000) break;
    list += addition;
    shown++;
  }
  return { list, omitted: entries.length - shown };
}
