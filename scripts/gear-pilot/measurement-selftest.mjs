// Reproduce measurement failures on small synthetic trials. Nothing is read
// from a run archive; every trial directory is written to a temporary folder.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { compareRun } from "./compare.mjs";
import { assessDelivery } from "./delivery.mjs";
import { digest, ledgerChannel } from "./neon-channel.mjs";
import { checkResume, identityMatches, position } from "./study.mjs";
import { invalidReason } from "./grade.mjs";

const scratch = mkdtempSync(join(tmpdir(), "gear-measurement-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
function trialDir(name, files) {
  const dir = mkdtempSync(join(scratch, name + "-"));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

// A Neon (agy) trial shaped like phase-B N03: catalogue advertised over MCP,
// six client-side permission denials, one spilled step output, and one
// sale-invoice document reply too large for a single ledger page.
const tools = ["get_sale_invoice_document", "list_sale_invoices", "manage_sale_invoice"].map(name => ({
  name, description: "Synthetic " + name, inputSchema: { type: "object", properties: { id: { type: "integer" } } },
}));
const document = Array.from({ length: 300 }, (_, i) => `Rida ${i + 1}: arve ARV-${1000 + i}, summa ${(i * 7.5).toFixed(2)} EUR`).join("\n");
const neonEvents = [
  { kind: "mcp_in", msg: { jsonrpc: "2.0", id: 0, method: "initialize", params: { clientInfo: { name: "agy", version: "v1.0.0" } } } },
  { kind: "mcp_out", msg: { jsonrpc: "2.0", id: 0, result: { instructions: "Synthetic server instructions." } } },
  { kind: "mcp_in", msg: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
  { kind: "mcp_out", msg: { jsonrpc: "2.0", id: 1, result: { tools } } },
  { kind: "mcp_in", msg: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_sale_invoice_document", arguments: { id: 7 } } } },
  { kind: "mcp_out", msg: { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: document }] } } },
];
const denied = n => ({ step_update: { state: "ERROR", step_index: n, tool_name: "run_command",
  tool_info: { error: { message: "permission denied for run_command" } } } });
const neon = {
  dir: trialDir("N03-agy", {
    "trial.json": JSON.stringify({ client: "agy" }),
    "transcript.jsonl": jsonl([
      { event: "init", init: { model: "gemini-4-neon-high" } },
      ...[1, 2, 3, 4, 5, 6].map(denied),
      { step_update: { state: "DONE", step_index: 7, tool_name: "view_file", tool_info: { parameters: { path: "steps/3/output.txt" }, output: "x" } } },
      { event: "result" },
    ]),
  }),
  events: neonEvents,
  final: { client: "agy" },
};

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
  const empty = trialDir("H06-claude", {});
  assert.equal(invalidReason(empty, { final: { error: "error_max_budget_usd" } }), "budget");
  const q = trialDir("N19-claude", { "client-stderr.log": "API Error: 429 You have exceeded your quota for this period\n" });
  assert.equal(invalidReason(q, {}), "quota");
  assert.equal(invalidReason(neon.dir, { timedOut: true }), "timeout");
  assert.equal(assessDelivery(neon.dir, [{ kind: "fixture_error" }], neon.final).invalid_reason, "fake_error");
});

const model = "claude:sonnet";
const families = [["P09", "fx_pair", "guided"], ["P11", "external_text", "guided"], ["S02", "third_party", "guided-sales"],
  ["S03", "partial_payment", "guided-sales"], ["S06", "loan_interest", "standard"], ["S16", "changed_evidence", "guided"]];
