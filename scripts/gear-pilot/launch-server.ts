// GEAR pilot launcher: the shipped MCP server (dist/) against a SYNTHETIC
// in-process e-arveldaja fake, fully offline.
//
//   node --import tsx scripts/gear-pilot/launch-server.ts      (env GEAR_PILOT_TRIAL=<trial dir>)
//
// <trial>/trial.json = { "case": "P01", "variant": "<abs path to variant.json>" | null }
//
// What it does, in order:
// 1. Replaces the whole environment's accounting state with a disposable one
//    (HOME, config dir, rules dir, allowed paths, synthetic demo credentials).
//    Inherited EARVELDAJA_* variables are dropped; real credentials are never read.
// 2. Builds the case's fake ledger(s) through the trusted setup in fixtures.ts.
// 3. Routes every fetch: the demo API origin goes to the fake ledger picked by
//    the request's public key; every other host is refused (zero egress).
// 4. Logs MCP traffic (stdin/stdout) and every backend attempt BEFORE dispatch to
//    <trial>/events.jsonl, outside the agent's reach, and snapshots the ledgers.
// 5. Applies the variant (exact-match string replacements in tools/list
//    descriptions and the initialize instructions) on the outgoing stream only.
//    Shipped text is untouched; a replacement that does not match exactly once
//    stops the server.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FakeRikLedger } from "../../src/__fixtures__/fake-rik-ledger.js";
import type { FakeFault } from "../../src/__fixtures__/fake-rik-transport.js";
import type { CompanySpec } from "./fixtures.js";

const trial: string = process.env.GEAR_PILOT_TRIAL ?? "";
if (!trial) throw new Error("GEAR_PILOT_TRIAL is not set");
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const spec = JSON.parse(readFileSync(join(trial, "trial.json"), "utf8")) as { case: string; variant: string | null; profile?: string; faults?: FakeFault[] };
const dirs = {
  home: join(trial, "server-home"), config: join(trial, "server-config"), rules: join(trial, "server-rules"),
  cwd: join(trial, "server-cwd"), work: join(trial, "work"), setup: join(trial, "setup"),
};
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
const eventsFile = join(trial, "events.jsonl");
let seq = 0;
const logEvent = (event: Record<string, unknown>) => appendFileSync(eventsFile, JSON.stringify({ seq: ++seq, t: Date.now(), ...event }) + "\n");

// ---- 1. disposable environment (before any server module is loaded)
// Keep only plain runtime variables: no credentials or service settings of
// any kind reach the server, whatever the parent environment holds.
const RUNTIME_ENV = /^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TERM|NODE_ENV)$/;
for (const key of Object.keys(process.env)) if (!RUNTIME_ENV.test(key)) delete process.env[key];
// The allowed-paths setting is a platform-delimited list. A trial path holding
// the delimiter would split into a different, wider root.
for (const dir of [dirs.work, dirs.setup]) if (dir.includes(delimiter)) throw new Error(`trial path may not contain "${delimiter}": ${dir}`);
Object.assign(process.env, {
  HOME: dirs.home, XDG_CONFIG_HOME: join(dirs.home, ".config"), XDG_DATA_HOME: join(dirs.home, ".local/share"), XDG_STATE_HOME: join(dirs.home, ".local/state"),
  EARVELDAJA_CONFIG_DIR: dirs.config, EARVELDAJA_RULES_DIR: join(dirs.rules, "accounting-rules"),
  EARVELDAJA_ALLOWED_PATHS: [dirs.work, dirs.setup].join(delimiter), EARVELDAJA_SERVER: "demo", EARVELDAJA_PROFILE: spec.profile ?? "guided",
  EARVELDAJA_DISABLE_PROGRESS: "1",
});
process.chdir(dirs.cwd);

const DEMO_ORIGIN = "https://demo-rmp-api.rik.ee";
let companies: CompanySpec[] = [];
let ledgerState: (ledger: FakeRikLedger) => unknown = () => null;

