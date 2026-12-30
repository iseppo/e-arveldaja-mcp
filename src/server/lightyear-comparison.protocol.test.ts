import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { makeAccount, makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { twinDeposit, twinOrder, twinPages } from "../__fixtures__/lightyear-twin.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { TOOL_SURFACE_SETUP_INFO } from "../__fixtures__/tool-surface.js";
import { withDigest } from "../lightyear/numbers.js";
import type { LightyearMonthSimulationPayload } from "../tools/lightyear-investments.js";
import { createMcpServer } from "./create-server.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("compares a registered Lightyear purchase with the broker close over standard MCP without writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lightyear-protocol-"));
  vi.stubEnv("EARVELDAJA_CONFIG_DIR", dir);
  vi.stubEnv("EARVELDAJA_RULES_DIR", join(dir, "rules"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-04-15T12:00:00Z"));
  const postings = [makePosting(1550, "D", 10), makePosting(1120, "C", 10)];
  const journals = [
    makeJournal("2026-02-20", [makePosting(1120, "D", 100), makePosting(1020, "C", 100)], { id: 1, operation_type: "ENTRY" }),
    makeJournal("2026-03-10", postings, { id: 2, operation_type: "ENTRY",
      document_number: withDigest("LY:OR-20260310T090000-BUY-EUR-SAP-1", "2026-03-10", postings, () => true) }),
  ];
  const reads: Record<string, unknown> = {
    "/invoice_info": { invoice_company_name: "Synthetic OÜ" },
    "/vat_info": { vat_number: null },
    "/est/api/autocomplete": { data: [] },
    "/bank_accounts": [],
    "/accounts": [1020, 1120, 1550].map(id => makeAccount(id, "D", "Varad")).concat(
      makeAccount(8330, "C", "Tulud"), makeAccount(8335, "D", "Kulud"), makeAccount(8500, "D", "Kulud")),
    "/account_dimensions": [],
    "/journals": { current_page: 1, total_pages: 1, items: journals },
  };
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    requests.push((init?.method ?? "GET") + " " + path);
    if ((init?.method ?? "GET") !== "GET" || !(path in reads)) throw new Error("Unexpected request");
    return Response.json(reads[path]);
  });
  const { server } = await createMcpServer({
    configs: [{ name: "ly-fixture", config: { apiKeyId: "ly-id", apiPublicValue: "public-fixture",
      apiPassword: "synthetic-only", baseUrl: "https://demo-rmp-api.rik.ee/v1" } }],
    setupInfo: TOOL_SURFACE_SETUP_INFO, toolProfile: "standard", connect: false,
  });
  const client = new Client({ name: "lightyear-comparison-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const before = readdirSync(dir, { recursive: true });
    const account_id = "synthetic-broker-account";
    const pages = twinPages([twinDeposit("2026-02-20T09:00:00Z", 100), twinOrder("2026-03-10T09:00:00Z", "Buy", "SAP", 1, 10)]);
    const compare = async (amount: number) => {
      const result = await client.callTool({ name: "lightyear_portfolio_summary", arguments: {
        mcp_activity: { account_id, month: "2026-03", read_from: "2020-01-01", booked_through: "2026-04-15", pages },
        simulate_month: {
          lightyear_account: "TESTACCT1", method: "fifo", reporting_method: "efs_fair_value", as_of: "2026-02-28",
          lots: [], usd_cents: 0, usd_carrying_eur_cents: 0,
          accounts: { broker_account: 1120, investment_account: 1550, income_account: 8330, interest_account: 8330,
            fund_distribution_account: 8330, reward_account: 8330, trade_fee_account: 8335, distribution_fee_account: 8335,
            gain_account: 8330, loss_account: 8335, fx_account: 8500 },
          closing: { account_id, date: "2026-03-31", cash: [{ currency: "EUR", amount }], savings: [],
            holdings: [{ isin: "DE0007164600", quantity: "1" }] },
        },
      } });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(result.isError, text).not.toBe(true);
      expect(JSON.stringify(result)).not.toContain(account_id);
      const payload = parseToolPayload<LightyearMonthSimulationPayload>(text);
      expect(payload).not.toHaveProperty("plan_handle");
      expect(payload.status).toBe("simulation_only");
      expect(payload.comparison_id).toBeTruthy();
      return payload.reconciliation;
    };
    expect(await compare(90)).toMatchObject({ status: "matches", entries: { matches: 1 },
      broker_balance: { registered_cents: 9000 }, investment_balance: { registered_cents: 1000 } });
    expect(await compare(90.01)).toMatchObject({ status: "needs_review", cash: { eur: { matches: false } } });
    expect(requests.filter(request => request === "GET /journals")).toHaveLength(2);
    const allowed = Object.keys(reads).map(path => "GET " + path);
    expect(requests.filter(request => !allowed.includes(request))).toEqual([]);
    expect(readdirSync(dir, { recursive: true })).toEqual(before);
  } finally { await Promise.allSettled([client.close(), server.close()]); }
});
