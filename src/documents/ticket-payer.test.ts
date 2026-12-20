import { beforeEach, describe, expect, it, vi } from "vitest";

// ROOTCAUSE step 4: the one create boundary. The lock itself is the existing purchase document lock; only the order of
// the steps inside it is under test here.
const lock = vi.hoisted(() => ({ hold: undefined as undefined | { code: string; message: string }, entered: 0 }));
vi.mock("./purchase-invoice-lock.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./purchase-invoice-lock.js")>()),
  withPurchaseDocumentLock: async (_api: unknown, _digest: string, run: (hold: unknown) => Promise<unknown>) => {
    lock.entered += 1;
    return run(lock.hold);
  },
}));

import { decideTicketPayer, ticketDocumentReading, ticketPlanDrift, withTicketCheckedCreate, type TicketPayerDecision } from "./ticket-payer.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { TravelTicketAssessment } from "../receipts/company-paid-ticket.js";

const api = {} as ApiContext;
const TICKET: TravelTicketAssessment = { isTicket: true, outcome: "travel", reason: "ticket_with_trip" };
const ORDINARY: TravelTicketAssessment = { isTicket: false, outcome: "ordinary", reason: "no_ticket_wording" };

describe("withTicketCheckedCreate: owner hold → preflight → ticket decision → write, inside one lock", () => {
  beforeEach(() => {
    lock.hold = undefined;
    lock.entered = 0;
  });

  function steps(overrides: Partial<Parameters<typeof withTicketCheckedCreate<string, string>>[2]> = {}) {
    const calls: string[] = [];
    return {
      calls,
      steps: {
        ownerHold: () => { calls.push("hold"); return "held-by-owner"; },
        preflight: async () => { calls.push("preflight"); return { context: "ctx" }; },
        ticket: async () => { calls.push("ticket"); return { pass: true as const }; },
        write: async () => { calls.push("write"); return "written"; },
        cleanup: async () => { calls.push("cleanup"); },
        ...overrides,
      },
    };
  }

  it("runs every step once, in order, and takes the lock once", async () => {
    const { calls, steps: s } = steps();
    await expect(withTicketCheckedCreate(api, "digest", s)).resolves.toBe("written");
    expect(calls).toEqual(["preflight", "ticket", "write", "cleanup"]);
    expect(lock.entered).toBe(1);
  });

  it("an owner-expense hold stops before the preflight", async () => {
    lock.hold = { code: "owner_receipt_booked", message: "booked as owner expense" };
    const { calls, steps: s } = steps();
    await expect(withTicketCheckedCreate(api, "digest", s)).resolves.toBe("held-by-owner");
    expect(calls).toEqual(["hold"]);
  });

  it("a failed preflight stops before the ticket decision (nothing to clean up)", async () => {
    const { calls, steps: s } = steps({ preflight: async () => { calls.push("preflight"); return { stop: "stale plan" }; } });
    await expect(withTicketCheckedCreate(api, "digest", s)).resolves.toBe("stale plan");
    expect(calls).toEqual(["preflight"]);
  });

  it("a held ticket is never written, and the preflight's material is cleaned up", async () => {
    const { calls, steps: s } = steps({ ticket: async () => { calls.push("ticket"); return { stop: "ticket held" }; } });
    await expect(withTicketCheckedCreate(api, "digest", s)).resolves.toBe("ticket held");
    expect(calls).toEqual(["preflight", "ticket", "cleanup"]);
  });

  it("a write that throws still cleans up", async () => {
    const { calls, steps: s } = steps({ write: async () => { calls.push("write"); throw new Error("api down"); } });
    await expect(withTicketCheckedCreate(api, "digest", s)).rejects.toThrow("api down");
    expect(calls).toEqual(["preflight", "ticket", "write", "cleanup"]);
  });
});

describe("decideTicketPayer: one decision, three routes", () => {
  const values = { supplierClientId: 7, gross: 14.4, currency: "EUR", date: "2026-03-20" };
  const decideApi = (rows: unknown[]) => ({
    transactions: { listAll: vi.fn(async () => rows), invalidateListCache: vi.fn() },
    clients: { get: vi.fn(async () => undefined) },
  }) as unknown as Pick<ApiContext, "transactions" | "clients">;
  const SUPPLIER = { id: 7, name: "ACME OÜ" } as never;
  const HISTORY = { id: 1, clients_id: 7, number: "H-1", status: "CONFIRMED", create_date: "2026-02-10", gross_price: 9.5, cl_currencies_id: "EUR" } as never;

  it("an ordinary document passes on every route without reading the bank", async () => {
    const reader = decideApi([]);
    for (const route of ["guided", "batch", "document_only"] as const) {
      const decided = await decideTicketPayer(reader, { reading: ORDINARY, route, text: "", values, purchaseInvoices: [], clients: [] });
      expect(decided.outcome).toBe("ordinary");
    }
    expect(reader.transactions.listAll).not.toHaveBeenCalled();
  });

  it("a document-only writer (PDF tool, verified reading) never passes a ticket", async () => {
    const decided = await decideTicketPayer(decideApi([]), { reading: TICKET, route: "document_only", text: "", values, purchaseInvoices: [], clients: [] });
    expect(decided.outcome).toBe("held");
  });

  it("the owner's confirmation counts on the guided route only, never in the batch", async () => {
    const input = { reading: TICKET, text: "Pileti nr 2603200001", values, ownerConfirmed: true, purchaseInvoices: [HISTORY], clients: [SUPPLIER] };
    expect((await decideTicketPayer(decideApi([]), { ...input, route: "guided" })).outcome).toBe("owner_confirmed");
    expect((await decideTicketPayer(decideApi([]), { ...input, route: "batch" })).outcome).toBe("held");
  });
});

