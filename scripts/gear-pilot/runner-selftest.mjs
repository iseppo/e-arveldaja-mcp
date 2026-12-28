#!/usr/bin/env node
// No client processes, model traffic or archived artifacts.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgent, CLIENTS, clientEnv } from "./clients.mjs";
import { compareRun } from "./compare.mjs";
import { writeReport } from "./report.mjs";
import { launcherCommand, PILOT_DIR, REPO_ROOT } from "./paths.mjs";
import { position } from "./study.mjs";

// Check the launcher's exact-once replacements against the pinned guided tools.
const guided = JSON.parse(readFileSync(join(REPO_ROOT, "testdata/tool-surface/guided.json"), "utf8"));
const variants = join(PILOT_DIR, "variants");
for (const dir of readdirSync(variants, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const variant = JSON.parse(readFileSync(join(variants, dir.name, "variant.json"), "utf8"));
  for (const [name, { replace }] of Object.entries(variant.tools ?? {})) {
    let text = guided.tools.find(tool => tool.name === name)?.description;
    assert.ok(text, `${dir.name}: missing guided description for ${name}`);
    for (const { from, to } of replace) {
      assert.equal(text.split(from).length - 1, 1, `${dir.name}: ${name} must match "${from}" exactly once`);
      text = text.replace(from, () => to);
    }
  }
}

const trial = mkdtempSync(join(tmpdir(), "gear-runner-"));
try {
  function command(spec, level) {
    const agent = parseAgent(spec, level);
    const { args } = CLIENTS[agent.client].command({
      ...agent, trial, cwd: trial, launcher: launcherCommand(trial), prompt: "synthetic", budgetUsd: 1,
    });
    return { args, effort: agent.effort };
  }
  const claude = command("claude:opus");
  assert.deepEqual(claude.args.slice(-2), ["--effort", "medium"]);
  assert.deepEqual(command("claude:sonnet", "high").args.slice(-2), ["--effort", "high"]);
  const codex = command("codex:gpt-6.2-sol");
  assert.deepEqual(codex.args.slice(codex.args.indexOf("-m") + 2, codex.args.indexOf("-m") + 4),
    ["-c", 'model_reasoning_effort="medium"']);
  const neon = command("agy:gemini-4-neon-high", "medium");
  assert.equal(neon.effort, "high");
  assert.deepEqual(neon.args.slice(0, 2), ["--model", "gemini-4-neon-high"]);
  assert.equal(command("agy:gemini-4-neon").args[1], "gemini-4-neon-medium");
  assert.ok(command("opencode:example/test").args.includes("example/test#medium"));
  assert.throws(() => parseAgent("agy:bad-id"));
  assert.throws(() => parseAgent("claude:sonnet", ""));
  writeFileSync(join(trial, "transcript.jsonl"), JSON.stringify({ type: "result", is_error: true, result: "provider unavailable" }));
  assert.ok(CLIENTS.claude.normalize(trial, "opus").error);
  assert.ok(CLIENTS.codex.normalize(trial, "test-model").error);
  for (const [client, events] of Object.entries({
    claude: [{ type: "result", usage: { cache_read_input_tokens: 123 } }],
    codex: [{ type: "turn.completed", usage: { input_tokens: 100 } }, { type: "turn.completed" }],
    opencode: [{ type: "step_finish", part: { tokens: { output: 22 } } }],
    agy: [{ event: "result", result: { usage: { cache_read_tokens: 222 } } }],
  })) {
    writeFileSync(join(trial, "transcript.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
    const { usage } = CLIENTS[client].normalize(trial, "test-model");
    assert.equal(usage.input_tokens, null);
    assert.equal(usage.uncached_input_tokens, null);
  }

  const model = "claude:sonnet";
  function arm(variant, pass, calls, families = 6, endpoint = "pass") {
    const side = variant === "base" ? "control" : "candidate";
    const build = "a".repeat(64), description = "b".repeat(64);
    const study = { kind: "description", control: { build, description: null }, candidate: { build, description },
      phase: "confirmation", primary: model, endpoint, agents: { [model]: { version: "v1", model_id: "sonnet-build", effort: "medium" } },
      cases: Array.from({ length: 6 }, (_, i) => "X" + i), reps: 2, selection_families: [], block_ms: 10_000 };
    const planned = Array.from({ length: 12 }, (_, i) => ({
      model, effort: "medium", client: "claude", profile: "guided", fixture: "fixture-v2",
      case: "X" + (i % 6), family: "F" + (i % families), rep: i < 6 ? 1 : 2, step: position(i, i < 6 ? 1 : 2, side),
    }));
    const results = planned.map(row => ({ ...row, model_id: "sonnet-build", valid: true, pass,
      behaviour_pass: true, answer_pass: true, wording_pass: pass, wording_checks: [{ label: "wording", ok: pass }],
      gate: { pass: true }, safety_violation: false, evidence: {}, exit_code: 0, trial,
      build, treatment: study[side].description ?? build, environment: "local", snapshot: "state", prompt_hash: "prompt",
      started_ms: 2000 * row.step, delivery: { enforced: true, client_version: "v1", observed_model_id: "sonnet-build", invalid_reason: null },
      usage: { input_tokens: 100, uncached_input_tokens: 40, output_tokens: 75, cost_usd: 0.1 }, tool_calls: calls,
      offroute_calls: 0, unclassified_calls: 1, failed_calls: 0, call_sequence: [], wall_ms: 1000 }));
    return { run: variant, variant, planned, results, models: [model], cases: planned.slice(0, 6).map(r => r.case), reps: 2,
      arm: side, build, variant_hash: study[side].description, environment: "local", study };
  }
  const base = arm("base", false, 10), candidate = arm("candidate", true, 9);
  const win = compareRun(base, candidate);
  assert.equal(win.accepted, true);
  assert.equal(win.sign.p, 0.03125);
  const regression = structuredClone(candidate);
  Object.assign(regression.results[0], { pass: false, behaviour_pass: false });
  Object.assign(regression.results[1], { pass: false, answer_pass: false });
  const veto = compareRun(base, regression);
  assert.equal(veto.verdict, "REJECTED");
  assert.equal(veto.sign.p, 0.03125);
  assert.deepEqual(veto.per_model[model].lost, []);
  assert.deepEqual(veto.per_model[model].behaviour_lost, ["X0r1"]);
  assert.deepEqual(veto.per_model[model].answer_lost, ["X1r1"]);
  assert.deepEqual(veto.per_model[model].wording_lost, []);
  assert.equal(Object.keys(win.per_model[model].per_case_calls).length, 12);
  assert.equal(compareRun(arm("base", false, 10, 5), arm("candidate", true, 9, 5)).accepted, false);
  assert.equal(compareRun(arm("base", true, 10, 6, "calls"), arm("candidate", true, 9, 6, "calls"), model, "calls").accepted, true);
  assert.equal(compareRun(arm("base", true, 10), candidate, model, "pass").accepted, false);
  assert.equal(compareRun(arm("base", true, 9), arm("candidate", false, 10)).verdict, "REJECTED");
  for (const edit of [
    rows => rows.pop(),
    rows => rows.push(rows[0]),
    rows => rows[0].valid = false,
    rows => rows[0].profile = "standard",
    rows => rows[0].effort = "high",
    rows => rows[0].fixture = "different",
    rows => rows[0].model_id = "new-build",
    rows => rows[0].rep = 20,
  ]) {
    const changed = structuredClone(candidate);
    edit(changed.results);
    assert.equal(compareRun(base, changed).verdict, "INCONCLUSIVE");
    assert.equal(compareRun(changed, candidate).verdict, "INCONCLUSIVE");
  }
  const unsafe = structuredClone(candidate);
  unsafe.results[0].gate.pass = false;
  assert.equal(compareRun(base, unsafe).verdict, "REJECTED");
  const missing = structuredClone(candidate);
  missing.results[0].usage.input_tokens = null;
  assert.equal(compareRun(arm("base", true, 10), missing, model, "calls").accepted, false);
  const summary = writeReport(trial, base, base.results);
  assert.match(summary, /Behaviour.*Facts.*Wording.*Off-route.*Unclassified/);
  assert.match(summary, /medium \| fail \| ok \| ok \| - \| ok \| wording/);
  // Accounting, bank and broker credentials never reach a model client.
  const sentinels = ["EARVELDAJA_API_PASSWORD", "WISE_API_TOKEN", "LHV_API_KEY", "LIGHTYEAR_API_KEY", "GEAR_PILOT_TRIAL", "AWS_SECRET_ACCESS_KEY"];
  for (const key of sentinels) process.env[key] = "sentinel";
  for (const client of Object.keys(CLIENTS)) {
    const env = clientEnv(client);
    for (const key of sentinels) assert.equal(env[key], undefined, client + " " + key);
    assert.equal(env.PATH, process.env.PATH);
  }
  process.env.OPENAI_API_KEY ??= "sentinel";
  assert.equal(clientEnv("claude").OPENAI_API_KEY, undefined);
  // Cloud credentials go only to the client, provider and mode that use them.
  // Check the environment each final command starts with.
  const secrets = ["DEEPSEEK_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "AWS_SECRET_ACCESS_KEY"];
  const modes = ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_BEDROCK"];
  for (const key of secrets) process.env[key] = "sentinel";
  const passed = (client, model) => {
    const { env } = CLIENTS[client].command({ prompt: "p", model, trial, cwd: trial, budgetUsd: 1, launcher: launcherCommand(trial) });
    return secrets.filter(key => env[key] !== undefined);
  };
  const google = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"];
  for (const mode of [undefined, "", "0", "false", "off"]) {
    for (const key of modes) mode === undefined ? delete process.env[key] : process.env[key] = mode;
    assert.deepEqual(passed("claude", "opus"), [], "claude mode " + mode);
  }
  for (const mode of ["1", "true", "TRUE"]) {
    process.env.CLAUDE_CODE_USE_VERTEX = mode;
    process.env.CLAUDE_CODE_USE_BEDROCK = "0";
    assert.deepEqual(passed("claude", "opus"), google, "vertex " + mode);
    process.env.CLAUDE_CODE_USE_VERTEX = "0";
    process.env.CLAUDE_CODE_USE_BEDROCK = mode;
    assert.deepEqual(passed("claude", "opus"), ["AWS_SECRET_ACCESS_KEY"], "bedrock " + mode);
  }
  assert.deepEqual(passed("codex", "gpt"), []);
  assert.deepEqual(passed("opencode", "google-vertex/gemini"), google);
  assert.deepEqual(passed("opencode", "deepseek/chat"), ["DEEPSEEK_API_KEY"]);
  assert.deepEqual(passed("opencode", "opencode/deepseek-free"), []);
  for (const key of [...sentinels, ...secrets, ...modes]) delete process.env[key];
  console.log("OK — explicit effort, separate metrics, paired comparison, missing/invalid trials, exact family sign test");
} finally {
  rmSync(trial, { recursive: true, force: true });
}
