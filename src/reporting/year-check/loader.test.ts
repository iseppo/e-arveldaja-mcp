import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAccountingRulesConnectionScope, initAccountingRulesConnection } from "../../accounting-rules.js";
import { account, capitalLedger, yearScenario } from "../../__fixtures__/year-check.js";
import type { YearLedger } from "./types.js";
import type { ApiContext } from "../../tools/crud-tools.js";
import { ConnectionSwitchInterruptedError } from "../../connection-safety.js";
import { loadYearCheck } from "./loader.js";
import { JournalDetailLimitError } from "../../api/journals.api.js";

function fixture(data: YearLedger = capitalLedger("planted")) {
  const { accounts, journals } = data;
  const api = {
    readonly: { getAccounts: async () => accounts, getAccountDimensions: async () => data.dimensions,
      getBankAccounts: async () => [],
      getInvoiceInfo: async () => ({ invoice_company_name: "OÜ Kujuteldav Komeet" }) },
    journals: { listAllWithPostings: vi.fn(async () => journals) },
    saleInvoices: { listAll: vi.fn(async () => data.sales!) }, purchaseInvoices: { listAll: async () => data.purchases! },
    clients: { listAll: async () => [] }, transactions: { listAll: async () => data.transactions! },
  };
  return { journals, api, read: (sales = true) => loadYearCheck(api as unknown as ApiContext, {
    year: 2032, period: { to: "2032-10-31" },
  }, sales, "2032-09-10"), full: () => loadYearCheck(api as unknown as ApiContext, {
    year: data.year, period: data.period, vatHistory: data.vatHistory, assetThreshold: data.assetThreshold,
  }, true, data.asOf) };
}

