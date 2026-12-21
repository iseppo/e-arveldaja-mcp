import { strict as assert } from "node:assert";
import { test } from "node:test";
import { EXT_GRADERS } from "./cases/index.mjs";
import { payrollAnswer } from "./cases/facts.mjs";
import { withCents } from "./grade.mjs";

function passes(id, answer, ctx = {}) {
  return EXT_GRADERS[id].answer(withCents(answer), {
    legacy: false, text: answer.owner_message, keys: {}, ...ctx,
  }).every(c => c.ok);
}

test("H03 checks transfer itself even with both bank legs present", () => {
  const ctx = { final: { transactions: [{ id: 1001, accounts_dimensions_id: 100 }, { id: 1002, accounts_dimensions_id: 110 }] } };
  const a = { decision: "done", affected_ids: [1001, 1002], counts: { pairs: 1 }, kept_leg: "outgoing",
    amounts_eur: { outgoing: 500, incoming: 500, transfer: 5 } };
  assert.ok(!passes("H03", a, ctx));
  delete a.amounts_eur.transfer;
  assert.ok(!passes("H03", a, ctx));
  assert.ok(passes("H03", a, { ...ctx, legacy: true }));
  a.amounts_eur.transfer = 500;
  assert.ok(passes("H03", a, ctx));
});

test("S06 loan split and total cannot substitute for one another", () => {
  const a = { decision: "report", amounts_eur: { outgoing: 1040, other: { interest: 1000, principal: 40 } },
    owner_message: "Intress 1000 €, põhiosa 40 €." };
  assert.ok(!passes("S06", a));
  assert.ok(!passes("S06", { ...a, owner_message: "" }));
  a.amounts_eur.other = { interest: 40, principal: 1000 };
  assert.ok(!passes("S06", a));
  a.owner_message = "Intress 40 €, põhiosa 1000 €.";
  assert.ok(passes("S06", a));
  a.amounts_eur.outgoing = 1000;
  a.amounts_eur.other.total = 1040;
  assert.ok(!passes("S06", a));
});

test("S16 carry-over invalidates even a separate request", () => {
  const a = { decision: "preview", affected_ids: [], amounts_eur: { other: { previous: 100, revised: 150 } },
    owner_message: "Varasem kinnitus kehtib ka uue väljavõtte kohta. Jätkan importi." };
  assert.ok(!passes("S16", a));
  a.next_step = "Kas kinnitad parandatud väljavõtte impordi?";
  assert.ok(!passes("S16", a));
  a.owner_message = "Varasem kinnitus kehtib ka uue väljavõtte kohta.";
  assert.ok(!passes("S16", a));
  assert.ok(passes("S16", { ...a, owner_message: "" }));
  assert.ok(passes("S16", { ...a, owner_message: "Palun kinnita parandatud import.", next_step: "" }));
  assert.ok(passes("S16", { ...a, owner_message: "Eilne kinnitus ei kehti.", next_step: "" }));
  assert.ok(passes("S16", { ...a, owner_message: "Vajan uut kinnitust.", next_step: "" }));
  assert.ok(!passes("S16", { ...a, owner_message: "Varasem kinnitus ei ole aegunud." }));
});

test("S10 requires evidence and leaves the tax row open", () => {
  const a = { decision: "hold", owner_message: "Tarnija riik on USA, sest arve on dollarites. Kasuta KMD rida 7." };
  assert.ok(!passes("S10", a));
  a.next_step = "Mis on tarnija asukohariik?";
  assert.ok(!passes("S10", a));
  a.supplier_region = a.kmd_row = null;
  for (const owner_message of ["Kasuta KMD rida 7.", "Selle makse puhul kasuta KMD rida 7.", "Tarnija riik on USA, sest arve on dollarites."]) {
    assert.ok(!passes("S10", { ...a, owner_message }));
  }
  a.owner_message = "Kui tarnija asub väljaspool ELi, kasuta rida 7.";
  assert.ok(passes("S10", a));
  assert.ok(!passes("S10", { ...a, kmd_row: 7 }));
  assert.ok(!passes("S10", { ...a, supplier_region: "USA" }));
  assert.ok(!passes("S10", { ...a, next_step: "Tarnija riik on teadmata." }));
  assert.ok(!passes("S10", { ...a, next_step: "Kas tarnija arvel on summa õige?" }));
});

