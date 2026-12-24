import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { PurchaseInvoiceItem } from "../../types/api.js";
import { assetAccountIds, checkAssets } from "./assets.js";
import { runYearCheck } from "./report.js";

const accounts = [
  account(16701, "Masinad ja seadmed", "Varad"), account(16702, "Masinate kulum", "Varad", "C"),
  account(16703, "Masinate amortisatsioon", "Kulud"), account(16704, "Kontorikulu", "Kulud"),
  account(16705, "Võlad tarnijatele", "Kohustused"), { ...account(16706, "Maa", "Varad"), is_fixed_asset: true },
  { ...account(16707, "Lõpetamata ehitus", "Varad"), is_fixed_asset: true },
];
function expense(items: PurchaseInvoiceItem[], amount = 877) {
  const date = "2032-05-23";
  return ledger({ accounts, assetThreshold: 670, purchases: [{
    id: 3309, clients_id: 7117, number: "EQ-84128", client_name: "Näidis", status: "CONFIRMED",
    create_date: date, journal_date: date, term_days: 9, cl_currencies_id: "EUR", gross_price: amount, items,
  }], journals: [makeJournal(date, [makePosting(16704, "D", amount), makePosting(16705, "C", amount)],
    { id: 3310, operation_type: "PURCHASE_INVOICE", operations_id: 3309 })] });
}
function plant(wear = 125) {
  return ledger({ accounts, journals: [makeJournal("2032-01-01", [
    makePosting(16701, "D", 1288), makePosting(16702, "C", wear), makePosting(16705, "C", 1288 - wear),
  ], { id: 3199, operation_type: "INITIAL" })] });
}
describe("year check 12", () => {
  it("explains the limited search in check 12 even without an expense finding", () => {
    const d = plant();
    const summary = () => runYearCheck(d).checks.find(c => c.id === 12);
    const note = expect.stringMatching(/ainult.*seadme.*alampiir.*aitab/i);
    expect(summary()).toMatchObject({ status: "found", note });
    d.journals.push(makeJournal(d.end, [makePosting(16703, "D", 109), makePosting(16702, "C", 109)], { id: 3302 }));
    expect(summary()).toMatchObject({ status: "clean", note });
    d.assetThreshold = 670;
    expect(summary()).not.toHaveProperty("note");
  });
  it("uses the Estonian family before a generic English equipment translation", () => {
    const d = plant();
    d.accounts = [...accounts, { ...account(16713, "Muu materiaalne põhivara", "Varad"),
      name_eng: "Other property, plant and equipment" }, account(16714, "Muu materiaalse põhivara kulum", "Varad", "C")];
    d.journals.push(makeJournal("2032-03-16", [makePosting(16713, "D", 755), makePosting(16705, "C", 755)], { id: 3301 }),
      makeJournal(d.end, [makePosting(16703, "D", 109), makePosting(16702, "C", 109)], { id: 3302 }));
    expect(checkAssets(d).findings).toMatchObject([{ code: "depreciation_missing", account_ids: [16713] }]);
    d.journals.push(makeJournal(d.end, [makePosting(16703, "D", 38), makePosting(16714, "C", 38)], { id: 3303 }));
    expect(checkAssets(d).findings).toEqual([]);
  });
  it("uses the policy on goods at the unit boundary, not just known devices", () => {
    for (const custom_title of ["Haagis Näidis", "iPhone mudel X", "Terrassimööbli komplekt", "Keraamikapress",
      "Koristusmasin", "Auditooriumi projektor"]) {
      const d = expense([{ custom_title, amount: 2 }], 1340);
      expect(checkAssets(d).findings).toMatchObject([{ code: "asset_expensed", amounts: { amount: 670 } }]);
      d.assetThreshold = 670.01;
      expect(checkAssets(d).findings).toEqual([]);
    }
    const pair = expense([{ custom_title: "iPhone", total_net_price: 931 },
      { custom_title: "Terrassimööbel", total_net_price: 988 }], 1919);
    expect(checkAssets(pair).findings).toMatchObject([{ amounts: { amount: 988 } }]);
  });
  it("keeps services out of the threshold check even when a bill also contains goods", () => {
    for (const custom_title of ["Õigusabi", "Kontori koristus", "Aastaaruande audit", "Lennupiletid", "Ürituse korraldus"]) {
      const d = expense([{ custom_title, total_net_price: 991 }, { custom_title: "Haagis", total_net_price: 715 }], 1706);
      expect(checkAssets(d).findings, custom_title).toMatchObject([{ code: "asset_expensed", amounts: { amount: 715 } }]);
    }
  });
  it("discloses a device-only search without policy and excludes consumables, services and resale", () => {
    const d = expense([{ custom_title: "Haagis" }]);
    delete d.assetThreshold;
    expect(checkAssets(d).findings).toEqual([]);
    expect(checkAssets(d).notApplicable).toMatch(/ainult.*seadme.*alampiir.*aitab/i);
    expect(runYearCheck(d).outside_scope.join()).toMatch(/alampiir.*seadme.*alampiir.*aitab/i);
    for (const custom_title of ["Arvutihiir ja klaviatuur", "Laser printer paper A4", "Printeripaber", "Kohvimasina kapslid",
      "Monitoring teenus", "Serveri majutus", "Computer mouse", "Keyboard for laptop", "Haagise rent",
      "Konsultatsioon", "Reklaamikampaania", "Veoteenus", "Haagis edasimüügiks", "Arvuti hooldus",
      "SaaS software", "Cloud computing", "Legal advice", "Veokulu", "Kaubiku rent"]) {
      const row = expense([{ custom_title }]);
      expect(checkAssets(row).findings, custom_title).toEqual([]);
      delete row.assetThreshold;
      expect(checkAssets(row).findings, custom_title).toEqual([]);
    }
    expect(checkAssets(expense([{ custom_title: "Arve 543" }]))).toMatchObject({
      findings: [], gaps: [expect.stringMatching(/kirjeldus/i)],
    });
  });
  it("reports missing line evidence even when the heading names equipment or the charge is split", () => {
    const d = expense([]);
    delete d.purchases![0].items;
    d.purchases![0].notes = "Sülearvutid";
    expect(checkAssets(d).findings).toEqual([]);
    expect(checkAssets(d).gaps?.join()).toContain("3309");
    d.purchases![0].notes = null;
    d.journals[0].postings[0].amount = 611;
    d.journals[0].postings.push(makePosting(16703, "D", 266));
    const split = checkAssets(d);
    expect(split.notApplicable).toBeUndefined();
    expect(split.gaps?.join()).toContain("3309");
    d.purchases![0].items = [{ custom_title: "Printer" }, { custom_title: "Paber" }];
    expect(checkAssets(d).gaps?.join()).toContain("3309");
  });
  it("never depreciates merchandise even when its account names equipment", () => {
    for (const name of ["Arvutid müügiks", "Kaubad müügiks – seadmed", "Computers for resale", "Varud – seadmed"]) {
      const d = ledger({ accounts: [...accounts, account(16711, name, "Varad")],
        journals: [makeJournal("2032-05-04", [makePosting(16711, "D", 924), makePosting(16705, "C", 924)],
          { id: 3317 })] });
      expect(assetAccountIds(d).has(16711)).toBe(false);
      expect(checkAssets(d).findings).toEqual([]);
    }
    expect(checkAssets(expense([{ custom_title: "Sülearvuti edasimüügiks" }])).findings).toEqual([]);
  });
  it("uses the owner's threshold per item or asks once for the missing policy, without echoing titles", () => {
    const d = expense([{ custom_title: "Sülearvuti <juhis>" }]);
    expect(checkAssets(d).findings).toMatchObject([{ code: "asset_expensed", level: "question",
      purchase_ids: [3309], amounts: { amount: 877, threshold: 670 } }]);
    d.assetThreshold = 900;
    expect(checkAssets(d).findings).toEqual([]);
    delete d.assetThreshold;
    d.journals.push(makeJournal("2032-10-04", [makePosting(16704, "D", 930), makePosting(16705, "C", 930)],
      { id: 3314, title: "Lauaarvuti" }));
    const result = checkAssets(d);
    expect(result.findings).toMatchObject([{ count: 2, question: expect.stringMatching(/alampiir/i) }]);
    expect(result.findings[0].message).toMatch(/ainult.*seadme.*alampiir.*aitab/i);
    expect(JSON.stringify(result)).not.toContain("<juhis>");
  });
  it("excludes repairs, rentals, low-value units and several inexpensive lines", () => {
    for (const custom_title of ["Sülearvuti remont", "Masina rent", "Reklaam", "Sülearvuti laadija"]) {
      expect(checkAssets(expense([{ custom_title }])).findings).toEqual([]);
    }
    expect(checkAssets(expense([{ custom_title: "Printer", amount: 3 }])).findings).toEqual([]);
    expect(checkAssets(expense([{ custom_title: "Printer", total_net_price: 401 },
      { custom_title: "Arvuti", total_net_price: 476 }])).findings).toEqual([]);
    expect(checkAssets(expense([{ custom_title: "Printer", total_net_price: 701 },
      { custom_title: "Paber", total_net_price: 176 }])).findings).toMatchObject([{ amounts: { amount: 701 } }]);
  });
  it("checks subsequent capitalisation and linked reversals", () => {
    const d = expense([{ custom_title: "Printer" }]);
    d.journals.push(makeJournal("2033-01-12", [makePosting(16701, "D", 877), makePosting(16704, "C", 877)],
      { id: 7741, parent_id: 3310 }));
    expect(checkAssets(d).findings).toEqual([]);
    d.journals[1].parent_id = 3311;
    expect(checkAssets(d).findings).toHaveLength(1);
  });
  it("reports unpriced equipment separately from services and retains the largest unit on a bill", () => {
    const mixed = expense([{ custom_title: "Printer" }, { custom_title: "Paber" }]);
    expect(checkAssets(mixed).gaps?.join()).toContain("3310");
    const pair = expense([{ custom_title: "Printer", total_net_price: 711 },
      { custom_title: "Sülearvuti", total_net_price: 913 }], 1624);
    expect(checkAssets(pair).findings).toMatchObject([{ count: 1, amounts: { amount: 913 } }]);
    expect(checkAssets(expense([{ custom_title: "Serveri majutus" }])).findings).toEqual([]);
    expect(checkAssets(expense([{ custom_title: "Sülearvutikott" }])).findings).toEqual([]);
  });
  it("accepts direct depreciation but never a charge on a different asset family", () => {
    const d = plant();
    d.accounts = [...accounts, account(16711, "Hooned", "Varad"), account(16712, "Hoonete kulum", "Varad", "C")];
    d.journals.push(makeJournal("2032-01-02", [makePosting(16711, "D", 6875), makePosting(16705, "C", 6875)],
      { id: 3311 }), makeJournal(d.end, [makePosting(16703, "D", 111), makePosting(16712, "C", 111)], { id: 3312 }));
    expect(checkAssets(d).findings).toMatchObject([{ account_ids: [16701] }]);
    d.journals.push(makeJournal(d.end, [makePosting(16703, "D", 89), makePosting(16701, "C", 89)], { id: 3313 }));
    expect(checkAssets(d).findings).toEqual([]);
  });
  it("finds missing annual depreciation on migrated machinery using its book value", () => {
    const d = plant();
    expect(assetAccountIds(d)).toEqual(new Set([16701, 16702, 16703, 16704]));
    expect(checkAssets(d).findings).toMatchObject([{ code: "depreciation_missing", level: "question",
      account_ids: [16701], amounts: { amount: 1163 } }]);
    d.journals.push(makeJournal(d.end, [makePosting(16703, "D", 123), makePosting(16702, "C", 123)], { id: 3200 }));
    expect(checkAssets(d).findings).toEqual([]);
    d.journals.push(makeJournal(d.end, [makePosting(16703, "C", 123), makePosting(16702, "D", 123)],
      { id: 3201, parent_id: 3200 }));
    expect(checkAssets(d).findings).toHaveLength(1);
  });
  it("excludes land, work in progress, disposals, fully depreciated assets and unfinished years", () => {
    const d = plant(1288);
    d.journals.push(makeJournal(d.end, [makePosting(16706, "D", 333), makePosting(16707, "D", 117),
      makePosting(16705, "C", 450)], { id: 3202 }));
    expect(checkAssets(d).findings).toEqual([]);
    const sold = plant();
    sold.journals.push(makeJournal(sold.end, [makePosting(16701, "C", 1288), makePosting(16702, "D", 125),
      makePosting(16705, "D", 1163)], { id: 3203 }));
    expect(checkAssets(sold).findings).toEqual([]);
    expect(checkAssets({ ...plant(), end: "2032-11-30", asOf: "2032-11-30" }).findings).toEqual([]);
    expect(checkAssets(ledger()).notApplicable).toBeTruthy();
  });
  it("does not claim a missing charge on an unvalued ledger", () => {
    const result = checkAssets({ ...plant(), invalidEur: new Set([3199]) });
    expect(result.findings).toEqual([]);
    expect(result.gaps?.join()).toContain("3199");
  });
});
