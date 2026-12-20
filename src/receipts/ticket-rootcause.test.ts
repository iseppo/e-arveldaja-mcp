import { describe, expect, it } from "vitest";
import { companyPaidTicketDecision, isTravelTicketDocument } from "./company-paid-ticket.js";
import type { Client, PurchaseInvoice, Transaction } from "../types/api.js";

// Astra ROOTCAUSE (2026-12-20) Part A and the plan's step 1: one reading of the document and of each bank row decides
// both whether a row qualifies and whether it is vetoed. Synthetic data only.

const OUT = "\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]";
const SUPPLIER = { id: 7, name: "ACME OÜ" } as Client;
const HISTORY = { id: 2, clients_id: 7, number: "H-1", status: "CONFIRMED", create_date: "2026-02-10", gross_price: 9.5, cl_currencies_id: "EUR" } as PurchaseInvoice;
// Another supplier's live invoice whose number equals the ticket's basket number.
const POOD_54 = { id: 54, clients_id: 8, number: "123456", status: "CONFIRMED", create_date: "2026-03-20", gross_price: 14.4,
  cl_currencies_id: "EUR" } as PurchaseInvoice;
const TICKET_TEXT = "ACME OÜ\nPileti nr 2603200001\nOstukorvi nr: 123456\nVäljumine 20.03.2026 18:00\nKokku 14,40 EUR";
const row = (id: number, description: string, overrides: Partial<Transaction> = {}) => ({
  id, status: "PROJECT", type: "C", amount: 14.4, cl_currencies_id: "EUR", date: "2026-03-20", accounts_dimensions_id: 100,
  bank_account_name: "Pood OÜ", description: `${description}${OUT}`, is_deleted: false, ...overrides,
}) as Transaction;
// A row that fits nothing (another amount): its position must not change the outcome.
const UNRELATED = row(49, "ACME OÜ 260320", { amount: 99 });
const decide = (bankTransactions: Transaction[], purchaseInvoices: PurchaseInvoice[]) => companyPaidTicketDecision({
  supplier: SUPPLIER, purchaseInvoices, bankTransactions, consumedTransactionIds: new Set(),
  gross: 14.4, currency: "EUR", date: "2026-03-20", documentText: TICKET_TEXT, invoiceNumber: "2603200001",
});
const FORMS = ["Order No-123456", "Order No: 123456", "Order No\u2011123456", "Order No 123456"];

describe("ROOTCAUSE BLOCKER: a payment naming another supplier's invoice number never proves the ticket", () => {
  it.each(FORMS)("'%s' with Pood OÜ's invoice 54 is contradicted by invoice 54, in every order", description => {
    for (const rows of [[row(41, description), UNRELATED], [UNRELATED, row(41, description)]]) {
      for (const invoices of [[HISTORY, POOD_54], [POOD_54, HISTORY]]) {
        expect(decide(rows, invoices)).toMatchObject({ kind: "contradicted", transaction_id: 41, other_invoice_ids: [54] });
      }
    }
  });

  it.each(FORMS)("'%s' without invoice 54 reads the same basket as the colon form", description => {
    expect(decide([row(41, description)], [HISTORY])).toMatchObject({ kind: "company_paid", evidence: { transaction_id: 41 } });
  });
});

describe("ROOTCAUSE MAJOR: an invoice billing IT maintenance by the hour with a case label is no travel ticket", () => {
  const SERVICE = (line: string) => ["ACME OÜ", "Reg. nr 17487472", "Arve nr 2603200001", line, "Pileti nr 2603200001", "Tööjaama hooldus 1 h",
    "Kuupäev: 20.03.2026", "Kokku: 124.00 EUR"].join("\n");

  it.each(["IT hooldus", "IT kasutajatugi"])("'%s' with 'Tööjaama hooldus 1 h' is ordinary", line => {
    expect(isTravelTicketDocument(SERVICE(line), "invoice.pdf")).toBe(false);
  });

  it("the two bare round-2 texts stay held (a false hold is acceptable, a silent create is not)", () => {
    expect(isTravelTicketDocument("ACME OÜ\nReg. nr 17487472\nPileti nr 2603200001\nOstu kuupäev: 20.03.2026\nKokku: 124.00 EUR", "receipt.pdf")).toBe(true);
    expect(isTravelTicketDocument("ACME OÜ\nReg. nr 17487472\nPileti nr 2603200001\nMakseviis: kaart\nOstu kuupäev: 20.03.2026\nKokku: 124.00 EUR", "pilet.pdf")).toBe(true);
  });

  it("an hourly service line under a ticket heading or with a trip is still a ticket", () => {
    expect(isTravelTicketDocument(`${SERVICE("IT hooldus")}\nBussipilet Tallinn–Tartu`, "invoice.pdf")).toBe(true);
    expect(isTravelTicketDocument(`${SERVICE("IT hooldus")}\nVäljumine 18:00`, "invoice.pdf")).toBe(true);
  });

  it("the English billing control and the seat control are kept", () => {
    expect(isTravelTicketDocument("ACME OÜ\nInvoice 2026-17\nFrom: ACME OÜ\nTo: Näidis OÜ\nSupport ticket no 448812\nWorkstation maintenance 1h\nTotal 60.00 EUR", "invoice.pdf")).toBe(false);
    expect(isTravelTicketDocument("Invoice 2603200001\nTicket No 2603200001\nFrom: Riga\nTo: Tallinn\nSeat 12A\nTotal 124.00 EUR", "invoice.pdf")).toBe(true);
  });
});

describe("ROOTCAUSE controls: the decision keeps its earlier outcomes", () => {
  it("the genuine bank-link basket payment proves the ticket", () => {
    expect(decide([row(41, "Ostukorvi nr-123456", { bank_account_name: null })], [HISTORY]))
      .toMatchObject({ kind: "company_paid", evidence: { transaction_id: 41 } });
  });

  it("two equal fares with two supplier rows are ambiguous in every order", () => {
    const a = row(41, "ACME OÜ 260320", { bank_account_name: "ACME" });
    const b = row(42, "ACME OÜ 260321", { bank_account_name: "ACME", date: "2026-03-21" });
    expect(decide([a, b], [HISTORY])).toEqual({ kind: "ambiguous", transaction_ids: [41, 42] });
    expect(decide([b, a], [HISTORY])).toEqual({ kind: "ambiguous", transaction_ids: [41, 42] });
  });

  it("a salary row never proves it, even naming the basket", () => {
    expect(decide([row(41, "palk Ostukorvi nr 123456", { bank_account_name: null })], [HISTORY]).kind).toBe("salary_payment");
  });

  it("an ambiguous fragment cannot defeat a claimant", () => {
    const claimant = { id: 30, clients_id: 7, number: "2603160001", status: "PROJECT", create_date: "2026-03-16", gross_price: 14.4,
      cl_currencies_id: "EUR", payment_status: "NOT_PAID" } as PurchaseInvoice;
    // "123456-001" is not the basket 123456: a supplier-named row with only that fragment stays claimed.
    expect(decide([row(41, "ACME 123456-001", { bank_account_name: "ACME" })], [HISTORY, claimant]))
      .toMatchObject({ kind: "claimed", transaction_id: 41, invoice_ids: [30] });
  });
});
