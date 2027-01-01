import type { WorksheetInput } from "./annual-worksheet-input.js";

type Row = {
  id: string;
  concept: string | null;
  whole_eur: number;
  sources?: { account_id: number; amount: number }[];
  sum_of?: string[];
  subtotal_difference_eur?: number;
  rounding_residual_eur?: number | null;
};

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
