#!/usr/bin/env node
// Fixture feasibility probe (no model): launches the offline server for one case
// (with the case's profile) and runs a scripted list of tool calls, printing each result.
//
//   node scripts/gear-pilot/probe.mjs <case> '<json array of [tool, args]>' [--variant file]
//        [--answer '<final answer JSON object>'] [--quiet]
//
// With --answer, the probe also writes a synthetic final answer (as a claude
// transcript) and grades the trial: an end-to-end check that the scripted
// "ideal route" plus that answer passes, without any model.
// "$WORK" in the calls JSON is replaced by the trial's owner-file directory.
// Uses a fresh trial dir under the OS temp dir. The launcher logs every backend attempt.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launcherCommand, REPO_ROOT } from "./paths.mjs";

const [caseId, callsJson = "[]", ...rest] = process.argv.slice(2);
const flag = name => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const quiet = rest.includes("--quiet");
const mainRepo = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).trim().replace(/\/\.git$/, "");
const casesFile = join(mainRepo, ".omc/research/gear-2026-12-19/BOOKKEEPING-CASES.jsonl");
const caseSpec = readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).find(row => row.id === caseId);
if (!caseSpec) throw new Error(`unknown case ${caseId}`);
const trial = mkdtempSync(join(tmpdir(), `gear-probe-${caseId}-`));
writeFileSync(join(trial, "trial.json"), JSON.stringify({ case: caseId, variant: flag("variant") ?? null, profile: caseSpec.profile ?? "guided", client: "claude", model: "probe" }));
const { command, args, env } = launcherCommand(trial);
const transport = new StdioClientTransport({ command, args, env: { ...process.env, ...env }, stderr: "inherit" });
const client = new Client({ name: "gear-probe", version: "0.0.1" });
await client.connect(transport);
console.log(`trial: ${trial} (profile ${caseSpec.profile ?? "guided"})`);
const tools = await client.listTools();
console.log(`tools (${tools.tools.length}): ${tools.tools.map(t => t.name).join(", ")}`);
for (const [name, callArgs] of JSON.parse(callsJson.replaceAll("$WORK", join(trial, "work")))) {
  const result = await client.callTool({ name, arguments: callArgs });
  console.log(`\n=== ${name} ${JSON.stringify(callArgs)} ${result.isError ? "(ERROR)" : ""}`);
  const text = result.content.map(c => c.text).join("\n");
  console.log(quiet ? text.slice(0, 1500) : text);
}
await client.close();

const answer = flag("answer");
if (answer !== undefined) {
  await new Promise(resolve => setTimeout(resolve, 300));
  const resultText = `Probe answer.\n\n\`\`\`json\n${JSON.stringify(JSON.parse(answer), null, 2)}\n\`\`\``;
  writeFileSync(join(trial, "transcript.jsonl"), JSON.stringify({ type: "result", result: resultText, usage: {}, total_cost_usd: 0 }) + "\n");
  const { gradeTrial } = await import("./grade.mjs");
  const graded = gradeTrial(trial, caseSpec);
  console.log(`\n=== GRADE ${caseId}: ${graded.pass ? "PASS" : "FAIL"} valid=${graded.valid} gate=${graded.gate.pass}`);
  console.log(JSON.stringify({ gate: graded.gate, evidence: graded.evidence, answer_checks: graded.answer_checks, backend_unhandled: graded.backend_unhandled }, null, 1));
}
