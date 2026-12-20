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
    const verified = found.candidates.filter(candidate => candidate.verified).map(candidate => `${candidate.kind}:${candidate.id}`);
    expect(verified).toEqual(["journal:901"]);
    expect(found.candidates.find(candidate => candidate.id === 52)?.reasons.join(" ")).toContain("another client (client 8)");
    expect(found.candidates.find(candidate => candidate.id === 903)?.reasons.join(" ")).toContain("client 9");
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("This ticket appears to be booked already: journal 901 (carries its ticket or basket number)");
    expect(advice).toContain("Possible matches, not proven to be this ticket: purchase invoice 52");
    expect(advice).not.toContain(ASK);
  });

  it("weak candidates only: listed for comparison, the booking advice stays and no attach advice for them", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(903, 124.01, "Näidis Buss")] });
    const found = await find([{ id: 903, title: "Näidis Buss", clients_id: 9 }] as Journal[]);
    expect(hasTicketExistingBooking(found)).toBe(false);
    const advice = ticketBookingAdvice(found, ASK);
    expect(advice).toContain("Possible match, not proven to be this ticket: journal 903 (a bank payment of 124.01 on 2026-03-20; not exactly 124.00; its client is another party (client 9))");
    expect(advice).not.toContain("Do not book it again");
    expect(advice).not.toContain("attach this file to it if it has none");
    expect(advice.endsWith(ASK)).toBe(true);
  });

  it("the same supplier's exact amount within the window and with the supplier's client is verified", async () => {
    mockedCash.mockResolvedValue({ scan_available: true, window_days: 7, suspects: [suspect(904, 124, "Pilet")] });
    const found = await find([{ id: 904, title: "Pilet", clients_id: 7 }] as Journal[]);
    expect(found.candidates).toEqual([{ kind: "journal", id: 904, verified: true, reasons: ["a bank payment of 124.00 on 2026-03-20"] }]);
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
