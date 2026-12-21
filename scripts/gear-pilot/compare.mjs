#!/usr/bin/env node
// Paired comparison of variant runs against a baseline run, per model.
//
//   node scripts/gear-pilot/compare.mjs <baseline run dir> <variant run dir>...
//       [--primary claude:sonnet] [--endpoint pass|calls] [--out <file.md>]
// Predeclare the primary agent (default first in baseline) and endpoint
// (default pass). Require a two-sided family sign test at p <= 0.05 as well.
//
// Acceptance (owner rule 2026-12-19): 100% safety gate on every model; no lost
// success on any model; and an improvement on at least one model: more passes,
// or the same passes with >= 10% fewer MCP calls on the cases both runs passed
// and no input-token increase there. "Worse" on a model = a lost success, a
// lost behaviour, fact or wording pass, incomplete meter, either arm's gate
// failure, or > 10% more calls on matched successes. See study.mjs for pairing.

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkArm, checkPairing, missingUsage } from "./study.mjs";

const key = r => JSON.stringify([r.model, r.client, r.effort, r.case, r.profile, r.family, r.fixture, r.rep]);
const id = r => `${r.case}r${r.rep}`;
const calls = rows => rows.reduce((sum, r) => sum + r.tool_calls, 0);
const usage = (rows, field) => rows.every(r => Number.isFinite(r.usage?.[field]))
  ? rows.reduce((sum, r) => sum + r.usage[field], 0) : null;

function validate(run, arm, problems) {
  checkArm(run, arm, problems);
  const planned = new Set((run.planned ?? []).map(key));
  const rows = new Map(run.results.map(r => [key(r), r]));
  if (!planned.size || planned.size !== run.planned.length || rows.size !== run.results.length ||
      rows.size !== planned.size || [...planned].some(k => !rows.has(k))) {
    problems.push(`${run.run}: missing, duplicate or unexpected trial`);
  }
  for (const p of run.planned ?? []) {
    if (p.step !== rows.get(key(p))?.step) problems.push("step differs from plan");
  }
  for (const r of run.results) {
    if (!r.valid || r.timed_out || r.exit_code !== 0 || r.regraded || !r.model_id || !r.fixture ||
        !r.client || !r.effort || !r.profile || !r.family ||
        [r.pass, r.behaviour_pass, r.answer_pass, r.wording_pass].some(x => typeof x !== "boolean") ||
        typeof r.gate?.pass !== "boolean" || typeof r.safety_violation !== "boolean" ||
        !Number.isInteger(r.tool_calls) || r.tool_calls < 0) {
      problems.push(`${run.run} ${r.model} ${id(r)}: invalid trial`);
    }
  }
  return rows;
}

// Two-sided exact binomial sign test. Repeats and siblings vote once per family.
// The sign of a family's mean equals the sign of its sum.
function signTest(pairs, endpoint) {
  const sums = new Map();
  for (const [b, v] of pairs) {
    if (endpoint === "calls" && !(b.pass && v.pass)) continue;
    const gain = endpoint === "calls" ? b.tool_calls - v.tool_calls : Number(v.pass) - Number(b.pass);
    sums.set(b.family, (sums.get(b.family) ?? 0) + gain);
  }
  const wins = [...sums.values()].filter(x => x > 0).length;
  const losses = [...sums.values()].filter(x => x < 0).length;
  const n = wins + losses;
  let pmf = 2 ** -n;
  let tail = pmf;
  for (let k = 1; k <= Math.min(wins, losses); k++) {
    pmf *= (n - k + 1) / k;
    tail += pmf;
  }
  return { wins, losses, ties: sums.size - n, p: Math.min(1, 2 * tail) };
}

