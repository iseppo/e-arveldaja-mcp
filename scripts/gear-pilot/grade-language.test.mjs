import { strict as assert } from "node:assert";
import { test } from "node:test";
import { EXT_GRADERS } from "./cases/index.mjs";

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
