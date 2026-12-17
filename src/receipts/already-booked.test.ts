import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoice } from "../types/api.js";
import {
  findAttachedInvoice, MAX_ATTACHMENT_CHECKS, MAX_ATTACHMENT_READS, newAttachmentCheckBudget,
  type AttachmentCheckBudget, type AttachmentCheckOutcome,
} from "./already-booked.js";
import { receiptAttachmentDigestStore, sha256OfBase64 } from "./attachment-digest-store.js";

// Live 2026-12-17: every document_user PUT gives the invoice a new base_document_files_id (also for identical
// bytes) and the download is byte-identical to the upload. So a stored record of the same invoice and attachment
// id names the current bytes without a download; only downloads spend MAX_ATTACHMENT_CHECKS, fresh reads spend
// MAX_ATTACHMENT_READS. Each reuse test is paired with the veto it must not weaken.

const DATE = "2026-03-10";
const receiptBytes = (i: number) => `receipt pdf ${i}`;
const base64 = (text: string) => Buffer.from(text).toString("base64");
const shaOf = (text: string) => sha256OfBase64(base64(text));
const invoiceId = (i: number) => 1000 + i;
const fileId = (i: number) => 5000 + i;

/** Receipt i is booked on invoice 1000 + i (number R-i, gross 10 + i, attachment id 5000 + i). */
const invoiceOf = (i: number): PurchaseInvoice => ({
  id: invoiceId(i), number: `R-${i}`, clients_id: 7, client_name: "Supplier", status: "CONFIRMED",
  gross_price: 10 + i, create_date: DATE, base_document_files_id: fileId(i),
}) as PurchaseInvoice;

interface Ledger {
  invoices: Map<number, PurchaseInvoice>;
  /** The attachment bytes each invoice carries now. */
  bytes: Map<number, string>;
  getErrors: Map<number, Error>;
  gets: number[];
  downloads: number[];
}

function ledgerOf(count: number): Ledger {
  const ids = Array.from({ length: count }, (_, i) => i);
  return {
    invoices: new Map(ids.map(i => [invoiceId(i), invoiceOf(i)])),
    bytes: new Map(ids.map(i => [invoiceId(i), receiptBytes(i)])),
    getErrors: new Map(), gets: [], downloads: [],
  };
}

const apiOf = (ledger: Ledger) => ({ purchaseInvoices: {
  invalidateListCache: () => {},
  get: async (id: number) => {
    ledger.gets.push(id);
    const error = ledger.getErrors.get(id);
    if (error) throw error;
    return structuredClone(ledger.invoices.get(id));
  },
  getDocument: async (id: number) => {
    ledger.downloads.push(id);
    return { name: "doc.pdf", contents: base64(ledger.bytes.get(id) ?? "") };
  },
} }) as unknown as ApiContext;

/** The receipt-batch record of receipt i on its invoice; `id` null = an upload-time record (no attachment id). */
function record(i: number, id: number | null, sha256 = shaOf(receiptBytes(i)), entity = invoiceId(i)) {
  receiptAttachmentDigestStore.upsert([{
    sha256, entity: "purchase_invoice", entity_id: entity, base_document_files_id: id,
    number: `R-${i}`, clients_id: 7, gross_price: 10 + i, recorded_at: "2026-10-01T00:00:00.000Z",
  }]);
}
const stored = () => receiptAttachmentDigestStore.read() ?? [];

/** One shape per decision: the invoice found, the invoices left unresolved, or none. */
const decision = (outcome: AttachmentCheckOutcome) => outcome.kind === "attached"
  ? { kind: "attached", invoices: [outcome.invoice.invoice_id] }
  : outcome.kind === "incomplete" ? { kind: "incomplete", invoices: outcome.unexamined_invoice_ids } : { kind: "none", invoices: [] };

/** Check receipts `order` in that order with one shared run budget; decisions by receipt. */
async function checkAll(ledger: Ledger, order: readonly number[], budget: AttachmentCheckBudget = newAttachmentCheckBudget()) {
  const listed = [...ledger.invoices.values()];
  const decisions = new Map<number, ReturnType<typeof decision>>();
  for (const i of order) {
    decisions.set(i, decision(await findAttachedInvoice(apiOf(ledger), listed, shaOf(receiptBytes(i)), `R-${i}`,
      { backfill: true, budget, grossAndDate: { gross: 10 + i, date: DATE } })));
  }
  return new Map([...decisions].sort(([a], [b]) => a - b));
}
const range = (count: number) => Array.from({ length: count }, (_, i) => i);

