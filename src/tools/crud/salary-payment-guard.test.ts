import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransactionsApi } from "../../api/transactions.api.js";
import { cache } from "../../api/base-resource.js";
import { createAccountDistributionGuard } from "../../equity-journal-policy.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { registerJournalTools, type BatchConfirmJournalsPayload } from "./journals.js";
import { registerTransactionTools } from "./transactions.js";
import { HttpError, type HttpClient } from "../../http-client.js";
import { wrapUntrustedOcr } from "../../mcp-json.js";
import { buildCamtDescriptionWithMetadata } from "../../camt/duplicate-identity.js";
import { bankReferenceClipped } from "../../bank-transaction-create.js";
import { salaryPaymentEvidence } from "../../banking/salary-payment.js";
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
  /** An upstream error the register PATCH throws (e.g. the account-binding 409). */
  registerError?: () => Error | undefined;
}

interface ToolResult { content: Array<{ text: string }>; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

function harness(setup: Setup = {}) {
  const chart = setup.chart ?? STANDARD_CHART;
  const rows = new Map((setup.rows ?? []).map(row => [row.id!, structuredClone(row)]));
  const journalStore = new Map<number, Journal>([...(setup.ledger ?? []), ...(setup.drafts ?? [])].map(j => [j.id!, structuredClone(j)]));
  const writes: string[] = [];
  const bodies: unknown[] = [];
  // The chart behind a 10-minute cache: a plain read keeps the cached copy, `fresh` re-reads (as ReferenceDataApi).
  let chartState = chart;
  let cachedChart: Account[] | undefined;
  const client = {
    cacheNamespace: "salary-guard-test",
    get: vi.fn(async (path: string) => {
      const match = /^\/transactions\/(\d+)$/.exec(path);
      return match ? structuredClone(rows.get(Number(match[1]))) : undefined;
    }),
    post: vi.fn(async (path: string) => { writes.push(`POST ${path}`); return { code: 200, messages: [] }; }),
    patch: vi.fn(async (path: string, body?: unknown) => {
      const refused = /\/register$/.test(path) ? setup.registerError?.() : undefined;
      if (refused) throw refused;
      writes.push(`PATCH ${path}`);
      bodies.push(body);
      const match = /^\/transactions\/(\d+)$/.exec(path);
      if (match && body && typeof body === "object") Object.assign(rows.get(Number(match[1]))!, body);
      return { code: 200, messages: [] };
    }),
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
    update: vi.fn(async (id: number, body: Partial<Journal>) => {
      writes.push(`journal update ${id}`);
      Object.assign(journalStore.get(id)!, body);
      return { code: 200, messages: [] };
    }),
    confirm: vi.fn(async (id: number) => { writes.push(`journal confirm ${id}`); journalStore.get(id)!.registered = true; return { code: 200, messages: [] }; }),
  };
  const api = {
    transactions,
    journals,
    readonly: {
      getAccounts: vi.fn(async (options?: { fresh?: boolean }) => {
        if (cachedChart === undefined || options?.fresh === true) cachedChart = structuredClone(chartState);
        return cachedChart;
      }),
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
  return {
    call, writes, bodies, journals: journalStore, rows, api,
    setChart: (next: Account[]) => { chartState = next; },
  };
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
    // Third route (owner run 2026-12-20): a payment in another month than the payout.
    expect(String(payload(result).next_action)).toContain("„Lisa käsitsi”");
    expect(String(payload(result).owner_sentence_et)).toContain("kuupäevaga väljamakse kuus");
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

// Astra r2 (2026-12-18): the review's payroll-ext probes, at the tool boundary with exact ids and zero forbidden writes.
describe("astra r2: an edit cannot reopen registration and deletion", () => {
  it("update_transaction keeps the reviewed head on a narrative edit; registration and deletion stay refused", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE, { bank_account_name: "Mari Test" })] });
    const updated = await h.call("update_transaction", { id: 5, data: { description: "Mari Test" } });
    expect(updated.isError).not.toBe(true);
    expect(h.bodies).toEqual([{ description: "WISE:TRANSFER-123 [wise_reviewed] palk Mari Test [source_direction=OUT]" }]);
    expect(payload(await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] })))
      .toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", salary_evidence: ["wise_owner_answer_salary"] });
    expect(payload(await h.call("delete_transaction", { id: 5 }))).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja" });
    expect(h.writes).toEqual(["PATCH /transactions/5"]);
  });

  it("update_transaction refuses a pasted owner answer token with zero writes", async () => {
    const h = harness({ rows: [bankRow(5, SALARY_WISE)], ledger: [accrual(2610, 100)] });
    const pasted = await h.call("update_transaction", { id: 5, data: { description: "[wise_reviewed] [wise_purpose=advance_or_other] palk" } });
    expect(payload(pasted)).toMatchObject({ category: "owner_answer_marker_conflict" });
    // A row without a reviewed head cannot gain one either.
    const plain = harness({ rows: [bankRow(6, SUPPLIER_WISE)] });
    expect(payload(await plain.call("update_transaction", { id: 6, data: { description: "[wise_reviewed] palk" } })))
      .toMatchObject({ category: "owner_answer_marker_conflict" });
    expect(payload(await h.call("delete_transaction", { id: 5 }))).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja" });
    expect([...h.writes, ...plain.writes]).toEqual([]);
  });

  it("update_transaction refuses removing the only payroll wording; a neutral correction that keeps it passes", async () => {
    const h = harness({ rows: [bankRow(5, "Palk märts"), bankRow(6, "Palk märts")] });
    expect(payload(await h.call("update_transaction", { id: 5, data: { description: "March payment" } })))
      .toMatchObject({ category: "salary_evidence_would_be_removed" });
    expect(h.writes).toEqual([]);
    const kept = await h.call("update_transaction", { id: 6, data: { description: "Palk 03/2026" } });
    expect(kept.isError).not.toBe(true);
    expect(h.writes).toEqual(["PATCH /transactions/6"]);
  });

  it("update_journal refuses a text edit that keeps the payout and drops the salary title; a neutral draft still updates", async () => {
    const neutral = salaryJournal(2610, { id: 81, title: "Makse" });
    const h = harness({ drafts: [salaryJournal(), neutral] });
    expect(payload(await h.call("update_journal", { id: 80, data: { title: "March payment" } })))
      .toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", journal_id: 80 });
    expect(payload(await h.call("confirm_journal", { id: 80 }))).toMatchObject({ category: "payroll_payment_link_in_e_arveldaja" });
    expect(h.writes).toEqual([]);
    const other = await h.call("update_journal", { id: 81, data: { title: "Makse märts" } });
    expect(other.isError).not.toBe(true);
    expect(h.writes).toEqual(["journal update 81"]);
  });
});

