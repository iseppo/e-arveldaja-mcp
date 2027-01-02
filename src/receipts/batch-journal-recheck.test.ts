import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { clearRuntimeCaches } from "../cache-control.js";
import { parseDocument } from "../document-parser.js";
import { createReceiptBatchOperations } from "./batch-operations.js";
import { readRunJournals, recheckedJournals } from "./journal-recheck.js";
import type { Journal } from "../types/api.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../document-parser.js", () => ({ parseDocument: vi.fn() }));

// P4: one whole journal read at the start of execute, then a fresh ±35-day read around each receipt before its create.
const JOURNALS = 1200;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "receipt-recheck-"));
  vi.stubEnv("EARVELDAJA_ALLOWED_PATHS", dir);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network is off in tests"); }));
  clearRuntimeCaches();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearRuntimeCaches();
});

const day = (offset: number) => new Date(Date.UTC(2024, 0, 1) + offset * 86_400_000).toISOString().slice(0, 10);

function world(receipts: number) {
  const ledger = new FakeRikLedger({
    companyName: "Synthetic Own OÜ",
    bankAccounts: [{ dimensionId: 100, accountsId: 1020, iban: "EE997700000000000001", name: "Pank" }],
    accounts: [{ id: 4000, name: "Kulud" }, { id: 2310, name: "Võlad tarnijatele", type: "Kohustused" }, { id: 1510, name: "Käibemaks", type: "Varad" }],
    clients: [],
  });
  ledger.reference.purchaseArticles.length = 0;
  ledger.reference.purchaseArticles.push({ id: 1, name_est: "Muud kulud", name_eng: "Other", accounts_id: 4000, level: 2, cl_account_groups: ["Kulud"] });
  const journal = (id: number, date: string, fields: Record<string, unknown> = {}) => ledger.journals.set(id, {
    id, number: id, title: `Kanne ${id}`, effective_date: date, registered: true, is_deleted: false, operation_type: "ENTRY", operations_id: null,
    document_number: null, cl_currencies_id: "EUR", clients_id: null, base_document_files_id: null,
    postings: [{ id: id * 10, journals_id: id, accounts_id: 4000, type: "D", amount: 1, base_amount: 1 }, { id: id * 10 + 1, journals_id: id, accounts_id: 2310, type: "C", amount: 1, base_amount: 1 }],
    ...fields,
  } as never);
  // About one journal a day over 2024-01-01 … 2026-11.
  for (let i = 0; i < JOURNALS; i++) journal(i + 1, day(Math.floor(i * 1050 / JOURNALS)));
  for (let i = 0; i < receipts; i++) {
    const code = String(10000020 + i);
    ledger.addClient(`Tarnija ${i} OÜ`, code);
    writeFileSync(join(dir, `a${i}.pdf`), `receipt ${i}`);
  }
  // The batch parses a private copy, so the receipt is known by its bytes.
  vi.mocked(parseDocument).mockImplementation(async path => texts.get(Number(readFileSync(String(path), "utf8").replace("receipt ", "")))!);
  const texts = new Map(Array.from({ length: receipts }, (_, i) => [i, parsed([
    `Tarnija ${i} OÜ`, `Registrikood ${10000020 + i}`, `Invoice number: PX77${i}`, "Invoice date: 05.11.2026", "Due date: 12.11.2026",
    "Teenus", `Kokku ilma KM-ta ${140 + i},00`, "KM 0% 0,00", `Tasuda kokku EUR ${140 + i},00`,
  ])] as const));
  let gets: string[] = [];
  const get = ledger.client.get.bind(ledger.client);
  ledger.client.get = (async (path: string, params?: Record<string, unknown>) => {
    gets.push(`${path.split("?")[0]!.replace(/\/\d+(?=\/|$)/g, "/:id")}${params?.start_date ? " range" : ""}`);
    return get(path, params as never);
  }) as typeof ledger.client.get;
  /** Runs once, right after this run's first purchase invoice is created. */
  let afterFirstCreate: (() => void) | undefined;
  const post = ledger.client.post.bind(ledger.client);
  ledger.client.post = (async (path: string, body?: unknown) => {
    const result = await post(path, body as never);
    if (path === "/purchase_invoices") { afterFirstCreate?.(); afterFirstCreate = undefined; }
    return result;
  }) as typeof ledger.client.post;
  const operations = createReceiptBatchOperations(ledger.api, createTestRuntimeSafetyContext());
  const base = { resolvedFolderPath: dir, accountsDimensionsId: 100, ownCompanyName: "Synthetic Own OÜ", legacyExecuteCreate: false, directoryAccessOptions: {} } as const;
  return {
    ledger, journal,
    async run(onFirstCreate?: () => void) {
      const dry = await operations.runBatch({ ...base, executionMode: "dry_run", dryRun: true });
      if (!dry.ok) throw new Error(JSON.stringify(dry));
      expect(dry.value.results.filter(row => row.status !== "dry_run_preview").map(row => [row.status, row.error, row.notes])).toEqual([]);
      gets = [];
      afterFirstCreate = onFirstCreate;
      const executed = await operations.runBatch({ ...base, executionMode: "create", dryRun: false,
        approvedManifest: dry.value.manifest, planHandle: dry.value.planHandles!.create });
      if (!executed.ok) throw new Error(JSON.stringify(executed));
      return { results: executed.value.results, gets };
    },
  };
}

