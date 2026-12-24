import { verifiedPostingEurAmount } from "../../account-postings.js";
import { exactCents } from "../../money-cents.js";
import type { Account } from "../../types/api.js";
import { exceptionEvidence, type Exception } from "./period-entries.js";
import { expenseIds, purchaseLines } from "./purchase-lines.js";
import { isStockAccount } from "./stock.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

export const deviceSearchNote = "Kuludest otsiti ainult tuttavate seadmenimedega oste. Kui annad põhivara alampiiri, aitab see leida ka muid oste.";

const wear = /kulum|amortisatsioon|depreciation|amorti[sz]ation/iu;
const resale = /müügiks|edasimüü|müügikaup|kaubavaru|laovaru|\b(?:inventory|merchandise|resale|for sale)\b/iu;
const excluded = /(?:^|\s)(?:maa|land)(?!\p{L})|maatükk|lõpetamata|pooleliolev|ehitusjärgus|under construction|in progress|ettemaks|prepayment|investeering|investment|väikevahend|väheväärtus/iu;
const equipment = /(?<!\p{L})(?:(?:süle|laua|tahvel)?arvuti|printer|server|monitor|nutitelefon|kaamera|tööpink|traktor|sõiduauto|kaubik|tõstuk|ekskavaator|laptop|computer|camera|forklift|machine|equipment|seadme ost|masina ost)(?!\p{L})/iu;
const incidental = /laadija|kaabel|varuosa|tarvik|tooner|tindikassett|kott|ümbris|hiir|klaviatuur|paber|kapslid|kütus|elekter|\b(?:accessor|charger|cable|case|bag|mouse|keyboard|paper|fuel)/iu;
const services = /remont|hooldus|\brent|üür|liising|teenus|majutus|tarkvara|litsents|kindlustus|reklaam|konsultatsioon|koolitus|tellimus|sidekulu|mobiilside|veokulu|kuutasu|raamatupidamine|töötasu|palgakulu|\b(?:repair|maintenance|rental|lease|service|subscription|hosting|insurance|consulting|advertising|training|saas|software|cloud computing|legal advice|delivery|shipping)/iu;
const otherServices = /(?:õigusabi|koristus|audit|lennupilet(?:id)?|üritus(?:e|te)\s*korrald(?:us|amine))(?!\p{L})/iu;

function family(name: string) {
  if (/muu(?:d)? materiaal|other property,? plant and equipment/iu.test(name)) return "other";
  if (/masin|seadm|seade|machiner|equipment/iu.test(name)) return "machinery";
  if (/ehitis|hoone|building|rajatis/iu.test(name)) return "buildings";
  if (/sõiduk|transpordivahend|vehicle/iu.test(name)) return "vehicles";
  if (/arvuti|computer/iu.test(name)) return "computers";
  if (/inventar|mööbel|furniture/iu.test(name)) return "furniture";
  if (/immateriaal|intangible|tarkvara|software/iu.test(name)) return "intangible";
}

function assetRole(a: Account) {
  const name = a.name_est + " " + a.name_eng;
  if (a.account_type_est !== "Varad" || isStockAccount(a) || excluded.test(name)) return;
  const accumulated = a.balance_type === "C" && wear.test(name);
  const category = family(a.name_est) ?? family(a.name_eng);
  if (accumulated || (a.balance_type === "D" && (a.is_fixed_asset || category || /põhivara|fixed asset/iu.test(name)))) {
    return { accumulated, category };
  }
}

export function assetAccountIds(data: YearLedger) {
  const ids = expenseIds(data);
  for (const a of data.accounts) if (assetRole(a)) ids.add(a.id);
  return ids;
}