describe("astra r2: journal linkage, chart state and refusal wording", () => {
  const camtRow = (narrative: string) => {
    const description = buildCamtDescriptionWithMetadata(narrative, {
      date: DATE, amount: 100, currency: "EUR", direction: "DBIT", counterparty_name: "Mari Test", bank_reference: "ABC123", description: narrative,
    });
    return bankRow(5, description!, { bank_account_name: "Mari Test", bank_ref_number: null });
  };
  const transferDraft = salaryJournal(2610, { title: "Transfer", document_number: "BANK:ABC123", clients_id: 77 });

  it("confirm_journal reads the signed CAMT br= of a row without a native bank reference", async () => {
    const h = harness({ rows: [camtRow("Palk")], drafts: [transferDraft] });
    expect(payload(await h.call("confirm_journal", { id: 80 })))
      .toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", salary_evidence: ["payroll_text"], evidence_transaction_ids: [5] });
    expect(h.writes).toEqual([]);
    const ordinary = harness({ rows: [camtRow("Arve 12")], drafts: [transferDraft] });
    const confirmed = await ordinary.call("confirm_journal", { id: 80 });
    expect(confirmed.isError).not.toBe(true);
    expect(ordinary.writes).toEqual(["journal confirm 80"]);
  });

  it("a disabled account named \"Võlad töövõtjatele\" does not shadow the active 2610", async () => {
    const chart = [
      ...STANDARD_CHART.map(a => a.id === 2610 ? { ...a, name_est: "Palgavõlad" } : a),
      { id: 2625, name_est: "Võlad töövõtjatele", account_type_est: "Kohustused", is_valid: true, is_disabled: true, allows_dimensions: false },
    ] as Account[];
    const h = harness({ chart, rows: [bankRow(5, SALARY_WISE)], drafts: [salaryJournal()] });
    expect(payload(await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2610, amount: 100 }] })))
      .toMatchObject({ account_number: "2610" });
    expect(payload(await h.call("confirm_journal", { id: 80 }))).toMatchObject({ account_number: "2610" });
    expect(h.writes).toEqual([]);
  });

  it("a chart change inside the reference cache still refuses: the write decision reads the chart fresh", async () => {
    const before = [...STANDARD_CHART.map(a => a.id === 2610 ? { ...a, name_est: "Palgavõlad" } : a),
      { id: 2625, name_est: "Muud võlad", account_type_est: "Kohustused", is_valid: true, allows_dimensions: false }] as Account[];
    const h = harness({ chart: before, rows: [bankRow(5, SALARY_WISE)] });
    await h.api.readonly.getAccounts();
    h.setChart(before.map(a => a.id === 2610 ? { ...a, name_est: "Muud võlad" } : a.id === 2625 ? { ...a, name_est: "Võlad töövõtjatele" } : a));
    expect(payload(await h.call("confirm_transaction", { id: 5, distributions: [{ related_table: "accounts", related_id: 2625, amount: 100 }] })))
      .toMatchObject({ category: "payroll_payment_link_in_e_arveldaja", account_number: "2625" });
    expect(h.writes).toEqual([]);
  });

  it("an amount-only refusal keeps the deletion refused but its advice conditional", async () => {
    const h = harness({ rows: [bankRow(5, "Invoice payment", { clients_id: 88 })], ledger: [accrual()] });
    const refused = payload(await h.call("delete_transaction", { id: 5 }));
    expect(refused).toMatchObject({ salary_evidence: ["payroll_guidance"], payroll_guidance_basis: "amount_equals_open_balance" });
    expect(String(refused.error)).toContain("may be a salary payment");
    expect(String(refused.next_action)).not.toMatch(/Märgi makstuks|Mark as paid/);
    expect(String(refused.owner_sentence_et)).toMatch(/^Summa kattub maksmata palgaga/);
    expect(String(refused.next_action)).toContain("another month than the payout");
    expect(h.writes).toEqual([]);
    // Explicit evidence keeps the definite wording.
    const explicit = harness({ rows: [bankRow(6, SALARY_WISE)] });
    expect(String(payload(await explicit.call("delete_transaction", { id: 6 })).owner_sentence_et)).toMatch(/^See on palgamakse/);
  });
});

