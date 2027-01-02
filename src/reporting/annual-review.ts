import { createHash } from "node:crypto";
import { z } from "zod";
import { exactCents } from "../money-cents.js";
import { roundedProduct } from "../money.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { isPostedLegacyClose } from "../financial-period.js";
import { resolveCloseAccounts } from "../year-end-closing-journal.js";
import { isStrictDate } from "../strict-date.js";
import { isValidIsin } from "../isin.js";
import { groupFindings } from "./year-check/grouping.js";
import { annualCheckpoint, checkpointSchema, compareCheckpoints } from "./annual-checkpoint.js";
import { ANNUAL_REPORT_TYPES, savedShareMethods, shareMethodCheck } from "./share-method.js";
import { loanSection } from "./balance-sheet-sections.js";
import type { YearLedger } from "./year-check/types.js";
import type { YearCheckResult } from "./year-check/report.js";

const money = z.number().finite().min(-1e10).max(1e10).refine(n => {
  try { exactCents(n); return true; } catch { return false; }
}, "Supply whole EUR cents.");
const positive = money.nonnegative();
const id = z.number().int().positive();
const date = z.string().refine(isStrictDate);
const quantity = z.number().nonnegative().max(1e12);
const card = z.object({
  card_id: id, opening: positive, additions: positive, disposals_net: positive,
  depreciation: positive, impairment: positive, closing: positive,
  expected_depreciation: positive,
}).strict();
const position = z.object({
  isin: z.string().refine(isValidIsin), units: quantity, statement_units: quantity,
  cost: positive, method: z.enum(["cost","fair_value"]), market_eur: positive.optional(),
  impairment: positive.optional(), unsettled: z.boolean(),
}).strict();
const stock = z.object({
  item_id: id, counted: quantity, recorded: quantity, unit_cost: quantity, write_down: positive,
}).strict();
const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["KMD","TSD","payroll"]), from: date, to: date,
    basis: z.enum(["debit","credit","net"]), amount: money }).strict(),
  z.object({ kind: z.enum(["MTA","leave","bank","loan","platform","other"]), amount: money }).strict(),
  z.object({ kind: z.literal("loan_schedule"), opening: positive, advances: positive, repayments: positive,
    other_changes: money, closing: positive, interest_due: positive,
    current_accounts: z.array(id).max(30).optional().describe("Distinct short-term principal accounts from accounts. Use [] only for all long-term. Omission requires review."),
    current_in_books: positive.optional().describe("Optional assertion, never used instead of the ledger split."),
    principal: z.array(z.object({ due: date, amount: positive }).strict()).max(600),
  }).strict(),
  z.object({ kind: z.literal("fixed_assets"), cards: z.array(card).min(1).max(500) }).strict(),
  z.object({ kind: z.literal("inventory"), items: z.array(stock).min(1).max(500) }).strict(),
  z.object({ kind: z.literal("investments"), positions: z.array(position).min(1).max(500) }).strict(),
  z.object({ kind: z.literal("fx"), currency: z.string().regex(/^[A-Z]{3}$/), units: z.number().min(-1e10).max(1e10),
    eur_per_unit: z.number().positive().max(1e6), rate_date: date }).strict(),
]);
const evidence = z.object({
  reference: id.describe("Unique row number in the supplied evidence schedule."),
  as_of: date, accounts: z.array(id).min(1).max(30), dimension_id: id.optional(),
  positive_side: z.enum(["D","C"]).describe("Positive side for a closing balance or net movement."),
  source,
}).strict();
const key = z.string().regex(/^[a-f0-9]{24}$/);
export const annualReviewSchema = z.object({
  andmesild: z.object({
    from: date, to: date, type: z.enum(["ANNUAL-ACCOUNTS-MICRO", "ANNUAL-ACCOUNTS-STANDARD"]),
    transferred_on: date, status: z.enum(["OK", "other"]),
  }).strict().optional().describe("Owner-observed e-arveldaja transmission row. Never proves registry filing."),
  report_type: z.enum(ANNUAL_REPORT_TYPES).optional().describe("Annual report the owner files: micro-enterprise abridged, small-enterprise abridged or full (medium, large). Ask, never infer from size."),
  report_standard: z.enum(["EFS", "other"]).optional().describe("Accounting standard of the annual report: EFS (Estonian), or other, for example IFRS."),
  scope: key.optional().describe("Copy scope from the first review before supplying evidence."),
  evidence: z.array(evidence).max(200).optional(),
  offset: z.number().int().min(0).optional(),
  previous: checkpointSchema.optional().describe("Copy the whole checkpoint from the earlier complete review. Legacy checkpoints compare checks only."),
  finding_offset: z.number().int().min(0).optional().describe("With previous, page finding_changes independently of schedule and report pages."),
}).strict().describe("Read-only annual readiness. Pass {} first. Compare owner-supplied schedules with registered ledger amounts, never submit.");
export type AnnualReviewInput = z.infer<typeof annualReviewSchema>;
type Evidence = z.infer<typeof evidence>;
type Comparison = {
  reference: number; kind: Evidence["source"]["kind"]; status: "agrees" | "review" | "unavailable";
  expected_eur?: number; ledger_eur?: number; difference_eur?: number;
  issues: string[]; more_issues?: number; journal_count?: number; journal_ids?: number[];
  maturity?: { through: string; current_eur: number; ledger_current_eur: number | null; long_term_eur: number; overdue_eur: number; interest_due_separate_eur: number };
};

