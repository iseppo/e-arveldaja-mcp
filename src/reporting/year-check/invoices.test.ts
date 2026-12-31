import { describe, expect, it } from "vitest";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import { checkInvoices, invoiceAccountIds } from "./invoices.js";
import type { YearLedger } from "./types.js";

const end = "2035-09-30";
const later = "2035-10-12";
const early = "2034-05-04";
const recent = "2035-09-09";
const ar = 1791, ap = 2791, cash = 1087, loss = 5491, allowance = 1792;
const accounts = [
  account(ar, "Ostjate arved", "Varad"), account(ap, "Võlad tarnijatele", "Kohustused"),
  account(cash, "Kassa", "Varad"), account(3587, "Tulu", "Tulud"),
  account(5871, "Kaup", "Kulud"), account(loss, "Lootusetute nõuete kulu", "Kulud"),
  account(allowance, "Ebatõenäoliselt laekuvad arved", "Varad", "C"),
];

function sale(id: number, patch: Partial<SaleInvoice> = {}): SaleInvoice {
  return {
    id, clients_id: 813, client_name: "Näidisostja", status: "CONFIRMED", payment_status: "NOT_PAID",
    create_date: early, journal_date: early, term_days: 16, gross_price: 63.18,
    receivable_accounts_id: ar, cl_currencies_id: "EUR", sale_invoice_type: "INVOICE",
    number_suffix: String(id), number: "T-" + id, cl_templates_id: 4, cl_countries_id: "EST",
    show_client_balance: false, ...patch,
  };
}

function purchase(id: number, patch: Partial<PurchaseInvoice> = {}): PurchaseInvoice {
  return {
    id, clients_id: 813, client_name: "Näidistarnija", number: "O-" + id, status: "CONFIRMED",
    payment_status: "NOT_PAID", create_date: recent, journal_date: recent, term_days: 15,
    gross_price: 71.19, liability_accounts_id: ap, cl_currencies_id: "EUR", ...patch,
  };
}

function entry(id: number, debit: number, credit: number, amount: number, patch: Partial<Journal> = {}): Journal {
  return {
    id, clients_id: 813, registered: true, operation_type: "ENTRY", effective_date: recent,
    postings: [{ type: "D", accounts_id: debit, amount }, { type: "C", accounts_id: credit, amount }],
    ...patch,
  };
}

function issued(inv: SaleInvoice | PurchaseInvoice): Journal {
  const [debit, credit] = "sale_invoice_type" in inv ? [ar, 3587] : [5871, ap];
  const amount = inv.gross_price!;
  return entry(inv.id! + 8000, amount < 0 ? credit : debit, amount < 0 ? debit : credit, Math.abs(amount), {
    clients_id: inv.clients_id, operations_id: inv.id, effective_date: inv.journal_date,
    operation_type: "sale_invoice_type" in inv ? "SALE_INVOICE" : "PURCHASE_INVOICE",
  });
}

function receipt(id: number, date: string, amount: number): Transaction {
  return { id, date, clients_id: 813, status: "CONFIRMED", type: "D", accounts_dimensions_id: 98, amount, cl_currencies_id: "EUR" };
}

function received(tx: Transaction): Journal {
  return entry(tx.id! + 7000, cash, ar, tx.amount, {
    operation_type: "TRANSACTION", operations_id: tx.id, effective_date: tx.date,
  });
}

function run(sales: SaleInvoice[], extra: Partial<YearLedger> = {}) {
  return checkInvoices(ledger({
    year: 2035, period: { from: "2034-10-01", to: end, source: "period_end" },
    end, asOf: "2035-11-06", accounts, sales, transactions: [], purchases: [],
    journals: sales.map(issued), ...extra,
  }));
}

