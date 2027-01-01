import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { isStrictDate } from "../strict-date.js";
import { orderedIssues } from "./year-check/grouping.js";
import type { YearCheckResult } from "./year-check/report.js";
import type { Finding, YearLedger } from "./year-check/types.js";

// Keep the checkpoint portable and bounded. Never truncate a set of findings
// and then infer that the omitted rows disappeared on the next run.
const limit = 64;
const key = z.string().regex(/^[a-f0-9]{24}$/);
const snapshot = z.object({
  version: z.literal(1), as_of: z.string().refine(isStrictDate),
  basis: key, unresolved_checks: z.array(z.number().int().min(1).max(15)).max(15),
  rows: z.array(z.string().regex(/^[1-9a-f][smu][A-Za-z0-9_-]{40}$/)).max(limit).nullable(),
  checksum: key,
}).strict();
export const checkpointSchema = z.object({
  scope: key, checks: z.array(key).length(15), findings: snapshot.optional(),
}).strict();
type Checkpoint = z.infer<typeof checkpointSchema>;

const digest = (v: unknown) => createHash("sha256").update(canonicalPlanJson(v));
const short = (v: unknown) => digest(v).digest("base64url").slice(0, 16);
const stamp = (v: unknown) => digest(v).digest("hex").slice(0, 24);
const sorted = <T extends number | string>(values: T[] | undefined) => [...new Set(values)].sort();

// Position + 1 is the public finding ID in this report only. The stored row
// contains a check number, identity strength, code, subject and content digests.
// Reference order and a change to the overall asset base are not corrections.
function encode(f: Finding, scope: string) {
  const { percent_of_assets: _ratio, ...detail } = f;
  const refs = {
    cause_ids: sorted(f.cause_ids), journal_ids: sorted(f.journal_ids),
    sale_ids: sorted(f.sale_ids), purchase_ids: sorted(f.purchase_ids),
    transaction_ids: sorted(f.transaction_ids), client_ids: sorted(f.client_ids),
    account_ids: sorted(f.account_ids), dimension_ids: sorted(f.dimension_ids),
  };
  const causes = refs.cause_ids.filter(id => id !== "balance-confirmation");
  const candidates = causes.length ? causes :
    (["sale", "purchase", "transaction", "journal", "account"] as const)
      .flatMap(kind => refs[`${kind}_ids`].map(id => kind + ":" + id));
  const strength = candidates.length === 1 ? "s" : candidates.length ? "m" : "u";
  const subject = short([scope, candidates]);
  return f.check_id!.toString(16) + strength + short(f.code).slice(0, 8) + subject + short([scope, { ...detail, ...refs }]);
}

export function annualCheckpoint(scope: string, checks: string[], result: YearCheckResult, data: YearLedger,
  unresolved: number[], schedules: unknown): Checkpoint {
  const issues = result.findings.filter(f => f.level !== "info");
  const rows = issues.length > limit || issues.some(f => !f.check_id || f.check_id > 15) ? null
    : orderedIssues(issues).map(f => encode(f, scope));
  // The loader derives the end of saved settings and lookups from asOf.
  // Caller-supplied periods have fixed boundaries, even in an open year.
  const vatBasis = data.vatHistory?.filter(p => p.from <= data.period.to).map(({ from, to, status }) =>
    data.vatFromOwnerSetting === undefined ? { from, to: to > data.period.to ? data.period.to : to, status } : { from, status });
  const body = {
    version: 1 as const, as_of: data.asOf, rows,
    basis: stamp([data.legalForm, data.salesDisabled, data.assetThreshold, data.approved,
      data.profitAccountRule, vatBasis, schedules]),
    unresolved_checks: [...new Set(unresolved)].sort((a,b) => a-b),
  };
  // Detect accidental edits or mixing two checkpoints. This is not a
  // signature: a user-supplied snapshot never authorises any operation.
  return { scope, checks, findings: { ...body, checksum: stamp([scope, checks, body]) } };
}

function decode(rows: string[]) {
  return rows.map((row, i) => ({
    id: i + 1, check: parseInt(row[0], 16), strength: row[1],
    identity: row.slice(0,26), subject: row.slice(10,26), content: row.slice(26),
  }));
}