describe("ticketPlanDrift: what the plan bound must hold again at create (ROOTCAUSE step 5)", () => {
  const proven = (id: number, basis: "ticket_reference" | "supplier_only", references: string[] = []): TicketPayerDecision => ({
    outcome: "bank_proven", reading: TICKET, evidence: { transaction_id: id, amount: 14.4, date: "2026-03-20" } as never, basis, references,
  });
  const binding = { travel_ticket: true, company_payment_transaction_id: 41, proof_basis: "ticket_reference", references: ["123456"] };

  it("the same row, basis and references: no drift", () => {
    expect(ticketPlanDrift(binding, proven(41, "ticket_reference", ["123456"]))).toBeUndefined();
  });

  it.each([
    ["another row", proven(42, "ticket_reference", ["123456"]), "Bank transaction 42 fits it now instead"],
    ["the same row for the supplier alone", proven(41, "supplier_only"), "no longer for the same reason"],
    ["the same row naming other references", proven(41, "ticket_reference", ["654321"]), "no longer for the same reason"],
    ["no proof any more", { outcome: "held", reading: TICKET, reason: "Bank transactions 41, 42 both fit." } as TicketPayerDecision, "no longer proves it"],
    ["no ticket any more", { outcome: "ordinary", reading: ORDINARY } as TicketPayerDecision, "reads differently now"],
  ])("%s: drift", (_name, decided, text) => {
    expect(ticketPlanDrift(binding, decided)).toContain(text);
  });

  it("a newly detected ticket the plan never bound: drift", () => {
    expect(ticketPlanDrift(undefined, proven(41, "supplier_only"))).toContain("the review did not read it as one");
  });

  // Astra round 5 R5-B5: the fresh reading's printed fields are compared with the bound ones.
  describe("the fresh reading at create", () => {
    const TEXT = "ACME OÜ\nPileti nr 2603200001\nOstukorvi nr: 898989\nKokku 14,40 EUR";
    const printed = { gross: 14.4, currency: "EUR", date: "2026-03-20" };
    const bound = { ...binding, printed, document_references: ticketDocumentReading(TEXT, "2603200001", printed).references };

    it("the same printed fields and numbers: no drift", () => {
      expect(ticketPlanDrift(bound, proven(41, "ticket_reference", ["123456"]), ticketDocumentReading(TEXT, "2603200001", printed))).toBeUndefined();
    });

    it.each([
      ["another printed total", ticketDocumentReading(TEXT, "2603200001", { ...printed, gross: 15.4 })],
      ["another printed date", ticketDocumentReading(TEXT, "2603200001", { ...printed, date: "2026-03-21" })],
      ["another printed ticket number", ticketDocumentReading(TEXT.replace("2603200001", "2603200002"), "2603200001", printed)],
      ["another printed basket", ticketDocumentReading(TEXT.replace("898989", "898988"), "2603200001", printed)],
    ])("%s: drift", (_name, fresh) => {
      expect(ticketPlanDrift(bound, proven(41, "ticket_reference", ["123456"]), fresh)).toContain("the ticket reads differently now");
    });

    it("a plan without the bound reading is refused as an earlier version", () => {
      expect(ticketPlanDrift(binding, proven(41, "ticket_reference", ["123456"]), ticketDocumentReading(TEXT, "2603200001", printed)))
        .toContain("a plan from an earlier version");
    });

    it("a booking number the ticket prints only cut ('123456' of '123456.001') is no printed reference", () => {
      expect(ticketDocumentReading("Pileti nr 123456.001", "123456", printed).references).toEqual(["123456001"]);
    });
  });

  it("a bank proof bound by an earlier version (no basis or references) is refused, not trusted", () => {
    expect(ticketPlanDrift({ company_payment_transaction_id: 41 }, proven(41, "supplier_only"))).toContain("a plan from an earlier version");
  });
});
