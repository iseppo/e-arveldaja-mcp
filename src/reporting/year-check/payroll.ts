import { payrollLiabilityCandidates, resolvePayrollLiability } from "../../banking/salary-payment.js";
import { shiftMonths } from "../../financial-period.js";
import { paymentDeadline } from "../../limited-vat.js";
import type { Journal } from "../../types/api.js";
import { debit } from "./holders.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Role = "salary" | "board" | "socialCost" | "payable" | "holiday" | "social" | "vat" | "incomeTax" | "tax" | "prepaid";
function roles(data: Pick<YearLedger, "accounts">) {
  const salary = payrollLiabilityCandidates(resolvePayrollLiability(data.accounts));
  const map = new Map<number, Role>();
  for (const a of data.accounts) {
    const name = a.name_est + " " + a.name_eng;
    const social = /sotsiaalmaks|töötuskindlust|kogumispension|palgamaks|payroll tax|social tax|unemployment insurance/i.test(name);
    if (a.account_type_est === "Varad") {
      if (/maksude ettemaks|maksu(?:de)?[ -]?ettemaks|(?:e?mta|maksu.*tolliamet).*ettemaks|^ettemaksukonto\s|tax prepayment|prepaid tax|etcb prepayment/i.test(name)) map.set(a.id, "prepaid");
    } else if (a.account_type_est === "Kohustused") {
      if (/puhkus|holiday|vacation|annual leave/i.test(name)) map.set(a.id, "holiday");
      else if (social) map.set(a.id, "social");
      else if (salary.includes(a.id) || /palgavõl|töötasuvõl|võlad töötajatele|payables to employees|salary payable|wages payable/i.test(name)) map.set(a.id, "payable");
      else if (a.is_vat_account || /käibemaks|\bvat\b/i.test(name)) map.set(a.id, "vat");
      else if (/tulumaks|income tax/i.test(name)) map.set(a.id, "incomeTax");
      else if (/maamaks|aktsiis|maksuvõl|maksukohust|maksud|\btax(?:es)?\b/i.test(name)) map.set(a.id, "tax");
    } else if (a.account_type_est === "Kulud") {
      if (social) map.set(a.id, "socialCost");
      else if (/juhatuse liikme|board (?:member|fee)/i.test(name)) map.set(a.id, "board");
      else if (/palk|palga|töötasu|tööjõukulu|salar(?:y|ies)|wages|payroll/i.test(name)) map.set(a.id, "salary");
    }
  }
  return map;
}

export function payrollAccountIds(data: Pick<YearLedger, "accounts">) {
  return new Set(roles(data).keys());
}

interface Row { j: Journal; account: number; role: Role; cents: number }
const cost = (role: Role) => role === "salary" || role === "board" || role === "socialCost";
const month = (day: string) => day.slice(0, 7);

function movements(data: YearLedger): Row[] | string {
  const accounts = roles(data);
  const rows: Row[] = [];
  const originals = new Map<number, Row[]>();
  const cancelled = new Set<Row>();
  const journals = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf &&
    j.operation_type !== "YEAR_CLOSING" && !(j.effective_date > data.end && j.operation_type === "INITIAL"))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || Number(!!a.parent_id) - Number(!!b.parent_id));
  for (const j of journals) {
    for (const p of j.postings) {
      const account = p.accounts_id;
      let role = accounts.get(account);
      if (!role || p.is_deleted) continue;
      if (role === "salary" && /\bjuhatuse\s+liikme\s+tasu\b/i.test(j.title ?? "") &&
        !/\b(?:palk|palga|töötasu)/i.test(j.title ?? "")) role = "board";
      if (p.type !== "D" && p.type !== "C") return `Kande ${j.id} konto ${account} deebet või kreedit ei selgunud.`;
      const cents = (cost(role) || role === "prepaid" ? 1 : -1) * debit(p, j);
      if (!cents) continue;
      const source = j.parent_id == null ? undefined : originals.get(j.parent_id)?.find(r =>
        r.account === account && r.cents === -cents && !cancelled.has(r));
      if (source) { cancelled.add(source); continue; }
      const row = { j, role, account, cents };
      rows.push(row);
      if (j.id != null && j.operation_type !== "INITIAL") {
        const parts = originals.get(j.id) ?? [];
        parts.push(row);
        originals.set(j.id, parts);
      }
    }
  }
  return rows.filter(r => !cancelled.has(r));
}

