import { describe, expect, it, vi } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import type { PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";

// Astra EV3 (owner 2026-12-16): the matching confidences of the threshold inventory, registered in
// CONSTANT_BOUNDARIES and checked by assertConstantBoundary. A confidence is the input: the receipt
// scorer (scoreTransactionToInvoice) answers the probe's score, so the decision sites see adjacent
// scores (one point apart) and copies of each module with the site one point higher or lower must
// change a decision. Everything after the score is the production path.

const score = vi.hoisted(() => ({ queue: [] as number[] }));
vi.mock("../tools/receipt-extraction.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../tools/receipt-extraction.js")>();
  return {
    ...actual,
    scoreTransactionToInvoice: (...args: Parameters<typeof actual.scoreTransactionToInvoice>) => score.queue.length > 0
      ? { confidence: score.queue.length > 1 ? score.queue.shift()! : score.queue[0]!, reasons: ["exact_amount"] }
      : actual.scoreTransactionToInvoice(...args),
  };
});
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../bank-posting-duplicate-guard.js", async importOriginal => ({
  ...await importOriginal<typeof import("../bank-posting-duplicate-guard.js")>(),
  checkIntakeCashDuplicates: vi.fn().mockResolvedValue({ scan_available: true, suspects: [] }),
  formatDuplicatePostingWarnings: vi.fn().mockReturnValue([]),
}));

/** Runs `decide` with the scorer answering `scores` in turn (the last one repeats). */
async function scored<T>(scores: number[], decide: () => T | Promise<T>): Promise<T> {
  score.queue = [...scores];
  try { return await decide(); } finally { score.queue = []; }
}
const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);
const AT = (outside: unknown, inside: unknown, value: number): ReadonlyArray<readonly [number, -1 | 1, "inside" | "outside", unknown]> =>
  [[value - 1, 1, "outside", outside], [value, 1, "inside", inside]];

type InboxMatching = typeof import("../tools/receipt-inbox-matching.js");
type ClassificationPolicy = typeof import("../receipts/classification-policy.js");

const outgoing = { id: 42, type: "C", amount: 124, cl_currencies_id: "EUR", date: "2026-08-12", status: "PROJECT", is_deleted: false, accounts_dimensions_id: 9,
  description: "WISE:TEST-OUT Telia T-100 [source_direction=OUT]" } as Transaction;
const incoming = { id: 43, type: "D", amount: 124, cl_currencies_id: "EUR", date: "2026-08-12", status: "PROJECT", description: "Klient OÜ [source_direction=IN]" } as Transaction;

