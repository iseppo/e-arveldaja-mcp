#!/usr/bin/env tsx
/**
 * Bank replay runner (root-cause PLAN §3.2). Local gate, never CI.
 *
 *     EARVELDAJA_REPLAY_CORPUS=<abs path> npx tsx scripts/replay/run.ts [--company oy] [--all-dates] [--rows] [--write] [--descriptions] [--acceptance]
 *
 * Corpus in use (2026-12-15): <main checkout>/.omc/research/replay-snapshots/
 * with one entry per company and capture date, <company>/<YYYY-MM-DD>/ (layout
 * in corpus.ts). PLAN §3.2 suggested .omc/corpus/bank-replay/; any path works
 * through EARVELDAJA_REPLAY_CORPUS, if it is outside git or git-ignored.
 *
 * For each corpus entry (newest date per company) it starts the production
 * server in-process with synthetic credentials, serves every GET from the
 * snapshot (`SnapshotHttpClient`, which throws on any other method), fixes the
 * clock at each case's capture time and runs each case's dry run. It prints:
 *  (a) per case the decision counts recorded in the live test, at capture and
 *      now (decisions.ts, report columns only), and whether the replay differs
 *      from the capture (captured/) and from the recorded evidence, which is
 *      either a saved payload or counts only (an inbox summary). A payload
 *      verdict compares the whole validated answers field by field
 *      (compare.ts; only the reviewed exemptions.ts entries are exempt); by
 *      default a difference prints its paths, with --rows its values;
 *  (b) holds by code with the labels.json verdict counts, and the known open
 *      false_hold labels with their row count (the owner note only with --rows);
 *  (c) the number of stored transaction descriptions (for the marker codec
 *      tests), and every one of them with --descriptions.
 * By default it prints codes and counts only and writes nothing to the corpus.
 * --rows adds row keys, label notes, miss paths and error text (real data:
 * keep that output local). --write saves replay-out/<case>.json and
 * replay-out/descriptions.json into the entry.
 *
 * Exit code 1 when, for any case: a case is not an explicit dry run with a
 * route (routes.ts; CAMT cases also need detail "full"); the replay, the
 * capture or the recorded evidence fails the strict schema of the route the
 * case requests (validated before anything is read; another route's answer,
 * an unknown key or a count that disagrees with its rows fails), or is a tool
 * error (an error is failed
 * evidence, never a match; expected-error behaviour belongs in unit tests, not
 * in replay cases); a saved envelope (capture or recording) holds both or
 * neither of the answer keys `payload` and `result`; a recording resolves to
 * the case's capture (same real path or inode); the replay differs from the
 * capture or from the recorded evidence; a case's `recorded` declares both or
 * neither of file and counts;
 * captured/ or a declared recorded file is missing; a GET missed the
 * snapshot; the capture saw a response change; a non-GET other than the
 * server's own EMTA identity lookup was refused during capture (meta.json) or
 * replay; or a replay hold carries a false_hold label without an owner note.
 * A corpus date with cases.json but no snapshot.json also fails.
 *
 * False-hold policy (owner decision 2026-12-15, docs/review-threat-model.md):
 * a false_hold label WITH an owner note is an accepted, known open item. It is
 * listed (its note with --rows), not failed: the row is held fail-closed, nothing is
 * booked twice. The 8 Seppo AI cross_source_ambiguous rows are such items.
 *
 * --acceptance also requires every case to declare recorded evidence, the
 * pinned case set of scripts/replay/acceptance.json (every pinned case
 * present, no unpinned case, each with exactly its pinned source: a saved
 * payload, or counts only where the pin gives the reason), a
 * non-empty case set for every company in scripts/replay/acceptance.json (or
 * the --company given), and fails when the corpus is absent. Without a corpus
 * and without --acceptance it prints "corpus not present, skipped".
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDryRunCases, assertNormalisedTools, diffCounts, holdsByCode, normalizeDecisions, type Decisions } from "./decisions.js";
import { comparePayloads } from "./compare.js";
import { routeFor, validateRoute, type ReplayRoute } from "./routes.js";
import {
  acceptancePins, acceptanceProblems, assertCaseIds, assertWritableOutputs, corpusEntries, corpusRoot, entriesWithoutSnapshot, entryRoot, readJson,
  requiredCompanies, resolveArgs, sameFile, type AcceptancePins,
  snapshotDescriptions, writePrivateJson,
  type CaptureMeta, type CasesFile, type Label, type ReplayCase,
} from "./corpus.js";
import { installFixedClock, SnapshotHttpClient, type Snapshot } from "./snapshot-client.js";
import { prepareEnvironment, removeWorkDir, seedRulesFiles, startSession, type LocalStateSeed, type ReplaySession } from "./session.js";

const SYNTHETIC_CONFIG = { apiKeyId: "replay-key", apiPublicValue: "replay-public", apiPassword: "replay-secret", baseUrl: "https://rmp-api.rik.ee/v1" };
/** The server's own company-identity lookup (EMTA POST): refused, and not a booking write. */
const IDENTITY_LOOKUP_HOST = "apps.emta.ee";

