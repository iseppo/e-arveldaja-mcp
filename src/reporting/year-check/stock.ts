import { shiftMonths } from "../../financial-period.js";
import type { Account, Journal } from "../../types/api.js";
import { debit } from "./holders.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

export function isStockAccount(a: Account) {
  if (a.account_type_est !== "Varad" || a.is_fixed_asset || a.balance_type === "C") return false;
  const name = a.name_est + " " + a.name_eng;
  if (/ettemaks|allahind|prepay|write.down|invest|aktsia|väärtpaber|võlakir|osalus|fondiosak|securit|shares|stock market|financial instrument|\b(?:bonds?|funds?|etfs?|stocks)\b/i.test(name)) return false;
  if (/varud|laovaru|laoseis|kaubavaru|kaubad|müügikaup|kaup laos|tooraine|materjalid|valmistoodang|lõpetamata (?:too|töö)|pooltoot|inventor(?:y|ies)|merchandise|\bstock\b|raw materials|finished goods|work in progress/i.test(name)) return true;
  // Resale equipment can belong to a shop. Other assets held for sale do
  // not in themselves establish that the business carries merchandise.
  return /müügiks|edasimüü[kg]|\b(?:for sale|resale)\b/i.test(name) &&
    !/põhivara|kinnisvara|finantsvara|maatükk|nõu(?:de|e)|laen|(?:^|\s)maa(?!\p{L})|property|assets?|receivables?|loans?|\bland\b/iu.test(name);
}

export function stockAccountIds(data: YearLedger) {
  return new Set(data.accounts.filter(isStockAccount).map(a => a.id));
}

function countEvidence(j: Journal, end: string) {
  const text = [j.title, j.document_number].join(" ");
  if (!/inventuur|inventeerimi|laoloendus|stock[ -]?(?:count|tak)|inventory count|physical inventory/i.test(text) ||
      /tegemata|puudub|ootel|tühista|plaan|pending|missing|cancel|not counted/i.test(text)) return false;
  const dates = text.match(/\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4}/g);
  if (dates) return dates.includes(end) || dates.includes(end.split("-").reverse().join("."));
  return j.effective_date > shiftMonths(end, -1) && j.effective_date <= end;
}

interface Row { j: Journal; cents: number; dim?: number }

export function checkStock(data: YearLedger): CheckResult {
  const ids = stockAccountIds(data);
  const rows = new Map<number, Row[]>();
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date > data.asOf) continue;
    for (const p of j.postings) {
      if (p.is_deleted || !ids.has(p.accounts_id)) continue;
      if (p.type !== "D" && p.type !== "C") {
        return { findings: [], gaps: [`Kande ${j.id} varude rea deebet või kreedit ei selgunud.`] };
      }
      const list = rows.get(p.accounts_id) ?? [];
      list.push({ j, cents: debit(p, j), dim: p.accounts_dimensions_id ?? undefined });
      rows.set(p.accounts_id, list);
    }
  }
  const balances: NonNullable<Finding["balances"]> = [];
  const reasons = new Set<string>();
  const evidence = new Set<Journal>();
  let active = false;
  for (const [id, list] of rows) {
    // A subsequent receipt is not a correction of a year-end shortage.
    const cancelled = new Set<Row>();
    for (const r of list) {
      if (r.j.parent_id == null || r.j.operation_type === "INITIAL") continue;
      const source = list.find(s => s.j.id === r.j.parent_id && s.j.effective_date <= r.j.effective_date &&
        s.j.operation_type !== "INITIAL" && s.dim === r.dim && s.cents === -r.cents && !cancelled.has(s));
      if (source) { cancelled.add(source); cancelled.add(r); }
    }
    const valid = list.filter(r => !cancelled.has(r));
    const booked = valid.filter(r => r.j.effective_date <= data.end);
    const current = booked.filter(r => r.j.effective_date >= data.period.from && r.j.operation_type !== "INITIAL");
    const total = booked.reduce((s, r) => s + r.cents, 0);
    if (!total && !current.length) continue;
    active = true;
    const counted = valid.some(r => r.j.operation_type !== "INITIAL" && r.j.effective_date >= data.period.from &&
      countEvidence(r.j, data.period.to));
    const missing = data.end === data.period.to && total > 0 && !counted;
    if (!missing && total >= 0) continue;
    if (total < 0) reasons.add("Varude lõppsaldo oli negatiivne.");
    if (missing && !current.some(r => r.cents)) reasons.add("Varude saldo püsis aasta jooksul muutumata.");
    if (missing) reasons.add("Kannetest ei selgunud, kas aastalõpu inventuur tehti.");
    balances.push({ account_id: id, balance: total / 100 });
    for (const r of booked) evidence.add(r.j);
  }
  if (!active) return { findings: [], notApplicable: "Varude jääki ega liikumist ei leitud." };
  const limit = "Inventuurileht ei ole e-arveldajas nähtav. Kontrollisin ainult lõppsaldot.";
  const pending = data.end < data.period.to ? { gaps: ["Majandusaasta ei ole lõppenud. " + limit] } : {};
  if (!balances.length) return { findings: [], ...pending };
  reasons.add(limit);
  balances.sort((a, b) => a.account_id - b.account_id);
  const journal_ids = [...evidence].sort((a, b) => b.effective_date.localeCompare(a.effective_date))
    .flatMap(j => j.id == null ? [] : [j.id]);
  return { ...pending, findings: [{
    code: "stock_review", level: "question", date: data.end, message: [...reasons].join(" "),
    account_ids: balances.map(b => b.account_id), balances, journal_ids,
    ...(journal_ids.length === 1 ? { cause_ids: ["journal:" + journal_ids[0]] } : {}),
    question: "Kas laoseis vastab loenduse tulemustele?",
    action: "Võrdle saldosid inventuurilehega. Kontrolli kauba saabumise ja väljastamise kuupäevi.",
  }] };
}
