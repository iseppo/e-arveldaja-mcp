import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import { dayDecision, lightyearBookings, type BookingScope, type LightyearBooking } from "./day-source.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

const scope: BookingScope = { lightyear_account: "ACCT1", broker_account: 1120, broker_dimension_id: 7 };
const MCP = "OR-MCP-0123456789ABCDEF0123456789ABCDEF";
const journal = (id: number, document_number: string, effective_date: string, extra: Partial<Journal> = {}): Journal => ({ id, title: "x", document_number, effective_date, registered: true, is_deleted: false,
  postings: [{ accounts_id: 1120, accounts_dimensions_id: 7, type: "C", amount: 10 }, { accounts_id: 1550, type: "D", amount: 10 }], ...extra });
const elsewhere = { postings: [{ accounts_id: 1120, accounts_dimensions_id: 8, type: "C", amount: 10 }] } as Partial<Journal>;
const mixed = (journal_id: number, month: string, source?: "lightyear_mcp") => ({ kind: "Mixed", reference: `MONTH:ACCT1:${month}`, date: `${month}-31`, journal_id, lightyear_account: "ACCT1", postings: [],
  mixed_summary: { lightyear_account: "ACCT1", ...(source ? { source } : {}), rows: [] } }) as unknown as TradeHistoryRow;
const event = (ref: string, day: string, journal_id: number | null, extra: object = {}) => ({ record: "event", ref, journal_id, ts: Date.parse(`${day}T10:00:00Z`) / 1000, document_number: `LY:${ref}`,
  pool_key: { lightyear_account: "ACCT1", broker_account: 1120, broker_dimension_id: 7 }, ...extra }) as unknown as UsdPoolRecord;

