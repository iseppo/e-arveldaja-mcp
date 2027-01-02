import { assertInvocationMayWrite, hasWritten, isShuttingDown, runInvocation, stopCauseOf, type InvocationRun } from "../invocation-stop.js";
import { createFeedbackSuggestion } from "./feedback-suggestion.js";
import { createReleaseHint } from "./whats-new.js";
import { installShutdownHandlers } from "../shutdown.js";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { reportOversizedStdioMessage } from "../inline-input-limit.js";
import {
  loadDotenvFiles,
  loadAllConfigs,
  type NamedConfig,
  NO_API_CREDENTIALS_FOUND_MESSAGE,
  getCredentialSetupInfo,
  findImportableApiKeyFiles,
  getToolProfileConfig,
  credentialImportUnavailableAdvice,
  type CredentialStorageScope,
  type Config,
  type CredentialSetupInfo,
  type ToolExposureConfig,
} from "../config.js";
import { runWithExtra } from "../progress.js";
import { HttpClient } from "../http-client.js";
import { readOnlyModeEnabled } from "../read-only-mode.js";
import { buildConnectionFingerprint } from "../connection-fingerprint.js";
import { adoptedCompany, ensureCompanyIdentity } from "../company-identity.js";
import { hasAuthenticatedSuccess } from "../api-health.js";
import { isRecord } from "../record-utils.js";
import { ClientsApi } from "../api/clients.api.js";
import { ProductsApi } from "../api/products.api.js";
import { JournalsApi } from "../api/journals.api.js";
import { TransactionsApi } from "../api/transactions.api.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { PurchaseInvoicesApi } from "../api/purchase-invoices.api.js";
import { ReferenceDataApi } from "../api/readonly.api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { createElicitor } from "../elicitation.js";
import { persistStartupCredentialImport } from "../tools/credential-tools.js";
import { toolError } from "../tool-error.js";
import { z } from "zod";
import { toMcpJson } from "../mcp-json.js";
import { setLogger, log } from "../logger.js";
import {
  maybeImportCredentialsOnStartup,
  type StartupCredentialImportOutcome,
} from "../startup-credential-import.js";
import { getAllowedRootsStartupWarning } from "../file-validation.js";
import { initAuditLog, logAudit } from "../audit-log.js";
import { serializeToolMutationError } from "../mutation-audit.js";
import { initAccountingRulesConnection } from "../accounting-rules.js";
import { createPublicToolRegistrar } from "../public-tool-registrar.js";
import { exposureForProfile, isToolVisibleForProfile, type ToolProfile } from "../tool-profile.js";
import { TOOL_CATALOG } from "../tool-catalog.js";
import { buildServerInstructions } from "./server-instructions.js";
import {
  type ConnectionSnapshot,
  ConnectionSwitchInterruptedError,
  captureSnapshot,
  assertSnapshotCurrent,
  resolveDefaultConnectionIndex,
  buildConnectionMismatchPayload,
  assertWriteAllowedAfterSwitch,
  recordWriteSucceededAfterSwitch,
  buildCompanySwitchConfirmationPayload,
  buildCompanySwitchPendingNotice,
  COMPANY_SWITCH_CONFIRMATION_ARG,
} from "../connection-safety.js";
import { createInvocationStorage, createScopedApiContext } from "../runtime/invocation-scope.js";
import { createConnectionState } from "../runtime/connection-manager.js";
import { AUDIT_LOG_READ_WAIT_MS, createAuditLabelResolver, normalizeAuditCompanyName } from "../runtime/audit-label-resolver.js";
import { buildRuntimeSafetyContext } from "../runtime/runtime-context.js";
import { createAccountDistributionGuard } from "../equity-journal-policy.js";
import { beginSaleEdit, revokeSaleReviews } from "../sales/invoice-review.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  buildSetupModePayload,
  createSetupModeApiContext,
  isSetupModeError,
  getResourceUri,
} from "./setup-mode.js";
import { PACKAGE_VERSION as PKG_VERSION } from "../package-version.js";
import { registerSystemTools } from "./register-system-tools.js";
import { registerDomainTools } from "./register-domain-tools.js";

function buildApiContext(httpClient: HttpClient): ApiContext {
  return {
    clients: new ClientsApi(httpClient),
    products: new ProductsApi(httpClient),
    journals: new JournalsApi(httpClient),
    transactions: new TransactionsApi(httpClient),
    saleInvoices: new SaleInvoicesApi(httpClient),
    purchaseInvoices: new PurchaseInvoicesApi(httpClient),
    readonly: new ReferenceDataApi(httpClient),
  };
}

