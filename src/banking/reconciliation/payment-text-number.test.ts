import { describe, expect, it } from "vitest";
import { mayNameLongerNumber, readPaymentText, wholeNumberAt } from "./payment-text-number.js";

describe("dates beside an invoice number", () => {
  const read = (description: string) => readPaymentText({ description });

  it.each(["2.03.2026", "24.12.26", "2/3/2026", "2026-12-24"])("the whole-number reading counts the digits of %s, which is no complete date", date => {
    expect(wholeNumberAt(read(`Arve 1024 ${date}`), "1024")).toBeUndefined();
    expect(wholeNumberAt(read("Arve 1024 02.03.2026"), "1024")).toEqual([1, 1]);
  });

  it("the longer reading takes no part of a date, but may take all of it", () => {
    expect(mayNameLongerNumber(read("Arve 1024 2.03.2026"), "1024", "1024/2")).toBe(false);
    expect(mayNameLongerNumber(read("Arve 1024 2.03.2026"), "1024", "1024/2.03.2026")).toBe(true);
    expect(mayNameLongerNumber(read("Arve 1024 2 2.03.2026"), "1024", "1024/2")).toBe(true);
    expect(mayNameLongerNumber(read("2.03.2026 1024"), "1024", "2026/1024")).toBe(false);
    for (const amount of ["2.00 EUR", "2,00€", "EUR 2.00", "€ 2,00"]) {
      expect(mayNameLongerNumber(read(`Arve 1024, ${amount}`), "1024", "1024/2", 2)).toBe(false);
      expect(mayNameLongerNumber(read(`Arve 1024, ${amount}`), "1024", "1024/2", 50)).toBe(!amount.startsWith("EUR"));
    }
    for (const text of ["Arve 1024 2 EUR", "Arve 1024 2.00", "Arve 1024 2 2.00 EUR"]) expect(mayNameLongerNumber(read(text), "1024", "1024/2", 2)).toBe(true);
  });
});
