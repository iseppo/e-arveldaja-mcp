import { describe, expect, it } from "vitest";
import type { PurchaseInvoice } from "../types/api.js";
import { detectDuplicatePurchaseInvoice } from "./duplicate-evidence.js";

describe("purchase duplicate evidence", () => {
  const anchor = "2026-03-10";
  function row(id: number, number: string, day: string, gross?: number, status = "CONFIRMED"): PurchaseInvoice {
    return {
      id, clients_id: 1, client_name: "Supplier", number, status, gross_price: gross,
      create_date: "2026-03-" + day, journal_date: anchor, term_days: 0, cl_currencies_id: "EUR",
    };
  }
  const ledger = [
    row(9, " ", "17", -20), row(2, "AB-1", "18", -20), row(7, "B", "02", -20),
    row(5, "AB 1", "12", 20, "VOID"), row(1, "ab1", "03", -20),
    row(3, "C", "10", 20), row(4, "D", "10", -20, "DELETED"),
    row(6, "E", "10"), row(8, "F", "10", 0), { ...row(10, "AB1", "10", -20), clients_id: 2 },
  ];

  it("preserves input order, separates voids and keeps only signed matches within ±7 days", () => {
    expect(detectDuplicatePurchaseInvoice(ledger, {
      clients_id: 1, invoice_number: "ab-1", invoice_date: anchor, gross_price: -20,
    })).toMatchObject({
      candidate_invoice_number_matches: { count: 2, items: [{ id: 2 }, { id: 1 }] },
      candidate_same_amount_date_matches: { count: 2, items: [{ id: 9 }, { id: 1 }] },
      candidate_invalidated_matches: { count: 2, items: [{ id: 5 }, { id: 4 }] },
    });
  });

  it.each([undefined, 0])("distinguishes a missing gross from zero with a blank reference (%s)", gross => {
    const items = gross === undefined ? [] : [{ id: 8 }];
    expect(detectDuplicatePurchaseInvoice(ledger, {
      clients_id: 1, invoice_number: " ", invoice_date: anchor, gross_price: gross,
    })).toMatchObject({
      candidate_invoice_number_matches: { count: 0, items: [] },
      candidate_same_amount_date_matches: { count: items.length, items },
      candidate_duplicate_risk: gross !== undefined,
    });
  });
});