let rulesDir: string;
let previousRulesDir: string | undefined;
function freshStore() {
  if (rulesDir) rmSync(rulesDir, { recursive: true, force: true });
  rulesDir = mkdtempSync(join(tmpdir(), "attachment-id-reuse-"));
  process.env.EARVELDAJA_RULES_DIR = rulesDir;
  receiptAttachmentDigestStore.reset();
}
beforeEach(() => {
  previousRulesDir = process.env.EARVELDAJA_RULES_DIR;
  freshStore();
});
afterEach(() => {
  if (previousRulesDir === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = previousRulesDir;
  receiptAttachmentDigestStore.reset();
  rmSync(rulesDir, { recursive: true, force: true });
});

describe("attachment-id reuse: a record of the invoice's current attachment id spends no download", () => {
  it("regression (live 2026-12-16): 30 booked receipts with records of their current attachment ids → zero downloads, all attached", async () => {
    const ledger = ledgerOf(30);
    for (const i of range(30)) record(i, fileId(i));
    const decisions = await checkAll(ledger, range(30));
    expect([...decisions.values()].filter(entry => entry.kind !== "attached")).toEqual([]);
    expect([...decisions].every(([i, entry]) => entry.invoices[0] === invoiceId(i))).toBe(true);
    expect(ledger.downloads).toEqual([]);
    // One fresh read per invoice: the run cache serves every later receipt.
    expect(ledger.gets.sort((a, b) => a - b)).toEqual(range(30).map(invoiceId));
  });

  it("veto: the same receipts recorded without attachment ids download as before: 20 attached, the rest held, never none", async () => {
    const ledger = ledgerOf(30);
    for (const i of range(30)) record(i, null);
    const decisions = await checkAll(ledger, range(30));
    expect(ledger.downloads).toHaveLength(MAX_ATTACHMENT_CHECKS);
    expect([...decisions.values()].filter(entry => entry.kind === "attached")).toHaveLength(20);
    expect([...decisions].filter(([, entry]) => entry.kind === "incomplete").map(([i, entry]) => [i, entry.invoices]))
      .toEqual(range(10).map(k => [20 + k, [invoiceId(20 + k)]]));
    expect([...decisions.values()].some(entry => entry.kind === "none")).toBe(false);
    // Every download proved its bytes: the records now carry the attachment ids, so the next run downloads nothing.
    const next = ledgerOf(30);
    const again = await checkAll(next, range(30));
    expect(next.downloads.length).toBe(10);
    expect([...again.values()].every(entry => entry.kind === "attached")).toBe(true);
    const third = ledgerOf(30);
    await checkAll(third, range(30));
    expect(third.downloads).toEqual([]);
  });

  it("a backfill candidate (no hint of these bytes) is proved from any stored record of its current attachment id", async () => {
    const ledger = ledgerOf(2);
    // No record of receipt 0's bytes (no hint). Invoice 1001, moved into receipt 0's gross window, has a record of
    // its current attachment under receipt 1's bytes, so receipt 0 reaches it through its backfill table only.
    record(1, fileId(1));
    ledger.invoices.set(invoiceId(1), { ...invoiceOf(1), gross_price: 10 });
    const outcome = await findAttachedInvoice(apiOf(ledger), [...ledger.invoices.values()], shaOf(receiptBytes(0)), "R-0",
      { backfill: true, budget: newAttachmentCheckBudget(), grossAndDate: { gross: 10, date: DATE } });
    // 1000 has no record: downloaded (its bytes are receipt 0's); 1001 is read from its record (receipt 1's bytes).
    expect(decision(outcome)).toEqual({ kind: "attached", invoices: [invoiceId(0)] });
    expect(ledger.downloads).toEqual([invoiceId(0)]);
  });
});

describe("vetoes the reuse must not weaken", () => {
  it("replaced attachment (fresh read shows a new id, other bytes) → downloaded, not reused: none, the hint dropped", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    ledger.invoices.set(invoiceId(0), { ...invoiceOf(0), base_document_files_id: 7777 });
    ledger.bytes.set(invoiceId(0), "replacement bytes");
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "none", invoices: [] });
    expect(ledger.downloads).toEqual([invoiceId(0)]);
    expect(stored().some(entry => entry.sha256 === shaOf(receiptBytes(0)))).toBe(false);
  });

  it("control: replaced by the same bytes (new id) → downloaded, attached, the record refreshed to the new id", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    ledger.invoices.set(invoiceId(0), { ...invoiceOf(0), base_document_files_id: 7777 });
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "attached", invoices: [invoiceId(0)] });
    expect(ledger.downloads).toEqual([invoiceId(0)]);
    expect(stored()).toEqual([expect.objectContaining({ sha256: shaOf(receiptBytes(0)), base_document_files_id: 7777 })]);
  });

  it("two records of the same attachment id naming different bytes prove nothing: the download decides", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    record(0, fileId(0), shaOf("conflicting bytes"));
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "attached", invoices: [invoiceId(0)] });
    expect(ledger.downloads).toEqual([invoiceId(0)]);
  });

  it("a hint whose invoice's current id is recorded with other bytes → none without a download; the hint is kept (no download proved it stale)", async () => {
    const ledger = ledgerOf(1);
    record(0, 4444); // older upload of these bytes
    record(0, fileId(0), shaOf("current bytes")); // the current attachment's record
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "none", invoices: [] });
    expect(ledger.downloads).toEqual([]);
    expect(stored().some(entry => entry.sha256 === shaOf(receiptBytes(0)) && entry.base_document_files_id === 4444)).toBe(true);
  });

  it.each([
    ["invalidated", (ledger: Ledger) => ledger.invoices.set(invoiceId(0), { ...invoiceOf(0), status: "INVALIDATED" })],
    ["deleted (404)", (ledger: Ledger) => ledger.getErrors.set(invoiceId(0), new HttpError("not found", 404, "GET", "/purchase_invoices/1000"))],
    ["deleted (409 No such object.)", (ledger: Ledger) => ledger.getErrors.set(invoiceId(0),
      new HttpError("gone", 409, "GET", "/purchase_invoices/1000", { upstream_not_found: true }))],
    ["attachment removed", (ledger: Ledger) => ledger.invoices.set(invoiceId(0), { ...invoiceOf(0), base_document_files_id: null } as unknown as PurchaseInvoice)],
  ] as const)("a record of the current id on an invoice %s → as before: not attached, the record dropped, no download", async (_label, change) => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    change(ledger);
    const outcome = await findAttachedInvoice(apiOf(ledger), [], shaOf(receiptBytes(0)), undefined, { backfill: false, budget: newAttachmentCheckBudget() });
    expect(outcome.kind).toBe("none");
    expect(ledger.downloads).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it("a backfill candidate whose fresh read answers 404 stays unresolved, as before (the list showed it live)", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0), shaOf("other receipt"));
    ledger.getErrors.set(invoiceId(0), new HttpError("not found", 404, "GET", "/purchase_invoices/1000"));
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
  });

  it("a failed fresh read is unresolved and keeps the record, never reused", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    ledger.getErrors.set(invoiceId(0), new HttpError("unavailable", 503, "GET", "/purchase_invoices/1000"));
    const decisions = await checkAll(ledger, [0]);
    expect(decisions.get(0)).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
    expect(stored()).toHaveLength(1);
  });
});

