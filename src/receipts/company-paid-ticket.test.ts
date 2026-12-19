import { describe, expect, it } from "vitest";
import { companyPaidTicketDecision } from "./company-paid-ticket.js";
import { isPayerlessTravelTicket } from "../tools/receipt-extraction.js";
import type { Client, PurchaseInvoice, Transaction } from "../types/api.js";

const OUT = "\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]";
const SUPPLIER = { id: 7, name: "AS Näidis Buss Eesti" } as Client;
const HISTORY = [{ id: 2, clients_id: 7, status: "CONFIRMED" }] as PurchaseInvoice[];
const row = (id: number, overrides: Partial<Transaction> = {}) => ({
  id, status: "PROJECT", type: "C", amount: 14.4, cl_currencies_id: "EUR", date: "2026-12-01", accounts_dimensions_id: 100,
  bank_account_name: "Näidis Buss", description: `Näidis Buss 261201${OUT}`, is_deleted: false, ...overrides,
}) as Transaction;
const decide = (bankTransactions: Transaction[], overrides: Partial<Parameters<typeof companyPaidTicketDecision>[0]> = {}) =>
  companyPaidTicketDecision({
    supplier: SUPPLIER, purchaseInvoices: HISTORY, bankTransactions, consumedTransactionIds: new Set(),
    gross: 14.4, currency: "EUR", date: "2026-12-01", ...overrides,
  });

describe("companyPaidTicketDecision", () => {
  it("one unmatched outgoing row of the exact amount naming the supplier proves a company payment", () => {
    expect(decide([row(41)])).toEqual({ kind: "company_paid", evidence: { transaction_id: 41, date: "2026-12-01", amount: 14.4 } });
    // The counterparty alone (a CAMT row with the full legal name, legal form anywhere) also names it.
    expect(decide([row(41, { description: OUT, bank_account_name: "Näidis Buss Eesti AS" })]).kind).toBe("company_paid");
    // The row's client is the supplier.
    expect(decide([row(41, { description: OUT, bank_account_name: null, clients_id: 7 })]).kind).toBe("company_paid");
  });

  it("a bank-link row naming only the basket number printed on the ticket (not the ticket number) also names it", () => {
    const text = "Pileti nr 2612000001\nOstukorvi nr: 2612009999\nSumma: 14,40 EUR";
    const linkRow = row(41, { bank_account_name: null, description: `2612009999${OUT}` });
    expect(decide([linkRow], { documentText: text }).kind).toBe("company_paid");
    expect(decide([linkRow], { documentText: "Pileti nr 2612000001" }).kind).toBe("no_evidence");
  });

  it("no company row (paid by the owner's own card) or no supplier history: no evidence", () => {
    expect(decide([])).toEqual({ kind: "no_evidence", reason: "no_bank_row" });
    expect(decide([row(41)], { purchaseInvoices: [{ id: 2, clients_id: 7, status: "PROJECT" }] as PurchaseInvoice[] }))
      .toEqual({ kind: "no_evidence", reason: "no_supplier_history" });
    expect(decide([row(41)], { purchaseInvoices: [{ id: 2, clients_id: 7, status: "CONFIRMED", is_deleted: true }] as PurchaseInvoice[] }).kind)
      .toBe("no_evidence");
  });

  it("two fitting rows are ambiguous", () => {
    expect(decide([row(42, { date: "2026-12-02" }), row(41)])).toEqual({ kind: "ambiguous", transaction_ids: [41, 42] });
  });

  it("rows that do not fit are not evidence", () => {
    const none = { kind: "no_evidence", reason: "no_bank_row" };
    expect(decide([row(41, { amount: 14.41 })])).toEqual(none);
    expect(decide([row(41, { cl_currencies_id: "USD" })])).toEqual(none);
    expect(decide([row(41, { status: "CONFIRMED" })])).toEqual(none);
    expect(decide([row(41, { description: "Näidis Buss 261201" })])).toEqual(none); // unsigned direction
    expect(decide([row(41, { description: `Näidis Buss${OUT.replace("DBIT", "CRDT")}` })])).toEqual(none);
    expect(decide([row(41, { bank_account_name: "Muu Vedaja", description: `pilet${OUT}` })])).toEqual(none);
    expect(decide([row(41)], { consumedTransactionIds: new Set([41]) })).toEqual(none);
    expect(decide([row(41, { date: "2026-12-09" })])).toEqual(none);
    expect(decide([row(41, { date: "2026-12-08" })]).kind).toBe("company_paid");
    expect(decide([row(41, { date: "2026-11-24" })]).kind).toBe("company_paid");
  });
});

describe("isPayerlessTravelTicket", () => {
  it("a ticket with no invoice word and no payment line", () => {
    expect(isPayerlessTravelTicket("Pileti nr 2612000001\nReisija nimi: Näidis\nSumma: 14,40 EUR", "pilet.pdf")).toBe(true);
    expect(isPayerlessTravelTicket("Pileti nr 1\nSõidupilet/Arve", "pilet.pdf")).toBe(false);
    expect(isPayerlessTravelTicket("Pileti nr 1\nMakseviis: Visa", "pilet.pdf")).toBe(false);
    expect(isPayerlessTravelTicket("Pileti nr 1", "receipt.pdf")).toBe(false);
    expect(isPayerlessTravelTicket("Kokku 14,40 EUR", "pilet.pdf")).toBe(false);
  });
});
