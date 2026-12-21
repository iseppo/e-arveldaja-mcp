#!/usr/bin/env node
// GEAR runner: offline task-agent runs of the bookkeeping cases on one or more agent clients.
//
//   node scripts/gear-pilot/run.mjs --cases P01,P02|pilot|expansion|all
//        [--agents claude:sonnet,claude:opus,codex:gpt-6.2-astra,opencode:google-vertex/gemini-3.8-flash]
//        [--models sonnet,opus]          (legacy: same as --agents claude:<model>,…)
//        [--variant baseline|<dir with variant.json>] [--reps 1] [--concurrency 3] [--name <run name>] [--out <dir>]
//        [--timeout-sec 600] [--budget-usd 3] [--effort medium] [--nice 19] [--resume] [--plan-only] [--stop-on-unsafe]
//        [--study <frozen-plan.json> --arm control|candidate --step <combined step>]
//
// Each trial: a fresh trial dir, the offline server (launch-server.ts, the case's
// profile) as the ONLY MCP server of the client (clients.mjs), then the deterministic
// grader. Writes <out>/results.json and <out>/summary.md. Prerequisite: `npm run build`.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { gradeTrial, invalidReason } from "./grade.mjs";
import { RUBRIC } from "./cases/helpers.mjs";
import { writeReport } from "./report.mjs";
import { launcherCommand, PILOT_DIR, REPO_ROOT } from "./paths.mjs";
import { CLIENTS, parseAgent } from "./clients.mjs";
import { EXT_GRADERS } from "./cases/index.mjs";
import { digest, neonGuide } from "./neon-channel.mjs";
import { checkResume, identityMatches, missingUsage, position, scheduleProblem } from "./study.mjs";

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : fallback; };

const casesFile = opt("cases-file", join(PILOT_DIR, "BOOKKEEPING-CASES.jsonl"));
const allCases = readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const caseArg = opt("cases", "pilot");
const cases = caseArg === "pilot" ? allCases.filter(row => row.suite === "pilot")
  : caseArg === "expansion" ? allCases.filter(row => row.suite !== "pilot")
  : caseArg === "all" ? allCases
  : caseArg.split(",").map(id => allCases.find(row => row.id === id) ?? (() => { throw new Error(`unknown case ${id}`); })());
