import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes, loadMutant } from "../__fixtures__/boundary-mutation.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoice } from "../types/api.js";
import { receiptAttachmentDigestStore, sha256OfBase64 } from "./attachment-digest-store.js";

// Astra EV3 (I1 follow-on): the attachment-check limits that hold a receipt as
// attachment_check_incomplete, registered in CONSTANT_BOUNDARIES and
// mutation-checked (a copy of the module with the constant one higher or lower).

type AlreadyBooked = typeof import("./already-booked.js");
type OwnerBooking = typeof import("./owner-booking.js");

const bytesOf = (id: number) => Buffer.from(`%PDF attachment ${id}`).toString("base64");
const RECEIPT_ID = 100;

/** A fresh rules dir per probe: the attachment digest store lives there. */
async function withRulesDir<T>(body: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ev3-attachment-checks-"));
  const previous = process.env.EARVELDAJA_RULES_DIR;
  process.env.EARVELDAJA_RULES_DIR = dir;
  receiptAttachmentDigestStore.reset();
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.EARVELDAJA_RULES_DIR;
    else process.env.EARVELDAJA_RULES_DIR = previous;
    receiptAttachmentDigestStore.reset();
    rmSync(dir, { recursive: true, force: true });
  }
}

const purchase = (id: number, number: string, gross: number, create_date: string) =>
  ({ id, number, clients_id: 7, client_name: "Supplier", status: "CONFIRMED", gross_price: gross, base_document_files_id: 9000 + id, create_date }) as PurchaseInvoice;

/** Invoice `id` carries bytesOf(id). */
const invoicesApi = (invoices: PurchaseInvoice[]) => ({ purchaseInvoices: {
  invalidateListCache: () => {}, listAll: async () => invoices,
  get: async (id: number) => invoices.find(invoice => invoice.id === id),
  getDocument: async (id: number) => ({ name: "doc.pdf", contents: bytesOf(id) }),
} }) as unknown as ApiContext;

/** One shape for every outcome: the invoice found, or the invoices left unexamined. */
const decision = (outcome: Awaited<ReturnType<AlreadyBooked["findAttachedInvoice"]>>) => ({
  kind: outcome.kind,
  invoices: outcome.kind === "attached" ? [outcome.invoice.invoice_id] : outcome.kind === "incomplete" ? outcome.unexamined_invoice_ids : [],
});

describe("receipt attachment-check limits (EV3 constant boundaries)", () => {
  // `checks` downloads in one run: checks − 1 earlier receipts, each found on its own invoice by number (one
  // download each), then the receipt attached to invoice 100, found only by gross and date (one more).
  const budgetRun = (module: AlreadyBooked, checks: number) => withRulesDir(async () => {
    const fillers = Array.from({ length: checks - 1 }, (_, i) => purchase(i + 1, `FILL${i + 1}X`, 500 + i, "2026-01-05"));
    const target = purchase(RECEIPT_ID, "OTHER2026", 124, "2026-03-10");
    const invoices = [...fillers, target];
    const api = invoicesApi(invoices);
    const budget = module.newAttachmentCheckBudget();
    for (const filler of fillers) {
      const found = await module.findAttachedInvoice(api, invoices, sha256OfBase64(bytesOf(filler.id!)), filler.number, { backfill: true, budget });
      if (found.kind !== "attached") throw new Error(`filler ${filler.id}: ${found.kind}`);
    }
    const outcome = await module.findAttachedInvoice(api, invoices, sha256OfBase64(bytesOf(RECEIPT_ID)), undefined,
      { backfill: true, budget, grossAndDate: { gross: 124, date: "2026-03-10" } });
    return decision(outcome);
  });

  it("receipt_attachment_check_budget: the matching invoice as the 20th check is attached, as the 21st the receipt is held", async () => {
    const reach = await assertConstantBoundary("receipt_attachment_check_budget", edgeProbes<AlreadyBooked>("checks", [
      [20, 1, "inside", { kind: "attached", invoices: [RECEIPT_ID] }],
      [21, 1, "outside", { kind: "incomplete", invoices: [RECEIPT_ID] }],
    ], budgetRun));
    expect(reach.pairs).toHaveLength(1);
  });

  // The matching invoice is the `position`-th checked: the others are dated far from the receipt with another
  // gross, so none is prioritized and the check order is the list order.
  const ownerRun = (module: OwnerBooking, position: number) => withRulesDir(async () => {
    const others = Array.from({ length: position - 1 }, (_, i) => purchase(i + 1, `N-${i + 1}`, 999, "2026-03-01"));
    const result = await module.ownerPurchaseHold(invoicesApi([...others, purchase(RECEIPT_ID, "N-100", 124, "2026-03-01")]),
      sha256OfBase64(bytesOf(RECEIPT_ID)), { document_number: null, total: 124, journal_date: "2026-06-10" });
    return result?.code ?? null;
  });

  it("owner_attachment_check_budget: the invoice carrying the receipt as the 20th check is found, as the 21st the review stops", async () => {
    const reach = await assertConstantBoundary("owner_attachment_check_budget", edgeProbes<OwnerBooking>("matching invoice at check", [
      [20, 1, "inside", "owner_receipt_already_attached"],
      [21, 1, "outside", "owner_purchase_check_unavailable"],
    ], ownerRun));
    expect(reach.pairs).toHaveLength(1);
    const flipped = await loadMutant<OwnerBooking>("receipts/owner-booking.ts", "++checked > MAX_ATTACHMENT_CHECKS", "++checked >= MAX_ATTACHMENT_CHECKS");
    expect(await ownerRun(flipped, 20)).toBe("owner_purchase_check_unavailable");
  });

  // Four same-gross invoices dated 0..3 days from the receipt; the receipt is attached to the `position`-th nearest.
  const sameGrossRun = (module: AlreadyBooked, position: number) => withRulesDir(async () => {
    const invoices = Array.from({ length: 4 }, (_, i) => purchase(830 + i, `OTHER-${830 + i}`, 124, `2026-03-${String(10 + i).padStart(2, "0")}`));
    const outcome = await module.findAttachedInvoice(invoicesApi(invoices), invoices, sha256OfBase64(bytesOf(830 + position - 1)), undefined,
      { backfill: true, budget: module.newAttachmentCheckBudget(), grossAndDate: { gross: 124, date: "2026-03-10" } });
    return decision(outcome);
  });

  it("receipt_same_gross_candidates: a receipt attached to the 3rd nearest same-gross invoice is found, to the 4th it is held", async () => {
    const probe = (position: number, expected: unknown) => ({
      id: `attached to candidate ${position}`, offset: position - 3, group: "single" as const, expected,
      run: (module: AlreadyBooked) => sameGrossRun(module, position),
    });
    const reach = await assertConstantBoundary("receipt_same_gross_candidates", [
      probe(3, { kind: "attached", invoices: [832] }), probe(4, { kind: "incomplete", invoices: [833] }),
    ]);
    expect(reach.pairs).toEqual([{ side: "pointwise", group: "single", inside: "attached to candidate 3", outside: "attached to candidate 4" }]);
  });
});
