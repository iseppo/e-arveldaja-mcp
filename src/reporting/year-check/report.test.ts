import { describe, it, expect, vi } from "vitest";
import { ledger, capitalLedger, yearScenario } from "../../__fixtures__/year-check.js";
import { groupFindings, projectYearCheck } from "./grouping.js";
import { runYearCheck, yearChecks } from "./report.js";
import type { Finding } from "./types.js";

function question(i: number): Finding {
  return { code: "aged_receivable", level: "question", client_id: i, sale_ids: [i], cause_ids: ["sale:" + i],
    message: "Arve on tasumata.", question: "Kas arve laekub?", action: "Kontrolli laekumist.", amounts: { outstanding: i } };
}

describe("year check coverage and question budget", () => {
  it("only discloses active version-two topics without echoing external text", () => {
    const data = capitalLedger("clean");
    const topics = () => runYearCheck(data).outside_scope.join(" ").toLowerCase();
    expect(topics()).not.toMatch(/investeering|valuuta|platvorm|toetus/);
    for (const [i, name] of ["Finantsinvesteeringud", "Sihtfinantseerimine ja toetused", "Platvormi väljamaksed"].entries()) {
      data.accounts.push({ ...data.accounts[0], id: 880 + i, name_est: name });
      data.journals.push({ ...data.journals[0], id: 990 + i, title: "ÄRA_KUVA", operation_type: "ENTRY",
        postings: [{ type: "D", accounts_id: 880 + i, amount: 300 }, { type: "C", accounts_id: 81001, amount: 300 }] });
    }
    data.journals[0].postings[0].cl_currencies_id = "USD";
    data.journals[0].postings[0].base_amount = 637;
    for (const term of ["investeering", "valuuta", "platvorm", "toetus", "ei kontrollitud"]) expect(topics()).toContain(term);
    expect(topics()).not.toContain("ära_kuva");
  });
  it("places even a large classification question last", () => {
    const findings = [question(1), { ...question(59), code: "purchase_classification" }];
    expect(projectYearCheck({ ...runYearCheck(ledger()), findings }, "compact", 0).questions.at(-1)?.code)
      .toBe("purchase_classification");
  });
  it.each(["full", "compact"] as const)("bounds all reference lists without changing cause grouping in %s", detail => {
    const ids = Array.from({ length: 42 }, (_, i) => 500 + i);
    const findings = [{ ...question(0), transaction_ids: ids, client_ids: ids,
      cause_ids: ids.map(id => "transaction:" + id) }, { ...question(1), cause_ids: ["transaction:541"] }];
    const page = projectYearCheck({ ...runYearCheck(ledger()), findings }, detail, 0);
    expect(page.totals.question_groups).toBe(1);
    const row = page.findings.find(f => f.transaction_ids)!;
    expect(row.transaction_ids).toEqual(ids.slice(0, 10));
    expect(row.reference_counts).toMatchObject({ transaction_ids: 42, client_ids: 42 });
    expect(row.client_ids).toHaveLength(10);
  });
  it("rejects undeclared codes, including a code belonging to another check", () => {
    const definition = yearChecks.find(c => c.id === 5)!;
    for (const code of ["missing_code", "dividend_capacity"]) {
      const spy = vi.spyOn(definition, "run").mockReturnValue({ findings: [{ ...question(53), code }] });
      try { expect(() => runYearCheck(yearScenario("clean"))).toThrow(code); }
      finally { spy.mockRestore(); }
    }
    expect(runYearCheck(yearScenario("planted")).findings.every(f => !("group" in f))).toBe(true);
  });
  it.each(["clean", "look-alike"] as const)("keeps the complete %s ledger free of false alarms", variant => {
    const result = runYearCheck(yearScenario(variant));
    expect(result.findings).toEqual([]);
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).map(c => c.status))
      .toEqual(["clean", "clean", "not_applicable", "clean"]);
    expect(result.checks.every(c => c.status === "clean" || c.status === "not_applicable")).toBe(true);
  });

  it("retains each planted problem in the same report and shows assets and exposure", () => {
    const result = runYearCheck(yearScenario("planted"));
    expect(result.checks.filter(c => [5, 7, 9, 11].includes(c.id)).every(c => c.status === "found")).toBe(true);
    expect(result.findings.filter(f => f.level === "error").map(f => f.code)).toEqual(["closing_result_mismatch"]);
    expect(result.findings.map(f => f.code)).toEqual(expect.arrayContaining([
      "aged_receivable", "dividend_capacity", "unpaid_capital", "equity_below_half",
    ]));
    expect(result.assets_eur).toBe(163.52);
    expect(result.findings.find(f => f.code === "aged_receivable")?.percent_of_assets).toBe(100);
  });
  it("merges shared causes transitively without treating different ID domains as equal", () => {
    const symptoms = [question(43), { ...question(53), cause_ids: ["journal:43"] },
      { ...question(54), cause_ids: ["journal:65"] }, { ...question(43), cause_ids: ["sale:43", "journal:65"] }];
    expect(groupFindings(symptoms).map(g => g.length).sort()).toEqual([1, 3]);
  });

  it("keeps shared INITIAL and account-wide evidence separate and returns all distinct questions in priority order", () => {
    const evidence = { journal_ids: [71001, 71002], account_ids: [81001] };
    const urgent = { ...question(3), ...evidence, code: "dividend_capacity", question: "Kas kasumit jätkus?" };
    const other = { ...urgent, code: "dividend_decision", question: "Kas otsus on olemas?" };
    const findings = [{ ...question(81), ...evidence }, { ...question(99), ...evidence }, urgent, other, { ...other }];
    const page = projectYearCheck({ ...runYearCheck(capitalLedger("clean")), findings }, "compact", 0);
    expect(page.questions.map(q => q.client_id)).toEqual([3, 99, 81]);
    expect(page.questions[0].question).toBe("Kas kasumit jätkus? Kas otsus on olemas?");
    expect(page.findings[0].journal_ids).toEqual(evidence.journal_ids);
    expect(page.findings[0]).not.toHaveProperty("cause_ids");
  });

  it("does not turn a pending close into a finding status", () => {
    const data = yearScenario("clean");
    data.journals = data.journals.slice(0, -2);
    const result = runYearCheck(data);
    expect(result.findings).toMatchObject([{ code: "closing_pending", level: "info" }]);
    expect(result.checks.find(c => c.id === 7)!.status).toBe("clean");
  });

  it("retains the question text for deferred groups in full evidence without spending another slot", () => {
    const findings = Array.from({ length: 11 }, (_, i) => question(i + 1));
    findings.push({ ...question(1), question: "Kas tingimused muutusid?" });
    const page = projectYearCheck({ ...runYearCheck(ledger()), findings }, "full", 0);
    expect(page.questions).toHaveLength(10);
    expect(page.findings.filter(f => f.deferred).map(f => f.question))
      .toEqual(["Kas arve laekub?", "Kas tingimused muutusid?"]);
  });

  it("returns the same short fingerprint on every page until evidence changes", () => {
    const data = yearScenario("planted");
    const stamp = (offset: number) => projectYearCheck(runYearCheck(data), "full", offset).ledger_fingerprint;
    const first = stamp(0);
    expect(first).toMatch(/^[a-f0-9]{16}$/);
    expect(stamp(1)).toBe(first);
    data.journals[0].postings.forEach(p => p.amount++);
    expect(stamp(1)).not.toBe(first);
    const second = stamp(1);
    data.sales![0].payment_status = "PAID";
    expect(stamp(1)).not.toBe(second);
  });

  it("keeps the shared list fixture free of detail-only links and transaction items", () => {
    const data = yearScenario("clean");
    expect(data.transactions!.length).toBeGreaterThan(0);
    expect(data.purchases!.length).toBeGreaterThan(0);
    for (const invoice of [...data.sales!, ...data.purchases!]) {
      for (const key of ["transactions", "settlements", "journals"]) expect(invoice).not.toHaveProperty(key);
      expect(data.journals.some(j => j.operations_id === invoice.id && j.clients_id === invoice.clients_id)).toBe(true);
    }
    expect(data.transactions!.every(t => !("items" in t))).toBe(true);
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
    expect(result.checks.map(c => c.id)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(result.checks.find(c => c.id === 5)!).toMatchObject({ status: "could_not_check", reason: expect.any(String) });
    expect(result.checks.find(c => c.id === 11)!).toMatchObject({ status: "found" });
    expect(runYearCheck(capitalLedger("clean")).checks.find(c => c.id === 11)!.status).toBe("clean");
    expect(runYearCheck({ ...data, legalForm: "nonprofit" }).checks.find(c => c.id === 11)!.status).toBe("not_applicable");
  });
});
