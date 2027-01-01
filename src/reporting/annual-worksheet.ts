import type { Journal } from "../types/api.js";
import { dayBefore, earliestStartFor } from "../financial-period.js";
import { roundMoney } from "../money.js";
import { toCents } from "../money-cents.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { type WorksheetInput, WorksheetError, uniqueRows } from "./annual-worksheet-input.js";
import { noteReview, screenProfile } from "./annual-worksheet-profile.js";
import { explainComparison } from "./annual-worksheet-comparison.js";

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
  retained: number | null;
  openingRetained: number;
  priorResult: number;
  transfers: number[];
  journals: Journal[];
  rows: WorksheetLine[];
  ledgerIssues: string[];
}

function validate(input: WorksheetInput, b: Basis) {
  const { previous, rik, taxonomy } = input;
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

function movements(journals: Journal[]) {
  const index = new Map<number, { id: number | null; date: string; debit: number }[]>();
  for (const j of journals) {
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const list = index.get(p.accounts_id) ?? [];
      list.push({ id: j.id ?? null, date: j.effective_date, debit: (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, j)) });
      index.set(p.accounts_id, list);
    }
  }
  return (row: WorksheetLine) => {
    const accounts = new Set([...(row.components ?? []), ...(row.openingComponents ?? [])].map(c => c.account_id));
    const items = [...accounts].flatMap(id => (index.get(id) ?? []).map(m => ({
      account_id: id, journal_id: m.id, date: m.date, eur: (row.debitPositive ? m.debit : -m.debit) / 100,
    }))).sort((a,b) => Math.abs(b.eur) - Math.abs(a.eur));
    return { count: items.length, largest_postings: items.slice(0, 5), truncated: items.length > 5 };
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
  const differences: { id: string; field: string; expected: number | null; supplied: number | null }[] = [];
  const movement = movements(b.journals);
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
  for (const item of imported.values()) differences.push({ id: item.id, field: "unknown_row", expected: null, supplied: item.amount });
  const val = (id: string) => byId.get(id)!.amount;
  const profit = val("net_profit");
  const category = screenProfile(input.profile ?? {}, val("assets"), b.from, b.to);
  const questions = noteReview(input);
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
    ledger_issues: b.ledgerIssues, category, previous: source(previous),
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
    questions,
    comparison: rik ? { source: source(rik), compared_rows: worksheetRows.filter(r => r.concept).length,
      stage: rik.stage ?? "unspecified", explanation: explainComparison(worksheetRows, rik),
      differences, open_topics: questions.filter(q => q.status === "open").map(q => q.topic),
      scope: "Ainult valitud ridade arvud. Kinnita seosed, täielikkus, ümardus ja hinnangud RIKis." } : null,
  };
}
export type AnnualWorksheet = ReturnType<typeof annualWorksheet>;
