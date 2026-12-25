import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { applyCrossSourceOutcome, crossSourceDistributionHolds, crossSourceTradeCheck, frequencyJournals } from "./cross-source.js";
import type { TradesProjection } from "./trade-projection.js";
import type { TradeCommand } from "./trade-projection.js";

const command = (reference: string, date: string, title: string, brokerCents: number) => ({
  reference, date, title, ticker: "SAP", tradeType: "Buy",
  postings: [{ accounts_id: 1120, type: "C", amount: brokerCents / 100 }, { accounts_id: 1550, type: "D", amount: brokerCents / 100 }],
}) as unknown as TradeCommand;
const api = (get: (id: number) => Promise<Journal>) => ({ journals: { get: vi.fn(get) } }) as unknown as ApiContext;
const target = { broker_account: 1120 };

describe("Lightyear cross-source checks", () => {
  it("holds individual entries in a month that has a monthly journal of the same account", async () => {
    const journals: Journal[] = [{ id: 5, document_number: "LY:MONTH:ACCT1:2026-03", effective_date: "2026-03-31", postings: [] }];
    const outcome = await crossSourceTradeCheck({ api: api(async () => { throw new Error("unused"); }), journals, target, lightyearAccount: "ACCT1",
      commands: [command("OR-CSV1", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)] });
    expect(outcome.holds.get("OR-CSV1")).toMatchObject({ ids: [5] });
    const other = await crossSourceTradeCheck({ api: api(async () => { throw new Error("unused"); }), journals, target, lightyearAccount: "ACCT2",
      commands: [command("OR-CSV1", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)] });
    expect(other.holds.size).toBe(0);
  });

  it("matches two identical same-day trades one-to-one and holds an uneven count", async () => {
    const twin = (id: number): Journal => ({ id, document_number: `LY:OR-CSV${id}`, effective_date: "2026-03-10", title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]",
      postings: [{ accounts_id: 1120, type: "C", amount: 101 }, { accounts_id: 1550, type: "D", amount: 101 }] });
    const commands = [command("OR-MCP-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100), command("OR-MCP-B", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)];
    const read = api(async () => { throw new Error("unused"); });
    const both = await crossSourceTradeCheck({ api: read, journals: [twin(1), twin(2)], target, commands });
    expect([...both.duplicates.values()].sort()).toEqual([1, 2]);
    const one = await crossSourceTradeCheck({ api: read, journals: [twin(1)], target, commands });
    expect(one.duplicates.size).toBe(0);
    expect(one.holds.size).toBe(2);
  });

  it("holds a conversion near one booked from the other source, not one booked from its own or a week away", async () => {
    const conversion = (reference: string) => ({ ...command(reference, "2026-03-10", "Lightyear Conversion", 100), tradeType: "Conversion" }) as TradeCommand;
    const journal = (id: number, number: string, date: string): Journal => ({ id, document_number: number, effective_date: date, postings: [] });
    const held = async (reference: string, journals: Journal[], ownReferences?: ReadonlySet<string>) =>
      (await crossSourceTradeCheck({ api: api(async () => { throw new Error("unused"); }), journals, target, commands: [conversion(reference)], ownReferences })).holds.get(reference)?.ids;
    expect(await held("CN-MCP-A", [journal(1, "LY:CN-CSV1", "2026-03-11"), journal(2, "LY:CN-CSV2", "2026-03-17"), journal(3, "LY:CN-MCP-B", "2026-03-10")])).toEqual([1]);
    expect(await held("CN-CSV1", [journal(3, "LY:CN-MCP-B", "2026-03-10")])).toEqual([3]);
    // Another row of this statement is known to be that journal's.
    expect(await held("CN-CSV1", [journal(3, "LY:CN-MCP-B", "2026-03-10")], new Set(["CN-MCP-B"]))).toBeUndefined();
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

  const csvJournal = (id: number, date: string, title: string, brokerCents: number, number = `LY:OR-CSV${id}`): Journal => ({
    id, document_number: number, effective_date: date, title,
    postings: [{ accounts_id: 1120, type: brokerCents < 0 ? "C" : "D", amount: Math.abs(brokerCents) / 100 }, { accounts_id: 1550, type: brokerCents < 0 ? "D" : "C", amount: Math.abs(brokerCents) / 100 }] });
  const unused = api(async () => { throw new Error("unused"); });

  it("M1: holds a near other-source journal whose title key differs (ticker form, quantity rounding, renamed next day)", async () => {
    const mcp = [command("OR-MCP-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)];
    const tickerForm = await crossSourceTradeCheck({ api: unused, target, commands: mcp,
      journals: [csvJournal(1, "2026-03-10", "Lightyear Buy: 1.000000 SAP.DE [efs_fair_value]", -10100)] });
    expect(tickerForm.holds.get("OR-MCP-A")).toMatchObject({ ids: [1] });
    const rounding = await crossSourceTradeCheck({ api: unused, target, journals: [csvJournal(2, "2026-03-10", "Lightyear Buy: 1.000000 SAP", -10100)],
      commands: [command("OR-MCP-A", "2026-03-10", "Lightyear Buy: 1.000001 SAP", 10100)] });
    expect(rounding.holds.get("OR-MCP-A")).toMatchObject({ ids: [2] });
    const renamed = await crossSourceTradeCheck({ api: unused, target, commands: mcp,
      journals: [csvJournal(3, "2026-03-11", "SAP purchase", -10100)] });
    expect(renamed.holds.get("OR-MCP-A")).toMatchObject({ ids: [3] });
    // An unrelated trade of the other source next to it stays bookable.
    const unrelated = await crossSourceTradeCheck({ api: unused, target, commands: mcp,
      journals: [csvJournal(4, "2026-03-10", "Lightyear Buy: 2.000000 AMD", -5000)] });
    expect(unrelated.holds.size + unrelated.duplicates.size).toBe(0);
  });

  it("M2: holds a per-trade row next to a month edge whose neighbouring month is one monthly journal", async () => {
    const monthly = csvJournal(5, "2026-03-31", "Lightyear 2026-03 trades", -10100, "LY:MONTH:ACCT1:2026-03");
    const csvFirstDay = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [monthly],
      commands: [command("OR-CSV1", "2026-04-01", "Lightyear Buy: 1.000000 SAP", 10100)] });
    expect(csvFirstDay.holds.get("OR-CSV1")).toMatchObject({ ids: [5] });
    // A recorded source decides: the other source's month is held next to, the same source's is not.
    const firstDay = [command("OR-CSV1", "2026-04-01", "Lightyear Buy: 1.000000 SAP", 10100)];
    const fromMcp = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [monthly], commands: firstDay,
      monthlySources: new Map([["MONTH:ACCT1:2026-03", "mcp" as const]]) });
    expect(fromMcp.holds.get("OR-CSV1")).toMatchObject({ ids: [5] });
    const fromCsv = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [monthly], commands: firstDay,
      monthlySources: new Map([["MONTH:ACCT1:2026-03", "csv" as const]]) });
    expect(fromCsv.holds.size).toBe(0);
    const april = csvJournal(6, "2026-04-30", "Lightyear 2026-04 trades", -10100, "LY:MONTH:ACCT1:2026-04");
    const mcpLastDay = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [april],
      commands: [command("OR-MCP-A", "2026-03-31", "Lightyear Buy: 1.000000 SAP", 10100)] });
    expect(mcpLastDay.holds.get("OR-MCP-A")).toMatchObject({ ids: [6] });
    const midMonth = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [monthly],
      commands: [command("OR-CSV2", "2026-04-02", "Lightyear Buy: 1.000000 SAP", 10100)] });
    expect(midMonth.holds.size).toBe(0);
  });

  it("MINOR-4: holds a month-edge row only against the previous MCP or the next CSV month", async () => {
    // Both sources date trades in UTC; the margin is kept in one direction only: a CSV row on the last day is
    // not held against the next MCP month, nor an MCP row on day 01 against the previous CSV month.
    const april = csvJournal(6, "2026-04-30", "Lightyear 2026-04 trades", -10100, "LY:MONTH:ACCT1:2026-04");
    const march = csvJournal(5, "2026-03-31", "Lightyear 2026-03 trades", -10100, "LY:MONTH:ACCT1:2026-03");
    const csvLastDay = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [april],
      commands: [command("OR-CSV1", "2026-03-31", "Lightyear Buy: 1.000000 SAP", 10100)], monthlySources: new Map([["MONTH:ACCT1:2026-04", "mcp" as const]]) });
    expect(csvLastDay.holds.size).toBe(0);
    const mcpFirstDay = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [march],
      commands: [command("OR-MCP-A", "2026-04-01", "Lightyear Buy: 1.000000 SAP", 10100)], monthlySources: new Map([["MONTH:ACCT1:2026-03", "csv" as const]]) });
    expect(mcpFirstDay.holds.size).toBe(0);
    // neighbourOnly (a monthly draft) keeps the possible direction and drops the same-month hold.
    const draft = await crossSourceTradeCheck({ api: unused, target, lightyearAccount: "ACCT1", journals: [march, april], neighbourOnly: true,
      commands: [command("OR-CSV2", "2026-04-01", "Lightyear Buy: 1.000000 SAP", 10100)], monthlySources: new Map([["MONTH:ACCT1:2026-03", "mcp" as const]]) });
    expect([...draft.holds.keys()]).toEqual(["OR-CSV2"]);
    expect(draft.holds.get("OR-CSV2")).toMatchObject({ ids: [5] });
  });

  it("n9: reads each journal's postings at most once per call", async () => {
    const bare: Journal = { id: 11, document_number: "LY:OR-CSV11", effective_date: "2026-03-10", title: "renamed", postings: [] };
    const get = vi.fn(async () => csvJournal(11, "2026-03-10", "renamed", -999));
    const read = { journals: { get } } as unknown as ApiContext;
    await crossSourceTradeCheck({ api: read, target, journals: [bare], commands: [
      command("OR-MCP-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100), command("OR-MCP-B", "2026-03-10", "Lightyear Buy: 1.000000 AAPL", 10200)] });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("m6: without a Lightyear account, holds rows in a month with any monthly journal on the broker account", async () => {
    const onBroker = csvJournal(7, "2026-03-31", "Lightyear 2026-03 trades", -10100, "LY:MONTH:OTHER1:2026-03");
    const elsewhere: Journal = { ...csvJournal(8, "2026-03-31", "Lightyear 2026-03 trades", -10100, "LY:MONTH:OTHER2:2026-03"),
      postings: [{ accounts_id: 1121, type: "C", amount: 101 }, { accounts_id: 1550, type: "D", amount: 101 }] };
    const commands = [command("OR-CSV1", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100)];
    expect((await crossSourceTradeCheck({ api: unused, target, journals: [onBroker], commands })).holds.get("OR-CSV1")).toMatchObject({ ids: [7] });
    expect((await crossSourceTradeCheck({ api: unused, target, journals: [elsewhere], commands })).holds.size).toBe(0);
  });

  it("m4: holds MCP income when the CSV booked the same instrument or cash in the same month (edges +-1 day)", async () => {
    const income = (id: number, date: string, title: string, cents: number): Journal => ({ ...csvJournal(id, date, title, cents, `LY:IN-CSV${id}`) });
    const row = { row_index: 0, reference: "IN-MCP-ABC", date: "2026-03-20", net_eur: 8.5, bookable: true, type: "Dividend", ticker: "SAP", isin: "DE0007164600" };
    const sameInstrument = await crossSourceDistributionHolds({ api: unused, target, rows: [row],
      journals: [income(10, "2026-03-05", "Lightyear tulu: SAP (DE0007164600)", 999)] });
    expect(sameInstrument.get(0)).toEqual([10]);
    const sameCashAtEdge = await crossSourceDistributionHolds({ api: unused, target, rows: [row],
      journals: [income(11, "2026-02-28", "Lightyear tulu: AMD (US0079031078)", 850)] });
    expect(sameCashAtEdge.get(0)).toEqual([11]);
    const otherMonth = await crossSourceDistributionHolds({ api: unused, target, rows: [row],
      journals: [income(12, "2026-02-27", "Lightyear tulu: SAP (DE0007164600)", 850), income(13, "2026-03-12", "Lightyear tulu: AMD (US0079031078)", 999)] });
    expect(otherMonth.size).toBe(0);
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

  it("n8: new_entries drops held rows as well as duplicates", () => {
    const a = command("OR-A", "2026-03-10", "Lightyear Buy: 1.000000 SAP", 10100);
    const b = command("OR-B", "2026-03-11", "Lightyear Buy: 1.000000 SAP", 10100);
    const projection = { commands: [a, b], planned: [{ kind: "command", command: a }, { kind: "command", command: b }],
      duplicates: [], warnings: [], newEntries: 2 } as unknown as TradesProjection;
    applyCrossSourceOutcome(projection, { duplicates: new Map([["OR-A", 1]]), holds: new Map([["OR-B", { ids: [2], message: "held" }]]) });
    expect(projection.newEntries).toBe(0);
  });
});
