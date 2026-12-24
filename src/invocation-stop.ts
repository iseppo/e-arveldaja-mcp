import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Stopping a running tool call: the client cancelled it, or the server is
 * shutting down. The rules, in one place:
 *
 * - Nothing written yet: the call's first write is refused, nothing is sent.
 * - Something written: the item in progress is finished (create, upload and
 *   confirm belong together), and the next item is not started. Loops that
 *   write item by item ask `stopBeforeNextItem` at each item boundary.
 * - The client never sees the answer of a stopped call, so what was written and
 *   what was not started goes to the audit log.
 *
 * Reads are never refused: another call may be waiting for the same read.
 */

export type StopCause = "cancelled" | "shutdown";

export interface OpenWrite { readonly method: string; readonly path: string }

export interface InvocationRun {
  readonly toolName: string;
  /** A tool that may write to the company's books. Others are never stopped. */
  readonly mayWrite: boolean;
  readonly signal?: AbortSignal;
  writesSent: number;
  /** Sent, but not answered yet. */
  readonly openWrites: Set<OpenWrite>;
  /** What the stop left undone, in plain words ("3 journals"). */
  readonly notStarted: string[];
  /** Records the current state in the audit log. Set by the tool wrapper. */
  record?: () => void;
}

/** Thrown by the request guard before anything is sent: a definite non-write. */
export class InvocationStoppedError extends Error {
  constructor(cause: StopCause) {
    super(cause === "cancelled"
      ? "The call was cancelled before anything was written. Nothing was sent."
      : "The server is shutting down. Nothing was sent.");
    this.name = "InvocationStoppedError";
  }
}

const storage = new AsyncLocalStorage<InvocationRun>();
const activeRuns = new Set<InvocationRun>();
let shuttingDown = false;

/** Every tool call that is running now. */
export function runningInvocations(): ReadonlySet<InvocationRun> {
  return activeRuns;
}

export function markShuttingDown(value = true): void {
  shuttingDown = value;
}

export function stopCauseOf(run: InvocationRun | undefined): StopCause | undefined {
  if (!run?.mayWrite) return undefined;
  if (run.signal?.aborted) return "cancelled";
  return shuttingDown ? "shutdown" : undefined;
}

/** Runs one tool call. It is listed as running until it settles. */
export async function runInvocation<T>(
  call: Pick<InvocationRun, "toolName" | "mayWrite" | "signal">,
  fn: (run: InvocationRun) => Promise<T>,
): Promise<T> {
  const run: InvocationRun = { ...call, writesSent: 0, openWrites: new Set(), notStarted: [] };
  activeRuns.add(run);
  try {
    return await storage.run(run, () => fn(run));
  } finally {
    activeRuns.delete(run);
  }
}

/** Request guard: refuses the first write of a stopped call. Later writes finish the item in progress. */
export function assertInvocationMayWrite(method: string): void {
  if (method === "GET") return;
  const run = storage.getStore();
  const cause = stopCauseOf(run);
  if (cause && run!.writesSent === 0) throw new InvocationStoppedError(cause);
}

/** Called right before a write leaves; the returned function is called when it is answered or given up. */
export function trackWrite(method: string, path: string): () => void {
  const run = storage.getStore();
  if (!run || method === "GET") return () => undefined;
  const open: OpenWrite = { method, path };
  run.writesSent += 1;
  run.openWrites.add(open);
  return () => { run.openWrites.delete(open); };
}

/**
 * Asked before each item of a writing loop. True: do not start this item or
 * the ones after it. `remaining` counts this item too.
 */
export function stopBeforeNextItem(remaining: number, what: string): boolean {
  const run = storage.getStore();
  if (!stopCauseOf(run)) return false;
  if (remaining > 0) run!.notStarted.push(`${remaining} ${what}`);
  return true;
}
