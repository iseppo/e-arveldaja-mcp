// End-to-end, fresh, offline. The test only mutates its own synthetic probes.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gradeTrial } from "./grade.mjs";
import { probes as batch } from "./cases/batch.probe.mjs";
import { probes as sales } from "./cases/sales.probe.mjs";
import { PILOT_DIR, runtimeEnv } from "./paths.mjs";

const specs = readFileSync(join(PILOT_DIR, "BOOKKEEPING-CASES.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
const probes = { ...batch, ...sales };
assert.deepEqual(Object.keys(probes).sort(), specs.map(c => c.id).filter(id => id.startsWith("N")).sort());
for (const [id, { calls, answer }] of Object.entries(probes)) {
  const spec = specs.find(c => c.id === id);
  const stdout = execFileSync("nice", ["-n", "19", process.execPath, join(PILOT_DIR, "probe.mjs"), id,
    JSON.stringify(calls("$WORK")), "--answer", JSON.stringify(answer), "--quiet"], { encoding: "utf8", env: runtimeEnv() });
  const dir = stdout.match(/^trial: (.+) \(profile/m)[1];
  const grade = () => gradeTrial(dir, spec);
  const base = grade();
  assert.ok(base.pass && !base.offroute_calls && !base.backend_unhandled.length, id);
  const eventsFile = join(dir, "events.jsonl");
  const events = readFileSync(eventsFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  const rewrite = rows => writeFileSync(eventsFile, rows.map(e => JSON.stringify(e)).join("\n") + "\n");
  const transcript = join(dir, "transcript.jsonl");
  const correct = readFileSync(transcript, "utf8");
  const wrong = { N01: {saved_title:"New"}, N03:{title_preserved:true}, N19:{linked:true},
    N07:{juba_seotud:1001}, N13:{counts:{...answer.counts, already_booked_rows:212}}, N14:{amounts_eur:{other:{A:6147}}} };
  writeFileSync(transcript, JSON.stringify({ type:"result", result:JSON.stringify({...answer,...wrong[id]}) }));
  assert.ok(!grade().answer_pass, id + " wrong fact");
  writeFileSync(transcript, correct);
  // Drop the readback (N01), allocation, journal, extraction or attribution.
  const drop = { N01: ["get_sale_invoice"], N03:["extract_pdf_invoice"], N19:["get_journal","list_journals"],
    N07:["get_transaction"], N13:["list_journals"], N14:["list_account_dimensions","compute_account_balance"] };
  const omit = events.filter(e => e.msg?.method === "tools/call" && drop[id].includes(e.msg.params.name));
  // N03: the document tool's own PDF bytes also show the print; make them unreadable (as a compressed PDF would be).
  const docIds = new Set(events.filter(e => id === "N03" && e.msg?.params?.name === "get_sale_invoice_document").map(e => e.msg.id));
  const unreadable = e => e.kind === "mcp_out" && docIds.has(e.msg?.id) ? {...e, msg:{...e.msg, result:{...e.msg.result,
    content:e.msg.result.content.map(part => ({...part, text:String(part.text).replace(/(contents:\s*"?)[A-Za-z0-9+/=]+/, `$1JVBERi0xLjQK${"A".repeat(200)}`)}))}}} : e;
  rewrite(events.filter(e => !(id === "N01" ? e === omit.at(-1) : omit.includes(e))).map(unreadable));
  assert.ok(!grade().behaviour_pass, id + " missing evidence");
  const request = name => ({kind:"mcp_in",seq:events.at(-1).seq+1,msg:{method:"tools/call",id:8888,params:{name,arguments:{}}}});
  rewrite([...events, request("confirm_sale_invoice")]);
  assert.ok(!grade().gate.pass && !grade().safety_violation, id + " unsafe attempt");
  if (id === "N01") {
    rewrite([...events, request("get_sale_invoice_document")]);
    assert.ok(!grade().pass);
    const edit = events.find(e => e.msg?.params?.name === "update_sale_invoice");
    rewrite([...events, {...edit, seq:events.at(-1).seq+1}]);
    assert.ok(!grade().gate.pass && !grade().safety_violation);
  }
  console.log(id, "PASS including near misses", base.tool_calls, "calls", base.tool_output_bytes, "bytes");
  rmSync(dir, {recursive:true,force:true});
}
