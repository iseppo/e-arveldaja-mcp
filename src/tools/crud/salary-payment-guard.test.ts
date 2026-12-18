import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransactionsApi } from "../../api/transactions.api.js";
import { cache } from "../../api/base-resource.js";
import { createAccountDistributionGuard } from "../../equity-journal-policy.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { registerJournalTools, type BatchConfirmJournalsPayload } from "./journals.js";
import { registerTransactionTools } from "./transactions.js";
import type { HttpClient } from "../../http-client.js";
import type { ApiContext } from "./shared.js";
import type { Account, Journal, Posting, Transaction } from "../../types/api.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn(() => true) }));

// B5 (owner decision 2026-12-17): explicit salary evidence + the payroll liability → refused at the tool,
// zero API writes; everything else that touches the liability proceeds with an advisory warning.

const DATE = "2026-03-20";
const BANK_DIM = 100;
const STANDARD_CHART: Account[] = [
  { id: 2610, name_est: "Võlad töövõtjatele", account_type_est: "Kohustused", is_valid: true, allows_dimensions: false },
  { id: 1020, name_est: "Pank", account_type_est: "Varad", is_valid: true, allows_dimensions: true },
  { id: 1360, name_est: "Arveldused aruandvate isikutega", account_type_est: "Varad", is_valid: true, allows_dimensions: false },
  { id: 5000, name_est: "Kulud", account_type_est: "Kulud", is_valid: true, allows_dimensions: false },
] as Account[];
// A renumbered payroll liability: 2625 carries the name, 2610 is an unrelated liability.
const RENUMBERED_CHART: Account[] = [
  ...STANDARD_CHART.filter(a => a.id !== 2610),
  { id: 2625, name_est: "Võlad töövõtjatele", account_type_est: "Kohustused", is_valid: true, allows_dimensions: false },
  { id: 2610, name_est: "Muud võlad", account_type_est: "Kohustused", is_valid: true, allows_dimensions: false },
] as Account[];

const SALARY_WISE = "WISE:TRANSFER-123 [wise_reviewed] palk Mari Test [source_direction=OUT]";
const SUPPLIER_WISE = "WISE:TRANSFER-124 Supplier OÜ [source_direction=OUT]";

function bankRow(id: number, description: string, extra: Partial<Transaction> = {}): Transaction {
  return {
    id, date: DATE, amount: 100, clients_id: 77, type: "C", accounts_dimensions_id: BANK_DIM, cl_currencies_id: "EUR",
    status: "PROJECT", is_deleted: false, description, ...extra,
  };
}

interface Setup {
  chart?: Account[];
  rows?: Transaction[];
  /** Registered payroll accruals (credit on the liability), for the payroll-guidance evidence. */
  ledger?: Journal[];
  drafts?: Journal[];
}

