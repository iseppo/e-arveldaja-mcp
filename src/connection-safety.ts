/**
 * Connection safety helpers: snapshot construction, stale-connection detection,
 * and the "can we switch connection right now?" gate.
 *
 * Kept in its own module so the pure logic can be unit-tested without the full
 * server bootstrap (index.ts has top-level `main().catch(...)` and can't be
 * imported from tests).
 */

export interface ConnectionState {
  activeIndex: number;
  generation: number;
  /**
   * Set by switch_connection: the first RIK write afterwards stops until the
   * call carries the owner's confirmation. Never set on a server that has not
   * switched (single-company users never see the stop).
   */
  unconfirmedSwitch?: { readonly fromIndex: number; readonly toIndex: number };
}

export interface ConnectionSnapshot {
  index: number;
  generation: number;
  /** Name of the tool whose invocation captured this snapshot. Undefined for resource handlers and the pre-tool guard. */
  toolName?: string;
  /** False means a mutation. Used to decide whether to track this snapshot as "interruptable in flight". */
  isReadOnly?: boolean;
  /** Wall-clock ms at capture. Used to detect stale in-flight entries if a handler hangs. */
  capturedAtMs?: number;
  /** The call carried owner_confirmed_company_switch: true. */
  companySwitchConfirmed?: boolean;
  /** The switch whose unconfirmed-write guard stopped a write of this call. */
  companySwitchBlocked?: { readonly fromIndex: number; readonly toIndex: number };
}

/**
 * Age at which an in-flight snapshot is reported as "long-running" to the
 * switch caller for observability. We intentionally do NOT auto-reap these:
 * reaping would let `switch_connection` proceed while a real mutation is
 * still mid-flight — after one successful API write but before the handler
 * finishes its local work — leaving the first side effect committed on
 * the original connection and subsequent calls failing post-switch. That
 * is exactly the partial-state hole the switch gate is supposed to close.
 *
 * A permanently-wedged handler therefore blocks switch forever. The
 * mitigation is to cancel the MCP client request (or restart the server),
 * not to silently let the switch proceed.
 */
export const LONG_RUNNING_SNAPSHOT_MS = 120_000;

/**
 * Raised when a tool's API call sees a snapshot that no longer matches the
 * live connection state — i.e. someone switched connections while the tool
 * was mid-execution. Typed so wrapToolHandler can identify it and write a
 * dedicated audit entry.
 */
export class ConnectionSwitchInterruptedError extends Error {
  readonly toolName?: string;
  readonly wasReadOnly?: boolean;
  readonly originalIndex: number;
  constructor(toolName: string | undefined, wasReadOnly: boolean | undefined, originalIndex: number) {
    const toolHint = toolName ? ` (tool: ${toolName})` : "";
    super(
      `Active connection changed during tool execution${toolHint}. ` +
      `Further API requests were blocked. Inspect any side effects before retrying the tool on the intended connection.`
    );
    this.name = "ConnectionSwitchInterruptedError";
    this.toolName = toolName;
    this.wasReadOnly = wasReadOnly;
    this.originalIndex = originalIndex;
  }
}

/** The tool argument with which the owner confirms writing into the company switched to. */
export const COMPANY_SWITCH_CONFIRMATION_ARG = "owner_confirmed_company_switch";

/** Thrown before the first RIK write after an unconfirmed switch_connection. */
export class CompanySwitchConfirmationRequiredError extends Error {
  constructor() {
    super("Writing after switch_connection needs the owner's confirmation. No write was made.");
    this.name = "CompanySwitchConfirmationRequiredError";
  }
}

/**
 * Request-guard check for RIK writes (every non-GET). After switch_connection
 * the first write stops unless its call carried the owner's confirmation; a
 * confirmed write clears the stop for this connection until the next switch.
 * The server cannot know what the owner saw, so the stop only forces the
 * question back to the owner instead of letting pre-switch approval carry over.
 */