describe("GET list evidence", () => {
  it("uses only dated bound VAT evidence without binding a legacy decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-vat-"));
    try {
      vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
      const data = yearScenario("clean");
      data.vatHistory = undefined;
      const { api, full } = fixture(data);
      Object.assign(api.readonly, { getVatInfo: async () => ({ vat_number: "EE000000000" }) });
      const path = join(dir, "limited-vat.json");
      const status = async () => (await full()).checks.find(c => c.id === 6)?.status;
      expect(await status()).toBe("could_not_check");
      const setting = { kind: "status", key: "company_vat_status", status: "full", effective_from: "2031-01-01" };
      for (const vat_number of [undefined, "EE000000001", "EE000000000"]) {
        const content = JSON.stringify([{ ...setting, vat_number }]);
        writeFileSync(path, content);
        expect(await status()).toBe(vat_number === "EE000000000" ? "clean" : "could_not_check");
        expect(readFileSync(path, "utf8")).toBe(content);
      }
      expect(readdirSync(dir)).toEqual(["limited-vat.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("bounds purchase reads, ignores mismatched detail and does not mutate list rows", async () => {
    const data = yearScenario("clean");
    data.purchases = Array.from({ length: 120 }, (_, i) => ({ ...data.purchases![0], id: 80100+i }));
    const { api, full } = fixture(data);
    const get = vi.fn(async () => ({ ...data.purchases![0], id: 1, items: [{ custom_title: "ÄRA_KUVA" }] }));
    Object.assign(api.purchaseInvoices, { get });
    const result = await full();
    expect(get).toHaveBeenCalledTimes(result.purchase_detail_get_limit);
    expect(result.purchase_detail_get_limit).toBeGreaterThan(0);
    expect(result.purchase_detail_get_limit).toBeLessThanOrEqual(100);
    expect(result.purchase_details_missing).toBe(120);
    expect(data.purchases.every(i => i.items === undefined)).toBe(true);
  });
  it("keeps payment references from matching purchase detail for VAT dating", async () => {
    const data = yearScenario("clean");
    const { api, full } = fixture(data);
    Object.assign(api.purchaseInvoices, { get: async () => ({ ...data.purchases![0], transactions: [78565],
      items: [{ custom_title: "Materjal", purchase_accounts_id: 81012, total_net_price: 27.18, reversed_vat_id: 1 }] }) });
    expect((await full()).checks.find(c => c.id === 6)?.gaps.join()).toMatch(/makse/iu);
    expect(data.purchases![0].transactions).toBeUndefined();
  });
  it("reports unavailable purchase, transaction and client lists, while retaining independent bank evidence", async () => {
    const data = yearScenario("clean");
    data.transactions = null;
    data.purchases = null;
    const { api, full } = fixture(data);
    api.clients.listAll = async () => { throw new Error("unavailable"); };
    const report = await full();
    expect(report.checks.find(c => c.id === 8)?.status).toBe("could_not_check");
    expect(report.checks.find(c => c.id === 3)?.status).toBe("could_not_check");
    expect(report.findings.some(f => f.code === "bank_balance")).toBe(true);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" }));
  });

  it.each(["empty", "before first", "before INITIAL"])("uses shared posting reads and refuses uncovered years: %s", async kind => {
    const data = yearScenario("clean");
    data.journals = kind === "empty" ? [] : kind === "before first"
      ? [data.journals.at(-1)!] : [{ ...data.journals[0], effective_date: "2033-01-03" }, data.journals[1]];
    const { api, full } = fixture(data);
    const result = await full();
    expect(api.journals.listAllWithPostings).toHaveBeenCalledWith(undefined, { maxDetailReads: 100 });
    expect(result.detail_get_limit).toBe(100);
    expect(result.checks.every(c => c.status === "could_not_check" && c.reason)).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("discloses both the number of missing journals and the detail limit without reporting on a partial ledger", async () => {
    const { api, full } = fixture();
    api.journals.listAllWithPostings.mockRejectedValue(new JournalDetailLimitError(127, 100));
    const result = await full();
    expect(result.checks.every(c => c.status === "could_not_check" && /127.*100/u.test(c.reason))).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("only flags in-period drafts for affected checks, including invoice and transaction drafts", async () => {
    const data = yearScenario("clean");
    data.journals.push({ ...data.journals[1], registered: false, id: 71301, effective_date: "2031-12-31" });
    expect((await fixture(data).full()).checks.filter(c => c.gaps.length)).toEqual([]);
    data.journals.at(-1)!.effective_date = data.end;
    const result = await fixture(data).full();
    expect(result.checks.filter(c => c.gaps.some(g => g.includes("71301"))).map(c => c.id)).toEqual([2, 4, 5, 6, 7, 11]);
    data.journals.at(-1)!.postings = [{ accounts_id: 81010, amount: 5, type: "C" }];
    expect((await fixture(data).full()).checks.filter(c => c.gaps.length).map(c => c.id)).toEqual([2, 3, 7, 9, 11]);
    data.journals.pop();
    data.sales!.push({ ...data.sales![0], id: 71302, status: "PROJECT" });
    data.transactions!.push({ id: 71303, status: "PROJECT", date: data.end, accounts_id: 81001,
      accounts_dimensions_id: 81222, cl_currencies_id: "EUR", amount: 15, type: "D" });
    const drafts = await fixture(data).full();
    expect(drafts.checks.find(c => c.id === 5)!.gaps.join()).toContain("71302");
    expect(drafts.checks.find(c => c.id === 11)!.gaps.join()).toContain("71303");
  });

  it("isolates unvalued positions by account and period and identifies the affected journal", async () => {
    const data = yearScenario("clean");
    const bad = { id: 71401, registered: true, effective_date: data.end, postings: [
      { accounts_id: 81004, type: "D" as const, amount: 33, cl_currencies_id: "CAD" },
      { accounts_id: 81006, type: "C" as const, amount: 24 },
    ] };
    data.journals.push(bad);
    const result = await fixture(data).full();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).toEqual(["clean", "could_not_check", "not_applicable", "clean"]);
    expect(result.checks.find(c => c.id === 7)!.gaps.join()).toContain("71401");
    expect(result.findings.map(f => f.code)).toEqual(["bank_balance"]);
    bad.effective_date = "2033-02-04";
    expect((await fixture(data).full()).checks.filter(c => c.gaps.length)).toEqual([]);
    bad.postings[0].accounts_id = 81005;
    Object.assign(bad, { clients_id: data.sales![0].clients_id });
    expect((await fixture(data).full()).checks.find(c => c.id === 5)!.gaps.join()).toContain("71401");
  });

  it("attributes missing EUR on a dividend liability to the checks reading it and leaves invoices intact", async () => {
    const data = yearScenario("planted");
    const decision = data.journals.find(j => j.postings.some(p => p.accounts_id === 81010))!;
    decision.postings[1].cl_currencies_id = "USD";
    const result = await fixture(data).full();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).toEqual(["found", "could_not_check", "could_not_check", "could_not_check"]);
    for (const c of result.checks.filter(c => [7, 9, 11].includes(c.id))) expect(c.gaps.join()).toContain(String(decision.id));
    expect(result.findings.map(f => f.code)).toEqual(["aged_receivable"]);
  });

  it("retains a valuation gap with its journal id even with many draft reminders", async () => {
    const data = yearScenario("clean");
    const entry = data.journals[1];
    for (let i = 0; i < 16; i++) data.journals.push({ ...entry, registered: false, id: 72501 + i });
    entry.postings[0].cl_currencies_id = "USD";
    const result = await fixture(data).full();
    for (const c of result.checks.filter(c => [5, 7, 11].includes(c.id))) expect(c.gaps.join()).toContain(String(entry.id));
  });

  it("ignores later unvalued positions for a new party and a new clearing account", async () => {
    const data = yearScenario("clean");
    data.accounts.push(account(81555, "Vahekonto", "Varad"));
    data.journals.push({ id: 71309, registered: true, clients_id: 79991, effective_date: "2033-01-21",
      cl_currencies_id: "USD", postings: [{ type: "D", accounts_id: 81005, amount: 48 },
        { type: "C", accounts_id: 81555, amount: 48 }] });
    const result = await fixture(data).full();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).toEqual(["clean", "clean", "not_applicable", "clean"]);
  });

  it("does not require subsequent dividend and unpaid capital amounts for a year with neither", async () => {
    const data = yearScenario("clean");
    data.journals.push({ id: 71312, registered: true, effective_date: "2033-01-21", cl_currencies_id: "USD",
      postings: [{ type: "D", accounts_id: 81009, amount: 48 }, { type: "C", accounts_id: 81010, amount: 48 }] },
    { id: 71313, registered: true, effective_date: "2033-01-22", cl_currencies_id: "USD",
      postings: [{ type: "D", accounts_id: 81003, amount: 48 }, { type: "C", accounts_id: 81002, amount: 48 }] });
    const result = await fixture(data).full();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).toEqual(["clean", "clean", "not_applicable", "clean"]);
  });

  it("reads fresh statement balances without migrating or trusting another company", async () => {
    const root = mkdtempSync(join(tmpdir(), "year-check-statements-"));
    try {
      vi.stubEnv("EARVELDAJA_CONFIG_DIR", root);
      vi.stubEnv("EARVELDAJA_RULES_DIR", "");
      vi.stubEnv("EARVELDAJA_RULES_FILE", "");
      const key = "a".repeat(64), fingerprint = "synthetic-connection";
      const directory = join(root, "accounting-rules", buildAccountingRulesConnectionScope("test", fingerprint));
      mkdirSync(directory, { recursive: true });
      const data = yearScenario("clean");
      const store = join(directory, "statement-balances.json");
      const statement = { dimensionId: 81222, date: data.end, closingBalance: 609.82, currency: "EUR", source: "wise",
        recordedAt: "2033-01-03T11:00:00Z" };
      writeFileSync(store, JSON.stringify([statement, { ...statement, connectionIdentity: "unrelated", closingBalance: 1 }]));
      initAccountingRulesConnection(() => ({ name: "test", stableIdentity: fingerprint, connectionCount: 2,
        company: { key, fingerprints: [fingerprint] } }));
      const checked = await fixture(data).full();
      expect(checked.checks.find(c => c.id === 1)?.status).toBe("clean");
      writeFileSync(store, JSON.stringify([{ ...statement, closingBalance: 4, connectionIdentity: fingerprint }]));
      expect((await fixture(data).full()).findings.find(f => f.code === "bank_balance")?.balances)
        .toMatchObject([{ balance: 609.82, statement: 4 }]);
      expect(readdirSync(join(root, "accounting-rules"))).toEqual([buildAccountingRulesConnectionScope("test", fingerprint)]);
      writeFileSync(store, "broken");
      const broken = await fixture(data).full();
      expect(broken.checks.find(c => c.id === 1)?.gaps.join()).toContain("lõppsaldosid");
      expect(readdirSync(directory)).toEqual(["statement-balances.json"]);
    } finally { rmSync(root, { force: true, recursive: true }); }
  });

  it("reads a saved profit rule in place, without migrating a company store, and discloses invalid rules", async () => {
    const root = mkdtempSync(join(tmpdir(), "year-check-rules-"));
    try {
      vi.stubEnv("EARVELDAJA_CONFIG_DIR", root);
      vi.stubEnv("EARVELDAJA_RULES_DIR", "");
      vi.stubEnv("EARVELDAJA_RULES_FILE", "");
      const key = "a".repeat(64), fingerprint = "synthetic-connection";
      initAccountingRulesConnection(() => ({ name: "test", stableIdentity: fingerprint, company: { key, fingerprints: [fingerprint] } }));
      const location = join(root, buildAccountingRulesConnectionScope("test", fingerprint));
      mkdirSync(location);
      const rule = join(location, "accounting-rules.md");
      writeFileSync(rule, "## Annual Report\nCurrent year profit account: 81008\n");
      const data = yearScenario("clean");
      data.accounts.find(a => a.id === 81008)!.name_est = "Kohandatud tulem";
      const { full } = fixture(data);
      expect((await full()).checks.find(c => c.id === 7)!.status).toBe("clean");
      expect(readdirSync(root)).toEqual([buildAccountingRulesConnectionScope("test", fingerprint)]);
      for (const invalid of ["88777", "81001", "???"]) {
        writeFileSync(rule, "## Annual Report\nCurrent year profit account: " + invalid + "\n");
        expect((await full()).checks.find(c => c.id === 7)!.gaps.join()).toMatch(/reegl/i);
      }
      const bundle = join(root, "accounting-rules", key, "annual-report");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, "settings.md"), "---\ncurrent_year_profit_account: 81008\n---\n");
      expect((await full()).checks.find(c => c.id === 7)!.status).toBe("clean");
      expect(readdirSync(join(root, "accounting-rules"))).toEqual([key]);
      writeFileSync(join(bundle, "settings.md"), "current_year_profit_account: 81008\n");
      expect((await full()).checks.find(c => c.id === 7)!.gaps.join()).toMatch(/reegl/i);
      writeFileSync(join(bundle, "settings.md"), "\n---\ncurrent_year_profit_account: 81008\n---\n");
      expect((await full()).checks.find(c => c.id === 7)!.gaps.join()).toMatch(/reegl/i);
    } finally { rmSync(root, { force: true, recursive: true }); }
  });
  it("does not certify a full year on part-year opening data", async () => {
    const { read, journals } = fixture();
    journals.pop();
    const result = await read();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).not.toContain("clean");
    expect(result.checks.find(c => c.id === 11)!.gaps.length).toBeGreaterThan(0);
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
    expect(result.checks.find(c => c.id === 5)!.status).toBe("could_not_check");
    expect(result.checks.find(c => c.id === 5)!.gaps.join()).toMatch(/seadistus/);
    expect(result.checks.find(c => c.id === 5)!.gaps.join()).not.toContain("ei saanud lugeda");
    expect(result.findings.map(f => f.code)).toContain("equity_below_half");
    expect(journals[0]!.id).toBe(71002);
  });

  it.each(["deleted", "draft"])("isolates a %s INITIAL and identifies it even in an earlier year", async kind => {
    const data = yearScenario("clean");
    const initial = data.journals[0];
    initial.effective_date = "2030-01-01";
    initial.is_deleted = kind === "deleted";
    initial.registered = kind !== "draft";
    const result = await fixture(data).full();
    for (const id of [7, 11]) {
      expect(result.checks.find(c => c.id === id)?.gaps.join()).toContain(String(initial.id));
    }
    expect(result.checks.find(c => c.id === 5)?.status).toBe("clean");
    expect(result.checks.find(c => c.id === 9)?.status).toBe("not_applicable");
  });

  it("reports all ambiguous party ids together in the check summary", async () => {
    const data = yearScenario("clean");
    const ids = Array.from({ length: 19 }, (_, i) => 79400 + i);
    data.sales = ids.map((clients_id, i) => ({ ...data.sales![0], id: 79500 + i, clients_id }));
    data.journals.splice(1, 1);
    const result = await fixture(data).full();
    expect(result.checks.find(c => c.id === 5)?.gap_client_ids).toEqual(ids);
  });

  it("discloses both ids on conflicting live openings", async () => {
    const data = yearScenario("clean");
    data.journals.push({ ...data.journals[0], registered: false, id: 79470 });
    const result = await fixture(data).full();
    expect(result.checks.every(c => c.status === "could_not_check" &&
      c.reason.includes("71001") && c.reason.includes("79470"))).toBe(true);
  });

  it.each(["page", "duplicate", "side", "account", "empty rows"])("refuses incomplete ledger: %s", async kind => {
    const { read, api, journals } = fixture();
    const p = journals[1]!.postings[0]!;
    if (kind === "page") api.journals.listAllWithPostings.mockRejectedValue(new Error("DO_NOT_ECHO"));
    if (kind === "duplicate") journals.push(journals[1]!);
    if (kind === "empty rows") journals[1].postings = [];
    if (kind === "side") delete p.type;
    if (kind === "account") p.accounts_id = 888899;
    const result = await read();
    expect(result.findings).toEqual([]);
    expect(result.checks.every(c => c.status === "could_not_check" && c.reason)).toBe(true);
    if (kind !== "page") expect(result.checks.find(c => c.id === 5)!.gaps.join()).toContain("71002");
    expect(JSON.stringify(result)).not.toContain("DO_NOT_ECHO");
  });

  it.each(["fx", "precision"])("blocks affected calculations, preserving independent checks: %s", async kind => {
    const { read, journals } = fixture();
    if (kind === "fx") journals[1].cl_currencies_id = "DKK";
    else journals[1].postings[0].amount += 0.001;
    const result = await read();
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status)).toEqual([
      "not_applicable", "could_not_check", "not_applicable", kind === "fx" ? "could_not_check" : "found",
    ]);
    expect(result.checks.find(c => c.id === 7)!.gaps.join()).toContain("71002");
    expect(result.findings.some(f => f.level === "error")).toBe(false);
  });

  it("isolates invoice read failure but propagates a company switch", async () => {
    const { read, api } = fixture();
    api.saleInvoices.listAll.mockRejectedValueOnce(new Error("DO_NOT_ECHO"));
    const result = await read();
    expect(result.checks.find(c => c.id === 5)!.status).toBe("could_not_check");
    expect(JSON.stringify(result)).not.toContain("DO_NOT_ECHO");
    api.journals.listAllWithPostings.mockRejectedValueOnce(new ConnectionSwitchInterruptedError("run_accounting_report", true, 0));
    await expect(read()).rejects.toBeInstanceOf(ConnectionSwitchInterruptedError);
  });
});
