import { describe, expect, it } from "vitest";
import {
  companyPaidTicketDecision, isTravelTicketDocument, labelledTicketIdentifiers, travelTicketEvidence, travelTicketPayerCheck,
  TRAVEL_TICKET_PDF_REFUSAL_MESSAGE,
} from "./company-paid-ticket.js";
import { readFileSync } from "fs";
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
    expect(decide([row(41)])).toEqual({ kind: "company_paid", evidence: { transaction_id: 41, date: "2026-12-01", amount: 14.4 }, basis: "supplier_only", references: [] });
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

describe("companyPaidTicketDecision: a row another live invoice may already claim (review 0.54.0 MAJOR-1)", () => {
  const earlier = (overrides: Partial<PurchaseInvoice> = {}) => ({
    id: 30, clients_id: 7, status: "PROJECT", number: "T-1", create_date: "2026-11-24", gross_price: 14.4, cl_currencies_id: "EUR",
    payment_status: "NOT_PAID", ...overrides,
  }) as PurchaseInvoice;
  const withEarlier = (...invoices: PurchaseInvoice[]) => ({ purchaseInvoices: [...HISTORY, ...invoices], invoiceNumber: "T-2" });

  it("an unpaid same-supplier invoice of the same gross dated within the window of the row claims it", () => {
    expect(decide([row(41)], withEarlier(earlier()))).toEqual({ kind: "claimed", transaction_id: 41, invoice_ids: [30] });
    // Also when it is paid but linked to this row.
    expect(decide([row(41)], withEarlier(earlier({ payment_status: "PAID", transactions: [41] }))).kind).toBe("claimed");
  });

  it("no claim from a paid invoice, another gross, currency or supplier, an invoice outside the window, an invalidated one or the ticket itself", () => {
    for (const other of [
      earlier({ payment_status: "PAID" }), earlier({ gross_price: 14.5 }), earlier({ cl_currencies_id: "USD" }), earlier({ clients_id: 8 }),
      earlier({ create_date: "2026-11-23" }), earlier({ status: "INVALIDATED" }), earlier({ is_deleted: true }), earlier({ number: "t 2" }),
    ]) {
      expect(decide([row(41)], withEarlier(other)).kind).toBe("company_paid");
    }
  });

  it("a row naming an identifier printed on this ticket is this ticket's own, never claimed", () => {
    const linkRow = row(41, { bank_account_name: null, description: `2612009999${OUT}` });
    expect(decide([linkRow], { ...withEarlier(earlier()), documentText: "Ostukorvi nr: 2612009999" }).kind).toBe("company_paid");
  });
});

