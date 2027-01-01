import { createHash } from "node:crypto";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { toCents } from "../money-cents.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { WorksheetError, type WorksheetInput } from "./annual-worksheet-input.js";

type Row = {
  id: string;
  concept: string | null;
  whole_eur: number;
  sources?: { account_id: number; amount: number }[];
  movements?: { source_fingerprint: string };
  sum_of?: string[];
  subtotal_difference_eur?: number;
  rounding_residual_eur?: number | null;
};

export type ComparisonDifference = {
  id: string;
  field: "current" | "comparative" | "unverified_comparative" | "unknown_row" | "unknown_comparative";
  expected: number | null;
  supplied: number | null;
};

function action(d: ComparisonDifference) {
  switch (d.field) {
    case "unknown_row":
    case "unknown_comparative": return "Kontrolli tundmatu rea seost valitud vormi ja taksonoomiaga.";
    case "unverified_comparative": return "Kontrolli kinnitatud eelmist aruannet või esimese aasta valikut.";
    case "comparative": return d.supplied == null
      ? "Kontrolli puuduvat võrdlusarvu vormil."
      : "Võrdle eelmise aruande summat ja dokumenteeritud parandusi.";
    case "current": return d.supplied == null
      ? "Kontrolli puuduvat rida vormil. Puuduv summa ei tähenda nulli."
      : "Kontrolli lähtekontosid, vormi liigitust ja ümardust.";
  }
}

const digest = (data: unknown) => createHash("sha256").update(canonicalPlanJson(data)).digest("hex");
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const accountCents = (sources: Row["sources"]) => sources?.map(a => [a.account_id, toCents(a.amount)])
  .sort(([a], [b]) => a - b);

// Check the raw signed differences before any proposed reclassification.
// Opposite signs anywhere under the same total can mask each other, even
// across several subtotal levels or when the net effect is nonzero.
function roundingCandidates(rows: Row[], rik: NonNullable<WorksheetInput["rik"]>) {
  const amounts = new Map(rik.rows.map(r => [r.id, r.amount]));
  const eligible = new Set<string>();
  const children = new Map(rows.map(r => [r.id, r.sum_of ?? []]));
  const parts = new Set(rows.flatMap(r => r.sum_of ?? []));
  const deltas = new Map<string, number>();
  if (amounts.size !== rows.length) return eligible;
  for (const row of rows) {
    const amount = row.concept && amounts.get(row.concept);
    if (typeof amount !== "number") return eligible;
    deltas.set(row.id, amount - row.whole_eur);
  }
  for (const root of rows.filter(r => !parts.has(r.id))) {
    const group = new Set([root.id]);
    for (const id of group) for (const child of children.get(id) ?? []) group.add(child);
    const signs = new Set([...group].map(id => Math.sign(deltas.get(id)!)).filter(Boolean));
    if (signs.size === 1) for (const id of group) if (!children.get(id)?.length) eligible.add(id);
  }
  return eligible;
}

