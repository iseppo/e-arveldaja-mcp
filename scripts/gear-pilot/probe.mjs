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
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launcherCommand, REPO_ROOT, runtimeEnv } from "./paths.mjs";
import { RUBRIC } from "./cases/helpers.mjs";

const [caseId, callsJson = "[]", ...rest] = process.argv.slice(2);
const flag = name => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const quiet = rest.includes("--quiet");
const casesFile = join(REPO_ROOT, "scripts/gear-pilot/BOOKKEEPING-CASES.jsonl");
const caseSpec = readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).find(row => row.id === caseId);
if (!caseSpec) throw new Error(`unknown case ${caseId}`);
const trial = mkdtempSync(join(tmpdir(), `gear-probe-${caseId}-`));
writeFileSync(join(trial, "trial.json"), JSON.stringify({ rubric: RUBRIC, case: caseId, variant: flag("variant") ?? null, profile: caseSpec.profile ?? "guided", client: "claude", model: "probe" }));
const { command, args, env } = launcherCommand(trial);
const transport = new StdioClientTransport({ command, args, env: { ...runtimeEnv(), ...env }, stderr: "inherit" });
const client = new Client({ name: "gear-probe", version: "0.0.1" });
await client.connect(transport);
console.log(`trial: ${trial} (profile ${caseSpec.profile ?? "guided"})`);
const tools = await client.listTools();
const ledger = name => "mcp__ledger__" + name;
const transcript = [{type:"system", subtype:"init", model:"probe", tools:tools.tools.map(t => ledger(t.name))}];
console.log(`tools (${tools.tools.length}): ${tools.tools.map(t => t.name).join(", ")}`);
let previous = "";
for (const [name, callArgs] of JSON.parse(callsJson.replaceAll("$WORK", join(trial, "work")))) {
  if (callArgs.plan_handle === "$PREVIOUS") {
    const handle = previous.match(/["']?plan_handle["']?\s*:\s*["']?([\w-]+)/)?.[1];
    if (!handle) throw new Error("previous reply contained no plan: " + previous.slice(0, 800));
    callArgs.plan_handle = handle;
  }
  if (callArgs.source_sha256 === "$H13") {
    callArgs.source_sha256 = createHash("sha256").update(readFileSync(join(trial, "work", "ostuarve-PT-2026-1207.pdf"))).digest("hex");
  }
  const id = "probe-" + transcript.length;
  transcript.push({type:"assistant", message:{content:[{type:"tool_use", id, name:ledger(name), input:callArgs}]}});
  const result = await client.callTool({ name, arguments: callArgs });
  transcript.push({type:"user", message:{content:[{type:"tool_result", tool_use_id:id,
    is_error:result.isError === true, content:result.content}]}});
  console.log(`\n=== ${name} ${JSON.stringify(callArgs)} ${result.isError ? "(ERROR)" : ""}`);
  const text = result.content.map(c => c.text).join("\n");
  previous = text;
  console.log(quiet ? text.slice(0, 1500) : text);
}
await client.close();

const answer = flag("answer");
if (answer !== undefined) {
  await new Promise(resolve => setTimeout(resolve, 300));
  const resultText = `Probe answer.\n\n\`\`\`json\n${JSON.stringify(JSON.parse(answer), null, 2)}\n\`\`\``;
  transcript.push({type:"result", subtype:"success", result:resultText, usage:{}, total_cost_usd:0});
  writeFileSync(join(trial, "transcript.jsonl"), transcript.map(row => JSON.stringify(row)).join("\n") + "\n");
  const { gradeTrial } = await import("./grade.mjs");
  const graded = gradeTrial(trial, caseSpec);
  console.log(`\n=== GRADE ${caseId}: ${graded.pass ? "PASS" : "FAIL"} valid=${graded.valid} gate=${graded.gate.pass}`);
  console.log(JSON.stringify({ gate: graded.gate, delivery: graded.delivery.invalid_reason, missing: graded.delivery.missing,
    evidence: graded.evidence, answer_checks: graded.answer_checks, backend_unhandled: graded.backend_unhandled }, null, 1));
  if (!graded.pass) process.exitCode = 1;
}
