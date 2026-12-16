#!/usr/bin/env tsx
/**
 * Read-only capture of one replay corpus entry (root-cause PLAN §3.2).
 *
 *     npx tsx scripts/replay/capture.ts --entry <corpus>/<company>/<YYYY-MM-DD> --cred <dir with .env or apikey.txt>
 *
 * The entry must already hold cases.json and sources.json. The script copies
 * the source files into inputs/, runs every case's dry run in-process against
 * the live API and records each GET answer into snapshot.json. Every non-GET
 * request (to RIK or anywhere else) is refused before it is sent; the first
 * 401 stops the capture. Each case's raw answer goes to captured/ and its
 * normalised decisions to expected/. Cases must be explicit dry runs, and the
 * corpus root and every output path are validated (corpus.ts) before the
 * first file is copied.
 * Credentials are read from --cred only and never written or printed.
 *
 * Optional `--state <company store dir>`: the local state the live test ran
 * with. Its *.json state files (not migration.json) are copied to
 * state/rules/, and the company's entries of the identity mapping
 * (`--identity <company-identity.json>`, default the real global config file,
 * read only) to state/identity.json (fingerprint → entry). Capture and replay then run with that
 * state instead of an empty store.
 */
import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../../src/config.js";
import { assertDryRunCases, assertNormalisedTools, normalizeDecisions } from "./decisions.js";
import { routeFor, validateRoute } from "./routes.js";
import { assertCaseIds, assertPlainName, assertWritableOutputs, entryRoot, readJson, resolveArgs, writePrivateJson, type CaptureMeta, type CasesFile } from "./corpus.js";
import { GetOnlyRecordingFetch, type Snapshot } from "./snapshot-client.js";
import { prepareEnvironment, removeWorkDir, seedRulesFiles, startSession, type LocalStateSeed, type ReplaySession } from "./session.js";

const LIVE_BASE_URL = "https://rmp-api.rik.ee/v1";

function optionalArg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? resolve(argv[index + 1]!) : undefined;
}

