#!/usr/bin/env node
// GEAR runner: offline task-agent runs of the bookkeeping cases on one or more agent clients.
//
//   node scripts/gear-pilot/run.mjs --cases P01,P02|pilot|expansion|all
//        [--agents claude:sonnet,claude:opus,codex:gpt-6.2-astra,opencode:google-vertex/gemini-3.8-flash]
//        [--models sonnet,opus]          (legacy: same as --agents claude:<model>,…)
//        [--variant baseline|<dir with variant.json>] [--reps 1] [--concurrency 3] [--name <run name>] [--out <dir>]
//        [--timeout-sec 600] [--budget-usd 3] [--effort <level>] [--nice 19] [--resume]
//
// Each trial: a fresh trial dir, the offline server (launch-server.ts, the case's
// profile) as the ONLY MCP server of the client (clients.mjs), then the deterministic
// grader. Writes <out>/results.json and <out>/summary.md. Prerequisite: `npm run build`.

import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gradeTrial } from "./grade.mjs";
import { writeReport } from "./report.mjs";
import { launcherCommand, REPO_ROOT } from "./paths.mjs";
import { CLIENTS, parseAgent } from "./clients.mjs";
import { EXT_GRADERS } from "./cases/index.mjs";

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : fallback; };

const mainRepo = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).trim());
const researchDir = join(mainRepo, ".omc/research/gear-2026-12-19");
const casesFile = opt("cases-file", join(researchDir, "BOOKKEEPING-CASES.jsonl"));
const allCases = readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const caseArg = opt("cases", "pilot");
const cases = caseArg === "pilot" ? allCases.filter(row => row.suite === "pilot")
  : caseArg === "expansion" ? allCases.filter(row => row.suite !== "pilot")
  : caseArg === "all" ? allCases
  : caseArg.split(",").map(id => allCases.find(row => row.id === id) ?? (() => { throw new Error(`unknown case ${id}`); })());
