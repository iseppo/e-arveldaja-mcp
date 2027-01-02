import type { HoldProfile, HoldRegistry, HoldSpec } from "../../hold-spec.js";
import type { AmbiguousPairResult, AmbiguousReflessRow, ThirdPartyPayerReviewReason } from "./types.js";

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

/** Each leg's confirm books the whole transfer, so confirming both books it twice. */
export const CONFIRM_ONE_LEG_INLINE = "confirm only one leg of the right pair inline, never both, with block_on_duplicate: true";
export const ONE_TRANSFER_ONE_LEG =
  "If both rows are one transfer, confirm only one leg against the other bank account, with each account's own amount and any fee split, and block_on_duplicate: true. " +
  "Never confirm both legs. Delete the other row only after the owner approves.";

/** "Confirm one leg of the right pair inline" / "delete the mirror after the owner approves". */
const confirmOrDeleteInline = (what: string) => ({
  kind: "ledger_correction", what, tools: ["confirm_transaction", "delete_transaction"], profiles: STANDARD_FULL,
} as const);

/** The signed marker and the stored type disagree: replace the row (DIRECTION_TYPE_CONFLICT_NEXT_ACTION). */
const DIRECTION_TYPE_CONFLICT_EXIT = {
  kind: "ledger_correction",
  what: "The statement marker and the stored direction disagree: check the row against the bank statement, delete this unconfirmed row with the owner's approval and import that statement again.",
  tools: ["delete_transaction"], profiles: STANDARD_FULL,
} as const;

function reconciliation<C extends string>(code: C, exit: HoldSpec["exit"], effect: HoldSpec["effect"] = "review"): HoldSpec<C> {
  return { code, domain: "reconciliation", effect, exit, emitted_by: RECONCILE_TOOLS };
}

export const INTER_ACCOUNT_REVIEW_SPECS = {
  ambiguous_pair: reconciliation("ambiguous_pair",
    confirmOrDeleteInline(`Several candidate legs: after checking both statements, ${CONFIRM_ONE_LEG_INLINE}.`)),
  // Emitted when no leg has a signed outgoing marker (keep_side cannot help) and
  // when keep_side "incoming" lacks a verified incoming marker.
  direction_unresolved: reconciliation("direction_unresolved",
    confirmOrDeleteInline("Which account the money left is unproven: after the owner confirms it from the statements, confirm that leg inline and delete the mirror after approval (when the hold came from keep_side \"incoming\", re-running with keep_side \"outgoing\" also works).")),
  transfer_leg_outside_date_gap: reconciliation("transfer_leg_outside_date_gap",
    confirmOrDeleteInline("A leg or journal beyond max_date_gap may be the other side. If an existing journal already books the transfer, never confirm its rows: after the owner approves, delete each draft row whose bank account the journal already moves. Confirm inline only a movement that is not booked yet.")),
  possible_fee_deducted_transfer: reconciliation("possible_fee_deducted_transfer",
    confirmOrDeleteInline("The legs, or a leg and an existing journal, differ by a possible fee. Check both statements: if they are one transfer, book it once (the outgoing leg with the fee split; correct an existing journal instead of confirming the second leg) and remove the leftover row only after verifying it and with the owner's approval; only separate payments are confirmed each on its own.")),
  counterpart_lacks_own_origin: reconciliation("counterpart_lacks_own_origin",
    confirmOrDeleteInline("The mirror leg lacks own-origin evidence, so it is not deleted automatically: delete it inline after the owner approves.")),
  conflicting_transfer_amounts: reconciliation("conflicting_transfer_amounts",
    confirmOrDeleteInline("The EUR amounts of the legs, or of a leg and an existing journal, conflict (each bank states its own value of a currency exchange): check both statements and book the transfer once at the correct EUR amount, never beside a journal that already books it; verify the mirror and get the owner's approval before removing it.")),
  instruction_id_conflict: reconciliation("instruction_id_conflict",
    confirmOrDeleteInline(`The payment instruction id names another candidate: ${CONFIRM_ONE_LEG_INLINE}.`)),
  instruction_id_unavailable: reconciliation("instruction_id_unavailable",
    confirmOrDeleteInline(`An LHV MCP row has several plausible counterparts: ${CONFIRM_ONE_LEG_INLINE}.`)),
  ambiguous_refless: reconciliation("ambiguous_refless",
    confirmOrDeleteInline("A ref-less collision: confirm or delete the rows only after explicit approval.")),
  camt_marker_unverified: reconciliation("camt_marker_unverified",
    confirmOrDeleteInline("The CAMT marker fails its signature check: resolve the row by hand from the statement.")),
  transfer_direction_type_conflict: reconciliation("transfer_direction_type_conflict", DIRECTION_TYPE_CONFLICT_EXIT),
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
    confirmOrDeleteInline(`A cross-currency pair. ${ONE_TRANSFER_ONE_LEG}`)),
  mirror_proposal: reconciliation("mirror_proposal", {
    kind: "owner_acknowledgement",
    tools: ["reconcile_inter_account_transfers", "reconcile_bank_transactions"],
    argument: "delete_proposed_mirrors",
    profiles: ["guided", "guided-sales", "standard", "full"],
  }, "advisory"),
} as const satisfies HoldRegistry<InterAccountReviewCode>;

