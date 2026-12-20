import { describe, expect, it } from "vitest";
import {
  isTravelTicketDocument, labelledTicketIdentifiers, travelTicketPayerCheck,
  TRAVEL_TICKET_PDF_REFUSAL_MESSAGE,
} from "./company-paid-ticket.js";
import { readFileSync } from "fs";
import { isPayerlessTravelTicket } from "../tools/receipt-extraction.js";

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
    expect(travelTicketPayerCheck("owner_paid_expense_reimbursement", CARD, "pilet.pdf")).toBe("other");
    expect(travelTicketPayerCheck("unclassifiable", ESTONIAN, "receipt.pdf")).toBe("other");
    expect(isTravelTicketDocument(ENGLISH, "invoice.pdf")).toBe(true);
    // The batch checks an invoice-shaped English ticket too.
    expect(travelTicketPayerCheck("purchase_invoice", ENGLISH, "invoice.pdf")).toBe("invoice");
  });

  it("an ordinary invoice, or a support ticket number with no trip, is not a ticket", () => {
    expect(isTravelTicketDocument("ACME OÜ\nArve INV-1\nSumma 12,00 EUR", "arve.pdf")).toBe(false);
    expect(isTravelTicketDocument("Example SaaS Ltd\nInvoice 2026-17\nSupport ticket no 448812\nTotal 49.00 EUR", "invoice.pdf")).toBe(false);
  });

  // Astra round 2 M4: an Estonian support invoice with a "Pileti nr" label and no trip is not a travel ticket.
  it("a service invoice with a 'Pileti nr' support label and no trip is not a ticket", () => {
    const service = "Näidis IT OÜ\nArve nr 2026-17\nIT kasutajatugi\nPileti nr 2603200001\nTööjaama hooldus 1 h\nKokku 60,00 EUR";
    expect(isTravelTicketDocument(service, "arve.pdf")).toBe(false);
    expect(travelTicketPayerCheck("purchase_invoice", service, "arve.pdf")).toBeUndefined();
  });
});

// Independent review (round 7) MINOR-2: a concert seat ("Koht 12") is no travel context, and development work billed
// by the hour is a service invoice whose "Pileti nr" is a case number.
describe("ordinary documents that mention a ticket or a case number", () => {
  it.each([
    ["a concert ticket with row and seat", "Näidis Kontsert OÜ\nPilet\nRida 5 Koht 12\nKokku 25,00 EUR"],
    ["development work billed by the hour", "Näidis Arendus OÜ\nArve nr 2026-18\nPileti nr 4521\nArendustöö 10 h\nKokku 600,00 EUR"],
    ["consulting billed by the hour", "Example Consulting Ltd\nInvoice 2026-19\nPileti nr 4522\nKonsultatsioon 2 h\nKokku 200,00 EUR"],
  ])("%s is not a travel ticket", (_name, text) => {
    expect(isTravelTicketDocument(text, "arve.pdf")).toBe(false);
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

// Astra round 2 M3: the PDF tool's ticket refusal names only routes that exist where that tool is registered.
describe("the PDF ticket refusal names routes of the same profile", () => {
  it.each(["standard", "full", "custom"])("%s: every tool the refusal requires is registered beside create_purchase_invoice_from_pdf", (profile) => {
    const surface = JSON.parse(readFileSync(new URL(`../../testdata/tool-surface/${profile}.json`, import.meta.url), "utf8")) as { tools: Array<{ name: string }> };
    const names = new Set(surface.tools.map(tool => tool.name));
    if (!names.has("create_purchase_invoice_from_pdf")) return;
    for (const tool of ["create_purchase_invoice", "attach_document"]) {
      expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).toContain(tool);
      expect(names.has(tool), `${profile} lacks ${tool}`).toBe(true);
    }
    expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).not.toContain("receipt_batch");
    expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).toContain("owner confirms");
    // process_accounting_document is named only conditionally ("where … is available").
    expect(TRAVEL_TICKET_PDF_REFUSAL_MESSAGE).toContain("where process_accounting_document is available");
  });
});