// An explanation can depend on other rows (offsets, subtotals, EMTAK).
// By default bind notes to the whole comparison, excluding the notes themselves
// and presentation data such as wrapped text with random nonces.
export function comparisonQueue(rows: (Row & { cents: number; opening_sources?: Row["sources"] })[],
  differences: ComparisonDifference[], rik: NonNullable<WorksheetInput["rik"]>, input: WorksheetInput) {
  const { reviews, rows: supplied, emtak, ...source } = rik;
  const { previous, taxonomy } = input;
  const context = {
    source,
    emtak: emtak?.slice().sort((a, b) => Number(a.code) - Number(b.code) || a.code.length - b.code.length),
    first_year: input.profile?.first_year,
    previous: previous && { ...previous, rows: [...previous.rows].sort(byId) },
    details: taxonomy?.details?.map(d => ({ ...d, accounts: [...d.accounts].sort((a,b) => a - b) })).sort(byId),
  };
  const ledger = rows.map(r => ({ id: r.id, concept: r.concept, cents: r.cents, postings: r.movements?.source_fingerprint,
    sources: accountCents(r.sources), opening: accountCents(r.opening_sources) })).sort(byId);
  const snapshot = digest({ ...context, supplied: [...supplied].sort(byId), ledger });
  const rowContext = digest({ ...context, mappings: ledger.map(({ id, concept }) => ({ id, concept })) });
  const byConcept = new Map(ledger.map(r => [r.concept, r]));
  const byForm = new Map(supplied.map(r => [r.id, r]));
  const eligible = taxonomy?.details?.length ? new Set<string>() : roundingCandidates(rows, rik);
  const pending = new Map(reviews?.map(r => [r.review_id, r]));
  const items = differences.map(d => {
    const review_id = digest({ snapshot, difference: d });
    // Narrow opt-in only for an independently evidenced one-euro rounding
    // difference on a source row. Never use for offsets or subtotals.
    const row = byConcept.get(d.id);
    const row_review_id = row?.postings && d.field === "current" && d.expected != null && d.supplied != null &&
      Math.abs(d.expected - d.supplied) === 1 && Math.abs(d.supplied * 100 - row.cents) < 100 && eligible.has(row.id)
      ? digest({ rowContext, row, supplied: byForm.get(d.id), difference: d }) : undefined;
    const independent = row_review_id && pending.get(row_review_id);
    if (independent && (independent.category !== "rounding" || pending.has(review_id)))
      throw new WorksheetError("Use row_review_id only for an independent rounding explanation. Send one review per difference.");
    const note = independent || pending.get(review_id);
    if (row_review_id) pending.delete(row_review_id);
    pending.delete(review_id);
    return {
      ...d, worksheet_id: row?.id ?? null, review_id, row_review_id,
      status: note ? "owner_explained" as const : "open" as const,
      owner_review: note ? { category: note.category, scope: independent ? "single_row" : "comparison", reason: wrapUntrustedOcr(note.reason),
        evidence: wrapUntrustedOcr(note.evidence) } : null,
      action_et: action(d),
    };
  });
  const open = items.filter(i => i.status === "open").length;
  return {
    total: items.length, open, owner_explained: items.length - open, items,
    stale_reviews: [...pending.keys()],
    scope_et: "Iga arvuline erinevus ja puuduv väärtus jääb nähtavaks. Omaniku selgitus ei kinnita tõendit ega esitamisvalmidust. Muutunud võrdluse korral kontrolli selgitusi uuesti. Lisade ja kaardistamata ridade kontroll on eraldi.",
  };
}

