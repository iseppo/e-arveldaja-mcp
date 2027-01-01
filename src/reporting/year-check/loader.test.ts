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
import { projectYearCheck } from "./grouping.js";
import { JournalDetailLimitError } from "../../api/journals.api.js";

function fixture(data: YearLedger = capitalLedger("planted")) {
  const { accounts, journals } = data;
  const api = {
    readonly: { getAccounts: async () => accounts, getAccountDimensions: async () => data.dimensions,
      getBankAccounts: async () => [],
      getInvoiceInfo: async () => ({ invoice_company_name: "OÜ Kujuteldav Komeet" }) },
    journals: { listAllWithPostings: vi.fn(async () => journals) },
    saleInvoices: { listAll: vi.fn(async () => data.sales!) }, purchaseInvoices: { listAll: async () => data.purchases! },
    clients: { listAll: async () => data.clients! }, transactions: { listAll: async () => data.transactions! },
  };
  return { journals, api, read: (sales = true) => loadYearCheck(api as unknown as ApiContext, {
    year: 2032, period: { to: "2032-10-31" },
  }, sales, "2032-09-10"), full: () => loadYearCheck(api as unknown as ApiContext, {
    year: data.year, period: data.period, vatHistory: data.vatHistory, assetThreshold: data.assetThreshold,
  }, true, data.asOf) };
}

function purchaseBatch(count: number) {
  const d = yearScenario("clean");
  const source = d.journals.find(j => j.operation_type === "PURCHASE_INVOICE")!;
  d.journals = d.journals.filter(j => j !== source);
  d.purchases = Array.from({ length: count }, (_, i) => {
    const id = 80100 + i, amount = i + 1;
    d.journals.push({ ...source, id: 88100 + i, operations_id: id,
      postings: [{ type: "D", amount, accounts_id: 81004 }, { type: "C", amount, accounts_id: 81011 }] });
    return { ...d.purchases![0], id, number: "T-" + id, net_price: amount, gross_price: amount };
  });
  const { api, full } = fixture(d);
  const get = vi.fn(async (id: number) => ({ ...d.purchases!.find(i => i.id === id)!, items: [{ custom_title: "Paber" }] }));
  Object.assign(api.purchaseInvoices, { get });
  return { d, full, get, api };
}

function completeBatch(count: number, coverageBatchSize?: number) {
  const { d, get, api } = purchaseBatch(count);
  d.transactions = [];
  d.journals = d.journals.filter(j => j.operation_type !== "TRANSACTION");
  Object.assign(api.journals, { listAll: async () => d.journals });
  const run = (coverageHandle?: string, readPage = false) => loadYearCheck(api as unknown as ApiContext, {
    year: d.year, period: d.period, vatHistory: d.vatHistory, assetThreshold: d.assetThreshold,
    coverage: "complete", coverageHandle, readPage, coverageBatchSize,
  }, true, d.asOf);
  return { d, get, api, run };
}

it("uses the owner's exact short first year only if it includes the ledger start", async () => {
  const d = capitalLedger("clean");
  d.journals[0].effective_date = "2032-05-04";
  const { api } = fixture(d);
  const run = (from: string) => loadYearCheck(api as unknown as ApiContext, {
    year: 2032, period: { from, to: "2032-06-30" },
  }, true, "2032-07-01");
  expect((await run("2032-05-04")).period).toMatchObject({ from: "2032-05-04", to: "2032-06-30" });
  expect((await run("2032-05-05")).period).toBeNull();
});