function argValue(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing ${name}. Usage: capture.ts --entry <corpus>/<company>/<date> --cred <dir>`);
  return resolve(value);
}

function parseEnv(text: string): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[2]!.replace(/^(['"])(.*)\1$/, "$2");
    values.set(match[1]!, [...(values.get(match[1]!) ?? []), value]);
  }
  return values;
}

/** Exactly one live connection from the credential folder, or a refusal. */
function loadCredential(credDir: string): Config {
  const envPath = join(credDir, ".env");
  if (existsSync(envPath)) {
    const env = parseEnv(readFileSync(envPath, "utf8"));
    const server = env.get("EARVELDAJA_SERVER") ?? ["live"];
    if (server.length !== 1 || server[0] !== "live") throw new Error("The credential .env must name exactly one server, live.");
    const pick = (key: string) => {
      const found = env.get(key) ?? [];
      if (found.length !== 1 || !found[0]) throw new Error(`The credential .env must hold exactly one ${key}.`);
      return found[0];
    };
    if (env.has("EARVELDAJA_API_KEY_ID")) {
      if ([...env.keys()].some(key => key.startsWith("EARVELDAJA_CONNECTION_"))) throw new Error("The credential .env names further connections; use a single-company .env.");
      return { apiKeyId: pick("EARVELDAJA_API_KEY_ID"), apiPublicValue: pick("EARVELDAJA_API_PUBLIC_VALUE"), apiPassword: pick("EARVELDAJA_API_PASSWORD"), baseUrl: LIVE_BASE_URL };
    }
  }
  const keyFile = join(credDir, "apikey.txt");
  if (!existsSync(keyFile)) throw new Error("No credentials in --cred (.env or apikey.txt).");
  const text = readFileSync(keyFile, "utf8");
  const field = (label: string) => {
    const match = new RegExp(`^${label}:\\s*(.+?)\\s*$`, "m").exec(text);
    if (!match) throw new Error(`apikey.txt has no '${label}'.`);
    return match[1]!;
  };
  return { apiKeyId: field("ApiKey ID"), apiPublicValue: field("ApiKey public value"), apiPassword: field("Password"), baseUrl: LIVE_BASE_URL };
}

function copyInputs(sources: Record<string, string>, inputsDir: string): void {
  mkdirSync(inputsDir, { recursive: true, mode: 0o700 });
  for (const [name, source] of Object.entries(sources)) {
    const target = join(inputsDir, name);
    copyFileSync(source, target);
    chmodSync(target, 0o600);
    const stat = statSync(source);
    utimesSync(target, stat.atime, stat.mtime);
  }
}

function stateFileNames(storeDir: string): string[] {
  return readdirSync(storeDir).filter(name => name.endsWith(".json") && name !== "migration.json");
}

/** Copies the state files and the company's identity entry into <entry>/state. */
async function captureState(entry: string, config: Config, storeDir: string, identityFile: string): Promise<LocalStateSeed> {
  const rulesDir = join(entry, "state", "rules");
  mkdirSync(rulesDir, { recursive: true, mode: 0o700 });
  for (const name of stateFileNames(storeDir)) {
    copyFileSync(join(storeDir, name), join(rulesDir, name));
    chmodSync(join(rulesDir, name), 0o600);
  }
  const { buildConnectionFingerprint } = await import("../../src/connection-fingerprint.js");
  const fingerprint = buildConnectionFingerprint(config);
  const mapping = readJson<{ entries?: Record<string, Record<string, unknown>> }>(identityFile).entries ?? {};
  const own = mapping[fingerprint];
  if (!own) throw new Error("The identity mapping has no entry for this credential; capture without --state or map the company first.");
  // Every key of the same company: records stamped by an earlier key stay readable.
  const company = Object.fromEntries(Object.entries(mapping)
    .filter(([, entry]) => entry.server === own.server && entry.registry_code === own.registry_code));
  writePrivateJson(join(entry, "state", "identity.json"), company);
  return { rulesFiles: seedRulesFiles(rulesDir), mapping: company };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const entry = argValue(argv, "--entry");
  const config = loadCredential(argValue(argv, "--cred"));
  const cases = readJson<CasesFile>(join(entry, "cases.json"));
  assertNormalisedTools(cases.cases);
  assertDryRunCases(cases.cases);
  assertCaseIds(cases.cases);
  const inputsDir = join(entry, "inputs");
  const sources = readJson<Record<string, string>>(join(entry, "sources.json"));
  for (const name of Object.keys(sources)) assertPlainName("input name", name);
  const storeDir = optionalArg(argv, "--state");
  const stateNames = storeDir ? stateFileNames(storeDir) : [];
  for (const name of stateNames) assertPlainName("state file name", name);
  // Every output is checked before the first copy or API call.
  assertWritableOutputs(entryRoot(entry), [
    ...Object.keys(sources).map(name => join(inputsDir, name)),
    ...cases.cases.flatMap(item => [join(entry, "expected", `${item.id}.json`), join(entry, "captured", `${item.id}.json`)]),
    ...stateNames.map(name => join(entry, "state", "rules", name)),
    ...(storeDir ? [join(entry, "state", "identity.json")] : []),
    join(entry, "snapshot.json"),
    join(entry, "meta.json"),
  ]);
  copyInputs(sources, inputsDir);
  mkdirSync(join(entry, "expected"), { recursive: true, mode: 0o700 });
  mkdirSync(join(entry, "captured"), { recursive: true, mode: 0o700 });

  const identityFile = optionalArg(argv, "--identity") ?? join(homedir(), ".config", "e-arveldaja-mcp", "company-identity.json");
  const seed = storeDir ? await captureState(entry, config, storeDir, identityFile) : undefined;
  const workDir = prepareEnvironment([inputsDir], seed);
  const recorder = new GetOnlyRecordingFetch(globalThis.fetch.bind(globalThis));
  globalThis.fetch = recorder.fetch;
  const capturedAt = new Date().toISOString();
  const caseClocks: Record<string, string> = {};
  let session: ReplaySession | null = null;
  try {
    session = await startSession(config);
    for (const replayCase of cases.cases) {
      caseClocks[replayCase.id] = new Date().toISOString();
      const result = await session.call(replayCase.tool, resolveArgs(replayCase.args, inputsDir));
      if (recorder.stopped) throw new Error(`HTTP 401 during case ${replayCase.id}: capture stopped.`);
      writePrivateJson(join(entry, "captured", `${replayCase.id}.json`), result);
      // Validated against the case's route before it is read (assertDryRunCases guarantees a route).
      const route = routeFor(replayCase.tool, replayCase.args)!;
      const valid = result.isError ? null : validateRoute(route, result.payload);
      if (valid && !valid.ok) {
        console.log(`${replayCase.id}: answer fails its route schema (${valid.problems.length} problem(s)); run.ts will fail this case`);
        continue;
      }
      const decisions = normalizeDecisions(route, result.isError, valid ? valid.payload : result.payload);
      writePrivateJson(join(entry, "expected", `${replayCase.id}.json`), decisions);
      console.log(`${replayCase.id}: create ${decisions.counts.create}, skip ${decisions.counts.skip}, hold ${decisions.counts.hold}${decisions.error ? `, error ${decisions.error}` : ""}`);
    }
    // Whole-ledger reads for the corpus (descriptions for the marker codec tests).
    const [{ HttpClient }, { TransactionsApi }, { JournalsApi }, { ReferenceDataApi }] = await Promise.all([
      import("../../src/http-client.js"),
      import("../../src/api/transactions.api.js"),
      import("../../src/api/journals.api.js"),
      import("../../src/api/readonly.api.js"),
    ]);
    const http = new HttpClient(config, "replay-capture:corpus");
    await new TransactionsApi(http).listAll();
    await new JournalsApi(http).listAll();
    const reference = new ReferenceDataApi(http);
    await reference.getAccounts();
    await reference.getAccountDimensions();
    await reference.getBankAccounts();
    if (recorder.stopped) throw new Error("HTTP 401 during the corpus reads: capture stopped.");
  } finally {
    await session?.close();
    removeWorkDir(workDir);
  }

  const snapshot: Snapshot = { version: 1, captured_at: capturedAt, responses: recorder.responses };
  writePrivateJson(join(entry, "snapshot.json"), snapshot);
  const meta: CaptureMeta = {
    captured_at: capturedAt,
    finished_at: new Date().toISOString(),
    request_count: recorder.requestCount,
    snapshot_entries: Object.keys(recorder.responses).length,
    refused_before_sending: recorder.refused.map(line => line.replace(/\?.*$/, "")),
    changed_during_capture: [...recorder.changedDuringCapture].map(url => new URL(url).pathname),
    case_clocks: caseClocks,
  };
  writePrivateJson(join(entry, "meta.json"), meta);
  console.log(`GET requests sent: ${meta.request_count}; snapshot entries: ${meta.snapshot_entries}; ` +
    `non-GET refused before sending: ${meta.refused_before_sending.length}; changed during capture: ${meta.changed_during_capture.length}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
