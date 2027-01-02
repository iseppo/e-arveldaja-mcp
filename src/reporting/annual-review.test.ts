import { describe, expect, it, vi } from "vitest";
import * as rules from "../accounting-rules.js";
import { annualReviewSchema, attachAnnualReview, type AnnualReviewInput } from "./annual-review.js";
import { runYearCheck } from "./year-check/report.js";
import { projectYearCheck } from "./year-check/grouping.js";
import type { Finding } from "./year-check/types.js";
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

describe("annual finding checkpoints", () => {
  const books = { ...data, journals: data.journals.filter(j => j.registered).map(j => j.id === 8 ? {...j, effective_date:to} : j) };
  const issue = (id: number, amount = 100): Finding => ({
    check_id: 7, level: "question", code: "journal_imbalance", message: "Kontrolli", action: "Võrdle",
    journal_ids: [id], cause_ids: ["journal:" + id], party: "Väline ettevõte", amounts: { amount },
  });
  function run(findings: Finding[], input: AnnualReviewInput = {}, opts: {
    gap?: boolean; pending?: boolean; partial?: boolean; ledger?: typeof books; company?: string; connection?: string;
  } = {}) {
    const source = opts.ledger ?? books;
    const result = runYearCheck(source);
    result.coverage = { mode: "complete", status: opts.partial ? "pending" : "complete", sources: {} };
    result.findings = findings;
    result.checks[6] = { id: 7, name: "Lõpetamine", count: findings.length, status: findings.length ? "found" : "clean",
      gaps: opts.gap ? ["Andmelünk"] : [], ...(opts.pending && { pending: "Mustand" }) };
    attachAnnualReview(result, source, annualReviewSchema.parse(input), opts.company ?? "Test OÜ", opts.connection ?? "conn");
    const page = projectYearCheck(result, "compact", 0);
    return { page, review: page.annual_review! };
  }
  it.each([true, false])("ignores only the generated VAT end date across reads (owner setting %s)", owner => {
    function check(asOf: string, input: AnnualReviewInput, saved: boolean, until = asOf, start = from) {
      return review(input, "Test OÜ", { ...books, asOf, end: asOf < to ? asOf : to,
        vatHistory: [{ from: start, to: until, status: "full" }], vatFromOwnerSetting: saved ? owner : undefined });
    }
    const first = "2026-11-28", next = "2026-11-29";
    const previous = check(first, {}, true).checkpoint!;
    const changed = { status: "unavailable", reason: "review_inputs_changed" };
    for (const date of [next, "2026-12-01"]) {
      expect(check(date, { previous }, true).finding_changes?.status).toBe("compared");
    }
    expect(check(next, { previous }, true, next, "2025-12-02").finding_changes).toMatchObject(changed);
    const manual = check(first, {}, false, to).checkpoint!;
    expect(check(next, { previous: manual }, false, to).finding_changes?.status).toBe("compared");
    expect(check(next, { previous: manual }, false, next).finding_changes).toMatchObject(changed);
    const closed = check("2026-12-01", {}, false, to).checkpoint!;
    expect(check("2026-12-02", { previous: closed }, false, "2026-12-02").finding_changes?.status).toBe("compared");
  });
  it("uses the report's IDs despite reordering and keeps names and amounts out of the checkpoint", () => {
    const prior = run([issue(5, 4321.67), issue(6, 25), issue(8, 10)]);
    const previous = prior.review.checkpoint!;
    expect(JSON.stringify(previous)).not.toMatch(/Väline|4321\.67|Kontrolli/);
    expect(prior.page.findings.map(f => f.journal_ids)).toEqual([[5], [6], [8]]);
    const now = run([issue(6, 25), issue(5, 1)], { previous });
    expect(now.page.findings.map(f => f.journal_ids)).toEqual([[6], [5]]);
    expect(now.review.finding_changes).toMatchObject({ status: "compared",
      counts: { changed: 1, unchanged: 1, resolved: 1, new: 0, uncertain: 0 },
      rows: [{ status: "changed", previous_finding_id: 1, finding_id: 2 },
        { status: "resolved", previous_finding_id: 3 }, { status: "unchanged", previous_finding_id: 2, finding_id: 1 }] });
    expect(run([issue(6), issue(5), issue(8)], { previous: now.review.checkpoint! }).review.finding_changes)
      .toMatchObject({ counts: { new: 1, changed: 2 } });
  });
  it("does not resolve a lost source, draft, gap, duplicate or unidentifiable finding", () => {
    const previous = run([issue(5)]).review.checkpoint!;
    const unknown = { status: "compared", counts: { resolved: 0, uncertain: 1 } };
    for (const opts of [{gap:true}, {pending:true}, {ledger:{...books, journals: books.journals.slice(1)}}]) {
      expect(run([], { previous }, opts).review.finding_changes).toMatchObject(unknown);
    }
    const later = { ...books, journals: books.journals.map(j => ({ ...j, effective_date:"2026-12-01" })) };
    expect(run([], { previous }, {ledger:later}).review.finding_changes).toMatchObject(unknown);
    const accountOnly = run([{ ...issue(5), cause_ids: ["balance:1000/"], account_ids: [1000] }]).review.checkpoint!;
    expect(run([], {previous:accountOnly}, {ledger:later}).review.finding_changes).toMatchObject(unknown);
    const incomplete = run([issue(5)], {}, { gap: true }).review.checkpoint!;
    expect(run([], {previous:incomplete}).review.finding_changes).toMatchObject({ ...unknown,
      unresolved_checks: expect.arrayContaining([7]) });
    const duplicate = run([issue(5),issue(5,1)]).review.checkpoint!;
    expect(run([], {previous:duplicate}).review.finding_changes).toMatchObject({ counts: { resolved: 0, uncertain: 2 } });
    for (const cause_ids of [[], ["journal:5", "journal:6"]]) {
      const prior = run([{ ...issue(5), cause_ids, journal_ids: [] }]).review.checkpoint!;
      expect(run([], { previous: prior }).review.finding_changes).toMatchObject(unknown);
    }
  });
  it("retains check-only legacy support and refuses partial, stale, corrupted and cross-scope comparisons", () => {
    const previous = run([issue(5)]).review.checkpoint!;
    const legacy = {scope:previous.scope, checks:previous.checks};
    expect(run([issue(5)], {previous:legacy}).review).toMatchObject({changed_checks:[],
      finding_changes:{status:"unavailable",reason:"legacy_checkpoint"}});
    for (const opts of [{partial:true}, {company:"Other OÜ"}, {connection:"other"},
      {ledger:{...books, asOf:to}}, {ledger:{...books, assetThreshold:200}}]) {
      expect(run([], {previous}, opts).review.finding_changes).toMatchObject({status:"unavailable"});
    }
    expect(run([], {previous, scope:"a".repeat(24)}).review.finding_changes).toMatchObject({reason:"scope_mismatch"});
    const broken = { ...previous, findings: { ...previous.findings!, rows: [] } };
    expect(run([], {previous:broken}).review).toMatchObject({changed_checks:null,
      finding_changes:{status:"unavailable",reason:"invalid_checkpoint"}});
    expect(() => run([], {previous:{...broken,findings:{...broken.findings,rows:["wrong"]}}})).toThrow();
  });
  it("pages changes separately and never presents a truncated baseline as complete", () => {
    const previous = run([]).review.checkpoint!;
    const list = Array.from({length:65}, (_,i) => issue(i+1));
    const first = run(list.slice(0,7), { previous, offset: 2 }).review.finding_changes;
    expect(first).toMatchObject({offset:0, next_offset:6, counts:{new:7}});
    expect(run(list.slice(0,7), {previous,finding_offset:6}).review.finding_changes)
      .toMatchObject({offset:6,rows:[{finding_id:7,status:"new"}]});
    const large = run(list, {previous}).review;
    expect(large.checkpoint?.findings?.rows).toBeNull();
    expect(large.finding_changes).toMatchObject({status:"unavailable",reason:"finding_limit"});
    expect(run([], {previous:large.checkpoint!}).review.finding_changes).toMatchObject({reason:"finding_limit"});
  });
});

