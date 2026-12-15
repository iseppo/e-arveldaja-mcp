/**
 * In-process MCP session for the replay corpus: the production server
 * (`createMcpServer`, profile `full`) behind an in-memory MCP client, the same
 * path the protocol tests use. HTTP goes through whatever `fetch` the caller
 * installed (`GetOnlyRecordingFetch` or `SnapshotHttpClient`).
 *
 * Local state is isolated: config dir, rules bundle, lock dir and audit logs
 * live in a fresh work directory, so the real ~/.config store is never
 * written (a capture with --state only copies files from it). OCR (local and
 * remote) is off. Several src modules read these at import time, hence the dynamic
 * imports after `prepareEnvironment`.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Config } from "../../src/config.js";

export interface ToolCallResult {
  isError: boolean;
  payload: unknown;
}

export interface ReplaySession {
  call(name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
  close(): Promise<void>;
}

/**
 * Local state a live test ran with: the company's state-store files and the
 * company-identity mapping entries of that company (fingerprint → entry), so
 * records stamped by the company or any of its keys are accepted without a
 * network lookup.
 */
export interface LocalStateSeed {
  rulesFiles: string[];
  mapping?: Record<string, Record<string, unknown>>;
}

/** Points every local store at a fresh work directory and limits file reads to `allowedPaths`. */
export function prepareEnvironment(allowedPaths: string[], seed?: LocalStateSeed): string {
  const workDir = mkdtempSync(join(tmpdir(), "earveldaja-replay-"));
  for (const sub of ["config", "rules", "locks"]) mkdirSync(join(workDir, sub), { mode: 0o700 });
  process.env.EARVELDAJA_CONFIG_DIR = join(workDir, "config");
  process.env.EARVELDAJA_RULES_DIR = join(workDir, "rules");
  process.env.EARVELDAJA_LOCK_DIR = join(workDir, "locks");
  process.env.EARVELDAJA_ALLOWED_PATHS = allowedPaths.join(":");
  process.env.EARVELDAJA_PROFILE = "full";
  delete process.env.EARVELDAJA_RULES_FILE;
  delete process.env.EARVELDAJA_API_KEY_FILE;
  // No OCR traffic of any kind, local or to a remote OCR server.
  delete process.env.EARVELDAJA_LITEPARSE_OCR_SERVER_URL;
  delete process.env.EARVELDAJA_LITEPARSE_OCR_SERVER_HEADERS;
  process.env.EARVELDAJA_LITEPARSE_OCR_ENABLED = "false";
  for (const file of seed?.rulesFiles ?? []) copyFileSync(file, join(workDir, "rules", basename(file)));
  if (seed?.mapping) {
    writeFileSync(join(workDir, "config", "company-identity.json"), JSON.stringify({ version: 1, entries: seed.mapping }), { mode: 0o600 });
  }
  // The audit log is written under process.cwd()/logs.
  process.chdir(workDir);
  return workDir;
}

export async function startSession(config: Config): Promise<ReplaySession> {
  const [{ createMcpServer }, { Client }, { InMemoryTransport }, { parseMcpResponse }, { desandboxAllStrings }] = await Promise.all([
    import("../../src/server/create-server.js"),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"),
    import("../../src/mcp-json.js"),
    import("../../src/external-text-renderer.js"),
  ]);
  const bootstrap = await createMcpServer({
    configs: [{ name: "replay", config }],
    toolProfile: "full",
    connect: false,
  });
  const client = new Client({ name: "earveldaja-replay", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), bootstrap.server.connect(serverTransport)]);
  return {
    async call(name, args) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 30 * 60_000 });
      const content = response.content as Array<{ type: string; text?: string }>;
      const text = content.find(item => item.type === "text")?.text ?? "";
      return { isError: response.isError === true, payload: desandboxAllStrings(parseMcpResponse(text)) };
    },
    async close() {
      await Promise.allSettled([client.close(), bootstrap.server.close()]);
    },
  };
}

/** Deletes the work directory (seeded state copies, audit log) once the session is closed. */
export function removeWorkDir(workDir: string): void {
  process.chdir(tmpdir());
  rmSync(workDir, { recursive: true, force: true });
}

/** The state files of a seed directory (`<entry>/state/rules`), if any. */
export function seedRulesFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(name => name.endsWith(".json")).sort().map(name => join(dir, name));
  } catch {
    return [];
  }
}
