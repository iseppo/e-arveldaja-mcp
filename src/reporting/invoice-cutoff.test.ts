import { describe, expect, it, vi } from "vitest";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { account, ledger } from "../__fixtures__/year-check.js";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { annualInvoiceBalances, loadCutoffBooks, mergeControlTransaction, reconstructInvoices, renderCutoff, type BalanceRead } from "./invoice-cutoff.js";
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
  it.each([100, 101])("keeps the other partner verified when the first of %i payments has no allocations", async count => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const tx = Array.from({ length: count }, (_, i) => {
        const row = payment(i + 1, 1, date, false);
        if (i === 0) row.items = [];
        else { row.clients_id = 13; row.items![0].relation_id = 2; }
        return row;
      });
      const invoices = [{ ...purchase, gross_price: 1 }, { ...purchase, id: 2, number: "O2", clients_id: 13,
        gross_price: count - 1 + 40, payment_status: "PARTIALLY_PAID" }];
      const journals = [...invoices.map(inv => ({ ...entry(2000 + inv.id!, 5100, ap, inv.gross_price, "PURCHASE_INVOICE", inv.id!),
        clients_id: inv.clients_id })), ...tx.map(t => ({ ...entry(t.id!, ap, 1020, t.amount, "TRANSACTION", t.id!), clients_id: t.clients_id }))];
      const get = vi.fn(async (id: number) => tx[id - 1]);
      const api = { journals: { listAll: async () => journals, listAllWithPostings: async () => journals },
        readonly: { getAccounts: async () => accounts }, transactions: { listAll: async () => tx.map(t => ({ ...t, items: undefined })), get },
        purchaseInvoices: { listAll: async () => invoices } } as unknown as ApiContext;
      const ops = createReportingOperations(api, false);
      for (const report of ["month_end", "aging"] as const) {
        get.mockClear();
        const run = (balanceHandle?: string) => ops.run({ report, month: "2026-12", asOfDate: end, balanceHandle });
        let output = await run();
        if (count > 100) {
          expect(output).toMatchObject({ value: { balance_progress: { verified: 99, unverified: 1, remaining: 1 } } });
          if (!output.ok || !("balance_progress" in output.value)) throw new Error("Missing progress");
          output = await run(output.value.balance_progress!.balance_handle);
        }
        const summary = { verified_open: 40, total_open: null, unresolved_partners: 1 };
        const warnings = expect.arrayContaining([expect.stringContaining("payment #1 (missing allocations)")]);
        expect(output).not.toHaveProperty("value.balance_progress");
        expect(output).toMatchObject({ ok: true, value: report === "month_end"
          ? { warnings, summary: { ready_to_close: false }, open_balances: { payables: summary } }
          : { payables: { warnings, cutoff: { summary, unverified: { count: 1, rows: [{ invoice_id: 1 }] } } } } });
        expect(get).toHaveBeenCalledTimes(count);
      }
    } finally { vi.useRealTimers(); }
  });
  it("resumes through 429 and a mismatch, renewing expiry only on verified progress", async () => {
    const tx = Array.from({ length: 205 }, (_, i) => payment(i + 1, 1, date, false));
    const journals = tx.map(t => entry(t.id!, ap, 1020, t.amount, "TRANSACTION", t.id!));
    const get = vi.fn(async (id: number) => tx[id - 1]);
    const list = vi.fn(async () => journals);
    const api = { journals: { listAllWithPostings: list }, readonly: { getAccounts: async () => accounts },
      transactions: { listAll: async () => tx.map(t => ({ ...t, items: undefined })), get } } as unknown as ApiContext;
    const run = async (handle?: string, scope = "aging") => {
      const read: BalanceRead = { scope, handle };
      const warnings: string[] = [];
      const result = await loadCutoffBooks(api, null, [purchase], undefined, warnings, read);
      return { result, warnings, progress: read.progress };
    };
    get.mockRejectedValueOnce(Object.assign(new Error(), { status: 429 }));
    const limited = await run();
    expect(limited).toMatchObject({ result: undefined, progress: { status: "pending", verified: 4, remaining: 201 } });
    expect(limited.warnings.join(" ")).toContain("Wait for the cooldown");
    expect(get).toHaveBeenCalledTimes(5);
    list.mockRejectedValueOnce({ status: 429 }).mockRejectedValueOnce({ status: 429 });
    const wrong = await run(limited.progress!.balance_handle, "other");
    expect(wrong.progress).toEqual({ status: "restart_required", total: 0, verified: 0, remaining: 0 });
    const held = await run(limited.progress!.balance_handle);
    expect(held.progress).toEqual(limited.progress);
    expect(held.result).toBeUndefined();
    expect(held.warnings.join(" ")).toContain("Wait for the cooldown");
    const next = await run(limited.progress!.balance_handle);
    expect(next.progress).toMatchObject({ status: "pending", verified: 104, remaining: 101 });
    expect(next.progress!.balance_handle).not.toBe(limited.progress!.balance_handle);
    expect(get.mock.calls[5]).toEqual([1]);
    get.mockResolvedValueOnce({ ...tx[104], amount: 99 });
    const mismatch = await run(next.progress!.balance_handle);
    expect(mismatch).toMatchObject({ result: undefined, progress: { status: "pending", verified: 203, unverified: 1, remaining: 1 } });
    const complete = await run(mismatch.progress!.balance_handle);
    expect(complete.result?.unverifiedDetails).toBe(1);
    expect(complete.warnings.join(" ")).toContain("payment #105 (payment mismatch)");
    get.mockRejectedValueOnce({ status: 503 });
    const transient = await run();
    expect(transient.progress).toMatchObject({ verified: 99, remaining: 106 });
    const missed = await run(transient.progress!.balance_handle);
    expect(missed.progress).toMatchObject({ verified: 199, remaining: 6 });
    // The response carrying the rotated handle was lost. Resume with its predecessor.
    const recovered = await run(transient.progress!.balance_handle);
    expect(recovered.result?.unverifiedDetails).toBeUndefined();
    expect(recovered.result?.transactions.every(t => t.items?.length)).toBe(true);
    expect((await run(missed.progress!.balance_handle)).progress?.status).toBe("restart_required");
    const start = performance.now();
    const now = vi.spyOn(performance, "now").mockReturnValue(start);
    try {
      const first = await run();
      now.mockReturnValue(start + 25 * 60_000);
      const second = await run(first.progress!.balance_handle);
      now.mockReturnValue(start + 40 * 60_000);
      list.mockRejectedValueOnce({ status: 429 });
      expect((await run(second.progress!.balance_handle)).progress).toEqual(second.progress);
      now.mockReturnValue(start + 56 * 60_000);
      const expired = await run(second.progress!.balance_handle);
      expect(expired).toMatchObject({ result: undefined, progress: { status: "restart_required" } });
      expect(expired.warnings.join(" ")).toContain("expired");
    } finally { now.mockRestore(); }
  });
  it("verifies 101 payments across pages and rejects changed or reused handles before reading details", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const payments = Array.from({ length: 101 }, (_, i) => payment(i + 1, i < 100 ? 9 : 100, i < 100 ? date : later, false));
      const headers: Transaction[] = payments.map(t => ({ ...t, items: undefined }));
      const journals = [entry(1000, 5100, ap, 1000, "PURCHASE_INVOICE", 1),
        ...payments.map(t => entry(t.id! + 200, ap, 1020, t.amount, "TRANSACTION", t.id!, t.date))];
      const get = vi.fn(async (id: number) => payments[id - 1]);
      const api = { journals: { listAll: async () => journals, listAllWithPostings: async () => journals },
        readonly: { getAccounts: async () => accounts }, transactions: { listAll: async () => headers, get },
        purchaseInvoices: { listAll: async () => [purchase] } } as unknown as ApiContext;
      const ops = createReportingOperations(api, false);
      const warnings: string[] = [];
      expect(await loadCutoffBooks(api, null, [purchase], undefined, warnings)).toBeUndefined();
      expect(warnings.join(" ")).toMatch(/101 payments.*full history.*run_accounting_report.*balance_handle/);
      expect(get).not.toHaveBeenCalled();
      const check = (balanceHandle?: string) => ops.run({ report: "month_end", month: "2026-12", balanceHandle });
      const first = await check();
      expect(first).toMatchObject({ ok: true, value: {
        balance_progress: { status: "pending", total: 101, verified: 100, remaining: 1, balance_handle: expect.any(String) },
        summary: { ready_to_close: false, balance_verification: "not_performed" } } });
      expect(first).not.toHaveProperty("value.open_balances");
      if (!first.ok || first.value.report !== "month_end") throw new Error("Missing month report");
      const handle = first.value.balance_progress!.balance_handle!;
      const restart = { ok: true, value: { balance_progress: { status: "restart_required", verified: 0 } } };
      expect(await ops.run({ report: "aging", asOfDate: end, balanceHandle: handle })).toMatchObject(restart);
      const other = createReportingOperations({ ...api }, false);
      expect(await other.run({ report: "month_end", month: "2026-12", balanceHandle: handle })).toMatchObject(restart);
      const originalApi = api.transactions;
      api.transactions = { ...originalApi } as ApiContext["transactions"];
      expect(await check(handle)).toMatchObject(restart);
      api.transactions = originalApi;
      journals[0].effective_date = "2026-12-24";
      expect(await check(handle)).toMatchObject(restart);
      journals[0].effective_date = date;
      headers[100].date = "2027-01-20";
      expect(await check(handle)).toMatchObject(restart);
      headers[100].date = later;
      expect(get).toHaveBeenCalledTimes(100);
      const parallel = await Promise.all([check(handle), check(handle)]);
      expect(parallel).toContainEqual(expect.objectContaining({ ok: true, value: expect.objectContaining({
        open_balances: expect.objectContaining({ payables: expect.objectContaining({ total_open: 100 }) }) }) }));
      expect(parallel.filter(r => r.ok && r.value.report === "month_end" && r.value.balance_progress?.status === "restart_required")).toHaveLength(1);
      expect(await check(handle)).toMatchObject(restart);
      expect(get).toHaveBeenCalledTimes(101);
    } finally { vi.useRealTimers(); }
  });
  it("holds the month for a partnerless opening prepayment while preserving the verified invoice balance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const data = books(false);
      data.accounts = [...accounts, account(1320, "Ettemaksed tarnijatele", "Varad")];
      data.journals.unshift({ ...entry(301, 1320, 1020, 100, "INITIAL", 1, "2026-01-01"), clients_id: undefined });
      const api = { journals: { listAll: async () => data.journals, listAllWithPostings: async () => data.journals },
        readonly: { getAccounts: async () => data.accounts }, transactions: { listAll: async () => data.transactions },
        purchaseInvoices: { listAll: async () => [purchase] } } as unknown as ApiContext;
      const ops = createReportingOperations(api, false);
      const summary = { total_open: 700, prepayment_gap_partners: 1, unresolved_partners: 0 };
      const warnings = expect.arrayContaining([expect.stringContaining("prepayment_gaps")]);
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { warnings, open_balances: { payables: summary }, summary: { ready_to_close: false } } });
      expect(await ops.run({ report: "aging", asOfDate: end })).toMatchObject({
        ok: true, value: { payables: { warnings, cutoff: { summary } } } });
      data.journals[0].clients_id = 12;
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { summary: { ready_to_close: false }, open_balances: { payables: { total_open: 700 } },
          close_checklist: { sales_checked: false, checks: expect.arrayContaining([expect.objectContaining({ code: "limited_scope" })]) } } });
      api.saleInvoices = { listAll: async () => [] } as unknown as ApiContext["saleInvoices"];
      expect(await createReportingOperations(api, true).run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { summary: { ready_to_close: true }, open_balances: { payables: { total_open: 700 } } } });
    } finally { vi.useRealTimers(); }
  });
  it.each(["invoice", "journal", "opening"])("does not bypass historical checks with only a malformed %s date", async kind => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const bad = "2026-13-01";
      const journals = kind === "invoice" ? [] : [entry(1, 5100, ap, 22, kind === "opening" ? "INITIAL" : "ENTRY", 1, bad)];
      const api = { journals: { listAll: async () => journals, listAllWithPostings: async () => journals },
        readonly: { getAccounts: async () => accounts }, transactions: { listAll: async () => [] },
        purchaseInvoices: { listAll: async () => kind === "invoice" ? [{ ...purchase, journal_date: bad }] : [] } } as unknown as ApiContext;
      expect(await createReportingOperations(api, false).run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { open_balances: { payables: { total_open: null, unresolved_partners: 1 } }, summary: { ready_to_close: false } } });
    } finally { vi.useRealTimers(); }
  });
  it("flags both manual control balances without invoice headers at the same year, month and aging cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const journals = [entry(1, ar, 3100, 715, "ENTRY", 1), entry(2, 5100, ap, 338, "ENTRY", 2)];
      const list = async () => [];
      const api = { journals: { listAll: async () => journals.map(j => ({ ...j, postings: [] })), listAllWithPostings: async () => journals,
        get: async (id: number) => journals.find(j => j.id === id) },
        readonly: { getAccounts: async () => accounts, getAccountDimensions: list, getBankAccounts: list,
          getInvoiceInfo: async () => ({ invoice_company_name: "Näidis OÜ" }) },
        clients: { listAll: list }, transactions: { listAll: list }, saleInvoices: { listAll: list }, purchaseInvoices: { listAll: list } } as unknown as ApiContext;
      const ops = createReportingOperations(api, true);
      const year = await loadYearCheck(api, { year: 2026, coverage: "complete" }, true, today);
      const balance = (ledger: number) => ({ as_of_date: end, total_open: null, ledger, unresolved_partners: 1 });
      const sides = { receivables: balance(715), payables: balance(338) };
      expect(year.open_balances).toMatchObject(sides);
      expect(await ops.run({ report: "month_end", month: "2026-12" })).toMatchObject({
        ok: true, value: { open_balances: sides, summary: { ready_to_close: false } } });
      expect(await ops.run({ report: "aging", asOfDate: end })).toMatchObject({ ok: true, value: {
        receivables: { cutoff: { summary: sides.receivables } }, payables: { cutoff: { summary: sides.payables } } } });
    } finally { vi.useRealTimers(); }
  });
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
  it.each(["", null, "NOT_PAID"])("finds a settled invoice that is still unpaid in the live form %j", status => {
    const data = books();
    data.transactions[1].date = data.journals[2].effective_date = end;
    const unpaid = sale(1, { payment_status: status as SaleInvoice["payment_status"] });
    expect(reconstructInvoices(data, [unpaid], true, end, undefined, today)!.summary).toMatchObject({ total_open: 0, status_conflicts: 1 });
    data.transactions.splice(1);
    data.journals.splice(2);
    expect(reconstructInvoices(data, [unpaid], true, end, undefined, today)!.summary).toMatchObject({ total_open: 700, status_conflicts: 0 });
  });
  it.each([["", 0], [null, 0], ["", 300], [null, 300], ["NOT_PAID", 0], ["PARTIALLY_PAID", 300]] as const)(
    "has no conflict when a write-off explains the zero (status %j, %i paid)", (status, paid) => {
      const check = (writtenOff: string, asOf: string) => {
        const data = books();
        data.transactions.splice(paid ? 1 : 0);
        data.journals.splice(paid ? 2 : 1);
        data.journals.push(entry(103, 5100, ar, 1000 - paid, "SALE_INVOICE_HOPELESS", 1, writtenOff));
        return reconstructInvoices(data, [sale(1, { payment_status: status as SaleInvoice["payment_status"] })], true, asOf, undefined, today)!;
      };
      for (const report of [check(date, end), check(later, today)]) {
        expect(report.summary).toMatchObject({ total_open: 0, status_conflicts: 0, unresolved_partners: 0 });
        expect(report.summary).not.toHaveProperty("subsequent_status_conflicts");
      }
      const before = check(later, end).summary;
      expect(before).toMatchObject({ total_open: 1000 - paid, unresolved_partners: 0 });
      expect(before).not.toHaveProperty("subsequent_status_conflicts");
    });
  it("holds a sale stored as CREDIT_INVOICE at the amount e-arveldaja booked", () => {
    const data = books();
    data.transactions.splice(0);
    data.journals.splice(1);
    const report = reconstructInvoices(data, [sale(1, { payment_status: "" as SaleInvoice["payment_status"], sale_invoice_type: "CREDIT_INVOICE" })], true, end, undefined, today)!;
    expect(report.partners).toMatchObject([{ verified: false, gaps: expect.arrayContaining(["credit_type_review"]), difference: 0 }]);
    expect(report.unverified.face_value_eur).toBe(1000);
  });
  it("keeps the conflict when payments alone settled the invoice before a write-off", () => {
    const data = books();
    data.transactions[1].date = data.journals[2].effective_date = end;
    data.journals.push(entry(103, 5100, ar, 20, "SALE_INVOICE_HOPELESS", 1, later));
    expect(reconstructInvoices(data, [sale(1, { payment_status: "" as SaleInvoice["payment_status"] })], true, end, undefined, today)!.summary)
      .toMatchObject({ status_conflicts: 1 });
  });
  it("calls an invoice reduced only by a credit note partially paid, as e-arveldaja does", () => {
    const input = books();
    input.transactions.splice(0);
    input.journals.splice(1);
    input.journals.push(entry(103, 3100, ar, 100, "SALE_INVOICE", 3));
    const source = [sale(1, { payment_status: "PARTIALLY_PAID" }),
      sale(3, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: 1, gross_price: -100 })];
    expect(reconstructInvoices(input, source, true, end, undefined, today)!.open).toMatchObject([{ base_gross_price: 900, payment_status: "PARTIALLY_PAID" }]);
  });
  describe("a foreign purchase invoice paid with an exchange gain", () => {
    const settled = (gain = 0.12, account = 8500) => {
      const input = books(false);
      input.accounts = [...input.accounts, { ...input.accounts[0]!, id: 8500, balance_type: "C", account_type_est: "Tulud", name_est: "Kasum/kahjum valuutakursi muutustest" }];
      input.transactions.splice(1);
      input.journals.splice(2);
      input.journals[0] = entry(101, 5100, ap, 18.52, "PURCHASE_INVOICE", 1);
      Object.assign(input.transactions[0], { amount: 18.4, items: [{ ...input.transactions[0].items![0], amount: 18.52 },
        { amount: -gain, accounts_id: account, relation_table: "accounts", relation_id: account }] });
      input.journals[1].postings = [{ type: "D", accounts_id: ap, amount: 18.52 }, { type: "C", accounts_id: 1020, amount: 18.4 },
        { type: "C", accounts_id: 8500, amount: 0.12 }];
      return reconstructInvoices(input, [{ ...purchase, cl_currencies_id: "USD", gross_price: 20, base_gross_price: 18.52 }], false, end, undefined, today)!;
    };
    it("is a verified zero", () => {
      expect(settled().partners).toMatchObject([{ verified: true, total_open: 0, gaps: [], rows: [{ closing: 0, payments: -18.52 }] }]);
    });
    it.each([["amount", 0.11, 8500], ["account", 0.12, 5100]])("stays open when the %s of the gain is not in the entry", (_, gain, account) => {
      expect(settled(gain, account).partners[0]).toMatchObject({ verified: false, gaps: expect.arrayContaining(["payment_link_missing"]) });
    });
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
  describe("foreign-currency invoices", () => {
    // USD 1100 booked at 1000 EUR, paid in EUR: 300 in December, 700 on `settled`.
    const usd = { cl_currencies_id: "USD", gross_price: 1100, base_gross_price: 1000 };
    function foreign(sales: boolean, settled: string) {
      const data = books(sales);
      data.transactions[1].date = data.journals[2].effective_date = settled;
      return data;
    }
    const check = (data: ReturnType<typeof books>, sales: boolean, extra: (SaleInvoice | PurchaseInvoice)[] = [], patch = {}) =>
      reconstructInvoices(data, [{ ...(sales ? sale() : purchase), ...usd, ...patch }, ...extra], sales, end, undefined, today)!;
    it.each([true, false])("does not hold a partner whose invoices are all settled (sales %s)", sales => {
      const result = check(foreign(sales, end), sales);
      expect(result.partners[0]).toMatchObject({ verified: true, closing: 0, ledger: 0, gaps: [] });
      expect(result.summary).toMatchObject({ total_open: 0, unresolved_partners: 0 });
      expect(result.open).toEqual([]);
    });
    it.each([true, false])("holds a balance that was open at the cutoff and paid later (sales %s)", sales => {
      const result = check(foreign(sales, later), sales);
      expect(result.partners[0]).toMatchObject({ verified: false, closing: 700, gaps: ["currency_review"] });
      expect(result.summary).toMatchObject({ total_open: null, unresolved_partners: 1 });
    });
    it("holds the partner while another of its invoices is open", () => {
      const data = foreign(false, end);
      data.journals.push(entry(102, 5100, ap, 50, "PURCHASE_INVOICE", 2));
      const result = check(data, false, [{ ...purchase, id: 2, number: "O2", gross_price: 50, payment_status: "NOT_PAID" }]);
      expect(result.partners[0]).toMatchObject({ verified: false, closing: 50, gaps: ["currency_review"] });
    });
    it("holds two foreign invoices whose balances only cancel each other out", () => {
      const data = foreign(false, end);
      data.transactions[1].amount = data.transactions[1].items![0].amount = 750;
      data.journals[2] = entry(208, ap, 1020, 750, "TRANSACTION", 8, end);
      data.journals.push(entry(102, 5100, ap, 50, "PURCHASE_INVOICE", 2));
      const result = check(data, false, [{ ...purchase, ...usd, id: 2, number: "O2", gross_price: 55, base_gross_price: 50, payment_status: "NOT_PAID" }]);
      expect(result.partners[0]).toMatchObject({ verified: false, closing: 0, ledger: 0 });
      expect(result.partners[0].gaps).toEqual(expect.arrayContaining(["overpayment_or_reverse_balance", "currency_review"]));
    });
    it("keeps the hold when a manual entry moves the settled partner's ledger", () => {
      const data = foreign(false, end);
      data.journals.push(entry(300, 5100, ap, 2, "ENTRY", 0));
      const result = check(data, false);
      expect(result.partners[0]).toMatchObject({ verified: false, ledger: 2 });
      expect(result.partners[0].gaps).toEqual(expect.arrayContaining(["manual_or_unmatched", "ledger_difference", "currency_review"]));
    });
    it("holds a settled invoice whose currency is missing", () => {
      const result = check(foreign(false, end), false, [], { cl_currencies_id: undefined });
      expect(result.partners[0]).toMatchObject({ verified: false, closing: 0, gaps: ["currency_review"] });
    });
    it("keeps the hold when the payment status contradicts a zero balance", () => {
      const result = check(foreign(false, end), false, [], { payment_status: "PARTIALLY_PAID" });
      expect(result.partners[0]).toMatchObject({ verified: false, closing: 0, gaps: ["status_not_explained", "currency_review"] });
    });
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
  it("reuses completed allocations only for subsequent document pages of the same ledger", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
    try {
      const sales = Array.from({ length: 101 }, (_, i) => sale(i + 1, { payment_status: i ? "NOT_PAID" : "PAID" }));
      const journals = [...sales.map(inv => entry(1000 + inv.id!, ar, 3100, 1000, "SALE_INVOICE", inv.id!)),
        entry(2001, 5100, ap, 1000, "PURCHASE_INVOICE", 1), entry(2002, ap, ar, 1000, "SETTLEMENT", 5),
        ...Array.from({ length: 31 }, (_, i) => entry(3000 + i, 5100, 1020, 20, "ENTRY", 3000 + i))];
      const get = vi.fn(async (id: number) => ({ ...sales[id - 1], settlements: id === 1 ? [5] : [] }));
      const api = { journals: { listAll: async () => journals, listAllWithPostings: async () => journals },
        readonly: { getAccounts: async () => accounts, getAccountDimensions: async () => [], getBankAccounts: async () => [],
          getInvoiceInfo: async () => ({ invoice_company_name: "Näidis OÜ" }) },
        clients: { listAll: async () => [] }, transactions: { listAll: async () => [] },
        saleInvoices: { listAll: async () => sales, get },
        purchaseInvoices: { listAll: async () => [{ ...purchase, settlements: [5] }] } } as unknown as ApiContext;
      const ops = createReportingOperations(api, true);
      const run = async (balanceHandle?: string, documentSource?: string) => {
        const result = await ops.run({ report: "month_end", month: "2026-12", balanceHandle,
          documentSource, documentOffset: documentSource ? 30 : undefined });
        if (!result.ok || result.value.report !== "month_end") throw Error("Missing month");
        return result.value;
      };
      const handle = (await run()).balance_progress!.balance_handle!;
      const first = await run(handle);
      expect(first.document_review).toMatchObject({ complete: true, next_offset: 30 });
      const source = first.document_review!.source;
      expect((await run(undefined, source)).document_review).toMatchObject({ offset: 30, source, complete: true });
      expect(get).toHaveBeenCalledTimes(101);
      expect((await run(handle)).balance_progress?.status).toBe("restart_required");
      sales[0].gross_price = 999;
      expect((await run(undefined, source)).balance_progress?.status).toBe("pending");
      sales[0].gross_price = 1000;
      vi.advanceTimersByTime(31 * 60_000);
      expect((await run(undefined, source)).balance_progress?.status).toBe("pending");
    } finally { vi.useRealTimers(); }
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
      const age = await ops.run({ report: "aging", asOfDate: end });
      expect(age).toMatchObject({ ok: true, value: {
        balance_progress: { status: "pending", total: 102, verified: 100, remaining: 2 },
        payables: { cutoff: undefined, warnings: expect.arrayContaining([expect.stringContaining("balance_handle")]) } } });
      if (!age.ok || age.value.report !== "aging") throw new Error("Missing aging report");
      expect(getSale).toHaveBeenCalledTimes(201);
      expect(await ops.run({ report: "aging", asOfDate: end, balanceHandle: age.value.balance_progress!.balance_handle }))
        .toMatchObject({ ok: true, value: {
          receivables: { cutoff: { summary: { total_open: 100000 } } },
          payables: { cutoff: { summary: { total_open: 0 } } } } });
      expect(getSale).toHaveBeenCalledTimes(202);
      expect(getPurchase).toHaveBeenCalledTimes(2);
      sales[1].settlements = [];
      sales[2].settlements = [];
      const month = await ops.run({ report: "month_end", month: "2026-12" });
      expect(month).toMatchObject({ ok: true, value: {
        open_balances: { receivables: { total_open: 100000 }, payables: { total_open: 0 } } } });
      if (!month.ok || month.value.report !== "month_end") throw Error("Missing month");
      // Only the detail response changes. A page from the previous review
      // must not be used once a purchase settlement disappears.
      getPurchase.mockResolvedValueOnce({ ...purchase, items: [{ custom_title: "Teenus" }], settlements: [] });
      expect(await ops.run({ report: "month_end", month: "2026-12", documentSource: month.value.document_review!.source }))
        .toMatchObject({ ok: true, value: { document_review: { restart_required: true, request_draft: null } } });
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