describe("a hint whose invoice the (cached) list no longer shows", () => {
  // Only a fresh read proves a hinted invoice deleted or voided; missing from the list alone, an unexamined hint
  // still holds the file.
  it.each([
    ["the downloads are spent", (budget: AttachmentCheckBudget) => { budget.remaining = 0; }, (_ledger: Ledger) => {}],
    ["the read cap is spent", (budget: AttachmentCheckBudget) => { budget.reads = MAX_ATTACHMENT_READS; }, (_ledger: Ledger) => {}],
    ["its fresh read fails", (_budget: AttachmentCheckBudget) => {},
      (ledger: Ledger) => ledger.getErrors.set(invoiceId(0), new HttpError("unavailable", 503, "GET", "/purchase_invoices/1000"))],
  ] as const)("%s → held naming it, never none, the record kept", async (_label, spend, change) => {
    const ledger = ledgerOf(1);
    record(0, null);
    change(ledger);
    const budget = newAttachmentCheckBudget();
    spend(budget);
    const outcome = await findAttachedInvoice(apiOf(ledger), [], shaOf(receiptBytes(0)), "R-0", { backfill: true, budget });
    expect(decision(outcome)).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
    expect(stored()).toHaveLength(1);
  });

  it("control: read fresh and proved deleted (404) → none, the record dropped", async () => {
    const ledger = ledgerOf(1);
    record(0, null);
    ledger.getErrors.set(invoiceId(0), new HttpError("not found", 404, "GET", "/purchase_invoices/1000"));
    const outcome = await findAttachedInvoice(apiOf(ledger), [], shaOf(receiptBytes(0)), "R-0", { backfill: true, budget: newAttachmentCheckBudget() });
    expect(outcome.kind).toBe("none");
    expect(stored()).toEqual([]);
  });
});

