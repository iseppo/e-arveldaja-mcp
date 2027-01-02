import { categoryRuleText, managementReportExempt, type CategoryRuleState } from "../estonian-tax-rules-annual-notes.js";
import type { WorksheetInput } from "./annual-worksheet-input.js";

// RPS §3, §14 and AudS §§91–92. Quantitative screen only, for the supported
// 2025–26 closing seasons. Do not extrapolate thresholds to other editions.
const levels = ["micro", "small", "medium", "large"] as const;
const ceilings = [[900000, 450000, 10], [15000000, 7500000, 50], [50000000, 25000000, 250]];
const limits = { audit: [[5000000, 2500000, 50], [15000000, 7500000, 180]],
  review: [[2000000, 1000000, 24], [6000000, 3000000, 72]] };
const countAbove = (numbers: number[], bounds: number[]) => numbers.filter((n, i) => n > bounds[i]).length;
export const ordinaryCompany = (p: Profile) => p.legal_form === "OU" && p.standard === "EFS" &&
  p.consolidated === false && p.group === false && p.special_rules === false && p.schema === "1";
export const limitsCover = (from: string, to: string) => from >= "2024-01-01" && to >= "2025-01-17" && to <= "2026-12-31";
type Profile = NonNullable<WorksheetInput["profile"]>;
type Category = typeof levels[number];
const categoryInputs = (p: Profile, assets: number, from: string, to: string) => limitsCover(from, to) && assets >= 0 &&
  p.average_employees != null && p.annual_income != null ? [p.annual_income, assets, p.average_employees] : null;
const categoryOf = (inputs: number[]): Category => levels[ceilings.findIndex(bounds => countAbove(inputs, bounds) < 2)] ?? "large";

/** RPS §2(6): a category is lost only after two consecutive report dates over its limits.
 * The Act words that rule for losing a category only, so a move to a smaller one stays a check. */
function afterTwoYears(p: Profile, figures: Category): { category: Category | null; state: CategoryRuleState | "no_prior" } {
  if (p.first_year) return { category: figures, state: figures === "micro" ? "same" : "new_company" };
  if (!p.previous_category) return { category: null, state: "no_prior" };
  const step = levels.indexOf(figures) - levels.indexOf(p.previous_category);
  if (step < 0) return { category: null, state: "smaller" };
  if (step === 0) return { category: figures, state: "same" };
  if (p.previous_exceeded === undefined) return { category: null, state: "unknown" };
  return p.previous_exceeded ? { category: figures, state: "second_year_over" } : { category: p.previous_category, state: "first_year_over" };
}

/** The two-year rule for this company in plain words, or undefined when it has nothing to say. */
export function categoryRule(p: Profile, assets: number, salesRevenue: number, from: string, to: string) {
  const inputs = ordinaryCompany(p) ? categoryInputs(p, assets, from, to) : null;
  if (!inputs) return;
  const figures = categoryOf(inputs);
  const { state } = afterTwoYears(p, figures);
  if (state === "no_prior") return;
  const held = p.first_year ? levels[Math.max(levels.indexOf(figures) - 1, 0)] : p.previous_category!;
  const bounds = ceilings[levels.indexOf(held)];
  const number = (n: number) => n.toLocaleString("et-EE", { maximumFractionDigits: 2 });
  const names = ["tulu", "varad", "töötajaid"], units = [" eurot", " eurot", ""];
  const exceeded = !bounds ? [] : inputs.flatMap((n, i) => n > bounds[i] ? [`${names[i]} ${number(n)}${units[i]} (piir ${number(bounds[i])})`] : []);
  const withSales = [salesRevenue, ...inputs.slice(1)];
  const salesHelps = !!bounds && countAbove(inputs, bounds) >= 2 && countAbove(withSales, bounds) < 2;
  return { state, text: categoryRuleText({ state, held, figures, exceeded, ...(salesHelps && { salesWithin: number(salesRevenue) + " eurot" }) }) };
}

export function screenProfile(p: Profile, assets: number, from: string, to: string, assetsUnconfirmed = false) {
  const attention: string[] = [];
  const supported = ordinaryCompany(p);
  if (!supported) attention.push("Kinnita eranditeta kontserniväline OÜ, EFS, konsolideerimata aruanne ja skeem 1. Muul juhul kontrolli kohaldumist eraldi.");
  const inPeriod = limitsCover(from, to);
  if (!inPeriod) attention.push("Periood jääb piirmäärade kontrolli ulatusest välja.");
  if (assets < 0) attention.push("Kontrolli negatiivset varade summat.");
  const inputs = categoryInputs(p, assets, from, to);
  if (!inputs) attention.push("Kontrolli aruandeaasta tulu ja aasta keskmist töötajate arvu.");
  const candidate = inputs && categoryOf(inputs);
  let applicable = supported && !assetsUnconfirmed ? candidate : null;
  if (assetsUnconfirmed) attention.push("Varade summa võib veel muutuda. Kinnita mustandid ja lahenda andmelüngad ning kontrolli seejärel kategooriat ja vabastusi.");
  if (applicable) {
    const rule = afterTwoYears(p, applicable);
    applicable = rule.category;
    if (rule.state === "no_prior") attention.push("Kinnita eelmisel aruandekuupäeval kohaldunud kategooria.");
    if (rule.state === "smaller") attention.push("Näitajad viitavad väiksemale kategooriale. Kontrolli üleminekut enne selle valimist.");
    if (rule.state === "unknown") attention.push("Kas ettevõte ületas eelmise kategooria piirmäärad ka eelmisel aruandekuupäeval?");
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
  const activity = !formatOK ? "check_separately" : !managementReportExempt(applicable) || p.net_assets_compliant === false
    ? "required" : p.net_assets_compliant === true ? "micro_exemption" : "confirm_net_assets";
  return { quantitative_category: candidate, minimum_screen: applicable, selected: p.selected ?? null,
    inputs: { ...p, total_assets: assets }, assurance, activity_report: activity, attention,
    guidance: ["https://abiinfo.rik.ee/majandusaasta-aruannete-esitamine/aruande-kategooria",
      "https://www.riigiteataja.ee/akt/107012025011", "https://www.riigiteataja.ee/et/dyn/126092026003/id/107012025013"],
    scope: "Esialgne piirmäärade kontroll. Kontrolli erireegleid ja perioodi redaktsiooni enne vormi kinnitamist." };
}
