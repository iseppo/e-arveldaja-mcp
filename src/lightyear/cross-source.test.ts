import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { crossSourceTradeCheck, frequencyJournals } from "./cross-source.js";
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
});
