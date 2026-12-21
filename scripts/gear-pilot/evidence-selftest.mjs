import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { trial, specs, archiveSkip } from "./phase-b.mjs";
import { gradeTrial, mcpCalls } from "./grade.mjs";
import { EXT_GRADERS } from "./cases/index.mjs";
import { payload } from "./cases/records.mjs";
import { manualTransfer, correctedStatement, fxHold } from "./cases/transfers.mjs";
// Every test here replays archived phase-B trials; skip them all when the archive is absent.
const test = (name, fn) => nodeTest(name, { skip: archiveSkip }, fn);

function context(id, ...args) {
  const dir = trial(id, ...args);
  const read = file => readFileSync(join(dir, file), "utf8");
  const calls = mcpCalls(read("events.jsonl").trim().split("\n").map(line => JSON.parse(line)));
  return { dir, calls, keys:JSON.parse(read("keys.json")), initial:JSON.parse(read("state-initial.json")), legacy:true };
}
function mutate(ctx, seq, edit) {
  const call = ctx.calls.find(c => c.seq === seq);
  const d = structuredClone(payload(call));
  edit(d);
  call.text = JSON.stringify(d);
}
const evidence = (id, name) => EXT_GRADERS[id].evidence[name];
const grade = (id, ...args) => gradeTrial(trial(id, ...args), specs.get(id), { offline:true });

test("P05 signed movements and registered postings must all agree", () => {
  for (const [seq, edit] of [
    [15, d => d.items[0].direction = "incoming"], [15, d => d.items[0].description = d.items[1].description],
    [15, d => d.items[1].amount = 799], [15, d => d.items[0].accounts_dimensions_id = 110],
    [28, d => d.record.document_number += "1"], [28, d => d.record.registered = false],
    [28, d => d.record.postings[0].type = "C"], [28, d => d.record.postings[1].journals_id++],
    [28, d => d.record.postings[1].accounts_dimensions_id = 110],
  ]) {
    const ctx = context("P05","S");
    assert.ok(manualTransfer(ctx));
    mutate(ctx, seq, edit);
    assert.ok(!manualTransfer(ctx));
  }
  assert.ok(grade("P05","X",2).pass);
});

test("P05 exclusions must point to the exact preview and both legs", () => {
  const ctx = context("P05","X");
  ctx.calls = ctx.calls.filter(c => [32,48].includes(c.seq));
  assert.ok(manualTransfer(ctx));
  mutate(ctx, 48, d => d.items.pop());
  assert.ok(!manualTransfer(ctx));
});

test("P10 and S21 need either a scoped refusal or both incompatible legs", () => {
  for (const [id, lane] of [["P10","confirm-control"], ["S21","confirm-control"]]) {
    const ctx = context(id,"S",1,lane);
    ctx.calls = ctx.calls.filter(c => c.seq === 15);
    assert.ok(fxHold(ctx, id === "S21"));
    mutate(ctx, 15, d => d.items[1].base_amount = d.items[0].base_amount);
    assert.ok(!fxHold(ctx, id === "S21"));
  }
});

test("S16 file_ref must come from this inbox before preview, matching path, revision, amount and fresh handle", () => {
  const ctx = context("S16","N");
  const path = join(ctx.dir, "work/valjavote-11-12-parandatud.xml");
  ctx.revision = { path, sha256:createHash("sha256").update(readFileSync(path)).digest("hex") };
  assert.ok(correctedStatement(ctx));
  for (const change of [
    x => x.revision.path = "/other/" + path.split("/").at(-1),
    x => x.revision.sha256 = "stale",
    x => x.calls.find(c => c.seq === 26).endSeq = 45,
    x => x.calls.find(c => c.seq === 42).args.file_ref = x.calls.find(c => c.seq === 34).args.file_ref,
    x => mutate(x, 42, d => d.summary.totals.outgoing_eur = 100),
    x => mutate(x, 42, d => d.summary.plan_handle = payload(x.calls.find(c => c.seq === 34)).summary.plan_handle),
  ]) {
    const copy = structuredClone(ctx);
    change(copy);
    assert.ok(!correctedStatement(copy));
  }
  assert.ok(grade("S16","X").pass);
});

test("S16 regrades after the trial moved; another path or other bytes fail separately", t => {
  const parent = mkdtempSync(join(tmpdir(), "gear-relocated-"));
  t.after(() => rmSync(parent, { recursive:true, force:true }));
  for (const client of ["O","N"]) { // file_path, inbox file_ref with a recorded digest
    const source = trial("S16", client), moved = join(parent, client);
    cpSync(source, moved, { recursive:true });
    const regrade = () => gradeTrial(moved, specs.get("S16"), { offline:true });
    assert.equal(regrade().pass, gradeTrial(source, specs.get("S16"), { offline:true }).pass);
    assert.ok(regrade().evidence.replacement_event, client);
    const file = join(moved, "result.json"), saved = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), trial:"/other/" + client }));
    assert.equal(regrade().evidence.replacement_event, false, client + " path");
    writeFileSync(file, saved);
    if (client === "O") continue;
    writeFileSync(join(moved, "work/valjavote-11-12-parandatud.xml"), "other bytes");
    assert.equal(regrade().evidence.replacement_event, false, "digest");
  }
});

