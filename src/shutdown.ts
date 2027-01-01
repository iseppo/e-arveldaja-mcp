import { abortBackgroundRequests, markShuttingDown, runningInvocations, type InvocationRun } from "./invocation-stop.js";

/** After the client closed the input, a write may take this long before it is recorded as unanswered. */
const RECORD_AFTER_MS = 1_000;
/** After a signal the process ends at the latest after this. */
const SIGNAL_GRACE_MS = 10_000;
/** After the client closed the input: longer than one request may take (60 s). */
const CLOSED_INPUT_GRACE_MS = 90_000;
const POLL_MS = 25;
/** Between attempts to write an entry while another process holds the audit log. */
const RECORD_RETRY_MS = 1_000;
/** Lets the last answers leave after the last call settled. */
const FLUSH_MS = 50;

const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Ends the process without losing the trace of a write.
 *
 * Without this, a closed client or a signal ended the process at once: RIK had
 * accepted the write and the audit log had nothing. Now running calls stop at
 * their next item, and a write still without an answer is recorded. A client
 * usually closes the input, sends SIGTERM about 2 s later and SIGKILL after
 * that, so the record is written early rather than at the end of the wait.
 */
export function installShutdownHandlers(proc: NodeJS.Process = process, exit: (code: number) => void = code => proc.exit(code)): void {
  let exitCode: number | undefined;
  let clientGone = false;
  let deadline = Infinity;
  let signalled = false;
  /** Every call has ended; only the last answers are still leaving. */
  let idle = false;
  let recordAt = Infinity;
  /** Writes each call had sent when it was last recorded. */
  const recorded = new WeakMap<InvocationRun, number>();
  let retryAt = 0;

  /**
   * Also a call whose writes were all answered: until it ends, its own audit
   * entry may be missing. A failed entry (log locked) is tried again.
   */
  const recordRunning = () => {
    if (performance.now() < retryAt) return;
    for (const run of runningInvocations()) {
      const writes = run.writesSent + run.localChanges;
      if (writes === 0 || recorded.get(run) === writes) continue;
      if (run.record?.() === false) retryAt = performance.now() + RECORD_RETRY_MS;
      else recorded.set(run, writes);
    }
  };
  const waiting = () => [...runningInvocations()].some(run =>
    // A read-only call only matters while its answer can still be delivered.
    run.mayWrite || (!clientGone && !signalled));

  const step = () => {
    const now = performance.now();
    if (now >= recordAt) recordRunning();
    if (now >= deadline) return exit(exitCode!);
    if (waiting()) return void setTimeout(step, POLL_MS);
    if (signalled || clientGone) return void setTimeout(() => exit(exitCode!), FLUSH_MS);
    // Node ends by itself once the last answer, also of a resource read, has left.
    idle = true;
    abortBackgroundRequests();
    proc.exitCode = exitCode;
    setTimeout(() => exit(exitCode!), Math.max(0, deadline - now)).unref();
  };
  const begin = (code: number, recordDelayMs: number) => {
    recordAt = Math.min(recordAt, performance.now() + recordDelayMs);
    markShuttingDown();
    deadline = Math.min(deadline, performance.now() + CLOSED_INPUT_GRACE_MS);
    if (exitCode !== undefined) return;
    exitCode = code;
    // A message held up by an unread pipe must not keep its call from ending.
    proc.stdout.emit("drain");
    step();
  };

  proc.stdin.once("end", () => begin(0, RECORD_AFTER_MS));
  proc.stdin.once("close", () => begin(0, RECORD_AFTER_MS));
  // The client closed the pipe: without a listener the next answer or progress
  // message would end the process in the middle of a write.
  proc.stdout.on("error", () => {
    if (clientGone) return;
    clientGone = true;
    // The SDK waits for "drain" after a refused write, which a closed pipe never
    // sends: a call reporting progress would hang before its next item.
    proc.stdout.write = () => true;
    proc.stdout.emit("drain");
    if (idle) return exit(0);
    begin(0, RECORD_AFTER_MS);
  });
  proc.stderr.on("error", () => undefined);

  let signals = 0;
  for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
    proc.on(signal, () => {
      signals += 1;
      markShuttingDown();
      signalled = true;
      if (signals === 1) deadline = Math.min(deadline, performance.now() + SIGNAL_GRACE_MS);
      recordRunning();
      if (signals > 1 || idle) return exit(code);
      begin(code, 0);
    });
  }
}
