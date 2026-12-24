import type { Finding } from "./types.js";
import type { YearCheckResult } from "./report.js";

const questionBudget = 10;
const references = ["journal_ids", "sale_ids", "purchase_ids", "transaction_ids", "account_ids", "dimension_ids"] as const;

// Evidence may span a whole account history. Only direct causes join symptoms.
export function groupFindings(findings: Finding[]): Finding[][] {
  const parent = findings.map((_, i) => i);
  const seen = new Map<string, number>();
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  findings.forEach((f, i) => {
    for (const key of f.cause_ids ?? []) {
      const match = seen.get(key);
      if (match === undefined) seen.set(key, i);
      else parent[root(match)] = root(i);
    }
  });
  const groups = new Map<number, Finding[]>();
  findings.forEach((finding, i) => {
    const id = root(i);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(finding);
  });
  return [...groups.values()];
}

// Proven arithmetic comes first; prioritise distribution limits, duplicate
// tax and reconciliation discrepancies over routine confirmations.
const priority: Record<string, number> = {
  opening_imbalance: 5, journal_imbalance: 5, balance_sheet_imbalance: 5,
  dividend_capacity: 4, dividend_tax_double: 4, unpaid_capital: 4,
  dividend_tax: 3, dividend_development: 3, invoice_balance_mismatch: 3, closing_result_mismatch: 3,
  aged_receivable: 2, suspense_balance: 2, transfer_mismatch: 2, prior_result_residual: 2,
  wrong_side_balance: 1, dividend_decision: 1, dividend_tax_correction: 1,
};

function amount(f: Finding) {
  const a = f.amounts ?? {};
  return Math.abs(a.excess ?? a.difference ?? a.outstanding ?? a.amount ?? a.total_absolute ??
    Math.max(0, ...Object.values(a).map(Math.abs)));
}

function byImpact(a: Finding, b: Finding) {
  return (priority[b.code] ?? 0) - (priority[a.code] ?? 0) || amount(b) - amount(a) || a.code.localeCompare(b.code) ||
    (a.client_id ?? 0) - (b.client_id ?? 0) || (a.date ?? "").localeCompare(b.date ?? "") ||
    (a.journal_ids?.[0] ?? 0) - (b.journal_ids?.[0] ?? 0);
}

function evidence(f: Finding, limit: number) {
  const row = { ...f };
  const omitted: Partial<Record<typeof references[number], number>> = {};
  for (const key of references) {
    const ids = row[key];
    if (ids && ids.length > limit) {
      omitted[key] = ids.length - limit;
      row[key] = ids.slice(0, limit);
    }
  }
  delete row.group;
  delete row.cause_ids;
  delete row.question;
  return { ...row, ...(Object.keys(omitted).length ? { omitted } : {}) };
}

/** Page findings, never the counts. Only the first page issues questions.
 * Each secondary symptom and deferred item stays available by finding ID. */
export function projectYearCheck(result: YearCheckResult, detail: "compact" | "full", offset: number) {
  const { findings, ...summary } = result;
  const errors = findings.filter(f => f.level === "error").sort(byImpact);
  const info = findings.filter(f => f.level === "info").sort(byImpact);
  const groups = groupFindings(findings.filter(f => f.level === "question").sort(byImpact));
  const pending = new Map<string, number>();
  const groupOf = new Map<Finding, number>();
  groups.forEach((group, i) => {
    group.forEach(f => groupOf.set(f, i + 1));
    if (i >= questionBudget) pending.set(group[0].code, (pending.get(group[0].code) ?? 0) + 1);
  });
  const ordered = [...errors, ...groups.flat(), ...info];
  const limit = detail === "compact" ? 25 : 100;
  const rows = ordered.slice(offset, offset + limit).map((f, i) => {
    const row = evidence(f, detail === "compact" ? 12 : 100);
    const group = groupOf.get(f);
    return {
      id: offset + i + 1, ...row,
      ...(group ? { question_group: group, deferred: group > questionBudget } : {}),
      ...(detail === "full" && group && group > questionBudget ? { question: f.question ?? f.action } : {}),
    };
  });
  let first = errors.length + 1;
  const questions = (offset === 0 ? groups.slice(0, questionBudget) : []).map((group, i) => {
    const primary = group[0];
    const question = { group: i + 1, first_finding: first, symptoms: group.length,
      code: primary.code, message: primary.message, question: [...new Set(group.map(f => f.question ?? f.action))].join(" "),
      amounts: primary.amounts, client_id: primary.client_id, count: primary.count, largest: primary.largest,
      invoice_count: primary.invoice_count, oldest_invoice_date: primary.oldest_invoice_date,
      percent_of_assets: primary.percent_of_assets };
    first += group.length;
    return question;
  });
  return {
    ...summary,
    totals: { findings: findings.length, errors: errors.length, info: info.length, question_groups: groups.length,
      remaining: Math.max(0, groups.length - questionBudget) },
    questions,
    remaining_work: [...pending].map(([code, count]) => ({ code, count })),
    findings: rows, offset,
    ...(offset + limit < findings.length ? { next_offset: offset + limit } : {}),
  };
}

export type YearCheckPayload = ReturnType<typeof projectYearCheck>;
