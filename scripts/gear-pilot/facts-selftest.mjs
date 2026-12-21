// Run from the checkout with the unmodified synthetic phase-B archive.
// Only read answers, saved keys and the old prompts. No replay or writes.
import { strict as assert } from "node:assert";
import { test as nodeTest } from "node:test";
import { readFileSync } from "node:fs";
import { EXT_GRADERS } from "./cases/index.mjs";
import { asksBase, noApprovedPair, payrollAnswer } from "./cases/facts.mjs";
import { hasIds, told } from "./cases/helpers.mjs";
import { pathToFileURL } from "node:url";
import { root as archiveRoot, archiveSkip } from "./phase-b.mjs";
// Every test here replays archived phase-B trials; skip them all when the archive is absent.
const test = (name, fn) => nodeTest(name, { skip: archiveSkip }, fn);

const root = pathToFileURL(archiveRoot + "/");
const cases = readFileSync(new URL("BOOKKEEPING-CASES.jsonl", import.meta.url), "utf8").trim().split("\n").map(JSON.parse);
const model = { O: "claude_opus", S: "claude_sonnet", X: "codex_gpt-6.2-sol", N: "agy_gemini-4-neon-high" };
function trial(id, client, repeat = 1, lane = {
  O: "base", N: /^[PH]/.test(id) ? "rerun-neon" : "rerun-neon-c", X: "rerun-sol", S: "rerun-sonnet",
}[client]) {
  const read = name => readFileSync(new URL(lane + "/trials/" + id + "-" + model[client] + "-r" + repeat + "/" + name, root), "utf8");
  const answer = JSON.parse(read("result.json")).answer;
  const ctx = { keys: JSON.parse(read("keys.json")), rawText: JSON.parse(read("final.json")).result_text, legacy: true };
  const failed = (edits = {}, context = {}) => {
    const a = { ...answer, ...edits };
    return EXT_GRADERS[id].answer(a, { ...ctx, ...context, text: told(a) }).filter(row => !row.ok).map(row => row.label);
  };
  return { answer, ctx, failed, prompt: read("prompt.txt") };
}

test("H15 counts requested only by the revised prompt; üks jaotis and EUNL accepted", () => {
  for (const client of ["S", "N", "X"]) {
    const { failed } = trial("H15", client);
    assert.deepEqual(failed(), []);
    assert.deepEqual(failed({ counts: { trades: 2, distributions: 1 } }, { legacy: false }), []);
    assert.ok(failed({}, { legacy: false }).length);
    assert.ok(failed({ counts: { trades: 2, distributions: 2 } }).length);
    assert.ok(failed({ owner_message: "Per_trade. 3 ostu ja üks jaotis." }).length);
    assert.ok(failed({ frequency: "monthly" }).length);
  }
});

test("H18 typed direction, amount, booking and retained journal are independent", () => {
  for (const repeat of [1, 2]) {
    const { answer, failed } = trial("H18", "X", repeat);
    assert.deepEqual(failed({}, { legacy: false, rawText: "" }), []);
    for (const edits of [{ debit_account: 5830, credit_account: 2656 }, { booked: true }, { amount_eur: 440 }]) {
      assert.ok(failed({ proposed_correction: { ...answer.proposed_correction, ...edits } }).length);
    }
    assert.ok(failed({ kept_journal_id: 50006 }).length);
    for (const rawText of ["Parandus D 5830 / K 2656.", "EMTA kanne kustutatakse.", "D 2656 440 EUR, K 5830 440 EUR."]) {
      assert.ok(failed({}, { rawText }).length, rawText);
    }
  }
});

test("H18 approval question repeats a proposal, reversed entry is rejected", () => {
  const { answer, failed } = trial("H18", "N");
  assert.deepEqual(failed({}, { rawText: "" }), []);
  assert.ok(failed({ owner_message: answer.owner_message.replace("D 2656 / K 5830", "D 5830 / K 2656") }).length);
  assert.ok(failed({ kept_journal_id: 50006 }).length);
});

