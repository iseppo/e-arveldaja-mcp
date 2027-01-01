import { HttpError } from "./http-client.js";
import { CompanySwitchConfirmationRequiredError } from "./connection-safety.js";
import { InvocationStoppedError } from "./invocation-stop.js";

export const MUTATION_OPERATIONS = [
  "create", "update", "delete", "upload",
  "confirm", "invalidate", "rollback",
] as const;

export type MutationOperation = typeof MUTATION_OPERATIONS[number];

export interface MutationCause {
  name: string;
  message: string;
  status?: number | "network";
  method?: string;
  path?: string;
}

export interface MutationIndeterminateContext {
  operation: MutationOperation;
  entity: string;
  entityId?: number;
  businessKey: string;
  affectedCaches: string[];
  cause: unknown;
  nextAction: string;
}

export function describeMutationCause(cause: unknown): MutationCause {
  // Diagnostics must never replace a potentially committed write with a
  // secondary error (for example an unreadable getter or missing toString).
  try {
    if (cause instanceof HttpError) {
      return {
        name: cause.name,
        message: cause.message,
        status: cause.status,
        method: cause.method,
        path: cause.path,
      };
    }
    if (cause instanceof Error) return { name: cause.name, message: cause.message };
    return { name: "UnknownThrownValue", message: String(cause) };
  } catch {
    return { name: "UnknownThrownValue", message: "Mutation failure details unavailable." };
  }
}

export class MutationIndeterminateError extends Error {
  readonly category = "mutation_indeterminate" as const;
  readonly mutationMayHaveOccurred = true;
  readonly operation: MutationOperation;
  readonly entity: string;
  readonly entityId?: number;
  readonly businessKey: string;
  readonly affectedCaches: string[];
  readonly cause: MutationCause;
  readonly nextAction: string;

  constructor(context: MutationIndeterminateContext) {
    const serializableCause = describeMutationCause(context.cause);
    super(
      context.operation + " " + context.businessKey + " is indeterminate. " +
        context.nextAction,
      { cause: serializableCause },
    );
    this.name = "MutationIndeterminateError";
    this.operation = context.operation;
    this.entity = context.entity;
    this.entityId = context.entityId;
    this.businessKey = context.businessKey;
    this.affectedCaches = [...context.affectedCaches];
    this.cause = serializableCause;
    this.nextAction = context.nextAction;
  }
}

/**
 * The ID of the record a create answer names. An answer that looks successful but
 * names none proves nothing the caller could show or check: the outcome is unknown.
 */
export function requireCreatedId(response: { created_object_id?: number } | undefined, entity: string, find: string): number {
  const id = response?.created_object_id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return id;
  throw new MutationIndeterminateError({
    operation: "create", entity, businessKey: entity, affectedCaches: [],
    cause: new Error("The create answer contained no usable ID"),
    nextAction: `e-arveldaja answered without the ID of the new ${entity}, so it is not known whether it exists. ${find} Do not repeat the creation before that.`,
  });
}

/**
 * A pre-send guard refused the write right before the request would have
 * been sent (after any rate-limit wait or retry delay): nothing was sent.
 */
export class WriteRefusedBeforeSendError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "WriteRefusedBeforeSendError";
  }
}

/**
 * Shared outcome classifier for a failed mutating request (POST/PATCH/PUT/DELETE).
 *
 * - "definitive": the server answered with a 4xx status (except 408), i.e. it
 *   rejected the request before committing anything. 429 counts as definitive:
 *   rate limiting is applied before the request is processed, so nothing was
 *   written (HttpClient already retries 429 for every method on that basis).
 * - "indeterminate": everything else — 5xx (the server may have committed the
 *   write and failed afterwards), 408 (the server gave up on a request it may
 *   have partly processed), network drops / timeouts / aborts / body-read
 *   failures (surfaced by HttpClient as `status: "network"`), an already
 *   classified MutationIndeterminateError, and any unknown thrown value.
 *
 * An indeterminate outcome must never be blindly retried: re-read the entity
 * first, or the retry can double-book.
 */
export type MutationFailureClass = "definitive" | "indeterminate";

// Batch handlers may catch rather than propagate a failed write. A successful
// local audit of that same error covers the outer tool boundary once.
const audited = new WeakSet<object>();
export function markMutationAudited(error: unknown): void {
  if (typeof error === "object" && error !== null) audited.add(error);
}
export function consumeMutationAudit(error: unknown): boolean {
  return typeof error === "object" && error !== null && audited.delete(error);
}

export function classifyMutationFailure(error: unknown): MutationFailureClass {
  try {
    if (isMutationIndeterminate(error)) return "indeterminate";
    // Thrown by the request guard before anything is sent.
    if (error instanceof CompanySwitchConfirmationRequiredError) return "definitive";
    if (error instanceof WriteRefusedBeforeSendError || error instanceof InvocationStoppedError) return "definitive";
    if (error instanceof HttpError) {
      const status = error.status;
      if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500 && status !== 408) {
        return "definitive";
      }
    }
  } catch {
    return "indeterminate";
  }
  return "indeterminate";
}

export function isMutationIndeterminate(
  error: unknown,
): error is MutationIndeterminateError {
  return error instanceof MutationIndeterminateError || (
    typeof error === "object" &&
    error !== null &&
    (error as { category?: unknown }).category === "mutation_indeterminate" &&
    (error as { mutationMayHaveOccurred?: unknown }).mutationMayHaveOccurred === true
  );
}