describe("companyPaidTicketDecision: party identifiers never tie a row to one ticket (review 0.54.0 MINOR-4)", () => {
  const linkRow = (description: string) => row(41, { bank_account_name: "Muu Saaja", description: `${description}${OUT}` });
  it("a registry code, VAT number, IBAN, personal code or phone number printed on the ticket does not name it", () => {
    const cases: Array<[string, string]> = [
      ["Reg. kood 10000001", "10000001"],
      ["KMKR EE100000005", "EE100000005"],
      ["IBAN EE382200221020145685", "EE382200221020145685"],
      ["Reisija isikukood 37605030299", "37605030299"],
      ["Info +372 5551234567", "5551234567"],
      ["Tel: 6731234567", "6731234567"],
      ["Klienditugi 3725551234", "3725551234"],
    ];
    for (const [documentText, description] of cases) {
      expect(decide([linkRow(description)], { documentText }).kind, documentText).toBe("no_evidence");
    }
  });

  it("basket and ticket numbers still match (live: basket 261201241979, ticket 261201694495)", () => {
    const documentText = "Pileti nr 261201694495\nOstukorvi nr 261201241979\nReg. kood 10000001";
    expect(decide([linkRow("261201241979")], { documentText }).kind).toBe("company_paid");
    expect(decide([linkRow("261201694495")], { documentText }).kind).toBe("company_paid");
    // An 11-digit number without a valid personal-code check digit stays an identifier.
    expect(decide([linkRow("37605030298")], { documentText: "Tellimus 37605030298" }).kind).toBe("company_paid");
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

// Astra 2026-12-20 B3: a ticket is detected from its text, whatever it is classified as or called.
describe("travel ticket detection is independent of the classification and the file name", () => {
  const ESTONIAN = "Näidis Buss AS\nPileti nr 2603200001\nOstukorvi nr: 2603209999\nKokku 124,00 EUR";
  const CARD = "Näidis Buss AS\nPileti nr 2603200001\nMakseviis: kaart\nKokku 124,00 EUR";
  const ENGLISH = "Example Coach Ltd\nInvoice\nTicket No 2603200001\nJourney: Riga - Tallinn\nBasket No 2603209999\nTotal 124.00 EUR";

  it("a ticket under receipt.pdf, with a card line on pilet.pdf, or in English under invoice.pdf is a ticket", () => {
    expect(isTravelTicketDocument(ESTONIAN, "receipt.pdf")).toBe(true);
    expect(isTravelTicketDocument(CARD, "pilet.pdf")).toBe(true);
    expect(isTravelTicketDocument(ENGLISH, "invoice.pdf")).toBe(true);
    // The batch checks an invoice-shaped English ticket too.
    expect(travelTicketPayerCheck("purchase_invoice", ENGLISH, "invoice.pdf")).toBe("invoice");
  });

  it("an ordinary invoice, or a support ticket number with no trip, is not a ticket", () => {
    expect(travelTicketEvidence("ACME OÜ\nArve INV-1\nSumma 12,00 EUR")).toBe(false);
    expect(isTravelTicketDocument("Example SaaS Ltd\nInvoice 2026-17\nSupport ticket no 448812\nTotal 49.00 EUR", "invoice.pdf")).toBe(false);
  });

  // Astra round 2 M4: an Estonian support invoice with a "Pileti nr" label and no trip is not a travel ticket.
  it("a service invoice with a 'Pileti nr' support label and no trip is not a ticket", () => {
    const service = "Näidis IT OÜ\nArve nr 2026-17\nIT kasutajatugi\nPileti nr 2603200001\nTööjaama hooldus 1 h\nKokku 60,00 EUR";
    expect(isTravelTicketDocument(service, "arve.pdf")).toBe(false);
    expect(travelTicketPayerCheck("purchase_invoice", service, "arve.pdf")).toBeUndefined();
  });
});

// Astra round 2 B2: one set of ticket label spellings for extraction and detection; route or seat context counts.
describe("travel ticket wording: label spellings and travel context", () => {
  it.each([
    ["a 'Pilet nr' bus invoice with a Bussipilet heading", "Näidis Buss AS\nArve nr 2603200001\nPilet nr 2603200001\nBussipilet Tallinn–Tartu\nVäljumine 18:00\nKokku 14,40 EUR"],
    ["'Pilet nr' with a departure line only", "Näidis Buss AS\nArve nr 2603200001\nPilet nr 2603200001\nVäljumine 18:00\nKokku 14,40 EUR"],
    ["a Bussipilet heading alone", "Näidis Buss AS\nArve\nBussipilet\nKokku 14,40 EUR"],
    ["a Rongipilet heading alone", "Näidis Rong AS\nArve\nRongipilet\nKokku 3,00 EUR"],
    ["'Ticket No' with From, To and Seat", "Example Coach Ltd\nInvoice\nTicket No 2603200001\nFrom: Riga\nTo: Tallinn\nSeat 12A\nTotal 24.00 EUR"],
    ["'Ticket No' with a seat only", "Example Coach Ltd\nInvoice\nTicket No 2603200001\nSeat: 12\nTotal 24.00 EUR"],
    ["'Pilet' with a seat (Istekoht)", "Näidis Buss AS\nArve\nPilet 2603200001\nIstekoht 14\nKokku 14,40 EUR"],
  ])("%s is a ticket for detection and for the batch's invoice check", (_name, text) => {
    expect(isTravelTicketDocument(text, "invoice.pdf")).toBe(true);
    expect(travelTicketPayerCheck("purchase_invoice", text, "invoice.pdf")).toBe("invoice");
  });

  it("the identifier reader reads the same label spellings, whole", () => {
    expect(labelledTicketIdentifiers("Pilet nr 2603200001")).toEqual(["2603200001"]);
    expect(labelledTicketIdentifiers("Bussipileti nr 2603200001")).toEqual(["2603200001"]);
    expect(labelledTicketIdentifiers("Ticket No 2603200001")).toEqual(["2603200001"]);
    expect(labelledTicketIdentifiers("Pileti nr 260320-002")).toEqual(["260320-002"]);
  });
});

// Astra 2026-12-20 B5: only ticket, basket and order numbers tie a row to one ticket; a contradicting row proves nothing.
describe("companyPaidTicketDecision: ticket-specific proof and contradicting rows", () => {
  const earlier = { id: 30, clients_id: 7, status: "PROJECT", number: "2603160001", create_date: "2026-12-01", gross_price: 14.4,
    cl_currencies_id: "EUR", payment_status: "NOT_PAID" } as PurchaseInvoice;

  it("a shared customer number is no proof for the wrong ticket", () => {
    const shared = row(41, { bank_account_name: "Muu Saaja", description: `Kliendinumber 654321 pilet 2603160001${OUT}` });
    const decision = decide([shared], { documentText: "Pileti nr 2603200001\nKliendinumber 654321", invoiceNumber: "2603200001",
      purchaseInvoices: [...HISTORY, earlier] });
    expect(decision.kind).not.toBe("company_paid");
    // Without the earlier invoice the customer number alone still names nothing.
    expect(decide([shared], { documentText: "Pileti nr 2603200001\nKliendinumber 654321", invoiceNumber: "2603200001" }).kind).toBe("no_evidence");
  });

  it("a row naming another live invoice's number, another client, or a basket number this ticket does not print is contradicted", () => {
    expect(decide([row(41, { description: `Näidis Buss 2603160001${OUT}` })], { purchaseInvoices: [...HISTORY, earlier], invoiceNumber: "2603200001" }))
      .toEqual({ kind: "contradicted", transaction_id: 41, other_invoice_ids: [30] });
    expect(decide([row(41, { clients_id: 9 })])).toEqual({ kind: "contradicted", transaction_id: 41, other_client_id: 9 });
    expect(decide([row(41, { description: `Näidis Buss ostukorvi nr 2612007777${OUT}` })], { documentText: "Ostukorvi nr 2612009999" }))
      .toEqual({ kind: "contradicted", transaction_id: 41, other_reference: true });
    // A contradicting row stays a candidate: two fitting rows are still ambiguous.
    expect(decide([row(41, { clients_id: 9 }), row(42)]).kind).toBe("ambiguous");
  });
});

// Astra round 3 R1: an Estonian ticket-number label is a ticket on its own, whatever the file name or payment line.
describe("an Estonian ticket-number label alone", () => {
  it.each([
    ["Pileti nr under receipt.pdf", "ACME OÜ\nReg. nr 17487472\nPileti nr 2603200001\nOstu kuupäev: 20.03.2026\nKokku: 124.00 EUR", "receipt.pdf"],
    ["Pileti nr with a card line", "ACME OÜ\nPileti nr 2603200001\nMakseviis: kaart\nKokku: 124.00 EUR", "pilet.pdf"],
    ["Pilet nr under an invoice heading", "ACME OÜ\nArve nr 2603200001\nPilet nr 2603200001\nKokku: 14.40 EUR", "invoice.pdf"],
    ["Bussipileti nr", "ACME OÜ\nArve\nBussipileti nr 2603200001\nKokku: 14.40 EUR", "invoice.pdf"],
    ["Rongipileti number", "ACME OÜ\nArve\nRongipileti number 2603200001\nKokku: 3.00 EUR", "invoice.pdf"],
  ])("%s is a ticket", (_name, text, fileName) => {
    expect(isTravelTicketDocument(text, fileName)).toBe(true);
  });

  it("the English label alone still needs travel context", () => {
    expect(isTravelTicketDocument("Example Ltd\nInvoice 17\nTicket No 2603200001\nTotal 14.40 EUR", "invoice.pdf")).toBe(false);
  });
});

// Astra round 3 R3: From/To lines are travel context only with another travel signal, never for billing parties.
describe("from/to lines", () => {
  it("an IT invoice with From and To billing parties and a support ticket number is not a ticket", () => {
    const text = "ACME OÜ\nInvoice 2026-17\nFrom: ACME OÜ\nTo: Näidis OÜ\nSupport ticket no 448812\nWorkstation maintenance 1h\nTotal 60.00 EUR";
    expect(isTravelTicketDocument(text, "invoice.pdf")).toBe(false);
    expect(travelTicketPayerCheck("purchase_invoice", text, "invoice.pdf")).toBeUndefined();
  });

  it("From and To places count only with a time or a route", () => {
    const base = "Example Coach Ltd\nInvoice\nTicket No 2603200001\nFrom: Riga\nTo: Tallinn\nTotal 24.00 EUR";
    expect(isTravelTicketDocument(base, "invoice.pdf")).toBe(false);
    expect(isTravelTicketDocument(`${base}\nDeparts 18:00`, "invoice.pdf")).toBe(true);
    expect(isTravelTicketDocument(`${base}\nRiga - Tallinn`, "invoice.pdf")).toBe(true);
    // Company names never make a trip, even with a time.
    expect(isTravelTicketDocument("Example Ltd\nInvoice\nTicket No 448812\nFrom: ACME Ltd\nTo: Näidis GmbH\nCreated 18:00", "invoice.pdf")).toBe(false);
  });
});

// Astra round 3 R2: a labelled row value ("Ostukorvi nr-2603209999") names the ticket; another row never becomes proof
// in its place.
describe("companyPaidTicketDecision: a labelled basket value on the row", () => {
  const text = "Pileti nr 2603200001\nOstukorvi nr: 2603209999\nKokku 124,00 EUR";
  const ticket = { documentText: text, invoiceNumber: "2603200001", gross: 124, date: "2026-03-20" };
  const basketRow = (description: string) =>
    row(41, { amount: 124, date: "2026-03-20", bank_account_name: null, description: `${description}${OUT}` });
  const supplierRow = row(42, { amount: 124, date: "2026-03-20" });

  it("41 alone proves 41", () => {
    expect(decide([basketRow("Ostukorvi nr-2603209999")], ticket))
      .toEqual({ kind: "company_paid", evidence: { transaction_id: 41, date: "2026-03-20", amount: 124 }, basis: "ticket_reference", references: ["2603209999"] });
    expect(decide([basketRow("nr: 2603209999")], ticket).kind).toBe("company_paid");
  });

  it("41 and 42 are ambiguous or prove 41, never 42", () => {
    const decision = decide([basketRow("Ostukorvi nr-2603209999"), supplierRow], ticket);
    expect(["ambiguous", "company_paid"]).toContain(decision.kind);
    if (decision.kind === "company_paid") expect(decision.evidence.transaction_id).toBe(41);
    if (decision.kind === "ambiguous") expect(decision.transaction_ids).toContain(41);
  });
});

// Astra round 2 B3: whole identifiers, suffixes kept; a row explicitly paying another ticket proves nothing.
describe("companyPaidTicketDecision: a row paying another ticket", () => {
  const ticket = { documentText: "Pileti nr 260320-002\nVäljumine 18:00", invoiceNumber: "260320-002" };

  it("'Pileti nr 260320-001' on the row does not prove ticket 260320-002, even with the supplier named", () => {
    expect(decide([row(41, { description: `Näidis Buss Pileti nr 260320-001${OUT}` })], ticket))
      .toEqual({ kind: "contradicted", transaction_id: 41, other_reference: true });
  });

  it("an unlabelled number of the same series (260320-001) on the row does not prove ticket 260320-002", () => {
    expect(decide([row(41, { description: `Näidis Buss 260320-001${OUT}` })], ticket))
      .toEqual({ kind: "contradicted", transaction_id: 41, other_reference: true });
  });

  it("a bare 'Pilet 2603200002' on the row does not prove ticket 2603200001", () => {
    expect(decide([row(41, { description: `Näidis Buss Pilet 2603200002${OUT}` })],
      { documentText: "Pileti nr 2603200001\nVäljumine 18:00", invoiceNumber: "2603200001" }))
      .toEqual({ kind: "contradicted", transaction_id: 41, other_reference: true });
  });

  it("the row naming this ticket's whole number, or only the supplier, still proves it", () => {
    expect(decide([row(41, { description: `Näidis Buss Pileti nr 260320-002${OUT}` })], ticket).kind).toBe("company_paid");
    expect(decide([row(41, { bank_account_name: null, description: `260320-002${OUT}` })], ticket).kind).toBe("company_paid");
    // A plain date-like number on a card row is neither a match nor a conflict.
    expect(decide([row(41, { description: `Näidis Buss 260320${OUT}` })], ticket).kind).toBe("company_paid");
  });
});

// Astra round 2 M3: the PDF tool's ticket refusal names only routes that exist where that tool is registered.
describe("the PDF ticket refusal names routes of the same profile", () => {
  it.each(["standard", "full", "custom"])("%s: every tool the refusal requires is registered beside create_purchase_invoice_from_pdf", (profile) => {
    const surface = JSON.parse(readFileSync(new URL(`../../testdata/tool-surface/${profile}.json`, import.meta.url), "utf8")) as { tools: Array<{ name: string }> };
    const names = new Set(surface.tools.map(tool => tool.name));
    if (!names.has("create_purchase_invoice_from_pdf")) return;
    for (const tool of ["receipt_batch", "create_purchase_invoice", "attach_document"]) {
      expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).toContain(tool);
      expect(names.has(tool), `${profile} lacks ${tool}`).toBe(true);
    }
    // process_accounting_document is named only conditionally ("where … is available").
    expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).toContain("where process_accounting_document is available");
  });
});
