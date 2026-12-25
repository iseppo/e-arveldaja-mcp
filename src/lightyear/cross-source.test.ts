import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { bookedByOtherSource, dayRule, frequencyJournals, holdTradeCommands } from "./cross-source.js";
import { parseLightyearRowsForTest } from "../__fixtures__/lightyear-rows.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { TradesProjection } from "./trade-projection.js";
import type { TradeCommand } from "./trade-projection.js";

const command = (reference: string, date: string, title: string, brokerCents: number) => ({
  reference, date, title, ticker: "SAP", tradeType: "Buy",
  postings: [{ accounts_id: 1120, type: "C", amount: brokerCents / 100 }, { accounts_id: 1550, type: "D", amount: brokerCents / 100 }],
}) as unknown as TradeCommand;
const api = (get: (id: number) => Promise<Journal>) => ({ journals: { get: vi.fn(get) } }) as unknown as ApiContext;

describe("Lightyear cross-source checks", () => {
  const target = { broker_account: 1120 };
  const twin = (id: number, number: string, date = "2026-03-10", postings: Journal["postings"] = [{ accounts_id: 1120, type: "C", amount: 101 }, { accounts_id: 1550, type: "D", amount: 101 }]): Journal =>
    ({ id, document_number: number, effective_date: date, title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]", postings });
  const rule = (journals: Journal[], read = api(async () => { throw new Error("unused"); }), current: "csv" | "mcp" = "mcp", isTransfer = async () => false) =>
    dayRule({ api: read, journals, history: [], records: [], scope: { lightyear_account: "ACCT1", ...target }, current, reading: [], isTransfer });

  it("recognises a row of the other source by one journal of that day, side, quantity, security and amount", async () => {
    const row = (reference: string, eur = -10100, usd?: number) => ({ reference, date: "2026-03-10", title: "Lightyear Buy: 1.000000 SAP", eur, usd });
    const booked = (id: number, document_number: string, eur: number | undefined = -10100, date = "2026-03-10", usd?: number) => ({ id, document_number, date, title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]", eur: async () => eur, usd });
    const found = async (...given: Parameters<typeof bookedByOtherSource>) => [...await bookedByOtherSource(...given)];
    expect(await found([booked(1, "LY:OR-A"), booked(2, "OR-B")], [row("OR-MCP-A"), row("OR-MCP-B")])).toEqual([["OR-MCP-A", 1], ["OR-MCP-B", 2]]);
    // One journal covers one row, and between equal rows nothing shows which one.
    expect(await found([booked(1, "LY:OR-A")], [row("OR-MCP-A"), row("OR-MCP-B")])).toEqual([]);
    expect(await found([booked(1, "LY:OR-A")], [row("OR-MCP-A"), row("OR-MCP-B", -10400)])).toEqual([["OR-MCP-A", 1]]);
    expect(await found([booked(1, "LY:OR-MCP-B"), booked(2, "LY:OR-A", -10100, "2026-03-11"), { ...booked(3, "LY:OR-C"), eur: async () => undefined }], [row("OR-MCP-A")])).toEqual([]);
    // An amount that stayed in USD is compared in USD.
    expect(await found([booked(1, "LY:OR-A", -9000, "2026-03-10", -11000)], [{ ...row("OR-MCP-A", undefined, -11000), eur: undefined }])).toEqual([["OR-MCP-A", 1]]);
  });

  it("reads a journal without listed postings only when it decides a day, and once", async () => {
    const get = vi.fn(async (id: number) => twin(id, "LY:OR-A", "2026-03-10", [{ accounts_id: id === 1 ? 1999 : 1120, type: "C", amount: 5 }]));
    const read = { journals: { get } } as unknown as ApiContext;
    const days = rule([twin(1, "LY:OR-A", "2026-03-10", []), twin(2, "LY:OR-B", "2026-03-12", []), twin(3, "LY:OR-C", "2026-03-20", [])], read);
    expect(await days.closed("2026-03-10")).toMatchObject({ state: "other", ids: [2] });
    expect(await days.closed("2026-03-10")).toMatchObject({ ids: [2] });
    expect(get.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  it("keeps a day closed by a journal that cannot be read", async () => {
    const days = rule([twin(1, "LY:OR-A", "2026-03-10", [])], api(async () => { throw new HttpError("gone", 404, "GET", "/journals/1"); }));
    expect(await days.closed("2026-03-10")).toMatchObject({ state: "other", ids: [1] });
  });

  it("does not count a transfer between the company's own accounts, and leaves out hand-made journals on request", async () => {
    const hand = [twin(4, "KD-1")];
    expect(await rule(hand).closed("2026-03-10")).toMatchObject({ state: "hand", ids: [4] });
    expect(await rule(hand).closed("2026-03-10", false)).toBeUndefined();
    expect(await rule(hand, undefined, "mcp", async () => true).closed("2026-03-10")).toBeUndefined();
    expect(await rule(hand, undefined, "csv").closed("2026-03-10")).toBeUndefined();
  });

  it("recognises orders inside a live monthly journal of the other source", async () => {
    const month = twin(5, "LY:MONTH:ACCT1:2026-03", "2026-03-31"), order = { reference: "OR-A", date: "2026-03-10", tradeType: "Buy", quantity: 1, ticker: "SAP", postings: [[1120, null, "C", 10100], [1550, null, "D", 10100]] };
    const history = [{ kind: "Mixed", reference: "MONTH:ACCT1:2026-03", date: "2026-03-31", journal_id: 5, postings: [], mixed_summary: { lightyear_account: "ACCT1", rows: [order] } }] as unknown as TradeHistoryRow[];
    const reading = (quantity: number, price: number) => parseLightyearRowsForTest(twinOrder("2026-03-10T09:00:00Z", "Buy", "SAP", quantity, price).rows.map(([date, , ...rest]) => [date!, "OR-MCP-A", ...rest]));
    const booked = (journals: Journal[], quantity: number, price = 101) => dayRule({ api: api(async () => { throw new Error("unused"); }), journals, history, records: [], scope: { lightyear_account: "ACCT1", ...target }, current: "mcp", reading: reading(quantity, price), isTransfer: async () => false }).booked();
    expect((await booked([month], 1)).get("OR-MCP-A")).toBe(5);
    expect((await booked([month], 2, 50.5)).size).toBe(0);
    expect((await booked([month], 1, 104)).size).toBe(0);
    expect((await booked([{ ...month, is_deleted: true }], 1)).size).toBe(0);
  });

  it("names the monthly journal of a day, whatever its source", async () => {
    const days = rule([twin(5, "LY:MONTH:ACCT1:2026-03", "2026-03-31")], undefined, "csv");
    expect(await days.closed("2026-03-10")).toBeUndefined();
    expect([await days.monthly("2026-03-10"), await days.monthly("2026-04-01")]).toEqual([[5], []]);
  });

  it("reports a per-trade journal it cannot read as unverified", async () => {
    const journals: Journal[] = [
      { id: 7, document_number: "LY:OR-X", effective_date: "2026-04-02", postings: [] },
      { id: 8, document_number: "LY:OR-Y", effective_date: "2026-04-03", postings: [{ accounts_id: 1120, type: "C", amount: 5 }] },
      { id: 9, document_number: "LY:OR-Z", effective_date: "2026-04-03", postings: [{ accounts_id: 1999, type: "C", amount: 5 }] },
    ];
    const found = await frequencyJournals({ api: api(async () => { throw new HttpError("gone", 404, "GET", "/journals/7"); }), journals, lightyearAccount: "ACCT1",
      target, fromMonth: "2026-04", throughMonth: "2026-04" });
    expect(found.unverified).toEqual([7]);
    expect(found.per_trade.get("2026-04")).toEqual([8]);
  });

  it("m7: byNumber counts order journals without a broker posting or unreadable, not another account's dimension", async () => {
    const journals: Journal[] = [
      { id: 20, document_number: "LY:OR-MCP-X", effective_date: "2026-04-02", postings: [{ accounts_id: 1550, type: "D", amount: 5 }, { accounts_id: 1010, type: "C", amount: 5 }] },
      { id: 21, document_number: "OR-Y", effective_date: "2026-04-03", postings: [] },
      { id: 22, document_number: "LY:CN-Z", effective_date: "2026-04-04", postings: [{ accounts_id: 1120, accounts_dimensions_id: 99, type: "C", amount: 5 }] },
    ];
    const read = api(async () => { throw new HttpError("gone", 404, "GET", "/journals/21"); });
    const found = await frequencyJournals({ api: read, journals, lightyearAccount: "ACCT1", target: { broker_account: 1120, broker_dimension_id: 7 },
      fromMonth: "2026-04", throughMonth: "2026-04", byNumber: true });
    expect(found.per_trade.get("2026-04")).toEqual([20, 21]);
    const plain = await frequencyJournals({ api: read, journals, lightyearAccount: "ACCT1", target: { broker_account: 1120, broker_dimension_id: 7 },
      fromMonth: "2026-04", throughMonth: "2026-04" });
    expect(plain.per_trade.size).toBe(0);
  });

  it("a held command is no new entry", () => {
    const a = command("OR-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100), b = command("OR-B", "2026-03-11", "Lightyear Buy: 1.000000 SAP", 10100);
    const projection = { commands: [a, b], planned: [{ kind: "command", command: a }, { kind: "command", command: b }],
      duplicates: [], warnings: [], newEntries: 2 } as unknown as TradesProjection;
    holdTradeCommands(projection, new Map([["OR-B", { ids: [2], message: "held" }]]));
    expect(projection.newEntries).toBe(1);
    expect(projection.planned[1]).toMatchObject({ kind: "result", row: { status: "skipped", skip_reason: "held", candidate_journal_ids: [2] } });
  });
});
