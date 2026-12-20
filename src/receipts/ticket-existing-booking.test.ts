import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import type { Journal, PurchaseInvoice, Transaction } from "../types/api.js";
import { findTicketExistingBooking, ticketAdviceListsMatches, ticketBookingAdvice } from "./ticket-existing-booking.js";

vi.mock("../bank-posting-duplicate-guard.js", () => ({ checkIntakeCashDuplicates: vi.fn() }));
const mockedCash = vi.mocked(checkIntakeCashDuplicates);

const SUPPLIER = { id: 7, name: "AS Näidis Buss Eesti" };
const TEXT = "Pileti nr 2603200001\nOstukorvi nr: 2603209999\nKokku 124,00 EUR";
const ASK = "Ask the owner who paid this ticket.";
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

function expectComparison(found: Awaited<ReturnType<typeof findTicketExistingBooking>>) {
  expect(found.candidates.length).toBeGreaterThan(0);
  for (const candidate of found.candidates) {
    expect(candidate).not.toHaveProperty("verified");
    expect(candidate.reasons.length).toBeGreaterThan(0);
  }
  const advice = ticketBookingAdvice(found, ASK);
  expect(advice).toContain("Possible match");
  expect(advice).toContain("Compare");
  expect(advice).not.toMatch(/booked already|already booked|do not book|attach|skip/i);
  expect(advice.endsWith(ASK)).toBe(true);
}