describe("order independence (metamorphic)", () => {
  // 30 receipts: 0–23 recorded on their current ids, 24–26 replaced since (new id, other bytes), 27–29 recorded
  // without ids. Six downloads in all, inside the budget, so every permutation must decide alike.
  async function scenario(order: readonly number[]) {
    freshStore();
    const ledger = ledgerOf(30);
    for (const i of range(30)) record(i, i >= 27 ? null : fileId(i));
    for (const i of [24, 25, 26]) {
      ledger.invoices.set(invoiceId(i), { ...invoiceOf(i), base_document_files_id: 8000 + i });
      ledger.bytes.set(invoiceId(i), `replacement ${i}`);
    }
    const decisions = await checkAll(ledger, order);
    return { decisions: [...decisions], downloads: [...ledger.downloads].sort((a, b) => a - b) };
  }

  it("every file-order permutation gives the same decisions and downloads the same invoices", async () => {
    const forward = range(30);
    let seed = 7;
    const shuffled = () => [...forward].sort(() => ((seed = (seed * 16807) % 2147483647) % 3) - 1);
    const orders = [forward, [...forward].reverse(), shuffled(), shuffled(), shuffled()];
    const expected = await scenario(forward);
    expect(expected.downloads).toEqual([24, 25, 26, 27, 28, 29].map(invoiceId));
    expect(expected.decisions.filter(([, entry]) => entry.kind === "none").map(([i]) => i)).toEqual([24, 25, 26]);
    expect(expected.decisions.filter(([, entry]) => entry.kind === "attached")).toHaveLength(27);
    for (const order of orders.slice(1)) expect(await scenario(order)).toEqual(expected);
  });
});

describe("read cap (MAX_ATTACHMENT_READS) and spent downloads", () => {
  it("read cap spent → the candidate stays unexamined (incomplete), never none, and is not read", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    const budget = newAttachmentCheckBudget();
    budget.reads = MAX_ATTACHMENT_READS;
    const decisions = await checkAll(ledger, [0], budget);
    expect(decisions.get(0)).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
    expect(ledger.gets).toEqual([]);
  });

  it("control: one read left → read and proved from its record, attached", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    const budget = newAttachmentCheckBudget();
    budget.reads = MAX_ATTACHMENT_READS - 1;
    const decisions = await checkAll(ledger, [0], budget);
    expect(decisions.get(0)).toEqual({ kind: "attached", invoices: [invoiceId(0)] });
    expect(ledger.gets).toEqual([invoiceId(0)]);
  });

  it("downloads spent: a candidate needing a download stays unresolved and is not read again by a later file", async () => {
    const ledger = ledgerOf(1);
    const budget = newAttachmentCheckBudget();
    budget.remaining = 0;
    const listed = [...ledger.invoices.values()];
    const check = () => findAttachedInvoice(apiOf(ledger), listed, shaOf(receiptBytes(0)), "R-0", { backfill: true, budget });
    expect(decision(await check())).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
    expect(decision(await check())).toEqual({ kind: "incomplete", invoices: [invoiceId(0)] });
    expect(ledger.gets).toEqual([invoiceId(0)]);
    expect(ledger.downloads).toEqual([]);
  });

  it("control: downloads spent, the candidate's current id is recorded → attached without a download", async () => {
    const ledger = ledgerOf(1);
    record(0, fileId(0));
    const budget = newAttachmentCheckBudget();
    budget.remaining = 0;
    const decisions = await checkAll(ledger, [0], budget);
    expect(decisions.get(0)).toEqual({ kind: "attached", invoices: [invoiceId(0)] });
    expect(ledger.downloads).toEqual([]);
  });
});
