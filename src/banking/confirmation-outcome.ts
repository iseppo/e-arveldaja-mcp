import { MutationIndeterminateError } from "../mutation-outcome.js";
import type { Transaction } from "../types/api.js";
import { TransactionMaterialDriftError } from "./transaction-material-snapshot.js";

/** Separate what we wrote from what a later read observed (possibly another writer). */
export interface BankConfirmationPartial {
  transaction_id: number;
  category: "transaction_material_drift" | "mutation_indeterminate" | "registration_failed";
  register_attempted: boolean;
  registration?: "rejected" | "unknown";
  rollback?: "not_attempted" | "skipped" | "failed" | "unknown" | "restored";
  observed_status?: "PROJECT" | "CONFIRMED" | "VOID" | "UNKNOWN";
  mutation_occurred: boolean;
  mutation_may_have_occurred?: boolean;
  changed_fields: readonly string[];
  known_objects: TransactionMaterialDriftError["known_objects"];
  client_update: TransactionMaterialDriftError["client_update"];
  automatic_retry_forbidden: true;
  fresh_preview_required: true;
}

const evidence = Symbol("bank confirmation evidence");

/** Preserve HttpError / MutationIndeterminateError identities for existing callers.
 * The enumerable fields support toolError, the symbol selects only our safe projection. */
export function afterRegistration(
  error: Error, id: number, written: { from: number | null; to: number } | undefined,
  registration: "rejected" | "unknown", rollback: NonNullable<BankConfirmationPartial["rollback"]>,
  observed?: Transaction, changedFields: readonly string[] = ["registration"],
): Error {
  const status = observed?.id === id && !observed.is_deleted ? observed.status : undefined;
  const partial: BankConfirmationPartial = {
    transaction_id: id, category: error instanceof MutationIndeterminateError ? "mutation_indeterminate" : "registration_failed",
    register_attempted: true, registration, rollback,
    observed_status: status === "PROJECT" || status === "CONFIRMED" || status === "VOID" ? status : "UNKNOWN",
    // A lost reply whose readback already shows CONFIRMED must not claim "no mutation".
    mutation_occurred: !!written || (registration === "unknown" && status === "CONFIRMED"),
    mutation_may_have_occurred: !!written || registration === "unknown",
    changed_fields: changedFields, known_objects: written ? [{ entity_type: "transaction", entity_id: id, outcome: "updated" }] : [],
    client_update: written ? { ...written, outcome: "updated" } : null,
    automatic_retry_forbidden: true, fresh_preview_required: true,
  };
  return Object.assign(error, partial, { [evidence]: partial });
}

export function bankConfirmationPartial(error: unknown, id: number): BankConfirmationPartial | undefined {
  if (error instanceof Error && evidence in error) return error[evidence] as BankConfirmationPartial;
  if (error instanceof TransactionMaterialDriftError) {
    return {
      transaction_id: id, category: error.category, register_attempted: error.register_attempted,
      observed_status: error.observed_status,
      mutation_occurred: error.mutation_occurred, mutation_may_have_occurred: error.mutation_may_have_occurred,
      changed_fields: error.changed_fields, known_objects: error.known_objects, client_update: error.client_update,
      automatic_retry_forbidden: true, fresh_preview_required: true,
    };
  }
  if (error instanceof MutationIndeterminateError && error.entity === "transaction") {
    return {
      transaction_id: id, category: error.category, register_attempted: error.operation !== "update",
      mutation_occurred: false, mutation_may_have_occurred: true,
      changed_fields: error.operation === "confirm" ? ["registration"] : ["clients_id"], known_objects: [], client_update: null,
      automatic_retry_forbidden: true, fresh_preview_required: true,
    };
  }
  return undefined;
}
