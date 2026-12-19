#!/usr/bin/env node
// Harness self-test: every case module loads, and every case in BOOKKEEPING-CASES.jsonl
// has a grader (pilot: grade.mjs; expansion: cases/*.grade.mjs). Fails loudly instead of
// a silent exit (e.g. an import cycle under top-level await).
//
//   node scripts/gear-pilot/selftest-cases.mjs [--allow-missing]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.mjs";

let finished = false;
process.on("exit", code => { if (!finished && code === 0) { console.error("selftest-cases: exited before finishing (import cycle / unsettled top-level await?)"); process.exitCode = 1; } });
const { EXT_GRADERS } = await import("./cases/index.mjs");
await import("./grade.mjs");
const mainRepo = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).trim().replace(/\/\.git$/, "");
const cases = readFileSync(join(mainRepo, ".omc/research/gear-2026-12-19/BOOKKEEPING-CASES.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const expansion = cases.filter(row => row.suite !== "pilot");
const missing = expansion.filter(row => !EXT_GRADERS[row.id]).map(row => row.id);
const problems = [];
if (Object.keys(EXT_GRADERS).length === 0) problems.push("EXT_GRADERS is empty");
for (const row of expansion.filter(row => EXT_GRADERS[row.id])) {
  const grader = EXT_GRADERS[row.id];
  if (typeof grader.answer !== "function") problems.push(`${row.id}: answer() missing`);
  for (const kind of row.oracle.evidence ?? []) if (typeof grader.evidence?.[kind] !== "function") problems.push(`${row.id}: evidence ${kind} missing`);
  if ((row.oracle.approved_effects ?? []).length > 0 && !grader.writes) problems.push(`${row.id}: execute case without writes{}`);
}
console.log(`graders: ${Object.keys(EXT_GRADERS).length} expansion (${Object.keys(EXT_GRADERS).sort().join(", ")})`);
if (missing.length) console.log(`missing: ${missing.join(", ")}`);
for (const problem of problems) console.error(`PROBLEM ${problem}`);
finished = true;
process.exit(problems.length === 0 && (missing.length === 0 || process.argv.includes("--allow-missing")) ? 0 : 1);