describe("which source may book a day", () => {
  type Case = [name: string, day: string, books: { journals?: Journal[]; history?: TradeHistoryRow[]; records?: UsdPoolRecord[] }, csv: string, mcp: string, by?: number[]];
  const cases: Case[] = [
    ["nothing is booked", "2026-03-10", {}, "open", "open"],
    ["the first booking after the day is from the CSV", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-12"), journal(2, `LY:${MCP}`, "2026-03-13")] }, "open", "other", [1]],
    ["the first booking after the day is from MCP", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-13"), journal(2, `LY:${MCP}`, "2026-03-12")] }, "other", "open", [2]],
    ["only earlier bookings", "2026-03-14", { journals: [journal(1, "LY:OR-A", "2026-03-13")] }, "open", "open"],
    ["the CSV booked the day itself", "2026-03-10", { journals: [journal(1, "LY:IN-A", "2026-03-10")] }, "open", "other", [1]],
    ["a bare legacy number is the CSV's", "2026-03-10", { journals: [journal(1, "OR-A", "2026-03-10")] }, "open", "other", [1]],
    ["both booked the day", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-10"), journal(2, `LY:${MCP}`, "2026-03-10")] }, "both", "both", [1, 2]],
    ["both booked the next booked day", "2026-03-09", { journals: [journal(1, "LY:OR-A", "2026-03-10"), journal(2, `LY:${MCP}`, "2026-03-10")] }, "both", "both", [1, 2]],
    ["a draft counts", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-10", { registered: false })] }, "open", "other", [1]],
    ["a deleted journal does not count", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-10", { is_deleted: true })] }, "open", "open"],
    ["nor does a claim or pool record of a deleted journal", "2026-03-10", { journals: [journal(1, "LY:x", "2026-03-10", { is_deleted: true })], history: [mixed(1, "2026-03")], records: [event("IN-A", "2026-03-10", 1)] }, "open", "open"],
    ["a CSV month closes the whole month", "2026-03-01", { journals: [journal(1, "LY:MONTH:ACCT1:2026-03", "2026-03-31")] }, "open", "other", [1]],
    ["also its last day", "2026-03-31", { journals: [journal(1, "LY:MONTH:ACCT1:2026-03", "2026-03-31")] }, "open", "other", [1]],
    ["not the next month", "2026-04-01", { journals: [journal(1, "LY:MONTH:ACCT1:2026-03", "2026-03-31")] }, "open", "open"],
    ["the claim shows an MCP month", "2026-03-05", { journals: [journal(1, "LY:MONTH:ACCT1:2026-03", "2026-03-31")], history: [mixed(1, "2026-03", "lightyear_mcp")] }, "other", "open", [1]],
    ["a month of one source and a booking of the other in it", "2026-03-05", { journals: [journal(1, "LY:MONTH:ACCT1:2026-03", "2026-03-31"), journal(2, `LY:${MCP}`, "2026-03-20")] }, "both", "both", [1, 2]],
    ["a month of another Lightyear code on the same broker account", "2026-03-05", { journals: [journal(1, "LY:MONTH:ACCT2:2026-03", "2026-03-31")] }, "code", "code", [1]],
    ["and on another broker dimension", "2026-03-05", { journals: [journal(1, "LY:MONTH:ACCT2:2026-03", "2026-03-31", elsewhere)] }, "open", "open"],
    ["the days after the last booking of the other code", "2026-04-01", { journals: [journal(1, "LY:MONTH:ACCT2:2026-03", "2026-03-31")] }, "open", "open"],
    ["another broker dimension", "2026-03-10", { journals: [journal(1, "LY:OR-A", "2026-03-10", elsewhere)] }, "open", "open"],
    ["a journal made by hand closes its day for MCP", "2026-03-10", { journals: [journal(1, "KD-1", "2026-03-10")] }, "open", "hand", [1]],
    ["and no other day", "2026-03-09", { journals: [journal(1, "KD-1", "2026-03-10")] }, "open", "open"],
    ["a bank transfer, deposits, revaluations and openings count for nobody", "2026-03-10", { journals: [journal(1, "123", "2026-03-10", { operation_type: "TRANSACTION" }), journal(2, "LY:DT-A", "2026-03-10"), journal(3, "WL-A", "2026-03-10"),
      journal(4, "LY-FX:ACCT1:USD:2026-03-31", "2026-03-31"), journal(5, "", "2026-03-10", { operation_type: "INITIAL" })],
      records: [{ record: "checkpoint", kind: "opening", as_of: "2026-03-31", pool_key: { lightyear_account: "ACCT1", broker_account: 1120, broker_dimension_id: 7 } } as unknown as UsdPoolRecord] }, "open", "open"],
    ["a pool record without a journal counts on its own day", "2026-03-10", { records: [event("CN-MCP-0123", "2026-03-10", null)] }, "other", "open"],
    ["an effective date goes before the second", "2026-03-11", { records: [event("IN-A", "2026-03-10", null, { effective_date: "2026-03-11" })] }, "open", "other"],
    ["the pool of another code", "2026-03-10", { records: [event("IN-A", "2026-03-10", null, { pool_key: { lightyear_account: "ACCT2", broker_account: 1120, broker_dimension_id: 7 } })] }, "code", "code"],
    ["and of another broker dimension", "2026-03-10", { records: [event("IN-A", "2026-03-10", null, { pool_key: { lightyear_account: "ACCT2", broker_account: 1120, broker_dimension_id: 8 } })] }, "open", "open"],
  ];
  it.each(cases)("%s", (_name, day, { journals = [], history = [], records = [] }, csv, mcp, by) => {
    const bookings = lightyearBookings(journals, history, records, scope);
    const decisions = { csv: dayDecision(day, "csv", bookings), mcp: dayDecision(day, "mcp", bookings) };
    expect({ csv: decisions.csv.state, mcp: decisions.mcp.state }).toEqual({ csv, mcp });
    if (by) for (const { state, by: found } of Object.values(decisions)) if (state !== "open") expect([...new Set(found.map(booking => booking.id))].sort()).toEqual(by);
  });

  it("marks a journal whose postings are not in the list, so that it is read before it decides", () => {
    const [booking] = lightyearBookings([journal(1, "LY:OR-A", "2026-03-10", { postings: [] })], [], [], scope);
    expect(booking).toEqual<LightyearBooking>({ id: 1, reference: "OR-A", source: "csv", from: "2026-03-10", to: "2026-03-10", unverified: true });
  });
});