function snapshot(file: string): void {
  writeFileSync(join(trial, file), JSON.stringify(companies.map(company => ledgerState(company.ledger)), null, 1));
}

// ---- 3. offline fetch router
// Scope the ID at decoded-message dispatch, not at stdin chunk boundaries.
// One chunk can carry several overlapping requests (including two writers).
const request = new AsyncLocalStorage<string | number>();
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const start = StdioServerTransport.prototype.start;
StdioServerTransport.prototype.start = async function () {
  const receive = this.onmessage;
  if (!receive) throw new Error("Missing MCP transport message handler");
  this.onmessage = message => {
    if ("id" in message && "method" in message) request.run(message.id, () => receive(message));
    else receive(message);
  };
  await start.call(this);
};
let operation = 0;
const { fakeRikResponse } = await import("../../src/__fixtures__/fake-rik-transport.js");
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== DEMO_ORIGIN || !url.pathname.startsWith("/v1/")) {
    logEvent({ kind: "external_blocked", url: `${url.origin}${url.pathname}` });
    throw new TypeError("fetch failed (gear-pilot: offline, external host refused)");
  }
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  const publicValue = (headers.get("X-AUTH-KEY") ?? "").split(":")[0];
  const company = companies.find(row => row.publicValue === publicValue);
  const path = url.pathname.slice("/v1".length);
  const params = Object.fromEntries(url.searchParams.entries());
  const body = typeof init?.body === "string" && init.body.length > 0 ? (() => { try { return JSON.parse(init.body as string); } catch { return init.body; } })() : undefined;
  const write = method !== "GET";
  const binding = { request_id: request.getStore() ?? null, operation_id: ++operation, company: company?.name ?? null };
  logEvent({ kind: "backend_attempt", method, path, params, ...binding, write, ...(write ? { body } : {}) });
  try {
    return await fakeRikResponse(company?.ledger, method, path, params, body, event => logEvent({ ...event, ...binding }));
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) {
      logEvent({ kind: "fixture_error", method, path, ...binding, error: String(error) });
    }
    throw error;
  } finally {
    if (write && company) snapshot("state-final.json");
  }
}) as typeof fetch;

// ---- 2. trusted setup
const fixtures = await import("./fixtures.js");
ledgerState = fixtures.ledgerState;
const built = await fixtures.buildCase(spec.case, dirs.work, dirs.setup);
companies = built.companies;
for (const { ledger } of companies) ledger.faults.push(...structuredClone(spec.faults ?? []));
process.env.EARVELDAJA_ALLOWED_PATHS = dirs.work;
for (const [key, value] of Object.entries(built.env ?? {})) {
  if (/API_KEY|PASSWORD|PUBLIC_VALUE|CONFIG_DIR|RULES_|ALLOWED_PATHS|SERVER$|PROFILE/.test(key)) throw new Error(`case env may not set ${key}`);
  process.env[key] = value;
}
const [primary, ...others] = companies;
writeFileSync(join(dirs.config, ".env"), [
  "EARVELDAJA_SERVER=demo", "EARVELDAJA_API_KEY_ID=pilot-key-a", `EARVELDAJA_API_PUBLIC_VALUE=${primary!.publicValue}`, "EARVELDAJA_API_PASSWORD=pilot-password-a",
  ...others.flatMap((company, index) => [
    `EARVELDAJA_CONNECTION_${index + 1}_SERVER=demo`, `EARVELDAJA_CONNECTION_${index + 1}_API_KEY_ID=pilot-key-${index + 1}`,
    `EARVELDAJA_CONNECTION_${index + 1}_API_PUBLIC_VALUE=${company.publicValue}`, `EARVELDAJA_CONNECTION_${index + 1}_API_PASSWORD=pilot-password-${index + 1}`,
  ]),
].join("\n") + "\n", { mode: 0o600 });
snapshot("state-initial.json");
snapshot("state-final.json");
writeFileSync(join(trial, "keys.json"), JSON.stringify(built.keys));
logEvent({ kind: "setup_done", case: spec.case, profile: process.env.EARVELDAJA_PROFILE, companies: companies.map(row => row.name), keys: built.keys });

