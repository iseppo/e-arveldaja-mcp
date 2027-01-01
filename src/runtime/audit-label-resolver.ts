import type { NamedConfig } from "../config.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { setAuditLogLabels, getCurrentAuditLogLabel } from "../audit-log.js";
import { buildAuditLogLabels } from "../audit-log-labels.js";
import { log } from "../logger.js";
import { runBackgroundRequest } from "../invocation-stop.js";

export function normalizeAuditCompanyName(companyName: string | null | undefined): string | null {
  if (typeof companyName !== "string") return null;
  const normalized = companyName.replace(/\s+/g, " ").trim();
  return normalized || null;
}

/**
 * After a failed company-name lookup the connection is not retried for this
 * long. Without it a stale key fired one hidden GET /invoice_info per tool call
 * (even credential-free ones), and three such 401s within 60 s tripped the
 * per-server 401 brake that also blocks healthy connections.
 */
export const AUDIT_LABEL_FAILURE_RETRY_MS = 5 * 60_000;

/** A tool that only reads the local logs answers without the name after this long. */
export const AUDIT_LOG_READ_WAIT_MS = 10_000;

export interface AuditLabelResolver {
  /**
   * Resolve (once, on first use) the audit-log company name for a connection index.
   * After `maxWaitMs` the caller goes on without it; the lookup itself continues,
   * and later calls join it or use its result.
   */
  ensureAuditLogLabelResolved(index: number, maxWaitMs?: number): Promise<void>;
  /** True while no lookup of this connection's company name has succeeded. */
  isCompanyNameUnknown(index: number): boolean;
  /** Verified company identity for a connection index, or null if not yet resolved. */
  getVerifiedCompanyIdentity(index: number): string | null;
}

/**
 * Owns the resolve-on-first-use audit-label machinery: the per-connection
 * resolved-company-name map (seeded from any pre-verified name on the config),
 * the label-application step, and the deduped async resolution that fills in a
 * company name from the connection's first real API read.
 *
 * Pre-verified names need no API call but still need to be applied on first
 * eligible use. Bootstrap and year checks must not migrate audit files.
 */
export function createAuditLabelResolver(opts: {
  allConfigs: readonly NamedConfig[];
  connectionContexts: ApiContext[];
  setupMode: boolean;
  now?: () => number;
}): AuditLabelResolver {
  const { allConfigs, connectionContexts, setupMode } = opts;
  const now = opts.now ?? Date.now;
  const resolvedAuditCompanyNames = new Map<number, string | null>();
  allConfigs.forEach((config, index) => {
    const verifiedCompanyName = normalizeAuditCompanyName(config.verifiedCompanyName);
    if (verifiedCompanyName) resolvedAuditCompanyNames.set(index, verifiedCompanyName);
  });
  const auditLabelResolutionPromises = new Map<number, Promise<void>>();
  const failedResolutionAt = new Map<number, number>();
  let labelsApplied = false;

  function applyAuditLogLabels(): void {
    const labels = buildAuditLogLabels(allConfigs.map((config, index) => ({
      connectionName: config.name,
      companyName: resolvedAuditCompanyNames.get(index) ?? undefined,
      currentLabel: getCurrentAuditLogLabel(config.name),
    })));

    setAuditLogLabels(allConfigs.flatMap(({ name }, index) => {
      const label = labels.get(name);
      return label && resolvedAuditCompanyNames.get(index) ? [{ connectionName: name, label }] : [];
    }));
    labelsApplied = true;
  }

  async function ensureAuditLogLabelResolved(index: number, maxWaitMs?: number): Promise<void> {
    const resolution = resolveAuditLogLabel(index); // never rejects
    if (maxWaitMs === undefined) return resolution;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, maxWaitMs); });
    await Promise.race([resolution, timeout]);
    clearTimeout(timer);
  }

  async function resolveAuditLogLabel(index: number): Promise<void> {
    if (setupMode || index < 0 || index >= connectionContexts.length) return;
    if (resolvedAuditCompanyNames.has(index) && labelsApplied) return;
    const failedAt = failedResolutionAt.get(index);
    if (failedAt !== undefined && now() - failedAt < AUDIT_LABEL_FAILURE_RETRY_MS) return;

    const existing = auditLabelResolutionPromises.get(index);
    if (existing) {
      await existing;
      return;
    }

    if (resolvedAuditCompanyNames.has(index)) {
      try {
        applyAuditLogLabels();
      } catch (error) {
        failedResolutionAt.set(index, now());
        log("warning", `Failed to apply verified audit labels: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    const pending = (async () => {
      try {
        // Hidden lookup the user never asked for: its 401 must not feed the
        // shared per-server 401 brake (stale connections would block healthy ones).
        const invoiceInfo = await runBackgroundRequest(signal =>
          connectionContexts[index]!.readonly.getInvoiceInfo({ excludeFromAuthBrake: true, signal }));
        const hadPrevious = resolvedAuditCompanyNames.has(index);
        const previousCompanyName = resolvedAuditCompanyNames.get(index);
        failedResolutionAt.delete(index);
        resolvedAuditCompanyNames.set(index, normalizeAuditCompanyName(invoiceInfo.invoice_company_name));
        try {
          applyAuditLogLabels();
        } catch (error) {
          if (hadPrevious) {
            resolvedAuditCompanyNames.set(index, previousCompanyName ?? null);
          } else {
            resolvedAuditCompanyNames.delete(index);
          }
          throw error;
        }
      } catch (error) {
        failedResolutionAt.set(index, now());
        log(
          "warning",
          `Failed to resolve audit log company name for connection "${allConfigs[index]!.name}": ` +
          `${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        auditLabelResolutionPromises.delete(index);
      }
    })();

    auditLabelResolutionPromises.set(index, pending);
    await pending;
  }

  return {
    ensureAuditLogLabelResolved,
    isCompanyNameUnknown: (index) => !setupMode && !resolvedAuditCompanyNames.has(index),
    getVerifiedCompanyIdentity: (index) => resolvedAuditCompanyNames.get(index) ?? null,
  };
}