export function assertWriteAllowedAfterSwitch(
  state: ConnectionState,
  snapshot: ConnectionSnapshot | undefined,
  method: string,
): void {
  if (!state.unconfirmedSwitch || method === "GET") return;
  if (snapshot?.companySwitchConfirmed) {
    state.unconfirmedSwitch = undefined;
    return;
  }
  if (snapshot) snapshot.companySwitchBlocked = state.unconfirmedSwitch;
  throw new CompanySwitchConfirmationRequiredError();
}

export interface CompanySwitchConfirmationPayload {
  category: "owner_confirmation_required_after_company_switch";
  error: string;
  previous_connection: { index: number; name: string; company: string | null };
  active_connection: { index: number; name: string; company: string | null };
  required_argument: typeof COMPANY_SWITCH_CONFIRMATION_ARG;
  next_action: string;
}

/** The structured stop returned instead of a tool result whose write the switch guard stopped. */
export function buildCompanySwitchConfirmationPayload(
  fromIndex: number,
  toIndex: number,
  connectionNames: readonly string[],
  companyName: (index: number) => string | null,
): CompanySwitchConfirmationPayload {
  const describe = (index: number) => ({
    index,
    name: connectionNames[index] ?? `connection:${index}`,
    company: companyName(index),
  });
  const from = describe(fromIndex);
  const to = describe(toIndex);
  const label = (c: typeof from) => `[${c.index}] "${c.name}"${c.company ? ` (${c.company})` : ""}`;
  const target = to.company ?? to.name;
  return {
    category: "owner_confirmation_required_after_company_switch",
    error:
      `Stopped before writing: switch_connection moved this server from ${label(from)} to ${label(to)}, ` +
      `and the owner has not approved writing into ${target}. Approval given before the switch, or in an earlier ` +
      `conversation, does not carry over. No write was made.`,
    previous_connection: from,
    active_connection: to,
    required_argument: COMPANY_SWITCH_CONFIRMATION_ARG,
    next_action:
      `Ask the owner which company to use. Prepare again on that connection (a plan_handle this call used is spent), ` +
      `show the owner the fresh preview, and repeat the write with ${COMPANY_SWITCH_CONFIRMATION_ARG}: true only after ` +
      `the owner approved that preview for ${target}.`,
  };
}

export function captureSnapshot(
  state: ConnectionState,
  opts?: { toolName?: string; isReadOnly?: boolean },
): ConnectionSnapshot {
  return {
    index: state.activeIndex,
    generation: state.generation,
    toolName: opts?.toolName,
    isReadOnly: opts?.isReadOnly,
    capturedAtMs: Date.now(),
  };
}

export function assertSnapshotCurrent(state: ConnectionState, snapshot: ConnectionSnapshot): void {
  if (snapshot.generation !== state.generation) {
    throw new ConnectionSwitchInterruptedError(snapshot.toolName, snapshot.isReadOnly, snapshot.index);
  }
}

export interface InFlightMutationInfo {
  tool_name: string;
  source_connection_index: number;
  age_ms?: number;
}

/**
 * Inspect the in-flight mutation set and decide whether a pending switch is
 * allowed. Excludes the current tool's own snapshot (switch_connection is
 * itself a mutation and will be in the set when this is called from its
 * handler).
 *
 * Reports `age_ms` per in-flight snapshot for observability; snapshots are
 * never auto-reaped (see LONG_RUNNING_SNAPSHOT_MS doc comment). Callers can
 * use `age_ms` to surface "this tool has been running N minutes — consider
 * cancelling the MCP client request" guidance to operators.
 *
 * Returns null when the switch is allowed, or a structured error payload
 * when in-flight mutations would be interrupted.
 */
