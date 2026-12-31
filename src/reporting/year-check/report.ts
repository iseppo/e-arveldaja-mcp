import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../../plan-canonicalization.js";
import { roundMoney } from "../../money.js";
import { addUtcDays } from "../../date-utils.js";
import { yearCoverage } from "./coverage.js";
import { deferredTopics } from "./scope.js";
import { outsideScope, yearChecks, type CheckDefinition } from "./registry.js";
import type { CheckResult, CheckStatus, Finding, YearLedger } from "./types.js";
import type { AnnualReviewOutput } from "../annual-review.js";
import type { DetailCoverage } from "./detail-coverage.js";

export { yearChecks };
export const detailGetLimit = 100;
export const purchaseDetailLimit = 100;

type CheckSummary = CheckStatus & { id: number; name: string; count: number; gaps: string[]; note?: string; pending?: string; gap_client_ids?: number[] };

function summarize({ id, name, codes }: CheckDefinition, result: CheckResult, pending?: string): CheckSummary {
  const count = result.findings.length;
  const reasons = [...new Set(result.gaps)];
  const gaps = reasons.length <= 8 ? reasons : [...reasons.slice(0, 7), `Veel ${reasons.length - 7} kontrollimata asjaolu.`];
  const base = { id, name, count, gaps, ...(result.note && { note: result.note }), ...(pending && { pending }),
    ...(result.gapClientIds?.length ? { gap_client_ids: result.gapClientIds } : {}) };
  for (const f of result.findings) {
    if (!Object.hasOwn(codes, f.code)) throw new Error(`Undeclared year_check ${id} code: ${f.code}`);
  }
  if (result.findings.some(f => codes[f.code].found)) return { ...base, status: "found" };
  if (gaps.length) return { ...base, status: "could_not_check", reason: gaps[0] };
  if (pending) {
    return { ...base, status: "clean_except_pending", ...(result.notApplicable && { reason: result.notApplicable }) };
  }
  if (result.notApplicable) return { ...base, status: "not_applicable", reason: result.notApplicable };
  return { ...base, status: "clean" };
}

// The loader orders lists before hashing. Stream rows so the fingerprint
// does not require a second, ledger-sized JSON document in memory.
export function fingerprint(data: object) {
  const hash = createHash("sha256");
  for (const [key, value] of Object.entries(data).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(key + "\n");
    for (const row of Array.isArray(value) ? value : [value]) hash.update(canonicalPlanJson(row) + "\n");
  }
  return hash.digest("hex").slice(0, 16);
}

export interface YearCheckResult {
  report: "year_check";
  coverage?: DetailCoverage;
  annual_review?: AnnualReviewOutput;
  open_balances?: ReturnType<typeof import("../invoice-cutoff.js").annualInvoiceBalances>;
  /** Saved company facts used for this period. Findings remain visible. */
  answered_count: number;
  detail_get_limit: number;
  purchase_detail_get_limit: number;
  purchase_details_missing: number | null;
  year: number;
  period: YearLedger["period"] | null;
  as_of: string;
  checked_through: string | null;
  preliminary: boolean;
  legal_form: YearLedger["legalForm"];
  assets_eur: number | null;
  drafts: ReturnType<typeof yearCoverage>["drafts"] | null;
  ledger_fingerprint: string | null;
  checks: CheckSummary[];
  findings: Finding[];
  outside_scope: string[];
}

export function unavailable(year: number, asOf: string, reason: string): YearCheckResult {
  return {
    report: "year_check", detail_get_limit: detailGetLimit, year, as_of: asOf, checked_through: null, preliminary: true, period: null,
    answered_count: 0, purchase_detail_get_limit: purchaseDetailLimit, purchase_details_missing: null,
    legal_form: "unknown", assets_eur: null, drafts: null, ledger_fingerprint: null, findings: [], outside_scope: outsideScope,
    checks: yearChecks.map(check => summarize(check, { findings: [], gaps: [reason] })),
  };
}

export function runYearCheck(data: YearLedger, details?: DetailCoverage): YearCheckResult {
  const findings: Finding[] = [];
  const coverage = yearCoverage(data);
  if (coverage.overflow) return unavailable(data.year, data.asOf, "Kannete summa on täpseks võrdluseks liiga suur.");
  const results = yearChecks.map((check): CheckResult => coverage.blocked.has(check.id) ? { findings: [] }
    : check.run({ ...data, invalidEur: coverage.invalid.get(check.id) }));
  const assets = results.find(r => r.assets != null)?.assets ?? null;
  const dates = new Map(data.journals.map(j => [j.id, j.effective_date]));
  const initial = new Set(data.journals.filter(j => j.operation_type === "INITIAL").map(j => "journal:" + j.id));
  const checks = yearChecks.map((check, i) => {
    const { id } = check;
    const result = results[i];
    for (const f of result.findings) {
      const a = f.amounts;
      const exposure = a?.outstanding ?? a?.excess ?? a?.difference ?? a?.unpaid ?? a?.debit_minus_credit ?? a?.amount;
      const ids = [...new Set(f.journal_ids)];
      const recent = ids.length > 10 ? {
        journal_count: ids.length,
        journal_ids: ids.sort((a,b) => (dates.get(b) ?? "").localeCompare(dates.get(a) ?? "") || b - a),
      } : {};
      findings.push({ ...f, ...recent, check_id: id, cause_ids: f.cause_ids?.filter(key => !initial.has(key)),
        ...(assets && assets > 0 && exposure != null
        ? { percent_of_assets: roundMoney(100 * Math.abs(exposure) / assets) } : {}) });
    }
    const gaps = [...(coverage.gaps.get(id) ?? []), ...(result.gaps ?? [])];
    if (id === 4 && details?.mode === "complete") {
      const start = addUtcDays(data.period.from, -45);
      const missing = data.purchases?.filter(i => !i.is_deleted && i.status === "CONFIRMED" && !i.items?.length &&
        i.journal_date >= start && i.journal_date <= (details.cutoff_through ?? data.end)).length;
      if (missing) gaps.push(`Teenuseperioodi kontrolliks puuduvad ${missing} ostuarve read.`);
    }
    return summarize(check, { ...result, gaps }, coverage.pending.get(id));
  });
  return {
    report: "year_check", detail_get_limit: detailGetLimit, year: data.year, period: data.period, as_of: data.asOf, checked_through: data.end,
    answered_count: data.vatFromOwnerSetting && data.vatHistory?.some(p => p.from <= data.end && p.to >= data.period.from) ? 1 : 0,
    preliminary: data.asOf <= data.period.to, legal_form: data.legalForm, drafts: coverage.drafts,
    ledger_fingerprint: fingerprint(data),
    purchase_detail_get_limit: purchaseDetailLimit,
    purchase_details_missing: data.purchases?.filter(i => !i.is_deleted && i.status === "CONFIRMED" && !i.items?.length &&
      i.journal_date >= data.period.from.slice(0, 4) + "-01-01" && i.journal_date <= data.end).length ?? null,
    assets_eur: assets, checks, findings, outside_scope: [...outsideScope, ...deferredTopics(data)],
  };
}
