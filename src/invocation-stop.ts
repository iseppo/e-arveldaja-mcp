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
  /** Finished changes to files on this computer (rules, settings, reservations). */
  localChanges: number;
  /** Sent, but not answered yet. */
  readonly openWrites: Set<OpenWrite>;
  /** The latest write sent, answered or not. */
  lastWrite?: OpenWrite;
  /** Writes whose outcome is unknown: no answer, or one that proves nothing. */
  readonly uncertainWrites: OpenWrite[];
  /** What the stop left undone, in plain words ("3 journals"). */
  readonly notStarted: string[];
  /** Records the current state in the audit log. Set by the tool wrapper. */
  record?: () => boolean;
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

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function markShuttingDown(value = true): void {
  shuttingDown = value;
}

/** Requests that may outlive the call that started them (the company-name lookup). */
const backgroundRequests = new Set<AbortController>();

/** Runs a request that is given up when the server ends and no call is left to use it. */
export async function runBackgroundRequest<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  backgroundRequests.add(controller);
  try {
    return await send(controller.signal);
  } finally {
    backgroundRequests.delete(controller);
  }
}

/** At shutdown, after the last call ended: an unanswered request would keep the process running. */
export function abortBackgroundRequests(): void {
  for (const controller of backgroundRequests) controller.abort();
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
  const run: InvocationRun = { ...call, writesSent: 0, localChanges: 0, openWrites: new Set(), uncertainWrites: [], notStarted: [] };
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

/**
 * Called right before a write leaves. `settled`: it was answered or given up.
 * `refused`: the server turned it away unprocessed (HTTP 429), so it does not
 * count as a write and its retry may still be stopped.
 */
export function trackWrite(method: string, path: string): { settled: () => void; refused: () => void } {
  const run = storage.getStore();
  if (!run || method === "GET") return { settled: () => undefined, refused: () => undefined };
  const open: OpenWrite = { method, path };
  run.writesSent += 1;
  run.openWrites.add(open);
  const previous = run.lastWrite;
  run.lastWrite = open;
  const settled = () => { run.openWrites.delete(open); };
  return {
    settled,
    refused: () => {
      settled();
      run.writesSent -= 1;
      if (run.lastWrite === open) run.lastWrite = previous;
    },
  };
}

/** The write adapter could not prove whether this write was applied. */
export function noteUncertainWrite(method: string, path: string): void {
  storage.getStore()?.uncertainWrites.push({ method, path });
}

/**
 * Called by every helper that changes a local file (rules, settings,
 * reservations), right before the change. Refuses the first change of a call
 * stopped before it wrote anything. Once it changed something, it may finish:
 * undoing a reservation is a change too.
 */
export function assertLocalChangeAllowed(): void {
  const run = storage.getStore();
  const cause = stopCauseOf(run);
  if (cause && !hasWritten(run!)) throw new InvocationStoppedError(cause);
}

/**
 * For the server's own upkeep that merely happens during a call: remembering a
 * company's identity, moving a store to its new place. A stopped call must not
 * leave it half done, and it does not count as a change made by the call.
 */
export function asUpkeep<T>(change: () => T): T {
  return storage.exit(change);
}

export function noteLocalChange(): void {
  const run = storage.getStore();
  if (run) run.localChanges += 1;
}

export function hasWritten(run: InvocationRun): boolean {
  return run.writesSent + run.localChanges > 0;
}

/** A stopped call that ended early for another reason: name what it left undone too. */
export function noteNotStarted(count: number, what: string): void {
  const run = storage.getStore();
  if (count > 0 && stopCauseOf(run)) run!.notStarted.push(`${count} ${what}`);
}

/**
 * Asked before each item of a writing loop. True: do not start this item or
 * the ones after it. `remaining` counts this item too.
 */
export function stopBeforeNextItem(remaining: number, what: string): boolean {
  const run = storage.getStore();
  if (!stopCauseOf(run)) return false;
  noteNotStarted(remaining, what);
  return true;
}
