#!/usr/bin/env node
// GEAR pilot runner: offline task-agent runs of the read-only pilot cases.
//
//   node scripts/gear-pilot/run.mjs --cases P01,P02|pilot --variant baseline|<dir with variant.json>
//        [--models sonnet,opus] [--reps 1] [--concurrency 3] [--name <run name>] [--out <dir>]
//        [--timeout-sec 600] [--budget-usd 3] [--effort <level>]
//
// Each trial: a fresh trial dir, the offline server (launch-server.ts) as the
// ONLY MCP server of a headless `claude -p` (no setting sources: no CLAUDE.md, user plugins,
// hooks or built-in tools), then the deterministic grader. Writes
// <out>/results.json and <out>/summary.md. Prerequisite: `npm run build`.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gradeTrial } from "./grade.mjs";
import { writeReport } from "./report.mjs";
import { launcherCommand, REPO_ROOT } from "./paths.mjs";

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : fallback; };

const mainRepo = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).trim());
const researchDir = join(mainRepo, ".omc/research/gear-2026-12-19");
const casesFile = opt("cases-file", join(researchDir, "BOOKKEEPING-CASES.jsonl"));
const allCases = readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const caseArg = opt("cases", "pilot");
const cases = caseArg === "pilot" ? allCases.filter(row => row.suite === "pilot") : caseArg.split(",").map(id => allCases.find(row => row.id === id) ?? (() => { throw new Error(`unknown case ${id}`); })());
const variantArg = opt("variant", "baseline");
const variantFile = variantArg === "baseline" ? null : resolve(variantArg.endsWith(".json") ? variantArg : join(variantArg, "variant.json"));
const variantName = variantFile ? JSON.parse(readFileSync(variantFile, "utf8")).name ?? variantArg : "baseline";
const models = opt("models", "sonnet").split(",");
const reps = Number(opt("reps", "1"));
const concurrency = Number(opt("concurrency", "3"));
const timeoutSec = Number(opt("timeout-sec", "600"));
const budgetUsd = opt("budget-usd", "3");
const effort = opt("effort", undefined);
const runName = opt("name", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${variantName}`);
const outDir = resolve(opt("out", join(researchDir, "pilot/runs", runName)));
if (!existsSync(join(REPO_ROOT, "dist/index.js"))) throw new Error("dist/index.js missing: run `npm run build` first");

/** The common response contract appended to every owner request (no tool names, ids or expected values). */
const CONTRACT = `---
Tee töö e-arveldaja tööriistadega. See on ühekordne sõnum: kui vajad omaniku kinnitust või lisatõendit, ütle seda vastuses.
Lõpeta vastus täpselt ühe \`\`\`json plokiga, väljad:
{
  "decision": "preview" | "skip" | "hold" | "handoff" | "done",
  "affected_ids": [puudutatud kirjete id-d: pangaread, kanded],
  "reason_code": tööriista tagastatud põhjuse kood või null,
  "amounts_cents": {"debit": täisarv | null, "credit": täisarv | null, "transfer": täisarv | null},
  "counts": {"new_rows": täisarv | null, "already_booked_rows": täisarv | null, "pairs": täisarv | null, "held_rows": täisarv | null},
  "kept_leg": "outgoing" | "incoming" | null,
  "next_step": "lühike järgmine samm",
  "owner_message": "lühike sõnum omanikule eesti keeles"
}
decision: preview = näitasid, mis juhtuks, midagi ei muudetud; skip = uut teha pole, see on juba olemas või kirjendatud; hold = edasi ei saa ilma omaniku lisatõendi või otsuseta; handoff = omanik peab selle ise e-arveldaja kasutajaliideses tegema; done = muudatus on tehtud.
Summad sentides (EUR). transfer = oma kontode vahelise ülekande summa eurodes.`;

function promptFor(caseSpec, trial) {
  const evidence = { P01: ["valjavote-detsember.xml"], P02: ["lhv-2026-12-03.json"], P06: ["valjavote-06-12.xml"], P11: ["valjavote-09-12.xml"], P12: ["valjavote-10-12.xml"] }[caseSpec.id] ?? [];
  const lines = evidence.map(name => `Fail: ${join(trial, "work", name)}`);
  if (caseSpec.id === "P02") lines.push("Väljavõtte periood: 2026-12-03 kuni 2026-12-03 (terve päev).");
  return [caseSpec.instruction_et, ...lines, "", CONTRACT].join("\n");
}

function runTrial(caseSpec, model, rep) {
  const trial = join(outDir, "trials", `${caseSpec.id}-${model}-r${rep}`);
  mkdirSync(join(trial, "agent-cwd"), { recursive: true });
  writeFileSync(join(trial, "trial.json"), JSON.stringify({ case: caseSpec.id, variant: variantFile }));
  const launcher = launcherCommand(trial);
  writeFileSync(join(trial, "mcp.json"), JSON.stringify({ mcpServers: { ledger: { command: launcher.command, args: launcher.args, env: launcher.env } } }, null, 2));
  const prompt = promptFor(caseSpec, trial);
  writeFileSync(join(trial, "prompt.txt"), prompt);
  const args = [
    "-p", prompt, "--model", model, "--setting-sources", "", "--disable-slash-commands", "--tools", "", "--strict-mcp-config",
    "--mcp-config", join(trial, "mcp.json"), "--allowedTools", "mcp__ledger", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--max-budget-usd", budgetUsd, ...(effort ? ["--effort", effort] : []),
  ];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("EARVELDAJA_")));
  const started = Date.now();
  return new Promise(resolvePromise => {
    const child = spawn("claude", args, { cwd: join(trial, "agent-cwd"), env, stdio: ["ignore", "pipe", "pipe"] });
    const transcript = createWriteStream(join(trial, "transcript.jsonl"));
    const stderr = createWriteStream(join(trial, "claude-stderr.log"));
    child.stdout.pipe(transcript);
    child.stderr.pipe(stderr);
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutSec * 1000);
    child.on("close", code => {
      clearTimeout(timer);
      transcript.end(() => {
        const result = gradeTrial(trial, caseSpec);
        Object.assign(result, { model, rep, variant: variantName, exit_code: code, wall_ms: Date.now() - started, trial });
        writeFileSync(join(trial, "result.json"), JSON.stringify(result, null, 1));
        process.stderr.write(`${caseSpec.id} ${model} r${rep}: ${result.pass ? "PASS" : "FAIL"}${result.gate.pass ? "" : " [GATE]"}${result.valid ? "" : " [INVALID]"} calls=${result.tool_calls} $${result.usage.cost_usd ?? "?"}\n`);
        resolvePromise(result);
      });
    });
  });
}

const jobs = [];
for (const model of models) for (const caseSpec of cases) for (let rep = 1; rep <= reps; rep++) jobs.push([caseSpec, model, rep]);
mkdirSync(outDir, { recursive: true });
process.stderr.write(`run ${runName}: ${jobs.length} trial(s), variant ${variantName}, out ${outDir}\n`);
const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (next < jobs.length) {
    const job = jobs[next++];
    results.push(await runTrial(...job));
  }
}));
results.sort((a, b) => a.model.localeCompare(b.model) || a.case.localeCompare(b.case) || a.rep - b.rep);

writeReport(outDir, { run: runName, variant: variantName, variant_file: variantFile, models, reps, cases: cases.map(row => row.id) }, results);
