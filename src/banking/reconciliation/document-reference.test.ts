import { describe, expect, it } from "vitest";
import { countedNamedNumbers, describeNamedNumbers, exactSplitDistribution, invoiceNumbersNamedInText, labelledNumberOnInvoice, otherNamedInvoice, readNamedNumbers, splitPaymentOf, unknownNamedNumber, withLedgerNumbers, type NamedInvoicePoolEntry } from "./document-reference.js";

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

  it("reads a list of invoice numbers but not a date, period, year, amount or percentage after the number", () => {
    expect([...invoiceNumbersNamedInText("arve 127 ja 128")]).toEqual(["127", "128"]);
    expect([...invoiceNumbersNamedInText("Arved nr 127, 128; 129")].length).toBe(0); // "Arved" is not a label
    expect([...invoiceNumbersNamedInText("Arve nr 127, 128; 129")]).toEqual(["127", "128", "129"]);
    expect([...invoiceNumbersNamedInText("Arve nr SOP.3356, SOP.3357")]).toEqual(["sop3356", "sop3357"]);
    for (const text of [
      "Arve nr 127, 15.03.2026", "Arve nr 127, 1.3.26", "Arve 127; 2026-03-15", "Arve nr 127, 03/2026", "Arve nr 127, 2026.03",
      "Arve nr 127, 150.00 EUR", "Arve nr 127, 150.00", "Arve nr 127, 150,00", "Arve nr 127, 150 EUR",
      "Arve nr 127, 150€", "Arve nr 127, 24%", "Invoice 127, 99 usd",
    ]) {
      expect([...invoiceNumbersNamedInText(text)], text).toEqual(["127"]);
    }
    // A dashed year-month is a common invoice number ("2026-11"): still read, so the row is reviewed.
    expect([...invoiceNumbersNamedInText("Arve nr 2026-10, 2026-11")]).toEqual(["202610", "202611"]);
    // Fail closed: a non-numeric entry before a currency, a compact list and 4-digit numbers stay invoice numbers.
    expect([...invoiceNumbersNamedInText("Arve nr INV-127, INV-128 EUR 240.00")]).toEqual(["inv127", "inv128"]);
    expect([...invoiceNumbersNamedInText("Arve nr 2026-10, 2026-11 EUR")]).toEqual(["202610", "202611"]);
    expect([...invoiceNumbersNamedInText("Arve nr 10,11,12")]).toEqual(["10", "11", "12"]);
    expect([...invoiceNumbersNamedInText("Arve nr 100,101,99")]).toEqual(["100", "101", "99"]);
    expect([...invoiceNumbersNamedInText("Arve nr 2001, 2002")]).toEqual(["2001", "2002"]);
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

  it("never counts an invoice carrying the candidate's own number, or an invalidated or deleted one", () => {
    const reissued = { ...chosen, id: 126 }; // e.g. the voided original of a re-issued "127"
    expect(otherNamedInvoice(invoiceNumbersNamedInText("Arve nr 127"), chosen, [reissued, chosen])).toBeUndefined();
    for (const dead of [{ ...other, status: "VOID" }, { ...other, status: "INVALIDATED" }, { ...other, is_deleted: true }]) {
      expect(otherNamedInvoice(invoiceNumbersNamedInText("Arve nr 128"), chosen, [dead])).toBeUndefined();
    }
    expect(otherNamedInvoice(invoiceNumbersNamedInText("Arve nr 128"), chosen, [{ ...other, status: "PROJECT" }]))
      .toEqual({ ...other, status: "PROJECT" });
  });
});