// Exact-match auto-confirm reviews (duplicate-policy.ts). Registry metadata
// only: the reviews and skips are presented exactly as before.

const EXACT_MATCH_TOOLS = ["reconcile_bank_transactions", "auto_confirm_exact_matches"] as const;

function exactMatch<C extends string>(code: C, exit: HoldSpec["exit"], effect: HoldSpec["effect"] = "review"): HoldSpec<C> {
  return { code, domain: "reconciliation", effect, exit, emitted_by: EXACT_MATCH_TOOLS };
}

/** Confirm the transaction by hand against the right invoice (confirm_transaction with distributions). */
const confirmByHand = (what: string) => ({ kind: "ledger_correction", what, tools: ["confirm_transaction"], profiles: STANDARD_FULL } as const);

/** `needs_review` rows of a unique exact match (thirdPartyPayerReviewReason). */
export const EXACT_MATCH_REVIEW_SPECS = {
  // CLAUDE.md: a third-party payer is confirmed with reassign_client_to_invoice, which files the receipt under the invoice's client.
  third_party_payer: exactMatch("third_party_payer", {
    kind: "owner_acknowledgement",
    tools: ["confirm_transaction"],
    argument: "reassign_client_to_invoice",
    profiles: STANDARD_FULL,
  }),
  invoice_client_missing: exactMatch("invoice_client_missing", {
    kind: "ledger_correction",
    what: "Set the client on the invoice, then confirm the transaction with the invoice distribution.",
    tools: ["update_sale_invoice", "update_purchase_invoice", "confirm_transaction"],
    profiles: STANDARD_FULL,
  }),
} as const satisfies HoldRegistry<ThirdPartyPayerReviewReason>;

/** The code prefix (`<code>: …`) of an exact-match skip reason. */
export type ExactMatchSkipCode =
  | "ambiguous_invoice_candidates"
  | "ambiguous_foreign_invoice_base"
  | "direction_unproven"
  | "document_reference_review"
  | "payment_text_names_other_invoice"
  | "fx_difference_review"
  | "currency_unproven"
  | "reference_clipped"
  | "salary_payment"
  | "sale_credit_note"
  | "direction_type_conflict"
  | "invoice_direction_conflict"
  | "state_treasury_review"
  | "transaction_not_pending";

