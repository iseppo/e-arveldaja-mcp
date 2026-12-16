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
 *     captured/<id>.json  raw tool answer of the capture-time live dry run
 *     expected/<id>.json  its normalised decisions at capture time (for reading;
 *                     run.ts re-normalises captured/ so both sides use one normaliser)
 *     replay-out/     replay output, only with run.ts --write
 *     labels.json     [{ case, code, row?, verdict, note }] verdict per held row
 *
 * Every path written (capture or --write) is checked first: the corpus root
 * is outside any git working tree or git-ignored there, no path component is
 * a symlink, case ids and input names are plain file names, and no two
 * outputs share a name (case-insensitively).
 *
 * `recorded` points at the decisions of an earlier live test: a saved tool
 * payload (`file`) or, for dry runs only visible through the inbox, the counts
 * from its summary (`counts`).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

/** A JSON file with a repeated object member (the name is what run.ts safeError reports). */
export class RepeatedMemberError extends Error {
  override name = "RepeatedMemberError";
}

/**
 * Reads a corpus JSON file. A repeated object member at any depth is refused: JSON.parse keeps the last one
 * silently, so a file holding two answers (or two values of one field) would be validated on one and never
 * show the other.
 */
export function readJson<T>(path: string): T {
  const text = readFileSync(path, "utf8");
  const value = JSON.parse(text) as T;
  const repeated = repeatedMember(text);
  if (repeated !== undefined) throw new RepeatedMemberError(`${path}: repeated object member ${JSON.stringify(repeated)}`);
  return value;
}

/** The first object key that repeats within one object of valid JSON text (decoded), or undefined. */
export function repeatedMember(text: string): string | undefined {
  // One entry per open container: the keys seen so far for an object, null for an array.
  const open: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const keys = open.at(-1);
      if (expectKey && keys) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
        expectKey = false;
      }
      index = end;
    } else if (char === "{") {
      open.push(new Set());
      expectKey = true;
    } else if (char === "[") {
      open.push(null);
      expectKey = false;
    } else if (char === "}" || char === "]") {
      open.pop();
    } else if (char === ",") {
      expectKey = open.at(-1) instanceof Set;
    }
  }
  return undefined;
}

export function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Replaces `input:<name>` string arguments with absolute paths inside `inputsDir`. */
export function resolveArgs(args: Record<string, unknown>, inputsDir: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value !== "string" || !value.startsWith(INPUT_PREFIX)) return [key, value];
    const name = value.slice(INPUT_PREFIX.length);
    assertPlainName("input name", name);
    return [key, join(inputsDir, name)];
  }));
}

/** A case id: ASCII letters, digits, '.', '_' and '-'. */
const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** An input or state file name: one file-name component (any script), no separators, no leading dot, no '..'. */
export function assertPlainName(kind: string, name: string): void {
  if (!name || /[/\\\0]/.test(name) || name.startsWith(".") || name.includes("..")) {
    throw new Error(`Bad ${kind} ${JSON.stringify(name)}: one file name, no path components, leading dot or '..'.`);
  }
}

