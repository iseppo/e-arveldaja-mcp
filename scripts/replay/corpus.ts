/**
 * Layout of one replay corpus entry (real company data; lives under the
 * gitignored `.omc/`, never in git, files 0600):
 *
 *   <corpus>/<company>/<YYYY-MM-DD>/
 *     cases.json      { company, cases: [{ id, tool, args, recorded? }] }
 *                     string args "input:<name>" point into inputs/
 *     sources.json    { "<name>": "<absolute source path>" } (capture only)
 *     inputs/         the statement files the cases read (copied at capture)
 *     snapshot.json   raw GET answers keyed by URL (see snapshot-client.ts)
 *     meta.json       capture time, request counts, refused attempts
 *     expected/<id>.json  normalised decisions of the capture-time live dry run
 *     labels.json     [{ case, code, row?, verdict, note }] verdict per held row
 *
 * `recorded` points at the decisions of an earlier live test: a saved tool
 * payload (`file`) or, for dry runs only visible through the inbox, the counts
 * from its summary (`counts`).
 */
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Snapshot } from "./snapshot-client.js";

export interface RecordedEvidence {
  file?: string;
  counts?: { create: number; skip: number; hold: number };
  source?: string;
}

export interface ReplayCase {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  recorded?: RecordedEvidence;
}

export interface CasesFile {
  company: string;
  cases: ReplayCase[];
}

export interface CaptureMeta {
  captured_at: string;
  finished_at: string;
  request_count: number;
  snapshot_entries: number;
  /** Non-GET attempts refused locally before sending (e.g. the server's own EMTA lookup). */
  refused_before_sending: string[];
  changed_during_capture: string[];
  case_clocks: Record<string, string>;
}

export type Verdict = "true_hold" | "false_hold" | "unknown";

export interface Label {
  case: string;
  code: string;
  /** Omitted: the verdict covers every row of that code in the case. */
  row?: string;
  verdict: Verdict;
  note: string;
}

export const INPUT_PREFIX = "input:";

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Replaces `input:<name>` string arguments with absolute paths inside `inputsDir`. */
export function resolveArgs(args: Record<string, unknown>, inputsDir: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key,
    typeof value === "string" && value.startsWith(INPUT_PREFIX) ? join(inputsDir, value.slice(INPUT_PREFIX.length)) : value]));
}

/** Corpus root from `--corpus` or EARVELDAJA_REPLAY_CORPUS; null when absent. */
export function corpusRoot(argv: string[]): string | null {
  const flag = argv.indexOf("--corpus");
  const value = flag >= 0 ? argv[flag + 1] : process.env.EARVELDAJA_REPLAY_CORPUS;
  if (!value) return null;
  const root = resolve(value);
  return existsSync(root) ? root : null;
}

/** Every `<company>/<date>` entry that has a snapshot, newest date per company unless `all`. */
export function corpusEntries(root: string, company?: string, all = false): string[] {
  const entries: string[] = [];
  for (const name of readdirSync(root).sort()) {
    if (company && name !== company) continue;
    const companyDir = join(root, name);
    let dates: string[];
    try {
      dates = readdirSync(companyDir).filter(date => /^\d{4}-\d{2}-\d{2}/.test(date) && existsSync(join(companyDir, date, "snapshot.json"))).sort();
    } catch {
      continue;
    }
    for (const date of all ? dates : dates.slice(-1)) entries.push(join(companyDir, date));
  }
  return entries;
}

/** Transaction descriptions in the snapshot, one per transaction id. */
export function snapshotDescriptions(snapshot: Snapshot): Array<{ id: number; description: string }> {
  const byId = new Map<number, string>();
  for (const [key, entry] of Object.entries(snapshot.responses)) {
    const path = new URL(key.slice(4)).pathname;
    if (!/\/transactions(\/\d+)?$/.test(path) || entry.status !== 200) continue;
    let body: unknown;
    try { body = JSON.parse(entry.body); } catch { continue; }
    const rows = Array.isArray(body) ? body : (body && typeof body === "object" && Array.isArray((body as { items?: unknown }).items))
      ? (body as { items: unknown[] }).items : [body];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const { id, description } = row as { id?: unknown; description?: unknown };
      if (typeof id === "number" && typeof description === "string" && !byId.has(id)) byId.set(id, description);
    }
  }
  return [...byId].sort(([a], [b]) => a - b).map(([id, description]) => ({ id, description }));
}