export function buildSwitchBlockedPayload(
  inFlightSnapshots: Iterable<ConnectionSnapshot>,
  currentSnapshot: ConnectionSnapshot | undefined,
  options?: { now?: number },
): { error: string; in_flight_tools: InFlightMutationInfo[]; hint: string } | null {
  const now = options?.now ?? Date.now();
  const interruptable: InFlightMutationInfo[] = [];
  for (const snap of inFlightSnapshots) {
    if (snap === currentSnapshot) continue; // the switch_connection call itself
    // Math.max guards against a backward clock step (NTP) producing a
    // nonsensical negative age in the payload operators read.
    const age = snap.capturedAtMs ? Math.max(0, now - snap.capturedAtMs) : 0;
    interruptable.push({
      tool_name: snap.toolName ?? "unknown",
      source_connection_index: snap.index,
      ...(snap.capturedAtMs ? { age_ms: age } : {}),
    });
  }
  if (interruptable.length === 0) return null;
  const hasLongRunning = interruptable.some(t => (t.age_ms ?? 0) > LONG_RUNNING_SNAPSHOT_MS);
  return {
    error:
      `Cannot switch connection while ${interruptable.length} non-readonly tool(s) are in flight. ` +
      `Switching now would interrupt the mutation(s) mid-execution against the previous connection, ` +
      `leaving the transaction state partially applied. Wait for them to complete, then retry.`,
    in_flight_tools: interruptable,
    hint: hasLongRunning
      ? "One or more tools have been running for over 2 minutes. If wedged, cancel the MCP client request (or restart the server) — the gate will not auto-release, because auto-releasing would re-open the partial-state window the gate is meant to close."
      : "If an in-flight tool is stuck, cancel the MCP client request instead of forcing the switch.",
  };
}

/**
 * Resolve the connection a freshly started server should activate.
 * `raw` is the `EARVELDAJA_DEFAULT_CONNECTION` value: a connection index or
 * the exact connection name shown by `list_connections`. Unset/blank means
 * index 0 (the historical behaviour). Anything that does not name a configured
 * connection throws, because silently falling back to index 0 is exactly the
 * wrong-company hazard the variable exists to remove (GitHub #61).
 */
export function resolveDefaultConnectionIndex(
  connectionNames: readonly string[],
  raw: string | undefined,
): number {
  const value = raw?.trim();
  if (!value) return 0;
  if (connectionNames.length === 0) return 0;
  const byName = connectionNames.indexOf(value);
  if (byName !== -1) return byName;
  if (/^\d+$/.test(value)) {
    const index = Number(value);
    if (index < connectionNames.length) return index;
  }
  throw new Error(
    `EARVELDAJA_DEFAULT_CONNECTION="${value}" does not match a configured connection. ` +
    `Valid indexes: 0-${connectionNames.length - 1}; names: ${connectionNames.map(name => `"${name}"`).join(", ")}.`
  );
}

export interface ConnectionMismatchPayload {
  category: "connection_mismatch";
  error: string;
  expected_connection: string | number;
  active_connection: { index: number; name: string };
  next_action: string;
}

/**
 * Check a tool call's optional `connection` guard argument against the
 * connection the call is pinned to. Accepts the index (number or numeric
 * string) or the exact connection name. Returns null when they match, or a
 * structured refusal when they do not — the caller must return it BEFORE any
 * API request so nothing lands in the wrong company's books.
 */
export function buildConnectionMismatchPayload(
  expected: unknown,
  activeIndex: number,
  connectionNames: readonly string[],
): ConnectionMismatchPayload | null {
  if (expected === undefined || expected === null) return null;
  const activeName = connectionNames[activeIndex] ?? `connection:${activeIndex}`;
  const matches =
    (typeof expected === "number" && expected === activeIndex) ||
    (typeof expected === "string" && (expected === activeName || (/^\d+$/.test(expected.trim()) && Number(expected) === activeIndex)));
  if (matches) return null;
  const shown = typeof expected === "number" ? expected : String(expected);
  return {
    category: "connection_mismatch",
    error:
      `Refused: the call expects connection ${JSON.stringify(shown)} but the active connection is [${activeIndex}] "${activeName}". ` +
      `No API request was made.`,
    expected_connection: shown,
    active_connection: { index: activeIndex, name: activeName },
    next_action: "Call switch_connection with the intended index (or list_connections to see the indexes), then retry with the same connection argument.",
  };
}