function cents(n: number) {
  if (!Number.isSafeInteger(n)) throw new Error("unsafe total");
  return n;
}
function valuation(units: number, price: number) {
  return exactCents(roundedProduct(units, price));
}
function external(s: Evidence["source"], issues: string[]) {
  const seen = new Set<string | number>();
  function unique(value: string | number) {
    if (seen.has(value)) throw new Error("duplicate evidence item");
    seen.add(value);
  }
  if ("amount" in s) return exactCents(s.amount);
  if (s.kind === "loan_schedule") {
    const net = exactCents(s.opening) + exactCents(s.advances) - exactCents(s.repayments) + exactCents(s.other_changes);
    if (net !== exactCents(s.closing)) issues.push("principal_rollforward");
    return exactCents(s.closing);
  }
  if (s.kind === "fixed_assets") return s.cards.reduce((sum,c) => {
    unique(c.card_id);
    const net = exactCents(c.opening) + exactCents(c.additions) - exactCents(c.disposals_net)
      - exactCents(c.depreciation) - exactCents(c.impairment);
    if (net !== exactCents(c.closing)) issues.push("card_rollforward:" + c.card_id);
    if (exactCents(c.expected_depreciation) !== exactCents(c.depreciation)) issues.push("depreciation:" + c.card_id);
    return cents(sum + exactCents(c.closing));
  }, 0);
  if (s.kind === "inventory") return s.items.reduce((sum,i) => {
    unique(i.item_id);
    if (i.counted !== i.recorded) issues.push("quantity:" + i.item_id);
    const net = valuation(i.counted, i.unit_cost) - exactCents(i.write_down);
    if (net < 0) throw new Error("invalid write-down");
    return cents(sum + net);
  }, 0);
  if (s.kind === "investments") return s.positions.reduce((sum,p) => {
    unique(p.isin);
    if (p.units !== p.statement_units) issues.push("units:" + p.isin);
    if (p.unsettled) issues.push("unsettled:" + p.isin);
    if (p.method === "fair_value") {
      if (p.market_eur == null || p.impairment != null) throw new Error("fair value required");
      return cents(sum + exactCents(p.market_eur));
    }
    if (p.impairment == null || p.impairment > p.cost) throw new Error("impairment assessment required");
    const carrying = exactCents(p.cost) - exactCents(p.impairment);
    if (p.market_eur != null && exactCents(p.market_eur) < carrying) issues.push("valuation:" + p.isin);
    return cents(sum + carrying);
  }, 0);
  return valuation(s.units, s.eur_per_unit);
}

