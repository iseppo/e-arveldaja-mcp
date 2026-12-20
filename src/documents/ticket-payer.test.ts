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

import { ticketPayerBinding, ticketPlanDrift, withTicketCheckedCreate } from "./ticket-payer.js";
import type { ApiContext } from "../tools/crud-tools.js";


const api = {} as ApiContext;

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

describe("ticketPlanDrift requires the owner confirmation and the reviewed reading", () => {
  const text = "ACME OÜ\nPileti nr 2603200001\nOstukorvi nr: 898989\nKokku 14,40 EUR";
  const printed = { gross: 14.4, currency: "EUR", date: "2026-03-20" };
  const bound = ticketPayerBinding(text, "2603200001", printed);

  it("accepts an unchanged confirmation and leaves ordinary plans alone", () => {
    expect(ticketPlanDrift(bound, ticketPayerBinding(text, "2603200001", printed), true)).toBeUndefined();
    expect(ticketPlanDrift(undefined, undefined, false)).toBeUndefined();
  });

  it.each([
    ["no owner confirmation", bound, bound, false],
    ["legacy bank evidence", { company_payment_transaction_id: 41 }, bound, true],
    ["legacy confirmation without the reviewed fields", { travel_ticket: true, owner_confirmed: true }, bound, true],
    ["new ticket", undefined, bound, true],
    ["lost ticket", bound, undefined, true],
    ["different amount", bound, ticketPayerBinding(text, "2603200001", { ...printed, gross: 15.4 }), true],
    ["different date", bound, ticketPayerBinding(text, "2603200001", { ...printed, date: "2026-03-21" }), true],
    ["different currency", bound, ticketPayerBinding(text, "2603200001", { ...printed, currency: "USD" }), true],
    ["different ticket", bound, ticketPayerBinding(text.replace("2603200001", "2603200002"), "2603200001", printed), true],
    ["different basket", bound, ticketPayerBinding(text.replace("898989", "898988"), "2603200001", printed), true],
  ] as const)("refuses %s", (_name, reviewed, fresh, ownerConfirmed) => {
    expect(ticketPlanDrift(reviewed, fresh, ownerConfirmed)).toContain("review again");
  });

  it.each([".", ",", "‑"])("compares the entire ticket number across '%s'", mark => {
    const read = (suffix: string) => ticketPayerBinding(`Pileti nr 123456${mark}${suffix}`, "123456", printed);
    expect(ticketPlanDrift(read("01"), read("02"), true)).toBeDefined();
  });
});
