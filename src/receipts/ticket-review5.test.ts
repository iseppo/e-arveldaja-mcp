import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { buildCamtDescriptionWithMetadata } from "../camt/duplicate-identity.js";
import type { Client, Journal, PurchaseInvoice, Transaction } from "../types/api.js";
import { companyPaidTicketDecision, isTravelTicketDocument } from "./company-paid-ticket.js";
import { findTicketExistingBooking, hasTicketExistingBooking, ticketBookingAdvice } from "./ticket-existing-booking.js";
import { documentTicketReferences } from "./ticket-references.js";

// Astra round 5 (REVIEW5.md): the probe tables, verbatim, as synthetic cases. ACME OÜ is client 7 with confirmed
// history; ticket 2603200001, €14.40 on 20 March 2026; outgoing PROJECT row 41 on that date.

vi.mock("../bank-posting-duplicate-guard.js", () => ({ checkIntakeCashDuplicates: vi.fn() }));
beforeEach(() => {
  vi.mocked(checkIntakeCashDuplicates).mockReset();
  vi.mocked(checkIntakeCashDuplicates).mockResolvedValue({ scan_available: true, window_days: 7, suspects: [] });
});

const OUT = "\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]";
const SUPPLIER = { id: 7, name: "ACME OÜ" } as Client;
const HISTORY = { id: 2, clients_id: 7, number: "H-1", status: "CONFIRMED", create_date: "2026-02-10", gross_price: 9.5, cl_currencies_id: "EUR" } as PurchaseInvoice;
const ticketText = (basket: string, ticket = "2603200001") =>
  `ACME OÜ\nPileti nr ${ticket}\nOstukorvi nr: ${basket}\nVäljumine 20.03.2026 18:00\nKokku 14,40 EUR`;
const row = (id: number, description: string, overrides: Partial<Transaction> = {}) => ({
  id, status: "PROJECT", type: "C", amount: 14.4, cl_currencies_id: "EUR", date: "2026-03-20", accounts_dimensions_id: 100,
  bank_account_name: "ACME OÜ", description: `${description}${OUT}`, is_deleted: false, ...overrides,
}) as Transaction;
const decide = (bankTransactions: Transaction[], purchaseInvoices: PurchaseInvoice[], documentText: string, invoiceNumber = "2603200001") =>
  companyPaidTicketDecision({
    supplier: SUPPLIER, purchaseInvoices, bankTransactions, consumedTransactionIds: new Set(),
    gross: 14.4, currency: "EUR", date: "2026-03-20", documentText, invoiceNumber,
  });

describe("R5-B1: a two-digit dotted suffix after a ticket label is kept whole", () => {
  it("ACME row says 'Pilet 123456.01', requested ticket 2603200001, basket 898989: held (it names another ticket)", () => {
    expect(decide([row(41, "Pilet 123456.01")], [HISTORY], ticketText("898989"))).toMatchObject({ kind: "contradicted", other_reference: true });
  });

  it.each(["Pilet 123456.001", "Pilet 123456-01"])("control '%s' still holds", description => {
    expect(decide([row(41, description)], [HISTORY], ticketText("898989")).kind).toBe("contradicted");
  });

  it("ticket prints basket 123456.01, only row says 'Order No 123456.01', blank counterparty: proven by that basket", () => {
    expect(decide([row(41, "Order No 123456.01", { bank_account_name: null })], [HISTORY], ticketText("123456.01")))
      .toMatchObject({ kind: "company_paid", evidence: { transaction_id: 41 }, basis: "ticket_reference", references: ["12345601"] });
  });

  it("the same payment plus supplier-only row 42: ambiguous, never row 42 on the supplier alone (both orders)", () => {
    const basket = row(41, "Order No 123456.01", { bank_account_name: null });
    const supplierOnly = row(42, "ACME OÜ kaardimakse");
    expect(decide([basket, supplierOnly], [HISTORY], ticketText("123456.01"))).toEqual({ kind: "ambiguous", transaction_ids: [41, 42] });
    expect(decide([supplierOnly, basket], [HISTORY], ticketText("123456.01"))).toEqual({ kind: "ambiguous", transaction_ids: [41, 42] });
  });

  it("control: blank counterparty 'Order No 123456.001' binds 41 on the exact basket", () => {
    expect(decide([row(41, "Order No 123456.001", { bank_account_name: null })], [HISTORY], ticketText("123456.001")))
      .toMatchObject({ kind: "company_paid", evidence: { transaction_id: 41 }, basis: "ticket_reference" });
  });

  it("an unlabelled amount stays excluded", () => {
    expect(documentTicketReferences("Kokku 123456.01 EUR\nSumma 123456,78").map(reference => reference.value)).toEqual([]);
  });
});

