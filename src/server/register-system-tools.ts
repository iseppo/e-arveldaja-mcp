import { assertLocalChangeAllowed } from "../invocation-stop.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import type { NamedConfig, Config, CredentialSetupInfo, CredentialStorageScope } from "../config.js";
import type { ConnectionState, ConnectionSnapshot } from "../connection-safety.js";
import { buildSwitchBlockedPayload } from "../connection-safety.js";
import { switchActiveConnection } from "../runtime/connection-manager.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { registerCredentialTools } from "../tools/credential-tools.js";
import { registerFeedbackTool } from "../tools/feedback.js";
import { registerCacheControlTool } from "../cache-control.js";
import { toolError } from "../tool-error.js";
import { toMcpJson, wrapUntrustedOcr, capUntrustedText, MAX_UNTRUSTED_TEXT_CHARS } from "../mcp-json.js";
import { readOnly, mutate, destructive } from "../annotations.js";
import {
  AuditLogReadError,
  getSessionAuditPage,
  listAuditLogs,
  clearAuditLog,
  hasAuditLogLabel,
  AuditEntityType,
  AuditAction,
  newestAuditEntries,
} from "../audit-log.js";
import { getServerStatus } from "./release-notices.js";
import { whatsNew } from "./whats-new.js";
import { buildSetupModePayload, buildSetupInstructionsPayload } from "./setup-mode.js";
import { isToolVisibleForProfile } from "../tool-profile.js";

export interface RegisterSystemToolsContext {
  /** The public (profile/catalog-gated) server every system tool registers on. */
  readonly publicServer: McpServer;
  readonly setupInfo: CredentialSetupInfo;
  readonly setupMode: boolean;
  readonly toolProfile: import("../tool-profile.js").ToolProfile;
  readonly pkgVersion: string;
  readonly connectionState: ConnectionState;
  readonly allConfigs: readonly NamedConfig[];
  readonly invocationStorage: AsyncLocalStorage<ConnectionSnapshot>;
  readonly inFlightMutations: Set<ConnectionSnapshot>;
  /** The company-name lookup of this call's connection has not succeeded (yet). */
  readonly isCompanyNameUnknown: () => boolean;
  readonly runtimeSafetyContext: RuntimeSafetyContext;
  /** Whether the credential-management tools are exposed (setup mode or the explicit flag). */
  readonly exposeSetupTools: boolean;
  readonly readOnlyMode: boolean;
  readonly verify: (config: Config) => Promise<{ companyName: string | null; verifiedAt: string }>;
  readonly resolveStorageScope: () => Promise<CredentialStorageScope | null>;
}

/**
 * Register the multi-account / audit-log system tools plus the credential-
 * management and cache-control tools. The registration ORDER is a documented
 * security boundary and is preserved exactly as in the original bootstrap.
 */