// Keep the raw differences intact. Only the working copy below nets a
// possible revenue reclassification before following the subtotal chain.
export function explainComparison(rows: Row[], rik: NonNullable<WorksheetInput["rik"]>) {
  const amounts = new Map(rik.rows.map(r => [r.id, r.amount]));
  const supplied = new Map<string, number>();
  const delta = new Map<string, number>();
  for (const row of rows) {
    const eur = row.concept ? amounts.get(row.concept) : undefined;
    if (eur == null) continue;
    supplied.set(row.id, eur);
    delta.set(row.id, eur - row.whole_eur);
  }
  const matching = [...delta.values()].filter(n => n === 0).length;
  const balanceGap = (values: Map<string, number>) => {
    const assets = values.get("assets");
    const liabilities = values.get("liabilities");
    const equity = values.get("equity");
    return assets == null || liabilities == null || equity == null ? null : assets - liabilities - equity;
  };
  const revenue = supplied.get("revenue");
  const total = rik.emtak?.reduce((n, r) => n + r.amount, 0);
  const emtak = total == null ? null : {
    total_eur: total,
    difference_from_supplied_revenue_eur: revenue == null ? null : total - revenue,
  };
  function possibleReclassification() {
    const sales = delta.get("revenue");
    const other = delta.get("other_income");
    if (!sales || !other || Math.sign(sales) === Math.sign(other)) return null;
    const amount = Math.min(Math.abs(sales), Math.abs(other));
    const moved = Math.sign(sales) * amount;
    delta.set("revenue", sales - moved);
    delta.set("other_income", other + moved);
    const from = moved > 0 ? "other_income" : "revenue";
    const to = moved > 0 ? "revenue" : "other_income";
    const sources = (id: string) => rows.find(r => r.id === id)?.sources ?? [];
    return {
      from, to, overlapping_eur: amount,
      from_accounts: sources(from), to_accounts: sources(to),
      exact_amount_accounts: sources(from).filter(a => a.amount === amount).map(a => a.account_id),
      // The supplied breakdown can corroborate an addition to sales only.
      matching_emtak: moved > 0 && emtak?.difference_from_supplied_revenue_eur === 0
        ? rik.emtak!.filter(r => r.amount === amount) : [],
      remaining_revenue_eur: sales - moved, remaining_other_income_eur: other + moved,
      review_et: "Võimalik ümberliigitus. Kontrolli mõlema rea kontosid, algdokumente ja müügitulu jaotust. Summade kattumine ei tõenda tehingute samasust.",
    };
  }
  const reclassification = possibleReclassification();
  const next = new Map<string, string>();
  const offsets: { subtotal: string; parts: { id: string; difference_eur: number }[] }[] = [];
  const subtotalChecks = [];
  for (const row of rows) {
    if (!row.sum_of || !supplied.has(row.id)) continue;
    const missing = row.sum_of.filter(id => !supplied.has(id));
    const gap = missing.length ? null : supplied.get(row.id)! - row.sum_of.reduce((n, id) => n + supplied.get(id)!, 0);
    if (gap !== 0 || row.subtotal_difference_eur !== 0 || row.rounding_residual_eur !== 0) {
      subtotalChecks.push({ id: row.id, missing_parts: missing, supplied_minus_parts_eur: gap,
        worksheet_minus_parts_eur: row.subtotal_difference_eur, worksheet_rounding_eur: row.rounding_residual_eur });
      continue;
    }
    // Both sides must add up. Equal amounts alone, even one euro, are
    // insufficient if a sibling is unknown or changes the subtotal too.
    const parts = row.sum_of.map(id => ({ id, difference_eur: delta.get(id)! })).filter(p => p.difference_eur !== 0);
    if (parts.length === 1 && parts[0].difference_eur === delta.get(row.id)) next.set(parts[0].id, row.id);
    if (parts.length > 1 && delta.get(row.id) === 0) offsets.push({ subtotal: row.id, parts });
  }
  const dependent = new Set(next.values());
  const groups = [];
  for (const [id, difference_eur] of delta) {
    if (!difference_eur || dependent.has(id)) continue;
    const chain = [id];
    for (let parent = next.get(id); parent; parent = next.get(parent)) chain.push(parent);
    groups.push({ id, difference_eur, rows: chain,
      review_et: Math.abs(difference_eur) === 1
        ? "Kontrolli ühe euro jääki lähteandmete ja vormi ümardusega. Põhjus pole tõendatud."
        : "Kontrolli lähtekontosid ja aruande rea koosseisu." });
  }
  return {
    supplied_current_rows: supplied.size, matching_current_rows: matching,
    missing_current_rows: rows.filter(r => r.concept && !supplied.has(r.id)).map(r => r.id),
    assets_minus_liabilities_and_equity: {
      supplied_eur: balanceGap(supplied),
      rounded_worksheet_eur: balanceGap(new Map(rows.map(row => [row.id, row.whole_eur]))),
    },
    emtak, possible_reclassification: reclassification, residual_groups: groups,
    offsetting_differences: offsets, subtotal_checks: subtotalChecks,
    scope_et: "Jooksva perioodi sisend miinus täiseurodes tööleht. Allika etapi määrab kasutaja. Sama jäägiga seotud ridu ära liida. Kontrolli võrdlusandmeid eraldi.",
  };
}
