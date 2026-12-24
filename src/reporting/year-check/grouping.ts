import type { Finding } from "./types.js";
import type { YearCheckResult } from "./report.js";

const questionBudget = 10;
const links = ["journal_ids", "sale_ids", "purchase_ids", "transaction_ids"] as const;
const references = [...links, "account_ids", "dimension_ids"] as const;

// Only a shared document, posting, transaction or explicit group joins
// symptoms. Account numbers and counterparties alone are not transaction IDs.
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
    const keys = links.flatMap(key => (f[key] ?? []).map(id => key + ":" + id));
    if (f.group) keys.push("group:" + f.group);
    for (const key of keys) {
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

const amount = (f: Finding) => Math.max(0, ...Object.values(f.amounts ?? {}).map(Math.abs));

function byImpact(a: Finding, b: Finding) {
  return amount(b) - amount(a) || a.code.localeCompare(b.code) ||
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
    };
  });
  let first = errors.length + 1;
  const questions = (offset === 0 ? groups.slice(0, questionBudget) : []).map((group, i) => {
    const primary = group[0];
    const question = { group: i + 1, first_finding: first, symptoms: group.length,
      code: primary.code, message: primary.message, question: primary.question ?? primary.action, amounts: primary.amounts,
      client_id: primary.client_id };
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
