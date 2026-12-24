import { describe, expect, it, vi } from "vitest";
import { capitalLedger } from "../../__fixtures__/year-check.js";
import type { ApiContext } from "../../tools/crud-tools.js";
import { ConnectionSwitchInterruptedError } from "../../connection-safety.js";
import { loadYearCheck } from "./loader.js";

function fixture() {
  const { accounts, journals } = capitalLedger("planted");
  const api = {
    readonly: { getAccounts: async () => accounts, getAccountDimensions: async () => [],
      getInvoiceInfo: async () => ({ invoice_company_name: "OÜ Kujuteldav Komeet" }) },
    journals: { listAll: vi.fn(async () => journals) },
    saleInvoices: { listAll: vi.fn(async () => []) }, purchaseInvoices: { listAll: async () => [] },
    clients: { listAll: async () => [] }, transactions: { listAll: async () => [] },
  };
  return { journals, api, read: (sales = true) => loadYearCheck(api as unknown as ApiContext, {
    year: 2032, period: { to: "2032-10-31" },
  }, sales, "2032-09-10") };
}

describe("GET list evidence", () => {
  it("does not certify a full year on part-year opening data", async () => {
    const { read, journals } = fixture();
    journals.pop();
    const result = await read();
    expect(result.checks.map(c => c.status)).not.toContain("clean");
    expect(result.checks[3]!.gaps.length).toBeGreaterThan(0);
  });
  it("uses the financial year, orders rows without mutating them, omits disabled sales", async () => {
    const { read, api, journals } = fixture();
    journals[0]!.effective_date = "2031-11-01";
    journals.reverse();
    const result = await read(false);
    expect(result.period).toMatchObject({ from: "2031-11-01", to: "2032-10-31" });
    expect(result.preliminary).toBe(true);
    expect(result.checked_through).toBe("2032-09-10");
    expect(api.saleInvoices.listAll).not.toHaveBeenCalled();
    expect(result.checks[0]!.status).toBe("could_not_check");
    expect(result.findings.map(f => f.code)).toContain("equity_below_half");
    expect(journals[0]!.id).toBe(71002);
  });

  it.each(["page", "duplicate", "opening", "fx", "side", "account", "precision"])("refuses incomplete ledger: %s", async kind => {
    const { read, api, journals } = fixture();
    const p = journals[1]!.postings[0]!;
    if (kind === "page") api.journals.listAll.mockRejectedValue(new Error("DO_NOT_ECHO"));
    if (kind === "duplicate") journals.push(journals[1]!);
    if (kind === "opening") journals[0]!.registered = false;
    if (kind === "fx") journals[1]!.cl_currencies_id = "DKK";
    if (kind === "side") delete p.type;
    if (kind === "account") p.accounts_id = 888899;
    if (kind === "precision") p.amount += 0.001;
    const result = await read();
    expect(result.findings).toEqual([]);
    expect(result.checks.every(c => c.status === "could_not_check" && c.reason)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("DO_NOT_ECHO");
  });

  it("isolates invoice read failure but propagates a company switch", async () => {
    const { read, api } = fixture();
    api.saleInvoices.listAll.mockRejectedValueOnce(new Error("DO_NOT_ECHO"));
    const result = await read();
    expect(result.checks[0]!.status).toBe("could_not_check");
    expect(JSON.stringify(result)).not.toContain("DO_NOT_ECHO");
    api.journals.listAll.mockRejectedValueOnce(new ConnectionSwitchInterruptedError("run_accounting_report", true, 0));
    await expect(read()).rejects.toBeInstanceOf(ConnectionSwitchInterruptedError);
  });
});