describe("year check – invoices and control accounts", () => {
  it("uses a dated settlement without hiding an independent control account mismatch", () => {
    const inv = sale(951, { payment_status: "PAID", settlements: [819] });
    const offset = entry(9641, cash, ar, 63.18, { operation_type: "SETTLEMENT", operations_id: 819 });
    const journals = [issued(inv), offset];
    expect(run([inv], { journals })).toEqual({ findings: [] });
    const stray = entry(9642, ar, cash, 100);
    for (const settlements of [undefined, [819]]) {
      expect(run([{ ...inv, settlements }], { journals: [...journals, stray] }).findings).toMatchObject([
        { code: "invoice_balance_mismatch", amounts: { ledger: 100, invoices: 0, difference: 100 } },
      ]);
    }
    const other = sale(952, { settlements: [819] });
    expect(run([inv, other], { journals: [...journals, issued(other)] }).gaps?.length).toBeGreaterThan(0);
  });
  it("applies a subsequent offset only to the current position", () => {
    const inv = purchase(954, { payment_status: "PAID", settlements: [819] });
    const offset = entry(9643, ap, cash, 71.19, { operation_type: "SETTLEMENT", operations_id: 819, effective_date: later });
    expect(run([], { purchases: [inv], journals: [issued(inv), offset] })).toEqual({ findings: [] });
  });
  describe("list rows without invoice backlinks or transaction items", () => {
    function listed(sales: SaleInvoice[], tx: Transaction[], extra: Journal[] = []) {
      return run(sales, { transactions: tx, journals: [...sales.map(issued), ...tx.map(received), ...extra] });
    }

    it("reconciles an exact paid invoice from the party ledger on either side of the cutoff", () => {
      for (const date of [recent, later]) {
        expect(listed([sale(951, { payment_status: "PAID" })], [receipt(964, date, 63.18)])).toEqual({ findings: [] });
      }
      const inv = purchase(953, { payment_status: "PAID" });
      const tx = { ...receipt(965, recent, 71.19), type: "C" };
      expect(run([], { purchases: [inv], transactions: [tx], journals: [issued(inv),
        entry(7965, ap, cash, tx.amount, { operation_type: "TRANSACTION", operations_id: tx.id })] })).toEqual({ findings: [] });
    });

    it("asks about an unlinked receipt posted directly to the control account of an unpaid sale", () => {
      const result = listed([sale(951)], [receipt(964, recent, 63.18)]);
      expect(result.findings).toMatchObject([{
        code: "invoice_balance_mismatch", sale_ids: [951], transaction_ids: [964],
        amounts: { invoices: 63.18, ledger: 0, difference: -63.18 },
      }]);
      expect(result.findings[0]!.cause_ids).toContain("journal:7964");
    });

    it("does not hide an unlinked receipt behind a second paid invoice", () => {
      const sales = [sale(951), sale(952, { payment_status: "PAID", gross_price: 21.76 })];
      const result = listed(sales, [receipt(964, recent, 63.18), receipt(965, recent, 21.76)]);
      expect(result.findings).toMatchObject([{
        code: "invoice_balance_mismatch", sale_ids: [951],
        amounts: { invoices: 63.18, ledger: 0, difference: -63.18 },
      }]);
      expect(result.gaps).toBeUndefined();
    });

    it("keeps a null-status old debt alongside a later paid invoice without dating it retroactively", () => {
      // The list can carry JSON null even though the public type only models an optional string.
      const old = Object.assign(sale(951), { payment_status: null });
      const paid = sale(952, { create_date: recent, journal_date: recent, payment_status: "PAID", gross_price: 21.76 });
      const result = listed([old, paid], [receipt(964, later, 21.76)]);
      expect(result.gaps).toBeUndefined();
      expect(result.findings).toMatchObject([{
        code: "aged_receivable", sale_ids: [951], journal_ids: [8951], invoice_count: 1,
        oldest_invoice_date: early, amounts: { outstanding: 63.18, at_cutoff: 63.18 },
      }]);
      expect(result.findings[0]!.cause_ids).toContain("sale:951");
      expect(result.findings[0]!.cause_ids).not.toContain("sale:952");
    });

    it("uses only the remaining balance of an old partially paid invoice", () => {
      const old = sale(951, { payment_status: "PARTIALLY_PAID" });
      const result = listed([old], [receipt(964, recent, 24.71), receipt(965, later, 7.18)]);
      expect(result.gaps).toBeUndefined();
      expect(result.findings).toMatchObject([{
        code: "aged_receivable", sale_ids: [951], amounts: { outstanding: 31.29, at_cutoff: 38.47 },
      }]);
    });

    it("excludes written-off invoices even when the list still shows unpaid", () => {
      const sales = [sale(951), sale(952, { gross_price: 27.19 }), sale(953, { gross_price: 11.83 }),
        sale(954, { create_date: "2034-02-11", journal_date: "2034-02-11" })];
      const result = listed(sales, [], [
        entry(9601, loss, ar, 27.19),
        entry(9602, allowance, ar, 11.83, { operation_type: "SALE_INVOICE_HOPELESS", operations_id: 953 }),
        entry(9603, loss, allowance, 11.83, { operation_type: "SALE_INVOICE_DOUBTFUL", operations_id: 953 }),
      ]);
      expect(result.findings).toMatchObject([{
        code: "aged_receivable", sale_ids: [951, 954], invoice_count: 2, oldest_invoice_date: "2034-02-11",
        amounts: { outstanding: 126.36, at_cutoff: 126.36 },
      }]);
      expect(result.gaps).toBeUndefined();
    });

    it("does not confuse a partly collected written-off sale with another outstanding debt", () => {
      const sales = [sale(951, { payment_status: "PARTIALLY_PAID", is_doubtful: true, is_hopeless: true }), sale(952)];
      const result = listed(sales, [receipt(964, recent, 43.27)], [
        entry(9601, loss, allowance, 19.91, { operation_type: "SALE_INVOICE_DOUBTFUL", operations_id: 951 }),
        entry(9602, allowance, ar, 19.91, { operation_type: "SALE_INVOICE_HOPELESS", operations_id: 951 }),
      ]);
      expect(result.findings).toMatchObject([{ code: "aged_receivable", sale_ids: [952], amounts: { outstanding: 63.18 } }]);
      expect(result.gaps).toBeUndefined();
    });

    it("isolates uncertain partial allocations to one party and keeps independent findings", () => {
      const sales = [sale(951, { payment_status: "PARTIALLY_PAID" }),
        sale(952, { create_date: recent, journal_date: recent, payment_status: "PARTIALLY_PAID" }),
        sale(953, { clients_id: 815 })];
      const result = listed(sales, [receipt(964, recent, 43.27)]);
      expect(result.gaps?.length).toBeGreaterThan(0);
      expect(result.gapClientIds).toEqual([813]);
      expect(result.gaps?.join(" ")).not.toContain("Näidisostja");
      expect(result.findings).toMatchObject([{ sale_ids: [953] }]);
    });

    it("limits missing EUR amounts to the affected party", () => {
      const sales = [sale(951), sale(952, { clients_id: 815 })];
      const journals = sales.map(issued);
      journals[0]!.cl_currencies_id = "JPY";
      const result = run(sales, { journals, invalidEur: new Set([8951]) });
      expect(result.gaps?.join(" ")).toContain("8951");
      expect(result.findings).toMatchObject([{ sale_ids: [952] }]);
    });

    it("reports disabled sales separately and includes custom controls when selecting draft accounts", () => {
      expect(run([], { sales: null, salesDisabled: true }).gaps?.join(" ")).toMatch(/seadistus/);
      expect(invoiceAccountIds(ledger({ accounts, sales: [sale(951, { receivable_accounts_id: 1798 })],
        purchases: [purchase(952, { liability_accounts_id: 2798 })] }))).toEqual(new Set([ar, ap, allowance, 1798, 2798]));
    });

    it("accepts a paid zero-total sale without a registration but requires evidence for any nonzero total", () => {
      const noBalance = sale(951, { payment_status: "PAID", gross_price: 0 });
      expect(run([noBalance], { journals: [] })).toEqual({ findings: [] });
      expect(run([{ ...noBalance, gross_price: 0.01 }], { journals: [] }).gaps?.length).toBeGreaterThan(0);
    });

    it("includes cash payments when both the bill and payment pass through payables", () => {
      const bill = purchase(953, { payment_status: "PAID", paid_in_cash: true, cash_accounts_id: cash });
      const tx = { ...receipt(965, recent, 71.19), type: "C" };
      const result = run([], { purchases: [bill], transactions: [tx], journals: [issued(bill),
        entry(7965, ap, cash, tx.amount, { operation_type: "TRANSACTION", operations_id: tx.id })] });
      expect(result).toEqual({ findings: [] });
      expect(run([], { purchases: [bill], journals: [issued(bill)] }).findings)
        .toMatchObject([{ code: "invoice_balance_mismatch", purchase_ids: [953] }]);
      const direct = entry(8953, 5871, cash, 71.19, { operation_type: "PURCHASE_INVOICE", operations_id: 953 });
      expect(run([], { purchases: [bill], journals: [direct] }).findings).toEqual([]);
    });

    it("does not claim collection of an old sale from an unallocated later receipt", () => {
      const result = listed([sale(951)], [receipt(964, later, 63.18)]);
      expect(result.gaps?.length).toBeGreaterThan(0);
      expect(result.findings).toEqual([]);
    });

    it("keeps an unallocated write-off out of the invoice count and grouping keys", () => {
      const result = listed([sale(951), sale(952)], [], [entry(9601, loss, ar, 63.18)]);
      expect(result.findings[0]!.invoice_count).toBeUndefined();
      expect(result.findings[0]!.cause_ids).toEqual([]);
      expect(result.findings[0]!.sale_ids).toBeUndefined();
    });

    it("does not link a party difference to other invoices or offsetting corrections", () => {
      const sales = [sale(951, { payment_status: "PAID" }), sale(952)];
      const tx = receipt(964, recent, 63.18);
      const result = listed(sales, [tx], [entry(9601, ar, cash, 9.18), entry(9602, cash, ar, 9.18),
        entry(9603, ar, cash, 0.06)]);
      expect(result.findings).toMatchObject([{ code: "invoice_balance_mismatch", sale_ids: [952] }]);
      expect(result.findings[0]!.cause_ids).toEqual(["sale:952", "journal:9603"]);
    });

    it("does not age an unknown payment status", () => {
      const result = run([sale(951, { payment_status: "UNKNOWN" }), sale(952, { clients_id: 815 })]);
      expect(result.gaps?.length).toBeGreaterThan(0);
      expect(result.findings).toMatchObject([{ sale_ids: [952] }]);
    });

    it("recognises the API's empty unpaid value but holds an absent field for review", () => {
      const missing = sale(951);
      delete missing.payment_status;
      const result = run([missing, sale(952, { clients_id: 815, payment_status: "" })]);
      expect(result.gapClientIds).toEqual([813]);
      expect(result.findings).toMatchObject([{ sale_ids: [952] }]);
    });

    it("guards an inferred account even when the caller has not preflighted EUR values", () => {
      const inv = sale(951, { receivable_accounts_id: undefined });
      const result = run([inv], { accounts: [account(ar, "Kohalikud lepingud", "Varad"), ...accounts.slice(1)],
        journals: [{ ...issued(inv), cl_currencies_id: "JPY" }] });
      expect(result.gaps?.join(" ")).toContain("8951");
      expect(result.findings).toEqual([]);
    });

    it("includes inferred custom controls in the shared draft and valuation checks", () => {
      const inv = sale(951, { receivable_accounts_id: undefined });
      const bill = purchase(952, { liability_accounts_id: undefined });
      const data = ledger({
        accounts: [account(ar, "Kohalikud lepingud", "Varad"), account(ap, "Välislepingud", "Kohustused"), ...accounts.slice(2)],
        journals: [issued(inv), issued(bill)], sales: [inv], purchases: [bill],
      });
      expect(invoiceAccountIds(data)).toEqual(new Set([ar, ap, allowance]));
    });
  });

  it("distinguishes no activity from recent sales, purchases and purchase credits", () => {
    expect(run([]).notApplicable).toBeTruthy();
    const sales = [sale(951, { create_date: recent, journal_date: recent })];
    const purchases = [purchase(951), purchase(952, { gross_price: -11.27 })];
    const result = run(sales, { purchases, journals: [...sales, ...purchases].map(issued) });
    expect(result.findings).toEqual([]);
    expect(result.gaps?.length ?? 0).toBe(0);
    expect(result.notApplicable).toBeFalsy();
  });

  it("uses an unattributed opening or manual balance only once and on its own control account", () => {
    for (const operation_type of ["INITIAL", "ENTRY"]) {
      const journals = [
        entry(9711, ar, cash, 43.51, { operation_type, clients_id: null, effective_date: "2030-01-08" }),
        entry(9712, cash, ar, 17.12, { clients_id: 810, effective_date: "2030-03-19" }),
        entry(9713, cash, ar, 26.39, { clients_id: 811 }),
        entry(9714, cash, ar, 14.15, { clients_id: 812 }),
        entry(9715, ar, cash, 14.16, { clients_id: 813 }),
        entry(9716, cash, ap, 32.11, { clients_id: null, operation_type }),
        entry(9717, ap, cash, 18.21, { clients_id: 814 }),
        entry(9718, ap, cash, 13.90, { clients_id: 815 }),
      ];
      const result = run([], { journals });
      expect(result.gapClientIds).toEqual([810, 811, 814, 815]);
      expect(result.gaps?.join(" ")).toContain("9711");
      expect(result.gaps?.join(" ")).toContain("9716");
      expect(result.findings).toMatchObject([
        { code: "invoice_balance_mismatch", client_id: 812, amounts: { difference: -14.15 } },
        { code: "invoice_balance_mismatch", client_id: 813, amounts: { difference: 14.16 } },
      ]);
      expect(run([], { journals: [...journals].reverse() }).findings).toEqual(result.findings);
    }
  });

  it("does not spend a reversed, future, unrelated or insufficient unassigned balance", () => {
    const other = 1799;
    const journals = [
      entry(9711, ar, cash, 38.13, { clients_id: null }),
      entry(9712, cash, ar, 19.07, { clients_id: null }),
      entry(9713, ar, cash, 19.07, { clients_id: null, effective_date: later }),
      entry(9714, other, cash, 19.07, { clients_id: null }),
      entry(9715, cash, ar, 19.07),
    ];
    const result = run([], { journals, accounts: [...accounts, account(other, "Nõuded ostjate vastu", "Varad")] });
    expect(result.findings).toMatchObject([{ client_id: 813, amounts: { difference: -19.07 } }]);
  });

  it("asks about today's proven mismatch without dating a PAID flag back to closing", () => {
    const paid = sale(961, { payment_status: "PAID" });
    const result = run([paid]);
    expect(result.gaps).toBeUndefined();
    expect(result.findings).toMatchObject([{
      code: "invoice_balance_mismatch", level: "question", date: "2035-11-06",
      sale_ids: [961], amounts: { invoices: 0, ledger: 63.18, difference: 63.18 },
    }]);
    const fixed = run([paid], { journals: [issued(paid), entry(9713, cash, ar, 63.18, { effective_date: later })] });
    expect(fixed.findings).toEqual([]);
    expect(fixed.gapClientIds).toEqual([813]);
  });

  it.each(["list", "backlink", "items"])("pairs split payments under another supplier using %s evidence", mode => {
    const bill = purchase(958, { payment_status: "PAID", ...(mode === "backlink" ? { transactions: [965, 966] } : {}) });
    const transactions = [35.34, 35.85].map((amount, i) => ({
      ...receipt(965 + i, recent, amount), clients_id: 814, type: "C",
      ...(mode === "items" ? { items: [{ accounts_id: ap, relation_table: "purchase_invoices", relation_id: 958, amount }] } : {}),
    }));
    const journals = [issued(bill), ...transactions.map(tx => entry(7000 + tx.id!, ap, cash, tx.amount,
      { operation_type: "TRANSACTION", operations_id: tx.id, clients_id: 814 }))];
    const result = run([], { purchases: [bill], journals, transactions, clients: [{
      id: 814, name: "Näidismaksesaaja", is_client: false, is_supplier: true, is_member: false,
      cl_code_country: "EST", send_invoice_to_email: false, send_invoice_to_accounting_email: false,
    }] });
    expect(result.gaps).toBeUndefined();
    expect(result.findings).toMatchObject([{
      code: "invoice_partner_mismatch", level: "question", client_ids: [813, 814],
      account_ids: [ap], purchase_ids: [958], transaction_ids: [965, 966],
      journal_ids: [7965, 7966, 8958], amounts: { amount: 71.19 },
    }]);
    expect(result.findings[0].party).toContain("Näidistarnija");
    expect(result.findings[0].party).toContain("Näidismaksesaaja");
    expect(result.findings[0].message).toMatch(/kokku|kogusumma/iu);
    expect(result.findings[0].message).toMatch(/partner/iu);
  });

  it("does not infer a partner pair across controls or choose between equal candidates", () => {
    const other = 2799;
    const journals = [entry(9711, cash, ap, 33.67), entry(9712, other, cash, 33.67, { clients_id: 814 })];
    const options = { accounts: [...accounts, account(other, "Võlad hankijatele", "Kohustused")] };
    expect(run([], { ...options, journals }).findings.map(f => f.code))
      .toEqual(["invoice_balance_mismatch", "invoice_balance_mismatch"]);
    expect(run([], { journals: [journals[0], entry(9713, ap, cash, 33.67, { clients_id: 815 }),
      entry(9714, ap, cash, 33.67, { clients_id: 816 })] }).findings.map(f => f.code))
      .toEqual(["invoice_balance_mismatch", "invoice_balance_mismatch", "invoice_balance_mismatch"]);
  });

  it("returns all affected parties once even when many have the same coverage gap", () => {
    const ids = Array.from({ length: 16 }, (_, i) => 840 + i);
    const sales = ids.map((clients_id, i) => sale(1110 + i, { clients_id, payment_status: "UNKNOWN" }));
    const result = run([...sales.reverse(), sale(1160, { clients_id: 840, payment_status: "UNKNOWN" })]);
    expect(result.gapClientIds).toEqual(ids);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps?.join()).not.toContain("840");
  });

  it("identifies journals with broken source and transaction links and both sides of a party conflict", () => {
    const inv = sale(962);
    const result = run([inv], { journals: [
      { ...issued(inv), clients_id: 817 },
      entry(9732, cash, ar, 17.12, { clients_id: 819, operation_type: "TRANSACTION", operations_id: 975 }),
    ] });
    expect(result.gapClientIds).toEqual([813, 817, 819]);
    expect(result.gaps?.join()).toContain("8962");
    expect(result.gaps?.join()).toContain("9732");
    expect(result.findings).toEqual([]);
  });

  it("compares payables per supplier even when the total agrees, including cent differences", () => {
    const purchases = [purchase(958), purchase(959, { clients_id: 814 })];
    const journals = [...purchases.map(issued), entry(9511, ap, cash, 0.01), entry(9512, cash, ap, 0.01, { clients_id: 814 })];
    const result = run([], { purchases, journals });
    expect(result.findings).toMatchObject([{
      code: "invoice_partner_mismatch", level: "question", client_ids: [813, 814], purchase_ids: [958, 959],
      amounts: { amount: 0.01, first_invoices: 71.19, first_ledger: 71.18 },
    }]);
    expect(run([], { purchases, journals: [...journals, entry(9513, cash, ap, 0.01),
      entry(9514, ap, cash, 0.01, { clients_id: 814 })] }).findings).toEqual([]);
  });

  it("groups old debt by customer using the actual cutoff, excludes exactly 90 days overdue and derives renamed roles", () => {
    const sales = [sale(953), sale(954, { receivable_accounts_id: undefined }),
      sale(955, { create_date: "2035-07-02", term_days: 0 })];
    const result = run(sales, { accounts: [account(ar, "Kohalikud lepingud", "Varad"), ...accounts.slice(1)] });
    expect(result.findings).toMatchObject([{
      code: "aged_receivable", level: "question", sale_ids: [953, 954], client_id: 813,
      journal_ids: [8953, 8954], party: "Näidisostja", amounts: { outstanding: 126.36 },
    }]);
  });

  it("uses dated payment links, credits once, and receipts after closing without rewriting the closing position", () => {
    const sales = [sale(951, { payment_status: "PARTIALLY_PAID", transactions: [964, 965] }),
      sale(952, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: 951,
        payment_status: "PAID", gross_price: -13.07, journal_date: recent })];
    const transactions = [receipt(964, recent, 17.11), receipt(965, later, 12.57)];
    const result = run(sales, { transactions, journals: [...sales.map(issued), ...transactions.map(received)] });
    expect(result.findings).toMatchObject([{
      code: "aged_receivable", amounts: { outstanding: 20.43, at_cutoff: 33 },
      transaction_ids: [964, 965],
    }]);
    expect(result.gaps?.length ?? 0).toBe(0);
  });

  it("a complete linked later receipt or credit refutes an old debt, a draft credit does not", () => {
    const sales = [sale(956, { payment_status: "PAID", transactions: [966] })];
    const tx = receipt(966, later, 63.18);
    expect(run(sales, { transactions: [tx], journals: [...sales.map(issued), received(tx)] }).findings).toEqual([]);
    const credit = sale(957, { credit_sale_invoices_id: 956, sale_invoice_type: "CREDIT-INVOICE",
      journal_date: later, gross_price: -63.18, payment_status: "PAID" });
    expect(run([sale(956, { payment_status: "PAID" }), credit]).findings).toEqual([]);
    expect(run([sale(956), { ...credit, status: "PROJECT" }], { journals: [issued(sale(956))] }).findings).toHaveLength(1);
  });

  it("uses dated allocation items when a bank row covers two sales", () => {
    const sales = [sale(951, { payment_status: "PAID" }), sale(952, { payment_status: "PARTIALLY_PAID" })];
    const tx = receipt(964, recent, 68.71);
    tx.items = sales.map((inv, i) => ({ relation_table: "sale_invoices", relation_id: inv.id,
      accounts_id: ar, amount: i ? 5.53 : 63.18 }));
    expect(run(sales, { transactions: [tx], journals: [...sales.map(issued), received(tx)] }).findings)
      .toMatchObject([{ sale_ids: [952], amounts: { outstanding: 57.65 } }]);
  });

  it("excludes impaired or written-off debts, net of reversals, without using a title as proof", () => {
    const sales = [sale(961), sale(962)];
    const written = entry(9565, loss, ar, 63.18, { document_number: "T-961" });
    const journals = [...sales.map(issued), written];
    expect(run(sales, { journals }).findings).toMatchObject([{ sale_ids: [962], amounts: { outstanding: 63.18 } }]);
    expect(run(sales, { journals: [...journals, entry(9566, loss, allowance, 63.18)] }).findings).toEqual([]);
    expect(run(sales, { journals: [...journals, entry(9567, ar, loss, 63.18, { document_number: "T-961" })] }).findings)
      .toMatchObject([{ amounts: { outstanding: 126.36 } }]);
    expect(run([sale(961)], { journals: [journals[0], { ...written, registered: false }] }).findings).toHaveLength(1);
  });

  it("does not claim a historical balance from today's paid flag or from incomplete evidence", () => {
    for (const result of [
      run([sale(961, { payment_status: "PARTIALLY_PAID" })]),
      run([sale(961, { settlements: [819] })]),
      run([sale(961, { cl_currencies_id: "JPY" })]),
      run([sale(961, { create_date: "bad" })]),
      run([sale(961)], { transactions: null }),
      run([sale(961)], { journals: [issued(sale(961)), entry(9574, cash, ar, 63.18, { effective_date: later })] }),
      run([sale(961)], { journals: [issued(sale(961)), entry(9574, cash, ar, 63.18, { operation_type: "TRANSACTION", operations_id: 974 })] }),
      run([sale(961)], { journals: [] }),
      run([], { journals: [entry(9568, ar, cash, 17.56, { operation_type: "INITIAL" })] }),
      run([], { sales: null }),
    ]) {
      expect(result.findings).toEqual([]);
      expect(result.gaps?.length).toBeGreaterThan(0);
    }
  });

  it("uses the invoice's journal id if the journal omits its operation id", () => {
    const invoice = sale(967, { journals: [9621] });
    expect(run([invoice], { journals: [{ ...issued(invoice), id: 9621, operations_id: undefined }] })
      .findings).toMatchObject([{ code: "aged_receivable", sale_ids: [967] }]);
  });

  it("does not certify invoices with a missing type, unknown currency or unsupported sale type", () => {
    for (const patch of [{ sale_invoice_type: "" }, { sale_invoice_type: "UNKNOWN" }, { cl_currencies_id: "" }]) {
      const inv = sale(991, patch);
      const result = run([inv]);
      expect(result.findings).toEqual([]);
      expect(result.gaps?.length).toBeGreaterThan(0);
    }
  });

  it("does not lose an independently open invoice when another payment has no item history", () => {
    const invoices = [sale(951, { payment_status: "PAID" }), sale(953)];
    const tx = receipt(987, recent, 63.18);
    const result = run(invoices, { transactions: [tx], journals: [...invoices.map(issued), received(tx)] });
    expect(result.gaps?.length).toBeGreaterThan(0);
    expect(result.findings).toMatchObject([{ code: "aged_receivable", sale_ids: [953], amounts: { outstanding: 63.18 } }]);
  });

  it("deducts a proven write-off from the customer balance without guessing the invoice", () => {
    const invoices = [sale(961), sale(962)];
    const result = run(invoices, { journals: [...invoices.map(issued), entry(9565, loss, ar, 63.18)] });
    expect(result.findings).toMatchObject([{ code: "aged_receivable", amounts: { outstanding: 63.18 } }]);
    expect(result.gaps?.length).toBeGreaterThan(0);
  });

  it("does not claim a later receipt when the allocation exceeds the journal amount", () => {
    const inv = sale(953, { payment_status: "PAID" });
    const tx = receipt(974, later, 12.63);
    tx.items = [{ accounts_id: ar, relation_table: "sale_invoices", relation_id: 953, amount: 63.18 }];
    const result = run([inv], { transactions: [tx], journals: [issued(inv), received(tx)] });
    expect(result.gaps?.length).toBeGreaterThan(0);
    expect(result.findings).toEqual([]);
  });

  it("does not use a status flag as evidence that impairment was booked", () => {
    const sales = [sale(958, { is_hopeless: true })];
    expect(run(sales).gaps?.length).toBeGreaterThan(0);
    const result = run(sales, { journals: [...sales.map(issued), entry(9654, loss, allowance, 63.18)] });
    expect(result.gaps?.length ?? 0).toBe(0);
    expect(result.findings).toEqual([]);
  });

  it("keeps the same evidence when pages are reordered and applies only confirmed credits", () => {
    const invoices = [sale(969), sale(968)];
    expect(run(invoices)).toEqual(run([...invoices].reverse()));
    const orphan = sale(962, { gross_price: -63.18, credit_sale_invoices_id: 963, sale_invoice_type: "CREDIT-INVOICE" });
    expect(run([...invoices, orphan]).gaps?.length).toBeGreaterThan(0);
  });

  it("does not silently clear the balance based on a later payment posted to another party", () => {
    const sales = [sale(966, { payment_status: "PAID", transactions: [968] })];
    const tx = receipt(968, later, 63.18);
    const journals = [...sales.map(issued), { ...received(tx), clients_id: 819 }];
    expect(run(sales, { transactions: [tx], journals }).gaps?.length).toBeGreaterThan(0);
  });

  it("uses a customer write-off only once when an invoice is also marked hopeless", () => {
    const sales = [sale(951, { is_hopeless: true }), sale(953)];
    const result = run(sales, { journals: [...sales.map(issued), entry(9624, loss, ar, 63.18)] });
    expect(result.findings).toMatchObject([{ code: "aged_receivable", sale_ids: [953], amounts: { outstanding: 63.18 } }]);
  });
});
