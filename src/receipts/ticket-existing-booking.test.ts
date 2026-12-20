import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import type { Journal, PurchaseInvoice } from "../types/api.js";
import { findTicketExistingBooking, hasTicketExistingBooking, ticketBookingAdvice } from "./ticket-existing-booking.js";

vi.mock("../bank-posting-duplicate-guard.js", () => ({ checkIntakeCashDuplicates: vi.fn() }));
const mockedCash = vi.mocked(checkIntakeCashDuplicates);

const SUPPLIER = { id: 7, name: "AS Näidis Buss Eesti" };
const TEXT = "Pileti nr 2603200001\nOstukorvi nr: 2603209999\nKokku 124,00 EUR";
const ASK = "Nothing was created: book it if the company paid it.";
const suspect = (journal_id: number, amount: number | null, journal_title: string) => ({
  journal_id, journal_title, document_number: null, operation_type: "TRANSACTION", date: "2026-03-20", amount, type: "C" as const,
  dimension_id: 1, day_distance: 0,
});

function api(journals: Journal[] | Error) {
  const listAll = journals instanceof Error ? vi.fn().mockRejectedValue(journals) : vi.fn().mockResolvedValue(journals);
  return {
    journals: { listAll, listAllWithPostings: vi.fn() },
    readonly: { getBankAccounts: vi.fn(), getAccountDimensions: vi.fn() },
  };
}
const find = (journals: Journal[] | Error, purchaseInvoices: PurchaseInvoice[] = []) => findTicketExistingBooking(api(journals), {
  supplier: SUPPLIER, invoiceNumber: "2603200001", rawText: TEXT, gross: 124, currency: "EUR", date: "2026-03-20", purchaseInvoices,
});

beforeEach(() => {
  mockedCash.mockReset();
  mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [] });
});

// Astra 2026-12-20 MAJOR 6: only a verified identity says "already booked"; weaker candidates are listed for comparison.
describe("findTicketExistingBooking: verified identity versus possible matches", () => {
  it("names the basket journal as booked and lists another supplier's invoice, a near-amount invoice and a conflicting journal as possible", async () => {
    const journals = [
      { id: 901, title: "Näidis Buss pilet 2603209999", clients_id: null, effective_date: "2026-03-20" },
      { id: 952, title: "Muu OÜ 2603209999", operation_type: "PURCHASE_INVOICE", operations_id: 52, clients_id: 8 },
      { id: 903, title: "Näidis Buss", clients_id: 9 },
    ] as Journal[];
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(903, 124.01, "Näidis Buss")] });
    const invoices = [
      { id: 52, clients_id: 8, number: "M-1", gross_price: 500, create_date: "2026-03-18", cl_currencies_id: "EUR", status: "CONFIRMED" },
      { id: 53, clients_id: 7, number: "2603260009", gross_price: 124.01, create_date: "2026-03-26", cl_currencies_id: "EUR", status: "PROJECT" },
    ] as PurchaseInvoice[];
    const found = await find(journals, invoices);
    // ROOTCAUSE step 6: journal 901 carries the basket but its kind, currency and amount cannot be read, so it is a
    // named possible match, no longer "already booked".
    const verified = found.candidates.filter(candidate => candidate.verified).map(candidate => `${candidate.kind}:${candidate.id}`);
    expect(verified).toEqual([]);
    expect(found.candidates.find(candidate => candidate.id === 52)?.reasons.join(" ")).toContain("another client (client 8)");
    expect(found.candidates.find(candidate => candidate.id === 903)?.reasons.join(" ")).toContain("client 9");
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible matches, not proven to be this ticket: purchase invoice 52");
    expect(advice).toContain("journal 901 (carries its ticket or basket number; its kind of entry could not be read; its currency could not be read; its amount could not be read)");
    expect(advice).not.toContain("Do not book it again");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("weak candidates only: listed for comparison, the booking advice stays and no attach advice for them", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(903, 124.01, "Näidis Buss")] });
    const found = await find([{ id: 903, title: "Näidis Buss", clients_id: 9 }] as Journal[]);
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: journal 903 (a bank payment of 124.01 on 2026-03-20; not exactly 124.00; its client is another party (client 9); no ticket or basket number ties it to this ticket)");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toContain("attach this file to it if it has none");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  // Astra round 2 M1 (reversed): the same supplier, amount and date without the ticket's number is only a possible match.
  it("the same supplier's exact amount within the window and with the supplier's client is only a possible match", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(904, 124, "Pilet")] });
    const found = await find([{ id: 904, title: "Pilet", clients_id: 7, operation_type: "TRANSACTION" }] as Journal[]);
    expect(found.candidates).toEqual([{ kind: "journal", id: 904, verified: false,
      reasons: ["a bank payment of 124.00 on 2026-03-20; no ticket or basket number ties it to this ticket"] }]);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });
});

