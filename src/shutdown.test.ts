import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markShuttingDown, runBackgroundRequest, runInvocation, stopBeforeNextItem, trackWrite, type InvocationRun } from "./invocation-stop.js";
import { installShutdownHandlers } from "./shutdown.js";

function fakeProcess() {
  return Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: undefined as number | undefined });
}

/** A call with one write that stays unanswered until `answer` is called. */
function callWithOpenWrite() {
  const record = vi.fn(() => true);
  let answer!: () => void;
  const done = runInvocation({ toolName: "create_client", mayWrite: true }, async run => {
    run.record = record;
    const write = trackWrite("POST", "/clients");
    await new Promise<void>(resolve => { answer = resolve; });
    write.settled();
    return stopBeforeNextItem(2, "clients");
  });
  return { record, done, answer: () => answer() };
}

describe("shutdown", () => {
  let proc: ReturnType<typeof fakeProcess>;
  const exit = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    exit.mockClear();
    proc = fakeProcess();
    installShutdownHandlers(proc as unknown as NodeJS.Process, exit);
  });
  afterEach(() => { markShuttingDown(false); vi.useRealTimers(); });

  it("ends when nothing runs, and at once on a signal", async () => {
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(100);
    // Left to Node, so that a pending resource read is still answered.
    expect(proc.exitCode).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("gives up a background request only after the last call ended", async () => {
    let signal!: AbortSignal;
    let finish!: () => void;
    const request = runBackgroundRequest(given => { signal = given; return new Promise<void>(resolve => { finish = resolve; }); });
    const call = callWithOpenWrite();
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(500);
    expect(signal.aborted).toBe(false);
    call.answer();
    await call.done;
    await vi.advanceTimersByTimeAsync(100);
    expect(signal.aborted).toBe(true);
    finish();
    await request;
  });

  it("waits for an open write after the client closed, and starts no further item", async () => {
    const call = callWithOpenWrite();
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(500);
    expect(exit).not.toHaveBeenCalled();
    expect(call.record).not.toHaveBeenCalled();
    call.answer();
    await expect(call.done).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(proc.exitCode).toBe(0);
  });

  it("records an unanswered write before the client's SIGTERM, once", async () => {
    const call = callWithOpenWrite();
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(call.record).toHaveBeenCalledTimes(1);
    proc.emit("SIGTERM");
    expect(call.record).toHaveBeenCalledTimes(1);
    call.answer();
    await call.done;
  });

  it("records at once on a signal and ends after the grace time", async () => {
    const call = callWithOpenWrite();
    proc.emit("SIGTERM");
    expect(call.record).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(exit).toHaveBeenCalledWith(143);
    call.answer();
    await call.done;
  });

  it("ends at once on a second signal", async () => {
    const call = callWithOpenWrite();
    proc.emit("SIGINT");
    proc.emit("SIGINT");
    expect(exit).toHaveBeenCalledWith(130);
    call.answer();
    await call.done;
  });

  it("survives a closed output pipe", () => {
    expect(() => proc.stdout.emit("error", new Error("write EPIPE"))).not.toThrow();
    expect(() => proc.stderr.emit("error", new Error("write EPIPE"))).not.toThrow();
  });

  it("lets a read-only call finish while its answer can be delivered, but not after the pipe closed", async () => {
    let finish!: () => void;
    const read = runInvocation({ toolName: "list_clients", mayWrite: false }, (_run: InvocationRun) => new Promise<void>(resolve => { finish = resolve; }));
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exit).not.toHaveBeenCalled();
    proc.stdout.emit("error", new Error("write EPIPE"));
    await vi.advanceTimersByTimeAsync(200);
    expect(exit).toHaveBeenCalledWith(0);
    finish();
    await read;
  });

  it("records a call whose write was answered but which has not ended", async () => {
    const record = vi.fn(() => true);
    let finish!: () => void;
    const call = runInvocation({ toolName: "create_client", mayWrite: true }, async run => {
      run.record = record;
      trackWrite("POST", "/clients").settled();
      await new Promise<void>(resolve => { finish = resolve; });
      trackWrite("PATCH", "/clients/1").settled();
      await new Promise<void>(resolve => { finish = resolve; });
    });
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(record).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(record).toHaveBeenCalledTimes(2);
    finish();
    await call;
  });

  it("tries again when the audit log was locked", async () => {
    const call = callWithOpenWrite();
    call.record.mockReturnValueOnce(false);
    proc.emit("SIGTERM");
    expect(call.record).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(call.record).toHaveBeenCalledTimes(2);
    call.answer();
    await call.done;
  });

  it("releases a writer that waits for a closed output pipe", () => {
    const drained = vi.fn();
    proc.stdout.once("drain", drained);
    proc.stdout.emit("error", new Error("write EPIPE"));
    expect(drained).toHaveBeenCalledOnce();
    expect((proc.stdout as unknown as { write: (text: string) => boolean }).write("x")).toBe(true);
  });

  it("does not wait forever for a call that never ends", async () => {
    const call = callWithOpenWrite();
    proc.stdin.emit("end");
    await vi.advanceTimersByTimeAsync(89_000);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(exit).toHaveBeenCalledWith(0);
    call.answer();
    await call.done;
  });
});