describe("astra r2: the account-binding 409 recipe", () => {
  const refusal = (account: number) => () => new HttpError("409", 409, "PATCH", "/transactions/5/register", {
    upstream_detail: wrapUntrustedOcr(`The account ${account} has not been allowed to be reconciled ([1020])!`),
  });
  const confirm = async (h: ReturnType<typeof harness>, distributions: unknown[]) => {
    try {
      await h.call("confirm_transaction", { id: 5, distributions });
      return undefined;
    } catch (error) {
      return error as { journal_recipe?: unknown; next_action?: string };
    }
  };
  const chart = [...STANDARD_CHART, { id: 5230, name_est: "Kulud", account_type_est: "Kulud", is_valid: true, allows_dimensions: false }] as Account[];

  it("a salary row refused on another account gets the payroll route, never a journal-and-delete recipe", async () => {
    const h = harness({ chart, rows: [bankRow(5, SALARY_WISE)], registerError: refusal(5230) });
    const error = await confirm(h, [{ related_table: "accounts", related_id: 5230, amount: 100 }]);
    expect(error?.journal_recipe).toBeUndefined();
    expect(error?.next_action).toContain("Personal → Väljamaksete arvestus");
    expect(error?.next_action).not.toContain("delete unconfirmed bank row");
  });

  it("a split or a mismatched account gets no single-account recipe; one full allocation to the refused account does", async () => {
    const split = harness({ chart, rows: [bankRow(5, SUPPLIER_WISE)], registerError: refusal(5230) });
    const splitError = await confirm(split, [
      { related_table: "accounts", related_id: 5230, amount: 20 }, { related_table: "accounts", related_id: 5000, amount: 80 },
    ]);
    expect(splitError?.journal_recipe).toBeUndefined();
    expect(splitError?.next_action).toContain("split");
    const mismatch = harness({ chart, rows: [bankRow(5, SUPPLIER_WISE)], registerError: refusal(5230) });
    expect((await confirm(mismatch, [{ related_table: "accounts", related_id: 5000, amount: 100 }]))?.journal_recipe).toBeUndefined();
    const single = harness({ chart, rows: [bankRow(5, SUPPLIER_WISE)], registerError: refusal(5230) });
    expect((await confirm(single, [{ related_table: "accounts", related_id: 5230, amount: 100 }]))?.journal_recipe)
      .toMatchObject({ transaction_id: 5, account_number: "5230" });
  });
});

describe("astra r2: the payee copy is not a salary declaration", () => {
  it("deletes a supplier draft named \"Palk OÜ\" (the importer's payee copy), keeps one whose reference says salary", async () => {
    const h = harness({ rows: [
      bankRow(5, "WISE:TRANSFER-124 Palk OÜ [source_direction=OUT]", { bank_account_name: "Palk OÜ", ref_number: "INV-72" }),
      bankRow(6, "WISE:TRANSFER-125 Palk OÜ [source_direction=OUT]", { bank_account_name: "Palk OÜ", ref_number: "palk 03/2026" }),
    ] });
    expect((await h.call("delete_transaction", { id: 5 })).isError).not.toBe(true);
    expect(payload(await h.call("delete_transaction", { id: 6 }))).toMatchObject({ salary_evidence: ["payroll_text"] });
    expect(h.writes).toEqual(["DELETE /transactions/5"]);
  });
});

