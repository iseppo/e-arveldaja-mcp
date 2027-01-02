import type { WorksheetInput } from "./annual-worksheet-input.js";
import { wrapUntrustedOcr } from "../mcp-json.js";

// RPS §3, §14 and AudS §§91–92. Quantitative screen only, for the supported
// 2025–26 closing seasons. Do not extrapolate thresholds to other editions.
const levels = ["micro", "small", "medium", "large"] as const;
const ceilings = [[900000, 450000, 10], [15000000, 7500000, 50], [50000000, 25000000, 250]];
const limits = { audit: [[5000000, 2500000, 50], [15000000, 7500000, 180]],
  review: [[2000000, 1000000, 24], [6000000, 3000000, 72]] };
const countAbove = (numbers: number[], bounds: number[]) => numbers.filter((n, i) => n > bounds[i]).length;
export function screenProfile(p: NonNullable<WorksheetInput["profile"]>, assets: number, from: string, to: string, assetsUnconfirmed = false) {
  const attention: string[] = [];
  const supported = p.legal_form === "OU" && p.standard === "EFS" && p.consolidated === false &&
    p.group === false && p.special_rules === false && p.schema === "1";
  if (!supported) attention.push("Kinnita eranditeta kontserniväline OÜ, EFS, konsolideerimata aruanne ja skeem 1. Muul juhul kontrolli kohaldumist eraldi.");
  const inPeriod = from >= "2024-01-01" && to >= "2025-01-17" && to <= "2026-12-31";
  if (!inPeriod) attention.push("Periood jääb piirmäärade kontrolli ulatusest välja.");
  if (assets < 0) attention.push("Kontrolli negatiivset varade summat.");
  const inputs = inPeriod && assets >= 0 && p.average_employees != null && p.annual_income != null
    ? [p.annual_income, assets, p.average_employees] : null;
  if (!inputs) attention.push("Kontrolli aruandeaasta tulu ja aasta keskmist töötajate arvu.");
  const candidate = inputs && (levels[ceilings.findIndex(bounds => countAbove(inputs, bounds) < 2)] ?? "large");
  let applicable = supported && !assetsUnconfirmed ? candidate : null;
  if (assetsUnconfirmed) attention.push("Varade summa võib veel muutuda. Kinnita mustandid ja lahenda andmelüngad ning kontrolli seejärel kategooriat ja vabastusi.");
  if (applicable && !p.first_year) {
    if (!p.previous_category) {
      applicable = null;
      attention.push("Kinnita eelmisel aruandekuupäeval kohaldunud kategooria.");
    } else if (levels.indexOf(applicable) < levels.indexOf(p.previous_category)) {
      // Prior excess over the old ceiling cannot establish eligibility for a
      // lower category. Never infer the exemption from a single smaller year.
      applicable = null;
      attention.push("Näitajad viitavad väiksemale kategooriale. Kontrolli varasema perioodi näitajaid ja kategooria muutmise õigust.");
    } else if (levels.indexOf(applicable) > levels.indexOf(p.previous_category)) {
      if (p.previous_exceeded === false) applicable = p.previous_category;
      else if (p.previous_exceeded === undefined) {
        applicable = null;
        attention.push("Kontrolli eelmise kategooria piirmäärade ületamist kahel järjestikusel aruandekuupäeval.");
      }
    }
  }
  const formatOK = !!(applicable && p.selected && levels.indexOf(p.selected) >= levels.indexOf(applicable));
  if (!formatOK) attention.push("Vali kinnitatud miinimumile vastav või kõrgem kategooria.");
  if (p.selected === "medium" || p.selected === "large") attention.push("Täismahus aruanne jääb töölehe ulatusest välja.");
  const auditNumbers = supported && inPeriod && assets >= 0 && p.average_employees != null && p.audit_income != null
    ? [p.audit_income, assets, p.average_employees] : null;
  const exceeds = ([pair, single]: number[][]) => auditNumbers &&
    (countAbove(auditNumbers, pair) >= 2 || countAbove(auditNumbers, single) >= 1);
  const assurance = !auditNumbers ? "check_separately" : exceeds(limits.audit) ? "audit_threshold" :
    exceeds(limits.review) ? "review_threshold" : assetsUnconfirmed ? "check_separately" : "below_general_thresholds";
  if (!auditNumbers) attention.push("Kontrolli AudS-i aluseks olevat müügitulu või tulu, keskmist töötajate arvu ja erandeid.");
  const activity = !formatOK ? "check_separately" : p.selected !== "micro" || p.net_assets_compliant === false
    ? "required" : p.net_assets_compliant === true ? "micro_exemption" : "confirm_net_assets";
  return { quantitative_category: candidate, minimum_screen: applicable, selected: p.selected ?? null,
    inputs: { ...p, total_assets: assets }, assurance, activity_report: activity, attention,
    guidance: ["https://abiinfo.rik.ee/majandusaasta-aruannete-esitamine/aruande-kategooria",
      "https://www.riigiteataja.ee/akt/107012025011", "https://www.riigiteataja.ee/et/dyn/126092026003/id/107012025013"],
    scope: "Esialgne piirmäärade kontroll. Kontrolli erireegleid ja perioodi redaktsiooni enne vormi kinnitamist." };
}

const topics = {
  policies: "Kinnita arvestuspõhimõtted ja muutused, sh hindamine ja varasemate vigade parandused.",
  employees: "Kontrolli tööjõukulu ja aasta keskmist töötajate arvu palgaandmetest.",
  related_parties: "Suhete kehtivus, tehingud, laenud, intress, alg- ja lõppsaldo ning tagatised?",
  guarantees: "Millised tagatised ja garantiid kehtisid bilansipäeval?",
  subsequent_events: "Millised hilisemad sündmused nõuavad korrigeerimist või avalikustamist?",
  going_concern: "Kas rahavoog ja rahastus toetavad tegevuse jätkuvust?",
  management_pay: "Kontrolli juhtkonna tasusid ja muid hüvesid.",
  loans: "Kontrolli nõudeid ja kohustisi lepingute, tähtaegade, sh järgmise 12 kuu osa, ja intresside alusel.",
  commitments: "Millised bilansivälised või tingimuslikud kohustised vajavad avalikustamist?",
  share_capital: "Võrdle osakapitali ja reserve registri, põhikirja ja otsustega.",
  inventory: "Võrdle varude kogust ja väärtust inventuuriga.",
  fixed_assets: "Kontrolli põhivarakaartide liikumisi, kasutusiga, kulumit ja allahindlusi.",
};
export function noteReview(input: WorksheetInput) {
  return Object.entries(topics).map(([topic, question]) => {
    const reply = input.notes?.find(r => r.topic === topic);
    return { topic, question,
      basis: topic === "related_parties" && input.profile?.selected === "micro" ? "optional_review" : "check_applicability",
      status: reply ? "owner_supplied" : "open",
      answer: wrapUntrustedOcr(reply?.answer), evidence: wrapUntrustedOcr(reply?.evidence) };
  });
}
