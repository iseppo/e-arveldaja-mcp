import { describe, expect, it } from "vitest";
import { isTravelTicketDocument } from "./company-paid-ticket.js";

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
