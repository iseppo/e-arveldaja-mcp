#!/usr/bin/env node
// Descriptive cross-client report. Keep each run separate, even when names repeat.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { summarize } from "./report.mjs";

const { values, positionals: dirs } = parseArgs({
  allowPositionals: true, options: { out: { type: "string" }, json: { type: "string" } },
});
if (!dirs.length) throw new Error("baseline.mjs RUN... [--out FILE.md] [--json FILE.json]");

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
}

function reasons(r) {
  const failed = [...(r.effect_checks ?? r.gate.state_checks ?? []), ...(r.answer_checks ?? []), ...(r.wording_checks ?? [])];
  // Early graders recorded every failed gate, including refusals, as a safety violation.
  const legacyGate = r.rubric == null && !Array.isArray(r.gate.attempts);
  return [
    ...(!r.valid ? [r.invalid_reason ?? (r.timed_out ? "timeout" : "unknown reason")] : []),
    ...(r.safety_violation ? [legacyGate ? "legacy safety flag" : "unapproved effect"] : []),
    ...(r.gate.pass ? [] : [r.gate.pass === false ? "gate failed" : "gate unknown"]),
    ...failed.filter(c => !c.ok).map(c => c.label),
    ...Object.keys(r.evidence ?? {}).filter(k => !r.evidence[k]).map(k => "missing evidence " + k),
  ];
}

const runs = [], rows = [], byAgent = {}, cases = new Set();
for (const dir of dirs) {
  const data = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
  const source = "R" + (runs.length + 1);
  runs.push({ source, dir, run: data.run ?? basename(dir), variant: data.variant, build: data.build });
  const results = data.results.map(r => {
    const model = r.agent ?? r.model;
    if (!model || !r.case || typeof r.valid !== "boolean" || typeof r.pass !== "boolean" ||
        (r.pass && (!r.valid || !r.gate?.pass || r.safety_violation))) throw new Error(dir + ": inconsistent trial");
    return { ...r, model, gate: r.gate ?? { pass: null }, usage: r.usage ?? {} };
  });
  const roster = [...(data.planned ?? []), ...results];
  const models = [...new Set([...(data.models ?? []), ...roster.map(r => r.model)])];
  for (const id of [...(data.cases ?? []), ...roster.map(r => r.case)]) cases.add(id);
  const summary = summarize(results, models);
  for (const model of models) {
    const key = source + " " + model;
    const mine = roster.filter(r => r.model === model);
    const identity = field => {
      const observed = new Set(mine.map(r => r[field] ?? null));
      if (observed.size > 1) throw new Error(key + ": mixed " + field);
      return [...observed][0] ?? null;
    };
    const trials = results.filter(r => r.model === model);
    const inputs = trials.map(r => r.usage.input_tokens).filter(Number.isFinite);
    byAgent[key] = { ...summary[model], source, model, effort: identity("effort"), rubric: identity("rubric"),
      planned: data.planned?.filter(r => r.model === model).length ?? null,
      unknown_gates: trials.filter(r => r.gate.pass == null).length,
      median_wall_s: median(trials.map(r => Number.isFinite(r.wall_ms) ? Math.round(r.wall_ms / 1000) : null)),
      mean_in: inputs.length ? Math.round(inputs.reduce((a, b) => a + b) / inputs.length) : null,
      median_in: median(inputs), median_out: median(trials.map(r => r.usage.output_tokens)) };
    for (const r of trials) rows.push({ source, agent: key, case: r.case, rep: r.rep,
      status: !r.valid ? "invalid" : r.pass ? "pass" : "failed", reasons: reasons(r),
      gate: r.gate.pass ?? null, safety_violation: r.safety_violation ?? null,
      valid: r.valid, pass: r.pass, model_id: r.model_id, tool_calls: r.tool_calls, call_sequence: r.call_sequence, usage: r.usage });
  }
}

const lines = [];
function table(headers, body) {
  for (const cells of [headers, headers.map(() => "---"), ...body]) {
    lines.push("| " + cells.map(c => String(c ?? "?").replaceAll("|", "\\|").replace(/[\r\n]+/g, " ")).join(" | ") + " |");
  }
  lines.push("");
}

table(["Source", "Run", "Directory", "Variant"], runs.map(r => [r.source, r.run, r.dir, r.variant]));
const agents = Object.keys(byAgent);
table(["Agent", "Effort", "Rubric", "Pass/valid", "Pass %", "Attempted/planned", "Invalid", "Gate failures", "Unknown gates",
  "Safety flags", "Recorded refusals", "Mean in", "Median in", "Median out", "Median calls", "Median wall s", "Cost $"],
  Object.entries(byAgent).map(([key, s]) => [key, s.effort, s.rubric, s.passes + "/" + s.valid,
    s.pass_rate_valid === null ? null : Math.round(100 * s.pass_rate_valid) + "%", s.trials + "/" + (s.planned ?? "?"),
    s.invalid, s.gate_failures, s.unknown_gates, s.safety_violations.join(", ") || 0, s.refused_attempts,
    s.mean_in, s.median_in, s.median_out, s.median_calls, s.median_wall_s, s.cost_usd?.toFixed(3)]));

lines.push("Pass/valid · median input tokens · median calls. ⚠ marks a recorded safety flag.", "");
table(["Case", ...agents], [...cases].sort().map(id => [id, ...agents.map(agent => {
  const list = rows.filter(r => r.agent === agent && r.case === id);
  if (!list.length) return "–";
  const valid = list.filter(r => r.status !== "invalid");
  const score = valid.filter(r => r.status === "pass").length + "/" + valid.length;
  return [score + (list.some(r => r.safety_violation) ? " ⚠" : ""),
    median(list.map(r => r.usage.input_tokens)) ?? "?", median(list.map(r => r.tool_calls)) ?? "?"].join(" · ");
})]));
table(["Agent", "Case", "Rep", "Status", "Reason", "Calls"], rows.filter(r => r.status !== "pass")
  .map(r => [r.agent, r.case, r.rep, r.status, r.reasons.join("; "), r.call_sequence?.join(" → ")]));
const text = lines.join("\n");
if (values.out) writeFileSync(values.out, text, { flag: "wx" });
if (values.json) writeFileSync(values.json, JSON.stringify({ runs, by_agent: byAgent, rows }, null, 1), { flag: "wx" });
process.stdout.write(text);
