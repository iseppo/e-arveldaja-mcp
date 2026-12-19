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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FakeRikLedger } from "../../src/__fixtures__/fake-rik-ledger.js";
import type { CompanySpec } from "./fixtures.js";

const trial: string = process.env.GEAR_PILOT_TRIAL ?? "";
if (!trial) throw new Error("GEAR_PILOT_TRIAL is not set");
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const spec = JSON.parse(readFileSync(join(trial, "trial.json"), "utf8")) as { case: string; variant: string | null; profile?: string };
const dirs = {
  home: join(trial, "server-home"), config: join(trial, "server-config"), rules: join(trial, "server-rules"),
  cwd: join(trial, "server-cwd"), work: join(trial, "work"), setup: join(trial, "setup"),
};
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
const eventsFile = join(trial, "events.jsonl");
let seq = 0;
const logEvent = (event: Record<string, unknown>) => appendFileSync(eventsFile, JSON.stringify({ seq: ++seq, t: Date.now(), ...event }) + "\n");

// ---- 1. disposable environment (before any server module is loaded)
for (const key of Object.keys(process.env)) {
  if (key.startsWith("EARVELDAJA_") || key.startsWith("ANTHROPIC_") || key.startsWith("LHV_") || key.startsWith("WISE_")) delete process.env[key];
}
Object.assign(process.env, {
  HOME: dirs.home, XDG_CONFIG_HOME: join(dirs.home, ".config"), XDG_DATA_HOME: join(dirs.home, ".local/share"), XDG_STATE_HOME: join(dirs.home, ".local/state"),
  EARVELDAJA_CONFIG_DIR: dirs.config, EARVELDAJA_RULES_DIR: join(dirs.rules, "accounting-rules"),
  EARVELDAJA_ALLOWED_PATHS: `${dirs.work}:${dirs.setup}`, EARVELDAJA_SERVER: "demo", EARVELDAJA_PROFILE: spec.profile ?? "guided",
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
  logEvent({ kind: "backend_attempt", method, path, params, company: company?.name ?? null, write, ...(write ? { body } : {}) });
  const reply = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  if (!company) { logEvent({ kind: "backend_outcome", status: 401, path }); return reply(401, { code: 401, messages: ["unknown key"] }); }
  const client = company.ledger.client;
  try {
    let result: unknown;
    if (method === "GET") result = await client.get(path, params);
    else if (method === "POST") result = await client.post(path, body);
    else if (method === "PATCH") result = await client.patch(path, body);
    else if (method === "DELETE") result = await client.delete(path);
    else if (method === "PUT" && typeof (client as { put?: unknown }).put === "function") result = await (client as unknown as { put: (p: string, b: unknown) => Promise<unknown> }).put(path, body ?? init?.body);
    else throw new Error(`fake RIK: unsupported method ${method} ${path}`);
    logEvent({ kind: "backend_outcome", method, path, status: 200, applied: write });
    if (write) snapshot("state-final.json");
    return reply(200, result ?? { code: 200, messages: [] });
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") {
      const detail = String((error as { upstream_detail?: unknown }).upstream_detail ?? (error as Error).message);
      logEvent({ kind: "backend_outcome", method, path, status, applied: false, detail });
      if (write) snapshot("state-final.json");
      return reply(status, { code: status, messages: [detail] });
    }
    logEvent({ kind: "backend_unhandled", method, path, error: (error as Error).message });
    return reply(404, { code: 404, messages: ["gear-pilot fake: endpoint not modelled"] });
  }
}) as typeof fetch;

// ---- 2. trusted setup
const fixtures = await import("./fixtures.js");
ledgerState = fixtures.ledgerState;
const built = await fixtures.buildCase(spec.case, dirs.work, dirs.setup);
companies = built.companies;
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