describe("readNamedNumbers / exactSplitDistribution", () => {
  const inv = (id: number, number: string, extra: Partial<NamedInvoicePoolEntry> = {}): NamedInvoicePoolEntry => ({
    type: "sale_invoice", id, number, clients_id: 5, status: "CONFIRMED", payment_status: "NOT_PAID", gross_price: 100, currency: "EUR", ...extra,
  });
  const pool = [
    inv(1, "A-1"), inv(2, "A-2", { gross_price: 50 }), inv(3, "A-3", { payment_status: "PAID" }),
    inv(4, "A-4", { status: "VOID" }), inv(5, "A-5", { status: "PROJECT" }), inv(6, "A-6", { payment_status: "PARTIALLY_PAID" }),
    inv(7, "A-7"), inv(8, "A-7"), inv(9, "A-9", { clients_id: 6 }), inv(10, "A-1", { status: "VOID" }),
  ];
  const read = (text: string) => readNamedNumbers(invoiceNumbersNamedInText(text), 5, "sale_invoice", pool);

  it("tells each number's state among the client's invoices, keeping the text's spelling of an unknown one", () => {
    expect(read("Arve nr A-1, A-3, A-4, A-5, A-6, A-7, A-9, 2026-11").map(r => [r.number, r.state, r.invoice?.id])).toEqual([
      ["A-1", "open", 1], ["A-3", "paid", 3], ["A-4", "voided", 4], ["A-5", "draft", 5], ["A-6", "partially_paid", 6],
      ["A-7", "several", undefined], ["A-9", "not_found", undefined], ["2026-11", "not_found", undefined],
    ]);
  });

  it("prints only a plain short token from the payment text", () => {
    const readings = readNamedNumbers(new Set(["x\u202e1"]), 5, "sale_invoice", pool);
    expect(describeNamedNumbers(readings)).toBe("(unprintable number) → no such invoice of this client (may be a date or other detail)");
  });

  it("splits only open EUR invoices that add up to the payment to the cent", () => {
    expect(exactSplitDistribution(read("Arve nr A-1, A-2"), 150, "EUR")).toEqual([
      { related_table: "sale_invoices", related_id: 1, amount: 100 }, { related_table: "sale_invoices", related_id: 2, amount: 50 },
    ]);
    // A voided invoice named too is left out of the split.
    expect(exactSplitDistribution(read("Arve nr A-1, A-2, A-4"), 150, "EUR")).toHaveLength(2);
    expect(exactSplitDistribution(read("Arve nr A-1, A-2"), 150.01, "EUR")).toBeUndefined();
    expect(exactSplitDistribution(read("Arve nr A-1, A-2"), 150, "USD")).toBeUndefined();
    for (const text of ["Arve nr A-1, A-3", "Arve nr A-1, A-5", "Arve nr A-1, A-6", "Arve nr A-1, A-7", "Arve nr A-1, A-9", "Arve nr A-1"]) {
      expect(exactSplitDistribution(read(text), 200, "EUR")).toBeUndefined();
    }
  });
});

