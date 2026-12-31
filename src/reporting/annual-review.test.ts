import { describe, expect, it, vi } from "vitest";
import * as rules from "../accounting-rules.js";
import { annualReviewSchema, attachAnnualReview, type AnnualReviewInput } from "./annual-review.js";
import { runYearCheck } from "./year-check/report.js";
import { account, ledger } from "../__fixtures__/year-check.js";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";

const from = "2025-12-01", to = "2026-11-30";
const data = ledger({ year: 2026, period: { from, to, source: "calendar" },
  accounts: [account(1000, "Vara", "Varad"), account(2000, "Kohustis", "Kohustused")],
  journals: [makeJournal(from, [makePosting(1000,"D",120), makePosting(2000,"C",120)], { id: 5 }),
    makeJournal(to, [makePosting(1000,"C",20), makePosting(2000,"D",20)], { id: 6 }),
    makeJournal(to, [makePosting(1000,"C",80), makePosting(2000,"D",80)], { id: 7, registered:false }),
    makeJournal("2026-12-01", [makePosting(1000,"C",10), makePosting(2000,"D",10)], { id: 8 })] });
function review(input: AnnualReviewInput, company = "Test OÜ", books = data) {
  const result = runYearCheck(books);
  result.coverage = { mode: "complete", status: "complete", sources: {} };
  attachAnnualReview(result, books, annualReviewSchema.parse(input), company);
  return result.annual_review!;
}
const scope = review({}).scope!;
const base = { reference: 1, accounts: [1000], positive_side: "D" as const, as_of: to };
type Source = NonNullable<AnnualReviewInput["evidence"]>[number]["source"];
function one(source: Source) {
  return review({scope, evidence:[{...base,source}]}).schedules.rows[0];
}

