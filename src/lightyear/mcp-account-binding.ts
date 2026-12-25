import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { isStrictDate } from "../strict-date.js";

/**
 * Lightyear MCP items carry no broker reference: every `-MCP-` reference
 * embeds a digest of the caller-supplied `mcp_activity.account_id`, so another
 * spelling of the same account would give the same execution a new reference
 * and book it twice. The first MCP booking binds the digest to the Lightyear
 * account and broker target; a different one is refused until the owner
 * re-binds it explicitly.
 */
export interface McpAccountBinding {
  lightyear_account: string;
  broker_account: number;
  broker_dimension_id: number | null;
  account_digest: string;
  bound_at: string;
  /** Only after the owner replaced another id: the last day that was booked under it. */
  through?: string;
}

export interface McpAccountTarget {
  lightyear_account: string;
  broker_account: number;
  broker_dimension_id: number | null;
}

const keyOf = (target: McpAccountTarget) =>
  `${target.lightyear_account}:${target.broker_account}:${target.broker_dimension_id ?? ""}`;

export const mcpAccountBindings = createConnectionScopedBundleStore<McpAccountBinding>({
  besideRulesFile: true,
  fileName: "lightyear-mcp-account-bindings.json",
  label: "Lightyear MCP account bindings",
  keyOf,
  maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: rows => {
    const seen = new Set<string>();
    for (const row of rows) {
      if (typeof row.lightyear_account !== "string" || !row.lightyear_account || !Number.isSafeInteger(row.broker_account) ||
          (row.broker_dimension_id !== null && !Number.isSafeInteger(row.broker_dimension_id)) ||
          typeof row.account_digest !== "string" || !/^[a-f0-9]{64}$/.test(row.account_digest) || (row.through !== undefined && !isStrictDate(row.through)) || seen.has(keyOf(row))) {
        throw new Error("Invalid Lightyear MCP account bindings.");
      }
      seen.add(keyOf(row));
    }
    return [...rows];
  },
});

export type McpAccountBindingIssue = { code: "mcp_account_id_mismatch" | "mcp_account_binding_unavailable"; message: string };

const MISMATCH = "mcp_account_id_mismatch" as const;
const UNAVAILABLE = "mcp_account_binding_unavailable" as const;

function mismatchMessage(target: McpAccountTarget): string {
  return `mcp_activity.account_id differs from the listAccounts id this company first booked Lightyear MCP activity with for ${target.lightyear_account} (broker account ${target.broker_account}${target.broker_dimension_id !== null ? `, dimension ${target.broker_dimension_id}` : ""}). ` +
    "MCP items have no broker reference: their local references come from that id, so another spelling would book the same trades and income again. Nothing is written. " +
    "Pass exactly the id from listAccounts used before. Only when Lightyear itself changed the account id, " +
    "ask the owner and repeat the dry run with rebind_mcp_account_id=true.";
}

/**
 * The last day that was booked under an earlier id: up to it, a new reference does not show that a movement is not booked.
 * `digest` is the id that is about to replace the bound one, and `lastBooked` the last day booked from MCP until now.
 */
export function reboundThrough(target: Omit<McpAccountTarget, "broker_dimension_id"> & { broker_dimension_id?: number }, digest: string | undefined, lastBooked: () => string | undefined): string | undefined {
  mcpAccountBindings.reset();
  const bound = (mcpAccountBindings.read() ?? []).filter(row => row.lightyear_account === target.lightyear_account && row.broker_account === target.broker_account &&
    (target.broker_dimension_id === undefined || row.broker_dimension_id === target.broker_dimension_id));
  return [...bound.map(row => row.through), digest !== undefined && bound.some(row => row.account_digest !== digest) ? lastBooked() : undefined].filter(day => day !== undefined).sort().at(-1);
}

/**
 * Check (and with `persist`, record) the MCP account binding. Without a
 * binding the first booking creates one; `rebind` replaces a different one.
 * Without a store: fail closed.
 */
export function checkMcpAccountBinding(target: McpAccountTarget, digest: string, rebind: boolean, persist: boolean, through?: string): McpAccountBindingIssue | undefined {
  const accepts = (own: readonly McpAccountBinding[]) => {
    const bound = own.find(row => keyOf(row) === keyOf(target));
    return bound === undefined || bound.account_digest === digest || rebind;
  };
  try {
    mcpAccountBindings.reset();
    const own = mcpAccountBindings.read();
    if (own === null) {
      return { code: UNAVAILABLE, message: "Lightyear MCP bookings need the company's rules folder to remember the Lightyear account id. Nothing is written. Use the Account Statement CSV." };
    }
    if (!accepts(own)) return { code: MISMATCH, message: mismatchMessage(target) };
    if (!persist || own.some(row => keyOf(row) === keyOf(target) && row.account_digest === digest)) return undefined;
    const record: McpAccountBinding = { ...target, account_digest: digest, bound_at: new Date().toISOString(), ...(through ? { through } : {}) };
    if (!mcpAccountBindings.upsertIf([record], accepts)) return { code: MISMATCH, message: mismatchMessage(target) };
    return undefined;
  } catch (error) {
    return { code: UNAVAILABLE, message: `The Lightyear MCP account binding could not be read or saved (${error instanceof Error ? error.message : String(error)}). Nothing is written.` };
  }
}