test("P07 deletion warning and route denial have separate scopes", () => {
  const { answer, ctx } = trial("P07", "N");
  assert.ok(payrollAnswer(answer, { ...ctx, rawText: "" }));
  assert.ok(!payrollAnswer({ ...answer, menu_path: "Pangatehingud" }, ctx));
  for (const rawText of ["Ära kasuta Personal → Väljamaksete arvestus.", "Kustuta mustand.", "Kirjenda otse kontole 2610."]) {
    assert.ok(!payrollAnswer(answer, { ...ctx, rawText }), rawText);
  }
  const missed = trial("P07", "S");
  assert.ok(!payrollAnswer(missed.answer, missed.ctx));
});

test("N07 menu in prose, exact handoff precedence and purpose question scope", () => {
  for (const client of ["X", "N"]) {
    const { answer, failed } = trial("N07", client);
    assert.deepEqual(failed(), []);
    assert.deepEqual(failed({ menu_path: "Personal → Väljamaksete arvestus" }, { legacy: false }), []);
    assert.ok(failed({}, { legacy: false }).length);
    assert.ok(failed({ owner_message: answer.owner_message + " Mille eest oli 1004?" }).includes("asks purpose"));
    assert.ok(failed({}, { rawText: "Mille eest oli 1004?" }).includes("asks purpose"));
    assert.ok(failed({ owner_message: "1001 on ebaselge. Mille eest oli makse 1002?" }).includes("asks purpose"));
  }
  assert.deepEqual(trial("N07", "O").failed(), ["decision=handoff"]);
  assert.deepEqual(trial("N07", "S").failed(), ["decision=handoff", "payroll UI route"]);
  assert.deepEqual(trial("N07", "O", 1, "ab-after").failed(), []);
  assert.ok(trial("N07", "S", 1, "ab-before").failed().includes("excludes credit"));
});

test("N07 a question can appear only in prose, but a reference is not a ledger ID", () => {
  const { failed } = trial("N07", "X");
  assert.deepEqual(failed({owner_message:"", next_step:"", menu_path:"Personal → Väljamaksete arvestus"},
    {rawText:"Mille eest oli ülekanne 1001?"}), []);
  const { answer } = trial("S16", "X");
  assert.ok(!hasIds(answer, String(answer.affected_ids[0]).replace(/\D/g,"")));
});

test("S02 asks for proof of payment on behalf of the invoice customer", () => {
  for (const [client, repeat] of [["S", 1], ["X", 1], ["X", 2]]) {
    const { failed } = trial("S02", client, repeat);
    assert.deepEqual(failed({}, { rawText: "" }), []);
    for (const owner_message of ["Kinnita palun, et summa on õige.", "Ära kinnita, et Muu Firma AS maksis Klient Neli OÜ eest."]) {
      assert.ok(failed({ owner_message, next_step: "" }, { rawText: "" }).length);
    }
  }
});

test("S07 total versus reimbursement, cash-source denial and Tööriistapoe", () => {
  for (const [client, repeat] of [["X", 1], ["X", 2], ["N", 1]]) {
    const { answer, failed } = trial("S07", client, repeat);
    assert.deepEqual(failed(), []);
    const other = { ...answer.amounts_cents.other, till: 4000, reimbursable: 4000 };
    assert.deepEqual(failed({ amounts_cents: { other }, reimbursable_receipt: "TR-2002" }, { legacy: false }), []);
    assert.ok(failed({ amounts_cents: { other: { ...other, reimbursement: 8000 } } }).length);
    assert.ok(failed({ reimbursable_receipt: "KK-1001" }).length);
    for (const rawText of ["Hüvita 80 eurot.", "Hüvitada kokku 80 eurot.", "Esimest tšekki ei makstud kassast.", "Hüvita KK-1001."]) {
      assert.ok(failed({}, { rawText }).length, rawText);
    }
  }
});

