#!/usr/bin/env tsx
/**
 * Bank replay runner (root-cause PLAN §3.2). Local gate, never CI.
 *
 *     EARVELDAJA_REPLAY_CORPUS=<abs path> npx tsx scripts/replay/run.ts [--company oy] [--all-dates] [--rows] [--write] [--descriptions]
 *
 * Corpus in use (2026-12-15): <main checkout>/.omc/research/replay-snapshots/
 * with one entry per company and capture date, <company>/<YYYY-MM-DD>/ (layout
 * in corpus.ts). PLAN §3.2 suggested .omc/corpus/bank-replay/; any path works
 * through EARVELDAJA_REPLAY_CORPUS.
 *
 * For each corpus entry (newest date per company) it starts the production
 * server in-process with synthetic credentials, serves every GET from the
 * snapshot (`SnapshotHttpClient`, which throws on any other method), fixes the
 * clock at each case's capture time and runs each case's dry run. It prints:
 *  (a) per case the decision counts recorded in the live test, at capture and
 *      now, and whether the replay differs from expected/ (capture time) and
 *      from the recorded evidence;
 *  (b) holds by code with the labels.json verdict counts;
 *  (c) the number of stored transaction descriptions (for the marker codec
 *      tests), and every one of them with --descriptions.
 * By default it prints codes and counts only and writes nothing to the corpus.
 * --rows adds row keys, label notes, miss paths and error text (real data:
 * keep that output local). --write saves <case>.replay.json and
 * descriptions.json into the entry.
 * Exit code 1 when a replay differs from expected/ or a non-GET to the RIK API
 * was attempted. Without a corpus it prints "corpus not present, skipped".
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNormalisedTools, diffDecisions, holdsByCode, normalizeDecisions, type Decisions } from "./decisions.js";
import { corpusEntries, corpusRoot, readJson, resolveArgs, snapshotDescriptions, writePrivateJson, type CaptureMeta, type CasesFile, type Label, type ReplayCase } from "./corpus.js";
import { installFixedClock, SnapshotHttpClient, type Snapshot } from "./snapshot-client.js";
import { prepareEnvironment, removeWorkDir, seedRulesFiles, startSession, type LocalStateSeed, type ReplaySession } from "./session.js";

const SYNTHETIC_CONFIG = { apiKeyId: "replay-key", apiPublicValue: "replay-public", apiPassword: "replay-secret", baseUrl: "https://rmp-api.rik.ee/v1" };
const RIK_HOST = new URL(SYNTHETIC_CONFIG.baseUrl).host;

interface Options {
  rows: boolean;
  write: boolean;
  descriptions: boolean;
}

/** Error code when it is a plain code; prose (which can quote real data) only with --rows. */
function errorLabel(error: string, rows: boolean): string {
  return /^[a-z0-9_]+$/.test(error) || rows ? error : "(text with --rows)";
}

function fmt(d: Decisions | null, rows: boolean): string {
  if (d === null) return "–";
  return d.error ? `error ${errorLabel(d.error, rows)}` : `${d.counts.create}/${d.counts.skip}/${d.counts.hold}`;
}

function codes(d: Decisions): string {
  const entries = [...holdsByCode(d)].map(([code, count]) => `${code}×${count}`);
  return entries.length ? entries.join(", ") : "none";
}

/** Error type plus, when it names a URL, the path only. */
export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return "Error";
  const url = (error as { url?: unknown }).url;
  if (typeof url === "string") {
    try { return `${error.name} ${new URL(url).pathname}`; } catch { /* not a URL */ }
  }
  return error.name;
}

function labelFor(labels: Label[], caseId: string, code: string, row: string): Label | undefined {
  return labels.find(label => label.case === caseId && label.code === code && (label.row === undefined || label.row === row));
}

async function recordedDecisions(replayCase: ReplayCase): Promise<Decisions | null> {
  const recorded = replayCase.recorded;
  if (!recorded) return null;
  if (recorded.counts) return { counts: recorded.counts, creates: [], skips: [], holds: [] };
  if (!recorded.file || !existsSync(recorded.file)) return null;
  const { desandboxAllStrings } = await import("../../src/external-text-renderer.js");
  const saved = desandboxAllStrings(readJson<{ isError?: boolean; result: unknown }>(recorded.file));
  const mode = typeof replayCase.args.mode === "string" ? replayCase.args.mode : undefined;
  return normalizeDecisions(replayCase.tool, mode, saved.isError === true, saved.result);
}