function parsed(lines: string[]) {
  return { text: lines.join("\n"), pageCount: 1, result: { pages: [{ pageNum: 1, width: 595, height: 842, text: lines.join("\n"),
    textItems: lines.map((text, i) => ({ text, x: 40, y: 40 + i * 18, width: 200, height: 12 })) }] } } as never;
}

describe("receipt batch journal recheck before each create (P4)", () => {
  it("reads the whole journal list once per execute and only the date window per receipt", async () => {
    const count = async (receipts: number) => {
      clearRuntimeCaches();
      const { results, gets } = await world(receipts).run();
      expect(results.map(row => row.status)).toEqual(Array.from({ length: receipts }, () => "created"));
      return { total: gets.length, whole: gets.filter(path => path === "/journals").length, window: gets.filter(path => path === "/journals range").length };
    };
    const two = await count(2);
    const five = await count(5);
    // 1200 journals are 12 full pages and the empty 13th that RIK announces at a multiple of 100. That empty page is
    // read second and the others after it, so only page 1 is read again at the end: 14 GETs.
    // (That every row arrives is swept in base-resource.test.ts.) Before P4 every receipt walked the list again.
    expect([two.whole, five.whole]).toEqual([14, 14]);
    expect([two.window, five.window]).toEqual([2, 5]);
    expect((five.total - two.total) / 3).toBe(4);
  });

  it.each([
    ["its number on a journal", { document_number: "PX771" }, "referencing_journal_ids"],
    ["the same cash outflow", { postings: [
      { id: 90001, journals_id: 9000, accounts_id: 4000, type: "D", amount: 141, base_amount: 141 },
      { id: 90002, journals_id: 9000, accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount: 141, base_amount: 141 }] }, "possible_duplicate_journal_ids"],
  ])("a journal someone else enters during the run, dated in the window, still holds the next receipt: %s", async (_name, fields, key) => {
    const w = world(2);
    const { results } = await w.run(() => w.journal(9000, "2026-11-04", fields));
    expect(results.map(row => row.status)).toEqual(["created", "needs_review"]);
    expect(results[1]).toMatchObject({ [key]: [9000] });
    expect(w.ledger.invoices.purchases.size).toBe(1);
  });

  it("stops every later create when the fresh read shows a journal in another state than the run's whole read", async () => {
    const w = world(3);
    w.journal(9000, "2026-11-04", { registered: false });
    const { results } = await w.run(() => w.journal(9000, "2026-11-04", { registered: true }));
    expect(results.map(row => row.status)).toEqual(["created", "needs_review", "needs_review"]);
    for (const row of results.slice(1)) expect(row.notes.join("\n")).toContain("ledger_reads_disagree");
    expect(w.ledger.invoices.purchases.size).toBe(1);
  });
});

describe("recheckedJournals", () => {
  const journal = (id: number, effective_date: string, fields: Partial<Journal> = {}): Journal =>
    ({ id, effective_date, registered: true, is_deleted: false, operation_type: "ENTRY", cl_currencies_id: "EUR", ...fields }) as Journal;
  const reader = (whole: Journal[], fresh: Journal[]) => {
    const list = vi.fn(async (range?: { start_date: string; end_date: string }) => range ? fresh : whole);
    return { listAll: list, listAllWithPostings: list };
  };
  const ids = (journals: Journal[]) => journals.map(row => row.id);

  it("keeps the whole read outside the window, adds new records inside it and carries them to the next receipt", async () => {
    const journals = reader([journal(1, "2024-05-01"), journal(2, "2026-11-01")], [journal(2, "2026-11-01"), journal(3, "2026-11-04")]);
    const reads = await readRunJournals(journals);
    expect(ids(await recheckedJournals(journals, reads, "2026-11-05", new Set()).listAll())).toEqual([1, 2, 3]);
    expect(journals.listAll).toHaveBeenLastCalledWith({ start_date: "2026-10-01", end_date: "2026-12-10" });
    expect(ids([...reads.whole.listAll!])).toEqual([1, 2, 3]);
    expect(reads.disagree).toBeUndefined();
  });

  it("does not call the run's own confirmed bank transaction a disagreement, but any other registration is one", async () => {
    const bank = (registered: boolean) => journal(5, "2026-11-04", { operation_type: "TRANSACTION", operations_id: 77, registered });
    for (const [own, disagree] of [[new Set([77]), undefined], [new Set<number>(), true]] as const) {
      const journals = reader([bank(false)], [bank(true)]);
      const reads = await readRunJournals(journals);
      await recheckedJournals(journals, reads, "2026-11-05", own).listAllWithPostings();
      expect(reads.disagree).toBe(disagree);
    }
  });

  it("reads the whole list for the receipt when the run's own whole read failed", async () => {
    const listAll = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue([journal(1, "2024-05-01")]);
    const journals = { listAll, listAllWithPostings: vi.fn().mockResolvedValue([]) };
    const reads = await readRunJournals(journals);
    expect(ids(await recheckedJournals(journals, reads, "2026-11-05", new Set()).listAll())).toEqual([1]);
    expect(listAll).toHaveBeenLastCalledWith();
  });
});
