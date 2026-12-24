import { describe, it, expect } from "vitest";
import { ledger, capitalLedger, yearScenario } from "../../__fixtures__/year-check.js";
import { groupFindings, projectYearCheck } from "./grouping.js";
import { runYearCheck } from "./report.js";
import type { Finding } from "./types.js";

function question(i: number): Finding {
  return { code: "aged_receivable", level: "question", client_id: i, sale_ids: [i],
    message: "Arve on tasumata.", question: "Kas arve laekub?", action: "Kontrolli laekumist.", amounts: { outstanding: i } };
}

describe("year check coverage and question budget", () => {
  it.each(["clean", "look-alike"] as const)("keeps the complete %s ledger free of false alarms", variant => {
    const result = runYearCheck(yearScenario(variant));
    expect(result.findings).toEqual([]);
    expect(result.checks.map(c => c.status)).toEqual(["clean", "clean", "not_applicable", "clean"]);
  });

  it("retains each planted problem in the same report and shows assets and exposure", () => {
    const result = runYearCheck(yearScenario("planted"));
    expect(result.checks.every(c => c.status === "found")).toBe(true);
    expect(result.findings.filter(f => f.level === "error").map(f => f.code)).toEqual(["closing_result_mismatch"]);
    expect(result.findings.map(f => f.code)).toEqual(expect.arrayContaining([
      "aged_receivable", "dividend_capacity", "unpaid_capital", "equity_below_half",
    ]));
    expect(result.assets_eur).toBe(163.52);
    expect(result.findings.find(f => f.code === "aged_receivable")?.percent_of_assets).toBe(100);
  });
  it("merges shared evidence transitively without treating different ID domains as equal", () => {
    const symptoms = [question(43), { ...question(53), journal_ids: [43] },
      { ...question(54), journal_ids: [65] }, { ...question(43), journal_ids: [65] }];
    expect(groupFindings(symptoms).map(g => g.length).sort()).toEqual([1, 3]);
  });

  it("shows ten questions, counts every symptom, lists the remainder and pages without loss", () => {
    const result = runYearCheck(ledger());
    const rows = Array.from({ length: 64 }, (_, n) => question(n + 1));
    const repeated = { ...question(64), code: "invoice_balance_mismatch", journal_ids: [72] };
    const findings = [...rows, repeated, { ...question(1), code: "unbalanced", level: "error" as const }];
    const page = projectYearCheck({ ...result, findings }, "compact", 0);
    expect(page.questions).toHaveLength(10);
    expect(page.remaining_work).toEqual([{ code: "aged_receivable", count: 54 }]);
    expect(page.totals).toMatchObject({ findings: 66, errors: 1, question_groups: 64, remaining: 54 });
    expect(page.findings[0]!.level).toBe("error");
    expect(page.questions[0]!.symptoms).toBe(2);
    expect(page.findings.every(f => f.action)).toBe(true);
    expect(JSON.stringify(page).split("?").length - 1).toBe(10);
    const second = projectYearCheck({ ...result, findings }, "compact", page.next_offset!);
    expect(second.findings[0]!.id).toBe(page.findings.length + 1);
    expect(second.totals).toEqual(page.totals);
    expect(second.questions).toHaveLength(0);
    expect(projectYearCheck({ ...result, findings: findings.reverse() }, "compact", 0)).toEqual(page);
  });

  it("distinguishes known, absent and unknown evidence and discloses a preliminary cut", () => {
    const data = capitalLedger("planted");
    const result = runYearCheck({ ...data, asOf: "2032-05-23", end: "2032-05-23", sales: null });
    expect(result.preliminary).toBe(true);
    expect(result.checks.map(c => c.id)).toEqual([5, 7, 9, 11]);
    expect(result.checks[0]).toMatchObject({ status: "could_not_check", reason: expect.any(String) });
    expect(result.checks[3]).toMatchObject({ status: "found" });
    expect(runYearCheck(capitalLedger("clean")).checks[3]!.status).toBe("clean");
    expect(runYearCheck({ ...data, legalForm: "nonprofit" }).checks[3]!.status).toBe("not_applicable");
  });
});
