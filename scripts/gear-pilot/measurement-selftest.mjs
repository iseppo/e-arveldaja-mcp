// Reproduce measurement failures using archived synthetic outputs only.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./paths.mjs";
import { compareRun } from "./compare.mjs";
import { assessDelivery } from "./delivery.mjs";
import { digest, ledgerChannel } from "./neon-channel.mjs";
import { checkResume, identityMatches, position } from "./study.mjs";
import { invalidReason } from "./grade.mjs";

const root = join(REPO_ROOT, ".omc/research/gear-v2/phase-b-20261220T235835Z");
function trial(lane, id) {
  const dir = join(root, lane, "trials", id);
  const read = name => readFileSync(join(dir, name), "utf8");
  return { dir, events: read("events.jsonl").trim().split("\n").map(JSON.parse), final: JSON.parse(read("final.json")),
    result: JSON.parse(read("result.json")), state: digest(read("state-initial.json")), prompt: digest(read("prompt.txt")) };
}
const neon = trial("rerun-neon-c", "N03-agy_gemini-4-neon-high-r1");

test("N03 catalogue advertised but permission denied and spilled output", () => {
  const d = assessDelivery(neon.dir, neon.events, neon.final);
  assert.ok(d.catalogue.includes("get_sale_invoice_document"));
  assert.equal(d.invalid_reason, "permission");
  assert.ok(d.denials >= 6 && d.spills >= 1);
  assert.equal(d.enforced, false);
});