interface ToolResult { content: Array<{ text: string }>; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

function harness(setup: Setup = {}) {
  const chart = setup.chart ?? STANDARD_CHART;
  const rows = new Map((setup.rows ?? []).map(row => [row.id!, structuredClone(row)]));
  const journalStore = new Map<number, Journal>([...(setup.ledger ?? []), ...(setup.drafts ?? [])].map(j => [j.id!, structuredClone(j)]));
  const writes: string[] = [];
  const client = {
    cacheNamespace: "salary-guard-test",
    get: vi.fn(async (path: string) => {
      const match = /^\/transactions\/(\d+)$/.exec(path);
      return match ? structuredClone(rows.get(Number(match[1]))) : undefined;
    }),
    post: vi.fn(async (path: string) => { writes.push(`POST ${path}`); return { code: 200, messages: [] }; }),
    patch: vi.fn(async (path: string) => { writes.push(`PATCH ${path}`); return { code: 200, messages: [] }; }),
    delete: vi.fn(async (path: string) => { writes.push(`DELETE ${path}`); return { code: 200, messages: [] }; }),
  } as unknown as HttpClient;
  const transactions = new TransactionsApi(client);
  transactions.listAll = async () => [...rows.values()].map(row => structuredClone(row));
  const journals = {
    connectionFingerprint: "salary-guard-test",
    get: vi.fn(async (id: number) => structuredClone(journalStore.get(id)!)),
    listAll: vi.fn(async () => [...journalStore.values()].map(j => structuredClone(j))),
    listAllWithPostings: vi.fn(async () => [...journalStore.values()].map(j => structuredClone(j))),
    invalidateListCache: vi.fn(),
    invalidateItemCache: vi.fn(),
    create: vi.fn(async (body: Journal) => {
      writes.push("journal create");
      const id = 900 + journalStore.size;
      journalStore.set(id, { ...structuredClone(body), id, registered: false, is_deleted: false });
      return { code: 200, messages: [], created_object_id: id };
    }),
    update: vi.fn(async (id: number) => { writes.push(`journal update ${id}`); return { code: 200, messages: [] }; }),
    confirm: vi.fn(async (id: number) => { writes.push(`journal confirm ${id}`); journalStore.get(id)!.registered = true; return { code: 200, messages: [] }; }),
  };
  const api = {
    transactions,
    journals,
    readonly: {
      getAccounts: vi.fn(async () => chart),
      getAccountDimensions: vi.fn(async () => [{ id: BANK_DIM, accounts_id: 1020, is_deleted: false, title_est: "LHV" }]),
      getBankAccounts: vi.fn(async () => [{ id: 1, accounts_dimensions_id: BANK_DIM, account_no: "EE111", iban_code: "EE111" }]),
      getInvoiceInfo: vi.fn(async () => ({ invoice_company_name: "Test OÜ" })),
    },
    saleInvoices: { listAll: vi.fn(async () => []) },
    purchaseInvoices: { listAll: vi.fn(async () => []) },
  };
  const context = api as unknown as ApiContext;
  const runtime = createTestRuntimeSafetyContext();
  transactions.setAccountDistributionGuard(createAccountDistributionGuard(context, runtime));
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => { tools.set(name, handler); } };
  registerJournalTools(server as never, context, runtime);
  registerTransactionTools(server as never, context, runtime);
  const call = (name: string, args: Record<string, unknown>) => tools.get(name)!(args);
  return { call, writes, journals: journalStore };
}

const payload = (result: ToolResult) => parseToolPayload<Record<string, unknown>>(result.content[0]!.text);
const payrollPosting = (accounts_id: number, type: "D" | "C", amount = 100): Posting => ({ accounts_id, type, amount });
const salaryJournal = (liability = 2610, extra: Partial<Journal> = {}): Journal => ({
  id: 80, effective_date: DATE, registered: false, is_deleted: false, title: "Palk", cl_currencies_id: "EUR",
  postings: [payrollPosting(liability, "D"), { accounts_id: 1020, accounts_dimensions_id: BANK_DIM, type: "C", amount: 100 }],
  ...extra,
});
const accrual = (liability = 2610, amount = 100): Journal => ({
  id: 60, effective_date: "2026-03-01", registered: true, is_deleted: false, clients_id: 77,
  postings: [payrollPosting(liability, "C", amount), payrollPosting(5000, "D", amount)],
});

beforeEach(() => cache.invalidate());

