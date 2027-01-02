import type { Account, Journal } from "../types/api.js";
import { dayBefore, earliestStartFor } from "../financial-period.js";
import { roundMoney } from "../money.js";
import { toCents } from "../money-cents.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { createHash } from "node:crypto";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { type WorksheetInput, WorksheetError, uniqueRows } from "./annual-worksheet-input.js";
import { noteReview } from "./annual-notes.js";
import { categoryRule, limitsCover, ordinaryCompany, screenProfile } from "./annual-worksheet-profile.js";
import type { ShareMethodCheck } from "./share-method.js";
import { comparisonQueue, explainComparison, type ComparisonDifference } from "./annual-worksheet-comparison.js";

type Component = { account_id: number; amount: number };
export interface WorksheetLine {
  id: string;
  amount: number;
  opening?: number;
  components?: Component[];
  detailAccounts?: number[];
  openingComponents?: Component[];
  debitPositive?: boolean;
  sum?: string[];
}
interface Basis {
  name?: string | null;
  from: string;
  to: string;
  preliminary: boolean;
  /** Drafts or gaps can still change total assets, so no exemption is granted from them. */
  assetsUnconfirmed?: boolean;
  retained: number | null;
  openingRetained: number;
  priorResult: number;
  transfers: number[];
  journals: Journal[];
  rows: WorksheetLine[];
  ledgerIssues: string[];
  chart: Account[];
  /** A client marked as a related party has postings or invoices in the period. */
  relatedActivity: boolean;
  /** Whether the chosen report allows how shares are booked. Undefined without shares. */
  shareMethod?: ShareMethodCheck;
}

function validate(input: WorksheetInput, b: Basis) {
  const { previous, rik, taxonomy } = input;
  if (input.preview_previous) throw new WorksheetError("Preview the previous report separately.");
  if (input.handover && (!rik || input.postings || input.differences_only))
    throw new WorksheetError("For handover include RIK data and omit postings and differences_only.");
  if (input.differences_only && (!rik || input.postings)) {
    throw new WorksheetError("For differences_only include RIK data and omit postings.");
  }
  if (input.emtak?.coverage === "complete" && input.emtak.detail_limit != null) {
    throw new WorksheetError("Choose complete EMTAK coverage or a sample detail_limit, not both.");
  }
  for (const document of [previous, rik]) {
    if (!document) continue;
    if (!b.name || document.company.trim() !== b.name.trim()) throw new WorksheetError("Confirm the exact active company name before comparing documents.");
    if (document.from > document.to || document.from < earliestStartFor(document.to)) throw new WorksheetError("Invalid source period.");
    uniqueRows(document.rows, row => row.id);
  }
  if (previous && (previous.to !== dayBefore(b.from) || input.profile?.first_year)) {
    throw new WorksheetError("Previous report must immediately precede this financial period and cannot be supplied in the first year.");
  }
  if (rik && (rik.from !== b.from || rik.to !== b.to || rik.taxonomy !== (taxonomy?.version ?? "worksheet-v1"))) {
    throw new WorksheetError("RIK period or taxonomy differs from the worksheet. Use worksheet-v1 for normalized worksheet row IDs.");
  }
  uniqueRows(input.emtak?.products ?? [], p => p.product_id);
  uniqueRows(rik?.emtak ?? [], r => r.code);
  uniqueRows(rik?.reviews ?? [], r => r.review_id);
  uniqueRows(input.notes ?? [], n => n.topic);
  uniqueRows(taxonomy?.mappings ?? [], row => row.id);
  uniqueRows(taxonomy?.mappings ?? [], row => row.concept);
}

function detailRows(details: NonNullable<WorksheetInput["taxonomy"]>["details"] = [], rows: WorksheetLine[]) {
  const mapped = new Set<number>();
  const extra: WorksheetLine[] = [];
  const gaps: { parent: string; uncovered_accounts: number[] }[] = [];
  for (const d of details) {
    const row = rows.find(row => row.id === d.parent);
    if (!row?.components || row.sum) throw new WorksheetError("Map detail accounts under a source row, not a subtotal.");
    for (const id of d.accounts) {
      if (mapped.has(id) || !row.detailAccounts?.includes(id)) {
        throw new WorksheetError("Detail account duplicated or absent from the specified source row.");
      }
      mapped.add(id);
    }
    const components = d.accounts.map(account_id => row.components!.find(a => a.account_id === account_id) ?? { account_id, amount: 0 });
    const prior = row.openingComponents?.filter(a => d.accounts.includes(a.account_id));
    const sum = (items: Component[]) => items.reduce((n, a) => n + toCents(a.amount), 0) / 100;
    extra.push({ id: d.id, components, amount: sum(components), opening: prior && sum(prior), debitPositive: row.debitPositive });
  }
  for (const parent of new Set(details.map(d => d.parent))) {
    const row = rows.find(r => r.id === parent)!;
    const missing = [...new Set([...(row.components ?? []), ...(row.openingComponents ?? [])].map(c => c.account_id).filter(id => !mapped.has(id)))];
    if (missing.length) gaps.push({ parent, uncovered_accounts: missing });
  }
  return { extra, gaps };
}

