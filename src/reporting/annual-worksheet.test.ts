import { describe, expect, it, vi } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import type { SaleInvoice } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { revenueReview } from "./annual-worksheet-emtak.js";
import { screenProfile } from "./annual-worksheet-profile.js";
import { worksheetSchema } from "./annual-worksheet-input.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { HttpError } from "../http-client.js";

describe("annual quantitative screen", () => {
  const ordinary = { legal_form: "OU", standard: "EFS", group: false, consolidated: false,
    special_rules: false, schema: "1", selected: "micro", first_year: true, average_employees: 10,
    annual_income: 900000, audit_income: 900000, net_assets_compliant: true } as const;
  const screen = (assets: number, patch: Record<string, unknown> = {}) =>
    screenProfile({ ...ordinary, ...patch }, assets, "2026-01-01", "2026-12-31");

  it("keeps equality inside category limits, applies the repeated excess check and permits a higher form", () => {
    expect(screen(450000)).toMatchObject({ minimum_screen: "micro", activity_report: "micro_exemption" });
    // RPS § 14 lg 1¹: "Mikroettevõtja ... võib koostada majandusaasta aruande, mis koosneb üksnes raamatupidamise aastaaruandest".
    // The micro-enterprise stays exempt when it chooses a longer report; a small one is not.
    expect(screen(450000, { selected: "small" })).toMatchObject({ minimum_screen: "micro", activity_report: "micro_exemption" });
    expect(screen(450000, { selected: "small", net_assets_compliant: false }).activity_report).toBe("required");
    expect(screen(450000.01, { selected: "small", annual_income: 900000.01 })).toMatchObject({ minimum_screen: "small", activity_report: "required" });
    expect(screen(450000, { net_assets_compliant: false }).activity_report).toBe("required");
    expect(screen(450000, { first_year:false, previous_category:"small" })).toMatchObject({
      quantitative_category:"micro", minimum_screen:null, activity_report:"check_separately" });
    const prior = { first_year: false, previous_category: "micro", annual_income: 900000.01 };
    expect(screen(450000.01, prior).minimum_screen).toBeNull();
    expect(screen(450000.01, { ...prior, previous_exceeded: false })).toMatchObject({ minimum_screen: "micro", quantitative_category: "small" });
    expect(screen(450000.01, { ...prior, previous_exceeded: true })).toMatchObject({ minimum_screen: "small", activity_report: "check_separately" });
  });
  it("withholds exemptions while drafts can still change total assets, but keeps the provisional category", () => {
    const from = "2026-01-01", to = "2026-12-31";
    const open = screenProfile(ordinary, 400000, from, to, true);
    expect(open).toMatchObject({ quantitative_category: "micro", minimum_screen: null,
      activity_report: "check_separately", assurance: "check_separately" });
    expect(open.attention.join(" ")).toContain("Varade summa");
    expect(screenProfile({ ...ordinary, audit_income: 5000001 }, 2600000, from, to, true).assurance).toBe("audit_threshold");
  });
  it("keeps audit values and category income distinct and refuses missing inputs or exceptional entities", () => {
    expect(screen(2500000, { audit_income: 5000000 }).assurance).toBe("review_threshold");
    expect(screen(2500000.01, { audit_income: 5000000.01 }).assurance).toBe("audit_threshold");
    expect(screen(100, { audit_income: 15000000.01 }).assurance).toBe("audit_threshold");
    expect(screen(100, { audit_income: 6000000 }).assurance).toBe("below_general_thresholds");
    expect(screen(100, { audit_income: 6000000.01 }).assurance).toBe("review_threshold");
    expect(screen(100, { average_employees: undefined }).minimum_screen).toBeNull();
    expect(screen(100, { special_rules: true }).assurance).toBe("check_separately");
    expect(screenProfile(ordinary,100,"2023-01-01","2023-12-31").minimum_screen).toBeNull();
    expect(worksheetSchema.safeParse({ allocation: { dividends: 0.001, reserve: 1 } }).success).toBe(false);
  });
});