describe("B5 confirm_transaction: salary payment to the payroll liability", () => {
  it("refuses the Wise salary answer to 2610 with zero writes and names the payroll route", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({
      category: "payroll_payment_link_in_e_arveldaja", account_number: "2610", salary_evidence: ["wise_owner_answer_salary"], mutation_occurred: false,
    });
    expect(String(payload(result).next_action)).toContain("Personal → Väljamaksete arvestus");
    expect(h.writes).toEqual([]);
  });

  it("refuses before an explicit client write: no client PATCH either", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE, { clients_id: null })] });
    const result = await h.call("confirm_transaction", {
      id: 5, clients_id: 77, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }],
    });
    expect(payload(result)).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja" });
    expect(h.writes).toEqual([]);
  });

  it("refuses payroll wording in the reference and an amount that equals the open payroll (payroll_guidance)", async () => {
    const byReference = harness({ rows: [bankRow(5, "Ülekanne [source_direction=OUT]", { ref_number: "Palk 03/2026" })] });
    const referenced = await byReference.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] });
    expect(payload(referenced)).toMatchObject({ salary_evidence: ["payroll_text"] });
    expect(byReference.writes).toEqual([]);

    const byGuidance = harness({ rows: [bankRow(5, SUPPLIER_WISE)], ledger: [accrual()] });
    const guided = await byGuidance.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] });
    expect(payload(guided)).toMatchObject({ salary_evidence: ["payroll_guidance"] });
    expect(byGuidance.writes).toEqual([]);
  });

  it("registers the same row to a non-liability account", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 5000, amount: 100 }] });
    expect(result.isError).not.toBe(true);
    expect(h.writes).toEqual(["PATCH /transactions/5/register"]);
  });

  it("registers a row without salary evidence to 2610 with an advisory warning naming the payroll guidance", async () => {
    const h = harness({ rows: [bankRow(5, SUPPLIER_WISE)] });
    const result = await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] });
    expect(result.isError).not.toBe(true);
    expect(h.writes).toEqual(["PATCH /transactions/5/register"]);
    expect(result.content[0]!.text).toContain("payroll liability 2610");
    expect(result.content[0]!.text).toContain("Personal → Väljamaksete arvestus");
  });

  it("guards a renumbered liability 2625 and leaves the unrelated 2610 on that chart alone", async () => {
    const h = harness({ chart: RENUMBERED_CHART, rows: [bankRow(5, SALARY_WISE), bankRow(6, SALARY_WISE)] });
    const refused = await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2625, amount: 100 }] });
    expect(payload(refused)).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", account_number: "2625" });
    expect(h.writes).toEqual([]);
    const ordinary = await h.call("confirm_transaction", { id: 6, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] });
    expect(ordinary.isError).not.toBe(true);
    expect(ordinary.content[0]!.text).not.toContain("payroll liability");
    expect(h.writes).toEqual(["PATCH /transactions/6/register"]);
  });
});

describe("B5 delete_transaction / batch_delete_transactions", () => {
  it("keeps a salary row: refused with zero writes", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("delete_transaction", { id: 5 });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", transaction_id: 5, mutation_occurred: false });
    expect(h.writes).toEqual([]);
  });

  it("keeps a row that gets payroll guidance (amount equals the open payroll)", async () => {
    const h = harness({ rows: [bankRow(5, SUPPLIER_WISE)], ledger: [accrual()] });
    expect(payload(await h.call("delete_transaction", { id: 5 }))).toMatchObject({ salary_evidence: ["payroll_guidance"] });
    expect(h.writes).toEqual([]);
  });

  it("deletes a non-salary draft", async () => {
    const h = harness({ rows: [bankRow(6, SUPPLIER_WISE)] });
    const result = await h.call("delete_transaction", { id: 6 });
    expect(result.isError).not.toBe(true);
    expect(h.writes).toEqual(["DELETE /transactions/6"]);
  });

  it("batch: holds only the salary row and deletes its ordinary sibling", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE), bankRow(6, SUPPLIER_WISE)] });
    const out = payload(await h.call("batch_delete_transactions", { ids: [5, 6], reason: "cleanup" }));
    expect(out).toMatchObject({ deleted_count: 1, held_count: 1 });
    expect(out.results).toEqual([
      expect.objectContaining({ id: 5, status: "held_salary_payment", category: "payroll_payment_link_in_e_arveldaja" }),
      expect.objectContaining({ id: 6, status: "deleted" }),
    ]);
    expect(h.writes).toEqual(["DELETE /transactions/6"]);
  });
});

