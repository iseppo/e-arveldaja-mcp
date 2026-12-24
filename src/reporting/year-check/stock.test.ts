import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal } from "../../types/api.js";
import { checkStock, stockAccountIds } from "./stock.js";

const accounts = [
  account(301, "Kaubad müügiks", "Varad"), account(302, "Lõpetamata toodang", "Varad"),
  account(303, "Müüdud kaupade kulu", "Kulud"), account(304, "Pank", "Varad"),
  account(305, "Tooraine ja materjal", "Varad"), account(306, "Varude allahindlus", "Varad", "C"),
  account(307, "Ettemaksed varude eest", "Varad"), account(1610, "Stock investments", "Varad"),
];
function entry(id: number, date: string, amount: number, extra: Partial<Journal> = {}, stock = 301) {
  return makeJournal(date, [makePosting(stock, amount > 0 ? "D" : "C", Math.abs(amount)),
    makePosting(303, amount > 0 ? "C" : "D", Math.abs(amount))], { id, ...extra });
}
const run = (...journals: Journal[]) => checkStock(ledger({ accounts, journals }));
const opening = entry(901, "2032-01-01", 153, { operation_type: "INITIAL" });
const purchase = entry(902, "2032-04-04", 93);
const sale = entry(903, "2032-12-29", -187);
const count = entry(904, "2032-12-31", -4, { title: "Lao inventuur" });

describe("year check 14 — stock", () => {
  it("recognises merchandise held for sale without treating investments or fixed assets as inventory", () => {
    const resale = ["Arvutid müügiks", "Seadmed edasimüügiks", "Telefonide edasimüük",
      "Laptops for sale", "Equipment for resale", "Müügikaup", "Kaubavaru", "Merchandise", "Nõud müügiks",
      "Resale equipment"].map((name, i) => account(401 + i, name, "Varad"));
    const unrelated = ["Investments for resale", "Väärtpaberid müügiks", "Aktsiad edasimüügiks",
      "Shares for sale", "Võlakirjad müügiks", "Müügiks hoitav põhivara", "Property held for sale",
      "Land for sale", "Ettemaks müügiks ostetud kauba eest", "Nõuded müügiks", "ETFs held for sale",
      "Financial instruments for resale"].map((name, i) => account(501 + i, name, "Varad"));
    const data = ledger({ accounts: [...resale, ...unrelated, { ...account(601, "Equipment for sale", "Varad"), is_fixed_asset: true }],
      journals: [entry(912, "2032-05-04", 719, {}, 401), entry(913, "2032-08-03", 419, {}, 501)] });
    expect(stockAccountIds(data)).toEqual(new Set(resale.map(a => a.id)));
    expect(checkStock(data).findings).toMatchObject([{ account_ids: [401] }]);
  });
  it("does not infer closing quantities from a posting of unknown direction or an incomplete year", () => {
    const unknown = entry(914, "2032-02-05", 289);
    delete unknown.postings[0].type;
    expect(run(unknown)).toMatchObject({ findings: [], gaps: [expect.stringContaining("914")] });
    const partial = checkStock(ledger({ accounts, journals: [purchase], asOf: "2032-04-15" }));
    expect(partial).toMatchObject({ findings: [], gaps: [expect.stringMatching(/inventuur/i)] });
  });
  it("ignores an unused chart, unrelated assets, old closed balances and inactive journals", () => {
    expect(stockAccountIds(ledger({ accounts }))).toEqual(new Set([301, 302, 305]));
    expect(run({ ...purchase, registered: false }, { ...sale, is_deleted: true }, entry(905, "2032-03-26", 74, {}, 307),
      entry(906, "2031-02-03", 74), entry(907, "2031-05-04", -74)).notApplicable).toBeTruthy();
  });
  it("asks once about negative stock, unchanged stock and missing count evidence by account", () => {
    const result = run(opening, sale, entry(908, "2031-11-21", 416, {}, 302));
    expect(result.findings).toMatchObject([{ code: "stock_review", level: "question", balances: [
      { account_id: 301, balance: -34 }, { account_id: 302, balance: 416 },
    ] }]);
    expect(result.findings[0].message).toMatch(/negatiiv/i);
    expect(result.findings[0].message).toMatch(/muutum|liikum/i);
    expect(result.findings[0].message).toMatch(/inventuur/i);
    expect(result.findings[0].message).toMatch(/inventuurileht.*e-arveldaja.*ainult.*lõppsaldo/iu);
  });
  it("accepts a year-end count and corrected entries but not unrelated later purchases or draft counts", () => {
    expect(run(entry(920, "2032-03-19", -89), purchase, { ...count,
      postings: entry(921, count.effective_date, -1).postings }).findings).toEqual([]);
    expect(run(opening, purchase, sale, count).findings).toEqual([]);
    expect(run(purchase, { ...count, registered: false }).findings).toHaveLength(1);
    expect(run(purchase, { ...count, title: "Inventuur tegemata" }).findings).toHaveLength(1);
    expect(run(sale, entry(909, "2033-01-03", 187)).findings[0].message).toMatch(/negatiiv/i);
    expect(run(sale, entry(910, "2033-01-03", 187, { parent_id: sale.id })).findings).toEqual([]);
    expect(run(sale, count).findings[0].message).toMatch(/negatiiv/i);
  });
  it("uses the fiscal cut-off and accepts later explicit count evidence only for the right period", () => {
    const fiscal = (journals: Journal[], asOf = "2033-03-18") => checkStock(ledger({ accounts, journals, asOf,
      period: { from: "2031-07-01", to: "2032-06-30", source: "period_end" } }));
    const proof = entry(911, "2032-07-04", -3, { title: "Inventuur 30.06.2032" });
    expect(fiscal([purchase, proof]).findings).toEqual([]);
    expect(fiscal([purchase, { ...proof, title: "Inventuur 31.12.2032" }]).findings).toHaveLength(1);
    expect(fiscal([purchase, proof], "2032-06-30").findings).toHaveLength(1);
    expect(fiscal([purchase], "2032-05-13").findings).toEqual([]);
  });
});