describe("R5-B2: every complete spelling is kept for conflicts", () => {
  const POOD_54 = { id: 54, clients_id: 8, number: "123456001", status: "CONFIRMED", create_date: "2026-03-20", gross_price: 14.4,
    cl_currencies_id: "EUR" } as PurchaseInvoice;
  const pood = (description: string, overrides: Partial<Transaction> = {}) => row(41, description, { bank_account_name: "Pood OÜ", ...overrides });

  it("'Order No 123456.001 Arve nr 123456001' with Pood invoice 54 numbered 123456001: held by invoice 54", () => {
    for (const invoices of [[HISTORY, POOD_54], [POOD_54, HISTORY]]) {
      expect(decide([pood("Order No 123456.001 Arve nr 123456001")], invoices, ticketText("123456.001")))
        .toMatchObject({ kind: "contradicted", other_invoice_ids: [54] });
    }
  });

  it("the invoice number in the separate reference field: held by invoice 54", () => {
    expect(decide([pood("Order No 123456.001", { ref_number: "123456001" })], [HISTORY, POOD_54], ticketText("123456.001")))
      .toMatchObject({ kind: "contradicted", other_invoice_ids: [54] });
  });

  it.each([
    "Order No 123456.001 Order No 123456001",
    "Order No 123456001 Order No 123456.001",
  ])("two labels '%s': held by invoice 54 in either order", description => {
    expect(decide([pood(description)], [HISTORY, POOD_54], ticketText("123456.001"))).toMatchObject({ kind: "contradicted", other_invoice_ids: [54] });
  });
});

describe("R5-B3: importer metadata never proves, whatever line break the API stores", () => {
  const camt = (entry: { bank_reference: string; instruction_id?: string }) => buildCamtDescriptionWithMetadata("Kaardimakse", {
    date: "2026-03-20", amount: 14.4, currency: "EUR", direction: "DBIT", counterparty_name: "Pood OÜ", description: "Kaardimakse", ...entry,
  } as never) ?? "";
  const camtRow = (description: string, overrides: Partial<Transaction> = {}) =>
    ({ ...row(41, "", { bank_account_name: "Pood OÜ", ...overrides }), description }) as Transaction;
  const PART_A = ticketText("123456");

  it.each([
    ["LF", (text: string) => text],
    ["literal &#10;", (text: string) => text.replace("\n", "&#10;")],
    ["literal &#xA;", (text: string) => text.replace("\n", "&#xA;")],
  ])("separator %s before the trailer carrying instr=123456: no evidence, no proof", (_name, encode) => {
    const description = encode(camt({ bank_reference: "7654321", instruction_id: "123456" }));
    expect(description).toContain("instr=123456");
    expect(decide([camtRow(description)], [HISTORY], PART_A).kind).toBe("no_evidence");
  });

  it.each([
    ["LF", (text: string) => text],
    ["literal &#10;", (text: string) => text.replace("\n", "&#10;")],
    ["literal &#xA;", (text: string) => text.replace("\n", "&#xA;")],
  ])("separator %s with only br=123456 matching: no evidence", (_name, encode) => {
    expect(decide([camtRow(encode(camt({ bank_reference: "123456" })))], [HISTORY], PART_A).kind).toBe("no_evidence");
  });

  it("a marker-shaped span in the middle never supplies the proof", () => {
    const description = `Kaardimakse [e-arveldaja-mcp:camt br=123456] kaup${OUT}`;
    expect(decide([camtRow(description)], [HISTORY], PART_A).kind).toBe("no_evidence");
  });

  it.each([
    "Order No 777777 Kaardimakse [e-arveldaja-mcp:camt br=123456] kaup",
    "Kaardimakse [e-arveldaja-mcp:camt br=123456] kaup Order No 777777",
  ])("an explicit different order around a middle marker still vetoes: '%s'", narrative => {
    expect(decide([camtRow(`${narrative}${OUT}`, { bank_account_name: "ACME OÜ" })], [HISTORY], PART_A))
      .toMatchObject({ kind: "contradicted", other_reference: true });
  });

  it("ACME in the description and ref_number=WISE:777777 with live invoice 777777: held by that invoice", () => {
    const INVOICE_77 = { id: 77, clients_id: 9, number: "777777", status: "CONFIRMED", create_date: "2026-03-18", gross_price: 30,
      cl_currencies_id: "EUR" } as PurchaseInvoice;
    expect(decide([row(41, "ACME OÜ kaardimakse", { ref_number: "WISE:777777" })], [HISTORY, INVOICE_77], PART_A))
      .toMatchObject({ kind: "contradicted", other_invoice_ids: [77] });
  });
});

