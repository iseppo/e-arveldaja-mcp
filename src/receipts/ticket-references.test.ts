import { describe, expect, it } from "vitest";
import {
  completeReferences, documentTicketReferences, isWholeTicketReference, sameSeriesOtherNumber, textTicketReferences, ticketReferenceKey,
} from "./ticket-references.js";
import { assessTravelTicketWording } from "../travel-ticket-wording.js";

const complete = (text: string) => completeReferences(textTicketReferences(text)).map(reference => reference.value);

describe("ticket-references: one reader, complete values", () => {
  it.each([
    ["Order No-123456", ["123456"]],
    ["Order No: 123456", ["123456"]],
    ["Order No 123456", ["123456"]],
    ["Order No\u2011123456", ["123456"]],
    ["Ostukorvi nr-2603209999", ["2603209999"]],
    ["Ostukorvi nr: 2603209999", ["2603209999"]],
    ["Tellimuse nr. 2603209999", ["2603209999"]],
    ["Pilet 2603200002", ["2603200002"]],
  ])("'%s' reads %j", (text, values) => {
    expect(complete(text)).toEqual(values);
  });

  it.each(["123456-001", "123456\u2011001", "123456\u2013001", "123456.001", "123456/001", "123456_001"])("'%s' is one value whose suffix is kept", value => {
    const references = textTicketReferences(`Pilet ${value} makstud`);
    expect(completeReferences(references).map(reference => reference.key)).toEqual(["123456001"]);
    // The prefix is a search-only part: it never proves or vetoes.
    expect(references.filter(reference => reference.searchOnly).map(reference => reference.key)).toEqual(["123456"]);
  });

  it("keys ignore separators and case only", () => {
    expect(ticketReferenceKey("ab-123456\u2011001")).toBe("AB123456001");
    expect(ticketReferenceKey("123456")).not.toBe(ticketReferenceKey("123456.001"));
  });

  it("never reads a date, an amount, a party identifier or importer metadata", () => {
    expect(complete("20.03.2026 2026-03-20 20/03/2026")).toEqual([]);
    expect(complete("Summa 123456,78 EUR")).toEqual([]);
    expect(complete("Reg. nr 17487472 EE123456789 tel +372 5123 4567")).toEqual([]);
    expect(complete("Pilet\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]")).toEqual([]);
  });

  it("documents read their labels and their own number", () => {
    const references = completeReferences(documentTicketReferences("Pileti nr 2603200001\nOstukorvi nr: 123456\nKliendinumber 7654321", "2603200009"));
    // An unlabelled customer number printed on every ticket never ties a payment to it.
    // A booking number the document does not print (R5-B5) is not added; one it prints complete is.
    expect(references.map(reference => [reference.value, reference.role])).toEqual([["2603200001", "ticket"], ["123456", "basket"]]);
    const printed = completeReferences(documentTicketReferences("Arve 2603200009\nPileti nr 2603200001", "2603200009"));
    expect(printed.map(reference => [reference.value, reference.role])).toEqual([["2603200001", "ticket"], ["2603200009", "number"]]);
  });

  it("whole values and series", () => {
    expect(isWholeTicketReference("123456")).toBe(true);
    expect(isWholeTicketReference("1234")).toBe(false);
    expect(isWholeTicketReference("123456.001")).toBe(true);
    const [a] = completeReferences(textTicketReferences("260320-001"));
    const [b] = completeReferences(textTicketReferences("260320-002"));
    const [plain] = completeReferences(textTicketReferences("260320"));
    expect(sameSeriesOtherNumber(a!, b!)).toBe(true);
    expect(sameSeriesOtherNumber(a!, plain!)).toBe(false);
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
    ["Invoice 1\nSupport ticket no 448812", "ordinary", "no_ticket_wording"],
  ])("%j → %s (%s)", (text, outcome, reason) => {
    expect(assessTravelTicketWording(text)).toEqual({ outcome, reason });
  });
});