export function registerSystemTools(ctx: RegisterSystemToolsContext): void {
  const {
    publicServer,
    setupInfo,
    setupMode,
    toolProfile,
    pkgVersion,
    connectionState,
    allConfigs,
    invocationStorage,
    inFlightMutations,
    isCompanyNameUnknown,
    runtimeSafetyContext,
    exposeSetupTools,
    readOnlyMode,
    verify,
    resolveStorageScope,
  } = ctx;

  const setupCredentialTools = {
    credentialToolsAvailable: exposeSetupTools && isToolVisibleForProfile("import_apikey_credentials", toolProfile),
    toolProfile,
    readOnlyMode,
  };

  // --- Multi-account tools ---

  registerTool(publicServer, "get_setup_instructions",
    "Show how to configure e-arveldaja API credentials when the server is running without connections. For Mis on uut? / What's new? pass whats_new=true for local release highlights only.",
    { whats_new: z.boolean().optional() },
    { ...readOnly, openWorldHint: true, title: "Get Setup Instructions" },
    async (input) => ({
      content: [{
        type: "text",
        text: toMcpJson(input?.whats_new ? { version: pkgVersion, profile: toolProfile, whats_new: whatsNew(pkgVersion) } : buildSetupInstructionsPayload(
          setupInfo,
          setupMode,
          setupCredentialTools,
        )),
      }],
    })
  );

  // Compact read-only server/release status. Registered unconditionally (like
  // get_setup_instructions) — it reports only version, active profile, and any
  // active point-of-use release notices, so it needs no credentials. Active
  // notices are first-party release text, emitted unwrapped. The tool is a plain
  // core read: visible in standard/full, hidden from guided/guided-sales by
  // isToolVisibleForProfile, and in no opt-out feature-group so no flag drops it.
  registerTool(publicServer, "get_server_status",
    "Report the running e-arveldaja MCP server version, what's new (Mis on uut?), the active tool profile, any active point-of-use release notices, and any active per-server 401 cooldown (in-memory; no API call). Read-only; needs no credentials.",
    {},
    { ...readOnly, title: "Get Server Status" },
    async () => ({
      content: [{
        type: "text",
        text: toMcpJson(getServerStatus({ version: pkgVersion, profile: toolProfile })),
      }],
    })
  );

  registerFeedbackTool(publicServer);

  // Credential-management tools are only needed in setup mode (no connections
  // yet) or when an operator is adding/rotating credentials, so they are hidden
  // by default once connections exist to cut the per-session tools/list cost.
  // Restore them in configured mode with EARVELDAJA_EXPOSE_SETUP_TOOLS=1.
  // get_setup_instructions stays registered above so the agent can always
  // explain how to add a connection (its payload documents these tools).
  // Persistence is preview-first and gated behind one-attempt plan handles; see
  // src/tools/credential-tools.ts.
  registerCredentialTools(
    publicServer,
    {
      verify,
      resolveStorageScope,
    },
    runtimeSafetyContext,
    exposeSetupTools,
  );

  registerTool(publicServer, "list_connections",
    "List configured e-arveldaja connections and the active index.",
    {},
    { ...readOnly, title: "List Connections" },
    async () => {
      const connections = allConfigs.map((nc: NamedConfig, i: number) => ({
        index: i,
        name: nc.name,
        active: i === connectionState.activeIndex,
        server: nc.config.baseUrl.includes("demo") ? "demo" : "live",
      }));

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            connections,
            active: allConfigs.length > 0 ? connectionState.activeIndex : null,
            total: allConfigs.length,
            setup_required: allConfigs.length === 0,
            working_directory: setupInfo.working_directory,
            searched_directories: setupInfo.searched_directories,
            global_config_directory: setupInfo.global_config_directory,
            global_env_file: setupInfo.global_env_file,
            ...(setupCredentialTools.credentialToolsAvailable ? { import_tool: "import_apikey_credentials" } : {}),
            hint: allConfigs.length === 0
              ? (setupCredentialTools.credentialToolsAvailable
                ? "No API credentials configured. Call get_setup_instructions, run import_apikey_credentials for an apikey*.txt in this folder, or add EARVELDAJA_API_* env vars / EARVELDAJA_API_KEY_FILE."
                : "No API credentials configured. Call get_setup_instructions, or add EARVELDAJA_API_* env vars / a .env file / EARVELDAJA_API_KEY_FILE.")
              : readOnlyMode
                ? "To switch accounts in read-only mode, set EARVELDAJA_DEFAULT_CONNECTION and restart the server."
                : "Use switch_connection with the index to switch between accounts.",
          }),
        }],
      };
    }
  );

  registerTool(publicServer, "switch_connection",
    "Switch active e-arveldaja connection. Clears caches; interrupted in-flight tools are blocked from further API requests. " +
    "Approval given before a switch, or in an earlier conversation, never carries over: the first write afterwards stops " +
    "until the owner approves a fresh preview for the new company. Switch only when the owner asked for that company.",
    {
      index: z.number().int().describe("Connection index from list_connections"),
    },
    { ...mutate, title: "Switch Connection" },
    async ({ index }) => {
      if (allConfigs.length === 0) {
        return toolError(buildSetupModePayload(setupInfo, { blockedTool: "switch_connection", ...setupCredentialTools }));
      }

      if (index < 0 || index >= allConfigs.length) {
        return toolError({
          error: `Invalid index ${index}. Valid range: 0-${allConfigs.length - 1}`,
        });
      }

      if (index === connectionState.activeIndex) {
        return {
          content: [{
            type: "text",
            text: toMcpJson({
              message: `Already connected to "${allConfigs[index]!.name}"`,
            }),
          }],
        };
      }

      // Reject the switch while any non-readonly tool is mid-execution.
      // Without this gate, a mutation in flight against the previous
      // connection would either (a) silently land on the wrong company
      // via `requestGuard` not-yet-triggered or (b) abort partway with
      // side effects half-applied. Humans need to decide whether to
      // wait or cancel the MCP client request.
      const blockedPayload = buildSwitchBlockedPayload(
        inFlightMutations,
        invocationStorage.getStore(),
      );
      if (blockedPayload) {
        return toolError(blockedPayload);
      }

      const target = allConfigs[index]!;
      const previousIndex = connectionState.activeIndex;

      const snapshot = switchActiveConnection(connectionState, previousIndex, index);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            message: `Switched to "${target.name}"`,
            server: target.config.baseUrl.includes("demo") ? "demo" : "live",
            generation: snapshot.generation,
            note: "The previous and target connections' caches are cleared atomically, so one company's data is never served to another. New tool calls use the new connection; interrupted in-flight tools cannot make further API requests, but a request already in flight may still have completed.",
            owner_confirmation: "The first write on this connection stops until the owner approves a fresh preview for this company (owner_confirmed_company_switch). Approval given before the switch does not carry over.",
          }),
        }],
      };
    }
  );

  registerCacheControlTool(publicServer, {
    getActiveConnectionIndex: () => allConfigs.length > 0 ? connectionState.activeIndex : undefined,
  });

  // --- Audit log tools ---

  /** Nothing when an earlier run already tied this connection to its company's log: that log is then read anyway. */
  const missingNameNotice = (where: string, selector?: string): string | undefined => {
    const name = allConfigs[invocationStorage.getStore()?.index ?? connectionState.activeIndex]?.name;
    if (selector && selector !== name && selector !== `connection:${name}`) return undefined;
    if (!name || !isCompanyNameUnknown() || hasAuditLogLabel(name)) return undefined;
    return `The company name of this connection could not be read from e-arveldaja. ${where} Try again in a few minutes.`;
  };

  registerTool(publicServer, "get_session_log",
    "Retrieve mutating-operation audit log Markdown for the current connection, another audit-log label, or connection:<raw name>.",
    {
      connection: z.string().optional().describe("Audit-log label, or connection:<raw connection name>; default current connection."),
      entity_type: AuditEntityType.optional().describe("Filter by entity type."),
      action: AuditAction.optional().describe("Filter by action."),
      date_from: z.string().optional().describe("Return entries from this date (YYYY-MM-DD or ISO 8601)"),
      date_to: z.string().optional().describe("Return entries up to this date (YYYY-MM-DD or ISO 8601)"),
      limit: z.number().int().min(1).optional().describe("Maximum entries to return (positive integer, default 100, returns most recent)"),
    },
    { ...readOnly, title: "Get Session Audit Log" },
    async (params) => {
      const filter = {
        entity_type: params.entity_type,
        action: params.action,
        date_from: params.date_from,
        date_to: params.date_to,
        limit: params.limit,
      };
      let page;
      try {
        page = getSessionAuditPage(params.connection, filter);
      } catch (error) {
        if (error instanceof AuditLogReadError) return toolError({ category: "audit_log_unreadable", error: error.message });
        throw error;
      }
      const { content, matched } = page;
      const separateLog = page.pendingLabel
        ? `\n[Separate audit file ${page.pendingLabel}.audit.md is not included in these results or counts. Read it with get_session_log using connection="${page.pendingLabel}".]`
        : "";
      const notice = missingNameNotice("This answer may be incomplete: entries saved under the company's name may be missing.", params.connection);
      const notes = separateLog + (notice ? `\n[${notice}]` : "");
      // Audit log entries embed OCR/CAMT/Wise-origin fields (PDF item titles,
      // bank-statement descriptions, auto-booking titles). Reading them back
      // to the LLM without a sandbox turns this readback into another bypass
      // route for injection. Wrap the whole markdown so any untrusted fragment
      // inside the rendered text stays inside nonce delimiters. "No entries"
      // is developer-controlled and not worth wrapping.
      if (!content) {
        return { content: [{ type: "text", text: "No audit log entries found." + notes }] };
      }
      // Cap the (untrusted, potentially large) audit blob before wrapping so a
      // long log — especially with no explicit limit — cannot flood the
      // consuming LLM's context. Whole entries go from the OLD end: the newest
      // answer "was this written?". The notice sits OUTSIDE the sandbox.
      const newest = newestAuditEntries(content, MAX_UNTRUSTED_TEXT_CHARS);
      const capped = capUntrustedText(newest.text, MAX_UNTRUSTED_TEXT_CHARS);
      const wrapped = wrapUntrustedOcr(capped.text) ?? capped.text ?? content;
      const notices = [
        ...(matched > newest.shown
          ? [`only the newest ${newest.shown} of ${matched} entries are shown, ${matched - newest.shown} older left out; ` +
            "read them with date_to set to the time of the oldest entry shown"]
          : []),
        ...(capped.truncated ? [`the newest entry is too long: its first ${MAX_UNTRUSTED_TEXT_CHARS} of ${capped.original_length} chars are shown`] : []),
      ];
      const suffix = notices.length > 0 ? `\n[audit log shortened: ${notices.join("; ")}]` : "";
      return {
        content: [{
          type: "text",
          text: wrapped + suffix + notes,
        }],
      };
    }
  );

  registerTool(publicServer, "list_audit_logs",
    "List available human-readable audit log files.",
    {},
    { ...readOnly, title: "List Audit Logs" },
    async () => {
      let logs;
      try {
        logs = listAuditLogs();
      } catch (error) {
        if (error instanceof AuditLogReadError) return toolError({ category: "audit_log_unreadable", error: error.message });
        throw error;
      }
      const items = logs.map(l => ({
        connection: l.connection,
        file: l.file,
        entries: l.entries,
        last_entry: l.last_entry,
      }));
      const warning = missingNameNotice("Entries saved under the company's name may be missing from this connection's pending-… file; if they exist, they are in the file with the company's name.");
      const hint = items.length === 0
        ? "No audit logs found."
        : `${items.length} audit log file(s) available.`;
      return {
        content: [{ type: "text", text: toMcpJson({ items, count: items.length, hint, ...(warning ? { warning } : {}) }) }],
      };
    }
  );

  registerTool(publicServer, "clear_session_log",
    "Clear the audit log for the current connection. DESTRUCTIVE — cannot be undone.",
    {},
    { ...destructive, title: "Clear Session Audit Log" },
    async () => {
      if (setupMode) {
        return toolError(buildSetupModePayload(setupInfo, {
          blockedTool: "clear_session_log",
          ...setupCredentialTools,
          hint: "Call get_setup_instructions and configure credentials before using mutating session-log tools.",
        }));
      }
      assertLocalChangeAllowed();
      const result = clearAuditLog();
      if (!result.cleared) {
        return toolError({
          error: "The audit log could not be cleared (see server stderr); it was left unchanged.",
        });
      }
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            message: "Audit log cleared for current connection. A tombstone entry records the clearing.",
            entries_removed: result.entries_removed,
          }),
        }],
      };
    }
  );
}
