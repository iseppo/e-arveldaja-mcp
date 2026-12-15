// Hold/review code registry shape (refactor plan §1.4, §3.3, step C1).
//
// Each domain keeps its own registry of this shape, keyed by the domain's code
// union, so a code added to the union without a HoldSpec fails `tsc`. The
// contract test (hold-spec.contract.test.ts) collects the registries and
// checks every named exit tool against the committed tool-surface snapshots.
// Nothing here changes what is held or what is shown.

/** The named tool profiles whose surfaces are snapshotted (custom is standard minus opt-outs). */
export type HoldProfile = "guided" | "guided-sales" | "standard" | "full";

export type HoldDomain = "camt" | "reconciliation" | "wise";

/**
 * blocks_write: nothing is written for the row until the hold clears.
 * review: the row is held or reported and a person decides.
 * advisory: reported only; no decision is needed to proceed.
 */
export type HoldEffect = "blocks_write" | "review" | "advisory";

export type HoldExit =
  /** The owner releases or acknowledges the hold through a tool argument. Any listed tool suffices. */
  | { readonly kind: "owner_acknowledgement"; readonly tools: readonly string[]; readonly argument: string; readonly profiles: readonly HoldProfile[] }
  /** The owner corrects the ledger (or books the row by hand) with one of these tools, then re-runs. */
  | { readonly kind: "ledger_correction"; readonly what: string; readonly tools: readonly string[]; readonly profiles: readonly HoldProfile[] }
  /** The hold clears by itself once this evidence exists. */
  | { readonly kind: "clears_when"; readonly evidence: string }
  /** The caller corrects its own input (an argument of the same call) and re-runs. */
  | { readonly kind: "fix_input"; readonly what: string }
  /** No tool or argument ends the hold. */
  | { readonly kind: "none"; readonly reason: string; readonly suggested_exit: string }
  /** Not a hold: an outcome reported for transparency. */
  | { readonly kind: "not_a_hold"; readonly reason: string };

export interface HoldSpec<C extends string = string> {
  readonly code: C;
  readonly domain: HoldDomain;
  readonly effect: HoldEffect;
  readonly exit: HoldExit;
  /** Public tools whose output can carry the code. */
  readonly emitted_by: readonly string[];
}

export type HoldRegistry<C extends string> = { readonly [K in C]: HoldSpec<K> };

/** Where an accepted exit-less hold was decided. */
export interface ExitlessDecision {
  /** The decision record (owner or plan reference). */
  readonly decision: string;
}

const M1_OWNER_DELIVERABLE: ExitlessDecision = {
  decision: "root-cause-2026-12-15/PLAN.md section 6, criterion 4: listed for the owner at the end of milestone 1, who decides which get an exit",
};

/**
 * Every hold accepted with exit "none" (C1 exit contract), with its decision.
 * The list can only shrink: the contract test fails on an exit-less code not
 * listed here, on a listed code that has an exit, and on a code added here
 * that was not in the milestone-1 list.
 */
export const ACCEPTED_EXITLESS_HOLDS: Readonly<Record<string, ExitlessDecision>> = {
  cross_source_ambiguous: M1_OWNER_DELIVERABLE,
  cross_source_possible_duplicate: M1_OWNER_DELIVERABLE,
  camt_booking_date_mismatch: M1_OWNER_DELIVERABLE,
  camt_split_entry_day: M1_OWNER_DELIVERABLE,
  camt_settlement_time_unreadable: M1_OWNER_DELIVERABLE,
  camt_journal_conflict: M1_OWNER_DELIVERABLE,
  camt_partial_legacy_import: M1_OWNER_DELIVERABLE,
  transfer_leg_ack_nonunique_movement: M1_OWNER_DELIVERABLE,
  transfer_leg_ack_journal_already_claimed: M1_OWNER_DELIVERABLE,
  transfer_leg_ack_multiple_journals: M1_OWNER_DELIVERABLE,
  camt_ack_nonunique_movement: M1_OWNER_DELIVERABLE,
  camt_ack_multiple_candidates: M1_OWNER_DELIVERABLE,
  camt_ack_journal_already_claimed: M1_OWNER_DELIVERABLE,
};

/** `never` default of an exhaustive switch over a registry's code union. */
export function unroutedHoldCode(code: never): never {
  throw new Error(`Hold code without routing: ${String(code)}`);
}
