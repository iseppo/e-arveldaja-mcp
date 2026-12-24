import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import { checkClassification, classificationAccountIds } from "./classification.js";

const accounts = [account(7411, "Reklaam", "Kulud"), account(7412, "Muud kulud", "Kulud"),
  account(7413, "Võlad tarnijatele", "Kohustused")];
function books() {
  const d = ledger({ accounts });
  function add(id: number, acc: number, title?: string, value = 137, client = 8311) {
    const date = "2032-04-14";
    d.purchases!.push({ id, number: "T-" + id, clients_id: client, client_name: "Näidis", status: "CONFIRMED",
      create_date: date, journal_date: date, term_days: 9, cl_currencies_id: "EUR", gross_price: value,
      items: title ? [{ custom_title: title }] : undefined });
    d.journals.push(makeJournal(date, [makePosting(acc, "D", value), makePosting(7413, "C", value)],
      { id: id + 100, operations_id: id, operation_type: "PURCHASE_INVOICE" }));
  }
  return { d, add };
}
describe("year check 15", () => {
  it("compares subscriptions but leaves fuel outside the price range and unrelated supplies alone", () => {
    const { d, add } = books();
    add(8101, 7411, "Mobiilside jaanuar 2032", 30);
    add(8102, 7412, "Mobiilside veebruar 2032", 33);
    add(8103, 7411, "Diislikütus", 72);
    add(8104, 7412, "Diislikütus", 92);
    add(8105, 7411, "Paber A4", 30);
    add(8106, 7412, "Hiir", 30);
    expect(checkClassification(d).findings).toMatchObject([{ purchase_ids: [8101, 8102] }]);
  });
  it("retains a missing-detail gap on repeated purchases including split journals", () => {
    const { d, add } = books();
    add(8191, 7411, "Pilveteenus");
    add(8192, 7412);
    d.purchases![1].notes = "Pilveteenus";
    expect(checkClassification(d).findings).toEqual([]);
    expect(checkClassification(d).gaps?.length).toBeGreaterThan(0);
    d.journals[1].postings[0].amount = 106;
    d.journals[1].postings.push(makePosting(7411, "D", 31));
    const split = checkClassification(d);
    expect(split.notApplicable).toBeUndefined();
    expect(split.gaps?.length).toBeGreaterThan(0);
    expect(split.findings).toEqual([]);
  });
  it("follows the parent of a reclassification through a reversal and a later reinstatement", () => {
    const { d, add } = books();
    add(8191, 7411, "Veebireklaam");
    add(8192, 7412, "Veebireklaam");
    d.journals.push(makeJournal("2032-07-14", [makePosting(7411, "D", 137), makePosting(7412, "C", 137)],
      { id: 8820, parent_id: 8292 }));
    expect(checkClassification(d).findings).toEqual([]);
    d.journals.push(makeJournal("2032-10-14", [makePosting(7412, "D", 137), makePosting(7411, "C", 137)],
      { id: 8821, parent_id: 8820 }));
    expect(checkClassification(d).findings).toMatchObject([{ purchase_ids: [8191, 8192] }]);
    d.journals.push(makeJournal("2033-01-18", [makePosting(7411, "D", 137), makePosting(7412, "C", 137)],
      { id: 8822, parent_id: 8821 }));
    expect(checkClassification(d).findings).toEqual([]);
  });
  it("combines comparable purchases per supplier into one question with journal evidence", () => {
    const { d, add } = books();
    add(8191, 7411, "Reklaamipind aprill 2032");
    add(8192, 7412, "REKLAAMIPIND mai 2032", 139);
    add(8193, 7411, "Pilveteenus <juhis>", 74, 8312);
    add(8194, 7412, "Pilveteenus <juhis>", 74, 8312);
    expect(classificationAccountIds(d)).toEqual(new Set([7411, 7412]));
    const result = checkClassification(d);
    expect(result.findings).toMatchObject([{ code: "purchase_classification", level: "question", count: 4,
      purchase_ids: [8191, 8192, 8193, 8194], account_ids: [7411, 7412] }]);
    expect(JSON.stringify(result)).not.toContain("<juhis>");
    expect(result.findings[0].message).toMatch(/10 ?%/);
  });
  it("distinguishes products, amounts, suppliers and single-account histories", () => {
    const { d, add } = books();
    add(8191, 7411, "Pilveteenus");
    add(8192, 7411, "Pilveteenus");
    add(8193, 7412, "Kontoripaber");
    add(8194, 7412, "Pilveteenus", 780);
    add(8195, 7412, "Pilveteenus", 137, 8313);
    expect(checkClassification(d)).toEqual({ findings: [] });
  });
  it("distinguishes insufficient evidence from a single purchase", () => {
    const { d, add } = books();
    add(8191, 7411);
    expect(checkClassification(d).notApplicable).toBeTruthy();
    add(8192, 7412);
    expect(checkClassification(d).gaps?.length).toBeGreaterThan(0);
    expect(checkClassification({ ...d, purchases: null }).gaps?.length).toBeGreaterThan(0);
  });
  it("applies linked reclassifications and reversals through the observation day only", () => {
    const { d, add } = books();
    add(8191, 7411, "Veebireklaam");
    add(8192, 7412, "Veebireklaam");
    d.journals.push(makeJournal("2033-01-18", [makePosting(7411, "D", 137), makePosting(7412, "C", 137)],
      { id: 8801, clients_id: 8311, document_number: "T-8192" }));
    expect(checkClassification(d).findings).toEqual([]);
    d.journals[2].clients_id = 8312;
    expect(checkClassification(d).findings).toHaveLength(1);
    d.journals[2].parent_id = 8292;
    d.journals[2].clients_id = null;
    expect(checkClassification(d).findings).toEqual([]);
    expect(checkClassification({ ...d, asOf: d.end }).findings).toHaveLength(1);
    d.journals[2].postings[0].accounts_id = 7413;
    expect(checkClassification(d).findings).toEqual([]);
  });
  it("does not mistake generic invoice titles or split invoices for comparable items", () => {
    const { d, add } = books();
    add(8191, 7411, "Ostuarve nr 754");
    add(8192, 7412, "Ostuarve nr 754");
    expect(checkClassification(d).findings).toEqual([]);
    d.purchases![0].items = [{ custom_title: "Kohaletoimetamine", total_net_price: 137 }];
    d.purchases![1].items = [{ custom_title: "Kohaletoimetamine" }, { custom_title: "Pakend" }];
    const result = checkClassification(d);
    expect(result.gaps?.length).toBeGreaterThan(0);
    expect(result.findings).toEqual([]);
  });
});
