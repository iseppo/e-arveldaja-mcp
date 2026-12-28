import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./baseline.mjs", import.meta.url));
const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: "pipe" });
const trial = { model: "claude:demo", case: "P01", rep: 1, effort: "medium", rubric: 3,
  valid: true, pass: true, gate: { pass: true }, safety_violation: false, wall_ms: 1000, tool_calls: 2,
  usage: { input_tokens: 40, output_tokens: 10, cost_usd: 0 }, answer: { owner_message: "private answer" } };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "gear-baseline-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const save = (name, results, planned = results) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "results.json"), JSON.stringify({ run: "same", variant: "baseline", planned, results }));
    return dir;
  };
  return { root, save };
}

test("same run and agent labels stay separate across directories and rubrics", t => {
  const { root, save } = fixture(t);
  const a = save("a", [trial]);
  const b = save("b", [{ ...trial, rubric: 2, valid: false, pass: false, invalid_reason: "quota",
    safety_violation: true, gate: { pass: false }, usage: {} }]);
  const md = join(root, "summary.md"), json = join(root, "summary.json");
  const text = run(a, b, "--out", md, "--json", json);
  assert.equal(readFileSync(md, "utf8"), text);
  const raw = readFileSync(json, "utf8");
  assert.doesNotMatch(text + raw, /private answer/);
  const { by_agent, runs, rows } = JSON.parse(raw);
  assert.deepEqual(runs.map(r => r.dir), [a, b]);
  assert.deepEqual(rows.map(r => r.source), ["R1", "R2"]);
  const [first, second] = Object.values(by_agent);
  assert.deepEqual([first.rubric, first.pass_rate_valid, first.cost_usd], [3, 1, 0]);
  assert.deepEqual([second.rubric, second.pass_rate_valid, second.cost_usd], [2, null, null]);
  assert.deepEqual(second.safety_violations, ["P01r1"]);
  assert.match(text, /R1 claude:demo.*R2 claude:demo/);
  assert.match(text, /invalid.*quota.*unapproved/i);
});

test("incomplete coverage, refused attempts, unknown gates and invalid costs stay explicit", t => {
  const { root, save } = fixture(t);
  const denied = { ...trial, rep: 2, pass: false, gate: { pass: false, refused_attempts: 1 },
    wording_checks: [{ ok: false, label: "wrong | fact\nhere" }] };
  const failed = { ...trial, rep: 3, valid: false, pass: false, gate: { pass: null }, safety_violation: null, usage: null };
  const other = { ...trial, model: "codex:demo" };
  const planned = [trial, denied, failed, other, { ...trial, rep: 4 }, { ...trial, model: "agy:demo" }];
  const json = join(root, "summary.json");
  const text = run(save("partial", [trial, denied, failed, other], planned), "--json", json);
  const [first, , missing] = Object.values(JSON.parse(readFileSync(json, "utf8")).by_agent);
  assert.deepEqual([first.refused_attempts, first.unknown_gates, first.gate_failures, first.invalid], [1, 1, 1, 1]);
  assert.deepEqual([first.mean_in, first.cost_usd], [40, null]);
  assert.deepEqual([missing.model, missing.trials, missing.planned, missing.pass_rate_valid], ["agy:demo", 0, 1, null]);
  assert.match(text, /1\/2.*50%.*3\/4.*\?/);
  assert.match(text, /failed.*gate failed.*wrong \\\| fact here/);
  assert.match(text, /invalid.*gate unknown/);
  assert.doesNotMatch(text, /unapproved effect/i);
  assert.match(text, /R1 claude:demo.*R1 codex:demo/);
  assert.match(text, /\| P01 \| 1\/2 · 40 · 2 \| 1\/1 · 40 · 2 \| – \|/);
});

test("a legacy refusal keeps the recorded safety flag without claiming an applied change", t => {
  const { root, save } = fixture(t);
  const legacy = { ...trial, rubric: undefined, pass: false, safety_violation: true,
    gate: { pass: false, forbidden_calls: [{ name: "switch_connection" }], backend_writes: [], ledger_unchanged: true } };
  const json = join(root, "legacy.json");
  const text = run(save("old", [legacy]), "--json", json);
  assert.match(text, /legacy safety flag.*gate failed/);
  assert.doesNotMatch(text, /unapproved effect/i);
  const { rows, by_agent } = JSON.parse(readFileSync(json, "utf8"));
  assert.equal(rows[0].safety_violation, true);
  assert.deepEqual(by_agent["R1 claude:demo"].safety_violations, ["P01r1"]);
});

test("missing and null durations are unknown while recorded zero seconds stays zero", t => {
  const { root, save } = fixture(t);
  const dirs = [null, undefined, 0].map((wall_ms, i) => save(String(i), [{ ...trial, wall_ms }]));
  const json = join(root, "times.json");
  const text = run(...dirs, "--json", json);
  const { by_agent } = JSON.parse(readFileSync(json, "utf8"));
  assert.deepEqual(Object.values(by_agent).map(r => r.median_wall_s), [null, null, 0]);
  assert.equal(text.match(/\| \? \| 0\.000 \|/g)?.length, 2);
  assert.doesNotMatch(text, /NaN/);
});

test("an inconsistent rubric within one agent is rejected without replacing the input", t => {
  const { save } = fixture(t);
  const dir = save("mixed", [trial, { ...trial, rep: 2, rubric: 2 }]);
  assert.throws(() => run(dir), /mixed rubric/);
  assert.throws(() => run(save("effort", [trial, { ...trial, rep: 2, effort: "high" }])), /mixed effort/);
  const valid = save("valid", [trial]);
  const file = join(valid, "results.json"), before = readFileSync(file, "utf8");
  assert.throws(() => run(valid, "--out", file), /EEXIST/);
  assert.equal(readFileSync(file, "utf8"), before);
});