describe("payment text review hardening (Neon round 3)", () => {
  const inv = (id: number, number: string, extra: Partial<NamedInvoicePoolEntry> = {}): NamedInvoicePoolEntry => ({
    type: "purchase_invoice", id, number, clients_id: 5, status: "CONFIRMED", payment_status: null, gross_price: 100, currency: "EUR", ...extra,
  });

  it("reads past a date to a later number, and does not take a non-month for a period", () => {
    expect([...invoiceNumbersNamedInText("Arve nr 127, 15.03.2026, 128")]).toEqual(["127", "128"]);
    expect([...invoiceNumbersNamedInText("Arve nr 2026/44, 2026/45")]).toEqual(["2026/44", "2026/45"].map(n => n.replace("/", "")));
    expect([...invoiceNumbersNamedInText("Arve nr 13/2026, 14/2026")]).toEqual(["132026", "142026"]);
    expect([...invoiceNumbersNamedInText("Arve nr 127, 150,00")]).toEqual(["127"]);
    expect([...invoiceNumbersNamedInText("Arve nr 127, 150,00 EUR, 128")]).toEqual(["127", "128"]);
  });

  it("counts a period- or amount-shaped entry that is a live invoice's number", () => {
    const named = invoiceNumbersNamedInText("Arve nr 2026/01, 2026/02");
    expect([...named]).toEqual(["202601"]);
    expect([...withLedgerNumbers(named, [inv(1, "2026/01"), inv(2, "2026/02")])]).toEqual(["202601", "202602"]);
    expect([...withLedgerNumbers(named, [inv(1, "2026/01"), inv(2, "2026/02", { status: "VOID" })])]).toEqual(["202601"]);
    // The text's spelling survives for display.
    const readings = readNamedNumbers(withLedgerNumbers(invoiceNumbersNamedInText("Arve nr 9, 2026/02"), [inv(2, "2026/02", { clients_id: 6 })]), 5, "purchase_invoice", []);
    expect(readings.map(r => r.number)).toEqual(["9", "2026/02"]);
  });

  it("drops a voided number only when the rest is the matched invoice's own number", () => {
    const pool = [inv(127, "127"), inv(126, "128", { status: "VOID" })];
    expect(countedNamedNumbers(invoiceNumbersNamedInText("Arve nr 127, 128"), 5, "purchase_invoice", pool, "127").size).toBe(1);
    expect(countedNamedNumbers(invoiceNumbersNamedInText("Arve nr 128"), 5, "purchase_invoice", pool, "127").size).toBe(0);
    expect(countedNamedNumbers(invoiceNumbersNamedInText("Arve nr 128, 999"), 5, "purchase_invoice", pool, "127").size).toBe(2);
  });

  it("reads null, empty and NOT_PAID as open and any other payment status as unclear; orders several hits by id", () => {
    const readings = readNamedNumbers(invoiceNumbersNamedInText("Arve nr 1, 2, 3, 4"), 5, "purchase_invoice",
      [inv(1, "1"), inv(2, "2", { payment_status: "" }), inv(3, "3", { payment_status: "NOT_PAID" }), inv(4, "4", { payment_status: "WEIRD" })]);
    expect(readings.map(r => r.state)).toEqual(["open", "open", "open", "unclear"]);
    const a = readNamedNumbers(new Set(["inv128"]), 5, "purchase_invoice", [inv(11, "inv 128"), inv(10, "INV-128")]);
    const b = readNamedNumbers(new Set(["inv128"]), 5, "purchase_invoice", [inv(10, "INV-128"), inv(11, "inv 128")]);
    expect(describeNamedNumbers(a)).toBe(describeNamedNumbers(b));
  });

  it("proposes no split for a negative, sub-cent, unstated-currency or base-mismatched payment, or an invoice without a currency", () => {
    const readings = readNamedNumbers(invoiceNumbersNamedInText("Arve nr 1, 2"), 5, "purchase_invoice", [inv(1, "1"), inv(2, "2", { gross_price: 50 })]);
    expect(exactSplitDistribution(readings, 150, "EUR")).toHaveLength(2);
    expect(exactSplitDistribution(readings, -150, "EUR")).toBeUndefined();
    expect(exactSplitDistribution(readings, 150.004, "EUR")).toBeUndefined();
    expect(splitPaymentOf({ amount: 150, base_amount: 150, clients_id: 5 }).currency).toBe("");
    expect(splitPaymentOf({ amount: 150, base_amount: 135, clients_id: 5, cl_currencies_id: "EUR" } as never).currency).toBe("");
    expect(splitPaymentOf({ amount: 150, base_amount: 150, clients_id: 5, cl_currencies_id: "eur" } as never).currency).toBe("EUR");
    const noCurrency = readNamedNumbers(invoiceNumbersNamedInText("Arve nr 1, 2"), 5, "purchase_invoice", [inv(1, "1", { currency: null }), inv(2, "2", { gross_price: 50 })]);
    expect(exactSplitDistribution(noCurrency, 150, "EUR")).toBeUndefined();
  });

  it("prints Estonian letters and single spaces in a number, never control or bidi characters", () => {
    const pool = [inv(1, "Ä-128"), inv(2, "Arve 129")];
    expect(describeNamedNumbers(readNamedNumbers(new Set(["ä128", "arve129"]), 5, "purchase_invoice", pool)))
      .toBe("Ä-128 → purchase_invoice #1, open, 100.00 EUR; Arve 129 → purchase_invoice #2, open, 100.00 EUR");
    expect(describeNamedNumbers(readNamedNumbers(new Set(["12\u202e8"]), 5, "purchase_invoice", [inv(3, "12\u202e8")])))
      .toBe("(unprintable number) → purchase_invoice #3, open, 100.00 EUR");
  });
});