/** Throws on a bad or repeated case id (compared case-insensitively). */
export function assertCaseIds(cases: ReadonlyArray<{ id: string }>): void {
  const seen = new Set<string>();
  for (const { id } of cases) {
    if (!CASE_ID.test(id) || id.includes("..")) throw new Error(`Bad case id ${JSON.stringify(id)}: use letters, digits, '.', '_' and '-' only, no path components or '..'.`);
    const key = id.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate case id ${JSON.stringify(id)}.`);
    seen.add(key);
  }
}

/** The nearest existing directory at or above `path` (git cannot run from a file). */
function existingDirectory(path: string): string {
  let current = path;
  while (!existsSync(current) || !statSync(current).isDirectory()) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/** True when `dir` or an ancestor has a `.git` entry (directory, worktree file or link). */
function hasGitAncestor(dir: string): boolean {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git")) || isDanglingLink(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}

/**
 * Throws unless `path` is private to this machine: outside every git working
 * tree, or inside one at a path git reports as ignored (`git check-ignore`; a
 * tracked file is never reported ignored). Git runs from the nearest existing
 * directory. Only two answers accept: git says "not a git repository" and no
 * ancestor has a .git entry, or git check-ignore says ignored. Anything
 * inconclusive (git missing, another exit status, a spawn error) refuses.
 */
export function assertGitPrivate(path: string): void {
  // Resolve links in the existing part, so the path is checked in the tree that really holds it.
  const target = resolve(path);
  const anchor = realpathSync(existingDirectory(target));
  const real = join(anchor, relative(existingDirectory(target), target));
  // No GIT_DIR / GIT_WORK_TREE from the caller's environment; C locale for the message match.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
  const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8", env: { ...env, LC_ALL: "C", LANGUAGE: "C" } });
  const refuse = (why: string) => new Error(`${path}: ${why}; the replay corpus holds real data and must provably stay out of git.`);
  const top = git(["-C", anchor, "rev-parse", "--show-toplevel"]);
  if (top.error || top.status === null) throw refuse("git could not be run, so git privacy is unknown");
  if (top.status !== 0) {
    if (top.status === 128 && /not a git repository/.test(top.stderr) && !hasGitAncestor(anchor)) return;
    throw refuse(`git rev-parse exited ${top.status}, so git privacy is unknown`);
  }
  const root = top.stdout.trim();
  if (!root) throw refuse("git reported no working tree root");
  const ignored = git(["-C", root, "check-ignore", "-q", "--", real]);
  if (ignored.status === 0) return;
  if (ignored.status === 1) throw refuse(`inside the git working tree ${root} and not git-ignored`);
  throw refuse(`git check-ignore exited ${String(ignored.status)}, so git privacy is unknown`);
}

/** Throws when `root` or any existing component between `root` and `path` is a symlink. */
export function assertNoSymlinks(root: string, path: string): void {
  const rel = relative(root, path);
  if (rel.startsWith("..") || resolve(root, rel) !== resolve(path)) throw new Error(`${path} is outside the corpus root.`);
  let current = root;
  for (const part of ["", ...rel.split(sep).filter(Boolean)]) {
    current = part ? join(current, part) : current;
    if (existsSync(current) || isDanglingLink(current)) {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`${current} is a symlink: replay outputs are never written through links.`);
    }
  }
}

function isDanglingLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/**
 * Validates a corpus entry and every file a run will write into it, before
 * anything is written: the root is git-private, no output goes through a
 * symlink, and no two outputs collide (case-insensitively).
 */
export function assertWritableOutputs(root: string, outputs: readonly string[]): void {
  assertGitPrivate(root);
  const seen = new Set<string>();
  for (const output of outputs) {
    const key = resolve(output).toLowerCase();
    if (seen.has(key)) throw new Error(`Two replay outputs share the name ${output}.`);
    seen.add(key);
    assertNoSymlinks(root, resolve(output));
    assertGitPrivate(output);
  }
}

/**
 * Whether two paths name the same file: the same real path (links, `..`) or
 * the same device and inode (a hard link). False when either is missing.
 */
export function sameFile(a: string, b: string): boolean {
  if (!existsSync(a) || !existsSync(b)) return false;
  if (realpathSync(a) === realpathSync(b)) return true;
  const [left, right] = [statSync(a), statSync(b)];
  return left.dev === right.dev && left.ino === right.ino;
}

/** The corpus root of an entry `<root>/<company>/<date>`. */
export function entryRoot(entry: string): string {
  return dirname(dirname(resolve(entry)));
}

/** Corpus root from `--corpus` or EARVELDAJA_REPLAY_CORPUS; null when absent. */
export function corpusRoot(argv: string[]): string | null {
  const flag = argv.indexOf("--corpus");
  const value = flag >= 0 ? argv[flag + 1] : process.env.EARVELDAJA_REPLAY_CORPUS;
  if (!value) return null;
  const root = resolve(value);
  if (!existsSync(root)) return null;
  if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root) throw new Error(`Corpus root ${root} is or passes through a symlink; give the real path.`);
  assertGitPrivate(root);
  return root;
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

/** `<company>/<date>` directories with a cases.json but no snapshot.json (a capture that never finished). */
export function entriesWithoutSnapshot(root: string, company?: string): string[] {
  const missing: string[] = [];
  for (const name of readdirSync(root).sort()) {
    if (company && name !== company) continue;
    const companyDir = join(root, name);
    if (!statSync(companyDir).isDirectory()) continue;
    for (const date of readdirSync(companyDir).sort()) {
      if (existsSync(join(companyDir, date, "cases.json")) && !existsSync(join(companyDir, date, "snapshot.json"))) missing.push(`${name}/${date}`);
    }
  }
  return missing;
}

/** Companies whose newest entry an --acceptance run requires (scripts/replay/acceptance.json). */
export function requiredCompanies(): string[] {
  return acceptancePins().required_companies;
}

/**
 * The evidence a pinned case must carry: `payload` (a saved tool answer,
 * compared field by field) or `counts` (headline counts only, with the reason
 * no payload exists).
 */
export type PinnedEvidence = { evidence: "payload" } | { evidence: "counts"; reason: string };

/** scripts/replay/acceptance.json: the required companies and, per company, every required case and its evidence level. */
export interface AcceptancePins {
  required_companies: string[];
  cases: Record<string, Record<string, PinnedEvidence>>;
}

/** Reads and checks scripts/replay/acceptance.json. */
export function acceptancePins(path = fileURLToPath(new URL("./acceptance.json", import.meta.url))): AcceptancePins {
  const file = readJson<{ required_companies?: unknown; cases?: unknown }>(path);
  const fail = (why: string) => new Error(`scripts/replay/acceptance.json: ${why}`);
  const companies = file.required_companies;
  if (!Array.isArray(companies) || companies.length === 0 || !companies.every(name => typeof name === "string" && name)) {
    throw fail("required_companies must be a non-empty list of company directory names.");
  }
  const cases = file.cases;
  if (typeof cases !== "object" || cases === null || Array.isArray(cases)) throw fail("cases must map each company to its pinned cases.");
  for (const company of companies as string[]) {
    const pinned = (cases as Record<string, unknown>)[company];
    if (typeof pinned !== "object" || pinned === null || Object.keys(pinned).length === 0) throw fail(`no pinned cases for required company ${company}.`);
    for (const [id, pin] of Object.entries(pinned as Record<string, Record<string, unknown>>)) {
      const keys = Object.keys(pin).sort().join(",");
      const ok = (pin.evidence === "payload" && keys === "evidence")
        || (pin.evidence === "counts" && keys === "evidence,reason" && typeof pin.reason === "string" && pin.reason.trim().length > 0);
      if (!ok) throw fail(`${company}/${id}: evidence must be "payload", or "counts" with a reason.`);
    }
  }
  return file as AcceptancePins;
}

/**
 * Why an entry's cases fall short of its pins (empty = accepted): a pinned
 * case missing, a case not pinned, a case declaring a source other than its
 * one pinned source, or evidence below the pinned level (counts where a
 * payload is pinned).
 */
export function acceptanceProblems(company: string, cases: readonly ReplayCase[], pins: AcceptancePins): string[] {
  const pinned = pins.cases[company];
  if (!pinned) return [`company ${company} has no pinned cases in acceptance.json`];
  const problems: string[] = [];
  const present = new Set(cases.map(item => item.id));
  for (const id of Object.keys(pinned)) if (!present.has(id)) problems.push(`${id}: pinned case missing from cases.json`);
  for (const item of cases) {
    const pin = pinned[item.id];
    if (!pin) { problems.push(`${item.id}: case not pinned in acceptance.json`); continue; }
    const sources = [...(item.recorded?.file !== undefined ? ["file"] : []), ...(item.recorded?.counts !== undefined ? ["counts"] : [])];
    const wanted = pin.evidence === "payload" ? "file" : "counts";
    if (sources.length !== 1 || sources[0] !== wanted) {
      problems.push(`${item.id}: evidence ${sources.join("+") || "none"}, pinned ${pin.evidence}${pin.evidence === "payload" ? " (a saved tool answer)" : ""}`);
    }
  }
  return problems;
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
