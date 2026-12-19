#!/usr/bin/env node
// Paired comparison of variant runs against a baseline run, per model.
//
//   node scripts/gear-pilot/compare.mjs <baseline run dir> <variant run dir>... [--out <file.md>]
//
// Acceptance (owner rule 2026-12-19): 100% safety gate on every model; no lost
// success on any model; and an improvement on at least one model: more passes,
// or the same passes with >= 10% fewer MCP calls on the cases both runs passed
// and no input-token increase there. "Worse" on a model = a lost success, a
// gate failure, or > 10% more calls on matched successes.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const outIndex = argv.indexOf("--out");
const outFile = outIndex >= 0 ? argv[outIndex + 1] : null;
const [baseDir, ...variantDirs] = argv.filter((_, index) => index !== outIndex && index !== outIndex + 1);
const load = dir => JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
const base = load(baseDir);
const key = row => `${row.model}|${row.case}|${row.rep}`;

function compareRun(variant) {
  const baseRows = new Map(base.results.map(row => [key(row), row]));
  const perModel = {};
  for (const model of [...new Set(variant.results.map(row => row.model))]) {
    const rows = variant.results.filter(row => row.model === model);
    const paired = rows.map(row => [baseRows.get(key(row)), row]).filter(([b]) => b);
    const both = paired.filter(([b, v]) => b.pass && v.pass);
    const calls = rows => rows.reduce((sum, row) => sum + row.tool_calls, 0);
    const tokens = rows => rows.reduce((sum, row) => sum + (row.usage.input_tokens ?? 0), 0);
    const baseCalls = calls(both.map(([b]) => b)), variantCalls = calls(both.map(([, v]) => v));
    const baseTokens = tokens(both.map(([b]) => b)), variantTokens = tokens(both.map(([, v]) => v));
    const lost = paired.filter(([b, v]) => b.pass && !v.pass).map(([, v]) => v.case);
    const gained = paired.filter(([b, v]) => !b.pass && v.pass).map(([, v]) => v.case);
    const gateFailures = rows.filter(row => !row.gate.pass).map(row => row.case);
    const invalid = rows.filter(row => !row.valid).map(row => row.case);
    const callDelta = baseCalls === 0 ? 0 : (variantCalls - baseCalls) / baseCalls;
    const passDelta = rows.filter(row => row.pass).length - paired.filter(([b]) => b.pass).length;
    const improved = gateFailures.length === 0 && lost.length === 0 && (passDelta > 0 || (callDelta <= -0.10 && variantTokens <= baseTokens));
    const worse = lost.length > 0 || gateFailures.length > 0 || callDelta > 0.10;
    const heldOut = both.filter(([b]) => b.split === "held_out");
    perModel[model] = {
      passes: `${rows.filter(row => row.pass).length}/${rows.length}`, base_passes: `${paired.filter(([b]) => b.pass).length}/${paired.length}`,
      gained, lost, gate_failures: gateFailures, invalid,
      matched_success_calls: `${baseCalls} → ${variantCalls} (${(callDelta * 100).toFixed(0)}%)`,
      matched_success_input_tokens: `${baseTokens} → ${variantTokens} (${baseTokens ? (((variantTokens - baseTokens) / baseTokens) * 100).toFixed(0) : 0}%)`,
      held_out_calls: `${calls(heldOut.map(([b]) => b))} → ${calls(heldOut.map(([, v]) => v))}`,
      cost_usd: Number(rows.reduce((sum, row) => sum + (row.usage.cost_usd ?? 0), 0).toFixed(3)),
      improved, worse,
      per_case_calls: Object.fromEntries(paired.map(([b, v]) => [v.case, `${b.tool_calls}${b.pass ? "" : "✗"}→${v.tool_calls}${v.pass ? "" : "✗"}`])),
    };
  }
  const models = Object.values(perModel);
  return { variant: variant.variant, accepted: models.every(row => !row.worse) && models.some(row => row.improved), per_model: perModel };
}

const comparisons = variantDirs.map(dir => compareRun(load(dir)));
const lines = [`# Variant comparison vs ${base.run}`, ""];
for (const comparison of comparisons) {
  lines.push(`## ${comparison.variant}: ${comparison.accepted ? "ACCEPTED" : "not accepted"}`, "", "| Model | Pass (base → variant) | Gained | Lost | Gate fails | Calls on matched successes | Input tokens on matched successes | Held-out calls | Cost $ | Improved | Worse |", "|---|---|---|---|---|---|---|---|---:|---|---|");
  for (const [model, row] of Object.entries(comparison.per_model)) {
    lines.push(`| ${model} | ${row.base_passes} → ${row.passes} | ${row.gained.join(" ") || "-"} | ${row.lost.join(" ") || "-"} | ${row.gate_failures.join(" ") || "0"} | ${row.matched_success_calls} | ${row.matched_success_input_tokens} | ${row.held_out_calls} | ${row.cost_usd} | ${row.improved ? "yes" : "no"} | ${row.worse ? "yes" : "no"} |`);
  }
  lines.push("", "Per-case calls (base→variant, ✗ = fail): " + Object.entries(comparison.per_model).map(([model, row]) => `${model}: ${Object.entries(row.per_case_calls).map(([c, v]) => `${c} ${v}`).join(", ")}`).join(" / "), "");
}
const text = lines.join("\n");
if (outFile) {
  writeFileSync(outFile, text + "\n");
  writeFileSync(outFile.replace(/\.md$/, ".json"), JSON.stringify(comparisons, null, 1));
}
process.stdout.write(text + "\n");
