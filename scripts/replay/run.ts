#!/usr/bin/env tsx
/**
 * Bank replay runner (root-cause PLAN §3.2). Local gate, never CI.
 *
 *     EARVELDAJA_REPLAY_CORPUS=<abs path> npx tsx scripts/replay/run.ts [--company oy] [--all-dates] [--descriptions]
 *
 * For each corpus entry (newest date per company) it starts the production
 * server in-process with synthetic credentials, serves every GET from the
 * snapshot (`SnapshotHttpClient`, which throws on any other method), fixes the
 * clock at each case's capture time and runs each case's dry run. It prints:
 *  (a) per case the decision counts recorded in the live test, at capture and
 *      now, and the row-level diff against expected/ (capture time);
 *  (b) holds by code with the labels.json verdicts;
 *  (c) the stored transaction descriptions for the marker codec tests: their
 *      count, and every one with --descriptions (real data: keep it local).
 * Exit code 1 when a replay differs from expected/ or a non-GET was attempted.
 * Without a corpus it prints "corpus not present, skipped" and exits 0.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { diffDecisions, holdsByCode, normalizeDecisions, type Decisions } from "./decisions.js";
import { corpusEntries, corpusRoot, readJson, resolveArgs, snapshotDescriptions, writePrivateJson, type CaptureMeta, type CasesFile, type Label, type ReplayCase } from "./corpus.js";
import { installFixedClock, SnapshotHttpClient, type Snapshot } from "./snapshot-client.js";
import { prepareEnvironment, removeWorkDir, seedRulesFiles, startSession, type LocalStateSeed } from "./session.js";

const SYNTHETIC_CONFIG = { apiKeyId: "replay-key", apiPublicValue: "replay-public", apiPassword: "replay-secret", baseUrl: "https://rmp-api.rik.ee/v1" };

const fmt = (d: Decisions | null) => d === null ? "–" : d.error ? `error ${d.error}` : `${d.counts.create}/${d.counts.skip}/${d.counts.hold}`;

function codes(d: Decisions | null): string {
  if (!d) return "–";
  const entries = [...holdsByCode(d)].map(([code, count]) => `${code}×${count}`);
  return entries.length ? entries.join(", ") : "none";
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

async function runEntry(entry: string, printDescriptions: boolean): Promise<number> {
  const cases = readJson<CasesFile>(join(entry, "cases.json"));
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
  let restoreClock = installFixedClock(meta.captured_at);
  const session = await startSession(SYNTHETIC_CONFIG);
  let failures = 0;
  const holdRows: string[] = [];
  const table = ["| case | tool | recorded c/s/h | capture c/s/h | replay c/s/h | replay vs capture | replay vs recorded | hold codes (replay) |", "|---|---|---|---|---|---|---|---|"];
  const details: string[] = [];
  try {
    for (const replayCase of cases.cases) {
      restoreClock();
      restoreClock = installFixedClock(meta.case_clocks[replayCase.id] ?? meta.captured_at);
      const result = await session.call(replayCase.tool, resolveArgs(replayCase.args, inputsDir));
      const mode = typeof replayCase.args.mode === "string" ? replayCase.args.mode : undefined;
      const replay = normalizeDecisions(replayCase.tool, mode, result.isError, result.payload);
      writePrivateJson(join(entry, "expected", `${replayCase.id}.replay.json`), replay);
      const expectedPath = join(entry, "expected", `${replayCase.id}.json`);
      const expected = existsSync(expectedPath) ? readJson<Decisions>(expectedPath) : null;
      const recorded = await recordedDecisions(replayCase);
      const vsExpected = expected ? diffDecisions(expected, replay) : ["no expected/"];
      // Counts-only evidence (inbox summaries) is compared on the counts alone.
      const vsRecorded = recorded === null ? null
        : replayCase.recorded?.counts ? diffDecisions(recorded, { ...replay, creates: [], skips: [], holds: [] }) : diffDecisions(recorded, replay);
      if (vsExpected.length) failures++;
      table.push(`| ${replayCase.id} | ${replayCase.tool}${mode ? ` ${mode}` : ""} | ${fmt(recorded)} | ${fmt(expected)} | ${fmt(replay)} | ` +
        `${vsExpected.length ? `**${vsExpected.length} diff**` : "identical"} | ${vsRecorded === null ? "–" : vsRecorded.length ? `**${vsRecorded.length} diff**` : "identical"} | ${codes(replay)} |`);
      if (vsExpected.length) details.push(`${replayCase.id} vs capture:\n  ${vsExpected.join("\n  ")}`);
      if (vsRecorded?.length) details.push(`${replayCase.id} vs recorded (${replayCase.recorded?.source ?? replayCase.recorded?.file ?? ""}):\n  ${vsRecorded.join("\n  ")}`);
      for (const hold of replay.holds) {
        const label = labelFor(labels, replayCase.id, hold.code, hold.row);
        holdRows.push(`| ${replayCase.id} | ${hold.code} | ${label?.verdict ?? "unknown"} | ${label?.note ?? ""} |`);
      }
    }
  } finally {
    restoreClock();
    await session.close();
    removeWorkDir(workDir);
  }

  console.log(`\n## ${name} (captured ${meta.captured_at}; local state: ${seed ? `${seed.rulesFiles.length} seeded file(s)` : "empty"})\n`);
  console.log(table.join("\n"));
  if (details.length) console.log(`\n### Differences\n\n${details.join("\n")}`);
  console.log(`\n### Holds by code\n\n| case | code | verdict | note |\n|---|---|---|---|\n${holdRows.join("\n") || "| – | – | – | – |"}`);
  const missPaths = [...new Set(client.misses.map(url => new URL(url).pathname))];
  console.log(`\nSnapshot: ${client.served.size}/${Object.keys(snapshot.responses).length} entries served; ${client.misses.length} GET miss(es)` +
    `${missPaths.length ? ` (${missPaths.slice(0, 10).join(", ")}${missPaths.length > 10 ? ", …" : ""})` : ""}; ` +
    `non-GET attempts refused: ${client.refused.length}${client.refused.length ? ` (${[...new Set(client.refused.map(line => line.replace(/\?.*$/, "")))].join(", ")})` : ""}.`);
  const descriptions = snapshotDescriptions(snapshot);
  writePrivateJson(join(entry, "descriptions.json"), descriptions);
  console.log(`Stored transaction descriptions: ${descriptions.length} (written to descriptions.json).`);
  if (printDescriptions) for (const row of descriptions) console.log(JSON.stringify(row));
  // A refused non-GET means a dry run tried to write: always a failure.
  // The server's own company-identity lookup (EMTA POST) is refused in capture too; it is not a booking write.
  const writes = client.refused.filter(line => line.includes("rmp-api.rik.ee"));
  return failures > 0 || writes.length > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const printDescriptions = argv.includes("--descriptions");
  const one = argv.indexOf("--one");
  if (one >= 0) {
    process.exitCode = await runEntry(argv[one + 1]!, printDescriptions);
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
  // One process per entry: API caches are process-wide and keyed by connection index.
  for (const entry of entries) {
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--one", entry, ...(printDescriptions ? ["--descriptions"] : [])], { stdio: "inherit" });
    if (child.status !== 0) status = 1;
  }
  process.exitCode = status;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