async function verifyImportedCredentials(config: Config): Promise<{ companyName: string | null; verifiedAt: string }> {
  // Namespace the verify cache by the credential identity. A fixed
  // "setup-import" namespace keys the cached invoice-info by path only, so
  // verifying company B within the cache TTL of company A would reuse A's
  // response — falsely "verifying" B (or mislabelling its company name).
  // Keying by apiKeyId alone is also insufficient: re-importing the SAME
  // apiKeyId with a corrected public value or password would reuse the earlier
  // verification response, storing non-working credentials as "verified". Hash
  // the FULL credential identity (never log or expose the secret itself).
  const identityHash = createHash("sha256")
    .update(`${config.apiKeyId}:${config.apiPublicValue}:${config.apiPassword}`)
    .digest("hex")
    .slice(0, 16);
  const readonly = new ReferenceDataApi(new HttpClient(config, `setup-import:${identityHash}`));
  const invoiceInfo = await readonly.getInvoiceInfo();
  return {
    companyName: normalizeAuditCompanyName(invoiceInfo.invoice_company_name),
    verifiedAt: new Date().toISOString(),
  };
}

async function resolveCredentialStorageScope(
  server: McpServer,
): Promise<CredentialStorageScope | null> {
  // Behavior-preserving: routes the storage-scope form through the shared
  // capability-aware elicitation wrapper (proves the generalization). An
  // unsupported client still surfaces the same friendly "call with storage_scope"
  // guidance; decline/cancel still returns null.
  const outcome = await createElicitor(server)({
    message: "Where should this e-arveldaja configuration be available?",
    fields: {
      storage_scope: {
        type: "enum",
        title: "Configuration availability",
        description: "Choose whether this verified configuration should work only when you start the MCP server from this folder, or from any folder on this computer.",
        choices: [
          { const: "global", title: "Any folder on this computer" },
          { const: "local", title: "Only this folder" },
        ],
        default: "global",
      },
    },
    required: ["storage_scope"],
    // Unused as a payload here — an unsupported client is translated into the
    // established friendly throw below rather than a needs_input response.
    needsInput: { status: "needs_input", category: "credential_storage_scope_required" },
  });

  if (outcome.kind === "unsupported") {
    throw new Error(
      "Client does not support interactive setup prompting. Call import_apikey_credentials with storage_scope=\"local\" for this folder only or storage_scope=\"global\" to make it available when starting the MCP server from any folder."
    );
  }
  if (outcome.kind === "declined") return null;
  const scope = outcome.content.storage_scope;
  if (typeof scope !== "string") return null;
  return scope === "local" ? "local" : "global";
}

function describeCredentialAvailability(storageScope: CredentialStorageScope): string {
  return storageScope === "global"
    ? "The configuration will be available when you start the MCP server from any folder."
    : "The configuration will be available only when you start the MCP server from this folder.";
}

function describeCredentialImportAction(
  action: import("../config.js").CredentialImportAction,
  envFile: string,
  target: "primary" | `connection_${number}`,
): string {
  switch (action) {
    case "created":
      return `Stored them as the default connection in ${envFile}.`;
    case "appended":
      return `Stored them as an additional connection (${target}) in ${envFile}.`;
    case "replaced":
      return `Replaced the default connection in ${envFile}.`;
    case "profile_updated":
      return `Kept the existing ${target} credential and updated the named tool profile in ${envFile}.`;
    case "unchanged":
      return `They were already stored as ${target} in ${envFile}, so no new credential block was added.`;
  }
}

export function reportStartupCredentialImportOutcome(outcome: StartupCredentialImportOutcome, toolProfile: ToolProfile): void {
  switch (outcome.status) {
    case "skipped":
      if (outcome.reason === "multiple_candidates") {
        process.stderr.write(
          "e-arveldaja MCP startup found multiple secure apikey*.txt files in the working directory. " +
          (isToolVisibleForProfile("import_apikey_credentials", toolProfile)
            ? "Run import_apikey_credentials with file_path to choose one."
            : credentialImportUnavailableAdvice(toolProfile)) + "\n"
        );
      }
      return;
    case "imported":
      process.stderr.write(
        `Verified credentials for ${outcome.result.companyName ?? "the target company"}. ` +
        `${describeCredentialImportAction(outcome.result.action, outcome.result.envFile, outcome.result.target)} ` +
        `${describeCredentialAvailability(outcome.result.storageScope)} ` +
        "Restart the MCP server to start using the stored .env.\n"
      );
      return;
    case "failed":
      if (/Client does not support interactive setup prompting/i.test(outcome.error)) {
        return;
      }
      process.stderr.write(
        `Automatic apikey import failed for ${outcome.candidateFile}: ${outcome.error}\n`
      );
      return;
  }
}

const CONNECTION_GUARD_SCHEMA = z.union([z.number().int(), z.string()]).optional().describe(
  "Expected connection (index or name from list_connections). Refused before any API request if it is not the active connection.",
);
const COMPANY_SWITCH_CONFIRMATION_SCHEMA = z.boolean().optional().describe(
  "Only the owner may give this: true after the owner approved a preview made on the active connection after switch_connection. " +
  "Approval given before a switch, or in an earlier conversation, never carries over.",
);

