import { describe, expect, it, vi } from "vitest";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { account, ledger } from "../__fixtures__/year-check.js";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { annualInvoiceBalances, loadCutoffBooks, mergeControlTransaction, reconstructInvoices, renderCutoff } from "./invoice-cutoff.js";
import { computeAgingBuckets } from "../tools/aging-analysis.js";
import { checkInvoices } from "./year-check/invoices.js";
import { createReportingOperations } from "./operations.js";
import { loadYearCheck } from "./year-check/loader.js";

const end = "2026-12-31", today = "2027-02-14", date = "2026-12-23", later = "2027-01-19";
const ar = 1210, ap = 2110;
const accounts = [account(ar, "Ostjate arved", "Varad"), account(ap, "Võlad tarnijatele", "Kohustused"),
  account(1020, "Pank", "Varad"), account(3100, "Tulu", "Tulud"), account(5100, "Ost", "Kulud")];
function sale(id = 1, patch: Partial<SaleInvoice> = {}): SaleInvoice {
  return { id, clients_id: 12, client_name: "Näidis", status: "CONFIRMED", payment_status: "PAID",
    create_date: date, journal_date: date, term_days: 15, gross_price: 1000, receivable_accounts_id: ar,
    cl_currencies_id: "EUR", sale_invoice_type: "INVOICE", number_suffix: String(id), number: "T-" + id,
    cl_templates_id: 4, cl_countries_id: "EST", show_client_balance: false, ...patch };
}
const purchase: PurchaseInvoice = { id: 1, clients_id: 12, client_name: "Tarnija", number: "O1", status: "CONFIRMED",
  payment_status: "PAID", create_date: date, journal_date: date, term_days: 15, gross_price: 1000,
  liability_accounts_id: ap, cl_currencies_id: "EUR" };
