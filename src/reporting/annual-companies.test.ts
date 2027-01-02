import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { account } from "../__fixtures__/year-check.js";
import { buildAnnualReportData, type AnnualHandover, type AnnualReportWorksheet } from "../tools/annual-report.js";
import type { AnnualPreviousPreview } from "./annual-previous-preview.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Journal, SaleInvoice } from "../types/api.js";
import { worksheetSchema } from "./annual-worksheet-input.js";
import { UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";

// Entirely synthetic, independently tabulated figures. The approved period
// ended with EUR 5,000 in cash and a result transferred on the next day.
const ids = ["current_assets", "fixed_assets", "assets", "current_liabilities", "long_liabilities", "liabilities",
  "other_equity", "retained", "equity", "revenue", "other_income", "goods_services", "operating_expenses", "staff",
  "depreciation", "other_expenses", "operating_profit", "finance", "before_tax", "income_tax", "net_profit"];
const prior = [5000, 0, 5000, 0, 0, 0, 4000, 0, 5000, 4000, 0, 0, -3000, 0, 0, 0, 1000, 0, 1000, 0, 1000];
const period = { from: "2025-01-01", to: "2025-12-31" };
const accounts = [
  account(1020, "Pangakonto", "Varad"), account(1120, "Maaklerikonto", "Varad"),
  account(1130, "Lühiajalised aktsiad", "Varad"), account(1210, "Ostjate arved", "Varad"),
  account(1640, "Müügiks ostetud kaubad", "Varad"), account(2110, "Võlad tarnijatele", "Kohustused"),
  account(2610, "Võlad töövõtjatele", "Kohustused"), account(2900, "Osakapital", "Omakapital"),
  account(2960, "Eelmiste perioodide jaotamata kasum", "Omakapital"), account(2970, "Aruandeaasta kasum", "Omakapital"),
  account(3100, "Müügitulu", "Tulud"), account(4000, "Kaubad", "Kulud"), account(6000, "Tööjõukulud", "Kulud"),
  account(8330, "Tulu aktsiatelt", "Tulud"), account(8610, "Finantskulud", "Kulud"),
];

function entry(id: number, date: string, debit: number, credit: number, amount: number, extra: Partial<Journal> = {}) {
  return makeJournal(date, [makePosting(debit, "D", amount), makePosting(credit, "C", amount)],
    { id, operation_type: "ENTRY", ...extra });
}

function sale(amount: number): SaleInvoice {
  return { id: 11, clients_id: 21, cl_countries_id: "EST", cl_templates_id: 1, number_suffix: "11",
    create_date: "2025-12-16", journal_date: "2025-12-16", term_days: 30, sale_invoice_type: "INVOICE",
    cl_currencies_id: "EUR", receivable_accounts_id: 1210, net_price: amount, gross_price: amount,
    status: "CONFIRMED", payment_status: "NOT_PAID", show_client_balance: false,
    items: [{ products_id: 1, sale_accounts_id: 3100, amount: 1, total_net_price: amount, custom_title: "Müük" }] };
}
const invoiceEntry = (amount: number) => entry(3, "2025-12-16", 1210, 3100, amount,
  { operation_type: "SALE_INVOICE", operations_id: 11, clients_id: 21 });

function company(name: string, figures: number[], activity: Journal[], sales: SaleInvoice[] = [], employees = 0) {
  const journals = [
    makeJournal(period.from, [makePosting(1020, "D", 5000), makePosting(2900, "C", 4000), makePosting(2970, "C", 1000)],
      { id: 1, operation_type: "INITIAL" }),
    entry(2, period.from, 2970, 2960, 1000), ...activity,
  ];
  const read = vi.fn(async () => journals);
  const empty = async () => [];
  const api = {
    readonly: { getAccounts: async () => accounts, getAccountDimensions: empty, getInvoiceInfo: async () => ({ invoice_company_name: name }),
      getVatInfo: async () => ({ vat_number: null }) },
    journals: { listAllWithPostings: read }, clients: { listAll: empty }, transactions: { listAll: empty },
    saleInvoices: { listAll: async () => sales }, purchaseInvoices: { listAll: empty }, products: { listAll: empty },
  } as unknown as ApiContext;
  const source = { company: name, confirmed: true, unit: "EUR" };
  const input = {
    previous: { ...source, source: "Approved 2024", from: "2024-01-01", to: "2024-12-31", approved: true,
      rows: ["id\tamount", ...ids.map((id, i) => id + "\t" + prior[i])].join("\n") },
    rik: { ...source, ...period, source: "Registry 2025", taxonomy: "worksheet-v1", stage: "filed",
      rows: ids.map((id, i) => ({ id, amount: figures[i], comparative: prior[i] })) },
    profile: { legal_form: "OU", standard: "EFS", group: false, consolidated: false, special_rules: false,
      selected: employees ? "small" : "micro", previous_category: "micro", first_year: false,
      average_employees: employees, schema: "1", annual_income: figures[9] + Math.max(0, figures[17]), net_assets_compliant: true },
  };
  const run = async (extra: Record<string, unknown> = {}) => {
    const report = await buildAnnualReportData(api, 2025, undefined, undefined, worksheetSchema.parse({ ...input, ...extra }));
    return report.worksheet as AnnualReportWorksheet;
  };
  const handover = async (extra: Record<string, unknown> = {}) => {
    const { company, unit, source, from, to } = input.previous;
    const preview = await buildAnnualReportData(api, 2025, undefined, undefined, worksheetSchema.parse({
      preview_previous: { company, unit, source, from, to, rows: input.previous.rows.replace("id\tamount", "rida\tsumma")
        .replace("revenue\t4000", "Müügitulu\t4 000").replace("assets\t5000\ncurrent_liabilities", "Kokku varad\t5000\ncurrent_liabilities") },
    })) as AnnualPreviousPreview;
    expect(preview).toMatchObject({ view: "preview_previous", issues: [], missing: [], parsed_count: 21 });
    expect(preview.rows).toEqual(ids.map((id, i) => ({ id, amount: prior[i] })));
    return await buildAnnualReportData(api, 2025, undefined, undefined, worksheetSchema.parse({
      ...input, previous: { ...input.previous, rows: preview.rows }, handover: true, ...extra,
    })) as AnnualHandover;
  };
  return { run, handover, read, journals, rik: input.rik, identity: { company: name, ...period, confirmed: true } };
}
function compare(sheet: AnnualReportWorksheet) {
  expect(sheet.comparison).toMatchObject({ stage: "filed", differences: [],
    explanation: { supplied_current_rows: 21, matching_current_rows: 21, missing_current_rows: [] } });
  expect(sheet.missing_previous).toEqual([]);
  expect(sheet.comparative_balance_difference_eur).toBe(0);
  expect(sheet.retained_bridge).toMatchObject({ comparative_result_eur: 1000, difference_before_reserves_eur: 0 });
}

describe("annual acceptance with approved comparatives", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-15T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("allows a proposal with an applied opening balance and holds an incomplete opening", async () => {
    const c = company("Teenusnäide OÜ", [8000, 0, 8000, 0, 0, 0, 4000, 1000, 8000, 3000, 0, 0, 0, 0, 0, 0, 3000, 0, 3000, 0, 3000],
      [invoiceEntry(3000)], [sale(3000)]);
    const args = { allocation: { dividends: 10, reserve: 0 } };
    const clean = await c.run(args);
    expect(clean.ledger_issues).toEqual([]);
    expect(clean.allocation_draft.proposal_et).toBeTruthy();
    c.journals[0].registered = false;
    const held = await c.run(args);
    expect(held.ledger_issues).toContainEqual(expect.stringContaining("unregistered"));
    expect(held.allocation_draft.proposal_et).toBeNull();
  });

  it("rechecks a service invoice after the ledger changes without rewriting the filed report", async () => {
    const sales = [sale(3000)];
    const c = company("Teenusnäide OÜ", [8000, 0, 8000, 0, 0, 0, 4000, 1000, 8000, 3000, 0, 0, 0, 0, 0, 0, 3000, 0, 3000, 0, 3000],
      [invoiceEntry(3000)], sales);
    const args = { emtak: { coverage: "complete", products: [{ product_id: 1, code: "85599" }] },
      preparation: { ...c.identity, balances: [{ account_id: 1210, closing_eur: 3000, evidence: "Saldokinnitus" }] } };
    const original = await c.run(args);
    compare(original);
    expect(await c.handover(args)).toMatchObject({ view: "handover", compared_rows: 21, review_queue: { total: 0 } });
    expect(original.emtak).toMatchObject({ classified_eur: 3000, unexplained_eur: 0 });
    expect(original.preparation.balance_differences).toEqual([]);
    sales[0] = sale(3150);
    c.journals[2] = invoiceEntry(3150);
    const changed = await c.run(args);
    expect(c.read).toHaveBeenLastCalledWith(undefined, { fresh: true, reportOnly: true });
    expect(changed.emtak?.classified_eur).toBe(3150);
    expect(changed.preparation.balance_differences).toEqual([1210]);
    expect(changed.comparison?.differences).toHaveLength(7);
    expect(changed.comparison?.explanation.residual_groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ difference_eur: -150, rows: ["current_assets", "assets"] }),
      expect.objectContaining({ difference_eur: -150, rows: ["revenue", "operating_profit", "before_tax", "net_profit", "equity"] }),
    ]));
    const review_id = changed.comparison!.review_queue.items.find(item => item.id === "revenue")!.review_id;
    const annotated = { ...args, rik: { ...c.rik, reviews: [
      { review_id, category: "correction", reason: "Hinna täpsustus", evidence: "Arve nr 11" },
    ] } };
    expect((await c.run(annotated)).comparison?.review_queue.owner_explained).toBe(1);
    const handover = await c.handover(annotated);
    expect(handover.review_queue).toMatchObject({ owner_explained: 1, open: 6 });
    expect(handover.source_rows.find(r => r.id === "revenue")).toMatchObject({
      current_eur: 3150, examples: [{ account_id: 3100, journal_id: 3, eur: 3150 }],
    });
    expect(handover.balances[0].evidence).toContain("Saldokinnitus");
    // Same annual amounts, but a corrected posting date requires a new review.
    sales[0].journal_date = c.journals[2].effective_date = "2025-12-17";
    expect((await c.run(annotated)).comparison?.review_queue).toMatchObject({
      open: 7, owner_explained: 0, stale_reviews: [review_id],
    });
    compare(original);
  });

  it("retains opening evidence and wrapped management statements when both form columns agree", async () => {
    const c = company("Teenusnäide OÜ", [8000, 0, 8000, 0, 0, 0, 4000, 1000, 8000, 3000, 0, 0, 0, 0, 0, 0, 3000, 0, 3000, 0, 3000],
      [invoiceEntry(3000)], [sale(3000)]);
    const rows = c.rik.rows.map(r => ["assets", "current_assets"].includes(r.id) ? { ...r, comparative: 4999 } : r);
    const handover = await c.handover({
      previous: { company: c.identity.company, confirmed: true, approved: true, unit: "EUR", source: "Prior",
        from: "2024-01-01", to: "2024-12-31", rows: rows.map(r => ({ id: r.id, amount: r.comparative })) },
      rik: { ...c.rik, rows }, preparation: { ...c.identity, management: { operations: "Omaniku selgitus" } },
    });
    expect(handover.review_queue.total).toBe(0);
    expect(handover.source_rows.find(r => r.id === "current_assets")).toMatchObject({
      opening_eur: 5000, opening_sources: expect.arrayContaining([expect.objectContaining({ account_id: 1020, amount: 5000 })]),
    });
    const operations = handover.management.find(m => m.topic === "operations")!;
    expect(operations.owner_text).toContain(UNTRUSTED_OCR_START_PREFIX);
    expect(operations.owner_text).toContain("Omaniku selgitus");
    expect(handover.missing.management).not.toContain("operations");
  });

  it("refuses independent explanations for whole-euro errors or a later offset through another subtotal", async () => {
    const c = company("Teenusnäide OÜ", [8000, 0, 8000, 0, 0, 0, 4000, 1000, 8000, 3001, 0, 0, 0, 0, 0, 0, 3001, -1, 3000, 0, 3000],
      [invoiceEntry(3000.4), entry(4, "2025-12-10", 8610, 1120, 0.4)], [sale(3000.4)]);
    const standalone = { ...c.rik, rows: c.rik.rows.map(r => r.id === "finance" ? { ...r, amount: 0 } : r) };
    const first = await c.handover({ rik: standalone });
    const review_id = first.review_queue.items.find(i => i.id === "revenue")!.row_review_id!;
    expect(review_id).toBeTruthy();
    const reviews = [{ review_id, category: "rounding", reason: "Ümardus", evidence: "Tööleht 1" }];
    const offset = await c.handover({ rik: { ...c.rik, reviews } });
    expect(offset.explanation.offsetting_differences).toContainEqual(expect.objectContaining({ subtotal: "before_tax" }));
    expect(offset.review_queue).toMatchObject({ stale_reviews: [review_id], owner_explained: 0 });
    expect(offset.review_queue.items.every(i => !i.row_review_id)).toBe(true);
    const shifted = await c.handover({ rik: { ...standalone, reviews,
      rows: standalone.rows.map(r => r.id === "other_income" ? { ...r, amount: -1 } : r) } });
    expect(shifted.explanation.possible_reclassification).toBeTruthy();
    expect(shifted.review_queue.stale_reviews).toEqual([review_id]);
    c.journals[2] = invoiceEntry(3000);
    const whole = await c.handover({ rik: standalone });
    expect(whole.review_queue.items.find(i => i.id === "revenue")?.row_review_id).toBeUndefined();
  });

  it("keeps an independent rounding explanation only while the underlying row is unchanged", async () => {
    const c = company("Teenusnäide OÜ", [8000, 0, 8000, 0, 0, 0, 4000, 1000, 8001, 3001, 0, 0, 0, 0, 0, 0, 3001, 0, 3001, 0, 3001],
      [invoiceEntry(3000.4), entry(4, "2025-12-10", 8610, 1120, 0.6)], [sale(3000.4)]);
    const queue = (await c.handover()).review_queue;
    const revenue = queue.items.find(i => i.id === "revenue")!;
    const finance = queue.items.find(i => i.id === "finance")!;
    expect(queue.items.find(i => i.id === "operating_profit")?.row_review_id).toBeUndefined();
    const review = (review_id: string) => ({ review_id, category: "rounding", reason: "Ümardus", evidence: "Tööleht 1" });
    const repeat = (...reviews: ReturnType<typeof review>[]) => c.handover({ rik: { ...c.rik, reviews } });
    const a = review(revenue.row_review_id!), b = review(finance.row_review_id!);
    await expect(repeat(a, review(revenue.review_id))).rejects.toThrow(/one review/);
    await expect(repeat({ ...a, category: "reclassification" })).rejects.toThrow(/rounding/);
    expect((await repeat(a, b)).review_queue.owner_explained).toBe(2);
    c.journals[2] = invoiceEntry(3000.41);
    const changed = await repeat(a, b);
    expect(changed.review_queue).toMatchObject({ owner_explained: 1, stale_reviews: [a.review_id] });
    expect(changed.review_queue.items.find(i => i.id === "finance")?.owner_review?.scope).toBe("single_row");
    c.journals[3].effective_date = "2025-12-11";
    expect((await repeat(a, b)).review_queue.owner_explained).toBe(0);
    await expect(c.handover({ differences_only: true })).rejects.toThrow(/handover/);
    await expect(c.handover({ preview_previous: { ...period, company: c.identity.company, source: "Test", unit: "EUR", rows: "" } }))
      .rejects.toThrow(/alone/);
  });

  it("ties stock, payroll and supplier obligations to the closing inventory and employee notes", async () => {
    const c = company("Kaubanäide OÜ", [43100, 0, 43100, 32000, 0, 32000, 4000, 1000, 11100,
      35000, 0, -6900, 0, -22000, 0, 0, 6100, 0, 6100, 0, 6100],
      [invoiceEntry(35000), entry(4, "2025-11-03", 1640, 2110, 10000), entry(5, "2025-12-16", 4000, 1640, 6900),
        entry(6, "2025-12-31", 6000, 2610, 22000)], [sale(35000)], 2);
    const result = await c.run({ notes: [{ topic: "employees", answer: "Kaks töötajat", evidence: "Palgaarvestus" }],
      preparation: { ...c.identity, balances: [{ account_id: 1640, closing_eur: 3100, evidence: "Inventuurileht" }] } });
    compare(result);
    // RPS § 14 lg 1¹ exempts the micro-enterprise itself, also when it files the small company's report.
    expect(result.category).toMatchObject({ activity_report: "micro_exemption", inputs: { average_employees: 2 } });
    expect(result.preparation.missing.notes).not.toContain("employees");
    expect(result.preparation.missing.notes).toContain("inventory");
    expect(result.preparation.priority_notes).toEqual(expect.arrayContaining([
      expect.objectContaining({ topic: "inventory", accounts: [1640], status: "open" }),
      expect.objectContaining({ topic: "employees", status: "owner_supplied" }),
    ]));
    expect(result.preparation.missing.account_evidence).toEqual(expect.arrayContaining([2110, 2610]));
    expect(result.preparation.missing.account_evidence).not.toContain(1640);
    expect(await c.handover()).toMatchObject({ compared_rows: 21, review_queue: { total: 0 },
      missing: { account_evidence: expect.arrayContaining([1640, 2110, 2610]) } });
  });

  it("separates securities cost, broker cash and net financial income in an investing company", async () => {
    const c = company("Investeeringunäide OÜ", [5117, 0, 5117, 0, 0, 0, 4000, 1000, 5117, 0, 0, 0, 0, 0, 0, 0, 0, 117, 117, 0, 117],
      [entry(3, "2025-01-06", 1120, 1020, 4000), entry(4, "2025-01-07", 1130, 1120, 3000),
        entry(5, "2025-09-10", 1120, 8330, 120), entry(6, "2025-09-10", 8610, 1120, 3)]);
    const result = await c.run({ preparation: { ...c.identity, balances: [
      { account_id: 1120, closing_eur: 1117, evidence: "Broker cash" },
      { account_id: 1130, closing_eur: 3000, evidence: "Broker positions at cost" }] } });
    compare(result);
    expect(result.rows.find(row => row.id === "finance")?.sources).toEqual(expect.arrayContaining([
      { account_id: 8330, amount: 120 }, { account_id: 8610, amount: -3 }]));
    expect(result.preparation.balance_differences).toEqual([]);
    expect(result.preparation.missing.management).toContain("investments");
    expect(await c.handover()).toMatchObject({ compared_rows: 21, review_queue: { total: 0 },
      missing: { management: expect.arrayContaining(["investments"]) } });
  });
});
