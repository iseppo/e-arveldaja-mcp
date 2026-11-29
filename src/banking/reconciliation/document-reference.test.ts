import { describe, expect, it } from "vitest";
import { invoiceNumbersNamedInText, otherNamedInvoice } from "./document-reference.js";

describe("invoiceNumbersNamedInText", () => {
  it("reads the token behind an invoice-number label", () => {
    expect([...invoiceNumbersNamedInText("Arve nr 128")]).toEqual(["128"]);
    expect([...invoiceNumbersNamedInText("Arve nr. 11417946")]).toEqual(["11417946"]);
    expect([...invoiceNumbersNamedInText("invoice no.128, thanks")]).toEqual(["128"]);
    expect([...invoiceNumbersNamedInText("arve: 128.")]).toEqual(["128"]);
    expect([...invoiceNumbersNamedInText("Inv #A-77")]).toEqual(["a77"]);
  });

  it("ignores words that only start like a label and tokens without a digit", () => {
    expect(invoiceNumbersNamedInText("Arvete 128 tasumine").size).toBe(0);
    expect(invoiceNumbersNamedInText("Arve nr puudub").size).toBe(0);
    expect(invoiceNumbersNamedInText("Kaardimakse 128").size).toBe(0);
    expect(invoiceNumbersNamedInText(null).size).toBe(0);
  });
});

describe("otherNamedInvoice", () => {
  const chosen = { type: "purchase_invoice" as const, clients_id: 77, id: 127, number: "127" };
  const other = { ...chosen, id: 128, number: "128" };
  const invoices = [chosen, { ...other, clients_id: 78 }, { ...other, type: "sale_invoice" as const }, other];
  const find = (text: string) => otherNamedInvoice(invoiceNumbersNamedInText(text), chosen, invoices);
  it("returns another named invoice of the same client and kind, including when both are named", () => {
    expect(find("Arve nr 128")).toEqual(other);
    expect(find("Arve nr 127, arve nr 128")).toEqual(other);
    expect(find("Arve nr 127")).toBeUndefined();
    expect(find("Arve nr 130")).toBeUndefined();
    expect(find("Meening")).toBeUndefined();
  });
});