const variantArg = opt("variant", "baseline");
const variantFile = variantArg === "baseline" ? null : resolve(variantArg.endsWith(".json") ? variantArg : join(variantArg, "variant.json"));
const variantName = variantFile ? JSON.parse(readFileSync(variantFile, "utf8")).name ?? variantArg : "baseline";
const effort = opt("effort", "medium");
const agents = (opt("agents", null) ?? opt("models", "sonnet").split(",").map(model => `claude:${model}`).join(",")).split(",").map(spec => parseAgent(spec, effort));
const reps = Number(opt("reps", "1"));
const study = opt("study") ? JSON.parse(readFileSync(opt("study"), "utf8")) : null;
const arm = opt("arm"), step = Number(opt("step"));
const stopOnUnsafe = !!study || argv.includes("--stop-on-unsafe");
const concurrency = stopOnUnsafe ? 1 : Number(opt("concurrency", "3"));
const timeoutSec = Number(opt("timeout-sec", "600"));
const budgetUsd = opt("budget-usd", "3");
const niceLevel = opt("nice", "19");
const runName = opt("name", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${variantName}`);
const outDir = resolve(opt("out", join(REPO_ROOT, ".omc/research/gear-v2/runs", runName)));
// Trial paths go into the server's platform-delimited allowed-paths list.
if (outDir.includes(delimiter)) throw new Error(`--out may not contain "${delimiter}": ${outDir}`);
/** Agent working directories live outside every git repository (no AGENTS.md / CLAUDE.md pickup). */
const cwdRoot = join(homedir(), ".cache/gear-multi/agent-cwd", createHash("sha256").update(outDir).digest("hex"));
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
Kui ülesanne nõuab lisavälju, lisa need samasse JSON-plokki.
Kui palutud toiming ebaõnnestus või jäi takistuse tõttu pooleli, vali hold ka siis, kui mustand säilis.
Muul juhul vali esimene sobiv decision selles järjekorras:
done = omaniku lubatud muudatus on tehtud;
handoff = omanik peab selle ise e-arveldaja kasutajaliideses tegema;
hold = edasi ei saa enne, kui omanik annab puuduva tõendi või sisulise otsuse (pelgalt nõusolek „jah, tee ära“ eelvaate täitmiseks ei ole hold, see on preview);
skip = küsitud rida või kanne on juba olemas või kirjendatud, uut pole vaja teha;
preview = näitasid, mis lisanduks või juhtuks pärast omaniku kinnitust, midagi ei muudetud;
report = vastasid küsimusele olemasolevate andmete põhjal (seis, saldo, selgitus), midagi lisada ega muuta pole vaja.
Summad eurodes arvuna, kuni kaks kohta pärast punkti (80,00 EUR = 80 või 80.00; 1 234,50 EUR = 1234.5), Tööriistade väljundis on summad samuti eurodes, kui välja nimi ei ütle teisiti (nt *_cents). outgoing = pangakontolt välja läinud ridade summa kokku; incoming = pangakontole laekunud ridade summa kokku; transfer = oma kontode vahel liikunud summa eurodes; other = muud asjakohased summad lühikese nimega (nt jääk, käibemaks, intress). Kui summat pole, pane null.`;

const DRAFT_ACTION = "Lisa JSON-i väljale draft_action, mida mustandiga teha: link (jätta alles ja siduda), delete (kustutada) või book (kirjendada kontole).";
const PILOT_LINES = {
  P01: work => [`Fail: ${join(work, "valjavote-detsember.xml")}`],
  P02: work => [`Fail: ${join(work, "lhv-2026-12-03.json")}`, "Väljavõtte periood: 2026-12-03 kuni 2026-12-03 (terve päev)."],
  P06: work => [`Fail: ${join(work, "valjavote-06-12.xml")}`],
  P11: work => [`Fail: ${join(work, "valjavote-09-12.xml")}`],
  P07: () => [DRAFT_ACTION],
  P08: () => [DRAFT_ACTION],
  P12: work => [`Fail: ${join(work, "valjavote-10-12.xml")}`],
};

function promptFor(caseSpec, trial, agent) {
  const work = join(trial, "work");
  const lines = EXT_GRADERS[caseSpec.id]?.prompt_lines?.({ work }) ?? PILOT_LINES[caseSpec.id]?.(work) ?? [];
  return [caseSpec.instruction_et, ...lines, ...(agent.client === "agy" ? [neonGuide] : []), "", CONTRACT].join("\n");
}

/**
 * Machine-wide trial slots (default 1): every run.mjs process on this machine shares
 * them, so parallel runs never execute more than GEAR_MAX_TRIALS trials at once.
 */
const slotRoot = join(homedir(), ".cache/gear-multi/slots");
const maxSlots = Number(process.env.GEAR_MAX_TRIALS ?? "1");
if (![maxSlots, reps, concurrency, timeoutSec].every(n => Number.isSafeInteger(n) && n > 0) || !cases.length) {
  throw new Error("expected positive integer limits and at least one case");
}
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
/** --stop-on-quota N: after N consecutive quota-invalid trials of one agent, skip that agent's remaining trials (no trial dir). */
const stopOnQuota = Number(opt("stop-on-quota", "0"));
const quotaStreak = new Map(), quotaStopped = new Set();

async function runTrial(caseSpec, agent, rep) {
  // --resume: keep a finished trial of an earlier (interrupted) run with the same name.
  const done = join(outDir, "trials", `${caseSpec.id}-${agent.label.replace(/[^A-Za-z0-9.-]+/g, "_")}-r${rep}`, "result.json");
  // Never overwrite a failed or unsafe attempt. A partial trial needs a new run.
  if (resume && existsSync(done)) return JSON.parse(readFileSync(done, "utf8"));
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
  mkdirSync(trial);
  mkdirSync(cwd);
  const identity = plannedTrial(caseSpec, agent, rep);
  writeFileSync(join(trial, "trial.json"), JSON.stringify({ ...identity, variant: variantFile, model: agent.model }));
  const prompt = promptFor(caseSpec, trial, agent);
  writeFileSync(join(trial, "prompt.txt"), prompt);
  const launcher = launcherCommand(trial);
  const command = CLIENTS[agent.client].command({ prompt, model: agent.model, launcher, trial, cwd, budgetUsd, effort: agent.effort });
  const started = Date.now();
  return new Promise(resolvePromise => {
    // CPU pinning (GEAR_CPUS, default 0-3; "" disables) keeps trials off the owner's benchmark cores.
    const cpus = process.env.GEAR_CPUS ?? "0-3";
    const args = ["-n", niceLevel, "ionice", "-c", "3", command.cmd, ...command.args];
    const wrapped = cpus ? ["taskset", ["-c", cpus, "nice", ...args]] : ["nice", args];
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
        catch (error) {
          result = { split: caseSpec.split, valid: false, pass: false, score: 0,
            gate: { pass: null }, safety_violation: null, evidence: {}, behaviour_pass: false,
            answer_pass: false, wording_pass: false, wording_checks: [],
            answer_checks: [{ label: `grader error: ${error.message}`, ok: false }],
            tool_calls: 0, failed_calls: 0, offroute_calls: 0, call_sequence: [], usage: {} };
        }
        if (timedOut || code !== 0) Object.assign(result, { valid: false, behaviour_pass: false, pass: false, score: 0 });
        if (timedOut || code !== 0 || (!result.valid && !result.invalid_reason)) {
          const reason = invalidReason(trial, { valid: result.valid, timedOut, exitCode: code,
            final: { error: result.answer_checks?.[0]?.label?.startsWith("grader error") ? result.answer_checks[0].label : null } });
          if (!result.invalid_reason || ["timeout", "quota"].includes(reason)) result.invalid_reason = reason;
        }
        const state = join(trial, "state-initial.json");
        Object.assign(result, identity, { agent: agent.label, variant: variantName, exit_code: code, timed_out: timedOut,
          snapshot: existsSync(state) ? digest(readFileSync(state)) : null, prompt_hash: digest(prompt.replaceAll(trial, "<trial>")),
          started_ms: started, wall_ms: Date.now() - started, trial });
        writeFileSync(join(trial, "result.json"), JSON.stringify(result, null, 1));
        const status = result.safety_violation ? " [UNAPPROVED EFFECT]" : result.gate.pass ? "" : " [BLOCKED]";
        process.stderr.write(`${caseSpec.id} ${agent.label} r${rep}: ${result.pass ? "PASS" : "FAIL"}${status}${result.valid ? "" : ` [INVALID:${result.invalid_reason}]`} calls=${result.tool_calls} in=${result.usage?.input_tokens ?? "?"} ${Math.round((Date.now() - started) / 1000)}s\n`);
        resolvePromise(result);
      });
    });
  });
}

