// Conflict detection only. Never rewrite a CSV ID, approve a skip on the
// folded value, or change the identifier bound into a plan or payload.
export function wiseActivityConflictKey(value: string): string | undefined {
  const match = /^(?:WISE:\s*)?(?:FEE:\s*)?(CARD_TRANSACTION|TRANSFER)-0*([1-9]\d*)(?::\S*)?$/.exec(value.trim().toUpperCase());
  return match && match[2]!.length <= 19 ? match[1] + "-" + match[2] : undefined;
}
