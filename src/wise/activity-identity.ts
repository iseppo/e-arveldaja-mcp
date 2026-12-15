import { reviewedFx } from "../ledger-markers/description-codec.js";

// Conflict detection only (wiseActivityConflictKey), and the removal of a
// "[wise_reviewed]" copy from statement free text (withoutReviewedMarker):
// both live in the description codec.
export { wiseActivityConflictKey, withoutReviewedMarker } from "../ledger-markers/description-codec.js";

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
  return reviewedFx(description);
}
