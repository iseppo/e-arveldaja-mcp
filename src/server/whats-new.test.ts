import { afterEach, describe, expect, it, vi } from "vitest";
import { createReleaseHint, whatsNew } from "./whats-new.js";
import { trackReportCompletion } from "../reporting/report-completion.js";

const ok = { content: [{ type: "text", text: '{"report":"year_check","ledger_fingerprint":"0123456789abcdef"}' }] };
const active = () => Date.parse("2027-01-03T00:00:00Z");
const tool = "run_accounting_report";
describe("read-only release hints", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("saves the hint until the requested ledger read finishes", () => {
    const hint = createReleaseHint("0.83.0", active);
    const args = { report: "year_check", coverage: "complete" };
    for (const [status, fingerprint] of [["incomplete", null], ["pending", "0123456789abcdef"], ["complete", "0123456789abcdef"]]) {
      const payload = { report: "year_check", ledger_fingerprint: fingerprint, coverage: { status } };
      const report = trackReportCompletion({ content: [{ type: "text", text: JSON.stringify(payload) }] }, payload, true);
      if (status === "complete") expect(hint(tool, args, report)).not.toBe(report);
      else expect(hint(tool, args, report)).toBe(report);
    }
  });
  it("adds a separate block once, only after relevant successful work", () => {
    const hint = createReleaseHint("0.83.0", active);
    for (const [name,args] of [
      ["get_setup_instructions", {}], ["send_feedback", {}], [tool, { report: "aging" }],
      ["generate_annual_report_data", { worksheet: { preview_previous: {} } }],
      [tool, { report: "year_check", offset: 1 }], [tool, { report: "year_check", coverage_handle: "page" }],
      ["generate_annual_report_data", { worksheet: { postings: { row: "assets" } } }],
    ] as const) expect(hint(name, args, ok)).toBe(ok);
    const error = { ...ok, isError: true };
    const pending = trackReportCompletion({ ...ok }, { report: "month_end", balance_progress: { status: "pending" } }, false);
    expect(hint(tool, { report: "month_end" }, pending)).toBe(pending);
    expect(hint(tool, { report: "month_end" }, error)).toBe(error);
    const oversized = { content: [{ type: "text", text: "€".repeat(5500) }] };
    expect(hint(tool, { report: "month_end" }, oversized)).toBe(oversized);
    expect(hint(tool, { report: "month_end" }, ok)).toEqual({ content: [
      ok.content[0], { type: "text", text: expect.stringContaining("oma kontode vahel") },
    ] });
    expect(hint("month_end_close_checklist", {}, ok)).toBe(ok);
    expect(hint(tool, { report: "year_check" }, ok)).toBe(ok);
    expect(ok.content).toHaveLength(1);
  });
  it("saves the notice for month-end when the annual worksheet is unavailable", () => {
    const hint = createReleaseHint("0.83.0", active, false);
    expect(hint(tool, { report: "year_check" }, ok)).toBe(ok);
    expect(hint(tool, { report: "month_end" }, ok)).not.toBe(ok);
    expect(whatsNew("0.83.0").en.highlights.filter(s => s.includes("standard and full"))).toHaveLength(2);
  });
  it("distinguishes a new session, expiry, version mismatch and opt-out", () => {
    const first = (t = active, v = "0.83.0") => createReleaseHint(v, t)(tool, {report: "year_check", annual_review: {}}, ok);
    expect(first()).not.toBe(ok);
    expect(first()).not.toBe(ok);
    expect(first(() => Date.parse("2027-02-01T00:00:00+02:00"))).toBe(ok);
    expect(first(() => Date.parse("2026-12-01"))).toBe(ok);
    expect(first(active, "9.9.9")).toBe(ok);
    expect(whatsNew("9.9.9").et.highlights).toEqual([]);
    vi.stubEnv("EARVELDAJA_DISABLE_RELEASE_HINTS", "1");
    expect(first()).toBe(ok);
    expect(whatsNew("0.83.0").et.highlights).toHaveLength(3);
  });
});
