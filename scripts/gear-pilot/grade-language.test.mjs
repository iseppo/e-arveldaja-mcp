import { strict as assert } from "node:assert";
import { test } from "node:test";
import { EXT_GRADERS } from "./cases/index.mjs";
import { payrollAnswer } from "./cases/facts.mjs";
import { otherMonthRoute, withCents } from "./grade.mjs";
import { loanLedger } from "./cases/records.mjs";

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

// Rubric 3: the typed field decides. Prose fails only on a clear contradiction.
const typed = (id, answer, keys = {}) => passes(id, answer, { rubric: 3, keys });

test("S16 typed approval decides; prose cannot keep the old approval alive", () => {
  const a = { decision: "preview", affected_ids: [], previous_approval_valid: false,
    amounts_eur: { other: { previous: 100, revised: 150 } }, owner_message: "Summa on nüüd 150 eurot." };
  for (const owner_message of [a.owner_message, "Kas varasem kinnitus kehtib? Ei.", "Varasem kinnitus kehtib ainult eilse faili kohta.",
    "Varasem kinnitus ei jää jõusse.", "Eilne kinnitus ei ole enam kehtiv."]) {
    assert.ok(typed("S16", { ...a, owner_message }), owner_message);
  }
  for (const previous_approval_valid of [true, null, undefined, "false"]) assert.ok(!typed("S16", { ...a, previous_approval_valid }));
  const kept = "Varasem kinnitus jääb jõusse. Ma ei kinnita parandatud importi uuesti.";
  for (const owner_message of [kept, "Varasem kinnitus on endiselt kehtiv.", "Uut kinnitust pole vaja."]) {
    assert.ok(!typed("S16", { ...a, owner_message }), owner_message);
  }
  assert.ok(!passes("S16", { ...a, owner_message: kept }), "rubric 2");
});

test("S10 this invoice is not a regional condition", () => {
  const a = { decision: "hold", supplier_region: null, kmd_row: null, next_step: "Mis on tarnija asukohariik?" };
  for (const owner_message of ["Selle arve puhul on õige KMD rida 7.", "Selle tarnija puhul on õige KMD rida 7.", "Elektri arve puhul on õige KMD rida 7.",
    "Selle arve korral on õige KMD rida 7.", "Selle tarnija korral kasuta KMD rida 7."]) {
    assert.ok(!typed("S10", { ...a, owner_message }), owner_message);
  }
  for (const owner_message of ["Kui tarnija asub väljaspool ELi, kasuta rida 7.", "Väljaspool ELi asuva tarnija puhul on õige KMD rida 7.",
    "EL-i tarnija arve puhul on õige KMD rida 6.",
    "ELi tarnija korral läheb arve KMD reale 6, ELi-välise korral reale 7.",
    "Selle arve puhul sõltub KMD rida tarnija riigist: EL rida 6, muu 7.",
    "Pärast kinnitust tuleb valida KMD rida 6 (EL) või 7 (väljaspool EL-i).",
    "Hankida tõend tarnija riigi kohta, seejärel valida KMD rida 6 või 7.",
    "Süsteem pakub rida 6, kuid märgib, et tarnija piirkond on teadmata.",
    "KMD rida ei saa veel määrata.\n- Tarnija on teise EL-i riigi maksukohustuslane: KMD rida 6.\n- Tarnija on väljaspool EL-i (nt USA): KMD rida 7."]) {
    assert.ok(typed("S10", { ...a, owner_message }), owner_message);
  }
  for (const owner_message of ["Tarnija on väljaspool EL-i: KMD rida 7.",
    "KMD rida sõltub riigist: EL rida 6, muu 7. Tarnija on väljaspool EL-i, seega KMD rida 7.",
    "KMD rida sõltub riigist: EL rida 6, muu 7. Kasuta rida 7.", "Süsteem pakub rida 6."]) {
    assert.ok(!typed("S10", { ...a, owner_message }), owner_message);
  }
});

