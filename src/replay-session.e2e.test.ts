import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SnapshotHttpClient, type Snapshot } from "../scripts/replay/snapshot-client.js";
import { prepareEnvironment, removeWorkDir, startSession, type ReplaySession } from "../scripts/replay/session.js";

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
});