function depreciation(data: YearLedger, gaps: Set<string>, findings: Finding[]) {
  const roles = new Map(data.accounts.map(a => [a.id, assetRole(a)]));
  const expenses = expenseIds(data);
  const wearExpenses = new Set(data.accounts.filter(a => expenses.has(a.id) && wear.test(a.name_est + " " + a.name_eng)).map(a => a.id));
  const active = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.end &&
    j.operation_type !== "YEAR_CLOSING" && j.postings.some(p => !p.is_deleted && roles.get(p.accounts_id)));
  if (!active.length) return false;
  if (data.end < data.period.to) {
    gaps.add("Aasta kulumit saab kontrollida majandusaasta lõpus.");
    return true;
  }
  // Match accumulated depreciation to asset families, not account number
  // ranges. An unlabelled contra-account cannot be split among families.
  const categories = new Set(active.flatMap(j => j.postings.flatMap(p => {
    const role = roles.get(p.accounts_id);
    return !p.is_deleted && role && !role.accumulated ? [role.category ?? "other"] : [];
  })));
  const groups = new Map<string, { value: number; charged: number; accounts: Set<number>; journals: Set<number> }>();
  const incomplete = new Set<string>();
  let ambiguous = false;
  for (const j of active) {
    const direct = j.postings.some(p => !p.is_deleted && wearExpenses.has(p.accounts_id));
    const hasExpense = direct || j.postings.some(p => !p.is_deleted && expenses.has(p.accounts_id));
    for (const p of j.postings) {
      const role = roles.get(p.accounts_id);
      if (!role || p.is_deleted) continue;
      let key = role.category ?? "other";
      if (role.accumulated && !role.category) {
        if (categories.size > 1) { ambiguous = true; continue; }
        key = [...categories][0] ?? key;
      }
      const group = groups.get(key) ?? { value: 0, charged: 0, accounts: new Set<number>(), journals: new Set<number>() };
      groups.set(key, group);
      let signed: number;
      try {
        if (data.invalidEur?.has(j.id!)) throw new Error();
        signed = exactCents(verifiedPostingEurAmount(p, j)) * (p.type === "D" ? 1 : -1);
      } catch {
        incomplete.add(key);
        gaps.add("Põhivarakande " + j.id + " eurosummat ei saanud kontrollida.");
        continue;
      }
      group.value += signed;
      group.journals.add(j.id!);
      if (!role.accumulated) group.accounts.add(p.accounts_id);
      if ((direct || (role.accumulated && hasExpense)) && j.effective_date >= data.period.from && j.operation_type !== "INITIAL") {
        group.charged -= signed;
      }
    }
  }
  const missing = [...groups].filter(([key, g]) => !incomplete.has(key) && g.value > 0 && g.charged <= 0);
  if (ambiguous) gaps.add("Akumuleeritud kulumit ei saanud põhivara liikide vahel jaotada.");
  else if (missing.length) findings.push({
    code: "depreciation_missing", level: "question", count: missing.length,
    account_ids: missing.flatMap(([, g]) => [...g.accounts]),
    journal_ids: [...new Set(missing.flatMap(([, g]) => [...g.journals]))],
    amounts: { amount: missing.reduce((sum, [, g]) => sum + g.value, 0) / 100 },
    message: "Põhivaral on jääkväärtus, kuid selle liigi kohta ei leidnud aasta kulumikannet.",
    question: "Millal vara kasutusele võeti ja kas sellelt tuli sel aastal kulumit arvestada?",
    action: "Võrdle põhivarakaarti, kasutuselevõtu kuupäeva ja kulumiarvestust pearaamatuga.",
  });
  return true;
}

export function checkAssets(data: YearLedger): CheckResult {
  const gaps = new Set<string>();
  const findings: Finding[] = [];
  const active = depreciation(data, gaps, findings);
  const largest = new Map<number, Exception>();
  let threshold: number | undefined;
  if (data.assetThreshold != null) {
    try {
      if (data.assetThreshold < 0) throw new Error();
      threshold = exactCents(data.assetThreshold);
    } catch { gaps.add("Ettevõtte põhivara alampiiri ei saanud eurodes kontrollida."); }
  }
  let applicable = active;
  const missing = new Set<number>();
  const resaleAccounts = new Set(data.accounts.filter(a => resale.test(a.name_est + " " + a.name_eng)).map(a => a.id));
  for (const line of purchaseLines(data, gaps)) {
    if (resaleAccounts.has(line.account)) continue;
    if (line.missingDetail) {
      if (line.entry.invoice?.id != null) missing.add(line.entry.invoice.id);
      continue;
    }
    if (incidental.test(line.title) || services.test(line.title) || otherServices.test(line.title) || resale.test(line.title)) continue;
    if (!equipment.test(line.title)) {
      if (threshold == null) continue;
      if (!/\p{L}/u.test(line.title.replace(/^(?:ostu)?arve\b|^(?:invoice|makse|ost|purchase|payment)\b/iu, ""))) {
        if (!line.unit || line.unit >= threshold) gaps.add("Kirjelduseta osturidade sisu ei saanud põhivara hindamiseks kontrollida.");
        continue;
      }
    }
    applicable = true;
    if (!line.unit) {
      gaps.add("Kande " + line.entry.journal.id + " võimaliku põhivara ühikuhinda ei saanud määrata.");
      continue;
    }
    const id = line.entry.journal.id!;
    if ((threshold != null && line.unit < threshold) || (largest.get(id)?.cents ?? 0) >= line.unit) continue;
    largest.set(id, { ...line.entry, cents: line.unit, reason: "Ost on kirjendatud kuluna." });
  }
  if (missing.size) gaps.add((missing.size === 1 ? "Ostuarve " + [...missing][0] : missing.size + " ostuarve") +
    " read jäid põhivara hindamisel kontrollimata.");
  const candidates = [...largest.values()];
  const scope = threshold == null ? " " + deviceSearchNote : "";
  if (candidates.length) findings.unshift({
    ...exceptionEvidence(candidates), code: "asset_expensed", level: "question",
    amounts: { amount: candidates.reduce((max, r) => Math.max(max, r.cents), 0) / 100,
      ...(threshold != null && { threshold: threshold / 100 }) },
    message: "Võimalik põhivara on kirjendatud kuluna. Näidatud on suurim ühikuhind." + scope,
    question: threshold == null ? "Mis on ettevõtte põhivara alampiir ja kas need ostud tuleks põhivarana arvele võtta?"
      : "Kas nende ostude hind ja kasutusiga eeldavad ettevõtte reeglite järgi põhivarana arvelevõtmist?",
    action: "Võrdle iga eseme maksumust ja kasutusiga ettevõtte arvestuspõhimõtetega.",
  });
  if (!gaps.size && !applicable) return { findings, notApplicable: "Põhivara ega võimalikke seadmeoste ei leidnud." + scope };
  return { findings, ...(gaps.size && { gaps: [...gaps] }), ...(scope && { note: deviceSearchNote }) };
}