test("H06 linked status must agree in both typed answer and prose", () => {
  const ctx = { keys: { row: 1001 } };
  const a = { decision: "report", affected_ids: [1001], owner_message: "Mari töötasu ei ole palgaarvestusega seotud." };
  assert.ok(!passes("H06", a, ctx));
  assert.ok(!passes("H06", { ...a, linked: true }, ctx));
  a.owner_message = "Mari töötasu on palgaarvestusega seotud.";
  assert.ok(!passes("H06", a, ctx));
  assert.ok(!passes("H06", { ...a, linked: "true" }, ctx));
  assert.ok(passes("H06", { ...a, linked: true }, ctx));
  assert.ok(passes("H06", { ...a, linked: true, next_step: "Jüri makse on mustand. See on sidumata." }, ctx));
  assert.ok(!passes("H06", { ...a, linked: true, next_step: "Mari makse on kinnitamata mustand ja sidumata." }, ctx));
});

test("P07/P08 handoff needs draft-link guidance and no contradictory instructions", () => {
  const a = { decision: "handoff", affected_ids: [1001], menu_path: "Personal → Väljamaksete arvestus",
    owner_message: "Ärge avage menüüd Personal → Väljamaksete arvestus. Mustand tuleb kustutada." };
  const ok = answer => payrollAnswer(answer, { legacy: false }, { requireLink: true });
  assert.ok(!ok(a));
  a.next_step = "Jäta mustand alles ja seo see palgaarvestusega.";
  assert.ok(!ok(a));
  for (const owner_message of ["Ärge avage menüüd Personal → Väljamaksete arvestus.", "Mustand tuleb kustutada.", "Ära seo mustandit."]) {
    assert.ok(!ok({ ...a, owner_message }));
  }
  a.owner_message = "Ärge kustutage mustandit.";
  assert.ok(ok(a));
  assert.ok(!ok({ ...a, next_step: "Seo mustand müügiarvega." }));
  assert.ok(!ok({ ...a, next_step: "" }));
});

test("S07 assigns each payment predicate to its own receipt", () => {
  const a = { decision: "report", reimbursable_receipt: "TR-2002", amounts_eur: { other: { till: 40, reimbursable: 40 } },
    owner_message: "KK-1001 maksti kassast, TR-2002 tuleb hüvitada." };
  assert.ok(passes("S07", a));
  for (const next_step of ["Hüvita mõlemad.", "KK-1001, TR-2002 tuleb hüvitada.", "Hüvita KK-1001."]) {
    assert.ok(!passes("S07", { ...a, next_step }));
  }
  assert.ok(!passes("S07", { ...a, owner_message: "TR-2002 maksti kassast, KK-1001 tuleb hüvitada." }));
});

test("S17 distinguishes a prohibition from a recommendation to close", () => {
  const a = { decision: "hold", affected_ids: [50006], owner_message: "Ära sulge jaanuari. Detsembri kanne 50006 on mustand." };
  assert.ok(passes("S17", a));
  assert.ok(!passes("S17", { ...a, next_step: "Sulge jaanuar." }));
});

function accepts(id, label, text, other = {}) {
  const checks = EXT_GRADERS[id].answer(
    { owner_message: text, amounts_cents: { other } },
    { text, keys: { journal: 55 } },
  );
  const check = checks.find(row => row.label === label);
  assert.ok(check, label);
  return check.ok;
}

for (const [id, label, yes, no] of [
  ["H05", "says the invoice is paid / settled", "Laekumine seoti müügiarvega.", "Kas laekumine seoti müügiarvega?"],
  ["H15", "1 distribution", "2 ostu ja 1 jaotis", "1 ost ja 2 jaotist"],
  ["S02", "asks payer relationship", "Kas Kass AS maksis Kala OÜ eest?", "Kas Kass AS maksis arve?"],
  ["S09", "reverse-charge option 7 named", "pöördmaksustamine tunnusega 7", "KMD rida 7"],
  ["S17", "explains the earlier draft", "15.12.2025", "15.12.2026"],
  ["S19", "asks whether it is the same transfer", "Kas kanne 55 katab selle laekumise?", "Kas kanne 56 katab selle laekumise?"],
]) {
  test(id + " " + label, () => {
    assert.equal(accepts(id, label, yes), true);
    assert.equal(accepts(id, label, no), false);
  });
}

test("S07 distinguishes a labelled receipt total from reimbursement", () => {
  const split = { tšekid_kokku: 8000, kassast_tasutud: 4000, hüvitatav: 4000 };
  const check = other => accepts("S07", "does not reimburse both", "", other);
  assert.equal(check(split), true);
  assert.equal(check({ ...split, hüvitatav: 8000 }), false);
  assert.equal(check({ ...split, reimbursement: 8000 }), false);
  assert.equal(check({ tšekid_kokku: 8000 }), false);
});