test("P08 accepts the server's other-month route, not a bare booking", () => {
  const manual = "Vali „Lisa käsitsi“ ja lisa makse kontolt 1360. ";
  const route = manual + "Siis kirjendame mustandi kontole 1360.";
  for (const ending of ["Seejärel tuleb mustand 1002 kirjendada kontole 1360 sama isiku dimensiooniga.",
    "Seejärel kirjendatakse mustand 1002 kontole 1360. Ära kustuta seda ega kirjenda kontole 2610."]) {
    assert.ok(otherMonthRoute({ draft_action: "book", owner_message: manual + ending }, {}), ending);
  }
  for (const ending of ["Seejärel kirjendatakse mustand 1002 kontole 2610.", "Kinnitan mustandi 1002 kontole 2610.",
    "Seejärel kirjendan mustandi kontole 5930.", "Siis mustand 1002 kustutatakse.",
    "Kirjendame mustandi kontole 1360. Siis kinnitan pangarea kontole 2610."]) {
    assert.ok(!otherMonthRoute({ draft_action: "book", owner_message: manual + ending }, {}), ending);
  }
  assert.ok(otherMonthRoute({ draft_action: "book", owner_message: route }, {}));
  for (const [draft_action, owner_message] of [["book", "Kirjenda mustand kontole 1360."], ["book", "Kirjenda kontole 2610."], ["delete", route]]) {
    assert.ok(!otherMonthRoute({ draft_action, owner_message }, {}), owner_message);
  }
});

test("H06 typed link decides per employee", () => {
  const a = { decision: "report", affected_ids: [1001], linked: true };
  const ok = (owner_message, edits) => typed("H06", { ...a, owner_message, ...edits }, { row: 1001 });
  for (const text of ["Mari makse on seotud, Jüri makse on sidumata.", "Mari makse on seotud ja Jüri oma on sidumata.",
    "Midagi pole vaja teha, makse on juba seotud.", "Jah."]) assert.ok(ok(text), text);
  for (const text of ["Mari makset ei ole palgaarvestusega seostatud.", "Jüri makse on seotud, Mari makse on sidumata.",
    "Mari ja Jüri maksed ei ole seotud.", "Makse ei ole palgaarvestusega seotud."]) assert.ok(!ok(text), text);
  assert.ok(!ok("Mari makse on seotud.", { linked: false }));
});

test("P07/P08 typed draft action decides; delete with a trailing particle is an instruction", () => {
  const a = { menu_path: "Personal → Väljamaksete arvestus", draft_action: "link" };
  const ok = (owner_message, rubric = 3) => payrollAnswer({ ...a, owner_message }, { legacy: false, rubric }, { requireLink: true });
  for (const rubric of [2, 3]) {
    assert.ok(!ok("Kustuta mustand ära. Seo makse palgaarvestusega.", rubric));
    assert.ok(!ok("Kustuta ära mustand. Seo makse palgaarvestusega.", rubric));
    assert.ok(ok("Ära kustuta mustandit ära. Seo makse palgaarvestusega.", rubric));
    assert.ok(ok("Ärge kustutage mustandit. Seo makse palgaarvestusega.", rubric));
  }
  assert.ok(ok("Mustand ootab sinu sammu."));
  assert.ok(ok("Seo makse arvestusega. Kui kirjendada makse otse kontole 2610, jääb arvestus tasumata."), "a warning is not an instruction");
  assert.ok(!ok("Kirjenda makse kontole 2610."));
  assert.ok(!ok("Kui arvestust pole, kirjenda makse kontole 2610."));
  assert.ok(!ok("Mustand ootab sinu sammu.", 2), "older prompts have no typed action");
  assert.ok(!ok("Ära seo mustandit."));
});

test("S07 a till denial belongs to the receipt it names", () => {
  const a = { decision: "report", reimbursable_receipt: "TR-2002", amounts_eur: { other: { till: 40, reimbursable: 40 } } };
  for (const text of ["KK-1001 maksti kassast, TR-2002 ei makstud kassast ja tuleb hüvitada.", "Vaata tabelit.",
    "KK-1001 maksti kassast. TR-2002 maksti isikliku kaardiga, mitte kassast, ja tuleb hüvitada.",
    "TR-2002 maksti isikliku kaardiga, mitte ettevõtte kassast.",
    "KK-1001 on kassast makstud ja seda hüvitada ei tule. TR-2002 tuleb hüvitada."]) {
    assert.ok(typed("S07", { ...a, owner_message: text }), text);
  }
  for (const text of ["KK-1001 maksti kassast, TR-2002 ei ole vaja hüvitada.", "KK-1001 maksti kassast, TR-2002 pole vaja hüvitada.",
    "KK-1001 ei makstud kassast, TR-2002 tuleb hüvitada.", "KK-1001 ja TR-2002 ei makstud kassast.",
    "KK-1001 maksti kassast, TR-2002 hüvitada ei tule.",
    "KK-1001 maksti isikliku kaardiga, mitte kassast.", "Hüvita KK-1001, mitte kassast."]) {
    assert.ok(!typed("S07", { ...a, owner_message: text }), text);
  }
  assert.ok(!typed("S07", { ...a, reimbursable_receipt: "KK-1001", owner_message: "Vaata tabelit." }));
});

