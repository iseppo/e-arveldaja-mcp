import { describe, expect, it } from "vitest";
import { labelledTicketIdentifiers, printedTicketReferences } from "./ticket-references.js";
import { assessTravelTicketWording } from "../travel-ticket-wording.js";

describe("printed identifiers bound to the reviewed ticket", () => {
  it.each(["Order No-123456", "Order No: 123456", "Order No 123456", "Order No\u2011123456",
    "Ostukorvi nr-123456", "Ostukorvi nr: 123456", "Tellimuse nr. 123456"])("%s retains the value", label => {
    expect(labelledTicketIdentifiers(label)).toEqual(["123456"]);
  });

  it.each(["123456-001", "123456\u2011001", "123456\u2013001", "123456.001", "123456/001", "123456_001",
    "123456,01", "123456.78", "12345678", "77777", "EE2603200002", "AB‑123456"])("%s stays whole even with a shorter reviewed number", value => {
    expect(printedTicketReferences("Pileti nr " + value, "123456")).toEqual(["ticket:" + value]);
  });

  it("binds the role as well as the value, including short numbers and a separately printed invoice number", () => {
    const text = "Arve 2603200009\nPileti nr 1234\nOstukorvi nr: 123456\nKliendinumber 7654321";
    expect(printedTicketReferences(text, "2603200009")).toEqual(["basket:123456", "number:2603200009", "ticket:1234"]);
    expect(printedTicketReferences(text, "2603200000")).toEqual(["basket:123456", "ticket:1234"]);
    expect(printedTicketReferences("Pilet nr 123456\nOstukorvi nr 1234")).not.toEqual(printedTicketReferences(text));
  });

  it("ignores unlabelled amounts, dates and party identifiers", () => {
    expect(printedTicketReferences("20.03.2026 Summa 123456,78 EUR\nReg. nr 17487472 EE123456789 tel +372 5123 4567")).toEqual([]);
  });

  it("a heading beside a label does not hide a changed basket", () => {
    expect(printedTicketReferences("Pilet Ostukorvi nr 123456")).toEqual(["basket:123456"]);
  });

  it("binds both values in the punctuation variant of the known ticket layout", () => {
    expect(printedTicketReferences("Pileti: nr 2603200001\nOstukorvi: nr 2603209999"))
      .toEqual(["basket:2603209999", "ticket:2603200001"]);
  });
});

describe("assessTravelTicketWording: one reading with a reason", () => {
  it.each([
    ["Bussipilet Tallinn–Tartu", "travel", "ticket_heading"],
    ["Reisija nimi: Näidis", "travel", "trip_summary"],
    ["Pileti nr 1\nVäljumine 18:00", "travel", "ticket_with_trip"],
    ["Pileti nr 2603200001\nKokku 124.00 EUR", "ambiguous", "ticket_label_without_trip"],
    ["Arve nr 1\nPileti nr 2603200001\nTööjaama hooldus 1 h", "ordinary", "hourly_service_invoice"],
    ["Arve nr 1\nPileti nr 2603200001\nTööjaama hooldus", "ambiguous", "ticket_label_without_trip"],
    ["Arve nr 1\nPileti nr 2603200001\nIT TUGI 1 h", "ordinary", "it_support_invoice"],
    ["Arve nr 1\nPileti nr 2603200001\nIT Tugi", "ordinary", "it_support_invoice"],
    ["Arve nr 1\nPileti nr 2603200001\nit tugi", "ambiguous", "ticket_label_without_trip"],
    ["Invoice 1\nSupport ticket no 448812", "ordinary", "no_ticket_wording"],
  ])("%j → %s (%s)", (text, outcome, reason) => {
    expect(assessTravelTicketWording(text)).toEqual({ outcome, reason });
  });
});