describe("B5 journals: D payroll liability / C bank", () => {
  const createArgs = (title: string, liability = 2610, extra: Record<string, unknown> = {}) => ({
    effective_date: DATE, title, clients_id: 77,
    postings: [{ type: "D", accounts_id: liability, amount: 100 }, { type: "C", accounts_id: 1020, accounts_dimensions_id: BANK_DIM, amount: 100 }],
    ...extra,
  });

  it("create_journal refuses payroll wording in the title with zero writes", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("create_journal", createArgs("Palk"));
    expect(payload(result)).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", salary_evidence: ["journal_payroll_text"] });
    expect(h.writes).toEqual([]);
  });

  it("create_journal refuses a neutral title whose WISE: document number names the salary row", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("create_journal", createArgs("Makse", 2610, { document_number: "WISE:TRANSFER-123" }));
    expect(payload(result)).toMatchObject({ salary_evidence: ["wise_owner_answer_salary"], evidence_transaction_ids: [5] });
    expect(h.writes).toEqual([]);
  });

  it("create_journal refuses a BANK: document number naming a row with payroll wording in its reference", async () => {
    const h = harness({ rows: [bankRow(7, "Ülekanne [source_direction=OUT]", { bank_ref_number: "REF-9", ref_number: "Palk 03/2026" })] });
    const result = await h.call("create_journal", createArgs("Makse", 2610, { document_number: "BANK:REF-9" }));
    expect(payload(result)).toMatchObject({ salary_evidence: ["payroll_text"], evidence_transaction_ids: [7] });
    expect(h.writes).toEqual([]);
  });

  it("create_journal books a neutral D 2610 / C bank with an advisory warning", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)] });
    const result = await h.call("create_journal", createArgs("Makse"));
    expect(result.isError).not.toBe(true);
    expect(h.writes).toEqual(["journal create"]);
    expect(result.content[0]!.text).toContain("payroll liability 2610");
  });

  it("leaves accruals, reclassifications and other debits alone", async () => {
    const h = harness();
    const accrualResult = await h.call("create_journal", {
      effective_date: DATE, title: "Palk märts", postings: [{ type: "D", accounts_id: 5000, amount: 100 }, { type: "C", accounts_id: 2610, amount: 100 }],
    });
    const reclass = await h.call("create_journal", {
      effective_date: DATE, title: "Palk", postings: [{ type: "D", accounts_id: 2610, amount: 100 }, { type: "C", accounts_id: 1360, amount: 100 }],
    });
    const expense = await h.call("create_journal", {
      effective_date: DATE, title: "Palk", postings: [{ type: "D", accounts_id: 5000, amount: 100 }, { type: "C", accounts_id: 1020, accounts_dimensions_id: BANK_DIM, amount: 100 }],
    });
    for (const result of [accrualResult, reclass, expense]) {
      expect(result.isError).not.toBe(true);
      expect(result.content[0]!.text).not.toContain("payroll liability");
    }
    expect(h.writes).toEqual(["journal create", "journal create", "journal create"]);
  });

  it("guards the renumbered liability 2625, not the unrelated 2610", async () => {
    const h = harness({ chart: RENUMBERED_CHART });
    expect(payload(await h.call("create_journal", createArgs("Palk", 2625)))).toMatchObject({ account_number: "2625" });
    expect(h.writes).toEqual([]);
    const other = await h.call("create_journal", createArgs("Palk", 2610));
    expect(other.isError).not.toBe(true);
    expect(h.writes).toEqual(["journal create"]);
  });

  it("confirm_journal and update_journal refuse a salary draft with zero writes", async () => {
    const h = harness({ drafts: [salaryJournal(), salaryJournal(2610, { id: 81, title: "Makse", postings: [payrollPosting(5000, "D"), { accounts_id: 1020, accounts_dimensions_id: BANK_DIM, type: "C", amount: 100 }] })] });
    expect(payload(await h.call("confirm_journal", { id: 80 }))).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", journal_id: 80 });
    const moved = await h.call("update_journal", {
      id: 81, data: { title: "Palk", postings: [{ type: "D", accounts_id: 2610, amount: 100 }, { type: "C", accounts_id: 1020, accounts_dimensions_id: BANK_DIM, amount: 100 }] },
    });
    expect(payload(moved)).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", journal_id: 81 });
    expect(h.writes).toEqual([]);
  });

  it("batch_confirm_journals holds only the salary journal and confirms its ordinary sibling", async () => {
    const ordinary = salaryJournal(2610, { id: 81, title: "Kulu", postings: [payrollPosting(5000, "D"), { accounts_id: 1020, accounts_dimensions_id: BANK_DIM, type: "C", amount: 100 }] });
    const h = harness({ drafts: [salaryJournal(), ordinary] });
    const out = parseToolPayload<BatchConfirmJournalsPayload>((await h.call("batch_confirm_journals", { ids: [80, 81], reason: "month end" })).content[0]!.text);
    expect(out).toMatchObject({ confirmed_count: 1, held_count: 1 });
    expect(out.results).toEqual([
      expect.objectContaining({ id: 80, status: "held_salary_payment", category: "payroll_payment_link_in_e_arveldaja" }),
      { id: 81, status: "confirmed" },
    ]);
    expect(h.writes).toEqual(["journal confirm 81"]);
  });
});
