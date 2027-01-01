import { dayBefore, earliestStartFor } from "../financial-period.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { WorksheetError, worksheetMoney, type WorksheetInput } from "./annual-worksheet-input.js";

// Exact worksheet-v1 totals. Never infer a grouped amount from one of its components.
const labels = {
  current_assets: "Kokku käibevarad", fixed_assets: "Kokku põhivarad", assets: "Kokku varad",
  current_liabilities: "Kokku lühiajalised kohustised", long_liabilities: "Kokku pikaajalised kohustised",
  liabilities: "Kokku kohustised", other_equity: "Muu omakapital kokku",
  retained: "Eelmiste perioodide jaotamata kasum (kahjum)", equity: "Kokku omakapital",
  revenue: "Müügitulu", other_income: "Muud äritulud", goods_services: "Kaubad, toore, materjal ja teenused",
  operating_expenses: "Mitmesugused tegevuskulud", staff: "Tööjõukulud", depreciation: "Põhivarade kulum ja väärtuse langus",
  other_expenses: "Muud ärikulud", operating_profit: "Ärikasum (kahjum)", finance: "Finantstulud ja -kulud kokku",
  before_tax: "Kasum (kahjum) enne tulumaksustamist", income_tax: "Tulumaks", net_profit: "Aruandeaasta kasum (kahjum)",
};
const optional = { unmapped: "Kaardistamata tulud ja kulud" };
const keys = new Map<string, string>(Object.entries({ ...labels, ...optional }).flatMap(([id, label]) => [[label, id], [id, id]] as const));
const amount = /^-?(?:\d{1,13}|\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,4})(?:[.,]\d{1,2})?$/;

export function previousPreview(doc: NonNullable<WorksheetInput["preview_previous"]>,
  company: string | null | undefined, period: { from: string; to: string }) {
  if (doc.company !== company?.trim()) throw new WorksheetError("Check the active company before previewing.");
  if (doc.from > doc.to || doc.from < earliestStartFor(doc.to) || doc.to !== dayBefore(period.from))
    throw new WorksheetError("Preview the immediately preceding financial period.");
  const lines = doc.rows.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines[0] !== "rida\tsumma" || lines.length > 401)
    throw new WorksheetError("Use TSV header rida\tsumma and at most 400 lines.");
  const seen = new Set<string>();
  const rows: { id: string; amount: number }[] = [];
  const issues: { line: number; issue: string }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split("\t").map(c => c.trim());
    const id = keys.get(cells[0]);
    const value = Number(cells[1]?.replace(/[ \u00a0\u202f]/g, "").replace(",", "."));
    const line = i + 1;
    if (cells.length !== 2 || /[\r\u0000]/.test(lines[i])) issues.push({ line, issue: "invalid_columns" });
    else if (!id) issues.push({ line, issue: "unknown_row" });
    else if (seen.has(id)) issues.push({ line, issue: "duplicate_row" });
    else if (!amount.test(cells[1]) || !worksheetMoney.safeParse(value).success) issues.push({ line, issue: "invalid_amount" });
    else {
      seen.add(id);
      rows.push({ id, amount: value });
    }
  }
  const missing = Object.keys(labels).filter(id => !seen.has(id));
  return {
    view: "preview_previous" as const, period: { from: period.from, to: period.to },
    company: wrapUntrustedOcr(doc.company), source: wrapUntrustedOcr(doc.source),
    from: doc.from, to: doc.to, unit: doc.unit, taxonomy: "worksheet-v1",
    template: labels, optional, issues, missing, parsed_count: rows.length,
    rows: issues.length || !rows.length ? null : rows,
    scope_et: "Ainult eelvaade. Kontrolli märke, summasid, puuduvaid ridu ja kinnitamist algdokumendist. Muu omakapital ei sisalda jaotamata kasumit ega aruandeaasta tulemit. Puuduv rida jääb teadmata.",
  };
}
export type AnnualPreviousPreview = ReturnType<typeof previousPreview>;
