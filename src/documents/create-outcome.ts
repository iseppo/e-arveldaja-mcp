import { HttpError } from "../http-client.js";
import { classifyMutationFailure, isMutationIndeterminate } from "../mutation-outcome.js";

export function isAmbiguousPostCreateFailure(error: unknown): boolean {
  // Only upstream outcomes can be ambiguous here: a plain Error at this stage
  // is a local pre-mutation guard (e.g. totals-correction or client-mismatch
  // refusal) thrown before any request, so it stays a definitive failure.
  return isMutationIndeterminate(error) || (
    error instanceof HttpError && classifyMutationFailure(error) === "indeterminate"
  );
}