describe("annual evidence", () => {
  it("distinguishes a non-calendar micro transfer from a registry submission", () => {
    const andmesild = { from, to, status: "OK" as const, transferred_on:"2026-12-04", type:"ANNUAL-ACCOUNTS-MICRO" as const };
    expect(review({scope,andmesild})).toMatchObject({transfer_status:"transferred_per_user",filing_verified:false});
    expect(review({scope,andmesild:{...andmesild,to:"2026-12-31"}}).transfer_status).toBe("period_mismatch");
    expect(review({scope,andmesild}, "Other OÜ").transfer_status).toBe("check_company_scope");
    expect(review({scope,andmesild:{...andmesild,status:"other"}}).holds).toContain("check_andmesild");
  });
  it("scopes check comparisons and reports drafts without suppressing errors", () => {
    const previous = review({}).checkpoint!;
    expect(review({previous}).changed_checks).toEqual([]);
    expect(review({previous,scope,evidence:[{...base,source:{kind:"leave",amount:100}}]}).changed_checks).toEqual([13]);
    expect(review({previous},"Other OÜ").changed_checks).toBeNull();
    expect(review({previous},"Test OÜ",{...data, asOf:to}).holds).toContain("period_open");
    expect(review({}).holds).toContain("drafts_or_unavailable");
  });
  it.each(["KMD","TSD","payroll"] as const)("compares %s in the chosen movement window", kind => {
    expect(one({kind,from:to,to,basis:"credit",amount:20})).toMatchObject({status:"agrees",journal_ids:[6]});
    expect(one({kind,from,to,basis:"net",amount:100.01})).toMatchObject({difference_eur:-0.01,status:"review"});
    expect(one({kind,from:"2025-11-30",to,basis:"net",amount:100}).status).toBe("unavailable");
  });
  it("compares balances and separates nominal quantities from EUR carrying values",()=>{
    expect(one({kind:"MTA",amount:100})).toMatchObject({status:"agrees",ledger_eur:100});
    const fx = {kind:"fx" as const,currency:"USD",units:125,eur_per_unit:0.8,rate_date:to};
    expect(one(fx).issues).toContain("check_original_currency");
    const foreign = { ...data, journals: [makeJournal(from, [
      makePosting(1000,"D",125,100,{ cl_currencies_id:"USD" }), makePosting(2000,"C",100)], {id:8})] };
    expect(review({scope,evidence:[{...base,source:fx}]},"Test OÜ",foreign).schedules.agree).toBe(1);
    const investment = {isin:"US0378331005", units:4, statement_units:3, cost:110, method:"cost" as const,
      impairment:10, unsettled:false};
    expect(one({kind:"investments", positions:[investment]})).toMatchObject({status:"review",difference_eur:0});
    expect(one({kind:"investments",positions:[{...investment,method:"fair_value"}]}).status).toBe("unavailable");
    expect(one({kind:"inventory",items:[{item_id:2,counted:50,recorded:49,unit_cost:2,write_down:0}]}).issues).toEqual(["quantity:2"]);
  });
  it("keeps card-level differences even when totals agree",()=>{
    const card = {card_id:1,opening:0,additions:60,disposals_net:0,depreciation:10,expected_depreciation:10,impairment:0,closing:50};
    expect(one({kind:"fixed_assets",cards:[card,{...card,card_id:2,expected_depreciation:20}]})).toMatchObject({
      issues:["depreciation:2"],difference_eur:0});
    expect(one({kind:"fixed_assets",cards:[card,card]}).status).toBe("unavailable");
  });
  it("splits outstanding principal at twelve months and reports interest separately",()=>{
    const loan = {kind:"loan_schedule" as const, opening:0, advances:120, repayments:20, other_changes:0, closing:100,
      interest_due:5, current_in_books:30, principal:[{due:"2027-11-30",amount:30},{due:"2027-12-01",amount:70}]};
    expect(one(loan)).toMatchObject({status:"review",issues:["current_accounts_required"],
      maturity:{current_eur:30,ledger_current_eur:null,long_term_eur:70,interest_due_separate_eur:5}});
    const split = (amount: number, current_accounts = [2120]) => review({scope,evidence:[{...base,
      accounts:[2120,2800],positive_side:"C",source:{...loan,current_accounts}}]}, "Test OÜ", {
      ...data,accounts:[account(1000,"Pank","Varad"),account(2120,"Lühiajaline","Kohustused"),account(2800,"Pikaajaline","Kohustused")],
      journals:[makeJournal(from,[makePosting(1000,"D",100),makePosting(2120,"C",amount),makePosting(2800,"C",100-amount)],{id:1})],
    }).schedules.rows[0];
    expect(split(0)).toMatchObject({status:"review",issues:["current_principal"],maturity:{ledger_current_eur:0}});
    expect(split(30)).toMatchObject({status:"agrees",maturity:{ledger_current_eur:30}});
    expect(split(30,[2120,2120]).status).toBe("unavailable");
    expect(split(30,[1000]).status).toBe("unavailable");
    expect(split(70,[2800])).toMatchObject({status:"review",issues:["current_account_classification"]});
  });
  it("checks loan principal against balance sheet sections and saved liability rules", () => {
    const check = (id: number, asset = false) => {
      const side = asset ? "D" : "C";
      const source = { kind:"loan_schedule" as const, opening:0, advances:4000, repayments:0, other_changes:0,
        closing:4000, interest_due:0, principal:[{due:"2027-01-01",amount:4000}], current_accounts:[id] };
      return review({scope,evidence:[{...base,accounts:[id],positive_side:side,source}]}, "Test OÜ", {
        ...data, accounts:[account(1000,"Pank","Varad"), account(id,"Laen",asset ? "Varad" : "Kohustused")],
        journals:[makeJournal(from,[makePosting(1000,asset ? "C" : "D",4000),makePosting(id,side,4000)],{id:1})],
      }).schedules.rows[0];
    };
    const mismatch = {status:"review",issues:["current_account_classification"]};
    expect(check(2800)).toMatchObject(mismatch);
    expect(check(2120).status).toBe("agrees");
    expect(check(1710,true)).toMatchObject(mismatch);
    expect(check(1310,true).status).toBe("agrees");
    const rule = vi.spyOn(rules, "getLiabilityClassificationRule").mockImplementation(id => id === 2800 ? "current" : undefined);
    try { expect(check(2800).status).toBe("agrees"); }
    finally { rule.mockRestore(); }
  });
  it("compares expense movements before the posted close and rejects P&L closing balances",()=>{
    const from = "2026-01-01", to = "2026-12-31";
    const books = {...data,period:{...data.period,from,to},end:to,accounts:[account(1000,"Pank","Varad"),account(5990,"Palgakulu","Kulud"),
      account(2970,"Aruandeaasta kasum","Omakapital")],journals:[
        makeJournal(from,[makePosting(5990,"D",12000),makePosting(1000,"C",12000)],{id:1}),
        makeJournal(to,[makePosting(5990,"C",12000),makePosting(2970,"D",12000)],{id:2,document_number:"YECL-2026"}),
      ]};
    const scope = review({},"Test OÜ",books).scope!;
    const compare = (source:Source)=>review({scope,evidence:[{...base,as_of:to,accounts:[5990],source}]},"Test OÜ",books).schedules.rows[0];
    expect(compare({kind:"payroll",from,to,basis:"net",amount:12000})).toMatchObject({status:"agrees",journal_ids:[1]});
    expect(compare({kind:"other",amount:0})).toMatchObject({status:"unavailable",issues:["check_accounts"]});
  });
  it("pages schedules and refuses ambiguous scope, references and subcents",()=>{
    const evidence = Array.from({length:6},(_,i)=>({...base,reference:i+1,source:{kind:"leave" as const,amount:100}}));
    expect(review({scope,evidence}).schedules.next_offset).toBe(4);
    expect(review({scope,evidence,offset:4}).schedules.rows).toHaveLength(2);
    expect(review({evidence}).schedules.compared).toBe(0);
    expect(review({scope,evidence:[evidence[0],evidence[0]]}).schedules.agree).toBe(0);
    expect(()=>one({kind:"bank",amount:1.123})).toThrow();
  });
});