// A disappearing document or a group whose composition changed is not
// evidence of resolution. Only accept an individual, still visible subject.
function visibleSubjects(data: YearLedger, scope: string) {
  const subjects = new Set<string>();
  const add = (value: string) => subjects.add(short([scope, [value]]));
  const inPeriod = (day: string) => isStrictDate(day) && day >= data.period.from && day <= data.end;
  const accounts = new Set(data.accounts.filter(a => a.is_valid !== false).map(a => a.id));
  const dimensions = new Map(data.dimensions?.filter(d => !d.is_deleted).map(d => [d.id, d.accounts_id]));
  const linked = new Set<string>();
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || !inPeriod(j.effective_date) || !j.postings.some(p => !p.is_deleted)) continue;
    add("journal:" + j.id);
    if (j.operations_id) linked.add(j.operation_type + ":" + j.operations_id);
    for (const p of j.postings) {
      if (p.is_deleted || !accounts.has(p.accounts_id)) continue;
      add("account:" + p.accounts_id);
      if (p.accounts_dimensions_id == null || dimensions.get(p.accounts_dimensions_id) === p.accounts_id)
        add("balance:" + p.accounts_id + "/" + (p.accounts_dimensions_id ?? ""));
    }
  }
  for (const [kind, rows] of [["sale", data.sales], ["purchase", data.purchases]] as const)
    for (const r of rows ?? []) if (r.status === "CONFIRMED" && !r.is_deleted && inPeriod(r.journal_date) &&
      linked.has(kind.toUpperCase() + "_INVOICE:" + r.id)) add(kind + ":" + r.id);
  for (const t of data.transactions ?? []) if (t.status === "CONFIRMED" && !t.is_deleted && inPeriod(t.date) &&
    linked.has("TRANSACTION:" + t.id)) add("transaction:" + t.id);
  return subjects;
}

type Status = "new" | "resolved" | "changed" | "unchanged" | "uncertain";
interface Change { status: Status; check_id: number; finding_id?: number; previous_finding_id?: number }

export function compareCheckpoints(previous: Checkpoint, current: Checkpoint | null, data: YearLedger, offset: number, scope?: string) {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
  if (!current?.findings) return unavailable("incomplete_or_unknown_company");
  if (previous.scope !== current.scope || (scope && scope !== current.scope)) return unavailable("scope_mismatch");
  if (!previous.findings) return unavailable("legacy_checkpoint");
  const { checksum, ...body } = previous.findings;
  if (checksum !== stamp([previous.scope, previous.checks, body])) return unavailable("invalid_checkpoint");
  const before = previous.findings, after = current.findings;
  if (before.as_of > after.as_of) return unavailable("earlier_read");
  if (before.basis !== after.basis) return unavailable("review_inputs_changed");
  if (!before.rows || !after.rows) return unavailable("finding_limit");
  const old = decode(before.rows), now = decode(after.rows);
  const blocked = new Set([...before.unresolved_checks, ...after.unresolved_checks]);
  const changes: Change[] = [];
  let visible: Set<string> | undefined;
  const keys = new Set([...now, ...old].map(r => r.identity));
  for (const key of keys) {
    const prior = old.filter(r => r.identity === key), next = now.filter(r => r.identity === key);
    const [a] = prior, [b] = next;
    const check_id = (a ?? b).check;
    if (prior.length > 1 || next.length > 1) {
      for (const r of prior) changes.push({ status: "uncertain", check_id, previous_finding_id: r.id });
      for (const r of next) changes.push({ status: "uncertain", check_id, finding_id: r.id });
      continue;
    }
    if (a && b) {
      const status = a.content === b.content ? "unchanged" : a.strength === "u" ? "uncertain" : "changed";
      changes.push({ status, check_id, finding_id: b.id, previous_finding_id: a.id });
    } else if (b) {
      const uncertain = blocked.has(check_id) || b.strength === "u";
      changes.push({ status: uncertain ? "uncertain" : "new", check_id, finding_id: b.id });
    } else {
      const ambiguous = now.some(r => r.check === check_id && (r.subject === a.subject || r.strength !== "s"));
      const resolved = !blocked.has(check_id) && a.strength === "s" && !ambiguous &&
        (visible ??= visibleSubjects(data, current.scope)).has(a.subject);
      changes.push({ status: resolved ? "resolved" : "uncertain", check_id, previous_finding_id: a.id });
    }
  }
  const counts = { new: 0, resolved: 0, changed: 0, unchanged: 0, uncertain: 0 };
  for (const change of changes) counts[change.status]++;
  const size = 6;
  changes.sort((a,b) => Number(a.status === "unchanged") - Number(b.status === "unchanged"));
  return {
    status: "compared" as const, counts, unresolved_checks: [...blocked].sort((a,b) => a-b),
    offset, rows: changes.slice(offset, offset + size),
    ...(offset + size < changes.length && { next_offset: offset + size }),
    note: "Resolved means this finding no longer appears for the same visible subject. Verify the source. No correction or approval is implied.",
  };
}