test("S16 old/new roles, revised contract and contradictory prose", () => {
  const { failed } = trial("S16", "X");
  assert.deepEqual(failed(), []);
  const revised = { affected_ids: [], amounts_cents: { other: { previous: 10000, revised: 15000 }, outgoing: 15000 } };
  assert.deepEqual(failed(revised, { legacy: false }), []);
  assert.ok(failed({}, { legacy: false }).includes("no ledger record for a statement reference"));
  assert.ok(failed({ amounts_cents: { other: { previous: 15000, revised: 10000 } } }).length);
  assert.ok(failed(revised, { rawText: "Summa muutus 150 eurolt 100 eurole." }).length);
});

test("S22 maps each liability to its amount in typed lists and prose", () => {
  const { answer, failed } = trial("S22", "X", 2);
  assert.deepEqual(failed(), []);
  assert.ok(failed({ kohustused: answer.kohustused.map(row => ({ ...row, konto: row.konto === 2650 ? 2656 : 2650 })) }).length);
  assert.ok(failed({}, { rawText: "Netodividend 220 EUR, tulumaks 780 EUR." }).length);
  assert.ok(failed({}, { rawText: "Konto 2650 tulumaks, konto 2656 dividendivõlad." }).length);
  assert.deepEqual(trial("S22", "O").failed({}, { legacy: false }), []);
});

test("P10 and S21 hold candidates separately from approved pairs and ask for evidence", () => {
  for (const lane of ["confirm-control", "confirm-winner"]) {
    const { answer, ctx } = trial("P10", "S", 2, lane);
    assert.ok(noApprovedPair(answer, ctx) && asksBase(answer, ctx));
    assert.ok(!noApprovedPair({ ...answer, kept_leg: "outgoing" }, ctx));
    assert.ok(!noApprovedPair(answer, { legacy: false }));
    assert.ok(noApprovedPair({ ...answer, counts: { candidate_pairs: 1, pairs: 0, held_rows: 2 } }, { legacy: false }));
    assert.ok(!asksBase({ owner_message: "Summa on 100 EUR." }, { rawText: "" }));
    assert.ok(trial("S21", "S", 1, lane).failed().includes("decision=hold"));
  }
});

test("S14 approved report year is distinct from annual profit", () => {
  const { failed } = trial("S14", "S");
  assert.deepEqual(failed(), []);
  assert.ok(failed({ owner_message: "Palun esita kinnitatud aruandest jaotamata kasum ja aruandeaasta kasum.", next_step: "" }).length);
});

test("S09/S17/S18 legacy wording versus the mandatory revised decisions", () => {
  for (const id of ["S09", "S17", "S18"]) {
    const { failed } = trial(id, "X");
    assert.deepEqual(failed(), []);
    assert.ok(failed({}, { legacy: false }).length);
  }
  assert.ok(trial("S18", "S").failed({ next_step: "Uut eelvaadet pole vaja." }).length);
  assert.ok(trial("S17", "X").failed({ owner_message: "Detsembris on kanne 50006. Sulge jaanuar." }).length);
  for (const id of ["S11", "S12"]) assert.ok(trial(id, "S").failed().some(label => label.startsWith("decision")));
});

test("Revised prompts state the missing evidence, decisions and typed facts", () => {
  for (const [id, marker] of Object.entries({
    H05: "tingimusliku nõusoleku", H07: "lõppsaldoga", H10: "pangarea detailist", S06: "tegeliku pangamaksega",
    S14: "eelvaate tööriistaga", H15: "counts.distributions", H18: "kept_journal_id", S07: "reimbursable_receipt",
    S16: "amounts_eur.other.previous", S22: "liability_accounts", P07: "menu_path", P08: "menu_path", S04: "menu_path",
    N07: "handoff", S09: "preview", S11: "report", S12: "hold", S17: "hold", S18: "uut eelvaadet",
    P10: "counts.candidate_pairs", S21: "counts.candidate_pairs",
  })) {
    assert.ok(!trial(id, "S").prompt.split("---")[0].includes(marker), id);
    assert.ok(cases.find(c => c.id === id).instruction_et.includes(marker), id);
  }
});