function entry(id: number, debit: number, credit: number, amount: number, operation_type: string, operations_id: number, effective_date = date): Journal {
  return { id, registered: true, clients_id: 12, operation_type, operations_id, effective_date,
    postings: [{ type: "D", accounts_id: debit, amount }, { type: "C", accounts_id: credit, amount }] };
}
function payment(id: number, amount: number, day: string, sales: boolean, refund = false): Transaction {
  return { id, date: day, status: "CONFIRMED", type: sales !== refund ? "D" : "C", clients_id: 12, amount, accounts_dimensions_id: 1,
    cl_currencies_id: "EUR", items: [{ amount, accounts_id: sales ? ar : ap, relation_id: 1,
      relation_table: sales ? "sale_invoices" : "purchase_invoices" }] };
}
function books(sales = true) {
  const account = sales ? ar : ap;
  const transactions = [payment(7, 300, date, sales), payment(8, 700, later, sales)];
  return { accounts, transactions, journals: [
    sales ? entry(101, ar, 3100, 1000, "SALE_INVOICE", 1) : entry(101, 5100, ap, 1000, "PURCHASE_INVOICE", 1),
    ...transactions.map(t => entry(t.id! + 200, sales ? 1020 : account, sales ? account : 1020, t.amount, "TRANSACTION", t.id!, t.date))] };
}
describe("dated invoice control ledger", () => {
  it("only withholds an overpaid balance if the excess was already present at cutoff", () => {
    const data = books();
    const check = () => reconstructInvoices(data, [sale()], true, end, undefined, today)!;
    for (const day of [later, date]) {
      data.transactions[1] = payment(8, 800, day, true);
      data.journals[2] = entry(208, 1020, ar, 800, "TRANSACTION", 8, day);
      if (day === later) expect(check().summary).toMatchObject({ total_open: 700, subsequent_gap_partners: 1 });
      else expect(check().summary.total_open).toBeNull();
    }
  });
  it("preserves NOT_PAID conflicts when a further payment overpays the invoice", () => {
    const data = books();
    const check = () => reconstructInvoices(data, [sale(1, { payment_status: "NOT_PAID" })], true, end, undefined, today)!;
    data.transactions.push(payment(9, 100, later, true));
    data.journals.push(entry(209, 1020, ar, 100, "TRANSACTION", 9, later));
    expect(check().summary).toMatchObject({ total_open: 700, subsequent_status_conflicts: 1 });
    data.transactions[1].date = data.journals[2].effective_date = end;
    expect(check().summary).toMatchObject({ total_open: 0, status_conflicts: 1 });
  });
  it("keeps a confirmed historical balance through later gaps and a paid zero invoice without entries", () => {
    const data = books();
    data.journals.push({ ...entry(222, ar, 3100, 40, "SALE_INVOICE", 2, later), clients_id: 45 },
      entry(223, ar, 3100, 20, "ENTRY", 3, later),
      { ...entry(224, 1020, ar, 10, "TRANSACTION", 4, later), clients_id: undefined });
    const invoices = [sale(), sale(2, { clients_id: 45, journal_date: later, create_date: later,
      cl_currencies_id: "USD", base_gross_price: 40, payment_status: "NOT_PAID" }), sale(3, { gross_price: 0 })];
    const result = reconstructInvoices(data, invoices, true, end, undefined, today)!;
    expect(result.summary).toMatchObject({ total_open: 700, unresolved_partners: 0, subsequent_gap_partners: 3 });
    expect(result.partners.map(p => p.subsequent_gaps)).toEqual([
      ["missing_partner", "unlinked_payment"], ["manual_or_unmatched"], ["currency_review"]]);
    expect(result.open.map(i => i.id)).toEqual([1]);
    expect(reconstructInvoices(data, invoices, true, today, undefined, today)!.summary.total_open).toBeNull();
    expect(reconstructInvoices(books(), [sale(1, { transactions: [999] })], true, end, undefined, today)!.summary.total_open).toBeNull();
  });
  it("does not discard a proven allocation when only a later payment is ambiguous", () => {
    const data = books();
    data.transactions[1].items![0].amount = 600;
    data.transactions.reverse();
    const result = reconstructInvoices(data, [sale(1, { transactions: [7, 8] })], true, end, undefined, today)!;
    expect(result.summary.total_open).toBe(700);
    expect(result.partners[0].subsequent_gaps).toContain("payment_link_missing");
    data.journals[2].effective_date = "unknown";
    expect(reconstructInvoices(data, [sale()], true, end, undefined, today)!.summary.total_open).toBeNull();
  });
  it("shows unmatched and FX face values outside verified aging totals", async () => {
    const invoices = [{ ...purchase, clients_id: null, gross_price: 250, payment_status: "NOT_PAID" },
      { ...purchase, id: 2, cl_currencies_id: "USD", base_gross_price: 850, payment_status: "NOT_PAID" }];
    const api = { journals: { listAllWithPostings: async () => [entry(107, 5100, ap, 850, "PURCHASE_INVOICE", 2)] },
      readonly: { getAccounts: async () => accounts }, transactions: { listAll: async () => [] },
      purchaseInvoices: { listAll: async () => invoices } } as unknown as ApiContext;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      expect(await createReportingOperations(api, false).run({ report: "aging", asOfDate: end })).toMatchObject({
        ok: true, value: { payables: { unmatched: { count: 1, total: 250 }, total_invoices: 0, total_unpaid_face_value: 0,
          cutoff: { summary: { total_open: null }, unverified: { count: 2, face_value_eur: 1100, rows: [
            { invoice_id: 1, face_value_eur: 250 }, { invoice_id: 2, face_value_eur: 850 }] } } } } });
    } finally { vi.useRealTimers(); }
  });
  it("keeps a partial report on 429 but propagates a connection switch", async () => {
    const input = books();
    const get = vi.fn(async (id: number) => {
      if (id === 7) throw Object.assign(new Error(), { status: 429 });
      return input.transactions[1];
    });
    const api = { journals: { listAllWithPostings: async () => input.journals }, readonly: { getAccounts: async () => accounts },
      transactions: { listAll: async () => input.transactions.map(t => ({ ...t, items: undefined })), get } } as unknown as ApiContext;
    const warnings: string[] = [];
    const result = await loadCutoffBooks(api, [sale()], null, undefined, warnings);
    expect(reconstructInvoices(result, [sale()], true, end, undefined, today)?.summary.unresolved_partners).toBe(1);
    expect(warnings).toHaveLength(1);
    get.mockRejectedValueOnce(new ConnectionSwitchInterruptedError("aging", true, 0));
    await expect(loadCutoffBooks(api, [sale()], null)).rejects.toBeInstanceOf(ConnectionSwitchInterruptedError);
  });
  it.each([true, false])("does not claim a negative balance even when a later refund clears it (sales=%s)", sales => {
    const control = sales ? ar : ap;
    const data = { accounts, transactions: [payment(7, 120, date, sales), payment(8, 20, later, sales, true)],
      journals: [sales ? entry(101, ar, 3100, 100, "SALE_INVOICE", 1) : entry(101, 5100, ap, 100, "PURCHASE_INVOICE", 1),
        entry(207, sales ? 1020 : control, sales ? control : 1020, 120, "TRANSACTION", 7),
        entry(208, sales ? control : 1020, sales ? 1020 : control, 20, "TRANSACTION", 8, later)] };
    const source = [{ ...(sales ? sale() : purchase), gross_price: 100 }];
    const result = reconstructInvoices(data, source, sales, end, undefined, today)!;
    expect(result.summary).toMatchObject({ ledger: -20, total_open: null, unresolved_partners: 1 });
    expect(result.partners[0].gaps).toContain("overpayment_or_reverse_balance");
    expect(result.partners[0].rows[0].subsequent).toMatchObject([{ kind: "refunds", amount: 20 }]);
    expect(result.open).toEqual([]);
    expect(renderCutoff(result, "full").cutoff).toMatchObject({ status: "incomplete", confirmation_drafts: [] });
    expect(reconstructInvoices(data, source, sales, today, undefined, today)?.summary.total_open).toBe(0);
  });
  it.each(["INITIAL", "ENTRY"])("an unmapped custom %s cannot prove zero receivables or payables", operation => {
    const data = { accounts: [account(1199, "Klientide koond", "Varad"), account(2199, "Hankijate koond", "Kohustused")],
      journals: [entry(111, 1199, 2199, 100, operation, 1)], transactions: [] };
    for (const sales of [true, false]) {
      const report = reconstructInvoices(data, [], sales, end, undefined, today)!;
      expect(renderCutoff(report, "full").cutoff).toMatchObject({ status: "unavailable", control_account_gap: true,
        total_open: null, verified_open: null, ledger: null, confirmation_drafts: [] });
    }
  });
  it("holds an unmatched refund that increases a debt beyond the invoice amount", () => {
    const data = books();
    data.transactions = [payment(7, 20, date, true, true)];
    data.journals = [data.journals[0], entry(207, ar, 1020, 20, "TRANSACTION", 7)];
    const report = reconstructInvoices(data, [sale(1, { payment_status: "NOT_PAID" })], true, end, undefined, today)!;
    expect(report.partners[0].gaps).toContain("refund_exceeds_payments");
    expect(report.summary.total_open).toBeNull();
    expect(report.open).toEqual([]);
  });
  it("separates a later status conflict from one that already existed at cutoff", () => {
    const partial = reconstructInvoices(books(), [sale(1, { payment_status: "PARTIALLY_PAID" })], true, end, undefined, today)!;
    expect(partial.summary).toMatchObject({ total_open: 700, status_conflicts: 0, subsequent_status_conflicts: 1 });
    const report = reconstructInvoices(books(), [sale(1, { payment_status: "NOT_PAID" })], true, end, undefined, today)!;
    expect(report.summary).toMatchObject({ total_open: 700, status_conflicts: 0, subsequent_status_conflicts: 1 });
    expect(report.partners[0].rows[0].subsequent_status_conflict).toBe("NOT_PAID_but_settled");
    expect(renderCutoff(report, "full").cutoff).toMatchObject({ confirmation_drafts: [{ balance: 700 }] });
    const data = books();
    data.transactions[1].date = data.journals[2].effective_date = end;
    const settled = reconstructInvoices(data, [sale(1, { payment_status: "PARTIALLY_PAID" })], true, end, undefined, today)!;
    expect(settled.partners[0].gaps).toContain("status_not_explained");
    const earlier = reconstructInvoices(data, [sale(1, { payment_status: "NOT_PAID" })], true, end, undefined, today)!;
    expect(earlier.summary).toMatchObject({ total_open: 0, status_conflicts: 1 });
    expect(earlier.partners[0].rows[0].status_conflict).toBe("NOT_PAID_but_settled");
    expect(renderCutoff(earlier, "full").cutoff).toMatchObject({ confirmation_drafts: [] });
  });
  it("keeps a later multi-invoice offset unallocated without cancelling proven historical claims", () => {
    const invoices = [sale(1, { settlements: [5] }), sale(2, { gross_price: 500, settlements: [5] })];
    const data = { accounts, transactions: [], journals: [books().journals[0], entry(102, ar, 3100, 500, "SALE_INVOICE", 2)] };
    const run = () => reconstructInvoices(data, invoices, true, end, undefined, today)!;
    expect(run().summary.total_open).toBeNull();
    const settlement = entry(103, ap, ar, 1500, "SETTLEMENT", 5, later);
    data.journals.push(settlement);
    expect(run().summary).toMatchObject({ total_open: 1500, unresolved_partners: 0 });
    expect(run().partners[0].subsequent_gaps).toEqual(["unlinked_settlement", "status_not_explained"]);
    settlement.clients_id = 45;
    expect(run().summary.total_open).toBeNull();
    settlement.clients_id = 12;
    settlement.effective_date = end;
    expect(run().summary.total_open).toBeNull();
  });
  it("separates a later unlinked payment or credit without an invoice backlink", () => {
    const data = books();
    data.transactions[1].items = [];
    const report = reconstructInvoices(data, [sale()], true, end, undefined, today)!;
    expect(report.summary.total_open).toBe(700);
    expect(report.partners[0].subsequent_gaps).toContain("unlinked_payment");
    data.transactions.pop();
    data.journals[2] = entry(109, 3100, ar, 700, "SALE_INVOICE", 2, later);
    const credit = sale(2, { journal_date: later, create_date: later, gross_price: -700,
      sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: 999 });
    const result = reconstructInvoices(data, [sale(), credit], true, end, undefined, today)!;
    expect(result.summary.total_open).toBe(700);
    expect(result.partners[0].subsequent_gaps).toContain("credit_link_missing");
  });
  it("keeps partnerless prepayments separate from missing control-account partners", () => {
    const data = books(false);
    data.accounts = [...accounts, account(1320, "Ettemaksed tarnijatele", "Varad")];
    data.journals.push({ ...entry(301, 1320, 1020, 100, "INITIAL", 1), clients_id: undefined });
    const run = () => reconstructInvoices(data, [purchase], false, end, undefined, today)!;
    expect(run().summary).toMatchObject({ total_open: 700, unresolved_partners: 0, prepayment_gap_partners: 1 });
    expect(run().partners[0]).toMatchObject({ clients_id: null, gaps: [], prepayment_gaps: ["missing_partner"],
      prepayments: [{ account_id: 1320, amount: 100 }] });
    data.journals.push({ ...entry(302, 5100, ap, 100, "INITIAL", 2), clients_id: undefined });
    expect(run().summary.total_open).toBeNull();
    expect(run().partners[0].gaps).toContain("missing_partner");
  });
  it("hydrates a sale and purchase offset once, with bounded annual continuation and matching month and aging balances", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const sales = Array.from({ length: 101 }, (_, i) => sale(i + 1, { payment_status: i ? "NOT_PAID" : "PAID" }));
      const journals = [...sales.map(inv => entry(1000 + inv.id!, ar, 3100, 1000, "SALE_INVOICE", inv.id!)),
        entry(2001, 5100, ap, 1000, "PURCHASE_INVOICE", 1), entry(2002, ap, ar, 1000, "SETTLEMENT", 5)];
      const getSale = vi.fn(async (id: number) => ({ ...sales[id - 1], settlements: id === 1 ? [5] : [] }));
      const getPurchase = vi.fn(async () => ({ ...purchase, items: [{ custom_title: "Teenus" }], settlements: [5] }));
      const api = { journals: { listAll: async () => journals, listAllWithPostings: async () => journals },
        readonly: { getAccounts: async () => accounts, getAccountDimensions: async () => [], getBankAccounts: async () => [],
          getInvoiceInfo: async () => ({ invoice_company_name: "Näidis OÜ" }) },
        clients: { listAll: async () => [] }, transactions: { listAll: async () => [] },
        saleInvoices: { listAll: async () => sales, get: getSale }, purchaseInvoices: { listAll: async () => [purchase], get: getPurchase } } as unknown as ApiContext;
      const run = (coverageHandle?: string, readPage = false) => loadYearCheck(api, { year: 2026,
        period: { from: "2026-01-01", to: end }, coverage: "complete", coverageHandle, readPage }, true, today);
      const first = await run();
      expect(first.coverage).toMatchObject({ status: "pending", sources: {
        sales_offsets: { fetched: 100, pending: 1 }, purchase_offsets: { fetched: 1, pending: 0 } } });
      expect(first.open_balances).toBeUndefined();
      const handle = first.coverage!.coverage_handle;
      await run(handle, true);
      expect(getSale).toHaveBeenCalledTimes(100);
      const final = await run(handle);
      expect(final.coverage).toMatchObject({ status: "complete", source_fingerprint: first.coverage!.source_fingerprint });
      expect(getSale).toHaveBeenCalledTimes(101);
      expect(getPurchase).toHaveBeenCalledTimes(1);
      expect(purchase.settlements).toBeUndefined();
      expect(sales[0].settlements).toBeUndefined();
      expect(final.open_balances).toMatchObject({ receivables: { total_open: 100000 }, payables: { total_open: 0 } });
      const ops = createReportingOperations(api, true);
      // The one-shot report cannot issue 102 additional calls. It falls back
      // to a list report. With two links already supplied it fits exactly.
      expect(await ops.run({ report: "aging", asOfDate: end })).toMatchObject({ ok: true, value: {
        payables: { cutoff: undefined, warnings: expect.arrayContaining([expect.stringContaining("100 additional reads")]) } } });
      expect(getSale).toHaveBeenCalledTimes(101);
      sales[1].settlements = [];
      sales[2].settlements = [];
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({ ok: true, value: {
        open_balances: { receivables: { total_open: 100000 }, payables: { total_open: 0 } } } });
      expect(await ops.run({ report: "aging", asOfDate: end })).toMatchObject({ ok: true, value: {
        receivables: { cutoff: { summary: final.open_balances!.receivables } },
        payables: { cutoff: { summary: final.open_balances!.payables } } } });
      delete sales[1].settlements;
      delete sales[2].settlements;
      sales[0].gross_price = 999;
      expect((await run(handle)).coverage?.status).toBe("restart_required");
    } finally { vi.useRealTimers(); }
  });
  it("uses the same balance for year, month and standalone aging, and separates due dates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const input = books();
      const sales = [sale()];
      const api = { journals: { listAll: async () => input.journals, listAllWithPostings: async () => input.journals },
        readonly: { getAccounts: async () => accounts }, transactions: { listAll: async () => input.transactions },
        saleInvoices: { listAll: async () => sales }, purchaseInvoices: { listAll: async () => [] } } as unknown as ApiContext;
      const ops = createReportingOperations(api, true);
      const year = annualInvoiceBalances(ledger({ ...input, end, asOf: today, sales, purchases: [],
        period: { from: "2026-01-01", to: end, source: "period_end" } }));
      expect(year.receivables?.total_open).toBe(700);
      const aging = await ops.run({ report: "aging", asOfDate: end });
      expect(aging).toMatchObject({ ok: true, value: { receivables: { cutoff: { summary: year.receivables },
        aging_buckets: [{ label: "current", total: 700 }] } } });
      for (const [days, overdue] of [[15, 0], [1, 700]]) {
        sales[0].term_days = days;
        const month = await ops.run({ report: "month_end", month: "2026-12" });
        expect(month).toMatchObject({ ok: true, value: { open_balances: { receivables: { total_open: 700 } },
          overdue_receivables: { total: overdue } } });
      }
      sales[0].payment_status = "NOT_PAID";
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { open_balances: { receivables: { status_conflicts: 0, subsequent_status_conflicts: 1 } } } });
      input.transactions[1].date = input.journals[2].effective_date = end;
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { summary: { ready_to_close: false }, open_balances: { receivables: { status_conflicts: 1 } } } });
    } finally { vi.useRealTimers(); }
  });
  it.each([true, false])("includes the open amount before it falls due, even after settlement (sales=%s)", sales => {
    const input = books(sales);
    const report = reconstructInvoices<SaleInvoice | PurchaseInvoice>(input, sales ? [sale()] : [purchase], sales, end, undefined, today)!;
    expect(report.summary).toMatchObject({ total_open: 700, ledger: 700, unresolved_partners: 0 });
    expect(report.partners[0].rows[0]).toMatchObject({ closing: 700, invoices: 1000, payments: -300, days_overdue: 0,
      subsequent: [{ transaction_id: 8, date: later, amount: -700 }] });
    expect(computeAgingBuckets(report.open, end).aging_buckets).toMatchObject([{ label: "current", total: 700 }]);
    expect(renderCutoff(report, "full").cutoff).toMatchObject({ confirmation_drafts: [{ status: "draft", balance: 700, clients_id: 12 }] });
    expect(renderCutoff(report, "compact").cutoff).not.toHaveProperty("partners");
    expect(checkInvoices(ledger({ ...input, end, asOf: today, sales: sales ? [sale()] : [], purchases: sales ? [] : [purchase] }))).toEqual({ findings: [] });
  });
  it("hydrates distributions from detail and rejects changed identity or amount", async () => {
    const input = books();
    const headers = input.transactions.map(t => ({ ...t, items: undefined }));
    const get = vi.fn(async (id: number) => input.transactions.find(t => t.id === id));
    const api = { journals: { listAllWithPostings: async () => input.journals }, readonly: { getAccounts: async () => accounts },
      transactions: { listAll: async () => headers, get } } as unknown as ApiContext;
    expect(await loadCutoffBooks(api, [sale()], null)).toEqual(input);
    expect(get).toHaveBeenCalledTimes(2);
    expect(mergeControlTransaction(headers[0], input.transactions[1])).toBeUndefined();
    expect(mergeControlTransaction(headers[0], { ...input.transactions[0], amount: 301 })).toBeUndefined();
  });
  it("attributes one transfer split across two invoices, a partial credit, and a refund once", () => {
    const input = books();
    input.transactions.splice(1);
    input.journals.splice(2);
    input.transactions[0].items = [{ ...input.transactions[0].items![0], amount: 100 }, { ...input.transactions[0].items![0], relation_id: 2, amount: 200 }];
    input.transactions.push(payment(9, 50, date, true, true));
    input.journals.push(entry(102, ar, 3100, 1000, "SALE_INVOICE", 2), entry(103, 3100, ar, 100, "SALE_INVOICE", 3),
      entry(209, ar, 1020, 50, "TRANSACTION", 9));
    const source = [sale(1, { payment_status: "PARTIALLY_PAID" }), sale(2, { payment_status: "PARTIALLY_PAID" }),
      sale(3, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: 1, gross_price: -100 })];
    const report = reconstructInvoices(input, source, true, end, undefined, today)!;
    expect(report.summary.total_open).toBe(1650);
    expect(report.partners[0].rows).toMatchObject([{ closing: 850, credits: -100, payments: -100, refunds: 50 }, { closing: 800 }]);
  });
  it("bridges older debt, dated offsets and write-offs without treating them as payments", () => {
    const input = books();
    input.transactions = [];
    input.journals = [input.journals[0], entry(103, 5100, ar, 20, "SALE_INVOICE_HOPELESS", 1, later),
      entry(104, ap, ar, 980, "SETTLEMENT", 5, later)];
    const report = reconstructInvoices(input, [sale(1, { settlements: [5] })], true, today, "2027-01-01", today)!;
    expect(report.partners[0]).toMatchObject({ opening: 1000, write_offs: -20, settlements: -980, closing: 0, verified: true });
  });
  it("uses only matching invoice detail for settlement links", async () => {
    const inv = sale();
    const journals = [books().journals[0], entry(104, ap, ar, 1000, "SETTLEMENT", 5, date)];
    for (const id of [1, 2]) {
      const api = { journals: { listAllWithPostings: async () => journals }, readonly: { getAccounts: async () => accounts },
        transactions: { listAll: async () => [] }, saleInvoices: { get: async () => ({ ...inv, id, settlements: [5] }) } } as unknown as ApiContext;
      const input = await loadCutoffBooks(api, [inv], null);
      expect(reconstructInvoices(input, [inv], true, end, undefined, today)?.summary.total_open).toBe(id === 1 ? 0 : null);
    }
  });
  it.each(["wrong partner", "unknown FX", "unallocated opening", "missing links"])("withholds the draft and total for %s", problem => {
    const input = books();
    const inv = sale();
    if (problem === "wrong partner") input.journals[1].clients_id = 88;
    if (problem === "unknown FX") inv.cl_currencies_id = "USD";
    if (problem === "unallocated opening") input.journals.push(entry(222, ar, 3100, 1, "INITIAL", 2));
    if (problem === "missing links") input.transactions[0].items = [];
    const report = reconstructInvoices(input, [inv], true, end, undefined, today)!;
    expect(report.summary.total_open).toBeNull();
    expect(report.open).toEqual([]);
    expect(renderCutoff(report, "full").cutoff).toMatchObject({ confirmation_drafts: [] });
  });
});