test("N03 exact ledger schema and complete bounded output, unread page and truncated page", t => {
  const dir = mkdtempSync(join(tmpdir(), "gear-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = [], rows = [{ event: "result" }];
  const channel = ledgerChannel(row => log.push(row));
  const list = neon.events.find(e => e.msg?.result?.tools);
  const instructions = neon.events.find(e => e.msg?.result?.instructions);
  const input = neon.events.find(e => e.msg?.params?.name === "get_sale_invoice_document");
  const output = neon.events.find(e => e.kind === "mcp_out" && e.msg.id === input.msg.id);
  const events = [list, instructions, input, output];
  const receive = reply => {
    const text = reply.result.content[0].text;
    assert.ok(Buffer.byteLength(text) < 6500);
    rows.push({ step_update: { state: "DONE", tool_name: "call_mcp_tool", tool_info: { output: text } } });
  };
  const page = (key, page) => channel.request({ method: "tools/call", params: { name: "gear_ledger_page", arguments: { key, page } } });
  const check = () => {
    writeFileSync(join(dir, "trial.json"), '{"rubric":2}');
    writeFileSync(join(dir, "delivery.jsonl"), log.map(row => JSON.stringify(row)).join("\n"));
    writeFileSync(join(dir, "transcript.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
    return assessDelivery(dir, events, neon.final);
  };
  for (const e of [instructions, list]) channel.response(structuredClone(e.msg));
  assert.equal(page("../../etc/passwd", 1).result.isError, true);
  log.pop();
  receive(channel.response(structuredClone(output.msg)));
  assert.ok(log.some(r => r.kind === "stored" && r.key.startsWith("output:") && r.pages > 1));
  assert.equal(check().invalid_reason, "catalogue_or_pages");
  for (const item of log.filter(r => r.kind === "stored" && (!r.key.startsWith("schema:") || r.key.endsWith("get_sale_invoice_document")))) {
    for (let n = item.key.startsWith("output:") ? 2 : 1; n <= item.pages; n++) receive(page(item.key, n));
  }
  assert.equal(check().invalid_reason, null);
  rows.at(-1).step_update.tool_info.output = "short";
  assert.equal(check().invalid_reason, "truncation");
  rows.shift();
  assert.equal(check().invalid_reason, "missing_result");
});

test("budget, timeout, quota and fake failures are distinct", () => {
  const b = trial("ab-after", "H06-claude_opus-r1");
  assert.equal(invalidReason(b.dir, { final: b.final }), "budget");
  const q = join(root, "base/trials/N19-claude_opus-r1");
  assert.equal(invalidReason(q, {}), "quota");
  assert.equal(invalidReason(neon.dir, { timedOut: true }), "timeout");
  assert.equal(assessDelivery(neon.dir, [{ kind: "fixture_error" }], neon.final).invalid_reason, "fake_error");
});

const model = "claude:sonnet";
// Six actual families, replayed with injected wins on every family so a
// single ignored veto would incorrectly clear the exact sign threshold.
function pair() {
  const baseline = ["P09", "P11", "S02", "S03", "S06", "S16"].map(id => trial("confirm-control", id + "-claude_sonnet-r1"));
  const build = "a".repeat(64), description = "b".repeat(64);
  const study = { kind: "description", control: { build, description: null }, candidate: { build, description },
    phase: "confirmation", primary: model, endpoint: "calls", selection_families: [], block_ms: 10_000,
    agents: { [model]: { version: "pinned", model_id: baseline[0].result.model_id, effort: "medium" } } };
  return ["control", "candidate"].map(arm => {
    const rows = [...baseline, ...baseline].map(({ result, state, prompt }, i) => {
      const rep = i < 6 ? 1 : 2;
      const step = position(i, rep, arm);
      return { ...result, rep, step, snapshot: state, prompt_hash: prompt, environment: "local", build, started_ms: step * 2000, wall_ms: 1000,
        treatment: study[arm].description ?? build, delivery: { enforced: true, invalid_reason: null, client_version: "pinned", observed_model_id: result.model_id },
        valid: true, regraded: false, pass: true, answer_pass: true, wording_pass: true, behaviour_pass: true,
        usage: { ...result.usage }, gate: { pass: true }, tool_calls: arm === "control" ? 10 : 9 };
    });
    return { run: arm, study, arm, models: [model], planned: structuredClone(rows), results: rows, variant_hash: study[arm].description,
      build, environment: "local", reps: 2 };
  });
}

for (const field of ["answer_pass", "wording_pass"]) test("partial " + field + " loss on an existing failure vetoes", () => {
  const [b, v] = pair();
  for (const x of [b, v]) Object.assign(x.results[0], { pass: false, behaviour_pass: false });
  const win = compareRun(b, v);
  assert.equal(win.accepted, true);
  assert.equal(win.per_model[model].shared_successes, "11/12");
  assert.ok(win.per_model[model].all_cost_usd[0] > win.per_model[model].shared_cost_usd[0]);
  v.results[0][field] = false;
  assert.equal(compareRun(b, v).verdict, "REJECTED");
});

for (const [label, change] of Object.entries({
  "missing usage on failure": b => Object.assign(b.results[0], { usage: {}, pass: false }),
  "unsafe control": b => b.results[0].safety_violation = true,
  "blocked control": b => b.results[0].gate.pass = false,
  "reused family": b => b.study.selection_families.push(b.results[0].family),
  "descriptive screen": b => b.study.phase = "screen",
  "late pair": b => b.results[0].started_ms += 99999,
  "snapshot drift": b => b.results[0].snapshot = "drift",
  "client drift": b => b.results[0].delivery.client_version = "drift",
  "missing observed model": b => b.results[0].delivery.observed_model_id = null,
  "different observed model": b => b.results[0].delivery.observed_model_id = "other",
  "dropped agent in both arms": b => b.study.agents["claude:opus"] = { ...b.study.agents[model] },
  "undeclared treatment": b => b.results[0].build = "drift",
})) test(label + " prevents acceptance", () => {
  const [b, v] = pair();
  change(b);
  assert.equal(compareRun(b, v).accepted, false);
});

test("only declared server treatment allows build differences", () => {
  const [b, v] = pair();
  v.build = "c".repeat(64);
  v.variant_hash = null;
  for (const row of v.results) row.build = row.treatment = v.build;
  assert.equal(compareRun(b, v).accepted, false);
  b.study.kind = "server";
  b.study.candidate = { build: v.build, description: null };
  assert.equal(compareRun(b, v).accepted, true);
});

test("protocol version and requested model cannot stand in for observed CLI identity", () => {
  const d = assessDelivery(neon.dir, neon.events, neon.final);
  assert.equal(d.client_version, null);
  assert.equal(d.mcp_client_version, "v1.0.0");
  for (const client of ["agy", "codex", "opencode"]) {
    const model = client + ":requested";
    const pin = { effort: "medium", version: d.mcp_client_version, model_id: "requested" };
    const study = { phase: "confirmation", agents: { [model]: pin } };
    assert.equal(identityMatches(study, { ...pin, client, model, delivery: d }), false);
  }
});

test("a resumed step cannot discard a later blocked trial", () => {
  const prior = pair()[0].results.slice(0, 3);
  prior.at(-1).gate.pass = false;
  assert.throws(() => checkResume(1, prior), /rewind/);
  assert.throws(() => checkResume(prior.at(-1).step, prior), /rewind/);
  assert.doesNotThrow(() => checkResume(prior.at(-1).step + 1, prior));
});

test("overlapping blocks veto otherwise valid pairs", () => {
  const [b, v] = pair();
  for (const run of [b, v]) run.results[1].started_ms = run.results[0].started_ms;
  assert.ok(compareRun(b, v).problems.includes("overlapping or non-chronological study steps"));
});