async function runEntry(entry: string, options: Options): Promise<number> {
  const cases = readJson<CasesFile>(join(entry, "cases.json"));
  assertNormalisedTools(cases.cases);
  const meta = readJson<CaptureMeta>(join(entry, "meta.json"));
  const snapshot = readJson<Snapshot>(join(entry, "snapshot.json"));
  const labels = existsSync(join(entry, "labels.json")) ? readJson<Label[]>(join(entry, "labels.json")) : [];
  const inputsDir = join(entry, "inputs");
  const name = `${basename(dirname(entry))}/${basename(entry)}`;

  // Local state captured with --state: the same files, and the synthetic credential mapped to the same company.
  let seed: LocalStateSeed | undefined;
  if (existsSync(join(entry, "state", "identity.json"))) {
    const { buildConnectionFingerprint } = await import("../../src/connection-fingerprint.js");
    const mapping = readJson<Record<string, Record<string, unknown>>>(join(entry, "state", "identity.json"));
    const [first] = Object.values(mapping);
    if (!first) throw new Error("state/identity.json has no company entry.");
    seed = {
      rulesFiles: seedRulesFiles(join(entry, "state", "rules")),
      mapping: { ...mapping, [buildConnectionFingerprint(SYNTHETIC_CONFIG)]: first },
    };
  }
  const workDir = prepareEnvironment([inputsDir], seed);
  const client = new SnapshotHttpClient(snapshot);
  globalThis.fetch = client.fetch;
  let restoreClock: (() => void) | null = null;
  let session: ReplaySession | null = null;
  let failures = 0;
  const holdRows: string[] = [];
  const table = ["| case | tool | recorded c/s/h | capture c/s/h | replay c/s/h | replay vs capture | replay vs recorded | hold codes (replay) |", "|---|---|---|---|---|---|---|---|"];
  const details: string[] = [];
  try {
    restoreClock = installFixedClock(meta.captured_at);
    session = await startSession(SYNTHETIC_CONFIG);
    for (const replayCase of cases.cases) {
      restoreClock();
      restoreClock = installFixedClock(meta.case_clocks[replayCase.id] ?? meta.captured_at);
      const result = await session.call(replayCase.tool, resolveArgs(replayCase.args, inputsDir));
      const mode = typeof replayCase.args.mode === "string" ? replayCase.args.mode : undefined;
      const replay = normalizeDecisions(replayCase.tool, mode, result.isError, result.payload);
      if (options.write) writePrivateJson(join(entry, "expected", `${replayCase.id}.replay.json`), replay);
      const expectedPath = join(entry, "expected", `${replayCase.id}.json`);
      const expected = existsSync(expectedPath) ? readJson<Decisions>(expectedPath) : null;
      const recorded = await recordedDecisions(replayCase);
      const vsExpected = expected ? diffDecisions(expected, replay) : ["no expected/"];
      // Counts-only evidence (inbox summaries) is compared on the counts alone.
      const vsRecorded = recorded === null ? null
        : replayCase.recorded?.counts ? diffDecisions(recorded, { ...replay, creates: [], skips: [], holds: [] }) : diffDecisions(recorded, replay);
      const recordedKind = replayCase.recorded?.counts ? " (counts)" : recorded ? " (rows)" : "";
      if (vsExpected.length) failures++;
      table.push(`| ${replayCase.id} | ${replayCase.tool}${mode ? ` ${mode}` : ""} | ${fmt(recorded, options.rows)} | ${fmt(expected, options.rows)} | ${fmt(replay, options.rows)} | ` +
        `${vsExpected.length ? `**${vsExpected.length} diff**` : "identical"} | ${vsRecorded === null ? "–" : vsRecorded.length ? `**${vsRecorded.length} diff**` : "identical"}${recordedKind} | ${codes(replay)} |`);
      if (options.rows && vsExpected.length) details.push(`${replayCase.id} vs capture:\n  ${vsExpected.join("\n  ")}`);
      if (options.rows && vsRecorded?.length) details.push(`${replayCase.id} vs recorded (${replayCase.recorded?.source ?? ""}):\n  ${vsRecorded.join("\n  ")}`);
      const verdicts = new Map<string, Map<string, number>>();
      for (const hold of replay.holds) {
        const label = labelFor(labels, replayCase.id, hold.code, hold.row);
        const verdict = label?.verdict ?? "unknown";
        const byVerdict = verdicts.get(hold.code) ?? new Map<string, number>();
        byVerdict.set(verdict, (byVerdict.get(verdict) ?? 0) + 1);
        verdicts.set(hold.code, byVerdict);
        if (options.rows) holdRows.push(`| ${replayCase.id} | ${hold.code} | ${hold.row} | ${verdict} | ${label?.note ?? ""} |`);
      }
      if (!options.rows) {
        for (const [code, byVerdict] of verdicts) {
          holdRows.push(`| ${replayCase.id} | ${code} | ${[...byVerdict].map(([verdict, count]) => `${verdict} ${count}`).join(", ")} |`);
        }
      }
    }
  } finally {
    restoreClock?.();
    await session?.close();
    removeWorkDir(workDir);
  }

  const counts = cases.cases.reduce((sum, item) => sum + (item.recorded?.counts ? 1 : 0), 0);
  console.log(`\n## ${name} (captured ${meta.captured_at}; local state: ${seed ? `${seed.rulesFiles.length} seeded file(s)` : "empty"}; ` +
    `${cases.cases.length} cases, ${counts} recorded as counts only)\n`);
  console.log(table.join("\n"));
  if (details.length) console.log(`\n### Differences\n\n${details.join("\n")}`);
  const holdHeader = options.rows ? "| case | code | row | verdict | note |\n|---|---|---|---|---|" : "| case | code | verdicts |\n|---|---|---|";
  console.log(`\n### Holds by code\n\n${holdHeader}\n${holdRows.join("\n") || "| – | – | – |"}`);
  const missPaths = [...new Set(client.misses.map(url => new URL(url).pathname))];
  const refusedHosts = [...new Set(client.refused.map(line => new URL(line.slice(line.indexOf(" ") + 1)).host))];
  console.log(`\nSnapshot: ${client.served.size}/${Object.keys(snapshot.responses).length} entries served; ${client.misses.length} GET miss(es)` +
    `${options.rows && missPaths.length ? ` (${missPaths.join(", ")})` : ""}; ` +
    `non-GET attempts refused: ${client.refused.length}${refusedHosts.length ? ` (hosts: ${refusedHosts.join(", ")})` : ""}.`);
  const descriptions = snapshotDescriptions(snapshot);
  if (options.write) writePrivateJson(join(entry, "descriptions.json"), descriptions);
  console.log(`Stored transaction descriptions: ${descriptions.length}${options.write ? " (written to descriptions.json)" : ""}.`);
  if (options.descriptions) for (const row of descriptions) console.log(JSON.stringify(row));
  // A refused non-GET to the RIK API means a dry run tried to write: always a failure.
  // The server's own company-identity lookup (EMTA POST) is refused too; it is not a booking write.
  const writes = client.refused.filter(line => new URL(line.slice(line.indexOf(" ") + 1)).host === RIK_HOST);
  return failures > 0 || writes.length > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const options: Options = { rows: argv.includes("--rows"), write: argv.includes("--write"), descriptions: argv.includes("--descriptions") };
  const one = argv.indexOf("--one");
  if (one >= 0) {
    process.exitCode = await runEntry(argv[one + 1]!, options);
    return;
  }
  const root = corpusRoot(argv);
  if (!root) {
    console.log("corpus not present, skipped");
    return;
  }
  const companyFlag = argv.indexOf("--company");
  const entries = corpusEntries(root, companyFlag >= 0 ? argv[companyFlag + 1] : undefined, argv.includes("--all-dates"));
  if (entries.length === 0) {
    console.log("corpus not present, skipped");
    return;
  }
  let status = 0;
  const flags = (["rows", "write", "descriptions"] as const).filter(flag => options[flag]).map(flag => `--${flag}`);
  // One process per entry: API caches are process-wide and keyed by connection index.
  for (const entry of entries) {
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--one", entry, ...flags], { stdio: "inherit" });
    if (child.status !== 0) status = 1;
  }
  process.exitCode = status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(process.argv.includes("--rows") && error instanceof Error ? error.message : safeError(error));
    process.exit(1);
  });
}