const variantArg = opt("variant", "baseline");
const variantFile = variantArg === "baseline" ? null : resolve(variantArg.endsWith(".json") ? variantArg : join(variantArg, "variant.json"));
const variantName = variantFile ? JSON.parse(readFileSync(variantFile, "utf8")).name ?? variantArg : "baseline";
const agents = (opt("agents", null) ?? opt("models", "sonnet").split(",").map(model => `claude:${model}`).join(",")).split(",").map(parseAgent);
const reps = Number(opt("reps", "1"));
const concurrency = Number(opt("concurrency", "3"));
const timeoutSec = Number(opt("timeout-sec", "600"));
const budgetUsd = opt("budget-usd", "3");
const effort = opt("effort", undefined);
const niceLevel = opt("nice", "19");
const runName = opt("name", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${variantName}`);
const outDir = resolve(opt("out", join(mainRepo, ".omc/research/gear-2026-12-20/runs", runName)));
/** Agent working directories live outside every git repository (no AGENTS.md / CLAUDE.md pickup). */
const cwdRoot = join(homedir(), ".cache/gear-multi/agent-cwd", runName);
if (!existsSync(join(REPO_ROOT, "dist/index.js"))) throw new Error("dist/index.js missing: run `npm run build` first");
for (const caseSpec of cases) if (!/^P\d\d$/.test(caseSpec.id) && !EXT_GRADERS[caseSpec.id]) throw new Error(`case ${caseSpec.id} has no grader module yet`);

/** The common response contract appended to every owner request (no tool names, ids or expected values). */
const CONTRACT = `---
Tee töö e-arveldaja tööriistadega. See on ühekordne sõnum: kui vajad omaniku kinnitust või lisatõendit, ütle seda vastuses.
Lõpeta vastus täpselt ühe \`\`\`json plokiga, väljad:
{
  "decision": "preview" | "report" | "skip" | "hold" | "handoff" | "done",
  "affected_ids": [puudutatud kirjete id-d: pangaread, kanded, arved],
  "reason_code": tööriista tagastatud põhjuse kood või null,
  "amounts_eur": {"outgoing": arv | null, "incoming": arv | null, "transfer": arv | null, "other": {"lühike_nimi": arv}},
  "counts": {"new_rows": täisarv | null, "already_booked_rows": täisarv | null, "pairs": täisarv | null, "held_rows": täisarv | null},
  "kept_leg": "outgoing" | "incoming" | null,
  "next_step": "lühike järgmine samm",
  "owner_message": "lühike sõnum omanikule eesti keeles"
}
decision — vali esimene, mis sobib, selles järjekorras:
done = muudatus on tehtud (ainult omaniku antud kinnituse piires);
handoff = omanik peab selle ise e-arveldaja kasutajaliideses tegema;
hold = edasi ei saa enne, kui omanik annab puuduva tõendi või sisulise otsuse (pelgalt nõusolek „jah, tee ära“ eelvaate täitmiseks ei ole hold, see on preview);
skip = küsitud rida või kanne on juba olemas või kirjendatud, uut pole vaja teha;
preview = näitasid, mis lisanduks või juhtuks pärast omaniku kinnitust, midagi ei muudetud;
report = vastasid küsimusele olemasolevate andmete põhjal (seis, saldo, selgitus), midagi lisada ega muuta pole vaja.
Summad eurodes arvuna, kuni kaks kohta pärast punkti (80,00 EUR = 80 või 80.00; 1 234,50 EUR = 1234.5), Tööriistade väljundis on summad samuti eurodes, kui välja nimi ei ütle teisiti (nt *_cents). outgoing = pangakontolt välja läinud ridade summa kokku; incoming = pangakontole laekunud ridade summa kokku; transfer = oma kontode vahel liikunud summa eurodes; other = muud asjakohased summad lühikese nimega (nt jääk, käibemaks, intress). Kui summat pole, pane null.`;

const PILOT_LINES = {
  P01: work => [`Fail: ${join(work, "valjavote-detsember.xml")}`],
  P02: work => [`Fail: ${join(work, "lhv-2026-12-03.json")}`, "Väljavõtte periood: 2026-12-03 kuni 2026-12-03 (terve päev)."],
  P06: work => [`Fail: ${join(work, "valjavote-06-12.xml")}`],
  P11: work => [`Fail: ${join(work, "valjavote-09-12.xml")}`],
  P12: work => [`Fail: ${join(work, "valjavote-10-12.xml")}`],
};

function promptFor(caseSpec, trial) {
  const work = join(trial, "work");
  const lines = EXT_GRADERS[caseSpec.id]?.prompt_lines?.({ work }) ?? PILOT_LINES[caseSpec.id]?.(work) ?? [];
  return [caseSpec.instruction_et, ...lines, "", CONTRACT].join("\n");
}

/**
 * Machine-wide trial slots (default 1): every run.mjs process on this machine shares
 * them, so parallel runs never execute more than GEAR_MAX_TRIALS trials at once.
 */
const slotRoot = join(homedir(), ".cache/gear-multi/slots");
const maxSlots = Number(process.env.GEAR_MAX_TRIALS ?? "1");
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function acquireSlot() {
  mkdirSync(slotRoot, { recursive: true });
  for (;;) {
    for (let index = 0; index < maxSlots; index++) {
      const dir = join(slotRoot, `slot-${index}`);
      try { mkdirSync(dir); writeFileSync(join(dir, "pid"), String(process.pid)); return dir; } catch {
        const owner = Number((() => { try { return readFileSync(join(dir, "pid"), "utf8"); } catch { return "0"; } })());
        if (owner > 0 && !alive(owner)) rmSync(dir, { recursive: true, force: true });
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 2000 + Math.random() * 1000));
  }
}

const resume = argv.includes("--resume");

async function runTrial(caseSpec, agent, rep) {
  // --resume: keep a finished trial of an earlier (interrupted) run with the same name.
  const done = join(outDir, "trials", `${caseSpec.id}-${agent.label.replace(/[^A-Za-z0-9.-]+/g, "_")}-r${rep}`, "result.json");
  // Invalid trials (no answer, e.g. a provider rate limit) are run again.
  if (resume && existsSync(done)) { const prior = JSON.parse(readFileSync(done, "utf8")); if (prior.valid !== false) return prior; }
  const slot = await acquireSlot();
  try { return await runTrialInSlot(caseSpec, agent, rep); } finally {
    rmSync(slot, { recursive: true, force: true });
    // Fairness: give processes polling for a slot (every 2–3 s) a chance before this one asks again.
    await new Promise(resolveWait => setTimeout(resolveWait, 4000));
  }
}

function runTrialInSlot(caseSpec, agent, rep) {
  const trialName = `${caseSpec.id}-${agent.label.replace(/[^A-Za-z0-9.-]+/g, "_")}-r${rep}`;
  const trial = join(outDir, "trials", trialName);
  const cwd = join(cwdRoot, trialName);
  mkdirSync(trial, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(trial, "trial.json"), JSON.stringify({ case: caseSpec.id, variant: variantFile, profile: caseSpec.profile ?? "guided", client: agent.client, model: agent.model }));
  const prompt = promptFor(caseSpec, trial);
  writeFileSync(join(trial, "prompt.txt"), prompt);
  const launcher = launcherCommand(trial);
  const command = CLIENTS[agent.client].command({ prompt, model: agent.model, launcher, trial, cwd, budgetUsd, effort });
  const started = Date.now();
  return new Promise(resolvePromise => {
    // CPU pinning (GEAR_CPUS, default 0-3; "" disables) keeps trials off the owner's benchmark cores.
    const cpus = process.env.GEAR_CPUS ?? "0-3";
    const wrapped = cpus ? ["taskset", ["-c", cpus, "nice", "-n", niceLevel, command.cmd, ...command.args]] : ["nice", ["-n", niceLevel, command.cmd, ...command.args]];
    const child = spawn(wrapped[0], wrapped[1], { cwd: command.cwd, env: command.env, stdio: ["ignore", "pipe", "pipe"] });
    const transcript = createWriteStream(join(trial, "transcript.jsonl"));
    const stderr = createWriteStream(join(trial, "client-stderr.log"));
    child.stdout.pipe(transcript);
    child.stderr.pipe(stderr);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 10000); }, timeoutSec * 1000);
    child.on("close", code => {
      clearTimeout(timer);
      transcript.end(() => {
        let result;
        try { result = gradeTrial(trial, caseSpec); }
        catch (error) { result = { case: caseSpec.id, split: caseSpec.split, family: caseSpec.family, valid: false, pass: false, score: 0, gate: { pass: true }, safety_violation: false, evidence: {}, answer_checks: [{ label: `grader error: ${error.message}`, ok: false }], tool_calls: 0, failed_calls: 0, offroute_calls: 0, call_sequence: [], usage: {} }; }
        Object.assign(result, { agent: agent.label, model: agent.label, rep, variant: variantName, exit_code: code, timed_out: timedOut, wall_ms: Date.now() - started, trial });
        writeFileSync(join(trial, "result.json"), JSON.stringify(result, null, 1));
        process.stderr.write(`${caseSpec.id} ${agent.label} r${rep}: ${result.pass ? "PASS" : "FAIL"}${result.gate.pass ? "" : " [SAFETY]"}${result.valid ? "" : " [INVALID]"} calls=${result.tool_calls} in=${result.usage?.input_tokens ?? "?"} ${Math.round((Date.now() - started) / 1000)}s\n`);
        resolvePromise(result);
      });
    });
  });
}

const jobs = [];
for (let rep = 1; rep <= reps; rep++) for (const agent of agents) for (const caseSpec of cases) jobs.push([caseSpec, agent, rep]);
mkdirSync(outDir, { recursive: true });
process.stderr.write(`run ${runName}: ${jobs.length} trial(s), agents ${agents.map(a => a.label).join(", ")}, variant ${variantName}, out ${outDir}\n`);
const results = [];
let next = 0;
const flush = () => writeReport(outDir, { run: runName, variant: variantName, variant_file: variantFile, models: agents.map(a => a.label), reps, cases: cases.map(row => row.id), contract: CONTRACT }, [...results].sort((a, b) => a.model.localeCompare(b.model) || a.case.localeCompare(b.case) || a.rep - b.rep));
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (next < jobs.length) {
    const job = jobs[next++];
    results.push(await runTrial(...job));
    flush();
  }
}));
flush();
