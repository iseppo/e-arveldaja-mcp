import { describe, expect, it } from "vitest";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { captureSaleCreateScope, heldSaleCreate, matchesSaleEvidence, saleCreateIntent, saleCreateMayBeSameEvent, saleCreateRecoveryFor, SaleCreateRecoveryGuard } from "./create-recovery.js";
import type { SaleInvoice } from "../types/api.js";

const intent = saleCreateIntent({ action: "create", client: { name: "Buyer", reg_code: "123" }, create_date: "2026-10-18", gross_price: 124, cl_currencies_id: "EUR", items: [] });

describe("sale create recovery", () => {
  it("derives totals after discounts without retaining line text and refuses markers without line evidence", () => {
    const item = { products_id: 7, custom_title: "Consulting", amount: 2, unit_net_price: 50, discount_percent: 10, vat_amount: 21.60 };
    const current = saleCreateIntent({ action: "create", items: JSON.stringify([item]) });
    const draft = { net_price: 90, gross_price: 111.60, items: [{ ...item, total_net_price: 90 }] } as SaleInvoice;
    expect(current.totals).toMatchObject({ net_price: 90, gross_price: 111.60 });
    expect(JSON.stringify(current)).not.toContain("Consulting");
    expect(matchesSaleEvidence(current, draft)).toBe(true);
    expect(matchesSaleEvidence(current, { ...draft, gross_price: 999 })).toBe(false);
    expect(matchesSaleEvidence({ ...current, lineEvidence: undefined }, draft)).toBe(false);
  });

  it("merges holds from both ledgers and redirects other keys after a verified identity upgrade", async () => {
    const baseUrl = "https://demo.example/api";
    const scope = (key: string, rank: number) => ({
      baseUrl, legacyFingerprint: key, connectionFingerprint: "ledger:" + rank, identityRank: rank,
    });
    const other = saleCreateIntent({ action: "create", clients_id: 78, gross_price: 999 });
    await new SaleCreateRecoveryGuard().withLock(scope("key-a", 1), async s => {
      s.markIndeterminate(s.reserve(intent), { clientsId: 77, intent });
    });
    await new SaleCreateRecoveryGuard().withLock(scope("key-b", 1), async s => {
      expect(s.findPending(intent)).toBeDefined();
    });
    await new SaleCreateRecoveryGuard().withLock(scope("key-c", 3), async s => {
      s.markIndeterminate(s.reserve(other), { clientsId: 78, intent: other });
    });
    for (const ledger of [scope("key-a", 3), scope("key-b", 1), scope("key-c", 3)]) {
      await new SaleCreateRecoveryGuard().withLock(ledger, async s => {
        expect(s.findPending(intent)?.clientsId).toBe(77);
        expect(s.findPending(other)?.clientsId).toBe(78);
      });
    }
    await expect(new SaleCreateRecoveryGuard().withLock({ ...scope("key-a", 3), connectionFingerprint: "different" },
      async () => undefined)).rejects.toThrow("identity changed");
  });

  it("retains both inline and resolved client aliases across generation changes", async () => {
    const runtime = createTestRuntimeSafetyContext();
    const guard = saleCreateRecoveryFor(runtime);
    const scope = captureSaleCreateScope(runtime);
    let marker = "";
    await guard.withLock(scope, async s => {
      const r = s.reserve(intent);
      s.bindResolvedClient(r, 77);
      marker = s.markIndeterminate(r, { intent, clientsId: 77, createdClientId: 77 }).publicContext.marker;
    });
    await new SaleCreateRecoveryGuard().withLock(scope, async s => {
      expect(s.findPending(intent)?.publicContext.marker).toBe(marker);
    });
    runtime.setScope({ connectionGeneration: 100 });
    const explicit = { ...intent, clientsId: 77, inlineIdentity: undefined };
    await guard.withLock(captureSaleCreateScope(runtime), async s => {
      expect(s.findPending(intent)?.publicContext.marker).toBe(marker);
      expect(s.findPending(explicit)?.clientsId).toBe(77);
      expect(s.release("wrong", intent)).toBe(false);
      expect(s.release(marker, { ...intent, invoicePayload: { ...intent.invoicePayload, items: [{ amount: 99 }] } })).toBe(false);
      expect(s.release(marker, explicit)).toBe(true);
      expect(s.findPending(intent)).toBeUndefined();
      expect(s.findReleased(explicit)[0]?.clientsId).toBe(77);
      expect(s.findReleased(intent)[0]?.publicContext.marker).toBe(marker);
      expect(s.release(marker, intent)).toBe(false);
      expect(s.requiresFreshScan(intent)).toBe(true);
      expect(s.requiresFreshScan(explicit)).toBe(true);
    });
  });

  it("finds a persisted credit note although RIK returns another spelling and sign", async () => {
    const payload = { action: "create" as const, clients_id: 77, create_date: "2026-10-18", sale_invoice_type: "CREDIT_INVOICE", gross_price: 124, cl_currencies_id: "EUR" };
    const credit = saleCreateIntent(payload);
    expect(saleCreateMayBeSameEvent(credit, saleCreateIntent({ ...payload, sale_invoice_type: "CREDIT-INVOICE", gross_price: -124 }))).toBe(true);
    expect(saleCreateMayBeSameEvent(credit, saleCreateIntent({ ...payload, sale_invoice_type: "INVOICE" }))).toBe(false);
    const runtime = createTestRuntimeSafetyContext();
    await saleCreateRecoveryFor(runtime).withLock(captureSaleCreateScope(runtime), async s => {
      const { marker } = s.markIndeterminate(s.reserve(credit), { intent: credit, clientsId: 77 }).publicContext;
      expect(s.release(marker, credit)).toBe(true);
      const row = (o: object) => [{ id: 500, clients_id: 77, create_date: "2026-10-18", cl_currencies_id: "EUR", ...o } as SaleInvoice];
      expect(heldSaleCreate(s, credit, row({ sale_invoice_type: "CREDIT-INVOICE", gross_price: -124 }))?.publicContext.marker).toBe(marker);
      expect(heldSaleCreate(s, credit, row({ sale_invoice_type: "INVOICE", gross_price: 124 }))).toBeUndefined();
    });
  });

  it("captures stable company before queue waiting and never migrates a pending hold", async () => {
    const runtime = createTestRuntimeSafetyContext();
    const guard = saleCreateRecoveryFor(runtime);
    const original = captureSaleCreateScope(runtime);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const first = guard.withLock(original, async s => {
      await pending;
      const r = s.reserve(intent);
      s.markIndeterminate(r, { intent, clientsId: 77 });
    });
    const queuedScope = captureSaleCreateScope(runtime);
    const queued = guard.withLock(queuedScope, async s => expect(s.findPending(intent)?.clientsId).toBe(77));
    runtime.setScope({ connectionFingerprint: "other-company", baseUrl: "https://other.example/api", connectionGeneration: 999 });
    await guard.withLock(captureSaleCreateScope(runtime), async s => expect(s.findPending(intent)).toBeUndefined());
    release();
    await Promise.all([first, queued]);
    await guard.withLock(original, async s => expect(s.findPending(intent)?.clientsId).toBe(77));
  });

  it("refuses capacity without evicting a hold and rejects unsafe successful IDs", async () => {
    const guard = new SaleCreateRecoveryGuard(1);
    const scope = captureSaleCreateScope(createTestRuntimeSafetyContext());
    await guard.withLock(scope, async s => {
      const r = s.reserve(intent);
      expect(() => s.complete(r, 0)).toThrow("positive safe-integer");
      s.markIndeterminate(r, { intent, clientsId: 77 });
      expect(() => s.reserve({ ...intent, invoicePayload: { ...intent.invoicePayload, gross_price: 999 } })).toThrow("capacity");
      expect(s.findPending(intent)).toBeDefined();
    });
  });
});