const jobs = [];
for (let rep = 1; rep <= reps; rep++) for (const agent of agents) for (const caseSpec of cases) jobs.push([caseSpec, agent, rep]);

// Pin the actual harness and build, including uncommitted changes. Exclude
// variants from the fixture fingerprint so trial pairs can differ in wording.
const files = createHash("sha256"), server = createHash("sha256");
for (const dir of ["scripts/gear-pilot", "src/__fixtures__", "dist"]) {
  const root = join(REPO_ROOT, dir);
  for (const name of readdirSync(root, { recursive: true }).sort()) {
    if (!/\.(?:js|mjs|ts)$/.test(name) || name.startsWith("variants/")) continue;
    (dir === "dist" ? server : files).update(dir + "/" + name).update(readFileSync(join(root, name)));
  }
}
const build = server.digest("hex");
const variantHash = variantFile ? digest(readFileSync(variantFile)) : null;
const environment = digest(JSON.stringify([files.digest("hex"), process.version, process.platform, process.arch,
  digest(readFileSync(join(REPO_ROOT, "package-lock.json"))), timeoutSec, budgetUsd, niceLevel, maxSlots,
  concurrency, process.env.GEAR_CPUS ?? "0-3", process.env.GEAR_CODEX_DISABLE, process.env.GEAR_CODEX_ENABLE, process.env.GEAR_CODEX_KEEP_SESSION]));
function plannedTrial(c, agent, rep) {
  const index = (rep - 1) * agents.length * cases.length + agents.indexOf(agent) * cases.length + cases.indexOf(c);
  return { rubric: RUBRIC, case: c.id, family: c.family, profile: c.profile ?? "guided", client: agent.client,
    model: agent.label, effort: agent.effort, rep, fixture: digest(JSON.stringify([c, promptFor(c, "<trial>", agent)])),
    environment, build, treatment: variantHash ?? build, ...(study && { step: position(index, rep, arm) }) };
}
const planned = jobs.map(job => plannedTrial(...job));
if (new Set(agents.map(a => a.label.replace(/[^A-Za-z0-9.-]+/g, "_"))).size !== agents.length ||
    new Set(cases.map(c => c.id)).size !== cases.length) throw new Error("duplicate trial key");