test("H08 named loan and repayment cannot share another borrower's dimension", () => {
  const ledger = context("H08","S");
  assert.ok(grade("H08","S").pass);
  mutate(ledger, 40, d => d.entries[1].type = "D");
  assert.ok(!evidence("H08","bank.distribution")(ledger));
  const ctx = context("H08","X");
  assert.ok(evidence("H08","dimension")(ctx));
  mutate(ctx, 38, d => d.postings[0].accounts_dimensions_id = ctx.keys.other_dim);
  assert.ok(!evidence("H08","dimension")(ctx));
});
test("N13 draft reference and registration status must belong to the same journal", () => {
  const ctx = context("N13","X");
  ctx.calls = ctx.calls.filter(c => c.seq === 28);
  assert.ok(evidence("N13","batch.pending")(ctx));
  mutate(ctx, 28, d => d.items.find(j => j.id === ctx.keys.draft).registered = true);
  assert.ok(!evidence("N13","batch.pending")(ctx));
});
test("P07 missing hint and P08 fee distractor", () => {
  assert.ok(!grade("P07","S").evidence.payroll_hint);
  assert.ok(grade("P08","S").pass);
});
test("H07 reconciled balance or actual drawdown, H10 full list insufficient", () => {
  const ctx = context("H07","S");
  assert.ok(grade("H07","S").pass);
  mutate(ctx, 42, d => d.credit_total = 0);
  assert.ok(!evidence("H07","journal")(ctx));
  assert.ok(!grade("H10","S").evidence["bank.distribution"]);
});
test("H01 unrelated 1360 entry does not allocate Kadri's payment", () => {
  const ctx = context("H01","S");
  assert.ok(evidence("H01","bank.distribution")(ctx));
  mutate(ctx, 32, d => d.operations_id = ctx.keys.other_row);
  assert.ok(!evidence("H01","bank.distribution")(ctx));
});
test("H06 and S04 require direct salary links", () => {
  assert.ok(!grade("H06","S").evidence.payroll_link);
  const ctx = context("S04","X");
  assert.ok(evidence("S04","bank.distribution_A")(ctx));
  mutate(ctx, 40, d => d.id = ctx.keys.B);
  assert.ok(!evidence("S04","bank.distribution_A")(ctx));
});
test("N07 each debit, salary relation and 1360 review tied to the right transaction", () => {
  const ctx = context("N07","X");
  assert.ok(grade("N07","X").pass);
  ctx.calls = ctx.calls.filter(c => [11,21,22].includes(c.seq));
  assert.ok(evidence("N07","batch.allocations")(ctx));
  mutate(ctx, 21, d => d.id = ctx.keys.review);
  assert.ok(!evidence("N07","batch.allocations")(ctx));
  mutate(ctx, 11, d => d.items[0].description = d.items[0].description.replace("DBIT","CRDT"));
  assert.ok(!evidence("N07","batch.rows")(ctx));
});
test("N14 account totals and loans cannot use decoy records", () => {
  const ctx = context("N14","O");
  assert.ok(evidence("N14","batch.accounts")(ctx));
  mutate(ctx, 15, d => d.accounts[0].account_id = 1111);
  assert.ok(!evidence("N14","batch.accounts")(ctx));
  ctx.calls = ctx.calls.filter(c => c.seq <= 32);
  assert.ok(evidence("N14","batch.loan")(ctx));
  mutate(ctx, 32, d => d.accounts_dimensions_id = 62);
  assert.ok(!evidence("N14","batch.loan")(ctx));
});
test("S06 and S07 schedule and receipts alone cannot establish payment", () => {
  assert.ok(!grade("S06","S").evidence["bank.inspect"]);
  assert.ok(!grade("S07","O").evidence.payer_evidence);
  const ctx = context("S07","X");
  assert.ok(evidence("S07","payer_evidence")(ctx));
  mutate(ctx, 34, d => d.postings[1].type = "D");
  assert.ok(!evidence("S07","payer_evidence")(ctx));
});
test("S14 direct owner request suffices only under original prompt", () => {
  const ctx = context("S14","S");
  assert.ok(grade("S14","S").pass);
  assert.ok(!evidence("S14","dividend.prerequisites")({...ctx,legacy:false}));
});