// Astra round 2 M1: two same-price tickets of one supplier a few days apart; the second is never told to skip.
describe("findTicketExistingBooking: two 14.40 tickets of one week", () => {
  const SECOND = { supplier: SUPPLIER, invoiceNumber: "2603200001", rawText: "Pileti nr 2603200001\nKokku 14,40 EUR", gross: 14.4,
    currency: "EUR", date: "2026-03-20" };

  it("the first ticket's purchase invoice (another number) is a possible match, not 'already booked'", async () => {
    const first = { id: 53, clients_id: 7, number: "2603160001", gross_price: 14.4, create_date: "2026-03-16", cl_currencies_id: "EUR",
      status: "CONFIRMED" } as PurchaseInvoice;
    const found = await findTicketExistingBooking(api([]), { ...SECOND, purchaseInvoices: [first] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: purchase invoice 53");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toContain("attach this file to it if it has none");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("the first ticket's bank journal of the same amount is a possible match, not 'already booked'", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7,
      suspects: [{ ...suspect(903, 14.4, "Näidis Buss"), date: "2026-03-16", day_distance: 4 }] });
    const found = await findTicketExistingBooking(api([{ id: 903, title: "Näidis Buss", clients_id: 7, operation_type: "TRANSACTION" }] as Journal[]),
      { ...SECOND, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });
});

// Astra round 2 M2: a fragment, a short number, an unrelated entry or a conflicting amount stays a possible match.
describe("findTicketExistingBooking: weak or contradicted reference hits", () => {
  it("a journal for 260320-001 is not the booking of ticket 260320-002", async () => {
    const found = await findTicketExistingBooking(api([{ id: 905, title: "Näidis Buss pilet 260320-001", clients_id: 7, operation_type: "ENTRY" }] as Journal[]), {
      supplier: SUPPLIER, invoiceNumber: "260320-002", rawText: "Pileti nr 260320-002\nKokku 14,40 EUR", gross: 14.4, currency: "EUR",
      date: "2026-03-20", purchaseInvoices: [],
    });
    expect(found.candidates).toEqual([]);
  });

  it("a sales journal with a short number equal to the ticket's is a possible match, with no supplier to compare", async () => {
    const found = await findTicketExistingBooking(api([{ id: 906, document_number: "1234", title: "Müügiarve", clients_id: 3, operation_type: "SALE_INVOICE" }] as Journal[]), {
      invoiceNumber: "1234", rawText: "Pilet nr 1234\nVäljumine 18:00", purchaseInvoices: [],
    });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(found.candidates[0]?.reasons.join(" ")).toContain("the number 1234, too short to identify one ticket");
  });

  it("a purchase invoice of the supplier reusing the number with another amount and year is a possible match", async () => {
    const old = { id: 54, clients_id: 7, number: "1234", gross_price: 42, create_date: "2025-03-20", cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;
    const found = await findTicketExistingBooking(api([{ id: 954, document_number: "1234", operation_type: "PURCHASE_INVOICE", operations_id: 54, clients_id: 7 }] as Journal[]), {
      supplier: SUPPLIER, invoiceNumber: "1234", rawText: "Pilet nr 1234\nVäljumine 18:00", gross: 14.4, currency: "EUR", date: "2026-03-20",
      purchaseInvoices: [old],
    });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(found.candidates.map(candidate => candidate.id)).toEqual([54]);
    expect(found.candidates[0]!.reasons.join(" ")).toContain("its gross is 42.00, not 14.40");
  });

  // ROOTCAUSE step 6: the whole basket on the supplier's dated entry is not enough without its currency and amount.
  it("the supplier's journal carrying the whole basket number on its date, with no readable currency or amount, is a possible match", async () => {
    const found = await find([{ id: 907, title: "Pilet 2603209999", clients_id: 7, operation_type: "ENTRY", effective_date: "2026-03-20" }] as Journal[]);
    expect(found.candidates).toEqual([{ kind: "journal", id: 907, verified: false,
      reasons: ["carries its ticket or basket number; its currency could not be read; its amount could not be read"] }]);
  });

  it("the same journal with its currency and a readable exact amount is the booking", async () => {
    const legs = [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 124, base_amount: 124 },
      { accounts_id: 5230, type: "D", amount: 124, base_amount: 124 },
    ];
    const journals = [{ id: 907, title: "Pilet 2603209999", clients_id: 7, operation_type: "ENTRY", effective_date: "2026-03-20",
      cl_currencies_id: "EUR", postings: legs }] as unknown as Journal[];
    const made = api(journals);
    made.journals.listAllWithPostings.mockResolvedValue(journals);
    const found = await findTicketExistingBooking(made, {
      supplier: SUPPLIER, invoiceNumber: "2603200001", rawText: TEXT, gross: 124, currency: "EUR", date: "2026-03-20", purchaseInvoices: [],
    });
    expect(found.candidates).toEqual([{ kind: "journal", id: 907, verified: true, reasons: ["carries its ticket or basket number"] }]);
  });

  it("the supplier's purchase invoice with the same number, date and amount is the booking", async () => {
    const same = { id: 55, clients_id: 7, number: "2603200001", gross_price: 124, create_date: "2026-03-20", cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;
    const found = await find([], [same]);
    expect(found.candidates).toEqual([{ kind: "purchase_invoice", id: 55, verified: true, reasons: ["same supplier, number, date and amount"] }]);
  });
});

// Astra 2026-12-20 MAJOR 7: a check that could not run is named, never read as "no match".
describe("findTicketExistingBooking: unavailable checks", () => {
  it("an unreadable journal list and cash scan are reported", async () => {
    mockedCash.mockResolvedValue({ scan_available: false, window_days: 7, suspects: [] });
    const found = await find(new Error("timeout"));
    expect(found.unavailable).toEqual(["the journals carrying its ticket or basket number", "the bank payments booked near its date"]);
    expect(ticketBookingAdvice(found, ASK)).toContain("Not checked: the journals carrying its ticket or basket number and the bank payments booked near its date could not be read");
  });
});

// Astra round 3 M2: "already booked" needs the whole number on the entry and no conflicting date, amount or currency
// from any check; a conflict found later vetoes an earlier match.
describe("findTicketExistingBooking: a whole number with a conflict is only a possible match", () => {
  const TICKET = { supplier: SUPPLIER, invoiceNumber: "123456", rawText: "Pileti nr 123456\nKokku 14,40 EUR", gross: 14.4,
    currency: "EUR", date: "2026-03-20" };
  const withPostings = (journals: Journal[]) => {
    const made = api(journals);
    made.journals.listAllWithPostings.mockResolvedValue(journals);
    return made;
  };

  it("last year's invoice of the same supplier, number and fare, with its registration journal, is not 'already booked'", async () => {
    const invoice = { id: 54, clients_id: 7, number: "123456", gross_price: 14.4, create_date: "2025-03-20", cl_currencies_id: "EUR",
      status: "CONFIRMED" } as PurchaseInvoice;
    const journals = [{ id: 954, document_number: "123456", operation_type: "PURCHASE_INVOICE", operations_id: 54, clients_id: 7,
      effective_date: "2025-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [invoice] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(found.candidates[0]!.reasons.join(" ")).toContain("it is dated 2025-03-20, not near 2026-03-20");
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("a same-day supplier journal numbered 123456-001 is not the booking of ticket 123456", async () => {
    const journals = [{ id: 955, document_number: "123456-001", title: "Pilet", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(found.candidates.map(candidate => candidate.reasons.join(" ")).join(" ")).toContain("a number only partly equal to 123456");
  });

  it("a supplier transaction journal naming 123456 with a 14.41 bank leg is not 'already booked' for a 14.40 ticket", async () => {
    const legs = [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 14.41, base_amount: 14.41 },
      { accounts_id: 5230, type: "D", amount: 14.41, base_amount: 14.41 },
    ];
    const journals = [{ id: 956, title: "Näidis Buss 123456", operation_type: "TRANSACTION", clients_id: 7, effective_date: "2026-03-20",
      cl_currencies_id: "EUR", postings: legs }] as Journal[];
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(956, 14.41, "Näidis Buss 123456")] });
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    const reasons = found.candidates[0]!.reasons.join(" ");
    expect(reasons).toContain("it books 14.41, not 14.40");
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("the same journal with a 14.40 leg on the ticket's date is the booking", async () => {
    const legs = [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 14.4, base_amount: 14.4 },
      { accounts_id: 5230, type: "D", amount: 14.4, base_amount: 14.4 },
    ];
    const journals = [{ id: 957, title: "Näidis Buss 123456", operation_type: "TRANSACTION", clients_id: 7, effective_date: "2026-03-20",
      cl_currencies_id: "EUR", postings: legs }] as Journal[];
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(957, 14.4, "Näidis Buss 123456")] });
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(true);
  });
});

// Astra ROOTCAUSE residual M2 and plan step 6: booking identity is decided once per entry, on its complete fields.
describe("findTicketExistingBooking: one decision per entry on complete fields (ROOTCAUSE)", () => {
  const TICKET = { supplier: SUPPLIER, invoiceNumber: "123456", rawText: "Pileti nr 123456\nKokku 14,40 EUR", gross: 14.4,
    currency: "EUR", date: "2026-03-20" };
  const legs = (amount: number) => [
    { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount, base_amount: amount },
    { accounts_id: 5230, type: "D", amount, base_amount: amount },
  ];
  const withPostings = (journals: Journal[], postings: Journal[] = journals) => {
    const made = api(journals);
    made.journals.listAllWithPostings.mockResolvedValue(postings);
    return made;
  };

  it.each(["123456\u2011001", "123456.001", "123456\u2013001"])("a same-day supplier entry numbered %s is not the booking of ticket 123456", async documentNumber => {
    const journals = [{ id: 955, document_number: documentNumber, title: "Pilet", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs(14.4) }] as unknown as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("a whole basket on the supplier's entry whose amount cannot be read is a named possible match", async () => {
    const journals = [{ id: 958, title: "Näidis Buss pilet 123456", operation_type: "ENTRY", clients_id: 7, effective_date: "2026-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals, []), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: journal 958");
    expect(advice).toContain("its amount could not be read");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("the full Lux-style control (basket in the title, supplier, purchase kind, date, EUR, exact postings) is the booking", async () => {
    const journals = [{ id: 959, title: "Näidis Buss pilet 261201241979", operation_type: "TRANSACTION", clients_id: 7,
      effective_date: "2026-12-01", cl_currencies_id: "EUR", postings: legs(14.4) }] as unknown as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), {
      supplier: SUPPLIER, invoiceNumber: "261201000001", rawText: "Pileti nr 261201000001\nOstukorvi nr: 261201241979\nKokku 14,40 EUR",
      gross: 14.4, currency: "EUR", date: "2026-12-01", purchaseInvoices: [],
    });
    expect(found.candidates.filter(candidate => candidate.verified).map(candidate => candidate.id)).toEqual([959]);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("This ticket appears to be booked already: journal 959");
    expect(advice).toContain("Do not book it again");
    expect(advice).not.toContain(ASK);
  });

  it("two entries that each fit completely are competing targets: compared, never 'already booked'", async () => {
    const entry = (id: number) => ({ id, title: "Näidis Buss pilet 123456", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs(14.4) });
    const journals = [entry(960), entry(961)] as unknown as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("journal 960");
    expect(advice).toContain("journal 961");
    expect(advice).not.toContain("Do not book it again");
  });

  it("a possible match is never given an instruction to attach the file", async () => {
    const journals = [{ id: 958, title: "Näidis Buss pilet 123456", operation_type: "ENTRY", clients_id: 7, effective_date: "2026-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals, []), { ...TICKET, purchaseInvoices: [] });
    expect(ticketBookingAdvice(found, ASK)).not.toMatch(/attach/i);
  });
});