describe("findTicketExistingBooking: candidates for comparison", () => {
  it("lists journal, registration, purchase and bank leads by kind and id", async () => {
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
    expectComparison(found);
    expect(found.candidates.map(c => c.id)).toEqual([52, 53, 901, 903]);
    expect(found.candidates.find(candidate => candidate.id === 52)?.reasons.join(" ")).toContain("another client (client 8)");
    expect(found.candidates.find(candidate => candidate.id === 903)?.reasons.join(" ")).toContain("client 9");
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible matches, not proven to be this ticket: purchase invoice 52");
    expect(advice).toContain("journal 901 (a number printed on this ticket appears in its title");
    expect(advice).not.toContain("Do not book it again");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("weak candidates only: listed for comparison, the booking advice stays and no attach advice for them", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(903, 124.01, "Näidis Buss")] });
    const found = await find([{ id: 903, title: "Näidis Buss", clients_id: 9 }] as Journal[]);
    expectComparison(found);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: journal 903 (a bank payment of 124.01 on 2026-03-20");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toContain("attach this file to it if it has none");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  // Astra round 2 M1 (reversed): the same supplier, amount and date without the ticket's number is only a possible match.
  it("the same supplier's exact amount within the window and with the supplier's client is only a possible match", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(904, 124, "Pilet")] });
    const found = await find([{ id: 904, title: "Pilet", clients_id: 7, operation_type: "TRANSACTION" }] as Journal[]);
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("journal 904 (a bank payment of 124.00 on 2026-03-20");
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
    expectComparison(found);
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
    expectComparison(found);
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
    expectComparison(found);
    expect(found.candidates[0]?.reasons.join(" ")).toContain("a number printed on this ticket appears in its document number");
  });

  it("a purchase invoice of the supplier reusing the number with another amount and year is a possible match", async () => {
    const old = { id: 54, clients_id: 7, number: "1234", gross_price: 42, create_date: "2025-03-20", cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;
    const found = await findTicketExistingBooking(api([{ id: 954, document_number: "1234", operation_type: "PURCHASE_INVOICE", operations_id: 54, clients_id: 7 }] as Journal[]), {
      supplier: SUPPLIER, invoiceNumber: "1234", rawText: "Pilet nr 1234\nVäljumine 18:00", gross: 14.4, currency: "EUR", date: "2026-03-20",
      purchaseInvoices: [old],
    });
    expectComparison(found);
    expect(found.candidates.map(candidate => candidate.id)).toEqual([54]);
    expect(found.candidates[0]!.reasons.join(" ")).toContain("gross 42.00");
  });

  // ROOTCAUSE step 6: the whole basket on the supplier's dated entry is not enough without its currency and amount.
  it("the supplier's journal carrying the whole basket number on its date, with no readable currency or amount, is a possible match", async () => {
    const found = await find([{ id: 907, title: "Pilet 2603209999", clients_id: 7, operation_type: "ENTRY", effective_date: "2026-03-20" }] as Journal[]);
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("journal 907 (a number printed on this ticket appears in its title");
  });

  it("the same journal with its currency and a readable exact amount remains a candidate", async () => {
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
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("journal 907 (a number printed on this ticket appears in its title");
  });

  it("the supplier's purchase invoice with the same number, date and amount remains a candidate", async () => {
    const same = { id: 55, clients_id: 7, number: "2603200001", gross_price: 124, create_date: "2026-03-20", cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;
    const found = await find([], [same]);
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("purchase invoice 55 (same supplier and number");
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
    expectComparison(found);
    expect(found.candidates[0]!.reasons.join(" ")).toContain("dated 2025-03-20");
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("a same-day supplier journal numbered 123456-001 is not the booking of ticket 123456", async () => {
    const journals = [{ id: 955, document_number: "123456-001", title: "Pilet", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expectComparison(found);
    expect(found.candidates.map(candidate => candidate.reasons.join(" ")).join(" ")).toContain("a number printed on this ticket appears in its document number");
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
    expectComparison(found);
    const reasons = found.candidates[0]!.reasons.join(" ");
    expect(reasons).toContain("a bank payment of 14.41");
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("the same journal with a 14.40 leg on the ticket's date remains a candidate", async () => {
    const legs = [
      { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 14.4, base_amount: 14.4 },
      { accounts_id: 5230, type: "D", amount: 14.4, base_amount: 14.4 },
    ];
    const journals = [{ id: 957, title: "Näidis Buss 123456", operation_type: "TRANSACTION", clients_id: 7, effective_date: "2026-03-20",
      cl_currencies_id: "EUR", postings: legs }] as Journal[];
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(957, 14.4, "Näidis Buss 123456")] });
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expectComparison(found);
  });
});

describe("findTicketExistingBooking: reference leads", () => {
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
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("Do not book it again");
  });

  it("a whole basket on the supplier's entry whose amount cannot be read is a named possible match", async () => {
    const journals = [{ id: 958, title: "Näidis Buss pilet 123456", operation_type: "ENTRY", clients_id: 7, effective_date: "2026-03-20" }] as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals, []), { ...TICKET, purchaseInvoices: [] });
    expectComparison(found);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: journal 958");
    expect(advice).toContain("a number printed on this ticket appears in its title");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("the full Lux-style control (basket in the title, supplier, purchase kind, date, EUR, exact postings) remains a candidate", async () => {
    const journals = [{ id: 959, title: "Näidis Buss pilet 261201241979", operation_type: "TRANSACTION", clients_id: 7,
      effective_date: "2026-12-01", cl_currencies_id: "EUR", postings: legs(14.4) }] as unknown as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), {
      supplier: SUPPLIER, invoiceNumber: "261201000001", rawText: "Pileti nr 261201000001\nOstukorvi nr: 261201241979\nKokku 14,40 EUR",
      gross: 14.4, currency: "EUR", date: "2026-12-01", purchaseInvoices: [],
    });
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("journal 959 (a number printed on this ticket appears in its title");
  });

  it("two entries that each fit completely are competing targets: compared, never 'already booked'", async () => {
    const entry = (id: number) => ({ id, title: "Näidis Buss pilet 123456", operation_type: "ENTRY", clients_id: 7,
      effective_date: "2026-03-20", cl_currencies_id: "EUR", postings: legs(14.4) });
    const journals = [entry(960), entry(961)] as unknown as Journal[];
    const found = await findTicketExistingBooking(withPostings(journals), { ...TICKET, purchaseInvoices: [] });
    expectComparison(found);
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

describe("round 6: no reference or posting can declare a ticket booked", () => {
  const ticket = { supplier: SUPPLIER, invoiceNumber: "123456", rawText: "Pileti nr 123456\nOstukorvi nr 898989",
    gross: 14.4, currency: "EUR", date: "2026-03-20" };
  const entry = { id: 954, clients_id: 7, effective_date: ticket.date, cl_currencies_id: "EUR",
    title: "Näidis Buss Pileti nr 777777 Ostukorvi nr 898989" };
  const purchase = { id: 54, clients_id: 7, number: "777777", gross_price: 14.4, create_date: ticket.date,
    cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;

  it("M1: a shared basket on the registration of another ticket only suggests comparison with its purchase", async () => {
    const journals = [{ ...entry, operation_type: "PURCHASE_INVOICE", operations_id: 54 }] as Journal[];
    const found = await findTicketExistingBooking(api(journals), { ...ticket, purchaseInvoices: [purchase] });
    expectComparison(found);
    expect(found.candidates.map(c => c.id)).toEqual([54]);
    expect(ticketBookingAdvice(found, ASK)).toContain("purchase invoice 54");
    expect(ticketBookingAdvice(found, ASK)).toContain("appears in its booking");
  });

  it("M1: missing currency and a second invoice with the same number leave both for comparison", async () => {
    const journals = [{ ...entry, document_number: "123456", operation_type: "PURCHASE_INVOICE", operations_id: 54 }] as Journal[];
    const same = { ...purchase, number: ticket.invoiceNumber, cl_currencies_id: "" };
    const found = await findTicketExistingBooking(api(journals), { ...ticket, purchaseInvoices: [
      same, { ...same, id: 55, create_date: "2026-03-16", cl_currencies_id: "EUR" },
    ] });
    expectComparison(found);
    expect(found.candidates.map(c => c.id)).toEqual([54, 55]);
  });

  it("M1: another series suffix with the same basket remains a lead", async () => {
    const journals = [{ ...entry, document_number: "260320-001", title: "Näidis Buss Ostukorvi nr 898989", operation_type: "ENTRY" }] as Journal[];
    const found = await findTicketExistingBooking(api(journals), {
      ...ticket, invoiceNumber: "260320-002", rawText: "Pileti nr 260320-002\nOstukorvi nr 898989", purchaseInvoices: [],
    });
    expectComparison(found);
  });

  it("a missing gross still allows a number search when there is no registration", async () => {
    const { gross: _gross, ...partial } = ticket;
    const found = await findTicketExistingBooking(api([]), {
      ...partial, purchaseInvoices: [{ ...purchase, number: ticket.invoiceNumber }],
    });
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK)).toContain("purchase invoice 54 (same number");
  });

  it("M3: a cut booking number from a comma continuation can only surface a candidate", async () => {
    const journals = [{ ...entry, title: "Näidis Buss", document_number: "123456", operation_type: "ENTRY" }] as Journal[];
    const found = await findTicketExistingBooking(api(journals), {
      ...ticket, rawText: "Pileti nr 123456,01", purchaseInvoices: [],
    });
    expectComparison(found);
  });

  it.each(["D", "C"])("M2: matching reference with a bank %s leg is only a comparison lead", async type => {
    const journals = [{ ...entry, title: "Näidis Buss Pilet 123456" + (type === "D" ? " tagasimakse" : ""), operation_type: "TRANSACTION",
      postings: [{ accounts_id: 1020, accounts_dimensions_id: 100, type, amount: 14.4, base_amount: 14.4 },
        { accounts_id: 5230, type: type === "C" ? "D" : "C", amount: 14.4, base_amount: 14.4 }] }] as unknown as Journal[];
    const made = api(journals);
    made.journals.listAllWithPostings.mockResolvedValue(journals);
    if (type === "C") mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(954, 14.4, "Näidis Buss")] });
    const found = await findTicketExistingBooking(made, { ...ticket, purchaseInvoices: [] });
    expectComparison(found);
    expect(ticketBookingAdvice(found, ASK).includes("bank payment of")).toBe(type === "C");
  });

  it("the short document number does not obscure a basket hit in the title", async () => {
    const journals = [{ ...entry, title: "Näidis Buss Ostukorvi nr 898989", document_number: "1234", operation_type: "ENTRY" }] as Journal[];
    const found = await findTicketExistingBooking(api(journals), {
      ...ticket, invoiceNumber: "1234", rawText: "Pileti nr 1234\nOstukorvi nr 898989", purchaseInvoices: [],
    });
    expectComparison(found);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("title");
    expect(advice).not.toContain("too short");
  });
});