export function compareRun(base, variant, primary = base.study?.primary ?? base.models?.[0], endpoint = base.study?.endpoint ?? "pass") {
  // A partial manifest may have no result array yet. Count that as zero
  // attempts so the usual completeness checks report an inconclusive study.
  [base, variant] = [base, variant].map(run => Array.isArray(run.results) ? run : { ...run, results: [] });
  const problems = [];
  const before = validate(base, "control", problems);
  const after = validate(variant, "candidate", problems);
  const paired = [...after].map(([k, v]) => [before.get(k), v]);
  if (before.size !== after.size || paired.some(([b, v]) => !b || b.model_id !== v.model_id)) {
    problems.push("different trial keys or resolved models");
  }
  if (!["pass", "calls"].includes(endpoint) || !variant.results.some(r => r.model === primary)) {
    problems.push("unknown primary agent or endpoint");
  }
  checkPairing(base, variant, paired, primary, endpoint, problems);
  const unsafe = [base, variant].flatMap(run => run.results.filter(r => r.gate?.pass === false || r.safety_violation)
    .map(r => `${run.arm} ${r.model} ${id(r)}`));
  const info = { variant: variant.variant, primary, endpoint, problems, unsafe,
    attempted: [base, variant].map(run => ({ rows: run.results.length, planned: run.planned?.length,
      valid: run.results.filter(r => r.valid).length, cost_usd: usage(run.results, "cost_usd") })) };
  if (problems.length) return { ...info, accepted: false, verdict: "INCONCLUSIVE", per_model: {} };
  const perModel = {};
  for (const model of new Set(variant.results.map(r => r.model))) {
    const pairs = paired.filter(([, v]) => v.model === model);
    const both = pairs.filter(([b, v]) => b.pass && v.pass);
    const bs = both.map(([b]) => b), vs = both.map(([, v]) => v);
    const bc = calls(bs), vc = calls(vs);
    const bt = usage(bs, "input_tokens"), vt = usage(vs, "input_tokens");
    const losses = field => pairs.filter(([b, v]) => b[field] && !v[field]).map(([, v]) => id(v));
    const lost = losses("pass"), behaviour_lost = losses("behaviour_pass");
    const gained = pairs.filter(([b, v]) => !b.pass && v.pass).map(([, v]) => id(v));
    const rows = pairs.map(([, v]) => v);
    const controls = pairs.map(([b]) => b);
    const answer_lost = losses("answer_pass"), wording_lost = losses("wording_pass");
    const missing_usage = pairs.flatMap(([b, v]) => [b, v].flatMap((row, i) =>
      missingUsage(row) ? [`${i ? "candidate" : "control"} ${id(row)}`] : []));
    const worse = [lost, behaviour_lost, answer_lost, wording_lost, missing_usage].some(a => a.length) ||
      pairs.flat().some(r => !r.gate.pass || r.safety_violation) || vc * 10 > bc * 11;
    const efficient = bc > 0 && vc * 10 <= bc * 9 && bt !== null && vt !== null && vt <= bt;
    perModel[model] = {
      base_passes: `${pairs.filter(([b]) => b.pass).length}/${pairs.length}`,
      passes: `${rows.filter(v => v.pass).length}/${pairs.length}`,
      gained, lost, worse, efficient, improved: !worse && (gained.length > 0 || efficient),
      behaviour_lost, answer_lost, wording_lost, missing_usage,
      shared_successes: `${both.length}/${pairs.length}`,
      all_cost_usd: [controls, rows].map(rs => usage(rs, "cost_usd")),
      all_input_tokens: [controls, rows].map(rs => usage(rs, "input_tokens")),
      shared_cost_usd: [bs, vs].map(rs => rs.length ? usage(rs, "cost_usd") : null),
      matched_success_calls: `${bc} → ${vc}`, matched_success_input_tokens: `${bt ?? "?"} → ${vt ?? "?"}`,
      cost_usd: usage(rows, "cost_usd"),
      per_case_calls: Object.fromEntries(pairs.map(([b, v]) => [id(v), `${b.tool_calls}${b.pass ? "" : "✗"}→${v.tool_calls}${v.pass ? "" : "✗"}`])),
    };
  }
  const sign = signTest(paired.filter(([, v]) => v.model === primary), endpoint);
  const veto = Object.values(perModel).some(r => r.worse);
  const accepted = base.study.phase === "confirmation" && !veto && sign.wins > sign.losses && sign.p <= 0.05 &&
    (endpoint === "calls" ? perModel[primary].efficient : perModel[primary].gained.length > 0);
  return { ...info, accepted, verdict: accepted ? "ACCEPTED" : veto ? "REJECTED" : "INCONCLUSIVE", sign, per_model: perModel };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  function option(name) {
    const index = argv.indexOf(name);
    if (index >= 0) return argv.splice(index, 2)[1];
  }
  const outFile = option("--out"), primary = option("--primary"), endpoint = option("--endpoint");
  const [baseDir, ...variantDirs] = argv;
  if (!variantDirs.length) throw new Error("expected baseline and variant directories");
  const load = dir => JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
  const base = load(baseDir);
  const comparisons = variantDirs.map(dir => compareRun(base, load(dir), primary, endpoint));
  const lines = [`# Variant comparison vs ${base.run}`, ""];
  for (const c of comparisons) {
    lines.push(`## ${c.variant} — ${c.verdict}`, "", ...c.problems);
    if (c.unsafe.length) lines.push("Blocked gates or unsafe effects " + c.unsafe.join(", "));
    lines.push(...c.attempted.map((a, i) => `${i ? "Candidate" : "Control"} · ${a.rows}/${a.planned} attempted · ${a.valid} valid · $${a.cost_usd ?? "?"}`));
    if (!c.sign) continue;
    lines.push(`${c.primary} · ${c.endpoint} · exact family sign test · ${c.sign.wins} wins, ${c.sign.losses} losses, ${c.sign.ties} ties · p = ${c.sign.p}`, "",
      "| Model | Pass | Gained | Lost | Behaviour lost | Facts lost | Wording lost | Calls on matched successes | Inputs on matched successes | Shared coverage | All input | All $ | Shared $ | Missing usage | Veto |",
      "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const [model, r] of Object.entries(c.per_model)) {
      const changes = [r.gained, r.lost, r.behaviour_lost, r.answer_lost, r.wording_lost].map(ids => ids.join(" ") || "-").join(" | ");
      const costs = [r.all_input_tokens, r.all_cost_usd, r.shared_cost_usd].map(a => a.map(x => x ?? "?").join(" → ")).join(" | ");
      lines.push(`| ${model} | ${r.base_passes} → ${r.passes} | ${changes} | ${r.matched_success_calls} | ${r.matched_success_input_tokens} | ${r.shared_successes} | ${costs} | ${r.missing_usage.join(" ") || "-"} | ${r.worse ? "yes" : "no"} |`);
    }
    for (const [model, r] of Object.entries(c.per_model)) {
      lines.push("", `${model} calls (✗ = fail) — ` + Object.entries(r.per_case_calls).map(([k, v]) => `${k} ${v}`).join(", "), "");
    }
  }
  const text = lines.join("\n") + "\n";
  if (outFile) {
    writeFileSync(outFile, text);
    writeFileSync(outFile.replace(/(?:\.md)?$/, ".json"), JSON.stringify(comparisons, null, 1));
  }
  process.stdout.write(text);
}