describe("EMTAK review", () => {
  const invoice = (id: number, n: number, product: number, type = "INVOICE") => ({
    id, journal_date: "2025-02-01", status: "CONFIRMED", sale_invoice_type: type, net_price: n,
    cl_currencies_id: "EUR", items: [{ products_id: product, total_net_price: n, sale_accounts_id: 3100 }],
  }) as SaleInvoice;
  const journal = (id: number, n: number) => makeJournal("2025-02-01",
    [makePosting(3100, n < 0 ? "D" : "C", Math.abs(n)), makePosting(1200, n < 0 ? "C" : "D", Math.abs(n))],
    { operation_type: "SALE_INVOICE", operations_id: id, id: 100 + id });
  const api = { products: { listAll: async () => [{ id: 2, emtak_code: "12345" }] } } as unknown as ApiContext;
  it("keeps offsetting unassigned invoice lines and manual postings visible", async () => {
    const report = await revenueReview(api, {}, [invoice(1,100,1), invoice(2,100,2,"CREDIT-INVOICE")],
      [journal(1,100), journal(2,-100), { ...journal(3,25), operation_type: "MANUAL" },
        { ...journal(4,-25), operation_type: "MANUAL" }], new Set([3100]), 0);
    expect(report).toMatchObject({ unclassified_lines_eur: 0, other_journals_eur: 0,
      unclassified_line_count: 2, unclassified_absolute_eur: 200, other_journal_count: 2, other_absolute_eur: 50 });
  });
  it("ties invoices and positive credit notes to revenue, separates hints and manual entries", async () => {
    const report = await revenueReview(api, { products: [{ product_id: 1, code: "6201" }] },
      [invoice(1,100,1), invoice(2,20,1,"CREDIT-INVOICE"), invoice(3,10,2)],
      [journal(1,100), journal(2,-20), journal(3,10), { ...journal(4,5), operation_type: "MANUAL" }], new Set([3100]), 95);
    expect(report).toMatchObject({ classified_eur: 80, unclassified_lines_eur: 10, other_journals_eur: 5, unexplained_eur: 0,
      groups: [{ code: "6201", eur: 80 }], gap_count: 0 });
    expect(report.lines[2]).toMatchObject({ code: null, product_hint: "12345" });
  });
  it("keeps foreign currency gaps, mismatches and unavailable detail visible", async () => {
    const get = vi.fn().mockRejectedValue(new Error("429"));
    const report = await revenueReview({ saleInvoices: { get } } as unknown as ApiContext, {},
      [{ ...invoice(1,100,1), cl_currencies_id: "USD" }, invoice(2,20,1),
        { ...invoice(3,10,2), items: [] }, { ...invoice(4,10,2), items: [] }],
      [journal(1,100), journal(2,30), journal(3,10), journal(4,10)], new Set([3100]), 150);
    expect(get).toHaveBeenCalledTimes(2);
    expect(report.coverage.stopped).toBe(true);
    expect(report).toMatchObject({ classified_eur: 0, unexplained_eur: 150, gap_count: 4 });
  });
  it.each([404,429] as const)("distinguishes a missing detail from a shared stop (%s)", async status => {
    const get = vi.fn(async (id:number) => {
      if (id===1) throw new HttpError("failure",status,"GET","/sale_invoices/1");
      return invoice(id,1,2);
    });
    const headers = Array.from({length:12},(_,i)=>({...invoice(i+1,1,2),items:[]}));
    const report = await revenueReview({...api,saleInvoices:{get}} as unknown as ApiContext,
      {coverage:"complete"},headers,headers.map(i=>journal(i.id!,1)),new Set([3100]),12);
    expect(report.coverage).toMatchObject(status===404
      ? {detail_reads:12,fetched:11,unavailable:1,stopped:false,pending:0}
      : {detail_reads:5,fetched:4,unavailable:1,stopped:true,pending:7});
    expect(report.product_status).toBe(status===404 ? "current_hints_only" : "skipped_after_read_failure");
  });
  it("hydrates beyond 100, keeping exact totals and disclosing truncated evidence", async () => {
    const get = vi.fn(async (id: number) => invoice(id,1,1));
    const headers = Array.from({ length: 205 }, (_, i) => ({ ...invoice(i+1, 1, 1), items: [] }));
    const report = await revenueReview({ saleInvoices: { get } } as unknown as ApiContext,
      { coverage: "complete", products: [{ product_id: 1, code: "6201" }] },
      headers, headers.map(i => journal(i.id!,1)), new Set([3100]), 205);
    expect(get).toHaveBeenCalledTimes(205);
    expect(report).toMatchObject({ classified_eur: 205, unexplained_eur: 0, gap_count: 0, truncated: true,
      coverage: { fetched: 205, pending: 0, unavailable: 0, stopped: false } });
  });
  it("propagates a connection change and setup mode during both detail and hint reads", async () => {
    for (const error of [new ConnectionSwitchInterruptedError("generate_annual_report_data", true, 0),
      Object.assign(new Error("setup"), { mode: "setup", working_directory: "", searched_directories: [] })]) {
      const get = vi.fn().mockRejectedValue(error);
      const broken = { saleInvoices: { get }, products: { listAll: get } } as unknown as ApiContext;
      const row = invoice(1,1,1);
      for (const header of [row, { ...row, items: [] }]) {
        await expect(revenueReview(broken, {}, [header], [journal(1,1)], new Set([3100]), 1)).rejects.toBe(error);
      }
    }
  });
  it("does not treat an unvalued foreign posting as euros", async () => {
    const entry = { ...journal(1,1), cl_currencies_id: "USD" };
    await expect(revenueReview(api, {}, [invoice(1,1,1)], [entry], new Set([3100]), 1)).rejects.toThrow("posting_eur_amount_unverified");
  });
});