describe("resumable details", () => {
  it("halves eight list reads without changing final evidence or bypassing drift checks", async () => {
    async function readAll(size: number) {
      const { run, api, get, d } = completeBatch(701, size);
      let result = await run();
      for (let n = 1; n < 8 && result.coverage?.status === "pending"; n++) {
        expect(result.coverage.detail_reads?.attempted).toBe(size);
        result = await run(result.coverage.coverage_handle);
      }
      expect(result.coverage?.status).toBe("complete");
      expect(api.saleInvoices.listAll).toHaveBeenCalledTimes(Math.ceil(701 / size));
      expect(get).toHaveBeenCalledTimes(701);
      expect(new Set(get.mock.calls.flat()).size).toBe(701);
      return { result, run, d, get };
    }
    const normal = (await readAll(100)).result;
    const { result, run, d, get } = await readAll(200);
    expect(result.ledger_fingerprint).toBe(normal.ledger_fingerprint);
    expect(result.checks).toEqual(normal.checks);
    expect(result.findings).toEqual(normal.findings);
    expect(result.open_balances).toEqual(normal.open_balances);
    const handle = result.coverage!.coverage_handle!;
    expect((await run(handle, true)).coverage?.detail_reads?.attempted).toBe(0);
    d.journals[0].title = "Muudatus";
    expect((await run(handle, true)).coverage?.status).toBe("restart_required");
    expect(get).toHaveBeenCalledTimes(701);
  });

  it("bounds larger batches across all sources and resumes an outstanding sale offset", async () => {
    const { d, api, run } = completeBatch(200, 200);
    d.journals.push({ ...d.journals[0], id: 92200, operation_type: "SETTLEMENT",
      effective_date: "2032-12-30", clients_id: d.sales![0].clients_id });
    Object.assign(api.journals, { listAll: async () => d.journals.map((j, i) => i < 200 ? { ...j, postings: [] } : j),
      get: async (id: number) => d.journals.find(j => j.id === id)! });
    const saleGet = vi.fn(async () => ({ ...d.sales![0], settlements: [] }));
    Object.assign(api.saleInvoices, { get: saleGet });
    const a = await run();
    expect(a.coverage).toMatchObject({ status: "pending", detail_reads: { attempted: 400, total_limit: 400 },
      sources: { sales_offsets: { pending: 1 } } });
    expect(saleGet).not.toHaveBeenCalled();
    const b = await run(a.coverage!.coverage_handle);
    expect(b.coverage).toMatchObject({ status: "complete", detail_reads: { attempted: 1 } });
    expect(saleGet).toHaveBeenCalledTimes(1);
  });

  it("shows gaps alongside findings and the remaining follow-up window after all details are read", async () => {
    const { d, run } = completeBatch(1);
    d.asOf = "2033-01-03";
    d.vatHistory = undefined;
    d.sales![0].gross_price = 987;
    d.clients = null;
    const partial = projectYearCheck(await run(), "compact", 0);
    expect(partial.coverage_summary.read_status).toBe("incomplete");
    d.clients = [];
    const page = projectYearCheck(await run(), "compact", 0);
    expect(page.checks).toHaveLength(15);
    expect(Object.values(page.coverage_summary.check_counts).reduce((a,b) => a+b)).toBe(15);
    expect(page.coverage_summary).toMatchObject({ read_mode: "complete", read_status: "complete",
      followup_until: "2033-02-14", followup_through: "2033-01-03", followup_open: true });
    expect(page.coverage_summary.gap_checks).toContain(6);
    expect(page.checks.find(c => c.id === 6)?.next_evidence).toContain("KMD");
    expect(page.checks.some(c => c.status === "found" && c.next_evidence)).toBe(true);
  });

  it.each(["ENTRY", "INITIAL"] as const)("accepts a verified empty draft %s but keeps opening warnings", async operation_type => {
    const { d, api, run } = completeBatch(1);
    if (operation_type === "INITIAL") d.journals = d.journals.filter(j => j.operation_type !== "INITIAL");
    const draft = { ...d.journals[0], id: 92012, operation_type, registered: false, postings: [] };
    d.journals.push(draft);
    Object.assign(api.journals, { get: async () => operation_type === "INITIAL" ? draft :
      { ...draft, postings: [{ is_deleted: true }] } });
    const report = await run();
    expect(report.coverage).toMatchObject({ status: "complete", sources: { journals: { fetched: 1, unavailable: 0 } } });
    expect(report.period).not.toBeNull();
    if (operation_type === "INITIAL") {
      expect(report.checks.flatMap(c => c.gaps ?? [])).toContainEqual(expect.stringContaining("Algbilansi kanne 92012"));
    }
  });
  it("still rejects a registered journal with no postings", async () => {
    const { d, api, run } = completeBatch(1);
    const empty = { ...d.journals[0], id: 92012, registered: true, postings: [] };
    d.journals.push(empty);
    Object.assign(api.journals, { get: async () => ({ ...empty, postings: [{ is_deleted: true }] }) });
    expect((await run()).coverage?.sources.journals).toMatchObject({ unavailable: 1, failures: [{ id: 92012, reason: "no_lines" }] });
  });
  it("expires a complete review independently of the reporting date", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const { run } = completeBatch(1);
      const first = await run();
      time.mockReturnValue(30 * 60_000);
      expect((await run(first.coverage!.coverage_handle)).coverage?.status).toBe("restart_required");
    } finally { time.mockRestore(); }
  });
  it("reads 155 headers with 162 lines exactly once and distinguishes source identity from evidence", async () => {
    const { d, run, get } = completeBatch(155);
    get.mockImplementation(async id => ({ ...d.purchases![id - 80100],
      items: Array.from({ length: id < 80107 ? 2 : 1 }, () => ({ custom_title: "Paber" })) }));
    const a = await run();
    expect(a.coverage).toMatchObject({ status: "pending", sources: {
      purchases_period: { required: 155, fetched: 100, pending: 55, item_count: 107 },
    } });
    const handle = a.coverage!.coverage_handle!;
    expect((await run(handle, true)).ledger_fingerprint).toBe(a.ledger_fingerprint);
    expect(get).toHaveBeenCalledTimes(100);
    const b = await run(handle);
    expect(b.coverage).toMatchObject({ status: "complete", source_fingerprint: a.coverage!.source_fingerprint,
      sources: { purchases_period: { fetched: 155, pending: 0, item_count: 162 } } });
    expect(b.ledger_fingerprint).not.toBe(a.ledger_fingerprint);
    expect(b.purchase_details_missing).toBe(0);
    expect(get.mock.calls.flat()).toEqual(d.purchases!.map(i => i.id));
    d.purchases![0].gross_price = 123;
    expect((await run(handle)).coverage?.status).toBe("restart_required");
    d.purchases![0].gross_price = 1;
    d.assetThreshold = 500;
    expect((await run(handle)).coverage?.status).toBe("restart_required");
  });

  it("keeps mismatched, deleted and rate-limited invoices visible and retries without losing progress", async () => {
    const { d, get, run } = completeBatch(8);
    const raw = { ...d.purchases![0], items: [{ custom_title: "Paber" }] };
    get.mockRejectedValueOnce({ status: 429 }).mockResolvedValueOnce({ ...raw, is_deleted: true })
      .mockResolvedValueOnce({ ...raw, id: 777 });
    const a = await run();
    expect(a.coverage?.sources.purchases_period).toMatchObject({ pending: 3, fetched: 2, unavailable: 3,
      failures: [{ id: 80100, reason: "rate_limited" }, { id: 80101, reason: "deleted" }, { id: 80102, reason: "mismatch" }] });
    expect((await run(a.coverage!.coverage_handle)).coverage?.status).toBe("complete");
    expect(get).toHaveBeenCalledTimes(11);
  });

  it("waits for all missing postings before running checks", async () => {
    const { d, api, run } = completeBatch(101);
    const get = vi.fn(async (id: number) => d.journals.find(j => j.id === id)!);
    Object.assign(api.journals, { listAll: async () => d.journals.map(j => ({ ...j, postings: [] })), get });
    const a = await run();
    expect(a.ledger_fingerprint).toBeNull();
    expect(a.coverage?.sources.journals).toMatchObject({ pending: d.journals.length - 100, fetched: 100 });
    const b = await run(a.coverage!.coverage_handle);
    expect(b.ledger_fingerprint).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(d.journals.length);
  });

  it("finds a December service described only on a January invoice line", async () => {
    const { d, get, run } = completeBatch(1);
    const i = d.purchases![0];
    i.journal_date = i.create_date = "2033-01-09";
    d.journals.find(j => j.operations_id === i.id)!.effective_date = i.journal_date;
    get.mockResolvedValueOnce({ ...i, items: [{ custom_title: "Teenus 2032-12" }] });
    const report = await run();
    expect(report.coverage).toMatchObject({ cutoff_until: "2033-02-14",
      sources: { purchases_period: { required: 0 }, purchases_followup: { required: 1, fetched: 1 } } });
    expect(report.findings.some(f => f.code === "period_mismatch")).toBe(true);
  });
});

