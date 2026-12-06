import { describe, expect, it } from "vitest";
import { createTestRuntimeSafetyContext } from "./__fixtures__/runtime-safety.js";
import { consumeEquityException, issueEquityException, type EquityExceptionBinding } from "./equity-exception-plan.js";
import { PlanStoreError } from "./plan-store.js";

const binding: EquityExceptionBinding = {
  categories: ["dividend_exceeds_retained_earnings"],
  stage: "create",
  entity_id: null,
  effective_date: "2026-06-12",
  currency: "EUR",
  posting_signature: ["2650||C|50000", "2960||D|50000"],
};

describe("equity exception handle", () => {
  it("accepts the exact binding once", () => {
    const runtime = createTestRuntimeSafetyContext();
    const handle = issueEquityException(runtime, binding);
    expect(consumeEquityException(runtime, handle, { ...binding })).toBe("ok");
    expect(() => consumeEquityException(runtime, handle, binding)).toThrow(expect.objectContaining({ code: "plan_handle_consumed" }));
  });

  it.each<[string, Partial<EquityExceptionBinding>]>([
    ["another amount", { posting_signature: ["2650||C|60000", "2960||D|60000"] }],
    ["another step", { stage: "confirm", entity_id: 7 }],
    ["another date", { effective_date: "2026-06-13" }],
    ["another currency", { currency: "USD" }],
    ["another exception", { categories: ["dividend_capacity_check_unavailable"] }],
  ])("is a mismatch for %s and still burns the handle", (_label, change) => {
    const runtime = createTestRuntimeSafetyContext();
    const handle = issueEquityException(runtime, binding);
    expect(consumeEquityException(runtime, handle, { ...binding, ...change })).toBe("mismatch");
    expect(() => consumeEquityException(runtime, handle, binding)).toThrow(PlanStoreError);
  });

  it("expires after 10 minutes", () => {
    const runtime = createTestRuntimeSafetyContext();
    const handle = issueEquityException(runtime, binding);
    runtime.advanceTime(600_001);
    expect(() => consumeEquityException(runtime, handle, binding)).toThrow(expect.objectContaining({ code: "plan_handle_expired" }));
  });

  it("does not accept a handle of another plan domain", () => {
    const runtime = createTestRuntimeSafetyContext();
    const other = runtime.planStore.issue("purchase_invoice_pdf_confirm", {
      normalizedArgs: {}, sourceIdentities: [], liveSnapshot: {}, commands: [], counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: {},
    });
    expect(() => consumeEquityException(runtime, other, binding)).toThrow(expect.objectContaining({ code: "plan_domain_mismatch" }));
  });
});