describe("R5-B4: supplier scope and actual links", () => {
  it("ticket's own number 123456 equals Pood's invoice 54: Pood's invoice still vetoes 'Order No-123456'", () => {
    const POOD_54 = { id: 54, clients_id: 8, number: "123456", status: "CONFIRMED", create_date: "2026-03-20", gross_price: 14.4,
      cl_currencies_id: "EUR" } as PurchaseInvoice;
    const text = "ACME OÜ\nPileti nr 123456\nOstukorvi nr: 2603209999\nVäljumine 20.03.2026 18:00\nKokku 14,40 EUR";
    for (const invoices of [[HISTORY, POOD_54], [POOD_54, HISTORY]]) {
      expect(decide([row(41, "Order No-123456", { bank_account_name: "Pood OÜ" })], invoices, text, "123456"))
        .toMatchObject({ kind: "contradicted", other_invoice_ids: [54] });
    }
  });

  it("a same-supplier paid invoice linked to row 41 vetoes even when the row names the basket", () => {
    const PAID_77 = { id: 77, clients_id: 7, number: "777777", status: "CONFIRMED", payment_status: "PAID", transactions: [41],
      create_date: "2026-03-20", gross_price: 14.4, cl_currencies_id: "EUR" } as unknown as PurchaseInvoice;
    expect(decide([row(41, "Ostukorvi nr 123456")], [HISTORY, PAID_77], ticketText("123456")))
      .toMatchObject({ kind: "claimed", transaction_id: 41, invoice_ids: [77] });
  });

  it("control: a merely possible unlinked same-fare claimant does not defeat the basket", () => {
    const OPEN_78 = { id: 78, clients_id: 7, number: "777778", status: "PROJECT", payment_status: "NOT_PAID",
      create_date: "2026-03-19", gross_price: 14.4, cl_currencies_id: "EUR" } as unknown as PurchaseInvoice;
    expect(decide([row(41, "Ostukorvi nr 123456")], [HISTORY, OPEN_78], ticketText("123456")))
      .toMatchObject({ kind: "company_paid", basis: "ticket_reference" });
  });
});

describe("R5-B5: a cut-off booking number is never complete proof", () => {
  it.each(["Pileti nr 123456.001", "Pileti nr 123456\u2011001"])("printed '%s' with booking number 123456: 'Pilet 123456' proves nothing", printed => {
    const text = `ACME OÜ\n${printed}\nVäljumine 20.03.2026 18:00\nKokku 14,40 EUR`;
    expect(decide([row(41, "Pilet 123456")], [HISTORY], text, "123456").kind).not.toBe("company_paid");
    expect(documentTicketReferences(text, "123456").filter(reference => !reference.searchOnly).map(reference => reference.key)).toEqual(["123456001"]);
  });

  it.each(["Pileti nr 123456.001", "Pileti nr 123456\u2011001"])("printed '%s': a complete journal numbered 123456 is not 'already booked'", async printed => {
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
    expect(hasTicketExistingBooking(found)).toBe(false);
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

describe("R5-M2 and MINOR: 'already booked' needs every complete field", () => {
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
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, "ASK");
    expect(advice).toContain("purchase invoice 54");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toMatch(/attach/i);
  });

  it("control: matching dates verify", async () => {
    const found = await findTicketExistingBooking(journalApi(registration("2026-03-20")), { ...TICKET, purchaseInvoices: [invoice54("2026-03-20")] });
    expect(found.candidates.filter(candidate => candidate.verified).map(candidate => candidate.id)).toEqual([54]);
  });

  it("a ticket missing its gross is not called booked against a €99 invoice via its registration", async () => {
    const { gross: _gross, ...noGross } = TICKET;
    const found = await findTicketExistingBooking(journalApi(registration("2026-03-20")), { ...noGross, purchaseInvoices: [invoice54("2026-03-20", 99)] });
    expect(hasTicketExistingBooking(found)).toBe(false);
  });

  it("a complete ENTRY titled 'ACME Pileti nr 777777 Ostukorvi nr 898989' is not the booking of ticket 123456 with basket 898989", async () => {
    const journals = [{ id: 961, title: "ACME Pileti nr 777777 Ostukorvi nr 898989", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs(14.4) }] as unknown as Journal[];
    const found = await findTicketExistingBooking(journalApi(journals), {
      ...TICKET, rawText: "ACME OÜ\nPileti nr 123456\nOstukorvi nr: 898989\nKokku 14,40 EUR", purchaseInvoices: [],
    });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(found.candidates.find(candidate => candidate.id === 961)?.reasons.join(" ")).toContain("777777");
  });

  it("MINOR: a short document number 1234 does not hide the complete basket in the title", async () => {
    const entry = { id: 962, title: "ACME pilet 261201241979", operation_type: "ENTRY", clients_id: 7, effective_date: "2026-12-01",
      cl_currencies_id: "EUR", postings: legs(14.4) };
    const ticket = { supplier: SUPPLIER, invoiceNumber: "1234", rawText: "ACME OÜ\nPilet nr 1234\nOstukorvi nr: 261201241979\nKokku 14,40 EUR",
      gross: 14.4, currency: "EUR", date: "2026-12-01", purchaseInvoices: [] };
    const plain = await findTicketExistingBooking(journalApi([entry] as unknown as Journal[]), ticket);
    expect(plain.candidates.filter(candidate => candidate.verified).map(candidate => candidate.id)).toEqual([962]);
    const numbered = await findTicketExistingBooking(journalApi([{ ...entry, document_number: "1234" }] as unknown as Journal[]), ticket);
    expect(numbered.candidates.filter(candidate => candidate.verified).map(candidate => candidate.id)).toEqual([962]);
  });
});
