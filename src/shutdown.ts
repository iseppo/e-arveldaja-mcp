import { markShuttingDown, runningInvocations } from "./invocation-stop.js";

/** After the client closed the input, a write may take this long before it is recorded as unanswered. */
const RECORD_AFTER_MS = 1_000;
/** After a signal the process ends at the latest after this. */
const SIGNAL_GRACE_MS = 10_000;
const POLL_MS = 25;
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
  let signalDeadline = Infinity;
  let recordAt = Infinity;
  const recorded = new WeakSet<object>();

  const recordUnanswered = () => {
    for (const run of runningInvocations()) {
      if (run.openWrites.size === 0 || recorded.has(run)) continue;
      recorded.add(run);
      run.record?.();
    }
  };
  const waiting = () => [...runningInvocations()].some(run =>
    // A read-only call only matters while its answer can still be delivered.
    run.mayWrite || (!clientGone && signalDeadline === Infinity));

  const step = () => {
    const now = performance.now();
    if (now >= recordAt) recordUnanswered();
    if (now >= signalDeadline) return exit(exitCode!);
    if (waiting()) return void setTimeout(step, POLL_MS);
    setTimeout(() => exit(exitCode!), FLUSH_MS);
  };
  const begin = (code: number, recordDelayMs: number) => {
    recordAt = Math.min(recordAt, performance.now() + recordDelayMs);
    markShuttingDown();
    if (exitCode !== undefined) return;
    exitCode = code;
    step();
  };

  proc.stdin.once("end", () => begin(0, RECORD_AFTER_MS));
  proc.stdin.once("close", () => begin(0, RECORD_AFTER_MS));
  // The client closed the pipe: without a listener the next answer or progress
  // message would end the process in the middle of a write.
  proc.stdout.on("error", () => { clientGone = true; begin(0, RECORD_AFTER_MS); });
  proc.stderr.on("error", () => undefined);

  let signals = 0;
  for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
    proc.on(signal, () => {
      signals += 1;
      recordUnanswered();
      if (signals > 1) return exit(code);
      signalDeadline = performance.now() + SIGNAL_GRACE_MS;
      begin(code, 0);
    });
  }
}