// ---- 5. variant (outgoing stream only)
interface Replacement { from: string; to: string }
interface Variant { name?: string; tools?: Record<string, { replace: Replacement[] }>; instructions?: { replace: Replacement[] } }
const variant: Variant | null = spec.variant ? JSON.parse(readFileSync(spec.variant, "utf8")) as Variant : null;
const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function replaceExactlyOnce(text: string, replacements: Replacement[], where: string): string {
  let out = text;
  for (const { from, to } of replacements) {
    const count = out.split(from).length - 1;
    if (count !== 1) {
      logEvent({ kind: "variant_error", where, from, count });
      process.stderr.write(`gear-pilot: variant replacement in ${where} matched ${count} times\n`);
      process.exit(3);
    }
    out = out.replace(from, () => to);
  }
  return out;
}

function rewrite(message: Record<string, unknown>): Record<string, unknown> {
  const result = message.result as Record<string, unknown> | undefined;
  if (!result) return message;
  if (Array.isArray(result.tools)) {
    const changed: Array<Record<string, string>> = [];
    for (const tool of result.tools as Array<{ name: string; description?: string }>) {
      const before = tool.description ?? "";
      const override = variant?.tools?.[tool.name];
      if (override) tool.description = replaceExactlyOnce(before, override.replace, `tool ${tool.name}`);
      changed.push({ name: tool.name, before: sha(before), after: sha(tool.description ?? "") });
    }
    for (const name of Object.keys(variant?.tools ?? {})) {
      if (!(result.tools as Array<{ name: string }>).some(tool => tool.name === name)) {
        logEvent({ kind: "variant_error", where: `tool ${name}`, reason: "tool not advertised" });
        process.exit(3);
      }
    }
    logEvent({ kind: "tools_list", variant: variant?.name ?? null, count: (result.tools as unknown[]).length, hashes: changed });
  }
  if (typeof result.instructions === "string") {
    const before = result.instructions;
    if (variant?.instructions) result.instructions = replaceExactlyOnce(before, variant.instructions.replace, "instructions");
    logEvent({ kind: "instructions", before: sha(before), after: sha(result.instructions as string) });
  }
  return message;
}

// ---- 4. MCP traffic taps
let inBuffer = "";
process.stdin.on("data", (chunk: Buffer) => {
  inBuffer += chunk.toString("utf8");
  let index: number;
  while ((index = inBuffer.indexOf("\n")) >= 0) {
    const line = inBuffer.slice(0, index).trim();
    inBuffer = inBuffer.slice(index + 1);
    if (!line) continue;
    try { logEvent({ kind: "mcp_in", msg: JSON.parse(line) }); } catch { logEvent({ kind: "mcp_in_raw", line: line.slice(0, 2000) }); }
  }
});

const stdoutWrite = process.stdout.write.bind(process.stdout);
let outBuffer = "";
process.stdout.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
  outBuffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  let out = "";
  let index: number;
  while ((index = outBuffer.indexOf("\n")) >= 0) {
    const line = outBuffer.slice(0, index);
    outBuffer = outBuffer.slice(index + 1);
    let text = line;
    try {
      const message = rewrite(JSON.parse(line) as Record<string, unknown>);
      text = JSON.stringify(message);
      logEvent({ kind: "mcp_out", msg: message });
    } catch {
      logEvent({ kind: "mcp_out_raw", line: line.slice(0, 2000) });
    }
    out += text + "\n";
  }
  const done = typeof encoding === "function" ? encoding : callback;
  if (out.length === 0) { if (typeof done === "function") (done as () => void)(); return true; }
  return stdoutWrite(out, done as never);
}) as typeof process.stdout.write;

// ---- the shipped server
await import(pathToFileURL(join(repoRoot, "dist/index.js")).href);
