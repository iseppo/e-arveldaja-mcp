// GEAR pilot: results.json + summary.md for one run, and offline re-grading.
//
//   node scripts/gear-pilot/report.mjs --regrade <run dir> --out <new dir>

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeTrial } from "./grade.mjs";

const sum = (rows, pick) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
const total = (rows, key) => rows.length && rows.every(r => Number.isFinite(r.usage[key])) ? sum(rows, r => r.usage[key]) : null;
const median = values => { const sorted = values.filter(v => v !== null && v !== undefined).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null; };

export function summarize(results, models) {
  return Object.fromEntries(models.map(model => {
    const rows = results.filter(row => row.model === model);
    return [model, {
      trials: rows.length, valid: rows.filter(row => row.valid).length, passes: rows.filter(row => row.pass).length,
      behaviour_passes: rows.filter(row => row.behaviour_pass).length,
      answer_passes: rows.filter(row => row.answer_pass).length,
      wording_passes: rows.filter(row => row.wording_pass).length,
      unclassified_calls: sum(rows, row => row.unclassified_calls),
      gate_failures: rows.filter(row => row.gate.pass === false).length,
      safety_violations: rows.filter(row => row.safety_violation).map(row => `${row.case}r${row.rep}`),
      refused_attempts: sum(rows, row => row.gate.refused_attempts),
      backend_unhandled: sum(rows, row => row.backend_unhandled?.length),
      denials: sum(rows, row => row.delivery?.denials), spills: sum(rows, row => row.delivery?.spills),
      truncations: sum(rows, row => row.delivery?.truncations),
      invalid: rows.filter(row => !row.valid).length,
      invalid_reasons: Object.fromEntries([...new Set(rows.filter(row => !row.valid).map(row => row.invalid_reason ?? "unknown"))]
        .map(reason => [reason, rows.filter(row => !row.valid && (row.invalid_reason ?? "unknown") === reason).length])),
      pass_rate_valid: rows.some(row => row.valid) ? rows.filter(row => row.pass).length / rows.filter(row => row.valid).length : null, timed_out: rows.filter(row => row.timed_out).length, seed_passes: rows.filter(row => row.pass && row.split === "seed").length,
      held_out_passes: rows.filter(row => row.pass && row.split === "held_out").length,
      tool_calls: sum(rows, row => row.tool_calls), offroute_calls: sum(rows, row => row.offroute_calls), failed_calls: sum(rows, row => row.failed_calls),
      median_calls: median(rows.map(row => row.tool_calls)), input_tokens: total(rows, "input_tokens"), output_tokens: total(rows, "output_tokens"),
      cost_usd: total(rows, "cost_usd"), median_wall_s: median(rows.map(row => Math.round(row.wall_ms / 1000))),
    }];
  }));
}

export function writeReport(outDir, meta, results) {
  const byModel = summarize(results, meta.models);
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ ...meta, by_model: byModel, results }, null, 1));
  const checks = (pass, rows) => pass ? "ok" : rows?.filter(c => !c.ok).map(c => c.label).join("; ") || "fail";
  const line = cells => "| " + cells.map(c => String(c ?? "-").replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ") + " |";
  const trials = ["Case", "Rep", "Split", "Agent", "Effort", "Pass", "Safety gate", "Behaviour", "Evidence missing", "Facts", "Wording", "Calls", "Off-route", "Unclassified", "Failed", "First relevant", "In tok", "Out tok", "Cost $", "Sequence"];
  const summary = ["Agent", "Pass/valid", "Attempted/planned", "Safety violations", "Refused", "Behaviour", "Facts", "Wording", "Invalid", "Seed pass", "Held-out pass", "Calls", "Off-route", "Unclassified", "Unhandled", "Denials", "Spills", "Truncations", "Median calls", "In tok", "Out tok", "Cost $", "Median wall s"];
  const table = [
    `# GEAR pilot run ${meta.run}`, "", `Variant: **${meta.variant}**. Cases: ${meta.cases.join(", ")}. Reps: ${meta.reps}.`, "",
    line(trials), line(trials.map(() => "---")),
    ...results.map(r => line([
      r.case, r.rep, r.split, r.model, r.effort, (r.pass ? "PASS" : "fail") + (r.valid ? "" : " (invalid)"),
      r.gate.pass === null ? "unknown" : r.gate.pass ? "ok" : "**FAIL**", r.behaviour_pass ? "ok" : "fail",
      Object.entries(r.evidence).filter(([, ok]) => !ok).map(([kind]) => kind).join(" ") || "-",
      checks(r.answer_pass, r.answer_checks), checks(r.wording_pass, r.wording_checks),
      r.tool_calls, r.offroute_calls, r.unclassified_calls, r.failed_calls, r.first_relevant_call,
      r.usage.input_tokens, r.usage.output_tokens, r.usage.cost_usd?.toFixed(3), r.call_sequence.join(" → "),
    ])),
    "", line(summary), line(summary.map(() => "---")),
    ...Object.entries(byModel).map(([model, r]) => line([
      model, `${r.passes}/${r.valid}`, `${r.trials}/${meta.planned?.filter(p => p.model === model).length ?? "?"}`,
      r.safety_violations.join(", ") || 0, r.refused_attempts, r.behaviour_passes, r.answer_passes,
      r.wording_passes, r.invalid, r.seed_passes, r.held_out_passes, r.tool_calls, r.offroute_calls,
      r.unclassified_calls, r.backend_unhandled, r.denials, r.spills, r.truncations,
      r.median_calls, r.input_tokens, r.output_tokens, r.cost_usd, r.median_wall_s,
    ])), "",
  ];
  writeFileSync(join(outDir, "summary.md"), table.join("\n"));
  return table.join("\n");
}

const regradeIndex = process.argv.indexOf("--regrade");
if (regradeIndex >= 0 && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runDir = process.argv[regradeIndex + 1];
  const out = process.argv.indexOf("--out");
  if (out < 0 || !process.argv[out + 1]) throw new Error("supply a new --out directory to preserve the original measurements");
  const destination = resolve(process.argv[out + 1]);
  const previous = JSON.parse(readFileSync(join(runDir, "results.json"), "utf8"));
  const casesFile = process.env.GEAR_PILOT_CASES;
  if (!casesFile) throw new Error("set GEAR_PILOT_CASES to BOOKKEEPING-CASES.jsonl");
  const cases = Object.fromEntries(readFileSync(casesFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => [row.id, row]));
  // Key prior results by trial dir NAME, so a copied or moved run dir regrades too.
  const kept = new Map(previous.results.map(row => [basename(row.trial ?? ""), row]));
  const results = readdirSync(join(runDir, "trials")).map(name => {
    const trial = join(runDir, "trials", name);
    const before = kept.get(name) ?? {};
    const graded = gradeTrial(trial, cases[JSON.parse(readFileSync(join(trial, "trial.json"), "utf8")).case], { offline: true });
    const result = { ...before, ...graded, trial, regraded: true };
    if (before.timed_out || before.exit_code !== 0) Object.assign(result, { valid: false, pass: false, score: 0, behaviour_pass: false,
      invalid_reason: graded.invalid_reason ?? before.invalid_reason ?? "missing_result" });
    return result;
  }).sort((a, b) => a.model.localeCompare(b.model) || a.case.localeCompare(b.case) || a.rep - b.rep);
  const { by_model: _byModel, results: _results, ...meta } = previous;
  meta.cases ??= [...new Set(results.map(row => row.case))];
  mkdirSync(destination);
  process.stdout.write(writeReport(destination, meta, results));
}