function movements(b: Basis, request: WorksheetInput["postings"]) {
  const index = new Map<number, { id: number | null; date: string; debit: number;
    dimension_id: number | null; operation_type: string | null;
    posting_id: number | null; operation_id: number | null; client_id: number | null; side: "D" | "C" }[]>();
  for (const j of b.journals) {
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      if (p.type !== "D" && p.type !== "C") throw new WorksheetError("Check missing debit or credit on a source posting.");
      const list = index.get(p.accounts_id) ?? [];
      list.push({ id: j.id ?? null, date: j.effective_date, posting_id: p.id ?? null, side: p.type,
        dimension_id: p.accounts_dimensions_id ?? null, operation_type: j.operation_type ?? null,
        operation_id: j.operations_id ?? null, client_id: j.clients_id ?? null,
        debit: (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, j)) });
      index.set(p.accounts_id, list);
    }
  }
  return (row: WorksheetLine) => {
    const accounts = new Set([...(row.detailAccounts ?? []), ...[...(row.components ?? []),
      ...(row.openingComponents ?? [])].map(c => c.account_id)]);
    const active_accounts = [...accounts].filter(id => index.has(id)).sort((a,b) => a-b);
    const records = active_accounts.flatMap(id => index.get(id)!.map(m => ({
      dimension_id: m.dimension_id, operation_type: m.operation_type,
      account_id: id, journal_id: m.id, posting_id: m.posting_id, operation_id: m.operation_id,
      client_id: m.client_id, side: m.side, date: m.date, eur: (row.debitPositive ? m.debit : -m.debit) / 100,
    }))).sort((a,b) => Math.abs(b.eur) - Math.abs(a.eur) || a.date.localeCompare(b.date) ||
      (a.journal_id ?? 0) - (b.journal_id ?? 0) || (a.posting_id ?? 0) - (b.posting_id ?? 0));
    const items = records.map(({operation_type: _type, ...item}) => item);
    const summary = { count: items.length, active_accounts, largest_postings: items.slice(0, 5), truncated: items.length > 5,
      source_fingerprint: createHash("sha256").update(JSON.stringify(records)).digest("hex") };
    if (request?.row !== row.id) return { ...summary, page: undefined };
    const offset = request.offset ?? 0;
    const split = (parts?: Component[]) => parts?.slice().sort((a, b) => a.account_id - b.account_id);
    const fingerprint = createHash("sha256").update(JSON.stringify([b.name, b.from, b.to, row.id,
      row.opening, row.amount, split(row.openingComponents), split(row.components), summary.source_fingerprint])).digest("hex");
    if (offset > 0 && !b.name?.trim()) throw new WorksheetError("Confirm company identity before paging.");
    if ((offset || request.fingerprint) && fingerprint !== request.fingerprint)
      throw new WorksheetError("Missing or changed posting fingerprint. Restart from the first page.");
    if (offset && offset >= items.length) throw new WorksheetError("Posting offset outside the selected row.");
    return { ...summary, page: { offset, fingerprint, items: items.slice(offset, offset + 50),
      next_offset: offset + 50 < items.length ? offset + 50 : null } };
  };
}

const whole = (amount: number) => Math.sign(amount) * Math.round(Math.abs(toCents(amount)) / 100);
const change = (a: number, b: number) => (toCents(a) - toCents(b)) / 100;
function source(doc: WorksheetInput["previous"] | WorksheetInput["rik"]) {
  if (!doc) return null;
  return { company: wrapUntrustedOcr(doc.company), from: doc.from, to: doc.to, source: wrapUntrustedOcr(doc.source),
    confirmed: doc.confirmed, unit: doc.unit, ...("approved" in doc ? { approved: doc.approved } : { taxonomy: doc.taxonomy }) };
}