// Track the lowest balance since closing. Payments against new charges
// cannot erase an amount that never cleared. Net each journal as a unit.
function aged(data: YearLedger, rows: Row[], balance: number) {
  const role = rows[0].role;
  const current = month(data.asOf);
  const previous = month(shiftMonths(data.asOf, -1));
  // The 10th is a review cutoff for wages, not a contractual payday.
  const wait = role === "vat" ? data.asOf <= paymentDeadline(previous)
    : (role === "payable" || role === "social" || role === "incomeTax") && data.asOf <= current + "-10";
  let lowest = balance;
  let net = 0;
  for (const [i, r] of rows.entries()) {
    net += r.cents;
    if (rows[i + 1]?.j === r.j) continue;
    if (r.j.effective_date <= data.end) {
      const booked = month(r.j.effective_date);
      const recentCharge = wait && booked === previous && r.j.operation_type !== "INITIAL";
      // Carry the same adjusted closing balance into subsequent settlements.
      if (net > 0 && (booked === current || recentCharge)) balance -= net;
    } else {
      balance += net;
    }
    lowest = Math.min(lowest, balance);
    net = 0;
  }
  return Math.max(0, lowest);
}

function evidence(rows: Row[]) {
  const account_ids = [...new Set(rows.map(r => r.account))].sort((a, b) => a - b);
  const journal_ids = [...new Set(rows.flatMap(r => r.j.id == null ? [] : [r.j.id]))].reverse();
  return { account_ids, journal_ids, ...(journal_ids.length === 1 ? { cause_ids: ["journal:" + journal_ids[0]] } : {}) };
}

