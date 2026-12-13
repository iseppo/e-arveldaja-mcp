import type { UsdPoolEvent } from "./usd-pool.js";

export interface LyPosting {
  accounts_id: number;
  accounts_dimensions_id?: number;
  type: "D" | "C";
  amount: number;
}

/** The pool event a command logs, before its intent/commit state is stamped. */
export type PendingPoolEvent = Omit<UsdPoolEvent, "state" | "journal_id" | "recorded_at">;

export interface LightyearSuppressedWarnings {
  already_booked: number;
  skipped_ticker: number;
}
