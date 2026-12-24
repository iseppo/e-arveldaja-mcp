import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commitApiKeyCredentialImport, writePrivateFile } from "./config.js";
import { assertInvocationMayWrite, asUpkeep, hasWritten, InvocationStoppedError, runInvocation, trackWrite, type InvocationRun } from "./invocation-stop.js";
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

describe("local files", () => {
  const dir = mkdtempSync(join(tmpdir(), "earveldaja-stop-"));
  const file = join(dir, "settings.json");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("are not changed by a call cancelled before it wrote anything", async () => {
    writePrivateFile(file, "old");
    const abort = new AbortController();
    await runInvocation({ toolName: "import_accounting_data", mayWrite: true, signal: abort.signal }, async run => {
      abort.abort();
      expect(() => writePrivateFile(file, "new")).toThrow(InvocationStoppedError);
      expect(hasWritten(run)).toBe(false);
    });
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  it("can still be tidied up by a call that had already changed one", async () => {
    const abort = new AbortController();
    await runInvocation({ toolName: "book_lightyear_trades", mayWrite: true, signal: abort.signal }, async run => {
      writePrivateFile(file, "reserved");
      abort.abort();
      // The booking itself was never sent, so it stays refused.
      expect(() => assertInvocationMayWrite("POST")).toThrow(InvocationStoppedError);
      writePrivateFile(file, "released");
      expect(run.localChanges).toBe(2);
    });
    expect(readFileSync(file, "utf8")).toBe("released");
  });

  it("stay writable for a read-only call that keeps its own records", async () => {
    const abort = new AbortController();
    abort.abort();
    await runInvocation({ toolName: "list_clients", mayWrite: false, signal: abort.signal }, async () => writePrivateFile(file, "record"));
    expect(readFileSync(file, "utf8")).toBe("record");
  });

  it("let the server finish its own upkeep in a stopped call, without counting it", async () => {
    const abort = new AbortController();
    abort.abort();
    await runInvocation({ toolName: "create_client", mayWrite: true, signal: abort.signal }, async run => {
      asUpkeep(() => writePrivateFile(file, "identity"));
      expect(hasWritten(run)).toBe(false);
      expect(() => writePrivateFile(file, "setting")).toThrow(InvocationStoppedError);
    });
    expect(readFileSync(file, "utf8")).toBe("identity");
  });

  it("are not even touched by a stopped credential import", async () => {
    const abort = new AbortController();
    abort.abort();
    await runInvocation({ toolName: "import_apikey_credentials", mayWrite: true, signal: abort.signal }, async () => {
      expect(() => commitApiKeyCredentialImport({} as Parameters<typeof commitApiKeyCredentialImport>[0])).toThrow(InvocationStoppedError);
    });
  });
});