export function annualWorksheet(input: WorksheetInput, b: Basis) {
  validate(input, b);
  const { previous, rik, taxonomy, allocation } = input;
  const { extra, gaps } = detailRows(taxonomy?.details, b.rows);
  const rows = [...b.rows, ...extra];
  uniqueRows(rows, row => row.id);
  const byId = new Map(rows.map(r => [r.id, r]));
  const concepts = new Map(taxonomy?.mappings.map(m => [m.id, m.concept]));
  if ([...concepts.keys()].some(id => !byId.has(id))) throw new WorksheetError("Unknown worksheet row in taxonomy.");
  const approved = new Map(previous?.rows.map(r => [r.id, r]));
  if ([...approved.keys()].some(id => !byId.has(id))) throw new WorksheetError("Unknown previous worksheet row.");
  function priorValue(id: string) {
    const old = approved.get(id);
    return old ? roundMoney(old.amount + (old.correction?.delta ?? 0)) : null;
  }
  function priorDifference(id: string, parts: string[]) {
    const amount = priorValue(id);
    const values = parts.map(priorValue);
    if (amount == null || values.some(n => n == null)) return null;
    return change(amount, values.reduce<number>((n, value) => n + toCents(value!), 0) / 100);
  }
  const imported = new Map(rik?.rows.map(r => [r.id, r]));
  const differences: ComparisonDifference[] = [];
  if (input.postings && !byId.get(input.postings.row)?.components) {
    throw new WorksheetError("Choose a worksheet source row. For a subtotal, follow sum_of first.");
  }
  const movement = movements(b, input.postings);
  const worksheetRows = rows.map(row => {
    const old = approved.get(row.id);
    const correction = old?.correction;
    const comparative = priorValue(row.id);
    const delta = comparative == null ? null : change(row.amount, comparative);
    const rounded = whole(row.amount);
    const sourceDifference = row.sum && change(row.amount, row.sum.reduce((n, key) => n + toCents(byId.get(key)!.amount), 0) / 100);
    const concept = taxonomy ? concepts.get(row.id) ?? null : row.id;
    if (rik && concept) {
      const match = imported.get(concept);
      if (match?.amount !== rounded) differences.push({ id: concept, field: "current", expected: rounded, supplied: match?.amount ?? null });
      const expected = comparative == null ? null : whole(comparative);
      if ((match?.comparative ?? null) !== expected || (expected == null && !input.profile?.first_year)) {
        differences.push({ id: concept, field: expected == null ? "unverified_comparative" : "comparative", expected, supplied: match?.comparative ?? null });
      }
      imported.delete(concept);
    }
    return { id: row.id, concept, current_eur: row.amount, cents: toCents(row.amount), whole_eur: rounded,
      rounding_eur: change(rounded, row.amount), previous_eur: old?.amount ?? null,
      correction: correction && { delta: correction.delta, reason: wrapUntrustedOcr(correction.reason), evidence: wrapUntrustedOcr(correction.evidence) },
      comparative_eur: comparative, opening_eur: row.opening ?? null,
      opening_difference_eur: row.opening != null && comparative != null ? change(row.opening, comparative) : null,
      delta_eur: delta, delta_percent: comparative != null && comparative > 0 && row.amount >= 0 ? roundMoney(delta! / comparative * 100) : null,
      sum_of: row.sum, subtotal_difference_eur: sourceDifference,
      comparative_subtotal_difference_eur: row.sum && priorDifference(row.id, row.sum), rounding_residual_eur: row.sum &&
        (sourceDifference === 0 ? rounded - row.sum.reduce((n, key) => n + whole(byId.get(key)!.amount), 0) : null),
      sources: row.components, opening_sources: row.openingComponents, movements: row.components && movement(row) };
  });
  for (const item of imported.values()) {
    differences.push({ id: item.id, field: "unknown_row", expected: null, supplied: item.amount });
    if (item.comparative != null) {
      differences.push({ id: item.id, field: "unknown_comparative", expected: null, supplied: item.comparative });
    }
  }
  const val = (id: string) => byId.get(id)!.amount;
  const profit = val("net_profit");
  const profile = input.profile ?? {};
  const category = screenProfile(profile, val("assets"), b.from, b.to, b.assetsUnconfirmed);
  category.attention.push(...b.shareMethod?.attention ?? []);
  const { questions, report_contents } = noteReview(input, { from: b.from, rows: worksheetRows, chart: b.chart, relatedActivity: b.relatedActivity,
    minimum: screenProfile(profile, val("assets"), b.from, b.to).minimum_screen, confirmed: !b.assetsUnconfirmed,
    supported: ordinaryCompany(profile), periodCovered: limitsCover(b.from, b.to), to: b.to, figures: category.quantitative_category,
    previousCategory: profile.previous_category, rule: categoryRule(profile, val("assets"), val("revenue"), b.from, b.to), assurance: category.assurance });
  const comparativeProfit = priorValue("net_profit");
  const comparativeRetained = priorValue("retained");
  const openingTotal = roundMoney(b.openingRetained + b.priorResult);
  const available = b.retained != null ? roundMoney(b.retained + profit) : null;
  const after = available == null || !allocation ? null : roundMoney(available - allocation.dividends - allocation.reserve);
  const euros = (n: number) => n.toLocaleString("et-EE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " eurot";
  const localDate = (date: string) => date.split("-").reverse().join(".");
  const period = localDate(b.from) + "–" + localDate(b.to);
  const result = profit < 0 ? "kahjum" : "kasum";
  const previousRevenue = priorValue("revenue");
  const summary = [
    "Perioodil " + period + " oli ettevõtte müügitulu " + euros(val("revenue")) + ".",
    ...(previousRevenue == null ? [] : ["Eelmise perioodi võrreldav müügitulu oli " + euros(previousRevenue) + "."]),
    "Aruandeperioodi " + result + " oli " + euros(Math.abs(profit)) + ".",
    "Bilansipäeval oli ettevõttel vara " + euros(val("assets")) + " ja omakapitali " + euros(val("equity")) + ".",
  ].join(" ");
  const proposal = b.preliminary || b.ledgerIssues.length || available == null || after == null ||
    !allocation || after < Math.min(available, 0) ? null :
    available < 0 ? "Ettepanek on jätta " + euros(-available) + " katmata kahjumit järgmistesse perioodidesse." :
    "Jaotamise ettepanek on maksta dividendideks " + euros(allocation.dividends) +
      ", eraldada reservi " + euros(allocation.reserve) + " ja jätta jaotamata kasumiks " + euros(after) + ".";
  return {
    status: b.preliminary ? "preliminary" : "review", period: { from: b.from, to: b.to },
    scope: "Tööleht, mitte esitamisvalmiduse kinnitus. Kulu on negatiivne. Konto liikumised on jooksva perioodi suurimad kirjendid, mitte muutuse lõplik selgitus.",
    ledger_issues: b.ledgerIssues, category, share_method: b.shareMethod ?? null, previous: source(previous),
    taxonomy: taxonomy?.version ?? "worksheet-v1", rows: worksheetRows,
    comparative_balance_difference_eur: priorDifference("assets", ["liabilities", "equity"]),
    missing_previous: input.profile?.first_year ? [] : worksheetRows.filter(r => r.previous_eur == null).map(r => r.id),
    unmapped_rows: worksheetRows.filter(r => !r.concept).map(r => r.id), detail_gaps: gaps,
    retained_bridge: { opening_retained_eur: b.openingRetained, opening_result_eur: b.priorResult,
      after_full_transfer_eur: openingTotal, possible_transfer_journal_ids: b.transfers,
      comparative_result_eur: comparativeProfit,
      difference_before_reserves_eur: comparativeProfit == null || comparativeRetained == null ? null :
        change(openingTotal, roundMoney(comparativeProfit + comparativeRetained)),
      review: "Kontrolli tulemi ülekannet, reserve, varasemate perioodide parandusi ja jaotusotsuseid eraldi." },
    activity_draft: { financial_summary_et: summary, requires_review: true, revenue_eur: val("revenue"), profit_eur: profit, assets_eur: val("assets"), equity_eur: val("equity"),
      management_inputs: ["Põhitegevus ja olulised muutused", "Investeeringud, riskid ja plaanid", "Bilansipäevajärgsed sündmused ja tegevuse jätkuvus"] },
    allocation_draft: { kind: available == null ? "check_retained" : available < 0 ? "loss_coverage" : "profit_allocation",
      proposal_et: proposal, retained_eur: b.retained, result_eur: profit, combined_eur: available, proposed: allocation ?? null,
      remaining_eur: after, exceeds_positive_balance: after == null ? null : after < Math.min(available!, 0),
      caution: "Ettepanek ei ole otsus ega väljamakse. Kontrolli kinnitatud aruannet, piiranguid, reserve, makse, netovara ja maksevõimet." },
    report_contents, questions,
    comparison: rik ? { source: source(rik), compared_rows: worksheetRows.filter(r => r.concept).length,
      stage: rik.stage ?? "unspecified", explanation: explainComparison(worksheetRows, rik),
      review_queue: comparisonQueue(worksheetRows, differences, rik, input),
      differences, open_topics: questions.filter(q => q.status === "open").map(q => q.topic),
      scope: "Ainult valitud ridade arvud. Kinnita seosed, täielikkus, ümardus ja hinnangud RIKis." } : null,
  };
}
export type AnnualWorksheet = ReturnType<typeof annualWorksheet>;