describe("unknownNamedNumber (Astra D1)", () => {
  const entry = (id: number, number: string, clients_id = 77, status = "CONFIRMED"): NamedInvoicePoolEntry =>
    ({ type: "purchase_invoice", id, number, clients_id, status });
  const pool = [entry(1, "127")];
  const read = (text: string, own: string | null | undefined, invoices = pool) =>
    unknownNamedNumber(invoiceNumbersNamedInText(text), 77, "purchase_invoice", invoices, own);

  it("returns the one named number no invoice of the client carries", () => {
    expect(read("Arve nr 128", "127")).toBe("128");
    expect(read("Arve nr 128", "127", [...pool, entry(2, "128", 99)])).toBe("128");
  });

  it("leaves the own number, unlabelled text and several numbers alone", () => {
    expect(read("Arve nr 127", "127")).toBeUndefined();
    expect(read("Meening oktoober", "127")).toBeUndefined();
    expect(read("Arve nr 127, 128", "127")).toBeUndefined();
  });

  it("leaves a number an invoice of the client carries to the other checks", () => {
    expect(read("Arve nr 128", "127", [...pool, entry(2, "128", 77, "VOID")])).toBeUndefined();
    expect(read("Arve nr 128", "127", [...pool, entry(2, "128")])).toBeUndefined();
  });

  it("tolerates the own number written differently", () => {
    expect(read("Arve nr 128", "INV-2026-128")).toBeUndefined();
    expect(read("Arve nr 2026-128", "128")).toBeUndefined();
    expect(read("Arve nr 127", "I27")).toBeUndefined();
    expect(read("Arve INV-1023", "INV-1O23")).toBeUndefined();
  });

  it("matches an abbreviated number only at a non-digit boundary (Astra rr1 D1)", () => {
    expect(read("Arve nr 127", "2026-127")).toBeUndefined();
    expect(read("Arve nr 127", "INV127")).toBeUndefined();
    expect(read("Arve nr INV127", "127")).toBeUndefined();
    expect(read("Arve nr 1127", "127")).toBe("1127");
    expect(read("Arve nr 20261127", "2026-127")).toBe("20261127");
  });

  it("needs three characters for the suffix tolerance", () => {
    expect(read("Arve nr 28", "127")).toBe("28");
    expect(read("Arve nr 28", "1128")).toBe("28");
  });

  it("cannot tell a differing number without a real own number", () => {
    expect(read("Arve nr 128", "")).toBeUndefined();
    expect(read("Arve nr 128", null)).toBeUndefined();
    expect(read("Arve nr 128", "AUTO-20261130-1")).toBeUndefined();
  });

  it("ignores a date, period or amount and keeps a dashed year-month", () => {
    expect(read("Arve 11.2026", "127")).toBeUndefined();
    expect(read("Arve 30.11.2026", "127")).toBeUndefined();
    expect(read("Arve 240.00", "127")).toBeUndefined();
    expect(read("Arve 2026-11", "127")).toBe("2026-11");
  });

  it("ignores the payment's own structured reference copied into the text", () => {
    const named = invoiceNumbersNamedInText("Arve 202618");
    expect(unknownNamedNumber(named, 77, "purchase_invoice", pool, "127", "202618")).toBeUndefined();
    expect(unknownNamedNumber(named, 77, "purchase_invoice", pool, "127", "999999")).toBe("202618");
  });

  it("needs the client", () => {
    expect(unknownNamedNumber(invoiceNumbersNamedInText("Arve nr 128"), null, "purchase_invoice", pool, "127")).toBeUndefined();
  });

  it("reads an en-dash or spaced hyphen inside the number as one number (Astra full2 D)", () => {
    const dashed = [entry(1, "2026-127"), entry(2, "2026-128")];
    // A spaced dash joins only into a known number (Fable B1): the pool's, or the own number.
    const named = (text: string) => [...withLedgerNumbers(invoiceNumbersNamedInText(text), dashed)];
    for (const text of ["Arve nr 2026–127", "Arve nr 2026 - 127", "Arve nr 2026 – 127", "Arve nr 2026—127", "Arve nr 2026 -127", "Arve nr 2026- 127"]) {
      expect(named(text), text).toEqual(["2026127"]);
      expect(read(text, "2026-127", [entry(1, "2026-127")]), text).toBeUndefined();
      expect(read(text, "2026-127", []), text).toBeUndefined();
    }
    expect(named("Arve nr 2026 – 127, 2026 – 128")).toEqual(["2026127", "2026128"]);
    // A conflicting number written the same way still holds.
    expect(read("Arve nr 2026 – 128", "2026-127", [entry(1, "2026-127")])).toBe("2026-128");
    // A date or amount after a dash stays payment detail.
    expect([...invoiceNumbersNamedInText("Arve nr 127 - 15.03.2026")]).toEqual(["127"]);
    expect([...invoiceNumbersNamedInText("Arve nr 127 – 240,00 EUR")]).toEqual(["127"]);
  });

  it("keeps an amount with a currency after a dash as payment detail (Astra full2 verify D)", () => {
    for (const text of ["Arve nr 127 - 240 EUR", "Arve nr 127 - 240 eur", "Arve nr 127 - 240€", "Arve nr 127 – 240 USD", "Arve nr 127 - 15%"]) {
      expect([...invoiceNumbersNamedInText(text)], text).toEqual(["127"]);
      expect(read(text, "127"), text).toBeUndefined();
    }
    expect([...withLedgerNumbers(invoiceNumbersNamedInText("Arve nr 2026 - 127 240 EUR"), [entry(1, "2026-127")])]).toEqual(["2026127"]);
  });

  describe("a spaced dash joins only into a known invoice number (Fable B1)", () => {
    const sale = (id: number, number: string): NamedInvoicePoolEntry =>
      ({ type: "sale_invoice", id, number, clients_id: 9, status: "CONFIRMED", payment_status: null, gross_price: id === 1 ? 100 : 250, currency: "EUR" });
    const sales = [sale(1, "2026-127"), sale(2, "2026-128")];
    const own = { type: "sale_invoice" as const, id: 2, clients_id: 9, number: "2026-128" };
    const named = (text: string) => withLedgerNumbers(invoiceNumbersNamedInText(text), sales);

    it("keeps \"2026-127 - 2026-128\" from collapsing into one number: the payment names 127 and is held on 128", () => {
      for (const text of ["Arve 2026-127 - 2026-128", "Arve 2026-127 – 2026-128"]) {
        expect([...named(text)], text).toEqual(["2026127", "2026128"]);
        expect(otherNamedInvoice(named(text), own, sales)?.id, text).toBe(1);
      }
      const short = [{ ...sale(1, "127") }, { ...sale(2, "128") }];
      expect(otherNamedInvoice(withLedgerNumbers(invoiceNumbersNamedInText("Arve 127 - 128"), short), { ...own, number: "128" }, short)?.id).toBe(1);
    });

    it("counts both live invoices of \"A - B\" when the payment matches A, so it is held (Fable verify V1)", () => {
      const first = { type: "sale_invoice" as const, id: 1, clients_id: 9, number: "2026-127" };
      const short = [{ ...sale(1, "127") }, { ...sale(2, "128") }];
      for (const [text, pool, candidate] of [
        ["Arve 2026-127 - 2026-128", sales, first],
        ["Arve 2026-127 – 2026-128", sales, first],
        ["Arve 127 - 128", short, { ...first, number: "127" }],
        ["Arve 127 -128", short, { ...first, number: "127" }],
        ["Arve 127 – 128", short, { ...first, number: "127" }],
      ] as const) {
        const numbers = withLedgerNumbers(invoiceNumbersNamedInText(text), pool);
        expect(otherNamedInvoice(numbers, candidate, pool)?.id, text).toBe(2);
        expect(countedNamedNumbers(numbers, 9, "sale_invoice", pool, candidate.number).size, text).toBe(2);
      }
    });

    it("counts a promoted right-hand number only when the candidate's client has that invoice (Astra verify V1)", () => {
      const otherClientTwo = { ...sale(3, "2"), clients_id: 88 };
      const pool = [...sales, otherClientTwo];
      const numbers = withLedgerNumbers(invoiceNumbersNamedInText("Arve 2026-128 - 2 osamakse"), pool);
      expect(otherNamedInvoice(numbers, own, pool), "another client's invoice 2").toBeUndefined();
      expect(countedNamedNumbers(numbers, 9, "sale_invoice", pool, own.number).size).toBe(1);
      expect(unknownNamedNumber(numbers, 9, "sale_invoice", pool, own.number)).toBeUndefined();
      // Another kind of the same client is not this candidate's either.
      const purchaseTwo: NamedInvoicePoolEntry = { ...sale(4, "2"), type: "purchase_invoice" };
      expect(countedNamedNumbers(withLedgerNumbers(invoiceNumbersNamedInText("Arve 2026-128 - 2 osamakse"), [...sales, purchaseTwo]),
        9, "sale_invoice", [...sales, purchaseTwo], own.number).size).toBe(1);
      // The same client's invoice 2: both are named, and the payment is held.
      const ownClientTwo = [...sales, sale(5, "2")];
      const held = withLedgerNumbers(invoiceNumbersNamedInText("Arve 2026-128 - 2 osamakse"), ownClientTwo);
      expect(otherNamedInvoice(held, own, ownClientTwo)?.id).toBe(5);
      expect(countedNamedNumbers(held, 9, "sale_invoice", ownClientTwo, own.number).size).toBe(2);
    });

    it("reads the own number with payment detail after a spaced dash as the own number, never an unknown one", () => {
      for (const text of ["Arve 2026-128 - 2 osamakse", "Arve 2026-128 - 12 kuud", "Arve 2026-128 - 3 tk", "Arve 2026-128 - 2026",
        "Arve 2026-128 - 15-03-2026", "Arve 2026-128 - 2026-03-15", "Arve nr 2026-128 - 250"]) {
        const numbers = named(text);
        expect([...numbers], text).toEqual(["2026128"]);
        expect(otherNamedInvoice(numbers, own, sales), text).toBeUndefined();
        expect(countedNamedNumbers(numbers, 9, "sale_invoice", sales, own.number).size, text).toBe(1);
        expect(unknownNamedNumber(numbers, 9, "sale_invoice", sales, own.number), text).toBeUndefined();
      }
    });

    it("asks about the joined number when neither part is known, and keeps every join of a repeated left part", () => {
      expect(unknownNamedNumber(named("Arve 2026 – 129"), 9, "sale_invoice", sales, own.number)).toBe("2026-129");
      expect([...named("Arve 2026 – 128, 2026 – 127")]).toEqual(["2026128", "2026127"]);
      expect(otherNamedInvoice(named("Arve 2026 – 128, 2026 – 127"), own, sales)?.id).toBe(1);
    });

    it("lets an invoice match its own number written with a spaced dash", () => {
      const tx = { clients_id: 9, bank_account_name: null };
      expect(labelledNumberOnInvoice(invoiceNumbersNamedInText("Arve nr 2026 - 127"), tx, { number: "2026-127", clients_id: 9 })).toBe("2026-127");
      expect(labelledNumberOnInvoice(invoiceNumbersNamedInText("Arve nr 2026 - 127"), tx, { number: "2026-128", clients_id: 9 })).toBeUndefined();
    });
  });
});
