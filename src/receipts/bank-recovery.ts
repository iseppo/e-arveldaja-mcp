import type { BankConfirmationPartial } from "../banking/confirmation-outcome.js";

/** Recovery text is built only from typed phase outcomes and IDs, never upstream messages. */
export function bankRecovery(partial: BankConfirmationPartial): string {
  const update = partial.client_update;
  const steps = [
    update ? `Client changed from ${update.from} to ${update.to}.` :
      partial.mutation_may_have_occurred && !partial.register_attempted ? "Client update may have occurred." : "",
    partial.register_attempted ? `Registration ${partial.registration ?? "unknown"}.` : "Registration not attempted.",
    partial.rollback && partial.rollback !== "not_attempted" ? `Client rollback ${partial.rollback}.` : "",
    partial.observed_status ? `Last observed transaction status ${partial.observed_status}.` : "",
  ];
  return steps.filter(Boolean).join(" ");
}