function compare(data: YearLedger, row: Evidence, duplicate: boolean): Comparison {
  const s = row.source;
  const base = { reference: row.reference, kind: s.kind };
  const unknown = (reason: string): Comparison => ({ ...base, status: "unavailable", issues: [reason] });
  if (duplicate) return unknown("duplicate_reference");
  const accounts = new Set(row.accounts);
  if (accounts.size !== row.accounts.length || row.accounts.some(id => !data.accounts.some(a => a.id === id)))
    return unknown("check_accounts");
  if (row.dimension_id != null && (accounts.size !== 1 || !data.dimensions?.some(d => d.id === row.dimension_id && !d.is_deleted && accounts.has(d.accounts_id))))
    return unknown("check_dimension");
  const movement = "from" in s;
  const close = data.closeAccounts ?? resolveCloseAccounts(data.accounts, undefined, data.profitAccountRule);
  if (!movement && row.accounts.some(id => close.profitAndLoss.has(id) || id === close.calculatedResult))
    return unknown("check_accounts");
  const short = s.kind === "loan_schedule" && s.current_accounts ? new Set(s.current_accounts) : undefined;
  if (short && s.kind === "loan_schedule" && (short.size !== s.current_accounts?.length ||
      [...short].some(id => !accounts.has(id)))) return unknown("check_accounts");
  if (row.as_of > data.end || (movement ? s.from < data.period.from || s.from > s.to || s.to !== row.as_of
    : row.as_of !== data.period.to)) return unknown("check_period");
  if (s.kind === "fx" && (s.currency === "EUR" || s.rate_date > row.as_of)) return unknown("check_rate");
  if (!movement && data.incompleteOpening) return unknown("incomplete_opening");
  const issues: string[] = [];
  if (s.kind === "fx" && s.rate_date !== row.as_of) issues.push("confirm_rate_date");
  let expected: number;
  try { expected = external(s, issues); }
  catch { return unknown("check_external_schedule"); }
  let total = 0, unassigned = 0, nominal = 0, opening = 0, ledgerCurrent = 0;
  let fxSeen = false, otherCurrency = false;
  const ids = new Set<number>();
  try {
    for (const j of data.journals) {
      if (!j.registered || j.is_deleted || j.effective_date > row.as_of ||
          (movement && (j.effective_date < s.from || j.operation_type === "INITIAL" ||
            isPostedLegacyClose(j, Number(j.effective_date.slice(0,4)), close)))) continue;
      for (const p of j.postings) {
        if (p.is_deleted || !accounts.has(p.accounts_id) || (row.dimension_id != null &&
            p.accounts_dimensions_id != null && row.dimension_id !== p.accounts_dimensions_id)) continue;
        if (p.type !== "D" && p.type !== "C") return unknown("unknown_posting_side");
        if (movement && s.basis !== "net" && p.type !== (s.basis === "debit" ? "D" : "C")) continue;
        const sign = (movement && s.basis !== "net") || p.type === row.positive_side ? 1 : -1;
        if (row.dimension_id != null && p.accounts_dimensions_id == null) {
          unassigned = cents(unassigned + sign * exactCents(verifiedPostingEurAmount(p, j)));
          continue;
        }
        if (s.kind === "fx") {
          const currency = (p.cl_currencies_id || j.cl_currencies_id || "EUR").toUpperCase();
          if (currency === s.currency) {
            fxSeen = true;
            nominal = cents(nominal + sign * exactCents(p.amount));
          } else if (currency !== "EUR") otherCurrency = true;
        }
        const signed = sign * exactCents(verifiedPostingEurAmount(p, j));
        total = cents(total + signed);
        if (short?.has(p.accounts_id)) ledgerCurrent = cents(ledgerCurrent + signed);
        if (j.effective_date < data.period.from || j.operation_type === "INITIAL") opening = cents(opening + signed);
        if (j.id != null) ids.add(j.id);
      }
    }
    const diff = cents(total - expected);
    let maturity: Comparison["maturity"];
    if (s.kind === "loan_schedule") {
      // The anniversary of 29 February falls on the last day of the following February.
      const through = String(Number(row.as_of.slice(0,4)) + 1) + (row.as_of.endsWith("-02-29") ? "-02-28" : row.as_of.slice(4));
      let current = 0, later = 0, overdue = 0;
      for (const payment of s.principal) {
        const amount = exactCents(payment.amount);
        if (payment.due < row.as_of) overdue = cents(overdue + amount);
        if (payment.due <= through) current = cents(current + amount);
        else later = cents(later + amount);
      }
      if (cents(current + later) !== expected) issues.push("schedule_total");
      if (opening !== exactCents(s.opening)) issues.push("opening_difference");
      if (!short) issues.push("current_accounts_required");
      else if (data.accounts.some(a => accounts.has(a.id) &&
          loanSection({ ...a, account_id: a.id }) !== (short.has(a.id) ? "current" : "non_current"))) {
        issues.push("current_account_classification");
      }
      if ((short && current !== ledgerCurrent) ||
          (s.current_in_books != null && current !== exactCents(s.current_in_books))) issues.push("current_principal");
      if (overdue) issues.push("overdue_principal");
      maturity = { through, current_eur: current / 100, ledger_current_eur: short ? ledgerCurrent / 100 : null, long_term_eur: later / 100,
        overdue_eur: overdue / 100, interest_due_separate_eur: s.interest_due };
    }
    if (s.kind === "fixed_assets" && s.cards.reduce((sum,c) => cents(sum + exactCents(c.opening)),0) !== opening)
      issues.push("opening_difference");
    if (s.kind === "fx") {
      if (!fxSeen || otherCurrency) issues.push("check_original_currency");
      if (nominal !== exactCents(s.units)) issues.push("check_original_units");
    }
    if (unassigned) issues.unshift("unassigned_dimension_postings");
    if (diff) issues.unshift("ledger_difference");
    return { ...base, status: issues.length ? "review" : "agrees", expected_eur: expected / 100,
      ledger_eur: total / 100, difference_eur: diff / 100, issues: issues.slice(0,5), maturity,
      ...(issues.length > 5 ? { more_issues: issues.length - 5 } : {}),
      journal_count: ids.size, journal_ids: [...ids].slice(-5) };
  } catch { return unknown("unverified_ledger_amount"); }
}

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0,24);
function review(result: YearCheckResult, data: YearLedger, input: AnnualReviewInput, company?: string | null, connection?: string) {
  const scope = company?.trim() ? digest([connection, company, data.period.from, data.period.to]) : null;
  const rows = input.evidence ?? [];
  const comparable = scope != null && input.scope === scope;
  const seen = new Map<number, number>();
  for (const row of rows) seen.set(row.reference, (seen.get(row.reference) ?? 0) + 1);
  const comparisons: Comparison[] = comparable ? rows.map(row => compare(data, row, seen.get(row.reference)! > 1)) : [];
  const findings = result.findings.filter(f => f.level !== "info");
  const gaps = result.checks.filter(c => c.gaps.length || c.status === "could_not_check").map(c => c.id);
  // An unchanged set of findings can conceal a changed control balance. Bind
  // the evidence to the corresponding check without retaining the source rows.
  const topic: Record<Evidence["source"]["kind"], number> = {
    bank:1, platform:1, fx:1, other:1, investments:1, KMD:6, MTA:6, TSD:13,
    payroll:13, leave:13, loan:10, loan_schedule:10, fixed_assets:12, inventory:14,
  };
  const checks = result.checks.map(c => digest([c, result.findings.filter(f => f.check_id === c.id),
    c.id === 5 ? result.open_balances : null, c.id === 7 ? input.andmesild : null,
    comparisons.map((comparison,i) => ({comparison, input: rows[i]}))
      .filter(pair => topic[pair.input.source.kind] === c.id)
      .sort((a,b) => a.input.reference - b.input.reference)]));
  const complete = result.coverage?.mode === "complete" && result.coverage.status === "complete" &&
    result.purchase_details_missing === 0 && result.ledger_fingerprint != null;
  const previous = input.previous;
  const changed = previous && scope && previous.scope === scope && (!input.scope || comparable) && complete
    ? result.checks.filter((_,i) => checks[i] !== previous.checks[i]).map(c => c.id) : null;
  const pending = result.checks.filter(c => c.pending).map(c => c.id);
  const holds: string[] = [];
  const transfer = input.andmesild;
  const transferStatus = !transfer ? "not_checked" :
    !comparable ? "check_company_scope" :
    transfer.from !== data.period.from || transfer.to !== data.period.to ? "period_mismatch" :
    transfer.transferred_on < transfer.to || transfer.transferred_on > data.asOf ? "check_transfer_date" :
    transfer.status !== "OK" ? "check_transfer_status" :
    input.report_type && (input.report_type === "micro") !== (transfer.type === "ANNUAL-ACCOUNTS-MICRO") ? "check_report_type" : "transferred_per_user";
  if (transfer && transferStatus !== "transferred_per_user") holds.push("check_andmesild");
  const shareMethod = shareMethodCheck({ period: data.period, accounts: data.accounts, journals: data.journals, facts: savedShareMethods(), standard: input.report_standard,
    reportType: transferStatus === "check_report_type" ? undefined : input.report_type ?? (transferStatus !== "transferred_per_user" ? undefined :
      transfer!.type === "ANNUAL-ACCOUNTS-MICRO" ? "micro" : "standard") });
  if (shareMethod && shareMethod.status !== "compatible") holds.push(shareMethod.status === "conflict" ? "share_method_conflict" : "share_method_question");
  if (data.asOf <= data.period.to || result.preliminary) holds.push("period_open");
  if (!scope) holds.push("company_unknown");
  if (!complete) holds.push("incomplete_read");
  if (!result.open_balances || result.open_balances.payables?.total_open == null ||
      result.open_balances.receivables?.total_open == null) holds.push("check_open_balances");
  const balances = [result.open_balances?.payables, result.open_balances?.receivables];
  if (balances.some(side => side?.status_conflicts)) holds.push("payment_status_conflicts");
  if (balances.some(side => side?.prepayment_gap_partners)) holds.push("prepayment_gaps");
  if (balances.some(side => side?.subsequent_gap_partners)) holds.push("subsequent_payment_gaps");
  if (balances.some(side => side?.subsequent_status_conflicts)) holds.push("subsequent_status_conflicts");
  const unresolvedBalances = holds.includes("check_open_balances") || balances.some(side => side?.status_conflicts ||
    side?.prepayment_gap_partners || side?.subsequent_gap_partners || side?.subsequent_status_conflicts);
  if (result.coverage?.cutoff_until && (result.coverage.cutoff_through ?? "") < result.coverage.cutoff_until)
    holds.push("followup_window_open");
  if (gaps.length || data.incompleteOpening) holds.push("evidence_gaps");
  if (pending.length || !result.drafts || Object.values(result.drafts).some(n => n !== 0)) holds.push("drafts_or_unavailable");
  if (findings.length) holds.push("open_findings");
  if (!rows.length) holds.push("external_evidence_required");
  else if (!comparable) holds.push("check_evidence_scope");
  if (comparisons.some(c => c.status !== "agrees")) holds.push("schedule_review");
  const unresolved = [...gaps, ...pending,
    ...result.checks.filter(c => c.status === "not_applicable" || c.status === "clean_except_pending").map(c => c.id),
    ...comparisons.filter(c => c.status !== "agrees").map(c => topic[c.kind])];
  if (holds.includes("followup_window_open")) unresolved.push(4, 5);
  if (unresolvedBalances) unresolved.push(5);
  if (holds.includes("period_open") || data.incompleteOpening || (rows.length && !comparable))
    unresolved.push(...result.checks.map(c => c.id));
  const checkpoint = complete && scope ? annualCheckpoint(scope, checks, result, data, unresolved,
    rows.map(({reference, accounts, as_of, positive_side, dimension_id, source}) =>
      ({reference, accounts, as_of, positive_side, dimension_id, kind: source.kind})).sort((a,b) => a.reference - b.reference)) : null;
  const changes = previous && compareCheckpoints(previous, checkpoint, data, input.finding_offset ?? 0, input.scope);
  const offset = input.offset ?? 0;
  const pageSize = 4;
  return {
    scope, status: holds.length ? "review_required" : "review_forms_and_remaining_scope",
    transfer_status: transferStatus,
    ...(transferStatus === "transferred_per_user" ? {
      transfer_type: transfer!.type,
      portal_action: "Check the existing report in the reporting portal. Compare it with fresh figures before signing. Do not send it again or duplicate closing entries.",
    } : {}),
    ...(shareMethod ? { share_method: shareMethod } : {}),
    holds, gap_checks: gaps, pending_checks: pending, open_groups: groupFindings(findings).length,
    checkpoint,
    ...(changes ? { changed_checks: changes.status === "unavailable" && changes.reason === "invalid_checkpoint" ? null : changed,
      finding_changes: changes } : {}),
    schedules: { supplied: rows.length, compared: comparisons.length, agree: comparisons.filter(c => c.status === "agrees").length,
      offset, rows: comparisons.slice(offset, offset + pageSize),
      ...(offset + pageSize < comparisons.length ? { next_offset: offset + pageSize } : {}) },
    next: "Verify all applicable external schedules, subsequent events and report category. Compare RIK forms. Signing and final submission remain in the portal.",
    filing_verified: false as const,
  };
}
export type AnnualReviewOutput = ReturnType<typeof review> & { finding_checkpoint_omitted?: "retry_full" };
export function attachAnnualReview(result: YearCheckResult, data: YearLedger, input: AnnualReviewInput, company?: string | null, connection?: string) {
  result.annual_review = review(result, data, input, company, connection);
}