/**
 * The call explicitly asked for a preview: `dry_run: true`, or a dry-run / prepare / preview mode.
 * `execute: false` alone is not one (a guide or status mode ignores it); such a preview returns a plan_handle.
 */
function isPreviewCall(params: unknown): boolean {
  if (!params || typeof params !== "object") return false;
  const { dry_run: dryRun, mode } = params as Record<string, unknown>;
  return dryRun === true ||
    (typeof mode === "string" && (mode === "prepare" || mode === "preview" || mode.includes("dry_run")));
}


/** True for the zod raw-shape form of `inputSchema` (a plain object of field schemas). */
function isPlainRawShape(schema: unknown): schema is Record<string, unknown> {
  return typeof schema === "object" && schema !== null && !Array.isArray(schema) && !("_def" in schema) && !("_zod" in schema);
}

export interface McpBootstrapOptions {
  /** Explicit configs bypass environment and filesystem discovery; [] selects setup mode. */
  configs?: readonly NamedConfig[];
  setupInfo?: CredentialSetupInfo;
  toolExposure?: ToolExposureConfig;
  toolProfile?: ToolProfile;
  /** False registers the complete surface and returns without starting a transport. */
  connect?: boolean;
  /** Test/measurement seam for observing the real production registrations. */
  wrapServer?: (server: McpServer) => McpServer;
}

export interface McpBootstrapResult {
  server: McpServer;
  instructions: string;
}

