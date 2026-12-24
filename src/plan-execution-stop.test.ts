import { describe, expect, it } from "vitest";
import { noteLocalWrite, runInvocation, stoppedBeforeLocalWrite, trackWrite, type InvocationRun } from "./invocation-stop.js";
import { runPlanCommands } from "./plan-execution.js";

const COMMANDS = [
  { id: "client", category: "update_client" },
  { id: "confirm", category: "confirm", continues_previous: true },
  { id: "next", category: "confirm" },
];

/** Runs the commands; the call is cancelled during `cancelAt`. */
async function run(cancelAt: string, outcome: "completed" | "indeterminate" = "completed") {
  const abort = new AbortController();
  const ran: string[] = [];
  let state!: InvocationRun;
  const report = await runInvocation({ toolName: "execute", mayWrite: true, signal: abort.signal }, async current => {
    state = current;
    return runPlanCommands({
      commands: COMMANDS,
      prepare: async () => ({ outcome: "ready" as const }),
      mutate: async command => {
        ran.push(command.id);
        trackWrite("PATCH", `/${command.id}`).settled();
        if (command.id === cancelAt) {
          abort.abort();
          if (outcome === "indeterminate") return { outcome, error_code: "mutation_outcome_unknown" };
        }
        return { outcome: "completed" as const };
      },
    });
  });
  return { report, ran, state };
}

describe("a stopped plan", () => {
  it("finishes the command that belongs to the one in progress, then stops", async () => {
    const { report, ran, state } = await run("client");
    expect(ran).toEqual(["client", "confirm"]);
    expect(report).toMatchObject({ status: "partial_execution", stop_reason: { command_id: "next", code: "call_stopped" } });
    expect(JSON.stringify(report)).toContain('"not_attempted":[{"command_id":"next"');
    expect(state.notStarted).toEqual(["1 planned steps"]);
  });

  it("also names what an unknown outcome left undone", async () => {
    const { ran, state } = await run("client", "indeterminate");
    expect(ran).toEqual(["client"]);
    expect(state.notStarted).toEqual(["2 planned steps"]);
  });
});

describe("local stores", () => {
  it("are not changed by a call cancelled before it wrote anything", async () => {
    const abort = new AbortController();
    await runInvocation({ toolName: "clear_session_log", mayWrite: true, signal: abort.signal }, async () => {
      expect(stoppedBeforeLocalWrite()).toBe(false);
      abort.abort();
      expect(stoppedBeforeLocalWrite()).toBe(true);
      noteLocalWrite("USD pool");
      expect(stoppedBeforeLocalWrite()).toBe(false);
    });
  });
});