describe("GET list evidence", () => {
  it("samples only the 20 largest expenses without policy and summarises the skipped invoices once", async () => {
    const { d, full, get } = purchaseBatch(130);
    d.purchases!.reverse();
    const report = await full();
    expect(get.mock.calls.flat()).toEqual(d.purchases!.slice(0, 20).map(p => p.id));
    expect(report.purchase_details_missing).toBe(110);
    expect(report.checks.find(c => c.id === 12)?.gaps).toEqual([expect.stringContaining("110")]);
  });
  it("combines policy, dated VAT and multiple-account suppliers without duplicate reads", async () => {
    const { d, full, get } = purchaseBatch(6);
    d.assetThreshold = 6;
    const rows = d.journals.filter(j => j.operation_type === "PURCHASE_INVOICE");
    d.clients!.push({ ...d.clients![0], id: 71083, cl_code_country: "DEU" }, { ...d.clients![0], id: 71084 });
    d.accounts.push(account(81111, "Sisendkäibemaks", "Varad"));
    d.purchases![0].clients_id = 71083;
    rows[1].postings[0].accounts_id = 81111;
    for (const n of [2,3]) d.purchases![n].clients_id = 71084;
    rows[3].postings[0].accounts_id = 81007;
    await full();
    expect(get.mock.calls.flat().sort()).toEqual([80100,80101,80102,80103,80105]);
    get.mockClear();
    d.vatHistory = undefined;
    await full();
    expect(get.mock.calls.flat().sort()).toEqual([80102,80103,80105]);
  });
  it("does not starve two small comparable purchases behind a hundred larger single-account bills", async () => {
    const { d, full, get } = purchaseBatch(102);
    const rows = d.journals.filter(j => j.operation_type === "PURCHASE_INVOICE");
    d.purchases![0].clients_id = d.purchases![1].clients_id = 71084;
    d.purchases![0].net_price = d.purchases![0].gross_price = 2;
    rows[0].postings.forEach(p => { p.amount = 2; });
    rows[0].postings[0].accounts_id = 81007;
    get.mockImplementation(async id => ({ ...d.purchases!.find(i => i.id === id)!, items: [{ custom_title: "Mobiilside" }] }));
    expect((await full()).findings.find(f => f.code === "purchase_classification"))
      .toMatchObject({ purchase_ids: [80100, 80101] });
    expect(get.mock.calls.flat()).toHaveLength(22);
    expect(get.mock.calls.flat()).toEqual(expect.arrayContaining([80100, 80101]));
  });
  it("prioritises a small foreign supply even when many expense invoices reach the policy limit", async () => {
    const { d, full, get } = purchaseBatch(101);
    d.assetThreshold = 2;
    d.vatHistory![0].status = "none";
    d.clients!.push({ ...d.clients![0], id: 71083, cl_code_country: "DEU" });
    d.purchases![0].clients_id = 71083;
    d.purchases![0].vat_price = 0;
    get.mockImplementation(async id => ({ ...d.purchases!.find(i => i.id === id)!,
      items: [{ custom_title: "Pilveteenus", total_net_price: id - 80099 }] }));
    const result = await full();
    expect(get.mock.calls[0]).toEqual([80100]);
    expect(result.findings.some(f => f.code === "foreign_service_review")).toBe(true);
    expect(result.purchase_details_missing).toBe(1);
  });
  it("ages the read-only VAT cache against the supplied observation day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-clock-"));
    try {
      vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
      const d = yearScenario("clean");
      d.vatHistory = undefined;
      const { api, full } = fixture(d);
      const vat_number = "EE000000009";
      Object.assign(api.readonly, { getVatInfo: async () => ({ vat_number }) });
      writeFileSync(join(dir, "limited-vat.json"), JSON.stringify([{ kind: "emta_lookup", vat_number,
        key: "emta_lookup:" + vat_number, looked_up_at: "2033-06-22T00:00:00Z", evidence: { kind: "success",
          registration: { vat_number, limited: false, registered_on: "2031-02-05", decision_on: "2031-02-01" } } }]));
      const stale = await full();
      expect(stale.checks.find(c => c.id === 6)?.status).toBe("could_not_check");
      expect(stale.answered_count).toBe(0);
      d.asOf = "2033-06-23";
      const fresh = await full();
      expect(fresh.checks.find(c => c.id === 6)?.status).toBe("clean");
      expect(fresh.answered_count).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("uses only dated bound VAT evidence without binding a legacy decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-vat-"));
    try {
      vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
      const data = yearScenario("clean");
      data.vatHistory = undefined;
      const { api, full } = fixture(data);
      Object.assign(api.readonly, { getVatInfo: async () => ({ vat_number: "EE000000000" }) });
      const path = join(dir, "limited-vat.json");
      expect((await full()).checks.find(c => c.id === 6)?.status).toBe("could_not_check");
      const setting = { kind: "status", key: "company_vat_status", status: "full", effective_from: "2031-01-01" };
      for (const vat_number of [undefined, "EE000000001", "EE000000000"]) {
        const content = JSON.stringify([{ ...setting, vat_number }]);
        writeFileSync(path, content);
        const report = await full();
        expect(report.checks.find(c => c.id === 6)?.status).toBe(vat_number === "EE000000000" ? "clean" : "could_not_check");
        expect(report.answered_count).toBe(vat_number === "EE000000000" ? 1 : 0);
        expect(readFileSync(path, "utf8")).toBe(content);
      }
      expect(readdirSync(dir)).toEqual(["limited-vat.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("counts a saved VAT fact only for overlapping dates, reopens on number change and never hides differences", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-fact-"));
    try {
      vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
      const d = yearScenario("planted");
      const { api, full } = fixture(d);
      const current = { vat_number: "EE000000007" };
      Object.assign(api.readonly, { getVatInfo: async () => current });
      const path = join(dir, "limited-vat.json");
      const save = (effective_from: string) => writeFileSync(path, JSON.stringify([{ ...current,
        kind: "status", key: "company_vat_status", status: "full", effective_from }]));
      save(d.period.from);
      const explicit = await full();
      expect(explicit.answered_count).toBe(0);
      d.vatHistory = undefined;
      const remembered = await full();
      expect(remembered.answered_count).toBe(1);
      expect(remembered.findings).toEqual(explicit.findings);
      expect(remembered.findings).toContainEqual(expect.objectContaining({ code: "closing_result_mismatch", level: "error" }));
      const batch = purchaseBatch(1);
      batch.d.vatHistory = undefined;
      batch.d.clients![0].cl_code_country = "DEU";
      batch.d.purchases![0].items = [{ custom_title: "Pilveteenus", total_net_price: 1, reversed_vat_id: 1 }];
      Object.assign(batch.api.readonly, { getVatInfo: async () => current });
      const changed = await batch.full();
      expect(changed.answered_count).toBe(1);
      expect(changed.findings.find(f => f.code === "reverse_vat_review")).toMatchObject({ amounts: { difference: -0.24 } });
      current.vat_number = "EE000000008";
      const reopened = await full();
      expect(reopened.answered_count).toBe(0);
      expect(reopened.checks.find(c => c.id === 6)?.status).toBe("could_not_check");
      save(d.end);
      expect((await full()).answered_count).toBe(1);
      save("2033-01-01");
      expect((await full()).answered_count).toBe(0);
      d.asOf = "2032-05-04";
      save("2032-05-05");
      expect((await full()).answered_count).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("bounds purchase reads, ignores mismatched detail and does not mutate list rows", async () => {
    const { api, full, d: data } = purchaseBatch(120);
    data.assetThreshold = 1;
    const get = vi.fn(async () => ({ ...data.purchases![0], id: 1, items: [{ custom_title: "ÄRA_KUVA" }] }));
    Object.assign(api.purchaseInvoices, { get });
    const result = await full();
    expect(get).toHaveBeenCalledTimes(result.purchase_detail_get_limit);
    expect(result.purchase_detail_get_limit).toBeGreaterThan(0);
    expect(result.purchase_detail_get_limit).toBeLessThanOrEqual(100);
    expect(result.purchase_details_missing).toBe(120);
    expect(data.purchases!.every(i => i.items === undefined)).toBe(true);
  });
  it("keeps payment references from matching purchase detail for VAT dating", async () => {
    const data = yearScenario("clean");
    data.clients![0].cl_code_country = "DEU";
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
    expect(result.answered_count).toBe(0);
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
    expect((await fixture(data).full()).checks.filter(c => c.gaps.length || c.pending)).toEqual([]);
    data.journals.at(-1)!.effective_date = data.end;
    const result = await fixture(data).full();
    expect(result.checks.filter(c => c.pending?.includes("71301")).map(c => c.id)).toEqual([2, 4, 5, 6, 7, 11]);
    // A draft alone never hides that the confirmed entries were checked.
    expect(result.checks.filter(c => c.gaps.length)).toEqual([]);
    expect(result.checks.find(c => c.id === 5)).toMatchObject({ status: "clean_except_pending" });
    data.journals.at(-1)!.postings = [{ accounts_id: 81010, amount: 5, type: "C" }];
    const dividend = await fixture(data).full();
    expect(dividend.checks.filter(c => c.pending).map(c => c.id)).toEqual([2, 3, 7, 9, 11]);
    // "Not applicable" would deny the waiting entry.
    expect(dividend.checks.find(c => c.id === 9)).toMatchObject({ status: "clean_except_pending", reason: expect.any(String) });
    data.journals.pop();
    data.sales!.push({ ...data.sales![0], id: 71302, status: "PROJECT" });
    data.transactions!.push({ id: 71303, status: "PROJECT", date: data.end, accounts_id: 81001,
      accounts_dimensions_id: 81222, cl_currencies_id: "EUR", amount: 15, type: "D" });
    const drafts = await fixture(data).full();
    expect(drafts.checks.find(c => c.id === 5)!.pending).toContain("71302 (163.52 EUR)");
    expect(drafts.checks.find(c => c.id === 11)!.pending).toContain("71303 (15.00 EUR)");
    // Missing evidence still outranks a draft.
    data.purchases = null;
    expect((await fixture(data).full()).checks.find(c => c.id === 5))
      .toMatchObject({ status: "could_not_check", pending: expect.stringContaining("71303") });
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
    for (const c of result.checks.filter(c => [5, 7, 11].includes(c.id))) {
      expect(c.gaps.join()).toContain(String(entry.id));
      expect(c).toMatchObject({ status: "could_not_check", pending: expect.stringContaining("7250") });
    }
  });

  it("names large, unreadable and credit drafts whatever else is waiting, and never aborts", async () => {
    const data = yearScenario("clean");
    const draft = (id: number, gross_price: unknown, extra = {}) =>
      data.purchases!.push({ ...data.purchases![0], id, status: "PROJECT", gross_price, ...extra } as never);
    const text = async (check: number) => (await fixture(data).full()).checks.find(c => c.id === check)!.pending;
    for (let i = 0; i < 6; i++) draft(73501 + i, 1);
    draft(73510, "50000.00");
    draft(73511, -100);
    draft(73513, 90, { cl_currencies_id: "USD", base_gross_price: 77.5 });
    draft(73521, 80, { cl_currencies_id: "USD" });
    draft(73522, " ");
    draft(73523, 80, { cl_currencies_id: 978 });
    draft(73524, 80, { base_gross_price: 0 });
    draft(73525, "n/a");
    draft(73526, null);
    const unknown = [73521, 73522, 73523, 73524, 73525].map(id => `Ostuarve ${id} (summa teadmata)`).join(", ");
    expect(await text(5)).toBe("Kinnitamata on Ostuarve 73510 (50000.00 EUR), Ostuarve 73511 (-100.00 EUR), " +
      `Ostuarve 73513 (77.50 EUR), Ostuarve 73501 (1.00 EUR), Ostuarve 73502 (1.00 EUR), ${unknown}, ` +
      "veel 4, igaüks kuni 1.00 EUR, veel 1 teadmata summaga.");
    data.purchases = data.purchases!.filter(i => i.status !== "PROJECT");
    const tx = data.transactions![0];
    data.transactions!.push({ ...tx, id: 73530, status: "PROJECT", amount: 50000, base_amount: 0 });
    expect(await text(5)).toBe("Kinnitamata on Pangatehing 73530 (summa teadmata).");
    data.transactions!.pop();
    const sale = { ...data.sales![0], status: "PROJECT" as const, gross_price: 500 };
    data.sales!.push({ ...sale, id: 73531, sale_invoice_type: "CREDIT_INVOICE" }, { ...sale, id: 73532, sale_invoice_type: "CREDIT-INVOICE" });
    expect(await text(5)).toBe("Kinnitamata on Müügiarve 73532 (-500.00 EUR), Müügiarve 73531 (summa teadmata).");
    data.sales!.splice(-2);
    const entry = data.journals[1];
    data.journals.push({ ...entry, id: 73540, registered: false });
    expect(await text(11)).toBe("Kinnitamata on Kanne 73540 (163.52 EUR).");
    data.journals.at(-1)!.postings = entry.postings.map(p => ({ ...p, type: undefined })) as never;
    expect(await text(7)).toBe("Kinnitamata on Kanne 73540 (summa teadmata).");
    data.journals.at(-1)!.postings = [];
    const empty = await fixture(data).full();
    expect(empty.checks.filter(c => c.pending).map(c => [c.id, c.status])).toEqual([[7, "clean_except_pending"]]);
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