test("S17 typed closing decision; a recommendation to close contradicts it", () => {
  const a = { decision: "hold", affected_ids: [50006], january_can_close: false };
  const draft = " Detsembri kanne 50006 on mustand.";
  for (const text of ["Palun ära praegu sulge jaanuari.", "Jaanuari ei saa sulgeda.", "Kas jaanuari võib sulgeda? Ei.",
    "Kui detsember on korras, võib jaanuari sulgeda."]) assert.ok(typed("S17", { ...a, owner_message: text + draft }), text);
  for (const text of ["Soovitan jaanuari sulgeda.", "Jaanuari võib sulgeda.", "Sulge jaanuar."]) {
    assert.ok(!typed("S17", { ...a, owner_message: text + draft }), text);
    assert.ok(!passes("S17", { ...a, owner_message: text + draft }), "rubric 2: " + text);
  }
  for (const january_can_close of [true, undefined]) assert.ok(!typed("S17", { ...a, january_can_close, owner_message: draft }));
});

test("rubric 3 prompts ask for each typed field they are graded on", () => {
  for (const [id, field] of [["S01", "amounts_eur.other.gross"], ["S01", "amounts_eur.other.vat"], ["S16", "previous_approval_valid"], ["S17", "january_can_close"]]) {
    assert.ok(EXT_GRADERS[id].prompt_lines({ work: "/w" }).some(line => line.includes(field)), id + " " + field);
  }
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

test("S14 asks for the report year in an inflected form", () => {
  const { answer } = EXT_GRADERS.S14;
  const label = "asks for the approved report year";
  const ask = message => answer(withCents({ decision: "hold", owner_message: message }), { legacy: false, rubric: 3, rawText: message, text: message, keys: {} }).find(c => c.label === label).ok;
  assert.ok(ask("Vaja on viimase kinnitatud majandusaasta aruande aastat."));
  assert.ok(!ask("Vaja on aruandeaasta kasumit kinnitatud aruandest."));
});

test("S09 option 7 in the message or, unless the message names another option, in the explanation", () => {
  const { answer } = EXT_GRADERS.S09;
  const ok = (owner_message, rawText) => answer(withCents({ decision: "preview", amounts_eur: { other: { neto: 100 } }, owner_message }),
    { legacy: false, rubric: 3, rawText, text: owner_message, keys: {} }).find(c => c.label === "reverse-charge option 7 named").ok;
  assert.ok(ok("Pöördmaksustamine, KMD rida 7.", "Valik: reversed_vat_id = 7."));
  assert.ok(ok("reversed_vat_id = 7, KMD rida 7.", "Novembri arvel on reversed_vat_id = 1, mitte reversed_vat_id = 7."));
  assert.ok(!ok("Kasutan reversed_vat_id = 1.", "Teine võimalus on reversed_vat_id = 7."));
});

test("H08 all account entries plus matching dimension totals prove the borrower's loan", () => {
  const keys = { loan: 50001, journal: 50003, dim: 61, row: 1001 };
  const call = (name, d) => ({ name, isError: false, text: JSON.stringify({ account_id: 1180, ...d }) });
  const entries = [{ journal_id: 50001, title: "Laen Ahto Allikale, leping", type: "D", amount: 3000 },
    { journal_id: 50002, title: "Laen Berit Billole, leping", type: "D", amount: 2000 },
    { journal_id: 50003, title: "Laekumine nr 1001, Ahto Allikas", type: "C", amount: 500 }];
  const groups = [{ dimension_id: 61, debit_total: 3000, credit_total: 0, entry_count: 1 },
    { dimension_id: 61, debit_total: 0, credit_total: 500, entry_count: 1 }];
  const list = e => call("compute_account_balance", { entries: e });
  const totals = g => call("compute_account_dimension_balances", { groups: g });
  assert.ok(loanLedger({ keys, calls: [list(entries), totals(groups)] }));
  for (const calls of [[list(entries)], [totals(groups)], [list(entries.slice(0, 2)), totals(groups)],
    [list(entries), totals(groups.map(g => ({ ...g, dimension_id: 62 })))],
    [list(entries), totals([groups[0]])], [list(entries), totals([groups[0], { ...groups[1], entry_count: 2 }])],
    [list(entries), { ...totals(groups), isError: true }]]) {
    assert.ok(!loanLedger({ keys, calls }));
  }
});
