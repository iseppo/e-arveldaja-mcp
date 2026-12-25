import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { bookedByOtherSource, dayRule, frequencyJournals, holdTradeCommands } from "./cross-source.js";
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
    dayRule({ api: read, journals, history: [], records: [], scope: { lightyear_account: "ACCT1", ...target }, current, isTransfer });

  it("recognises rows of the other source only by an equal number of journals of that day, side, quantity and security", () => {
    const row = (reference: string) => ({ reference, date: "2026-03-10", title: "Lightyear Buy: 1.000000 SAP" });
    expect([...bookedByOtherSource([twin(1, "LY:OR-A"), twin(2, "OR-B")], [row("OR-MCP-A"), row("OR-MCP-B")]).values()]).toEqual([1, 2]);
    expect(bookedByOtherSource([twin(1, "LY:OR-A")], [row("OR-MCP-A"), row("OR-MCP-B")]).size).toBe(0);
    expect(bookedByOtherSource([twin(1, "LY:OR-MCP-B"), twin(2, "LY:OR-A", "2026-03-11"), { ...twin(3, "LY:OR-C"), is_deleted: true }], [row("OR-MCP-A")]).size).toBe(0);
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

  it("recognises orders inside a live monthly journal of the other source", () => {
    const month = twin(5, "LY:MONTH:ACCT1:2026-03", "2026-03-31"), order = { reference: "OR-A", date: "2026-03-10", tradeType: "Buy", quantity: 1, ticker: "SAP" };
    const history = [{ kind: "Mixed", reference: "MONTH:ACCT1:2026-03", date: "2026-03-31", journal_id: 5, postings: [], mixed_summary: { lightyear_account: "ACCT1", rows: [order] } }] as unknown as TradeHistoryRow[];
    const booked = (journals: Journal[], quantity: string) => dayRule({ api: api(async () => { throw new Error("unused"); }), journals, history, records: [], scope: { lightyear_account: "ACCT1", ...target }, current: "mcp", isTransfer: async () => false })
      .booked([{ reference: "OR-MCP-A", date: "2026-03-10", title: `Lightyear Buy: ${quantity} SAP` }]);
    expect(booked([month], "1.000000").get("OR-MCP-A")).toBe(5);
    expect(booked([month], "2.000000").size).toBe(0);
    expect(booked([{ ...month, is_deleted: true }], "1.000000").size).toBe(0);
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