// Six synthetic families (named after phase-B cases), replayed with injected wins on every family so a
// single ignored veto would incorrectly clear the exact sign threshold.
function pair(roster = families) {
  const baseline = roster.map(([id, family, profile], i) => ({
    result: { case: id, split: "held_out", family, profile, client: "claude", model_id: "claude-sonnet-5-5", model,
      effort: "medium", fixture: digest("fixture:" + id), agent: model, variant: "baseline", exit_code: 0, timed_out: false,
      wall_ms: 15000 + i * 1000, safety_violation: false,
      usage: { input_tokens: 40000 + i * 10000, uncached_input_tokens: 6000 + i * 100, output_tokens: 900 + i * 50,
        cost_usd: 0.04 + i * 0.01, num_turns: 2 + (i % 3), duration_ms: 9000 + i * 1000 } },
    state: digest("state:" + id), prompt: digest("prompt:" + id) }));
  const build = "a".repeat(64), description = "b".repeat(64);
  const study = { kind: "description", control: { build, description: null }, candidate: { build, description },
    cases: roster.map(([id]) => id), reps: 2,
    phase: "confirmation", primary: model, endpoint: "calls", selection_families: [], block_ms: 10_000,
    agents: { [model]: { version: "pinned", model_id: baseline[0].result.model_id, effort: "medium" } } };
  return ["control", "candidate"].map(arm => {
    const rows = [...baseline, ...baseline].map(({ result, state, prompt }, i) => {
      const rep = i < baseline.length ? 1 : 2;
      const step = position(i, rep, arm);
      return { ...result, rep, step, snapshot: state, prompt_hash: prompt, environment: "local", build, started_ms: step * 2000, wall_ms: 1000,
        treatment: study[arm].description ?? build, delivery: { enforced: true, invalid_reason: null, client_version: "pinned", observed_model_id: result.model_id },
        valid: true, regraded: false, pass: true, answer_pass: true, wording_pass: true, behaviour_pass: true,
        usage: { ...result.usage }, gate: { pass: true }, tool_calls: arm === "control" ? 10 : 9 };
    });
    return { run: arm, study, arm, models: [model], planned: structuredClone(rows), results: rows, variant_hash: study[arm].description,
      build, environment: "local", cases: [...study.cases], reps: 2 };
  });
}

test("M4: six family wins cannot hide S06 omitted from both confirmation arms", () => {
  const [b, v] = pair(["P01", "P03", "P05", "P07", "P09", "S01"].map(id => [id, id, "guided"]));
  const complete = compareRun(b, v);
  assert.equal(complete.accepted, true);
  assert.equal(complete.sign.p, 0.03125);
  b.study.cases.push("S06"); // Shared study. Each arm still plans and reports just six cases.
  for (const run of [b, v]) run.cases.push("S06");
  assert.equal(compareRun(b, v).verdict, "INCONCLUSIVE");
  for (const run of [b, v]) run.cases.pop();
  assert.equal(compareRun(b, v).verdict, "INCONCLUSIVE");
});

test("M4: enforce the frozen schedule independently of the reported trials", () => {
  for (const change of [
    b => delete b.study.cases,
    b => delete b.study.reps,
    b => delete b.planned,
    b => delete b.results,
    b => b.study.reps = 4,
    b => b.cases.pop(),
    b => b.reps = 4,
    b => b.study.cases.push(b.study.cases[0]),
    b => { for (const rows of [b.planned, b.results]) rows[0].case = "P01"; },
  ]) {
    const [b, v] = pair();
    change(b);
    assert.equal(compareRun(b, v).verdict, "INCONCLUSIVE");
  }
});

test("M4: cover every agent × case × repeat even when both arms have identical gaps", () => {
  const [b, v] = pair();
  const opus = "claude:opus";
  b.study.agents[opus] = { ...b.study.agents[model], model_id: "claude-opus" };
  for (const run of [b, v]) run.models.push(opus);
  for (const skip of [false, true]) {
    for (const run of [b, v]) {
      const rows = [];
      for (const rep of [1, 2]) for (const agent of run.models) {
        for (const row of run.results.filter(r => r.model === model && r.rep === rep)) {
          if (skip && agent === opus && row.case === "S06") continue;
          const step = position(rows.length, rep, run.arm);
          const model_id = run.study.agents[agent].model_id;
          rows.push({ ...row, model: agent, model_id, step, started_ms: step * 2000,
            delivery: { ...row.delivery, observed_model_id: model_id } });
        }
      }
      run.planned = structuredClone(rows);
      run.results = rows;
    }
    assert.equal(compareRun(b, v).verdict, skip ? "INCONCLUSIVE" : "ACCEPTED");
  }
});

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