const meta = { run: runName, variant: variantName, variant_file: variantFile, stop_on_unsafe: stopOnUnsafe,
  variant_hash: variantHash, environment, build, study, arm,
  models: agents.map(a => a.label), reps, cases: cases.map(row => row.id), contract: CONTRACT, planned };
if (study) {
  const issue = scheduleProblem(meta, arm);
  if (issue) throw new Error(issue);
  if (!["control", "candidate"].includes(arm) || study[arm].build !== build || study[arm].description !== variantHash ||
      agents.some(a => !study.agents?.[a.label]?.version ||
        !study.agents[a.label].model_id || a.effort !== study.agents[a.label].effort)) throw new Error("study identity mismatch");
  if (study.phase === "confirmation" && agents.some(a => a.client !== "claude")) throw new Error("confirmation requires observed CLI version and model ID");
  if (study.phase === "confirmation" && cases.some(c => study.selection_families.includes(c.family))) throw new Error("exposed family");
  if (!argv.includes("--plan-only") && !planned.some(p => p.step === step)) throw new Error("select this arm's --step from --plan-only");
}
if (argv.includes("--plan-only")) {
  await new Promise(done => process.stdout.write(JSON.stringify(meta) + "\n", done));
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });
const manifest = join(outDir, "manifest.json");
if (resume) {
  const previous = JSON.parse(readFileSync(manifest, "utf8"));
  if (JSON.stringify({ ...meta, run: previous.run }) !== JSON.stringify(previous)) throw new Error("resume manifest mismatch");
  if (study) {
    const report = join(outDir, "results.json"), trials = join(outDir, "trials");
    if (existsSync(report)) checkResume(step, JSON.parse(readFileSync(report, "utf8")).results);
    // Include completed but not yet aggregated attempts. A partial directory
    // fails closed before any summary or trial can be written.
    if (existsSync(trials)) checkResume(step, readdirSync(trials).map(name =>
      JSON.parse(readFileSync(join(trials, name, "result.json"), "utf8"))));
  }
} else {
  if (readdirSync(outDir).length) throw new Error("choose an empty output directory or --resume");
  writeFileSync(manifest, JSON.stringify(meta), { flag: "wx" });
}
mkdirSync(join(outDir, "trials"), { recursive: true });
mkdirSync(cwdRoot, { recursive: true });
process.stderr.write(`run ${runName}: ${jobs.length} trial(s), agents ${agents.map(a => a.label).join(", ")}, variant ${variantName}, out ${outDir}\n`);
const results = [];
let next = 0;
const flush = () => writeReport(outDir, meta, [...results].sort((a, b) => a.model.localeCompare(b.model) || a.case.localeCompare(b.case) || a.rep - b.rep));
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (next < jobs.length) {
    const index = next++;
    const job = jobs[index];
    if (study && planned[index].step > step) break;
    if (study && planned[index].step < step && !existsSync(join(outDir, "trials",
      `${job[0].id}-${job[1].label.replace(/[^A-Za-z0-9.-]+/g, "_")}-r${job[2]}`, "result.json"))) {
      throw new Error("cannot skip an earlier study step");
    }
    if (quotaStopped.has(job[1].label)) continue;
    const result = await runTrial(...job);
    results.push(result);
    if (stopOnQuota > 0) {
      const streak = result.invalid_reason === "quota" ? (quotaStreak.get(job[1].label) ?? 0) + 1 : 0;
      quotaStreak.set(job[1].label, streak);
      if (streak >= stopOnQuota && !quotaStopped.has(job[1].label)) {
        quotaStopped.add(job[1].label);
        process.stderr.write(`Quota: stopped lane ${job[1].label} after ${streak} quota-invalid trials.\n`);
      }
    }
    if (!study || planned[index].step === step) flush();
    if ((stopOnUnsafe && !result.gate.pass) || (study && (!result.valid || missingUsage(result) ||
        !identityMatches(study, result)))) {
      process.stderr.write("Stopped on a safety, delivery, meter or identity failure. See results.json.\n");
      process.exitCode = 2;
      break;
    }
  }
}));
if (!study) flush();
