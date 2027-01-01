import type { Finding } from "./types.js";
import type { YearCheckResult } from "./report.js";
import { codePriority, yearChecks } from "./registry.js";

const questionBudget = 10;
const references = ["journal_ids", "sale_ids", "purchase_ids", "transaction_ids", "account_ids", "dimension_ids", "client_ids"] as const;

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

function amount(f: Finding) {
  const a = f.amounts ?? {};
  if (f.holders) return a.peak_reversed ?? 0;
  return Math.abs(a.excess ?? a.difference ?? a.outstanding ?? a.amount ?? a.total_absolute ??
    Math.max(0, ...Object.values(a).map(Math.abs)));
}

function byImpact(a: Finding, b: Finding) {
  return codePriority(b.code) - codePriority(a.code) || amount(b) - amount(a) || a.code.localeCompare(b.code) ||
    (a.client_id ?? 0) - (b.client_id ?? 0) || (a.date ?? "").localeCompare(b.date ?? "") ||
    (a.journal_ids?.[0] ?? 0) - (b.journal_ids?.[0] ?? 0);
}

function evidence(f: Finding) {
  const limit = 10;
  const row = { ...f };
  const omitted: Partial<Record<typeof references[number], number>> = {};
  const counts: typeof omitted = {};
  for (const key of references) {
    const ids = row[key];
    const total = key === "journal_ids" ? row.journal_count ?? ids?.length : ids?.length;
    if (ids && total && total > limit) {
      counts[key] = total;
      omitted[key] = total - limit;
      row[key] = ids.slice(0, limit);
    }
  }
  delete row.cause_ids;
  delete row.question;
  return { ...row, ...(Object.keys(omitted).length ? { omitted, reference_counts: counts } : {}) };
}

/** Page findings, never the counts. Only the first page issues questions.
 * Each secondary symptom and deferred item stays available by finding ID. */
function order(findings: Finding[]) {
  const errors = findings.filter(f => f.level === "error").sort(byImpact);
  const info = findings.filter(f => f.level === "info").sort(byImpact);
  const groups = groupFindings(findings.filter(f => f.level === "question").sort(byImpact));
  return { errors, info, groups, ordered: [...errors, ...groups.flat(), ...info] };
}

// Snapshot positions must match the public finding IDs, including groups
// deferred beyond the first page. Informational rows always come last.
export function orderedIssues(findings: Finding[]) {
  return order(findings).ordered.filter(f => f.level !== "info");
}

// Keep references typed: the same number can identify both a bill and a journal.
export function yearEvidence(result: YearCheckResult, findingId: number, offset: number) {
  const finding = order(result.findings).ordered[findingId - 1];
  if (!finding) return;
  const all = references.flatMap(type => [...new Set(finding[type])].map(id => ({ type, id })));
  if (offset > 0 && offset >= all.length) return;
  const refs = all.slice(offset, offset + 25);
  return { finding_id: findingId, offset, total: all.length, refs,
    ...(offset + refs.length < all.length && { next_offset: offset + refs.length }) };
}

export function projectYearCheck(result: YearCheckResult, detail: "compact" | "full", offset: number) {
  const { findings, ...summary } = result;
  // Reading all available rows does not settle the substantive checks.
  // A finding, an evidence gap and an unconfirmed draft can coexist.
  const checkCounts = { clean: 0, found: 0, clean_except_pending: 0, not_applicable: 0, could_not_check: 0 };
  const checks = result.checks.map(check => {
    checkCounts[check.status]++;
    const needsReview = check.status === "found" || check.gaps.length || check.pending || check.count;
    const next = result.ledger_fingerprint && needsReview ? yearChecks.find(c => c.id === check.id)?.nextEvidence : undefined;
    return { ...check, ...(next && { next_evidence: next }) };
  });
  const through = result.coverage?.cutoff_through;
  const until = result.coverage?.cutoff_until;
  const { errors, info, groups, ordered } = order(findings);
  const pending = new Map<string, number>();
  const groupOf = new Map<Finding, number>();
  groups.forEach((group, i) => {
    group.forEach(f => groupOf.set(f, i + 1));
    if (i >= questionBudget) pending.set(group[0].code, (pending.get(group[0].code) ?? 0) + 1);
  });
  const limit = detail === "compact" ? 25 : 100;
  const rows = ordered.slice(offset, offset + limit).map((f, i) => {
    const row = evidence(f);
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
    const confirmation = group.find(f => f.balances);
    const loan = group.find(f => f.holders);
    const question = { group: i + 1, first_finding: first, symptoms: group.length,
      code: primary.code, message: primary.message, question: [...new Set(group.map(f => f.question ?? f.action))].join(" "),
      amounts: loan ? { ...primary.amounts, ...loan.amounts } : primary.amounts,
      client_id: primary.client_id, client_ids: primary.client_ids?.slice(0, 10),
      count: primary.count ?? loan?.count ?? confirmation?.count, largest: primary.largest, balances: confirmation?.balances,
      holders: loan?.holders,
      exceptions: primary.exceptions,
      invoice_count: primary.invoice_count, oldest_invoice_date: primary.oldest_invoice_date,
      percent_of_assets: primary.percent_of_assets };
    first += group.length;
    return question;
  });
  return {
    ...summary,
    checks,
    coverage_summary: {
      read_mode: result.coverage?.mode ?? null, read_status: result.coverage?.status ?? "unavailable",
      check_counts: checkCounts, gap_checks: checks.filter(c => c.gaps.length).map(c => c.id),
      pending_checks: checks.filter(c => c.pending).map(c => c.id),
      followup_until: until ?? null, followup_through: through ?? null,
      followup_open: through && until ? through < until : null,
    },
    totals: { findings: findings.length, errors: errors.length, info: info.length, question_groups: groups.length,
      remaining: Math.max(0, groups.length - questionBudget) },
    questions,
    remaining_work: [...pending].map(([code, count]) => ({ code, count })),
    findings: rows, offset,
    ...(offset + limit < findings.length ? { next_offset: offset + limit } : {}),
  };
}

export type YearCheckPayload = ReturnType<typeof projectYearCheck>;
