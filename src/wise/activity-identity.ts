// Conflict detection only. Never rewrite a CSV ID, approve a skip on the
// folded value, or change the identifier bound into a plan or payload.
export function wiseActivityConflictKey(value: string): string | undefined {
  const match = /^(?:WISE:\s*)?(?:FEE:\s*)?(CARD_TRANSACTION|TRANSFER)-0*([1-9]\d*)(?::\S*)?$/.exec(value.trim().toUpperCase());
  return match && match[2]!.length <= 19 ? match[1] + "-" + match[2] : undefined;
}

// An owner-verified foreign-currency card payment booked at the EUR amount
// that left the EUR balance. The marker follows "[wise_reviewed]" so the
// narrative cap never trims it; the Wise fee is inside the EUR amount.
export interface ReviewedFx {
  readonly currency: string;
  readonly amount: string;
}

export function reviewedFxNarrative(fx: ReviewedFx): string {
  return `fx=${fx.currency}:${fx.amount} Wise fee not separated (included)`;
}

export function reviewedFxOf(description?: string | null): ReviewedFx | undefined {
  const match = /^WISE:CARD_TRANSACTION-[1-9]\d* \[wise_reviewed\] fx=([A-Z]{3}):((?:0|[1-9]\d*)\.\d{2}) /.exec(description ?? "");
  return match && match[1] !== "EUR" ? { currency: match[1]!, amount: match[2]! } : undefined;
}