export function checkPayroll(data: YearLedger): CheckResult {
  const rows = movements(data);
  if (typeof rows === "string") return { findings: [], gaps: [rows] };
  const booked = rows.filter(r => r.j.effective_date <= data.end);
  const current = booked.filter(r => r.j.effective_date >= data.period.from && r.j.operation_type !== "INITIAL");
  const byAccount = new Map<number, Row[]>();
  for (const r of rows) {
    if (cost(r.role)) continue;
    const list = byAccount.get(r.account) ?? [];
    list.push(r);
    byAccount.set(r.account, list);
  }
  const findings: Finding[] = [];
  const taxRows: Row[] = [];
  const balances: NonNullable<Finding["balances"]> = [];
  let tax = 0, prepaid = 0, salary = 0, holiday = 0;
  let activity = !!current.length;
  for (const [id, entries] of byAccount) {
    const role = entries[0].role;
    const balance = entries.reduce((s, r) => s + (r.j.effective_date <= data.end ? r.cents : 0), 0);
    if (!balance) continue;
    activity = true;
    const remainder = aged(data, entries, balance);
    if (role === "holiday") holiday += balance;
    else if (role === "payable") salary += remainder;
    else if (remainder) {
      if (role === "prepaid") prepaid += remainder;
      else tax += remainder;
      balances.push({ account_id: id, balance: remainder / 100 });
      for (const r of entries) taxRows.push(r);
    }
  }
  if (!activity) return { findings, notApplicable: "Töötasu ega maksude kandeid või jääke ei leitud." };
  const payroll = booked.filter(r => cost(r.role) || r.role === "payable" || r.role === "holiday" || r.role === "social");
  const issues = new Set<string>();
  if (salary) issues.add("Varasema kuu töötasu kohustis jäi avatuks.");
  const months = new Map<string, { wages: number; board: number; liability: boolean; taxes: boolean }>();
  const leaveAccruals = new Set(current.filter(r => r.role === "holiday" && r.cents > 0).map(r => r.j));
  const wageAccruals = new Set(current.filter(r => r.role === "payable" && r.cents > 0).map(r => r.j));
  let wageReclassified = false;
  const running = new Map<number, number>();
  for (const r of payroll) {
    if (r.role === "payable" || r.role === "social") running.set(r.account, (running.get(r.account) ?? 0) + r.cents);
    if (r.j.effective_date < data.period.from || r.j.operation_type === "INITIAL") continue;
    const key = month(r.j.effective_date);
    const m = months.get(key) ?? { wages: 0, board: 0, liability: false, taxes: false };
    if (r.role === "salary" && (!leaveAccruals.has(r.j) || wageAccruals.has(r.j))) {
      m.wages += r.cents;
      if (r.cents < 0) wageReclassified = true;
    }
    if (r.role === "board") m.board += r.cents;
    if (r.role === "payable" && r.cents > 0) m.liability = true;
    if (r.role === "social") m.taxes = true;
    months.set(key, m);
  }
  const wages = new Set([...months].filter(([, m]) => m.wages > 0).map(([key]) => key));
  const earned = [...months.values()].filter(m => m.wages > 0 || m.board > 0);
  const socialCost = current.reduce((sum, r) => sum + (r.role === "socialCost" ? r.cents : 0), 0);
  if (!earned.length && !wageReclassified && (wageAccruals.size || socialCost > 0 || [...running.values()].some(v => v < 0))) {
    issues.add("Töötasu või tööjõumaksude kannete juurde ei leidnud palgakulu.");
  }
  if (earned.some(m => !m.liability)) issues.add("Mõne kuu palgakulu juurde ei leidnud palgavõla kannet.");
  if (earned.some(m => !m.taxes)) issues.add("Mõne kuu palgakulu juurde ei leidnud tööjõumaksude kannet.");
  if (data.end === data.period.to) {
    if (wages.size && !holiday && !current.some(r => r.role === "holiday")) issues.add("Puhkusetasu kohustise arvestust ei leidnud.");
    // Three consecutive months establish a pattern for a question only.
    if (!wages.has(month(data.end)) && [1, 2, 3].every(n => wages.has(month(shiftMonths(data.end, -n))))) {
      issues.add("Viimase kuu palgakulu ei leidnud.");
    }
  }
  if (issues.size) findings.push({
    code: "payroll_review", level: "question", date: data.end, ...evidence(payroll),
    amounts: { salary_payable: salary / 100 }, message: [...issues].join(" "),
    question: wages.size ? "Kas palgaarvestus ja kasutamata puhkuse arvestus on täielikud?"
      : "Kas tasud ja tööjõumaksud on täielikult kirjendatud?",
    action: wages.size ? "Võrdle palgalehti väljamaksete ning töötasu, puhkusetasu ja maksude saldodega."
      : "Võrdle tasude arvestust väljamaksete ja maksude saldodega.",
  });
  if (taxRows.length) findings.push({
    code: "tax_balance_review", level: "question", date: data.end, ...evidence(taxRows), balances,
    amounts: { tax_payable: tax / 100, prepayment: prepaid / 100 },
    message: "Varasema kuu maksukohustise või ettemakse jääk on veel avatud.",
    question: "Kas jääk vastab Maksu- ja Tolliameti väljavõttele?",
    action: "Võrdle maksuliike ja ettemaksukonto jaotusi. E-arveldaja kirjendab jaotused ise.",
  });
  return data.end < data.period.to && wages.size
    ? { findings, gaps: ["Viimase kuu palgakulu ja puhkusetasu kohustist saab kontrollida majandusaasta lõpus."] }
    : { findings };
}
