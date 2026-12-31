import { z } from "zod";
import { classifyMutationFailure } from "../../mutation-outcome.js";
import { toolError } from "../../tool-error.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { logAudit, type AuditAction, type AuditEntityType } from "../../audit-log.js";
import { toolResponse } from "../../tool-response.js";

export function uncertainLifecycle(tool: string, entity: AuditEntityType, id: number, error: unknown) {
  if (classifyMutationFailure(error) !== "indeterminate") throw error;
  logAudit({ tool, action: "MUTATION_INDETERMINATE", entity_type: entity, entity_id: id,
    summary: `Uncertain outcome of ${tool} for ${id}`, details: {} });
  return toolError({ error: `${tool} may have succeeded. Check the current record and any deliveries before further action. Do not retry.`,
    entity, id, category: "mutation_indeterminate", retry: "never", mutation_may_have_occurred: true });
}

export const equityReviewParam = z.boolean().optional().describe(
  "Only after accountant review and owner approval of this reserve movement or reversal. Requires the single-use equity_exception_handle from the refusal.",
);

/** Past-tense verb of a single-record lifecycle action; its lower case form is the response action. */
export type LifecycleVerb = "Deleted" | "Confirmed" | "Invalidated" | "Deactivated" | "Reactivated";

const AUDIT_ACTION_BY_VERB: Record<LifecycleVerb, AuditAction> = {
  Deleted: "DELETED", Confirmed: "CONFIRMED", Invalidated: "INVALIDATED", Deactivated: "DEACTIVATED", Reactivated: "REACTIVATED",
};

/**
 * Handler for the plain single-record lifecycle tools (delete / confirm /
 * invalidate / deactivate / reactivate by `id`) that do nothing beyond the API
 * call, one audit entry and the standard `toolResponse` envelope. The API call
 * runs first, with uncertain outcomes audited separately. Tools with
 * pre-reads, approval gates, extra parameters, batch logic or a different
 * output keep their own handlers.
 */
export function lifecycleHandler(
  tool: string,
  verb: LifecycleVerb,
  entityType: AuditEntityType,
  run: (id: number) => Promise<unknown>,
  exceptions: readonly string[] = [],
): (args: { id: number }) => Promise<CallToolResult> {
  const label = entityType.replace(/_/g, " ");
  return async ({ id }) => {
    let result;
    try { result = await run(id); }
    catch (error) {
      if (entityType !== "sale_invoice" && entityType !== "journal" && entityType !== "transaction") throw error;
      return uncertainLifecycle(tool, entityType, id, error);
    }
    logAudit({
      tool, action: AUDIT_ACTION_BY_VERB[verb], entity_type: entityType, entity_id: id,
      summary: `${verb} ${label} ${id}`,
      details: exceptions.length ? { equity_exception: { categories: exceptions, acknowledged: true } } : {},
    });
    return toolResponse({
      action: verb.toLowerCase(),
      entity: entityType,
      id,
      message: `${verb} ${label} ${id}.`,
      raw: result,
    });
  };
}