describe("EV3 receipt matching confidences", () => {
  it("receipt_possible_match_candidate: a bank row scoring 70 is a candidate for the receipt, 69 is not", async () => {
    const candidate = (module: InboxMatching, confidence: number) => scored([confidence], () =>
      ({ candidate: module.findBestTransactionMatch([outgoing], { total_gross: 124, currency: "EUR" } as never, new Set()).candidate?.transaction_id ?? null }));
    const reach = await assertConstantBoundary("receipt_possible_match_candidate", edgeProbes<InboxMatching>("score", AT({ candidate: null }, { candidate: 42 }, 70), candidate));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("classification_possible_sale_match / _purchase_match: an open invoice scoring 70 is the existing match, 69 is not", async () => {
    const sale = (module: ClassificationPolicy, confidence: number) => scored([confidence], () =>
      ({ match: module.findExistingInvoiceMatch(incoming, [{ id: 5, number: "S-5", gross_price: 124 } as SaleInvoice], [])?.matched_by ?? null }));
    const purchase = (module: ClassificationPolicy, confidence: number) => scored([confidence], () =>
      ({ match: module.findExistingInvoiceMatch(outgoing, [], [{ id: 6, number: "P-6", gross_price: 124, clients_id: 9 } as PurchaseInvoice])?.matched_by ?? null }));
    const saleReach = await assertConstantBoundary("classification_possible_sale_match", edgeProbes<ClassificationPolicy>("score", AT({ match: null }, { match: "match_score" }, 70), sale));
    const purchaseReach = await assertConstantBoundary("classification_possible_purchase_match", edgeProbes<ClassificationPolicy>("score", AT({ match: null }, { match: "match_score" }, 70), purchase));
    for (const reach of [saleReach, purchaseReach]) expect(pairs(reach)).toEqual(["positive single"]);
  });
});

type InboxBooking = typeof import("../tools/receipt-inbox-booking.js");

// The receipt-inbox-booking.test.ts shapes: a Telia EUR 124.00 receipt, supplier client 7.
const receiptFile = { name: "telia.pdf", path: "/tmp/receipts/telia.pdf", extension: ".pdf", file_type: "pdf", size_bytes: 100, modified_at: "2026-08-10T00:00:00.000Z" };
const receiptSnapshot = { file: receiptFile, relative_path: receiptFile.name, sha256: "0".repeat(64), bytes: Buffer.from("pdf-bytes"), snapshot_path: receiptFile.path };
const receiptSupplier = { found: true, created: false, match_type: "exact_name", client: { id: 7, name: "Telia Eesti AS", is_supplier: true, is_client: false, cl_code_country: "EST", is_member: false, is_deleted: false } };
const receiptContext = { clients: [], purchaseInvoices: [], purchaseArticlesWithVat: [], accounts: [], isVatRegistered: true };
const receiptFields = { supplier_name: "Telia Eesti AS", invoice_number: "T-100", invoice_date: "2026-08-10", total_net: 100, total_vat: 24, total_gross: 124, currency: "EUR", description: "Mobile service" };
const createdReceiptInvoice = { id: 900, number: "T-100", status: "PROJECT", clients_id: 7, client_name: "Telia Eesti AS", create_date: "2026-08-10", gross_price: 124, net_price: 100, vat_price: 24, cl_currencies_id: "EUR" };
const receiptApi = () => ({
  readonly: { getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }) },
  purchaseInvoices: { listAll: vi.fn().mockResolvedValue([]), invalidateListCache: vi.fn(), uploadDocument: vi.fn().mockResolvedValue({}), invalidate: vi.fn(),
    createAndSetTotals: vi.fn().mockResolvedValue(createdReceiptInvoice), get: vi.fn().mockResolvedValue(createdReceiptInvoice),
    getDocument: vi.fn().mockResolvedValue({ name: "telia.pdf" }), confirmWithTotals: vi.fn().mockResolvedValue({}) },
  transactions: { get: vi.fn().mockResolvedValue(outgoing), invalidateListCache: vi.fn() },
  journals: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]) },
});
const bookReceipt = (module: InboxBooking, mode: "create_and_confirm" | "dry_run", consumed: Set<number>, api = receiptApi()) => module.createAndMaybeMatchPurchaseInvoice(
  api as never, receiptContext as never, receiptSnapshot as never, receiptFields as never, receiptSupplier as never,
  { source: "keyword_match", item: { cl_purchase_articles_id: 1, purchase_accounts_id: 5230, custom_title: "x", amount: 1 } } as never,
  [outgoing], mode, false, consumed);

describe("EV3 receipt auto-link confidence", () => {
  it("receipt_exact_auto_link: a candidate scoring 90 would be auto-linked (reserved in the dry run), 89 is not", async () => {
    const reserved = (module: InboxBooking, confidence: number) => scored([confidence], async () => {
      const consumed = new Set<number>();
      await bookReceipt(module, "dry_run", consumed);
      return { reserved: consumed.has(42) };
    });
    const reach = await assertConstantBoundary("receipt_exact_auto_link", edgeProbes<InboxBooking>("score", AT({ reserved: false }, { reserved: true }, 90), reserved));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});

describe("EV3 receipt auto-link re-check", () => {
  it("receipt_exact_link_recheck: before linking, the fresh bank row must still score 90; at 89 the created invoice is held (match_score)", async () => {
    // The first score (95) selects and approves the candidate; the second scores the freshly read row.
    // A row that still scores 90 passes the bank re-check (the fake invoice readback is then held for its own material).
    const held = (module: InboxBooking, confidence: number) => scored([95, confidence], async () => {
      const result = await bookReceipt(module, "create_and_confirm", new Set());
      return { match_score_hold: result.creation_partial?.follow_up?.message === "match_score" };
    });
    const reach = await assertConstantBoundary("receipt_exact_link_recheck", edgeProbes<InboxBooking>("fresh score", AT({ match_score_hold: true }, { match_score_hold: false }, 90), held));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});
