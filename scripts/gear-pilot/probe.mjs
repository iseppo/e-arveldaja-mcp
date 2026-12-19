#!/usr/bin/env node
// Fixture feasibility probe (no model): launches the offline server for one case
// and runs a scripted list of tool calls, printing each result.
//
//   node scripts/gear-pilot/probe.mjs <case> '<json array of [tool, args]>' [--variant file]
//
// Uses a fresh trial dir under the OS temp dir. Read-only by intent; the
// launcher still logs every backend attempt.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launcherCommand } from "./paths.mjs";

const [caseId, callsJson = "[]", ...rest] = process.argv.slice(2);
const variantIndex = rest.indexOf("--variant");
const trial = mkdtempSync(join(tmpdir(), `gear-probe-${caseId}-`));
writeFileSync(join(trial, "trial.json"), JSON.stringify({ case: caseId, variant: variantIndex >= 0 ? rest[variantIndex + 1] : null }));
const { command, args, env } = launcherCommand(trial);
const transport = new StdioClientTransport({ command, args, env: { ...process.env, ...env }, stderr: "inherit" });
const client = new Client({ name: "gear-probe", version: "0.0.1" });
await client.connect(transport);
console.log(`trial: ${trial}`);
const tools = await client.listTools();
console.log(`tools (${tools.tools.length}): ${tools.tools.map(t => t.name).join(", ")}`);
for (const [name, callArgs] of JSON.parse(callsJson.replaceAll("$WORK", join(trial, "work")))) {
  const result = await client.callTool({ name, arguments: callArgs });
  console.log(`\n=== ${name} ${JSON.stringify(callArgs)} ${result.isError ? "(ERROR)" : ""}`);
  console.log(result.content.map(c => c.text).join("\n"));
}
await client.close();
