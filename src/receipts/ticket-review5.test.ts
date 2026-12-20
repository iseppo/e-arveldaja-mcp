import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import type { Client, Journal, PurchaseInvoice } from "../types/api.js";
import { isTravelTicketDocument } from "./company-paid-ticket.js";
import { findTicketExistingBooking, ticketBookingAdvice } from "./ticket-existing-booking.js";

vi.mock("../bank-posting-duplicate-guard.js", () => ({ checkIntakeCashDuplicates: vi.fn() }));
beforeEach(() => {
  vi.mocked(checkIntakeCashDuplicates).mockReset();
  vi.mocked(checkIntakeCashDuplicates).mockResolvedValue({ scan_available: true, window_days: 7, suspects: [] });
});

const SUPPLIER = { id: 7, name: "ACME OÜ" } as Client;
describe("R5-B5: a prefix is at most a lead", () => {
  it.each(["Pileti nr 123456,01", "Pileti nr 123456.001", "Pileti nr 123456\u2011001"])("printed '%s': a complete journal numbered 123456 is not 'already booked'", async printed => {
    const legs = [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 14.4, base_amount: 14.4 },
      { accounts_id: 5230, type: "D", amount: 14.4, base_amount: 14.4 },
    ];
    const journals = [{ id: 960, document_number: "123456", title: "ACME pilet", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs }] as unknown as Journal[];
    const found = await findTicketExistingBooking(journalApi(journals), {
      supplier: SUPPLIER, invoiceNumber: "123456", rawText: `ACME OÜ\n${printed}\nKokku 14,40 EUR`, gross: 14.4, currency: "EUR",
      date: "2026-03-20", purchaseInvoices: [],
    });
    expect(ticketBookingAdvice(found, "ASK")).toContain("ASK");
    expect(ticketBookingAdvice(found, "ASK")).not.toContain("Do not book it again");
  });
});

describe("R5-M1: clear IT support invoices without travel evidence are ordinary", () => {
  it.each([
    ["IT tugi with 'IT tugi 1 h'", ["ACME OÜ", "Arve nr 2603200001", "IT tugi", "Pileti nr 2603200001", "IT tugi 1 h", "Kokku: 60.00 EUR"]],
    ["IT kasutajatugi with a monthly fee", ["ACME OÜ", "Arve nr 2603200001", "IT kasutajatugi", "Pileti nr 2603200001", "Kasutajatoe kuutasu 1 tk", "Kokku: 60.00 EUR"]],
  ])("%s", (_name, lines) => {
    expect(isTravelTicketDocument(lines.join("\n"), "arve.pdf")).toBe(false);
  });

  it("bare Estonian labels and trip evidence stay gated", () => {
    expect(isTravelTicketDocument("ACME OÜ\nArve nr 2603200001\nPileti nr 2603200001\nKokku: 60.00 EUR", "arve.pdf")).toBe(true);
    expect(isTravelTicketDocument("ACME OÜ\nArve nr 2603200001\nIT tugi\nPileti nr 2603200001\nVäljumine 18:00\nKokku: 60.00 EUR", "arve.pdf")).toBe(true);
  });
});

function journalApi(journals: Journal[]) {
  return {
    journals: { listAll: vi.fn().mockResolvedValue(journals), listAllWithPostings: vi.fn().mockResolvedValue(journals) },
    readonly: { getBankAccounts: vi.fn(), getAccountDimensions: vi.fn() },
  };
}

describe("R5-M2 and MINOR: registrations and titles supply leads only", () => {
  const legs = (amount: number) => [
    { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount, base_amount: amount },
    { accounts_id: 5230, type: "D", amount, base_amount: amount },
  ];
  const TICKET = { supplier: SUPPLIER, invoiceNumber: "123456", rawText: "ACME OÜ\nPileti nr 123456\nKokku 14,40 EUR", gross: 14.4,
    currency: "EUR", date: "2026-03-20" };
  const invoice54 = (date: string, gross = 14.4) => ({ id: 54, clients_id: 7, number: "123456", gross_price: gross, create_date: date,
    cl_currencies_id: "EUR", status: "CONFIRMED" }) as PurchaseInvoice;
  const registration = (date: string) => [{ id: 954, document_number: "123456", operation_type: "PURCHASE_INVOICE", operations_id: 54,
    clients_id: 7, effective_date: date }] as Journal[];

  it("purchase 54 on 16 March repeating the number, with its registration journal: a possible match, never skip advice", async () => {
    const found = await findTicketExistingBooking(journalApi(registration("2026-03-16")), { ...TICKET, purchaseInvoices: [invoice54("2026-03-16")] });
    expect(ticketBookingAdvice(found, "ASK")).toContain("ASK");
    const advice = ticketBookingAdvice(found, "ASK");
    expect(advice).toContain("purchase invoice 54");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toMatch(/attach/i);
  });

  it("matching dates still only suggest a comparison", async () => {
    const found = await findTicketExistingBooking(journalApi(registration("2026-03-20")), { ...TICKET, purchaseInvoices: [invoice54("2026-03-20")] });
    expect(ticketBookingAdvice(found, "ASK")).toContain("ASK");
    expect(found.candidates.map(candidate => candidate.id)).toEqual([54]);
  });

  it("a ticket missing its gross is not called booked against a €99 invoice via its registration", async () => {
    const { gross: _gross, ...noGross } = TICKET;
    const found = await findTicketExistingBooking(journalApi(registration("2026-03-20")), { ...noGross, purchaseInvoices: [invoice54("2026-03-20", 99)] });
    expect(ticketBookingAdvice(found, "ASK")).toContain("ASK");
  });

  it("a complete ENTRY titled 'ACME Pileti nr 777777 Ostukorvi nr 898989' is not the booking of ticket 123456 with basket 898989", async () => {
    const journals = [{ id: 961, title: "ACME Pileti nr 777777 Ostukorvi nr 898989", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs(14.4) }] as unknown as Journal[];
    const found = await findTicketExistingBooking(journalApi(journals), {
      ...TICKET, rawText: "ACME OÜ\nPileti nr 123456\nOstukorvi nr: 898989\nKokku 14,40 EUR", purchaseInvoices: [],
    });
    expect(ticketBookingAdvice(found, "ASK")).toContain("ASK");
    expect(found.candidates.map(candidate => candidate.id)).toContain(961);
  });

  it("MINOR: a short document number 1234 does not hide the complete basket in the title", async () => {
    const entry = { id: 962, title: "ACME pilet 261201241979", operation_type: "ENTRY", clients_id: 7, effective_date: "2026-12-01",
      cl_currencies_id: "EUR", postings: legs(14.4) };
    const ticket = { supplier: SUPPLIER, invoiceNumber: "1234", rawText: "ACME OÜ\nPilet nr 1234\nOstukorvi nr: 261201241979\nKokku 14,40 EUR",
      gross: 14.4, currency: "EUR", date: "2026-12-01", purchaseInvoices: [] };
    const plain = await findTicketExistingBooking(journalApi([entry] as unknown as Journal[]), ticket);
    expect(plain.candidates.map(candidate => candidate.id)).toEqual([962]);
    const numbered = await findTicketExistingBooking(journalApi([{ ...entry, document_number: "1234" }] as unknown as Journal[]), ticket);
    expect(numbered.candidates.map(candidate => candidate.id)).toEqual([962]);
  });
});