/** Refused non-GET attempts ("METHOD URL") other than the identity lookup: attempted writes. */
export function refusedWrites(refused: readonly string[]): string[] {
  return refused.filter(line => {
    try { return new URL(line.slice(line.indexOf(" ") + 1)).host !== IDENTITY_LOOKUP_HOST; } catch { return true; }
  });
}

export interface Options {
  rows: boolean;
  write: boolean;
  descriptions: boolean;
  acceptance: boolean;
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

/** The path patterns of comparison lines (indices as []), each with its count: no values. */
export function differingPaths(lines: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const path = line.slice(0, line.indexOf(":")).replace(/\[\d+\]/g, "[]");
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts].map(([path, count]) => `${path} ×${count}`);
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

const modeOf = (replayCase: ReplayCase) => typeof replayCase.args.mode === "string" ? replayCase.args.mode : undefined;

/** The route a case requests; assertDryRunCases has refused every case without one. */
function caseRoute(replayCase: ReplayCase): ReplayRoute {
  const route = routeFor(replayCase.tool, replayCase.args);
  if (!route) throw new Error(`${replayCase.id}: no replay route for ${replayCase.tool}`);
  return route;
}

/** A saved tool answer validated against the case's route, with its normalised decisions. */
export interface SavedAnswer {
  payload: unknown;
  decisions: Decisions;
}

/**
 * A saved tool answer (a capture or a recording) validated against the route
 * the case requests, before anything is read from it, or the reason it
 * cannot be used.
 */
export async function savedAnswer(replayCase: ReplayCase, path: string): Promise<SavedAnswer | string> {
  if (!existsSync(path)) return "missing";
  const { desandboxAllStrings } = await import("../../src/external-text-renderer.js");
  let read: { isError?: boolean; result?: unknown; payload?: unknown };
  try {
    read = readJson(path);
  } catch (error) {
    return `unreadable: ${safeError(error)}`;
  }
  const saved = desandboxAllStrings(read);
  if (saved.isError === true) return "is a tool error result (failed evidence)";
  // Exactly one answer key: with both, one answer would be read and the other never checked.
  const answerKeys = (["payload", "result"] as const).filter(key => key in saved);
  if (answerKeys.length !== 1) {
    return `envelope holds ${answerKeys.length ? "both payload and result" : "neither payload nor result"} (exactly one answer key is required)`;
  }
  const payload = saved[answerKeys[0]!];
  const route = caseRoute(replayCase);
  const valid = validateRoute(route, payload, replayCase.args);
  if (!valid.ok) return `shape: ${valid.problems.join("; ")}`;
  return { payload: valid.payload, decisions: normalizeDecisions(route, false, valid.payload) };
}

/** The evidence sources a case declares (`recorded.file`, `recorded.counts`). */
export function evidenceSources(evidence: ReplayCase["recorded"]): Array<"file" | "counts"> {
  if (evidence === undefined) return [];
  return [...(evidence.file !== undefined ? ["file" as const] : []), ...(evidence.counts !== undefined ? ["counts" as const] : [])];
}

interface CaseOutcome {
  kind: "rows" | "counts" | "none";
  equal: boolean | null;
}

/** Test seam: the session a run replays the cases through (default: the production server in-process). */
export interface RunDependencies {
  startSession: (config: typeof SYNTHETIC_CONFIG) => Promise<ReplaySession>;
  /** The --acceptance pins (default scripts/replay/acceptance.json). */
  pins?: AcceptancePins;
}

export async function runEntry(entry: string, options: Options, deps: RunDependencies = { startSession }): Promise<number> {
  const cases = readJson<CasesFile>(join(entry, "cases.json"));
  assertNormalisedTools(cases.cases);
  assertDryRunCases(cases.cases);
  assertCaseIds(cases.cases);
  const meta = readJson<CaptureMeta>(join(entry, "meta.json"));
  const snapshot = readJson<Snapshot>(join(entry, "snapshot.json"));
  const labels = existsSync(join(entry, "labels.json")) ? readJson<Label[]>(join(entry, "labels.json")) : [];
  const inputsDir = join(entry, "inputs");
  const outDir = join(entry, "replay-out");
  const name = `${basename(dirname(entry))}/${basename(entry)}`;
  if (options.write) {
    assertWritableOutputs(entryRoot(entry), [...cases.cases.map(item => join(outDir, `${item.id}.json`)), join(outDir, "descriptions.json")]);
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
  }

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
  const failures: string[] = [];
  if (options.acceptance && cases.cases.length === 0) failures.push("no cases (acceptance requires a non-empty case set)");
  if (options.acceptance) {
    for (const problem of acceptanceProblems(basename(dirname(entry)), cases.cases, deps.pins ?? acceptancePins())) failures.push(`acceptance: ${problem}`);
  }
  if (cases.company !== basename(dirname(entry))) failures.push(`cases.json names company ${JSON.stringify(cases.company)}, not its directory`);
  const outcomes: CaseOutcome[] = [];
  const holdRows: string[] = [];
  const knownOpen = new Map<string, { label: Label; count: number }>();
  const table = ["| case | tool | recorded c/s/h | capture c/s/h | replay c/s/h | replay vs capture | replay vs recorded | hold codes (replay) |", "|---|---|---|---|---|---|---|---|"];
  const details: string[] = [];
  try {
    restoreClock = installFixedClock(meta.captured_at);
    session = await deps.startSession(SYNTHETIC_CONFIG);
    for (const replayCase of cases.cases) {
      restoreClock();
      restoreClock = installFixedClock(meta.case_clocks[replayCase.id] ?? meta.captured_at);
      const result = await session.call(replayCase.tool, resolveArgs(replayCase.args, inputsDir));
      const mode = modeOf(replayCase);
      const route = caseRoute(replayCase);
      // Validated against the requested route before anything is read from it.
      const valid = result.isError ? null : validateRoute(route, result.payload, replayCase.args);
      if (result.isError) failures.push(`${replayCase.id}: replay answered with a tool error (failed evidence)`);
      else if (valid && !valid.ok) failures.push(`${replayCase.id}: replay payload shape: ${valid.problems.join("; ")}`);
      const replay: Decisions = valid && !valid.ok
        ? { counts: { create: 0, skip: 0, hold: 0 }, creates: [], skips: [], holds: [], error: "replay_payload_invalid" }
        : normalizeDecisions(route, result.isError, valid ? valid.payload : result.payload);
      if (options.write) writePrivateJson(join(outDir, `${replayCase.id}.json`), replay);

      // The verdict compares the whole validated answers (compare.ts); the decisions only feed the report columns and labels.
      const replayPayload = valid?.ok ? valid.payload : null;
      const versus = (saved: unknown): string[] => replayPayload === null ? ["replay answer unusable (error or failed schema)"] : comparePayloads(route, saved, replayPayload);
      const captured = await savedAnswer(replayCase, join(entry, "captured", `${replayCase.id}.json`));
      const capture = typeof captured === "string" ? null : captured.decisions;
      if (typeof captured === "string") failures.push(`${replayCase.id}: capture ${captured}`);
      const vsCapture = typeof captured === "string" ? null : versus(captured.payload);
      if (vsCapture?.length) failures.push(`${replayCase.id}: replay differs from capture (${vsCapture.length})`);

      const evidence = replayCase.recorded;
      let recorded: Decisions | null = null;
      let vsRecorded: string[] | null = null;
      let kind: CaseOutcome["kind"] = "none";
      // Exactly one evidence source; a case that declares both fails, and both are still checked.
      const declared = evidenceSources(evidence);
      if (evidence !== undefined && declared.length !== 1) {
        failures.push(`${replayCase.id}: recorded evidence declares ${declared.length ? "both file and counts" : "neither file nor counts"} (exactly one is required)`);
      }
      const capturePath = join(entry, "captured", `${replayCase.id}.json`);
      if (evidence?.file !== undefined && sameFile(evidence.file, capturePath)) {
        // A recording is an earlier live run: one that is the capture compares the capture with itself.
        kind = "rows";
        failures.push(`${replayCase.id}: recorded evidence resolves to the capture itself (a recording must be a separate earlier live run)`);
      } else if (evidence?.file !== undefined) {
        kind = "rows";
        const saved = await savedAnswer(replayCase, evidence.file);
        if (typeof saved === "string") failures.push(`${replayCase.id}: recorded evidence ${saved}`);
        else { recorded = saved.decisions; vsRecorded = versus(saved.payload); }
        if (vsRecorded?.length) failures.push(`${replayCase.id}: replay differs from recorded rows (${vsRecorded.length})`);
      }
      if (evidence?.counts !== undefined) {
        const counts = evidence.counts;
        if (!(["create", "skip", "hold"] as const).every(field => Number.isSafeInteger(counts[field]) && counts[field] >= 0)) {
          failures.push(`${replayCase.id}: recorded counts are not three non-negative integers`);
        } else {
          const fromCounts: Decisions = { counts, creates: [], skips: [], holds: [] };
          const vsCounts = diffCounts(fromCounts, replay);
          if (vsCounts.length) failures.push(`${replayCase.id}: replay differs from recorded counts (${vsCounts.length})`);
          if (kind === "none") { kind = "counts"; recorded = fromCounts; vsRecorded = vsCounts; }
        }
      }
      if (evidence === undefined && options.acceptance) failures.push(`${replayCase.id}: no recorded evidence (acceptance requires it)`);
      outcomes.push({ kind, equal: vsRecorded === null ? null : vsRecorded.length === 0 });

      table.push(`| ${replayCase.id} | ${replayCase.tool}${mode ? ` ${mode}` : ""} | ${fmt(recorded, options.rows)} | ${fmt(capture, options.rows)} | ${fmt(replay, options.rows)} | ` +
        `${vsCapture === null ? "**no capture**" : vsCapture.length ? `**${vsCapture.length} diff**` : "identical"} | ` +
        `${vsRecorded === null ? (kind === "none" ? "–" : "**missing**") : vsRecorded.length ? `**${vsRecorded.length} diff**` : "identical"}${kind === "none" ? "" : ` (${kind})`} | ${codes(replay)} |`);
      // Values only with --rows; by default the differing paths (no data) and how often each differs.
      const describe = (lines: string[]) => options.rows ? lines : differingPaths(lines);
      if (vsCapture?.length) details.push(`${replayCase.id} vs capture:\n  ${describe(vsCapture).join("\n  ")}`);
      if (vsRecorded?.length) details.push(`${replayCase.id} vs recorded${options.rows ? ` (${evidence?.source ?? ""})` : ""}:\n  ${describe(vsRecorded).join("\n  ")}`);

      const verdicts = new Map<string, Map<string, number>>();
      for (const hold of replay.holds) {
        const label = labelFor(labels, replayCase.id, hold.code, hold.row);
        const verdict = label?.verdict ?? "unknown";
        if (label?.verdict === "false_hold") {
          if (label.note.trim()) {
            const key = `${replayCase.id}\u0000${hold.code}\u0000${label.note}`;
            const open = knownOpen.get(key) ?? { label, count: 0 };
            open.count++;
            knownOpen.set(key, open);
          } else {
            failures.push(`${replayCase.id}: false_hold ${hold.code} without an owner note (unresolved)`);
          }
        }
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

  const countsOnly = outcomes.filter(item => item.kind === "counts");
  const rowEvidence = outcomes.filter(item => item.kind === "rows");
  console.log(`\n## ${name} (captured ${meta.captured_at}; local state: ${seed ? `${seed.rulesFiles.length} seeded file(s)` : "empty"}; ` +
    `${cases.cases.length} cases: ${rowEvidence.length} recorded as rows, ${countsOnly.length} as counts only, ${outcomes.length - rowEvidence.length - countsOnly.length} without recorded evidence)\n`);
  console.log(table.join("\n"));
  if (details.length) console.log(`\n### Differences\n\n${details.join("\n")}`);
  const holdHeader = options.rows ? "| case | code | row | verdict | note |\n|---|---|---|---|---|" : "| case | code | verdicts |\n|---|---|---|";
  console.log(`\n### Holds by code\n\n${holdHeader}\n${holdRows.join("\n") || "| – | – | – |"}`);
  if (knownOpen.size) {
    console.log("\n### Known open labels (false_hold with an owner note, from labels.json; listed, not failed)\n");
    // The note is free text (it can name a counterparty): only with --rows; by default a short hash tells notes apart.
    for (const { label, count } of knownOpen.values()) {
      console.log(`- ${label.case} ${label.code}: ${count} row(s). Owner note: ${options.rows ? label.note : `present (sha256 ${createHash("sha256").update(label.note).digest("hex").slice(0, 12)}; text with --rows)`}`);
    }
  }
  const missPaths = [...new Set(client.misses.map(url => new URL(url).pathname))];
  const refusedHosts = [...new Set(client.refused.map(line => new URL(line.slice(line.indexOf(" ") + 1)).host))];
  console.log(`\nSnapshot: ${client.served.size}/${Object.keys(snapshot.responses).length} entries served; ${client.misses.length} GET miss(es)` +
    `${options.rows && missPaths.length ? ` (${missPaths.join(", ")})` : ""}; ` +
    `non-GET attempts refused: ${client.refused.length}${refusedHosts.length ? ` (hosts: ${refusedHosts.join(", ")})` : ""}.`);
  const descriptions = snapshotDescriptions(snapshot);
  if (options.write) writePrivateJson(join(outDir, "descriptions.json"), descriptions);
  console.log(`Stored transaction descriptions: ${descriptions.length}${options.write ? " (written to replay-out/descriptions.json)" : ""}.`);
  if (options.descriptions) for (const row of descriptions) console.log(JSON.stringify(row));

  if (client.misses.length) failures.push(`${client.misses.length} GET miss(es)`);
  if (meta.changed_during_capture.length) failures.push(`${meta.changed_during_capture.length} response(s) changed during capture`);
  // A refused non-GET means a dry run tried to write: always a failure, at capture and at replay.
  const replayWrites = refusedWrites(client.refused);
  if (replayWrites.length) failures.push(`${replayWrites.length} non-GET request(s) refused during replay`);
  const captureWrites = refusedWrites(meta.refused_before_sending ?? []);
  if (captureWrites.length) failures.push(`${captureWrites.length} non-GET request(s) refused during capture (meta.json)`);
  const equalOf = (list: CaseOutcome[]) => `${list.filter(item => item.equal === true).length}/${list.length}`;
  console.log(`\nSummary ${name}: row-equal vs recorded ${equalOf(rowEvidence)}; counts-only equal ${equalOf(countsOnly)}; ` +
    `known open labels ${[...knownOpen.values()].reduce((sum, item) => sum + item.count, 0)} row(s); result ${failures.length ? "FAIL" : "PASS"}`);
  for (const failure of failures) console.log(`  FAIL ${failure}`);
  return failures.length ? 1 : 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const options: Options = {
    rows: argv.includes("--rows"), write: argv.includes("--write"), descriptions: argv.includes("--descriptions"), acceptance: argv.includes("--acceptance"),
  };
  const one = argv.indexOf("--one");
  if (one >= 0) {
    process.exitCode = await runEntry(argv[one + 1]!, options);
    return;
  }
  const root = corpusRoot(argv);
  const companyFlag = argv.indexOf("--company");
  const company = companyFlag >= 0 ? argv[companyFlag + 1] : undefined;
  const entries = root ? corpusEntries(root, company, argv.includes("--all-dates")) : [];
  const problems: string[] = [];
  if (root) for (const date of entriesWithoutSnapshot(root, company)) problems.push(`${date}: cases.json without snapshot.json`);
  if (root && options.acceptance) {
    for (const required of company ? [company] : requiredCompanies()) {
      if (!entries.some(entry => basename(dirname(entry)) === required)) problems.push(`required company ${required}: no corpus entry`);
    }
  }
  if (entries.length === 0 && problems.length === 0) {
    if (options.acceptance) {
      console.log("corpus not present: --acceptance requires it");
      process.exitCode = 1;
    } else {
      console.log("corpus not present, skipped");
    }
    return;
  }
  let status = problems.length ? 1 : 0;
  for (const problem of problems) console.log(`FAIL ${problem}`);
  const flags = (["rows", "write", "descriptions", "acceptance"] as const).filter(flag => options[flag]).map(flag => `--${flag}`);
  // One process per entry: API caches are process-wide and keyed by connection index.
  for (const entry of entries) {
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--one", entry, ...flags], { stdio: "inherit" });
    if (child.status !== 0) status = 1;
  }
  console.log(`\nReplay ${status ? "FAILED" : "passed"} (${entries.length} entr${entries.length === 1 ? "y" : "ies"}${options.acceptance ? ", acceptance" : ""}).`);
  process.exitCode = status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(process.argv.includes("--rows") && error instanceof Error ? error.message : safeError(error));
    process.exit(1);
  });
}