export async function createMcpServer(
  options: McpBootstrapOptions = {},
): Promise<McpBootstrapResult> {
  const shouldConnect = options.connect !== false;
  if (options.configs === undefined) loadDotenvFiles();
  const readOnlyMode = readOnlyModeEnabled();
  if (shouldConnect) {
    const allowedRootsWarning = getAllowedRootsStartupWarning();
    if (allowedRootsWarning) {
      log("warning", allowedRootsWarning);
    }
  }
  let allConfigs: NamedConfig[];
  let setupMode = false;
  if (options.configs !== undefined) {
    allConfigs = [...options.configs];
    setupMode = allConfigs.length === 0;
  } else {
    try {
      allConfigs = loadAllConfigs();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(NO_API_CREDENTIALS_FOUND_MESSAGE)) {
        throw error;
      }
      allConfigs = [];
      setupMode = true;
    }
  }

  // Log every credential source visible at startup so operators can spot
  // an unexpected apikey*.txt landing in the working directory (e.g. from a
  // shared workspace) BEFORE it becomes a reachable connection via
  // switch_connection. The name + source-path disclosure is already in
  // list_connections output; surfacing it at startup makes drift visible
  // without requiring the operator to probe.
  const setupInfo = options.setupInfo ?? getCredentialSetupInfo();
  const connectionNames = Object.freeze(allConfigs.map(config => config.name));
  // The active connection lives only in this process. An MCP host that
  // respawns the server (crash, idle timeout, reconnect) therefore silently
  // lands back on the default — EARVELDAJA_DEFAULT_CONNECTION lets an operator
  // pin which company that is, and an unknown value fails startup rather than
  // falling back to index 0 (GitHub #61).
  const connectionState = createConnectionState(
    resolveDefaultConnectionIndex(connectionNames, process.env.EARVELDAJA_DEFAULT_CONNECTION),
  );
  if (shouldConnect && allConfigs.length > 0) {
    log(
      "info",
      `Loaded ${allConfigs.length} connection(s): ` +
      allConfigs
        .map((c, i) => `[${i}] ${c.name}${c.filePath ? ` (${c.filePath})` : ""}`)
        .join("; ") +
      `. Active at startup: [${connectionState.activeIndex}] ${allConfigs[connectionState.activeIndex]!.name}.`,
    );
  }

  const invocationStorage = createInvocationStorage();
  // Default local reads (including the audit log) must agree with the
  // invocation's API context, even after switching away and back.
  const currentInvocationConfig = () => {
    const snapshot = invocationStorage.getStore();
    if (snapshot) assertSnapshotCurrent(connectionState, snapshot);
    return allConfigs[snapshot?.index ?? connectionState.activeIndex];
  };
  initAccountingRulesConnection(() => {
    const config = currentInvocationConfig();
    const fingerprint = config ? buildConnectionFingerprint(config.config) : "setup";
    // The company store is used only once the connection's company is
    // resolved from a public register (mapping file, no network here).
    const company = config ? adoptedCompany(fingerprint) : undefined;
    return {
      name: config?.name ?? "setup",
      stableIdentity: fingerprint,
      connectionCount: allConfigs.length,
      ...(company ? { company } : {}),
    };
  });
  const connectionFingerprints = Object.fromEntries(
    allConfigs.map((config) => [config.name, buildConnectionFingerprint(config.config)]),
  );
  initAuditLog(
    () => currentInvocationConfig()?.name ?? "setup",
    connectionFingerprints,
  );
  /**
   * Active non-readonly tool snapshots. switch_connection consults this to
   * refuse mid-flight mutations. Tracked by object identity so the set
   * survives the async boundary without needing a unique token.
   */
  const inFlightMutations = new Set<ConnectionSnapshot>();
  const requestGuard = (method: string) => {
    const snapshot = invocationStorage.getStore();
    if (snapshot) {
      assertSnapshotCurrent(connectionState, snapshot);
    }
    assertWriteAllowedAfterSwitch(connectionState, snapshot, method);
    assertInvocationMayWrite(method);
  };
  const onWriteSucceeded = (method: string, status: number | undefined) =>
    recordWriteSucceededAfterSwitch(connectionState, invocationStorage.getStore(), method, status);
  const connectionContexts = allConfigs.map((namedConfig, index) =>
    buildApiContext(new HttpClient(namedConfig.config, `connection:${index}`, requestGuard, onWriteSucceeded))
  );
  // toolExposure decides which optional/redundant tools enter tools/list;
  // resolved here (before the server instructions) so both the setup-mode
  // instruction text and the setup-tool gating below can use it.
  const resolvedProfile = getToolProfileConfig();
  const toolProfile = options.toolProfile ?? resolvedProfile.profile;
  const toolExposure = exposureForProfile(toolProfile, options.toolExposure ?? resolvedProfile.exposure);
  const exposeSetupTools = !readOnlyMode && (setupMode || toolExposure.exposeSetupTools);
  const suggestFeedback = createFeedbackSuggestion(!readOnlyMode && isToolVisibleForProfile("send_feedback", toolProfile));
  const releaseHint = createReleaseHint(PKG_VERSION, Date.now, isToolVisibleForProfile("generate_annual_report_data", toolProfile));
  // Setup-mode errors name import_apikey_credentials only when it is actually
  // registered (same rule as get_setup_instructions).
  const setupCredentialTools = {
    credentialToolsAvailable: exposeSetupTools && isToolVisibleForProfile("import_apikey_credentials", toolProfile),
    toolProfile,
    readOnlyMode,
  };
  const api = setupMode
    ? createSetupModeApiContext(setupInfo, setupCredentialTools)
    : createScopedApiContext(connectionState, connectionContexts, invocationStorage);
  const auditResolver = createAuditLabelResolver({ allConfigs, connectionContexts, setupMode });
  const runtimeSafetyContext = buildRuntimeSafetyContext({
    invocationStorage,
    configs: allConfigs,
    toolExposure,
    toolProfile,
    getVerifiedCompanyIdentity: (index) => auditResolver.getVerifiedCompanyIdentity(index),
  });
  // Equity guards on bank registrations to equity accounts (every caller of confirm).
  for (const context of connectionContexts) {
    context.transactions.setAccountDistributionGuard(createAccountDistributionGuard(context, runtimeSafetyContext));
  }

  const instructions = buildServerInstructions({ setupMode, toolExposure, toolProfile, readOnlyMode });
  const baseServer = new McpServer({
    name: "e-arveldaja",
    version: PKG_VERSION,
    description: "EXPERIMENTAL, UNOFFICIAL MCP server for the Estonian e-arveldaja (e-Financials) API. " +
      "NOT affiliated with or endorsed by RIK. Use entirely at your own risk — " +
      (readOnlyMode
        ? "this server reads live financial data. Ledger writes are disabled in read-only mode."
        : "this software interacts with live financial data and can create, modify, and delete accounting records. " +
          "Provides CRUD for clients, products, journals, transactions, " +
          "sale/purchase invoices. Includes account balance computation (D/C logic), " +
          "PDF invoice extraction, supplier resolution with business registry lookup, " +
          "and smart booking suggestions based on past invoices."),
  }, { instructions });
  // Registration order is a security boundary, not an implementation detail:
  // every tool first receives connection/runtime scoping, then crosses the one
  // public catalog/profile boundary. The optional observation wrapper sits
  // between them so tests/measurements see real scoped registrations without
  // bypassing either boundary.
  const scopedServer = new Proxy(baseServer, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return (transport: Transport) => {
          // Transport.start runs after the SDK installs its public callbacks.
          // Observe edits before validation, including a rejected payload or missing id.
          transport.start = tapSaleEditsOnStart(transport, transport.start);
          return target.connect(transport);
        };
      }
      if (prop === "registerTool") {
        return (...toolArgs: unknown[]) => {
          const toolName = typeof toolArgs[0] === "string" ? toolArgs[0] : "unknown_tool";
          const toolSpec = (toolArgs[1] && typeof toolArgs[1] === "object")
            ? toolArgs[1] as { annotations?: { readOnlyHint?: boolean }; inputSchema?: unknown }
            : undefined;
          const isReadOnly = toolSpec?.annotations?.readOnlyHint === true;
          // Multi-connection servers expose an optional `connection` guard on
          // every non-readonly tool (except switch_connection itself): the
          // call is refused before any API request when the argument does not
          // name the active connection. Single-connection servers keep their
          // schemas unchanged, so the tool-surface contract pins do not move.
          const guardConnection = !isReadOnly
            && toolName !== "switch_connection"
            && connectionNames.length > 1
            && isPlainRawShape(toolSpec?.inputSchema);
          if (guardConnection) {
            toolSpec!.inputSchema = {
              ...(toolSpec!.inputSchema as Record<string, unknown>),
              connection: CONNECTION_GUARD_SCHEMA,
              [COMPANY_SWITCH_CONFIRMATION_ARG]: COMPANY_SWITCH_CONFIRMATION_SCHEMA,
            };
          }
          // Refuse undeclared arguments instead of letting zod strip them: a
          // dropped filter makes the tool silently answer another question.
          // Runs after the `connection` augmentation so the guard stays declared.
          if (toolSpec && isPlainRawShape(toolSpec.inputSchema)) {
            toolSpec.inputSchema = z.object(toolSpec.inputSchema as z.ZodRawShape).strict();
          }
          const lastIdx = toolArgs.length - 1;
          if (lastIdx >= 0 && typeof toolArgs[lastIdx] === "function") {
            toolArgs[lastIdx] = wrapToolHandler(toolName, isReadOnly, guardConnection, toolArgs[lastIdx] as any);
          }
          return (target.registerTool as any)(...toolArgs);
        };
      }

      if (prop === "registerResource") {
        return (...resourceArgs: unknown[]) => {
          const lastIdx = resourceArgs.length - 1;
          if (lastIdx >= 0 && typeof resourceArgs[lastIdx] === "function") {
            resourceArgs[lastIdx] = wrapResourceHandler(resourceArgs[lastIdx] as any);
          }
          return (target.registerResource as any)(...resourceArgs);
        };
      }

      return Reflect.get(target, prop, receiver);
    },
  }) as McpServer;
  const server = options.wrapServer?.(scopedServer) ?? scopedServer;
  const publicServer = createPublicToolRegistrar(server, toolProfile, readOnlyMode);

  function tapSaleEdits(receive: NonNullable<Transport["onmessage"]>): NonNullable<Transport["onmessage"]> {
    return (message, extra) => {
      if ("method" in message && message.method === "tools/call" && message.params) {
        const { name, arguments: args } = message.params;
        if (isSaleEdit(name, args)) revokeSaleReviews();
      }
      receive(message, extra);
    };
  }

  function tapSaleEditsOnStart(transport: Transport, original: Transport["start"]): Transport["start"] {
    return async () => {
      transport.start = original;
      if (!transport.onmessage) throw new Error("Missing MCP transport message handler");
      transport.onmessage = tapSaleEdits(transport.onmessage);
      await original.call(transport);
    };
  }

  function isSaleEdit(name: unknown, args: unknown): boolean {
    return name === "update_sale_invoice" || (name === "manage_sale_invoice"
      && !!args && typeof args === "object" && "mode" in args && args.mode === "execute"
      && "action" in args && args.action === "update");
  }

  function wrapToolHandler<T extends (...args: any[]) => any>(toolName: string, isReadOnly: boolean, guardConnection: boolean, handler: T): T {
    // The audit-label lookup sends a hidden GET /invoice_info. Tools that never
    // call the API — get_server_status, check_foreign_tax_credit and the
    // catalog's setup/connection groups (list_connections, switch_connection,
    // clear_cache, credential tools) — must not send one.
    const feature = TOOL_CATALOG.find((entry) => entry.name === toolName)?.feature;
    const resolvesAuditLabel = !setupMode
      && toolName !== "get_server_status"
      && toolName !== "check_foreign_tax_credit"
      && feature !== "setup"
      && feature !== "connection";
    // These only read local files, so an unreachable API must not hold them up.
    // clear_session_log is not one of them: it must know whose log it clears.
    const readsLocalLogs = toolName === "get_session_log" || toolName === "list_audit_logs";
    // Credential and connection tools never write company data: the switch stop does not apply.
    const companySwitchStopApplies = feature !== "setup" && feature !== "connection";
    return (async (...args: unknown[]) => {
      const snapshot = captureSnapshot(connectionState, { toolName, isReadOnly });
      if (!companySwitchStopApplies) delete snapshot.pendingSwitch;
      const extra = args.length >= 2 ? args[1] as any : undefined;
      const withFeedback = (result: unknown, thrown?: unknown) => suggestFeedback(result, {
        connection: snapshot.index,
        setup: setupMode || feature === "setup",
        cancelled: extra?.signal?.aborted === true || isShuttingDown(),
        toolName,
        thrown,
      });
      if (guardConnection && args[0] && typeof args[0] === "object") {
        const params = args[0] as Record<string, unknown>;
        const expected = params.connection;
        // Strip the guard arguments so handlers that forward their params to
        // the API never see them.
        delete params.connection;
        snapshot.companySwitchConfirmed = params[COMPANY_SWITCH_CONFIRMATION_ARG] === true;
        delete params[COMPANY_SWITCH_CONFIRMATION_ARG];
        const mismatch = buildConnectionMismatchPayload(expected, snapshot.index, connectionNames);
        if (mismatch) {
          log("warning", `Tool "${toolName}" refused: ${mismatch.error}`);
          return toolError(mismatch);
        }
      }
      const trackMutation = !isReadOnly && !setupMode;
      // Register the in-flight mutation synchronously *before* any awaitable
      // work. A microtask-scheduled switch_connection between snapshot
      // capture and entering `try` would otherwise see an empty set and
      // flip the generation, leaving the mutation's "switch is blocked"
      // guarantee unmet. Keeping the add/delete balanced around the same
      // snapshot: both are inside the synchronous prologue + finally.
      if (trackMutation) {
        inFlightMutations.add(snapshot);
      }
      // Do not issue a new review while the edit waits for hidden identity reads.
      const finishEdit = isSaleEdit(toolName, args[0]) ? beginSaleEdit() : undefined;
      try {
        return await runInvocation({ toolName, mayWrite: !isReadOnly, signal: extra?.signal }, run => invocationStorage.run(snapshot, async () => {
          run.record = () => recordStoppedCall(run, snapshot);
          // A year check must neither migrate audit files nor persist an
          // identity mapping or issue a KMKR POST. It reads /invoice_info itself.
          const yearCheck = toolName === "run_accounting_report" && isRecord(args[0]) && args[0].report === "year_check";
          if (resolvesAuditLabel && !yearCheck) {
            await auditResolver.ensureAuditLogLabelResolved(snapshot.index, readsLocalLogs ? AUDIT_LOG_READ_WAIT_MS : undefined);
            // Which company's local rules and state this call uses: resolved
            // once per connection from public registers (persisted, so later
            // starts send nothing), fixed for the call. Skipped while the
            // company-name lookup is failing (a stale key must not send more
            // hidden requests); the mapping file is still read.
            const config = allConfigs[snapshot.index];
            const context = connectionContexts[snapshot.index];
            if (config && context) {
              const fingerprint = buildConnectionFingerprint(config.config);
              // Hidden lookups only once a signed request of this key really
              // succeeded in this process (stale keys never send them).
              await ensureCompanyIdentity(fingerprint, config.config.baseUrl, context, {
                network: !readsLocalLogs && hasAuthenticatedSuccess(fingerprint),
              });
            }
          }
          const runInExtra = extra
            ? () => runWithExtra(extra, () => handler(...args))
            : () => handler(...args);
          const result = await runInExtra().finally(() => recordStopAtEnd(run));
          // A handler that records per-row errors still gets the stop. The
          // refused call sent no write: its own unconfirmed pending switch
          // refused its first write (or plan consumption) and every request
          // after it, so the stop hides no partial or uncertain write.
          if (snapshot.companySwitchBlocked) return companySwitchStop(toolName, snapshot);
          // A confirmed call too: one that only read leaves the same switch pending.
          return withFeedback(snapshot.pendingSwitch && connectionState.unconfirmedSwitch === snapshot.pendingSwitch
            ? withCompanySwitchNotice(result, isReadOnly, snapshot.pendingSwitch, args[0], snapshot.issuedPlanHandle === true)
            : readOnlyMode || setupMode || extra?.signal?.aborted || isShuttingDown() ? result : releaseHint(toolName, args[0], result));
        }));
      } catch (error) {
        if (snapshot.companySwitchBlocked) return companySwitchStop(toolName, snapshot);
        // When a mutation is interrupted by a connection switch, leave a
        // dedicated audit entry so the orphan is visible in audit history.
        // The request was blocked at requestGuard and never reached the API
        // post-switch, but any pre-switch work is not rolled back by this
        // code — the entry documents exactly which tool and which connection.
        if (error instanceof ConnectionSwitchInterruptedError && trackMutation) {
          try {
            // Direct the entry to the ORIGINAL (interrupted) connection's
            // log, not the new active one. The mutation's side effects
            // (if any) landed on the original company; the audit trail for
            // that company is where operators will look when investigating.
            const originalConnectionName = allConfigs[error.originalIndex]?.name;
            logAudit({
              tool: toolName,
              action: "CONNECTION_SWITCH_INTERRUPTED",
              entity_type: "tool_execution",
              summary: `Tool "${toolName}" was interrupted by a connection switch mid-execution. ` +
                `Further API requests blocked; inspect for partial side effects.`,
              details: {
                tool_name: toolName,
                original_connection_index: error.originalIndex,
                was_read_only: Boolean(error.wasReadOnly),
              },
            }, originalConnectionName ? { connectionName: originalConnectionName } : undefined);
          } catch (auditErr) {
            log("error", `Failed to write CONNECTION_SWITCH_INTERRUPTED audit entry: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`);
          }
        }
        log("error", `Tool handler error: ${error instanceof Error ? error.message : String(error)}`);
        if (process.env.EARVELDAJA_DEBUG === "true" && error instanceof Error && error.stack) {
          process.stderr.write(`[debug] ${error.stack}\n`);
        }
        if (setupMode && isSetupModeError(error)) {
          return toolError(buildSetupModePayload(setupInfo, {
            blockedTool: toolName,
            blockedApiMethod: error.blocked_api_method,
            hint: error.hint,
            ...setupCredentialTools,
          }));
        }
        return withFeedback(serializeToolMutationError({
          toolName,
          error,
          trackMutation,
          snapshotIndex: snapshot.index,
          connectionNames,
        }), error);
      } finally {
        finishEdit?.();
        if (trackMutation) {
          inFlightMutations.delete(snapshot);
        }
      }
    }) as unknown as T;
  }

  /** What a stopped call wrote and left undone, for the owner to find in the audit log. False: not recorded. */
  function recordStoppedCall(run: InvocationRun, snapshot: ConnectionSnapshot): boolean {
    const connectionName = connectionNames[snapshot.index];
    const cause = stopCauseOf(run);
    const name = (write: { method: string; path: string }) => `${write.method} ${write.path}`;
    const uncertain = [...run.uncertainWrites, ...run.openWrites].map(name);
    return logAudit({
      tool: run.toolName,
      action: "STOPPED",
      entity_type: "tool_execution",
      summary: `"${run.toolName}" was stopped because ${cause === "cancelled" ? "the call was cancelled" : "the server was closing"}. ` +
        (uncertain.length > 0
          ? "It is not known whether e-arveldaja applied every write."
          : "e-arveldaja answered every write that was sent."),
      details: {
        writes_sent: run.writesSent,
        ...(run.localChanges > 0 ? { local_changes: run.localChanges } : {}),
        ...(uncertain.length > 0 ? { writes_without_answer: uncertain.join("; ") } : {}),
        ...(run.lastWrite ? { last_write: name(run.lastWrite) } : {}),
        ...(run.notStarted.length > 0 ? { not_started: run.notStarted.join("; ") } : {}),
        next_action: uncertain.length > 0
          ? "Check in e-arveldaja whether the unanswered write was applied before repeating anything."
          : "Check the last write in e-arveldaja if no entry above describes it. Make a new preview for the rest.",
      },
    // A long wait would block the signal handling: the caller tries again instead.
    }, { ...(connectionName ? { connectionName } : {}), lockTimeoutMs: 300 });
  }

  /** The client gets no answer to a stopped call. The call stays listed as running until this is written. */
  async function recordStopAtEnd(run: InvocationRun): Promise<void> {
    if (!stopCauseOf(run) || !hasWritten(run)) return;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (run.record?.() !== false) return;
      await new Promise(resolve => setTimeout(resolve, 700));
    }
  }

  function companySwitchPayload({ fromIndex, toIndex }: { fromIndex: number; toIndex: number }) {
    return buildCompanySwitchConfirmationPayload(fromIndex, toIndex, connectionNames, (index) =>
      auditResolver.getVerifiedCompanyIdentity(index) ?? allConfigs[index]?.verifiedCompanyName ?? null);
  }

  function companySwitchStop(toolName: string, snapshot: ConnectionSnapshot) {
    const payload = companySwitchPayload(snapshot.companySwitchBlocked!);
    log("warning", `Tool "${toolName}" stopped: ${payload.error}`);
    return toolError(payload);
  }

  /**
   * While the same switch still awaits confirmation, a result says so. Only an
   * explicit preview (a returned plan_handle, or a dry_run / prepare / preview
   * call) is called a preview. Any other non-readonly result (a local save,
   * for example) gets only the remaining RIK approval requirement. A readonly
   * result without a preview signal gets nothing.
   */
  function withCompanySwitchNotice(result: unknown, isReadOnly: boolean, pending: { fromIndex: number; toIndex: number }, params: unknown, issuedPlanHandle: boolean) {
    const response = result as { content?: unknown; isError?: boolean } | undefined;
    if (!response || response.isError || !Array.isArray(response.content)) return result;
    const preview = isPreviewCall(params) || issuedPlanHandle;
    if (isReadOnly && !preview) return result;
    const notice = buildCompanySwitchPendingNotice(companySwitchPayload(pending), preview);
    return { ...response, content: [...response.content, { type: "text", text: toMcpJson(notice) }] };
  }

  function wrapResourceHandler<T extends (...args: any[]) => any>(handler: T): T {
    return (async (...args: unknown[]) => {
      const snapshot = captureSnapshot(connectionState);
      try {
        return await invocationStorage.run(snapshot, async () => handler(...args));
      } catch (error) {
        log("error", `Resource handler error: ${error instanceof Error ? error.message : String(error)}`);
        if (process.env.EARVELDAJA_DEBUG === "true" && error instanceof Error && error.stack) {
          process.stderr.write(`[debug] ${error.stack}\n`);
        }
        if (setupMode && isSetupModeError(error)) {
          const uri = getResourceUri(args);
          return {
            contents: [{
              uri,
              mimeType: "text/plain",
              text: toMcpJson(buildSetupModePayload(setupInfo, {
                blockedResource: uri,
                blockedApiMethod: error.blocked_api_method,
                hint: error.hint,
                ...setupCredentialTools,
              })),
            }],
          };
        }
        throw error;
      }
    }) as unknown as T;
  }

  registerSystemTools({
    publicServer,
    setupInfo,
    setupMode,
    toolProfile,
    pkgVersion: PKG_VERSION,
    connectionState,
    allConfigs,
    invocationStorage,
    inFlightMutations,
    isCompanyNameUnknown: () => auditResolver.isCompanyNameUnknown(invocationStorage.getStore()?.index ?? connectionState.activeIndex),
    runtimeSafetyContext,
    exposeSetupTools,
    readOnlyMode,
    verify: verifyImportedCredentials,
    resolveStorageScope: () => resolveCredentialStorageScope(publicServer),
  });

  registerDomainTools({
    publicServer,
    server,
    api,
    toolExposure,
    runtimeSafetyContext,
    toolProfile,
    setupMode,
    setupInfo,
    readOnlyMode,
    // The connection this invocation's API reads are pinned to (clear_cache's
    // active_connection scope), or undefined in setup mode.
    getActiveConnectionIndex: () => allConfigs.length > 0
      ? (invocationStorage.getStore()?.index ?? connectionState.activeIndex)
      : undefined,
  });

  if (!shouldConnect) {
    return { server, instructions };
  }

  // Start server
  installShutdownHandlers();
  const transport = new StdioServerTransport();
  reportOversizedStdioMessage(transport);
  await server.connect(transport);

  // Route log output through MCP logging protocol. When EARVELDAJA_LOG_FILE
  // is set, also mirror via stderr (the stderr-tee captures it to the file).
  const debugLogFile = process.env.EARVELDAJA_LOG_FILE && process.env.EARVELDAJA_LOG_FILE.trim() !== "";
  setLogger((level, message) => {
    server.sendLoggingMessage({ level, data: message });
    if (debugLogFile) {
      process.stderr.write(`[${level}] ${message}\n`);
    }
  });

  if (setupMode && !readOnlyMode) {
    const startupImportOutcome = await maybeImportCredentialsOnStartup({
      env: process.env,
      candidateFiles: findImportableApiKeyFiles(),
      promptForScope: () => resolveCredentialStorageScope(server),
      // Persist the sole startup candidate ONLY through a freshly-issued,
      // single-use, drift-checked plan handle — uniform with the tool execute
      // path — instead of writing directly after elicitation.
      // Runs inside an invocation snapshot: the plan store's scope comes only
      // from AsyncLocalStorage, so outside one `issue` throws (M2).
      importCredentials: ({ apiKeyFile, storageScope }) => persistStartupCredentialImport(invocationStorage, connectionState, runtimeSafetyContext, {
        apiKeyFile,
        storageScope,
        verify: verifyImportedCredentials,
      }),
    });
    reportStartupCredentialImportOutcome(startupImportOutcome, toolProfile);
  }

  if (setupMode) {
    process.stderr.write(
      `e-arveldaja MCP server started in setup mode (0 connections configured). ` +
      `Call get_setup_instructions for credential setup. Working directory: ${setupInfo.working_directory}. ` +
      `Looking for ${setupInfo.credential_file_pattern} in: ${setupInfo.searched_directories.join(", ")}.\n`
    );
  } else {
    const names = allConfigs.map(c => c.name).join(", ");
    process.stderr.write(
      `e-arveldaja MCP server started (${allConfigs.length} connection(s): ${names}). ` +
      (readOnlyMode
        ? "Read-only mode: e-arveldaja API writes are disabled.\n"
        : "Review all mutating actions via get_session_log or list_audit_logs. " +
          "The audit log is human-readable, stored under logs/, named after the company when available, and gets a connection suffix only when needed to disambiguate.\n")
    );
  }

  return { server, instructions };
}
