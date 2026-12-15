import type { HoldProfile, HoldRegistry, HoldSpec } from "../../hold-spec.js";
import type { AmbiguousPairResult, AmbiguousReflessRow } from "./types.js";

// Inter-account reconciliation review codes (refactor C1). A pair or row
// without its own code is reported under the fallback code.

export type InterAccountAmbiguousPairCode = NonNullable<AmbiguousPairResult["code"]> | "ambiguous_pair";
export type InterAccountReflessCode = NonNullable<AmbiguousReflessRow["code"]> | "ambiguous_refless";
export type InterAccountReviewCode =
  | InterAccountAmbiguousPairCode
  | InterAccountReflessCode
  | "cross_currency_review"
  | "mirror_proposal";

const RECONCILE_TOOLS = ["reconcile_inter_account_transfers", "reconcile_bank_transactions", "accounting_inbox"] as const;
const STANDARD_FULL: readonly HoldProfile[] = ["standard", "full"];

/** "Confirm the right pair inline" / "delete the mirror after the owner approves". */
const confirmOrDeleteInline = (what: string) => ({
  kind: "ledger_correction", what, tools: ["confirm_transaction", "delete_transaction"], profiles: STANDARD_FULL,
} as const);

function reconciliation<C extends string>(code: C, exit: HoldSpec["exit"], effect: HoldSpec["effect"] = "review"): HoldSpec<C> {
  return { code, domain: "reconciliation", effect, exit, emitted_by: RECONCILE_TOOLS };
}

export const INTER_ACCOUNT_REVIEW_SPECS = {
  ambiguous_pair: reconciliation("ambiguous_pair",
    confirmOrDeleteInline("Several candidate legs: confirm the right pair inline after checking both statements.")),
  // Emitted when no leg has a signed outgoing marker (keep_side cannot help) and
  // when keep_side "incoming" lacks a verified incoming marker.
  direction_unresolved: reconciliation("direction_unresolved",
    confirmOrDeleteInline("Which account the money left is unproven: after the owner confirms it from the statements, confirm that leg inline and delete the mirror after approval (when the hold came from keep_side \"incoming\", re-running with keep_side \"outgoing\" also works).")),
  transfer_leg_outside_date_gap: reconciliation("transfer_leg_outside_date_gap",
    confirmOrDeleteInline("A leg or journal beyond max_date_gap may be the other side: confirm the pair inline, or delete the duplicate leg after the owner approves.")),
  possible_fee_deducted_transfer: reconciliation("possible_fee_deducted_transfer",
    confirmOrDeleteInline("The legs differ by a possible fee. Check both statements: if they are one transfer, book it once (the outgoing leg with the fee split) and remove the incoming mirror only after verifying it and with the owner's approval; only separate payments are confirmed each on its own.")),
  counterpart_lacks_own_origin: reconciliation("counterpart_lacks_own_origin",
    confirmOrDeleteInline("The mirror leg lacks own-origin evidence, so it is not deleted automatically: delete it inline after the owner approves.")),
  conflicting_transfer_amounts: reconciliation("conflicting_transfer_amounts",
    confirmOrDeleteInline("The legs' EUR amounts conflict: check both statements and book the transfer once at the correct EUR amount; verify the mirror and get the owner's approval before removing it.")),
  instruction_id_conflict: reconciliation("instruction_id_conflict",
    confirmOrDeleteInline("The payment instruction id names another candidate: confirm the right pair inline.")),
  instruction_id_unavailable: reconciliation("instruction_id_unavailable",
    confirmOrDeleteInline("An LHV MCP row has several plausible counterparts: confirm the right pair inline.")),
  ambiguous_refless: reconciliation("ambiguous_refless",
    confirmOrDeleteInline("A ref-less collision: confirm or delete the rows only after explicit approval.")),
  camt_marker_unverified: reconciliation("camt_marker_unverified",
    confirmOrDeleteInline("The CAMT marker fails its signature check: resolve the row by hand from the statement.")),
  own_account_not_bookable: reconciliation("own_account_not_bookable", {
    kind: "ledger_correction",
    what: "Give the own bank account a dimension in e-arveldaja, then reconcile again (or confirm inline).",
    tools: ["update_bank_account", "confirm_transaction"],
    profiles: STANDARD_FULL,
  }),
  unregistered_iban_needs_mirror: reconciliation("unregistered_iban_needs_mirror", {
    kind: "clears_when",
    evidence: "The other account's mirror row is imported (or the IBAN is registered as an own bank account); confirming inline is the alternative.",
  }),
  mirror_direction_unproven: reconciliation("mirror_direction_unproven",
    confirmOrDeleteInline("No signed direction: delete the mirror after the owner approves, or confirm a real transfer back inline.")),
  source_iban_conflict: reconciliation("source_iban_conflict", {
    kind: "ledger_correction",
    what: "The counterparty IBAN names only the source account: correct the account details, then reconcile.",
    tools: ["update_transaction"],
    profiles: STANDARD_FULL,
  }),
  mirror_iban_conflict: reconciliation("mirror_iban_conflict",
    confirmOrDeleteInline("The journal's counterparty IBAN does not establish this account as the mirror: check both statements, then book or delete the row.")),
  cross_currency_review: reconciliation("cross_currency_review",
    confirmOrDeleteInline("A cross-currency pair: confirm each leg with the correct per-account amounts after the owner approves.")),
  mirror_proposal: reconciliation("mirror_proposal", {
    kind: "owner_acknowledgement",
    tools: ["reconcile_inter_account_transfers", "reconcile_bank_transactions"],
    argument: "delete_proposed_mirrors",
    profiles: ["guided", "guided-sales", "standard", "full"],
  }, "advisory"),
} as const satisfies HoldRegistry<InterAccountReviewCode>;