describe("live dry run 2026-12-20 F3/F5: plain reasons, a bank entry paying a listed invoice is folded into it", () => {
  const ticket = { supplier: SUPPLIER, invoiceNumber: "2603200001", rawText: TEXT, gross: 124, currency: "EUR", date: "2026-03-20" };
  const invoice = { id: 54, clients_id: 7, number: "2603200001", gross_price: 124, create_date: "2026-03-20",
    cl_currencies_id: "EUR", status: "CONFIRMED" } as PurchaseInvoice;
  const registration = { id: 954, document_number: "2603200001", title: "Näidis Buss 2603200001", operation_type: "PURCHASE_INVOICE",
    operations_id: 54, clients_id: 7 } as Journal;
  const bank = { id: 960, title: "Näidis Buss", clients_id: 7, operation_type: "TRANSACTION", operations_id: 77 } as Journal;
  const withTransactions = (get: (id: number) => Promise<unknown>) =>
    ({ ...api([registration, bank]), transactions: { get: vi.fn(get as (id: number) => Promise<Transaction>) } });
  const paying = { ...suspect(960, 124, "Näidis Buss"), operations_id: 77 };

  it("names the invoice in plain words, never a registration journal or a search hit", async () => {
    const found = await findTicketExistingBooking(api([registration]), { ...ticket, purchaseInvoices: [invoice] });
    const advice = ticketBookingAdvice(found, ASK);
    expect(found.candidates.map(c => `${c.kind}:${c.id}`)).toEqual(["purchase_invoice:54"]);
    expect(advice).toContain("purchase invoice 54 (a number printed on this ticket appears in its booking; same supplier and number");
    expect(advice).not.toMatch(/registration journal|search hit|954/);
  });

  it("a bank entry whose bank row pays the listed invoice is folded in as 'paid by bank entry J'", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [paying] });
    const made = withTransactions(async () => ({ id: 77, items: [{ accounts_id: 1, relation_table: "purchase_invoices", relation_id: 54 }] }));
    const found = await findTicketExistingBooking(made, { ...ticket, purchaseInvoices: [invoice] });
    expect(found.candidates.map(c => `${c.kind}:${c.id}`)).toEqual(["purchase_invoice:54"]);
    expect(ticketBookingAdvice(found, ASK)).toContain("paid by bank entry 960");
    expect(ticketBookingAdvice(found, ASK)).toContain("Possible match, not proven to be this ticket: purchase invoice 54");
    expect(made.transactions.get).toHaveBeenCalledWith(77);
  });

  it.each([
    ["pays another invoice", async () => ({ id: 77, items: [{ accounts_id: 1, relation_table: "purchase_invoices", relation_id: 99 }] })],
    ["cannot be read", async () => { throw new Error("boom"); }],
    ["books to an account", async () => ({ id: 77, items: [{ accounts_id: 1, relation_table: "accounts", relation_id: 54 }] })],
    ["has no distribution", async () => ({ id: 77, items: [] })],
    // Astra REVIEW8 M2: a split payment keeps the bank entry visible.
    ["pays the listed invoice and an expense", async () => ({ id: 77, items: [
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 54, amount: 40 },
      { accounts_id: 5230, relation_table: "accounts", relation_id: 5230, amount: 84 },
    ] })],
    ["pays the listed invoice and a second, unlisted invoice", async () => ({ id: 77, items: [
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 54, amount: 40 },
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 99, amount: 84 },
    ] })],
    ["pays the listed invoice and an item of unknown allocation", async () => ({ id: 77, items: [
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 54, amount: 40 },
      { accounts_id: 1, amount: 84 },
    ] })],
  ])("a bank entry whose bank row %s stays its own possible match", async (_label, get) => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [paying] });
    const found = await findTicketExistingBooking(withTransactions(get), { ...ticket, purchaseInvoices: [invoice] });
    expect(found.candidates.map(c => `${c.kind}:${c.id}`)).toEqual(["purchase_invoice:54", "journal:960"]);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("paid by bank entry");
  });

  it("a bank entry paying two listed invoices stays its own possible match (Astra REVIEW8 M2)", async () => {
    const second = { ...invoice, id: 55, number: "2603200002" } as PurchaseInvoice;
    const secondRegistration = { ...registration, id: 955, document_number: "2603200002", title: "Näidis Buss 2603200001", operations_id: 55 } as Journal;
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [paying] });
    const made = { ...api([registration, secondRegistration, bank]), transactions: { get: vi.fn(async () => ({ id: 77, items: [
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 54, amount: 62 },
      { accounts_id: 1, relation_table: "purchase_invoices", relation_id: 55, amount: 62 },
    ] }) as unknown as Promise<Transaction>) } };
    const found = await findTicketExistingBooking(made, { ...ticket, purchaseInvoices: [invoice, second] });
    expect(found.candidates.map(c => `${c.kind}:${c.id}`)).toEqual(["purchase_invoice:54", "purchase_invoice:55", "journal:960"]);
    expect(ticketBookingAdvice(found, ASK)).not.toContain("paid by bank entry");
  });

  it("the advice says it lists matches only when it does", async () => {
    const none = await findTicketExistingBooking(api([]), { ...ticket, purchaseInvoices: [] });
    expect(ticketAdviceListsMatches(ticketBookingAdvice(none, ASK))).toBe(false);
    const some = await findTicketExistingBooking(api([registration]), { ...ticket, purchaseInvoices: [invoice] });
    expect(ticketAdviceListsMatches(ticketBookingAdvice(some, ASK))).toBe(true);
  });
});
