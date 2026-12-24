import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { capitalLedger } from "../../__fixtures__/year-check.js";
import { checkEquity } from "./equity.js";

describe("OÜ capital and daily net assets", () => {
  it.each(["clean", "look-alike"] as const)("ignores %s including same-day reversals", variant => {
    expect(checkEquity(capitalLedger(variant))).toEqual({ findings: [] });
  });

  it("uses a strict half, includes losses once and reports a recovered dip separately", () => {
    const data = capitalLedger("planted");
    const loss = data.journals[1]!;
    for (const p of loss.postings) p.amount = 318.50;
    expect(checkEquity(data).findings).toEqual([]);
    for (const p of loss.postings) p.amount = 318.51;
    expect(checkEquity(data).findings).toMatchObject([{
      code: "equity_below_half", level: "info", date: loss.effective_date,
      amounts: { net_assets: 318.49, share_capital: 637 },
    }]);
    data.journals.push(makeJournal("2032-05-07", [
      makePosting(81001, "D", 74.23), makePosting(81004, "C", 74.23),
    ], { id: 71005 }));
    expect(checkEquity(data).findings).toMatchObject([{ code: "equity_recovered", level: "info" }]);
  });

  it("checks a contribution against later corrections and ignores a draft payment", () => {
    const data = capitalLedger("clean");
    data.journals[0]!.postings[0]!.accounts_id = 81003;
    const payment = makeJournal("2032-06-11", [
      makePosting(81001, "D", 637), makePosting(81003, "C", 637),
    ], { id: 71008, registered: false });
    data.journals.push(payment);
    expect(checkEquity(data).findings).toContainEqual(expect.objectContaining({
      code: "unpaid_capital", level: "question", amounts: { unpaid: 637 },
    }));
    payment.registered = true;
    expect(checkEquity(data).findings.some(f => f.code === "unpaid_capital")).toBe(false);
    payment.effective_date = "2033-01-17";
    expect(checkEquity(data).findings).toContainEqual(expect.objectContaining({
      code: "capital_cleared_later", level: "info",
    }));
  });

  it("distinguishes other forms, unknown form, missing mapping and unbalanced books", () => {
    const data = capitalLedger("planted");
    expect(checkEquity({ ...data, legalForm: "nonprofit" }).notApplicable).toBeTruthy();
    expect(checkEquity({ ...data, legalForm: "unknown" }).gaps?.length).toBeTruthy();
    data.accounts[1]!.name_est = "Muu reserv";
    expect(checkEquity(data).gaps?.length).toBeTruthy();
    const broken = capitalLedger("planted");
    broken.journals[1]!.postings.pop();
    expect(checkEquity(broken).gaps?.length).toBeTruthy();
    expect(checkEquity(broken).findings).toEqual([]);
  });
});