/** `skipped` rows of the exact-match pass, by the code that starts their reason. */
export const EXACT_MATCH_SKIP_SPECS = {
  ambiguous_invoice_candidates: exactMatch("ambiguous_invoice_candidates",
    confirmByHand("Several invoices match: review the references, then confirm the transaction against the right one.")),
  ambiguous_foreign_invoice_base: exactMatch("ambiguous_foreign_invoice_base",
    confirmByHand("Several invoices compete on a foreign-currency base amount: match the transaction by hand.")),
  direction_unproven: exactMatch("direction_unproven",
    confirmByHand("No checksum-verified CAMT direction or invoice client: confirm the transaction by hand after checking the statement.")),
  document_reference_review: exactMatch("document_reference_review",
    confirmByHand("The invoice named in the payment text needs review before it is confirmed.")),
  payment_text_names_other_invoice: exactMatch("payment_text_names_other_invoice",
    confirmByHand("The payment text names another invoice: ask which invoice the payment settles (enter it first if missing), then confirm it.")),
  fx_difference_review: exactMatch("fx_difference_review",
    confirmByHand("The foreign-amount settlement cannot be proven: resolve the reason given, then confirm the transaction by hand.")),
  currency_unproven: exactMatch("currency_unproven",
    confirmByHand("The currency evidence is missing or conflicting: confirm the transaction by hand.")),
  // Astra high B3: ref_number is the prefix of a longer reference (owner decision 2026-12-17: individual confirmation).
  reference_clipped: exactMatch("reference_clipped",
    confirmByHand("The bank reference was cut to 20 characters: check the original statement or transfer for the full reference, then confirm the transaction against the right invoice individually.")),
  // Astra r2 (M3): explicit salary evidence; linked to the payroll calculation in the e-arveldaja UI (no API route).
  salary_payment: exactMatch("salary_payment",
    confirmByHand("The row says it is a salary payment (listed in salary_payment_rows, not errors): the owner links it to the payroll calculation in e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus), or, for salary paid another way (Wise money to 1360), confirms the row to 1360 and marks the calculation paid (\"Mark as paid\", „Märgi makstuks”), or, for a payment in another month than the payout, adds a manual 1360 payment on the payout („Lisa käsitsi”, add manually, dated in the payout month) and confirms the row to 1360 with the reporting person's dimension; only a payment the owner says is not salary is confirmed against its invoice individually.")),
  sale_credit_note: exactMatch("sale_credit_note",
    confirmByHand("The matching sale invoice is a credit note, money owed to the customer: for a refund paid out confirm the transaction to the receivables account (usually 1210) with the client set; for money that came in confirm it against the invoice the customer paid.")),
  // The confirm itself refuses such a row (transactions.api.ts), so the exit is a corrected row, not a confirmation.
  direction_type_conflict: exactMatch("direction_type_conflict", DIRECTION_TYPE_CONFLICT_EXIT),
  // Refused by the confirm itself too (invoiceDirectionConflictText): a wrong type is corrected by a new row, a real refund goes to 1210 / 2310.
  invoice_direction_conflict: exactMatch("invoice_direction_conflict", {
    kind: "ledger_correction",
    what: "The stored direction is the wrong way round for the matched invoice: check the bank statement. A wrong type is corrected by deleting this unconfirmed row with the owner's approval and importing the statement again or creating the row again with the right type; a real refund is confirmed to the receivables or payables account.",
    tools: ["delete_transaction", "create_transaction", "confirm_transaction"],
    profiles: STANDARD_FULL,
  }),
  state_treasury_review: exactMatch("state_treasury_review",
    confirmByHand("The state treasury (Rahandusministeerium) paid or was paid for another state body and the payment text does not settle one invoice: resolve the reason given, then confirm the transaction against the right invoice and move it to that invoice's client with reassign_client_to_invoice.")),
  // executor.ts limitProjectionToTransactions: a requested transaction_ids entry that is not pending.
  transaction_not_pending: exactMatch("transaction_not_pending", {
    kind: "not_a_hold",
    reason: "A requested transaction id is not a pending (unconfirmed) bank transaction: there is nothing to confirm; reported for transparency.",
  }, "advisory"),
} as const satisfies HoldRegistry<ExactMatchSkipCode>;

/** Result-row statuses of the exact-match pass other than a confirmation (presenter.ts ReconExactMatchBlockedRow). */
export type ExactMatchResultHoldCode = "blocked_duplicate_suspect";

/** `results` rows that hold a match instead of confirming it. */
export const EXACT_MATCH_RESULT_SPECS = {
  // block_on_duplicate with a same-key bank posting (executor.ts enrichExactMatchProjectionWithDuplicateGuard;
  // CLAUDE.md "Cross-mechanism bank-posting duplicate guard": a suspect, never a certainty).
  blocked_duplicate_suspect: exactMatch("blocked_duplicate_suspect",
    confirmByHand("Verify each conflicting_journal_ids journal against the bank statement. If one books this payment, it is already booked: do not confirm it. " +
      "If none does, confirm the transaction with confirm_transaction without block_on_duplicate.")),
} as const satisfies HoldRegistry<ExactMatchResultHoldCode>;
