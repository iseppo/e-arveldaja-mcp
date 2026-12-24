import { exceptionEvidence } from "./period-entries.js";
import { expenseIds, purchaseLines, type PurchaseLine } from "./purchase-lines.js";
import type { CheckResult, YearLedger } from "./types.js";

export const classificationAccountIds = expenseIds;

// Remove billing periods, retaining product model numbers and plan names.
function product(text: string) {
  const key = text.toLowerCase()
    .replace(/\b(?:\d{4}[-./]\d{1,2}(?:[-./]\d{1,2})?|(?:\d{1,2}[-./])?\d{1,2}[-./]\d{4}|20\d\d)\b/gu, " ")
    .replace(/[^\p{L}\d]+/gu, " ").trim().split(/\s+/u)
    .filter(s => !/^(?:jaanuar|veebruar|märts|aprill|mai|juuni|juuli|august|september|oktoober|november|detsember|january|february|march|april|may|june|july|october|december)$/u.test(s))
    .join(" ");
  if (!/\p{L}{3}/u.test(key) || /^(?:arve|ostuarve|invoice|teenus|kaup|kaubad|ost|makse|kulu|service|goods|payment|purchase)(?: |$)/u.test(key) &&
    !/\s\p{L}{3}/u.test(key)) return;
  return key;
}

export function checkClassification(data: YearLedger): CheckResult {
  const gaps = new Set<string>();
  const suppliers = new Map<number, PurchaseLine[]>();
  for (const line of purchaseLines(data, gaps)) {
    if (!line.supplier) continue;
    if (!suppliers.has(line.supplier)) suppliers.set(line.supplier, []);
    suppliers.get(line.supplier)!.push(line);
  }
  const flagged = new Set<PurchaseLine>();
  let applicable = false;
  for (const [supplier, lines] of suppliers) {
    if (new Set(lines.map(l => l.entry)).size < 2) continue;
    applicable = true;
    if (new Set(lines.map(l => l.account)).size < 2) continue;
    const products = new Map<string, PurchaseLine[]>();
    for (const line of lines) {
      const key = product(line.title);
      if (!key || !line.unit) {
        gaps.add("Tarnija " + supplier + " eri kontode oste ei saanud kõiki kirjelduse ja ühikuhinna järgi võrrelda.");
        continue;
      }
      if (!products.has(key)) products.set(key, []);
      products.get(key)!.push(line);
    }
    for (const group of products.values()) {
      // Similarity heuristic only. Require prices within 10% and two
      // different purchases, never two allocations on one document.
      for (const a of group) {
        if (group.some(b => b.entry !== a.entry && b.account !== a.account &&
          Math.max(a.unit!, b.unit!) <= 1.1 * Math.min(a.unit!, b.unit!))) flagged.add(a);
      }
    }
  }
  const result: CheckResult = { findings: [] };
  if (gaps.size) result.gaps = [...gaps];
  else if (!applicable) result.notApplicable = "Samalt tarnijalt ei olnud korduvaid oste.";
  if (flagged.size) {
    const lines = [...flagged];
    const rows = [...new Set(lines.map(l => l.entry))].map(entry =>
      ({ ...entry, reason: "Sarnane ost on teisel kulukontol." }));
    result.findings.push({
      ...exceptionEvidence(rows), code: "purchase_classification", level: "question",
      account_ids: [...new Set(lines.map(l => l.account))], client_ids: [...new Set(lines.map(l => l.supplier!))],
      message: "Sama tarnija sarnase kirjeldusega ostud on kirjendatud eri kulukontodele. Ühikuhinnad erinevad kuni 10 %.",
      question: "Kas nende ostude otstarve oli erinev?",
      action: "Võrdle arveridu ja ümberliigitusi. Sama otstarbega ostude puhul kontrolli konto valikut.",
    });
  }
  return result;
}
