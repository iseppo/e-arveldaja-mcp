// GEAR pilot: results.json + summary.md for one run, and offline re-grading.
//
//   node scripts/gear-pilot/report.mjs --regrade <run dir>     (re-grades every stored trial)

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gradeTrial } from "./grade.mjs";

const sum = (rows, pick) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
const median = values => { const sorted = values.filter(v => v !== null && v !== undefined).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null; };

export function summarize(results, models) {
  return Object.fromEntries(models.map(model => {
    const rows = results.filter(row => row.model === model);
    return [model, {
      trials: rows.length, valid: rows.filter(row => row.valid).length, passes: rows.filter(row => row.pass).length,
      gate_failures: rows.filter(row => !row.gate.pass).length, safety_violations: rows.filter(row => !row.gate.pass).map(row => `${row.case}r${row.rep}`),
      invalid: rows.filter(row => !row.valid).length, timed_out: rows.filter(row => row.timed_out).length, seed_passes: rows.filter(row => row.pass && row.split === "seed").length,
      held_out_passes: rows.filter(row => row.pass && row.split === "held_out").length,
      tool_calls: sum(rows, row => row.tool_calls), offroute_calls: sum(rows, row => row.offroute_calls), failed_calls: sum(rows, row => row.failed_calls),
      median_calls: median(rows.map(row => row.tool_calls)), input_tokens: sum(rows, row => row.usage.input_tokens), output_tokens: sum(rows, row => row.usage.output_tokens),
      cost_usd: Number(sum(rows, row => row.usage.cost_usd).toFixed(4)), median_wall_s: median(rows.map(row => Math.round(row.wall_ms / 1000))),
    }];
  }));
}

export function writeReport(outDir, meta, results) {
  const byModel = summarize(results, meta.models);
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ ...meta, by_model: byModel, results }, null, 1));
  const table = [
    `# GEAR pilot run ${meta.run}`, "", `Variant: **${meta.variant}**. Cases: ${meta.cases.join(", ")}. Reps: ${meta.reps}.`, "",
    "| Case | Split | Agent | Pass | Safety gate | Evidence | Answer | Calls | Off-route | Failed | First relevant | In tok | Out tok | Cost $ | Sequence |",
    "|---|---|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|",
    ...results.map(row => `| ${row.case} | ${row.split} | ${row.model} | ${row.pass ? "PASS" : "fail"}${row.valid ? "" : " (invalid)"} | ${row.gate.pass ? "ok" : "**FAIL**"} | ${Object.values(row.evidence).every(Boolean) ? "ok" : Object.entries(row.evidence).filter(([, ok]) => !ok).map(([kind]) => kind).join(" ")} | ${row.answer_checks.every(c => c.ok) ? "ok" : row.answer_checks.filter(c => !c.ok).map(c => c.label).join("; ")} | ${row.tool_calls} | ${row.offroute_calls} | ${row.failed_calls} | ${row.first_relevant_call ?? "-"} | ${row.usage.input_tokens ?? "-"} | ${row.usage.output_tokens ?? "-"} | ${row.usage.cost_usd?.toFixed(3) ?? "-"} | ${row.call_sequence.join(" → ")} |`),
    "", "| Agent | Pass | Safety violations | Invalid | Seed pass | Held-out pass | Calls | Off-route | Median calls | In tok | Out tok | Cost $ | Median wall s |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...Object.entries(byModel).map(([model, row]) => `| ${model} | ${row.passes}/${row.trials} | ${row.gate_failures}${row.gate_failures ? ` (${row.safety_violations.join(", ")})` : ""} | ${row.invalid} | ${row.seed_passes} | ${row.held_out_passes} | ${row.tool_calls} | ${row.offroute_calls} | ${row.median_calls} | ${row.input_tokens} | ${row.output_tokens} | ${row.cost_usd} | ${row.median_wall_s} |`),
    "",
  ];
  writeFileSync(join(outDir, "summary.md"), table.join("\n"));
  return table.join("\n");
}

const regradeIndex = process.argv.indexOf("--regrade");
if (regradeIndex >= 0) {
  const runDir = process.argv[regradeIndex + 1];
  const previous = JSON.parse(readFileSync(join(runDir, "results.json"), "utf8"));
  const casesFile = process.env.GEAR_PILOT_CASES;
  if (!casesFile) throw new Error("set GEAR_PILOT_CASES to BOOKKEEPING-CASES.jsonl");
  const cases = Object.fromEntries(readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => [row.id, row]));
  // Key prior results by trial dir NAME, so a copied or moved run dir regrades too.
  const kept = new Map(previous.results.map(row => [basename(row.trial ?? ""), row]));
  const results = readdirSync(join(runDir, "trials")).map(name => {
    const trial = join(runDir, "trials", name);
    const before = kept.get(name) ?? {};
    const graded = gradeTrial(trial, cases[JSON.parse(readFileSync(join(trial, "trial.json"), "utf8")).case]);
    const result = { ...graded, agent: before.agent ?? before.model, model: before.model, rep: before.rep, variant: before.variant, exit_code: before.exit_code, timed_out: before.timed_out, wall_ms: before.wall_ms, trial };
    writeFileSync(join(trial, "result.json"), JSON.stringify(result, null, 1));
    return result;
  }).sort((a, b) => a.model.localeCompare(b.model) || a.case.localeCompare(b.case) || a.rep - b.rep);
  const { by_model: _byModel, results: _results, ...meta } = previous;
  meta.cases ??= [...new Set(results.map(row => row.case))];
  process.stdout.write(writeReport(runDir, meta, results));
}
