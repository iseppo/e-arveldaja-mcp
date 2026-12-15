import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SnapshotHttpClient, type Snapshot } from "../scripts/replay/snapshot-client.js";
import { prepareEnvironment, removeWorkDir, startSession, type ReplaySession } from "../scripts/replay/session.js";
import { runEntry } from "../scripts/replay/run.js";

// Synthetic only: no real company data.
const CONFIG = { apiKeyId: "replay-key", apiPublicValue: "replay-public", apiPassword: "replay-secret", baseUrl: "https://rmp-api.rik.ee/v1" };
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const SNAPSHOT: Snapshot = {
  version: 1,
  captured_at: "2026-12-15T10:00:00.000Z",
  responses: {
    "GET https://rmp-api.rik.ee/v1/invoice_info": json({ invoice_company_name: "Synthetic OÜ", address: "Synthetic street 1" }),
    "GET https://rmp-api.rik.ee/v1/vat_info": json({ tax_refnumber: "12345678", vat_number: null }),
  },
};

describe("replay session end to end", () => {
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  const savedFetch = globalThis.fetch;
  let workDir: string | null = null;
  let inputsDir: string | null = null;
  let session: ReplaySession | null = null;

  afterEach(async () => {
    await session?.close();
    session = null;
    globalThis.fetch = savedFetch;
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    if (workDir) removeWorkDir(workDir);
    if (inputsDir) rmSync(inputsDir, { recursive: true, force: true });
    workDir = inputsDir = null;
  });

  it("refuses the write of an execute-capable tool and never reaches the real fetch", async () => {
    const realFetch = vi.fn<typeof fetch>(async () => { throw new Error("real network reached"); });
    globalThis.fetch = realFetch;
    inputsDir = mkdtempSync(join(tmpdir(), "replay-e2e-inputs-"));
    workDir = prepareEnvironment([inputsDir]);
    expect(process.env.EARVELDAJA_LITEPARSE_OCR_ENABLED).toBe("false");
    const client = new SnapshotHttpClient(SNAPSHOT);
    globalThis.fetch = client.fetch;

    session = await startSession(CONFIG);
    const result = await session.call("update_invoice_info", { address: "Changed street 2" });

    expect(result.isError).toBe(true);
    expect(client.refused).toEqual(["PATCH https://rmp-api.rik.ee/v1/invoice_info"]);
    expect(realFetch).not.toHaveBeenCalled();
  });

  it("--write creates replay-out before the first case output (no ENOENT)", async () => {
    const corpus = mkdtempSync(join(tmpdir(), "replay-e2e-corpus-"));
    inputsDir = corpus;
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(entry, { recursive: true });
    const write = (name: string, value: unknown) => writeFileSync(join(entry, name), JSON.stringify(value));
    write("cases.json", { company: "acme", cases: [{ id: "exact-dry", tool: "reconcile_bank_transactions", args: { mode: "dry_run_auto_confirm" } }] });
    write("snapshot.json", SNAPSHOT);
    write("meta.json", {
      captured_at: SNAPSHOT.captured_at, finished_at: SNAPSHOT.captured_at, request_count: 0, snapshot_entries: 2,
      refused_before_sending: [], changed_during_capture: [], case_clocks: {},
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // The synthetic entry has no capture, so the run fails; it must still get as far as writing.
      await expect(runEntry(entry, { rows: false, write: true, descriptions: false, acceptance: false })).resolves.toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(existsSync(join(entry, "replay-out", "exact-dry.json"))).toBe(true);
    expect(existsSync(join(entry, "replay-out", "descriptions.json"))).toBe(true);
  });
});
