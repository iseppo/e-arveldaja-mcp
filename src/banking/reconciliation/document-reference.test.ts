import { describe, expect, it } from "vitest";
import { invoiceNumbersNamedInText, otherInvoiceNamedInText } from "./document-reference.js";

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

describe("otherInvoiceNamedInText", () => {
  const others = [{ id: 128, number: "128" }, { id: 129, number: "129" }];
  it("returns the other invoice the text names, unless it also names the chosen one", () => {
    expect(otherInvoiceNamedInText("Arve nr 128", "127", others)).toEqual({ id: 128, number: "128" });
    expect(otherInvoiceNamedInText("Arve nr 127, arve nr 128", "127", others)).toBeUndefined();
    expect(otherInvoiceNamedInText("Arve nr 130", "127", others)).toBeUndefined();
    expect(otherInvoiceNamedInText("Meening", "127", others)).toBeUndefined();
  });
});