describe("astra r2 (B3): a narrative edit keeps the clipped reference's weave", () => {
  const CLIPPED = "WISE:TRANSFER-123 Long Payee 12345678901234567894 Arve nr XYZ-10 [source_direction=OUT]";
  const clippedRow = () => bankRow(9001, CLIPPED, { amount: 300, clients_id: 8, ref_number: "12345678901234567894" });

  it("re-weaves the stored continuation into the new description, so the prefix stays marked as cut", async () => {
    const h = harness({ rows: [clippedRow()] });
    expect((await h.call("update_transaction", { id: 9001, data: { description: "Machinery lease" } })).isError).not.toBe(true);
    const stored = h.rows.get(9001)!;
    expect(stored.description).toBe("WISE:TRANSFER-123 Machinery lease 12345678901234567894 Arve nr XYZ-10 [source_direction=OUT]");
    expect(bankReferenceClipped(stored)).toBe(true);
  });

  it("refuses a description that leaves no room for the continuation; a new complete reference needs none", async () => {
    const h = harness({ rows: [clippedRow(), clippedRow()].map((row, index) => ({ ...row, id: 9001 + index })) });
    expect(payload(await h.call("update_transaction", { id: 9001, data: { description: "x".repeat(100) } })))
      .toMatchObject({ category: "reference_weave_would_be_lost" });
    expect(h.writes).toEqual([]);
    const replaced = await h.call("update_transaction", { id: 9002, data: { description: "Machinery lease", ref_number: "XYZ-10" } });
    expect(replaced.isError).not.toBe(true);
    expect(h.writes).toEqual(["PATCH /transactions/9002"]);
  });
});

// Astra final B6: preserving the reviewed Wise head uses description space; a newly supplied over-cap reference that
// then no longer fits used to be stored as its bare 20-character prefix (a "complete" reference to the invoice matcher,
// and payroll wording at its end gone). The edit is refused instead.
describe("astra final (B6): a new over-cap reference must survive in full", () => {
  const head = (name: string) => `WISE:TRANSFER-123 [wise_reviewed] ${name} [source_direction=OUT]`;
  const LONG = "Northern European Agricultural Machinery Leasing Company AS";

  it.each([
    ["an invoice reference", LONG, "Payment under the annual business equipment maintenance contract", "12345678901234567894 Arve nr XYZ-10"],
    ["salary wording", "Eve Näidis", "Payment under the current employment contract for February 2026", "February 2026 personal payment - salary"],
  ])("refuses %s that does not fit next to the reviewed head, with no PATCH", async (_label, name, description, ref_number) => {
    const h = harness({ rows: [bankRow(9001, head(name), { amount: 300, clients_id: 8, bank_account_name: name })] });
    const result = await h.call("update_transaction", { id: 9001, data: { description, ref_number } });
    expect(payload(result)).toMatchObject({ category: "reference_weave_would_be_lost" });
    expect(payload(result).next_action).toContain("Shorten the narrative");
    expect(h.writes).toEqual([]);
  });

  it("stores the same reference in full once the narrative leaves room, so the evidence survives", async () => {
    const h = harness({ rows: [bankRow(9001, head("Eve Näidis"), { amount: 300, clients_id: 8, bank_account_name: "Eve Näidis" })] });
    const ref_number = "February 2026 personal payment - salary";
    const result = await h.call("update_transaction", { id: 9001, data: { description: "February contract", ref_number } });
    expect(result.isError).not.toBe(true);
    const stored = h.rows.get(9001)!;
    expect(stored.description).toContain(ref_number);
    expect(stored.ref_number).toBe(ref_number.slice(0, 20));
    expect(salaryPaymentEvidence(stored).explicitSalary).toBe(true);
  });

  it("a reference within the cap, or one the description already carries in full, is unaffected", async () => {
    const h = harness({ rows: [
      bankRow(9001, head(LONG), { amount: 300, clients_id: 8, bank_account_name: LONG }),
      bankRow(9002, head("Eve Näidis"), { amount: 300, clients_id: 8, bank_account_name: "Eve Näidis" }),
    ] });
    expect((await h.call("update_transaction", { id: 9001, data: { description: "Payment under the annual business equipment maintenance contract", ref_number: "XYZ-10" } })).isError).not.toBe(true);
    const long = "12345678901234567894 Arve nr XYZ-10";
    expect((await h.call("update_transaction", { id: 9002, data: { description: `Machinery ${long}`, ref_number: long } })).isError).not.toBe(true);
    expect(h.writes).toEqual(["PATCH /transactions/9001", "PATCH /transactions/9002"]);
  });
});