describe("annual evidence", () => {
  it("holds prepayment and later-payment issues independently of dated balances", () => {
    const side = { from, as_of_date:to, currency:"EUR", control_account_gap:false,
      verified_open:100, total_open:100, ledger:100, unresolved_partners:0, status_conflicts:0 };
    const result = runYearCheck(data);
    result.coverage = { mode:"complete", status:"complete", sources:{} };
    result.open_balances = { payables:{...side, prepayment_gap_partners:1},
      receivables:{...side, subsequent_gap_partners:2, subsequent_status_conflicts:1} };
    attachAnnualReview(result, data, {}, "Test OÜ");
    const review = result.annual_review!;
    expect(review.holds).toEqual(expect.arrayContaining(["prepayment_gaps","subsequent_payment_gaps","subsequent_status_conflicts"]));
    expect(review.holds).not.toContain("check_open_balances");
    expect(review.holds).not.toContain("payment_status_conflicts");
    expect(result.open_balances.receivables?.total_open).toBe(100);
    expect(review.checkpoint?.findings?.unresolved_checks).toContain(5);
  });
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
  it("rounds quantity times price from the decimals supplied",()=>{
    const books = { ...data, journals: [makeJournal(from, [makePosting(1000,"D",3.02), makePosting(2000,"C",3.02)], {id:8})] };
    const source = {kind:"inventory" as const,items:[{item_id:2,counted:3,recorded:3,unit_cost:1.005,write_down:0}]};
    expect(review({scope,evidence:[{...base,source}]},"Test OÜ",books).schedules.rows[0]).toMatchObject({status:"agrees",expected_eur:3.02});
  });
  it("never confirms one bank account while part of the balance names no account",()=>{
    const dimensions = [7, 8].map(id => ({ id, accounts_id: 1000, title_est: "Pank " + id, is_deleted: false }));
    const opening = (...rows: ReturnType<typeof makePosting>[]) => ({ ...data, dimensions: dimensions as never, journals: [
      makeJournal(from, rows, {id:8}), makeJournal(to, [{...makePosting(1000,"D",100),accounts_dimensions_id:7}, makePosting(2000,"C",100)], {id:9})] });
    const bank = (books: typeof data, dimension_id?: number, amount = 100) => review({scope,evidence:[{...base,dimension_id,
      source:{kind:"bank",amount}}]},"Test OÜ",books).schedules.rows[0];
    const loose = opening(makePosting(1000,"D",500), makePosting(2000,"C",500));
    expect(bank(loose, 7)).toMatchObject({status:"review",difference_eur:0,issues:["unassigned_dimension_postings"]});
    expect(bank(loose, undefined, 600).status).toBe("agrees");
    const other = opening({...makePosting(1000,"D",500),accounts_dimensions_id:8}, makePosting(2000,"C",500));
    expect(bank(other, 7).status).toBe("agrees");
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

describe("shares against the annual report", () => {
  const books = { ...data, accounts: [...data.accounts, account(1550, "Finantsinvesteeringud", "Varad"), account(8335, "Finantskulu", "Kulud")], journals: [...data.journals,
    makeJournal("2026-06-10", [makePosting(1550, "D", 100), makePosting(8335, "D", 1), makePosting(1000, "C", 101)], { id: 9, document_number: "LY:OR-TEST", title: "Lightyear Buy: 1.000000 SAP" })] };
  const shares = (input: AnnualReviewInput, source = books) => review(input, "Test OÜ", source);
  const row = { from, to, transferred_on: "2026-12-05", status: "OK" as const };

  it("asks for the report, uses the answer or the transferred one, and holds the review on a conflict", () => {
    const later = { ...books, asOf: "2026-12-10" }, sameScope = shares({}, later).scope!;
    expect(shares({}).holds).toContain("share_method_question");
    expect(shares({ report_type: "micro" })).toMatchObject({ status: "review_required", holds: expect.arrayContaining(["share_method_conflict"]), share_method: { status: "conflict", purchases: { order_fees_eur: 1, journal_ids: [9] } } });
    expect(shares({ report_type: "micro", report_standard: "other" }).share_method).toMatchObject({ status: "needs_answer", rules: null });
    const agrees = shares({ report_type: "small" });
    expect(agrees.share_method?.status).toBe("compatible");
    expect(agrees.holds.filter(hold => hold.startsWith("share_method"))).toEqual([]);
    expect(shares({ scope: sameScope, andmesild: { ...row, type: "ANNUAL-ACCOUNTS-MICRO" } }, later).share_method).toMatchObject({ status: "conflict", report_type: "micro" });
    expect(shares({ scope: sameScope, andmesild: { ...row, type: "ANNUAL-ACCOUNTS-STANDARD" } }, later).share_method).toMatchObject({ status: "compatible", report_type: "standard" });
    // The answer and the transferred report differ: no conclusion.
    expect(shares({ scope: sameScope, report_type: "small", andmesild: { ...row, type: "ANNUAL-ACCOUNTS-MICRO" } }, later)).toMatchObject({ transfer_status: "check_report_type", share_method: { status: "needs_answer" } });
  });

  it("says nothing without shares", () => {
    const result = review({});
    expect(result).not.toHaveProperty("share_method");
    expect(result.holds.join()).not.toContain("share_method");
  });
});
