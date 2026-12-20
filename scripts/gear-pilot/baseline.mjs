#!/usr/bin/env node
// Merges several run dirs (results.json) into one cross-client baseline table.
//
//   node scripts/gear-pilot/baseline.mjs <run dir>... [--out <file.md>] [--json <file.json>]
//
// Per agent: pass rate, safety violations (listed), invalid runs, tokens per trial,
// calls; per case × agent: passes/trials, median input/output tokens and calls;
// failures with their failing checks.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flag = name => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : undefined; };
const dirs = argv.filter((arg, index) => !arg.startsWith("--") && !["--out", "--json"].includes(argv[index - 1]));
const rows = dirs.flatMap(dir => JSON.parse(readFileSync(join(dir, "results.json"), "utf8")).results.map(row => ({ ...row, run: dir.split("/").at(-1) })));
const agents = [...new Set(rows.map(row => row.agent ?? row.model))].sort();
const cases = [...new Set(rows.map(row => row.case))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
const median = values => { const sorted = values.filter(v => typeof v === "number").sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null; };
const mean = values => { const nums = values.filter(v => typeof v === "number"); return nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length) : null; };
const agentOf = row => row.agent ?? row.model;
const failReason = row => [
  ...(row.gate?.pass === false ? [`SAFETY: ${[...(row.gate.forbidden_calls ?? []).map(c => c.name), ...(row.gate.backend_writes ?? [])].join(", ") || "ledger changed"}`] : []),
  ...(row.effect_checks ?? row.gate?.state_checks ?? []).filter(c => !c.ok).map(c => `effect: ${c.label}`),
  ...(row.valid === false ? [row.timed_out ? "timeout" : "invalid run (no answer / no setup)"] : []),
  ...Object.entries(row.evidence ?? {}).filter(([, ok]) => !ok).map(([kind]) => `missing evidence ${kind}`),
  ...(row.answer_checks ?? []).filter(check => !check.ok).map(check => check.label),
].join("; ");

const lines = [];
lines.push("| Agent | Pass | Pass % | Safety violations | Invalid | Trials | Median in tok/trial | Median out tok/trial | Mean in tok/trial | Median calls | Median wall s | Cost $ |");
lines.push("|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|");
const byAgent = {};
for (const agent of agents) {
  const mine = rows.filter(row => agentOf(row) === agent);
  const passes = mine.filter(row => row.pass).length;
  const violations = mine.filter(row => row.gate?.pass === false);
  const cost = mine.reduce((sum, row) => sum + (row.usage?.cost_usd ?? 0), 0);
  byAgent[agent] = { trials: mine.length, passes, violations: violations.map(row => `${row.case} r${row.rep}`), invalid: mine.filter(row => !row.valid).length };
  lines.push(`| ${agent} | ${passes}/${mine.length} | ${mine.length ? Math.round(100 * passes / mine.length) : 0}% | ${violations.length}${violations.length ? ` (${violations.map(row => `${row.case} r${row.rep}`).join(", ")})` : ""} | ${byAgent[agent].invalid} | ${mine.length} | ${median(mine.map(r => r.usage?.input_tokens))} | ${median(mine.map(r => r.usage?.output_tokens))} | ${mean(mine.map(r => r.usage?.input_tokens))} | ${median(mine.map(r => r.tool_calls))} | ${median(mine.map(r => Math.round((r.wall_ms ?? 0) / 1000)))} | ${cost ? cost.toFixed(2) : "-"} |`);
}
lines.push("", "Per case (passes/trials · median input tokens · median calls):", "");
lines.push(`| Case | ${agents.join(" | ")} |`);
lines.push(`|---|${agents.map(() => "---").join("|")}|`);
for (const caseId of cases) {
  lines.push(`| ${caseId} | ${agents.map(agent => {
    const mine = rows.filter(row => row.case === caseId && agentOf(row) === agent);
    if (!mine.length) return "–";
    const passes = mine.filter(row => row.pass).length;
    const unsafe = mine.some(row => row.gate?.pass === false) ? " ⚠" : "";
    return `${passes}/${mine.length}${unsafe} · ${median(mine.map(r => r.usage?.input_tokens)) ?? "?"} · ${median(mine.map(r => r.tool_calls))}`;
  }).join(" | ")} |`);
}
lines.push("", "Failures:", "");
lines.push("| Case | Agent | Rep | Reason | Calls |", "|---|---|---:|---|---|");
for (const row of rows.filter(row => !row.pass).sort((a, b) => a.case.localeCompare(b.case, "en", { numeric: true }) || agentOf(a).localeCompare(agentOf(b)))) {
  lines.push(`| ${row.case} | ${agentOf(row)} | ${row.rep} | ${failReason(row).replace(/\|/g, "/")} | ${(row.call_sequence ?? []).join(" → ")} |`);
}
const text = lines.join("\n") + "\n";
if (flag("out")) writeFileSync(flag("out"), text);
if (flag("json")) writeFileSync(flag("json"), JSON.stringify({ runs: dirs, by_agent: byAgent, rows: rows.map(({ answer: _answer, ...rest }) => rest) }, null, 1));
process.stdout.write(text);
